/**
 * 端到端时延记账（aven 11-02「还能继续吗」：先能量）。任务做完的任务库 24 小时就清（pruneDoneAfterHours），时延要留得住，
 * 所以 gateway 每成功交付一条终态回执就往 runtime/lark-latency.jsonl 追加一行各段耗时（毫秒）：
 *   ingestMs   飞书消息发出 → 网关建好任务（含拉上下文、下附件）
 *   classifyMs 建任务 → 分类落地
 *   ackMs      飞书消息发出 → 回「收到」（用户真正等的第一句）
 *   waitMs     分类落地 / 入队 → worker 领到
 *   runMs      worker 领到 → 回写结果（AI 会话 + 收尾闸）
 *   deliverMs  回写结果 → 群里发出（含建细节文档 docMs）
 *   totalMs    飞书消息发出 → 结果发出
 *   ingestParts（有才带，11-21 感知层）：ingestMs 拆开——收到前（长连接）/ 成员 / 迟到 / 指令 / 群名 / 上下文（引用、话题、最近群聊各走镜像还是接口、核实、附件）/ 其余
 * 建任务那一刻先记一行（stage=ingest，aven 11-24）：id、入站耗时、ingestParts。只贴表情 / 判不用处理的单没有交付那一行，「读上下文」的统计
 * （lib/lark-context-metrics）靠这一行才全。同一个文件，按任务 id 对上交付那一行；读交付时延的（readLatency 默认）跳过它。
 * 读：scripts/lark-metrics.mjs --latency [--days N]。纯函数 + 一个追加写（同步、无子进程，gateway 纯度闸放行）。
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'

const ms = (from, to) => {
  const a = Date.parse(from || '')
  const b = Date.parse(to || '')
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : null
}

// roundStartedAt（lib/lark-task-store / lark-task-merge）：人发起的新一轮（重开 / 续跑 / 重跑 / 延续）开始等的时刻。
// 有它就从它算：前一轮的「收到」/ 分类 / 等人补料的时间都不算进这一轮（aven 11-12 日报：延续昨天那单的实测 5 分钟出结论，
// 原来从昨天第一条消息算成 17.2 小时）；这一轮之前的入站 / 分类 / 收到三段记 null（属于第一轮，第一轮已记过）。
export const latencyRecordOf = ({ task, status, reportedAt, deliveredAt, docMs = null }) => {
  const round = Date.parse(task?.roundStartedAt || '') > Date.parse(task?.messageCreatedAt || task?.createdAt || '') ? task.roundStartedAt : null
  const origin = round || task?.messageCreatedAt || task?.createdAt
  const classifiedAt = task?.intake?.resolvedAt || null
  return {
    at: deliveredAt,
    // v2（aven 11-26）：claimedAt 是领取那一刻、不再被续租推后，waitMs / runMs 可信；之前的记录跑过 13 分钟的单 runMs 偏小、waitMs 偏大。
    v: 2,
    id: task?.id || null,
    deliverable: task?.contract?.deliverable || null,
    status,
    epoch: task?.epoch || 0,
    ...(round ? { roundStartedAt: round } : {}),
    ingestMs: round ? null : ms(task?.messageCreatedAt, task?.createdAt),
    classifyMs: round ? null : ms(task?.createdAt, classifiedAt),
    ackMs: round ? null : ms(origin, task?.ackedAt),
    waitMs: ms(round || classifiedAt || task?.createdAt, task?.claimedAt),
    runMs: ms(task?.claimedAt, reportedAt),
    deliverMs: ms(reportedAt, deliveredAt),
    docMs: Number.isFinite(docMs) ? docMs : null,
    totalMs: ms(origin, deliveredAt),
    ...(!round && task?.ingestTiming ? { ingestParts: ingestPartsOf(task.ingestTiming) } : {}),
  }
}

// task.ingestTiming（lib/lark-ingest stageClock）压平成一层：各路上下文记成 refMs / refSrc 这样。纯函数。
export const ingestPartsOf = (timing = {}) => {
  const { context, ...stages } = timing || {}
  const out = { ...stages }
  for (const name of ['ref', 'thread', 'recent']) {
    if (!context?.[name]) continue
    out[`${name}Src`] = context[name].src
    out[`${name}Ms`] = context[name].ms
    if (context[name].filled) out[`${name}Filled`] = context[name].filled
    if (context[name].listTimeout) out[`${name}ListTimeout`] = true
  }
  for (const name of ['verifyMs', 'downloadMs', 'downloads', 'contextMs', 'filledViaCli']) if (context?.[name] != null) out[name] = context[name]
  return out
}

// 记账失败只记日志，绝不影响交付。
export const appendLatency = (record, { path, log = console.warn } = {}) => {
  if (!path || !record) return false
  try {
    appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    return true
  } catch (error) {
    log(`[lark-gateway] 时延记账写失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
    return false
  }
}

// 建任务那一行（stage=ingest）：网关建好任务时写，交付时那一行再补齐其余各段。纯函数。
export const ingestLatencyRecordOf = (task) => (task?.id && task.ingestTiming ? {
  at: task.createdAt || new Date().toISOString(),
  id: task.id,
  stage: 'ingest',
  epoch: task.epoch || 0,
  ingestMs: ms(task.messageCreatedAt, task.createdAt),
  ingestParts: ingestPartsOf(task.ingestTiming),
} : null)
export const isIngestRecord = (record) => record?.stage === 'ingest'

// includeIngest：带不带建任务那一行（默认不带：交付时延的统计 / 线上指标只看交付那一行）。
export const readLatency = ({ path, sinceMs = 0, includeIngest = false } = {}) => {
  if (!path || !existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try {
      const record = JSON.parse(line)
      return Date.parse(record.at || '') >= sinceMs && (includeIngest || !isIngestRecord(record)) ? [record] : []
    } catch {
      return []
    }
  })
}

// 交付那一行的「领到 → 回写结果」起止（毫秒）：回写 = 交付时刻 − deliverMs，领到 = 回写 − runMs。只信 v2（claimedAt 不再被续租推后）。
// 体检第 10 项「跑一单」按它扣合盖睡眠（lib/lark-regress-watch + lib/lark-sleep-intervals）。纯函数。
export const runWindowOf = (record) => {
  const at = Date.parse(record?.at || '')
  if (record?.v !== 2 || !Number.isFinite(at) || !Number.isFinite(record.runMs)) return null
  const to = at - (Number.isFinite(record.deliverMs) ? record.deliverMs : 0)
  return [to - record.runMs, to]
}

export const LATENCY_FIELDS = ['ackMs', 'ingestMs', 'classifyMs', 'waitMs', 'runMs', 'deliverMs', 'docMs', 'totalMs']

const quantile = (values, p) => {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  if (!sorted.length) return null
  return sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1) + 0.5))]
}
const stats = (values) => {
  const finite = values.filter((v) => Number.isFinite(v))
  return { n: finite.length, p50: quantile(finite, 0.5), p90: quantile(finite, 0.9) }
}

export const summarizeLatency = (records = []) => {
  const fields = Object.fromEntries(LATENCY_FIELDS.map((field) => [field, stats(records.map((r) => r[field]))]))
  const byDeliverable = {}
  for (const record of records) (byDeliverable[record.deliverable || '(未分类)'] ||= []).push(record.totalMs)
  return { tasks: records.length, fields, totalByDeliverable: Object.fromEntries(Object.entries(byDeliverable).map(([key, values]) => [key, stats(values)])) }
}

const LABELS = { ackMs: '发出 → 回「收到」', ingestMs: '发出 → 建任务', classifyMs: '建任务 → 分类完', waitMs: '分类完 → 领到', runMs: '领到 → 回写结果', deliverMs: '回写 → 群里发出', docMs: '其中建细节文档', totalMs: '发出 → 结果发出' }
const sec = (value) => (value == null ? '—' : `${(value / 1000).toFixed(1)}s`)

export const formatLatency = (summary) => {
  const lines = [`时延（${summary.tasks} 条已交付任务；中位 / 慢的 1/10）`]
  for (const field of LATENCY_FIELDS) {
    const s = summary.fields[field]
    if (s.n) lines.push(`- ${LABELS[field]}：${sec(s.p50)} / ${sec(s.p90)}（${s.n} 条）`)
  }
  const kinds = Object.entries(summary.totalByDeliverable)
  if (kinds.length) lines.push(`- 按交付类型的「发出 → 结果发出」：${kinds.map(([kind, s]) => `${kind} ${sec(s.p50)} / ${sec(s.p90)}（${s.n}）`).join('；')}`)
  return lines.join('\n')
}
