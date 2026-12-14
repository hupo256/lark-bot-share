/**
 * 上线后变没变重（aven 11-26「怕 bot 越来越重、越来越慢、越来越费」第 1 条）：不数文件数 / 测试数这类代理指标，直接看真问题——
 * 近 RECENT_HOURS 小时和之前 BASELINE_DAYS 天比：
 *   ack        首句回话（人发的消息 → 回「收到」/ 贴表情），lib/lark-latency ackMs
 *   run:<交付>  跑一单（领到 → 回写结果），只用 v2 记录（claimedAt 不再被续租推后，lib/lark-task-store leaseAtOf）
 *   usd:<交付>  每单花费（审计里同会话按增量算，lib/lark-audit-cost）
 *   calls      每单调模型几趟（审计分段头，分类 / 分诊 / 分析 / 实施 / 续会话补救都算）
 *   base:<阶段> 开跑前装进去的上下文（每趟第一条 assistant 消息的输入 token：系统提示 + 工具 + 技能 + CLAUDE/AGENTS + 本条提示）
 *   ship       发版端到端（发起 → 核完，dev / test，lib/lark-ship-e2e；一次发版一条样本，体检里单出一行前后对比）
 * 跑一单 / 发版端到端 / 首句回话扣掉合盖睡眠（aven 11-26，lib/lark-sleep-intervals；读样本时传 sleep，不传按原始），样本里 sleptMs 记扣了多少。
 * 首句回话另扣「收到前」（ingestParts.eventLagMs：飞书推送晚到、gateway 重启那几分钟收不到），只量 bot 自己那段（11-28：合盖 2.5 小时、
 * 重启期间晚到 6 分钟两条把 10 条样本的中位顶高 41%，报成「上线后变慢」）。
 * 中位数比，涨超 REGRESS_TOLERANCE 且超过绝对下限、两边样本都够才算变差；首句回话还要整体右移（下四分位也涨超 REGRESS_TOLERANCE）——
 * 改代码拖慢是每条都慢，几条慢的尾巴（大附件、长上下文、模型那趟偶尔 30 秒）只拉中位不拉下四分位，样本少时最容易误报。
 * 变差时带上这段时间上线的提交，好对着找是哪一个。
 * 体检每小时看一次（lib/lark-doctor，warn 私信、同一条 24 小时只报一次）；手看 node scripts/lark-regress.mjs。
 * 读文件的部分只读，判定是纯函数。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { parseCostLog, sessionIncrements } from './lark-audit-cost.mjs'
import { readLatency, runWindowOf } from './lark-latency.mjs'
import { collectShipE2e, formatDuration, shipAwakeMs } from './lark-ship-e2e.mjs'
import { awakeMs, sleptMsBetween } from './lark-sleep-intervals.mjs'

export const REGRESS_RECENT_HOURS = 48
export const REGRESS_BASELINE_DAYS = 7
export const REGRESS_TOLERANCE = 0.2
export const REGRESS_MIN_SAMPLES = Object.freeze({ recent: 8, baseline: 20 })
// 发版一天几次到十几次：样本下限单算（48 小时 4 次、之前 7 天 8 次就比）
const MIN_BY_KIND = { ship: { recent: 4, baseline: 8 } }
const SHIP_ENVS = ['dev', 'test']

const DELIVERABLE_LABELS = { answer: '答疑', verification: '实测', change: '改码', twin: '分身', ops: '运维', self_answer: '自答', other: '未分类' }
const STAGE_LABELS = { task: '实施', analysis: '分析', triage: '分诊' }
// 绝对下限：中位涨幅过了比例、差值还要过这条才算（小基数上的 20% 不值得报）。
const FLOORS = { ack: 5000, run: 60_000, usd: 0.2, calls: 1, base: 5000, ship: 5 * 60_000 }
// 要整体右移才算的指标（下四分位也涨超容差）：尾巴受环境影响大、bot 自己的改动会让每条都慢的。
const SHIFT_KINDS = new Set(['ack'])

// 一份审计（一个任务的一代）→ { calls, base: { 阶段: [token…] }, events }。纯函数。
export const auditStatsOf = (text) => {
  let calls = 0
  let kind = null
  let wantBase = false
  const base = {}
  const sessions = new Set()
  for (const line of String(text || '').split('\n')) {
    const head = line.match(/^=== \S+ \S+ (\S+)/)
    if (head) { calls += 1; kind = head[1]; wantBase = true; continue }
    // 续会话（实施续分析、补救、补写结果文件）第一条消息带着前面整段对话，不算「开跑前装进去的」：只量新开的会话。
    if (line.startsWith('{"type":"system","subtype":"init"')) {
      const id = line.match(/"session_id":"([^"]+)"/)?.[1]
      if (id && sessions.has(id)) wantBase = false
      if (id) sessions.add(id)
      continue
    }
    if (!wantBase || !line.startsWith('{"type":"assistant"')) continue
    try {
      const usage = JSON.parse(line).message?.usage
      if (!usage) continue
      ;(base[kind] ||= []).push((usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0))
      wantBase = false
    } catch {
      // 半行（进程被杀时写断的）跳过
    }
  }
  return { calls, base, events: parseCostLog(text) }
}

// 发版端到端样本：账（shipE2ePath）∪ 部署等待登记现算（deployWatchDir），dev / test、核完了的、不算重开复测；at = 核完时刻。
const shipSamplesOf = ({ shipE2ePath, deployWatchDir, latency, auditsRoot, sinceMs, sleep }) => (shipE2ePath || deployWatchDir
  ? collectShipE2e({ e2ePath: shipE2ePath, watchDir: deployWatchDir, latency, auditsRoot, sinceMs, sleep })
    .filter((row) => SHIP_ENVS.includes(row.env) && !row.rerun && Number.isFinite(row.e2eMs) && Date.parse(row.checkedAt || '') >= sinceMs)
    .map((row) => ({ id: `ship:${row.id}`, at: Date.parse(row.checkedAt), shipE2eMs: shipAwakeMs(row, 'e2eMs'), ...(row.sleptMs?.e2eMs > 0 ? { shipSleptMs: row.sleptMs.e2eMs } : {}) }))
  : [])

// 跑一单（v2 交付那一行）扣掉这段里睡着的：{ runMs, runSleptMs? }；睡眠数据覆盖不到按原始。
const runOf = (record, sleep) => {
  const window = runWindowOf(record)
  if (!window) return null
  const slept = sleep ? sleptMsBetween(sleep, window[0], window[1]) : null
  return { runMs: awakeMs(record.runMs, slept), ...(slept > 0 ? { runSleptMs: slept } : {}) }
}

// 首句回话只量 bot 自己那段：扣「收到前」（eventLagMs）和睡着的时间。起点 = 交付时刻 − totalMs（两者同一个起点，lib/lark-latency）；
// 起点推不出来就只扣收到前。没有 ackMs（新一轮、没回过）返回 null。纯函数。
export const ackOf = (record, sleep) => {
  if (!Number.isFinite(record?.ackMs)) return null
  const lag = Math.min(record.ackMs, Math.max(0, Number(record.ingestParts?.eventLagMs) || 0))
  const origin = Date.parse(record.at || '') - record.totalMs
  const slept = sleep && Number.isFinite(origin) ? sleptMsBetween(sleep, origin, origin + record.ackMs) : null
  return { ackMs: awakeMs(record.ackMs - lag, slept), ...(slept > 0 ? { ackSleptMs: slept } : {}) }
}

// 读：时延记录 + 这些任务的审计（只翻 since 之后改过的审计文件），每个任务一条样本；给了发版端到端的账 / 登记目录再加每次发版一条。
// sleep：睡眠区间（lib/lark-sleep-intervals），给了跑一单 / 发版端到端扣掉睡着的时间。
export const readRegressSamples = ({ latencyPath, auditsRoot, shipE2ePath = null, deployWatchDir = null, now = Date.now(), recentHours = REGRESS_RECENT_HOURS, baselineDays = REGRESS_BASELINE_DAYS, sleep = null } = {}) => {
  const sinceMs = now - recentHours * 3_600_000 - baselineDays * 86_400_000
  const byId = new Map()
  const latency = readLatency({ path: latencyPath, sinceMs })
  for (const record of latency) {
    if (!record.id) continue
    const prev = byId.get(record.id)
    const run = runOf(record, sleep)
    const runSleptMs = run ? run.runSleptMs : prev?.runSleptMs
    const ack = prev?.ackMs != null ? { ackMs: prev.ackMs, ackSleptMs: prev.ackSleptMs } : ackOf(record, sleep)
    byId.set(record.id, {
      id: record.id,
      at: Date.parse(record.at),
      deliverable: record.deliverable || prev?.deliverable || null,
      ackMs: ack?.ackMs ?? null, // 第一轮的「收到」（扣过收到前 / 睡眠）
      ...(ack?.ackSleptMs ? { ackSleptMs: ack.ackSleptMs } : {}),
      runMs: run ? run.runMs : prev?.runMs ?? null, // 最近一轮
      ...(runSleptMs ? { runSleptMs } : {}),
    })
  }
  const files = new Map()
  for (const project of existsSync(auditsRoot || '') ? readdirSync(auditsRoot) : []) {
    let names = []
    try { names = readdirSync(join(auditsRoot, project)) } catch { continue }
    for (const name of names) {
      const m = name.match(/^(.*)-e\d+\.log$/)
      if (!m || !byId.has(m[1])) continue
      const path = join(auditsRoot, project, name)
      try { if (statSync(path).mtimeMs < sinceMs) continue } catch { continue }
      ;(files.get(m[1]) || files.set(m[1], []).get(m[1])).push(path)
    }
  }
  const tasks = [...byId.values()].map((sample) => {
    const stats = (files.get(sample.id) || []).map((path) => auditStatsOf(readFileSync(path, 'utf8')))
    if (!stats.length) return sample
    const base = {}
    for (const s of stats) for (const [kind, values] of Object.entries(s.base)) (base[kind] ||= []).push(...values)
    const usd = sessionIncrements(stats.flatMap((s, fileOrder) => s.events.map((e) => ({ ...e, fileOrder })))).reduce((sum, e) => sum + e.usd, 0)
    return { ...sample, usd, calls: stats.reduce((sum, s) => sum + s.calls, 0), base }
  })
  return [...tasks, ...shipSamplesOf({ shipE2ePath, deployWatchDir, latency, auditsRoot, sinceMs, sleep })]
}

// 这段时间上线的提交：已上线的 HEAD（runtime/lark-deployed-head.json）往回、运行分支第一父链上 since 之后的（合并提交的标题就是那一批的说明）。
export const deployedCommitsSince = ({ root, headFile, sinceMs, run = (args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 10_000 }) }) => {
  try {
    const head = JSON.parse(readFileSync(headFile, 'utf8')).head
    if (!head) return []
    const res = run(['log', '--first-parent', `--since=${new Date(sinceMs).toISOString()}`, '--format=%h %s', head])
    return res.status === 0 ? res.stdout.split('\n').filter(Boolean).map((line) => (line.length > 70 ? `${line.slice(0, 70)}…` : line)) : []
  } catch {
    return []
  }
}

// 分位数（线性插值；q=0.5 即中位）。
const quantile = (values, q) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!sorted.length) return null
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (pos - lo)
}
const median = (values) => quantile(values, 0.5)

// 样本 → 各指标的取值表 { key: { label, unit, values: [] } }。
const metricValues = (samples) => {
  const out = {}
  const add = (key, label, unit, value) => {
    if (!Number.isFinite(value)) return
    ;(out[key] ||= { label, unit, values: [] }).values.push(value)
  }
  for (const s of samples) {
    const del = s.deliverable || 'other'
    const delLabel = DELIVERABLE_LABELS[del] || del
    add('ack', '首句回话', 'ms', s.ackMs)
    add(`run:${del}`, `跑一单（${delLabel}）`, 'ms', s.runMs)
    add(`usd:${del}`, `每单花费（${delLabel}）`, 'usd', s.usd)
    add('calls', '每单调模型', 'calls', s.calls)
    add('ship', '发版端到端（发起 → 核完）', 'ms', s.shipE2eMs)
    for (const [kind, values] of Object.entries(s.base || {})) {
      if (!STAGE_LABELS[kind]) continue
      for (const value of values) add(`base:${kind}`, `开跑前上下文（${STAGE_LABELS[kind]}）`, 'tokens', value)
    }
  }
  return out
}

export const formatMetricValue = (unit, value) => {
  if (!Number.isFinite(value)) return '-'
  if (unit === 'ms') return value >= 60_000 ? `${(value / 60_000).toFixed(1)} 分钟` : `${(value / 1000).toFixed(1)} 秒`
  if (unit === 'usd') return `$${value.toFixed(2)}`
  if (unit === 'tokens') return `${Math.round(value / 1000)}k`
  return `${Math.round(value * 10) / 10} 趟`
}

// 两段比：每个指标一行 { key, label, recent, baseline, nRecent, nBaseline, change, regressed }。纯函数。
export const compareRegressWindows = ({ samples, now = Date.now(), recentHours = REGRESS_RECENT_HOURS, tolerance = REGRESS_TOLERANCE, min = REGRESS_MIN_SAMPLES }) => {
  const cut = now - recentHours * 3_600_000
  const recent = metricValues(samples.filter((s) => s.at >= cut))
  const baseline = metricValues(samples.filter((s) => s.at < cut))
  return [...new Set([...Object.keys(baseline), ...Object.keys(recent)])].sort().map((key) => {
    const r = recent[key]?.values || []
    const b = baseline[key]?.values || []
    const meta = recent[key] || baseline[key]
    const rm = median(r)
    const bm = median(b)
    const change = Number.isFinite(rm) && bm > 0 ? (rm - bm) / bm : null
    const need = MIN_BY_KIND[key.split(':')[0]] || min
    const enough = r.length >= need.recent && b.length >= need.baseline
    const floor = FLOORS[key.split(':')[0]] ?? 0
    const q1 = quantile(b, 0.25)
    const shiftChange = SHIFT_KINDS.has(key.split(':')[0]) && q1 > 0 ? (quantile(r, 0.25) - q1) / q1 : null
    const shifted = shiftChange == null || shiftChange > tolerance
    return { key, label: meta.label, unit: meta.unit, recent: rm, baseline: bm, nRecent: r.length, nBaseline: b.length, change, ...(shiftChange != null ? { shiftChange } : {}), enough, regressed: Boolean(enough && change > tolerance && rm - bm > floor && shifted) }
  })
}

// 体检那一行：{ id, level, text, action }；没有样本返回 null（这项不出现）。commits = 这段时间上线的提交（「短号 标题」）。
export const regressCheckOf = ({ samples, commits = [], now = Date.now(), recentHours = REGRESS_RECENT_HOURS, baselineDays = REGRESS_BASELINE_DAYS, tolerance = REGRESS_TOLERANCE }) => {
  if (!samples?.length) return null
  const all = compareRegressWindows({ samples, now, recentHours, tolerance })
  const window = `近 ${recentHours} 小时比之前 ${baselineDays} 天`
  // 发版端到端单出一行（体检第 10 项下面那行），不混进「变差了」的总句
  const ship = shipLineOf({ row: all.find((row) => row.key === 'ship'), recentHours, baselineDays })
  const rows = all.filter((row) => row.key !== 'ship')
  const worse = rows.filter((row) => row.regressed)
  if (!worse.length) {
    const compared = rows.filter((row) => row.enough).length
    return { id: 'regress', level: 'ok', text: `${window}：比了 ${compared} 项，没有变慢 / 变贵 / 变重的`, ...(ship ? { ship } : {}) }
  }
  const pct = (change) => `+${Math.round(change * 100)}%`
  const lines = worse.map((row) => `${row.label}中位 ${formatMetricValue(row.unit, row.baseline)} → ${formatMetricValue(row.unit, row.recent)}（${pct(row.change)}）`)
  const commitNote = commits.length ? `；这段时间上线的：${commits.slice(0, 6).join('；')}${commits.length > 6 ? ` 等 ${commits.length} 个` : ''}` : ''
  return {
    id: 'regress',
    level: 'warn',
    text: `${window}变差了：${lines.join('；')}${commitNote}`,
    action: 'node scripts/lark-regress.mjs 看全表和样本数；对着这段时间上线的提交找是哪一个，变重的先删再加；确认是合理变化就不用管（这条 24 小时只报一次）',
    ...(ship ? { ship } : {}),
  }
}

// 体检「发版端到端」那一行：之前 N 天中位 → 近 M 小时中位（样本数）；变慢了 warn。没有发版样本返回 null。纯函数。
export const shipLineOf = ({ row, recentHours = REGRESS_RECENT_HOURS, baselineDays = REGRESS_BASELINE_DAYS }) => {
  if (!row) return null
  const pct = Number.isFinite(row.change) ? `（${row.change >= 0 ? '+' : ''}${Math.round(row.change * 100)}%）` : ''
  const text = `发版端到端（发起 → 核完，${SHIP_ENVS.join(' / ')}）：之前 ${baselineDays} 天中位 ${formatDuration(row.baseline)}（${row.nBaseline} 次）→ 近 ${recentHours} 小时 ${formatDuration(row.recent)}（${row.nRecent} 次）${pct}${row.enough ? '' : '，样本不够不判'}`
  if (!row.regressed) return { id: 'regress-ship', level: 'ok', text }
  return { id: 'regress-ship', level: 'warn', text: `${text}，变慢了`, action: 'node scripts/lark-metrics.mjs --ship-e2e 看是哪一段（合进 → 部署完是 Jenkins；开测 → 领到是 worker 排队 / 排空重启；领到 → 核完是复测本身）（这条 24 小时只报一次）' }
}
