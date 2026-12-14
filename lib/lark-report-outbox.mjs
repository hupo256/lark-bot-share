/**
 * 结果回报落盘重发（aven 11-26，借鉴 multica server/internal/daemon/terminal_report_queue.go）：worker 把一单的终态（done / failed / 待确认…）
 * 报给网关时，网关没接住（重启中、卡住、408 / 5xx 网关错误、连不上），不把这单当失败，结果落盘，网关好了再报。
 *
 * 11-25 18:26 PR-02679：改动已提交，回报 done 时网关 408（客户端只重试 3 次、间隔 150ms），worker 当执行异常补报了 failed，
 * 私信负责人「失败」、开了自修工单，干完的活记成失败。
 *
 * 重发安全：网关按「任务 + 代次 + 状态」去重回执（lib/lark-status receiptKeyFor），上一次其实处理了、只是应答丢了，重发也不会再发一遍；
 * 代次变了（人工重跑 / 租约回收）网关回 409，这份就作废。租约 40 分钟，每 REPLAY_MS 重发一次，网关回来几秒内就补上。
 * 怎么判：
 *   · 一直重发：连不上 / 408 / 429 / 502 / 503 / 504（网关没处理或没处理完）；
 *   · 作废删掉：409（代次过期）、404（任务没了 / 状态不合法）——再报也一样；
 *   · 其它拒绝（500 这类网关处理时抛错）：同一份连着被拒满 3 次、且离第一次被拒满 10 分钟才隔离（挪进 quarantine/、worker.log 报错），
 *     防一次抖动就判死（multica 同款口径）。隔离后这单留在 running，到租约回收重跑，同今天的兜底。
 * 同一单同一代只留第一份：第一份是真结果，网关挂着时后面补报的 failed 多半是它的连带。
 * 文件只给本机用户读（0600），不存密钥（重发用当时的配置），按 <任务>-e<代次>.json 命名，写入先写临时文件再改名。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const REPLAY_MS = 15_000
const QUARANTINE_REJECTIONS = 3
const QUARANTINE_AGE_MS = 10 * 60_000
const NETWORK_ERROR = /fetch failed|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|UND_ERR|socket|network|aborted|timeout/i

// 报失败的错误属于哪一类（requestJson 抛的是 `POST … failed: <状态码> <正文>`，连不上是 TypeError / 带 code）。纯函数。
export const reportErrorKindOf = (error) => {
  const code = Number(String(error?.message || '').match(/ failed: (\d{3})\b/)?.[1])
  if (code === 409 || code === 404) return 'stale'
  if ([408, 429, 502, 503, 504].includes(code)) return 'retry'
  if (code) return 'rejected'
  return NETWORK_ERROR.test(`${error?.message || ''} ${error?.code || ''} ${error?.cause?.code || ''}`) ? 'retry' : 'rejected'
}

const fileOf = (taskId, epoch) => `${String(taskId).replace(/[^\w.-]/g, '_')}-e${Number(epoch) || 0}.json`

// send(report) → 网关应答（抛错同 requestJson）；log / warn 可注入。dir 由调用方从 lib/lark-paths 取。
export const createReportOutbox = ({ dir, send, now = Date.now, log = console.log, warn = console.warn, error: logError = console.error }) => {
  const quarantineDir = join(dir, 'quarantine')
  const write = (name, record) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = join(dir, `.${name}.tmp`)
    writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 })
    renameSync(tmp, join(dir, name))
  }
  const pending = () => (existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json') && !name.startsWith('.')) : [])

  // 落盘一份；同一单同一代已有就不覆盖（返回 false）。
  const enqueue = ({ taskId, epoch, status, body, error }) => {
    const name = fileOf(taskId, epoch)
    if (existsSync(join(dir, name))) {
      warn(`[lark-worker] ${taskId} 回报 ${status} 也没送到，已有一份待重发的结果（先报的那份为准），这份不留`)
      return false
    }
    write(name, { version: 1, taskId, epoch, status, body, queuedAt: new Date(now()).toISOString(), attempts: 0, lastError: String(error?.message || error || '').slice(0, 300), rejections: [] })
    warn(`[lark-worker] ${taskId} 回报 ${status} 网关没接住（${String(error?.message || error).slice(0, 120)}），结果已落盘，网关好了重发，不当失败`)
    return true
  }

  let running = false
  // 重发一轮；返回 { sent, dropped, kept, quarantined } 计数。
  const replay = async () => {
    if (running) return null
    running = true
    const counts = { sent: 0, dropped: 0, kept: 0, quarantined: 0 }
    try {
      for (const name of pending()) {
        let record
        try {
          record = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        } catch (readError) {
          logError(`[lark-worker] 待重发的结果 ${name} 读不了（留着不动，人工看）：${String(readError?.message || readError).slice(0, 120)}`)
          counts.kept += 1
          continue
        }
        try {
          await send(record)
          rmSync(join(dir, name), { force: true })
          log(`[lark-worker] ${record.taskId} 补报 ${record.status} 成功（落盘后第 ${record.attempts + 1} 次）`)
          counts.sent += 1
        } catch (sendError) {
          const kind = reportErrorKindOf(sendError)
          if (kind === 'stale') {
            rmSync(join(dir, name), { force: true })
            log(`[lark-worker] ${record.taskId} 待重发的 ${record.status} 作废（${String(sendError.message).slice(0, 120)}）`)
            counts.dropped += 1
            continue
          }
          const at = now()
          const rejections = kind === 'rejected' ? [...(record.rejections || []), at] : record.rejections || []
          const next = { ...record, attempts: record.attempts + 1, lastError: String(sendError?.message || sendError).slice(0, 300), rejections }
          if (rejections.length >= QUARANTINE_REJECTIONS && at - rejections[0] >= QUARANTINE_AGE_MS) {
            mkdirSync(quarantineDir, { recursive: true, mode: 0o700 })
            writeFileSync(join(quarantineDir, name), JSON.stringify(next, null, 2), { mode: 0o600 })
            rmSync(join(dir, name), { force: true })
            logError(`[lark-worker] ⛔ ${record.taskId} 补报 ${record.status} 被网关连着拒 ${rejections.length} 次，隔离到 ${join(quarantineDir, name)}（这单留在 running，到租约回收重跑）：${next.lastError.slice(0, 160)}`)
            counts.quarantined += 1
            continue
          }
          write(name, next)
          counts.kept += 1
        }
      }
    } finally {
      running = false
    }
    return counts
  }

  return { enqueue, replay, pending }
}

// ── health / 体检看的状态（网关和体检直接读目录：积压最要紧的时候往往 worker 挂了、心跳不更新）──────────────
// 等多久算「一直没送到」：worker 每 REPLAY_MS 重发，网关在线时一两轮就该送到；超过这个还在等，要么网关一直不对，要么 worker 没在重发。
export const OUTBOX_STALE_MS = 5 * 60_000
const readRecords = (dir) => (existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json') && !name.startsWith('.')) : []).map((name) => {
  try {
    return { file: name, ...JSON.parse(readFileSync(join(dir, name), 'utf8')) }
  } catch {
    return { file: name, taskId: name.replace(/-e\d+\.json$/, ''), unreadable: true }
  }
})
// null = 目录不在（从没落过盘，这项不出现）；否则 { pending: [...], quarantined: [...] }，每份 { file, taskId, status, queuedAt, attempts, lastError }。
export const readReportOutboxStatus = ({ dir }) => {
  if (!dir || !existsSync(dir)) return null
  const pick = ({ file, taskId, status, queuedAt, attempts, lastError, unreadable }) => ({ file, taskId, status: status || null, queuedAt: queuedAt || null, attempts: attempts || 0, lastError: lastError || null, ...(unreadable ? { unreadable } : {}) })
  return { pending: readRecords(dir).map(pick), quarantined: readRecords(join(dir, 'quarantine')).map(pick) }
}

const minutesOf = (ms) => Math.max(1, Math.round(ms / 60_000))
const idsOf = (records) => `${records.slice(0, 3).map((item) => `${item.taskId}（${item.status || '?'}）`).join('、')}${records.length > 3 ? ` 等 ${records.length} 份` : ''}`
// health 和体检同一份判定：{ level: ok|info|warn, text, action } | null（目录不在）。text 都以「结果补报」开头，体检据此跳过 health 里重复的那条。
export const reportOutboxCheck = (status, now = Date.now()) => {
  if (!status) return null
  const { pending, quarantined } = status
  if (quarantined.length) {
    return { level: 'warn', text: `结果补报：${quarantined.length} 份被网关连着拒、已隔离，结论没送到：${idsOf(quarantined)}`, action: '看 worker.log 搜「补报」那行的拒绝原因；这单留在 running，租约到了会重跑。处理完删掉 runtime/lark-report-outbox/quarantine/ 下对应文件' }
  }
  if (!pending.length) return { level: 'ok', text: '结果补报：没有待补报的结论' }
  const oldest = Math.max(...pending.map((item) => now - (Date.parse(item.queuedAt || '') || now)))
  if (oldest >= OUTBOX_STALE_MS) {
    return { level: 'warn', text: `结果补报：${pending.length} 份结论等网关补报，最早一份已等 ${minutesOf(oldest)} 分钟：${idsOf(pending)}`, action: 'lark-bot status 看网关在不在、worker 在不在；都在就看 worker.log 搜「补报」为什么一直没送到。租约 40 分钟到了这单会被回收重跑' }
  }
  return { level: 'info', text: `结果补报：${pending.length} 份结论刚落盘，worker 每 ${REPLAY_MS / 1000} 秒重发：${idsOf(pending)}` }
}
