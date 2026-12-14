/**
 * 发版端到端（aven 11-26，docs/plan/plan-retest-fast-2026-11-26.md 第 3 节「改完 → 发完核完」：先量出基线再定目标）。
 * 以「一次发版」（发某需求到 dev / test / pre，一条部署等待登记 runtime/lark-deploy-watch/<id>.json）为单位，拆成几段：
 *   改完    这批要发的最后一个提交的时刻（lark-ship 登记时记 timing.headCommittedAt；旧登记由调用方按 commits 查 git）
 *   发起    lark-ship 被调用（timing.shipStartedAt；旧的命令行发版从 id 里的毫秒时间戳取）
 *   合进    MR 合进环境分支、登记部署等待（watch.startedAt；中间含发版前自测 timing.waveMs）
 *   部署完  建置通知群里这次每个 Label 的部署卡都到齐（卡片 at，取最晚一张）
 *   开测    站点换上这次的构建、开出复测任务（复测任务 createdAt；旧数据用 watch.finishedAt）
 *   领到    worker 领到复测（claimedAt / 审计 startedAt）
 *   核完    复测回写终态（网关收到那一刻；旧数据取时延账里交付那一行的 at）
 * 记账：部署复测回写终态时网关追加一行到 runtime/lark-ship-e2e.jsonl（appendShipE2eOnStatus，同步读一个登记文件 + 追加写，无子进程）；
 * 读：scripts/lark-metrics.mjs --ship-e2e（逐次列表 + 各段中位 / p90），体检第 10 项（lib/lark-regress-watch）比「发起 → 核完」中位。
 * 账里没有的（这个文件上线前的、没开复测的）由 collectShipE2e 从登记 + 时延账 + 审计现算，缺的段如实记 null。
 * 合盖睡眠（aven 11-26）：读的时候给了睡眠区间（lib/lark-sleep-intervals）就给每行补 sleptMs（各段「其中睡眠」），
 * 汇总 / 体检用扣掉睡眠后的时长，原始的照留（汇总里 rawP50 / rawP90）；睡眠数据覆盖不到的段按原始算。账里写的仍是原始各段。
 * 纯函数在前，读写盘在后。
 */
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { cardAtMs } from './lark-build-notice.mjs'
import { listWatches } from './lark-deploy-watch.mjs'
import { awakeMs, sleptMsBetween } from './lark-sleep-intervals.mjs'
import { RETEST_FINAL_STATUSES } from './lark-task-status.mjs'

// 段：[字段, 说明]。展示与汇总都按这个顺序。
export const SHIP_E2E_SEGMENTS = Object.freeze([
  ['idleMs', '改完 → 发起'],
  ['shipMs', '发起 → 合进'],
  ['waveMs', '其中等发版前自测'],
  ['buildMs', '合进 → 部署完'],
  ['rolloutMs', '部署完 → 开测'],
  ['queueMs', '开测 → 领到'],
  ['checkMs', '领到 → 核完'],
  ['e2eMs', '发起 → 核完'],
  ['fullMs', '改完 → 核完'],
])
// 复测回写这些状态算「核完」（在飞是中途）；定义在 lib/lark-task-status。
export { RETEST_FINAL_STATUSES }

const isoOf = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null)
const msOf = (value) => {
  const ms = Date.parse(value || '')
  return Number.isFinite(ms) ? ms : null
}
const span = (from, to) => {
  const a = msOf(from)
  const b = msOf(to)
  return a != null && b != null && b >= a ? b - a : null
}

// 发起时刻：登记里记了就用；命令行发版的 id 是 cli-ship-<环境>-<Date.now()>（scripts/lark-ship.mjs），旧登记从这里取。
export const shipStartedAtOf = (watch) => {
  if (watch?.timing?.shipStartedAt) return watch.timing.shipStartedAt
  const stamp = /^cli-ship-[a-z]+-(\d{13})(?:-r\d+)?$/.exec(String(watch?.id || ''))?.[1]
  return stamp ? isoOf(Number(stamp)) : null
}
// 各段的起止时刻（waveMs 只有时长、没有起止，不扣）
const SEGMENT_SPANS = Object.freeze({ idleMs: ['doneAt', 'shipAt'], shipMs: ['shipAt', 'mergedAt'], buildMs: ['mergedAt', 'deployedAt'], rolloutMs: ['deployedAt', 'retestAt'], queueMs: ['retestAt', 'claimedAt'], checkMs: ['claimedAt', 'checkedAt'], e2eMs: ['shipAt', 'checkedAt'], fullMs: ['doneAt', 'checkedAt'] })

/** 给一行补「其中睡眠」sleptMs：{ 段: 毫秒 | null（睡眠数据覆盖不到） }。已经有的不重算；没给睡眠区间原样返回。纯函数。 */
export const withShipSleep = (row, sleep) => {
  if (!sleep || !row || row.sleptMs) return row
  const sleptMs = {}
  for (const [field, [from, to]] of Object.entries(SEGMENT_SPANS)) {
    if (!Number.isFinite(row[field])) continue
    const slept = sleptMsBetween(sleep, msOf(row[from]), msOf(row[to]))
    sleptMs[field] = slept == null ? null : Math.min(slept, row[field])
  }
  return { ...row, sleptMs }
}
// 某段扣掉睡眠后的时长（没算过睡眠 = 原始）
export const shipAwakeMs = (row, field) => awakeMs(row?.[field], row?.sleptMs?.[field])

// 复测重登记（同一次合并再开一轮复测，id 带 -r2 这样的尾巴）：不是一次新的发版，汇总不算
export const isRerunWatch = (watch) => /-r\d+$/.test(String(watch?.id || ''))

// 部署卡的时刻（解析与 lark-build-notice 同一份；这里转出，老调用方照旧从这里取）
export { cardAtMs }
// 部署完：这次每个 Label 的部署卡里最晚的一张（都成功才算；有失败卡 / 没卡返回 null）
export const deployedAtOf = (watch) => {
  const cards = Object.values(watch?.cards || {})
  if (!cards.length || cards.some((card) => card?.ok === false)) return null
  const times = cards.map((card) => cardAtMs(card?.at)).filter((ms) => ms != null)
  return times.length === cards.length ? isoOf(Math.max(...times)) : null
}

/**
 * 一次发版 → 一行。纯函数。
 * retest：{ id, status, createdAt, claimedAt, checkedAt }（没开复测传 null）；doneAt：改完的时刻（登记里没有时由调用方查 git 给）。
 */
export const shipE2eRecordOf = ({ watch, retest = null, doneAt = null }) => {
  const done = watch?.timing?.headCommittedAt || doneAt || null
  const shipAt = shipStartedAtOf(watch)
  const mergedAt = watch?.startedAt || null
  const deployedAt = deployedAtOf(watch)
  const retestAt = retest?.createdAt || (watch?.status === 'deployed' ? watch.finishedAt || null : null)
  const claimedAt = retest?.claimedAt || null
  const checkedAt = retest?.checkedAt || null
  // 改完晚于发起：自测查到代码没改对、修完接着发的那次（continuePendingShip）——改完那段记 0，不记负数
  const idleMs = msOf(done) != null && msOf(shipAt) != null ? Math.max(0, msOf(shipAt) - msOf(done)) : null
  return {
    at: checkedAt || watch?.finishedAt || mergedAt,
    v: 1,
    id: watch?.id || null,
    env: watch?.env || null,
    projectId: watch?.projectId || null,
    branch: watch?.branch || null,
    mergeSha: watch?.mergeSha || null,
    watchStatus: watch?.status || null,
    retestId: retest?.id || watch?.retestTaskId || null,
    retestStatus: retest?.status || null,
    ...(isRerunWatch(watch) ? { rerun: true } : {}),
    doneAt: done,
    shipAt,
    mergedAt,
    deployedAt,
    retestAt,
    claimedAt,
    checkedAt,
    idleMs,
    shipMs: span(shipAt, mergedAt),
    waveMs: Number.isFinite(watch?.timing?.waveMs) ? watch.timing.waveMs : null,
    buildMs: span(mergedAt, deployedAt),
    rolloutMs: span(deployedAt, retestAt),
    // 开测时刻取的是登记收口时刻（比复测任务建好晚几秒），当场领到的会比它早：记 0
    queueMs: msOf(retestAt) != null && msOf(claimedAt) != null ? Math.max(0, msOf(claimedAt) - msOf(retestAt)) : null,
    checkMs: span(claimedAt, checkedAt),
    e2eMs: span(shipAt, checkedAt),
    fullMs: span(done, checkedAt),
  }
}

// 复测任务（网关的任务库那份）→ retest 参数。checkedAt = 回写终态的这一刻。
export const retestOfTask = ({ task, status, now = Date.now() }) => ({ id: task?.id || null, status, createdAt: task?.createdAt || null, claimedAt: task?.claimedAt || null, checkedAt: isoOf(now) })

/**
 * 旧数据的复测时刻：时延账（lib/lark-latency）里这条复测最后交付的那一行 + 审计（runtime/lark-audits/<需求>/<任务>-e<N>.json）。纯函数。
 * 领到 = 最早一代审计的 startedAt（重跑的复测，前一代跑的时间算进「跑复测」）；没审计时只信 v2 时延（之前的 claimedAt 被续租推后）。
 */
export const retestOfLatency = ({ id, latency = [], audits = [], createdAt = null }) => {
  const rows = latency.filter((row) => row?.id === id && row.stage !== 'ingest').sort((a, b) => String(a.at).localeCompare(String(b.at)))
  const last = rows.at(-1)
  if (!last) return null
  const started = audits.map((audit) => msOf(audit?.startedAt)).filter((ms) => ms != null)
  const fromLatency = last.v === 2 && Number.isFinite(last.runMs) ? msOf(last.at) - (last.deliverMs || 0) - last.runMs : null
  return { id, status: last.status || null, createdAt, claimedAt: isoOf(started.length ? Math.min(...started) : fromLatency), checkedAt: last.at }
}

const quantile = (values, p) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!sorted.length) return null
  return sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1) + 0.5))]
}

// 账里同一次发版有多行（复测重跑）：留最后一行
export const latestById = (records = []) => [...new Map(records.filter((row) => row?.id).sort((a, b) => String(a.at).localeCompare(String(b.at))).map((row) => [row.id, row])).values()]

/**
 * 各段中位 / p90 / 样本数（扣掉睡眠后的；rawP50 / rawP90 是不扣的，slept = 这一段有几次睡过）；
 * envs 只算这些环境（默认 dev / test：pre 要人去 Jenkins 点构建、等 OPS，不是 bot 能管的）。纯函数。
 */
export const summarizeShipE2e = (records = [], { envs = ['dev', 'test'] } = {}) => {
  const rows = latestById(records).filter((row) => !row.rerun && (!envs || envs.includes(row.env)))
  const segments = Object.fromEntries(SHIP_E2E_SEGMENTS.map(([field]) => {
    const raw = rows.map((row) => row[field]).filter(Number.isFinite)
    const values = rows.map((row) => shipAwakeMs(row, field)).filter(Number.isFinite)
    const slept = rows.filter((row) => row.sleptMs?.[field] > 0).length
    return [field, { n: values.length, p50: quantile(values, 0.5), p90: quantile(values, 0.9), rawP50: quantile(raw, 0.5), rawP90: quantile(raw, 0.9), slept }]
  }))
  return { ships: rows.length, checked: rows.filter((row) => Number.isFinite(row.e2eMs)).length, segments }
}

export const formatDuration = (ms) => {
  if (!Number.isFinite(ms)) return '缺'
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟`
  return `${(ms / 3_600_000).toFixed(1)} 小时`
}

const localStamp = (iso) => {
  const ms = msOf(iso)
  if (ms == null) return '缺'
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 展示：汇总表 + 逐次列表（新的在前）。纯函数。 */
export const formatShipE2e = ({ records = [], title = '发版端到端', envs = ['dev', 'test'] }) => {
  const summary = summarizeShipE2e(records, { envs })
  const lines = [`${title}（${envs ? envs.join(' / ') : '全部环境'}：${summary.ships} 次发版，${summary.checked} 次核完；中位 / p90（样本数），已扣掉合盖睡眠。缺 = 没有这一段的数据）`]
  for (const [field, label] of SHIP_E2E_SEGMENTS) {
    const s = summary.segments[field]
    const raw = s.slept ? `；${s.slept} 次睡过，不扣是 ${formatDuration(s.rawP50)} / ${formatDuration(s.rawP90)}` : ''
    lines.push(`- ${label}：${formatDuration(s.p50)} / ${formatDuration(s.p90)}（${s.n}${raw}）`)
  }
  const rows = latestById(records).filter((row) => !envs || envs.includes(row.env)).sort((a, b) => String(b.shipAt || b.mergedAt).localeCompare(String(a.shipAt || a.mergedAt)))
  if (rows.length) {
    lines.push('', '逐次（发起时间按本机时区；段依次：改完→发起 | 发起→合进 | 合进→部署完 | 部署完→开测 | 排队 | 跑复测 ‖ 发起→核完；已扣掉合盖睡眠）')
    for (const row of rows) {
      const segs = ['idleMs', 'shipMs', 'buildMs', 'rolloutMs', 'queueMs', 'checkMs'].map((field) => formatDuration(shipAwakeMs(row, field))).join(' | ')
      const state = row.retestStatus ? `复测 ${row.retestStatus}` : `登记 ${row.watchStatus || '?'}`
      const slept = row.sleptMs?.e2eMs > 0 ? `（其中睡眠 ${formatDuration(row.sleptMs.e2eMs)}，不扣 ${formatDuration(row.e2eMs)}）` : ''
      lines.push(`${localStamp(row.shipAt || row.mergedAt)} ${row.env} ${row.projectId || row.branch}${row.rerun ? '（重开复测，不计）' : ''} ${state}：${segs} ‖ ${formatDuration(shipAwakeMs(row, 'e2eMs'))}${slept}`)
    }
  }
  return lines.join('\n')
}

// ---------- 读写盘 ----------

export const readShipE2e = ({ path, sinceMs = 0 } = {}) => {
  if (!path || !existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try {
      const row = JSON.parse(line)
      return msOf(row.at) >= sinceMs ? [row] : []
    } catch {
      return []
    }
  })
}

// 记账失败只记日志，绝不影响状态回写。
export const appendShipE2e = (record, { path, log = console.warn } = {}) => {
  if (!path || !record?.id) return false
  try {
    appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    return true
  } catch (error) {
    log(`[lark-gateway] 发版端到端记账写失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
    return false
  }
}

/** 网关：任务回写状态时调（lark-gateway onStatus）。是部署复测、回写的是终态才记；登记读不到不记。返回写没写。 */
export const appendShipE2eOnStatus = ({ task, status, watchDir, path, now = Date.now() }) => {
  const watchId = task?.deployRetest?.watchId
  if (!watchId || !path || !RETEST_FINAL_STATUSES.includes(status)) return false
  try {
    const watch = listWatches({ dir: watchDir }).find((entry) => entry.id === watchId)
    if (!watch) return false
    return appendShipE2e(shipE2eRecordOf({ watch, retest: retestOfTask({ task, status, now }) }), { path })
  } catch {
    return false
  }
}

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}
// 某个复测任务各代的审计（runtime/lark-audits/<需求>/<任务>-e<N>.json）
const auditsOf = ({ auditsRoot, project, taskId }) => {
  const dir = auditsRoot && project ? join(auditsRoot, project) : null
  if (!dir || !existsSync(dir)) return []
  return readdirSync(dir).filter((name) => name.startsWith(`${taskId}-e`) && name.endsWith('.json')).map((name) => readJson(join(dir, name))).filter(Boolean)
}

/**
 * 账 ∪ 现算：账里有的按账（同一次发版留最后一行）；账里没有的登记（这个文件上线前的、没开复测的）从登记 + 时延账 + 审计现算。
 * commitTimeOf(watch) → ISO：登记里没记改完时刻时查（只有脚本传，查 git；体检不传，改完那段缺）。sinceMs 按发起 / 合进时刻筛。
 * sleep：睡眠区间（lib/lark-sleep-intervals loadSleepIntervals），给了每行补 sleptMs。
 */
export const collectShipE2e = ({ e2ePath, watchDir, latency = [], auditsRoot = null, sinceMs = 0, commitTimeOf = null, sleep = null }) => {
  const booked = latestById(readShipE2e({ path: e2ePath }))
  const seen = new Set(booked.map((row) => row.id))
  const derived = listWatches({ dir: watchDir }).filter((watch) => !seen.has(watch.id)).map((watch) => {
    const retestId = watch.retestTaskId || null
    const retest = retestId ? retestOfLatency({ id: retestId, latency, audits: auditsOf({ auditsRoot, project: watch.projectId, taskId: retestId }), createdAt: watch.finishedAt || null }) : null
    const doneAt = watch.timing?.headCommittedAt ? null : commitTimeOf?.(watch) || null
    return shipE2eRecordOf({ watch, retest, doneAt })
  })
  return [...booked, ...derived].filter((row) => (msOf(row.shipAt || row.mergedAt) ?? 0) >= sinceMs).map((row) => withShipSleep(row, sleep))
}
