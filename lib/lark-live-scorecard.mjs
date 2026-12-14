/**
 * 线上指标（aven 11-05，docs/plan/plan-iteration-2026-11-05.md 批 1.1）：离线回放停了，准 / 快 / 省改从线上运行态算，
 * 每天附在 19:00 日报末尾，也可 `node scripts/lark-metrics.mjs --live [--days N]` 看任意天数。不跑模型、只读本机文件。
 *
 * 口径（验收线见方案 §0）：
 *   准  漏回：群里直接 @bot、30 分钟一句没回、巡检私信了负责人（义务 settledAs=notified）——线 0；
 *       重复回：同一条消息（anchor，没有按任务）同一句结论发了不止一次（多出来的条数）——线 0；
 *       回错人：结论回的那条消息有义务记着提问人，结论却 @ 了别人——线 0；
 *       另报：回了「收到」却没给结论（那一轮没给出结论记了欠 owed，或 4 小时逾期真私信提醒过负责人；巡检核过、判定不用提醒的不算）、没做成（failed）占比。
 *   快  首句：消息发出 → 回「收到」/ 第一句（ackMs）——线 中位 ≤ 47 秒（livesite 水平）；
 *       结论：消息发出 → 结果发出（totalMs），人问的答疑 / 实测——线 P90 ≤ 7 分钟（b6 水平）；改码、部署复测（发版后系统自己开的）单列不设线。
 *   省  审计日志里每次调用的 total_cost_usd 按会话取增量、归到任务（lib/lark-audit-cost），日报 / 汇总类系统任务不算。
 *   反馈 纠错条数与其中当场重答的（lib/lark-feedback-log 纠错清单）；负责人拍板次数与直接采纳率（放行 ÷（放行 + 改了再发））。
 *   分身 别人在群里找负责人的事里 bot 替他接了多少（代答覆盖率）、接完他有没有又接话；别人直接 @ 他的他自己回了几条（lib/lark-twin-ledger 观察账，aven 11-16）。
 * 纯函数；取数（读 jsonl / 义务 / 发件簿 / 审计）在 collectLiveFacts。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { auditCalls } from './lark-audit-cost.mjs'
import { adoptionOf, readCorrections, readDecisions } from './lark-feedback-log.mjs'
import { readLatency } from './lark-latency.mjs'
import { larkAuditsRoot, larkLatencyPath, larkLocalConfigPath, larkRuntimeDir } from './lark-paths.mjs'
import { obligationSinceMs, overdueReminded } from './lark-reply-obligation.mjs'
import { readTwinObservations, summarizeTwin } from './lark-twin-ledger.mjs'
import { MATURITY_WINDOW_MS, readShadowEvents, readTwinLabels, reduceShadow, renderShadowLine, shadowRespondedIds, summarizeShadow } from './lark-twin-shadow-state.mjs'

export const LIVE_LINES = Object.freeze({ ackP50Ms: 47_000, answerP90Ms: 7 * 60_000 })
// 回给提问人的实质回复（不含「收到」/ 进度 / 私信通知）。
export const CONCLUSION_PHASES = new Set(['done', 'blocked_ask', 'self_answer', 'ask_back', 'held_release', 'round_answer'])
// 答疑类结论：worker 代答 / 实测，加分类器一句自答（lark-routes-intake 记的 self_answer）；追问（ask_back）只算首句。
const ANSWER_LIKE = new Set(['answer', 'verification', 'self_answer'])
// 系统自己排的任务（日报 / 早报 / 运维固定动作）：不算进快 / 省。
const SYSTEM_DELIVERABLES = new Set(['daily', 'digest', 'ops', 'twin', 'said_promise'])
const isSystemTaskId = (id) => /^(?:daily|digest|twin|said)-/.test(String(id || ''))
// 发版后系统自己开的部署复测单（lib/lark-deploy-watch buildRetestTask，id = retest-<部署单>）：交付物也是 verification，但不是谁在问问题——
// 「快」里单列一行，不进「答疑 / 实测」（aven 11-28：近 7 天 61 条「答疑 / 实测」里 44 条是它）。
const isRetestTaskId = (id) => /^retest-/.test(String(id || ''))

const quantile = (values, q) => {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  return sorted.length ? sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] : null
}
const stats = (values) => {
  const finite = values.filter((v) => Number.isFinite(v))
  return { n: finite.length, p50: quantile(finite, 0.5), p90: quantile(finite, 0.9) }
}

// range：{ fromMs, toMs }，左闭右开。
const within = (range, at) => {
  const ms = Date.parse(at || '')
  return Number.isFinite(ms) && ms >= range.fromMs && ms < range.toMs
}

export const summarizeAccuracy = ({ obligations = [], outbox = [], range }) => {
  const addressed = obligations.filter((item) => within(range, item.addressedAt))
  const unanswered = addressed.filter((item) => item.settledAs === 'notified')
  // 回了「收到」却没给结论：那一轮没给出结论记了欠（owed），或 4 小时逾期真私信提醒过负责人；之后补发了结论的不算。
  // 巡检核过、判定不用提醒的（任务已了结 / 挂起等人 / 并进了别的单…）不算（aven 11-28：原先两种都写 overdueNotifiedAt、照单全收，近 7 天 12 条里 9 条是它）。
  // 旧数据（分开记之前的，分不出两种）：发件簿里有对应的 overdue 私信才算提醒过；「之后补发了结论」按时间比——结论发出时欠着的记号原先不清，
  // 后一轮草稿被扣（held）会把答过的又算进来。义务 / 发件簿各留 7 天，这次改动上线满 7 天后旧数据清完，这两处兼容就可以删。
  const overdueDms = outbox.filter((entry) => entry.phase === 'overdue' && !entry.gated)
  const hadOverdueDm = (item) => overdueDms.some((entry) => [item.id, ...(item.taskIds || [])].includes(entry.taskId) && Date.parse(entry.at || '') >= obligationSinceMs(item))
  const concludedSince = (item, at) => item.state === 'answered' || Date.parse(item.answeredAt || '') >= Date.parse(at)
  const owed = obligations.filter((item) => (within(range, item.owedAt) && !concludedSince(item, item.owedAt)) ||
    (within(range, item.overdueNotifiedAt) && overdueReminded(item, hadOverdueDm) && !concludedSince(item, item.overdueNotifiedAt)))
  const conclusions = outbox.filter((entry) => CONCLUSION_PHASES.has(entry.phase) && within(range, entry.at))
  const seen = new Map()
  for (const entry of conclusions) {
    const key = `${entry.chatId}|${entry.anchor || entry.taskId || ''}|${entry.hash}`
    seen.set(key, [...(seen.get(key) || []), entry])
  }
  const duplicates = [...seen.values()].filter((group) => group.length > 1).map((group) => ({ chatId: group[0].chatId, taskId: group[0].taskId, anchor: group[0].anchor || null, extra: group.length - 1 }))
  const askerOf = new Map(obligations.map((item) => [`${item.chatId}|${item.id}`, item.asker]))
  const wrongPerson = conclusions.filter((entry) => {
    const asker = entry.anchor ? askerOf.get(`${entry.chatId}|${entry.anchor}`) : null
    return Boolean(asker && entry.to && entry.to !== asker)
  }).map((entry) => ({ chatId: entry.chatId, taskId: entry.taskId, anchor: entry.anchor, to: entry.to }))
  return {
    addressed: addressed.length,
    unanswered: unanswered.map((item) => ({ chatId: item.chatId, id: item.id, text: item.text || null })),
    owed: owed.map((item) => ({ chatId: item.chatId, id: item.id })),
    duplicates,
    duplicateCount: duplicates.reduce((sum, d) => sum + d.extra, 0),
    wrongPerson,
  }
}

export const summarizeSpeed = ({ latency = [], range }) => {
  const records = latency.filter((r) => within(range, r.at) && !SYSTEM_DELIVERABLES.has(r.deliverable) && !isSystemTaskId(r.id))
  const asked = records.filter((r) => !isRetestTaskId(r.id))
  return {
    ack: stats(asked.map((r) => r.ackMs)),
    answer: stats(asked.filter((r) => ANSWER_LIKE.has(r.deliverable)).map((r) => r.totalMs)),
    change: stats(asked.filter((r) => r.deliverable === 'change').map((r) => r.totalMs)),
    retest: stats(records.filter((r) => isRetestTaskId(r.id)).map((r) => r.totalMs)),
  }
}

// calls：auditCalls 的输出（{ taskId, at(ms), usd }）。summaryOf：任务 id → 标题（取不到为 null）。
export const summarizeCost = ({ calls = [], range, summaryOf = () => null }) => {
  const byTask = new Map()
  for (const call of calls) {
    if (isSystemTaskId(call.taskId) || !(call.at >= range.fromMs && call.at < range.toMs)) continue
    byTask.set(call.taskId, (byTask.get(call.taskId) || 0) + (call.usd || 0))
  }
  const totals = [...byTask.entries()].map(([taskId, usd]) => ({ taskId, usd }))
  const top = totals.sort((a, b) => b.usd - a.usd)[0] || null
  return {
    tasks: totals.length,
    totalUsd: totals.reduce((sum, t) => sum + t.usd, 0),
    p50Usd: quantile(totals.map((t) => t.usd), 0.5),
    top: top ? { ...top, summary: summaryOf(top.taskId) } : null,
  }
}

export const summarizeFeedback = ({ corrections = [], decisions = [], range }) => {
  const today = decisions.filter((d) => within(range, d.at))
  const counts = Object.fromEntries(['release', 'revise', 'decline', 'resume', 'instruct'].map((kind) => [kind, today.filter((d) => d.kind === kind).length]))
  const inRange = corrections.filter((c) => within(range, c.at))
  return {
    corrections: inRange.length,
    correctedLive: inRange.filter((c) => c.action === 'rerun' || c.action === 'resume').length,
    openCorrections: corrections.filter((c) => c.status === 'open').length,
    decisions: today.length,
    counts,
    adoption: adoptionOf(today),
  }
}

// taskCounts：{ total, failed }（调用方按日报的任务口径算好传进来，避免两处口径分叉）。
export const buildScorecard = ({ range, latency, obligations, outbox, calls, corrections, decisions, twin = [], principalOpenId = null, shadow = [], labels = {}, taskCounts = null, summaryOf }) => ({
  range,
  accuracy: { ...summarizeAccuracy({ obligations, outbox, range }), taskCounts },
  speed: summarizeSpeed({ latency, range }),
  cost: summarizeCost({ calls, range, summaryOf }),
  feedback: summarizeFeedback({ corrections, decisions, range }),
  // 分身旁观按「截至区间末尾的最近一周」算（成熟看一周的量），不跟日报的当天走。
  shadow: summarizeShadow({ states: reduceShadow(shadow), labels, range: { fromMs: range.toMs - MATURITY_WINDOW_MS, toMs: range.toMs } }),
  twin: summarizeTwin({ observations: twin, conclusions: (outbox || []).filter((entry) => CONCLUSION_PHASES.has(entry.phase)), range, principalOpenId, respondedIds: shadowRespondedIds(reduceShadow(shadow)) }),
})

// ── 渲染 ───────────────────────────────────────────────────

const EMPTY = '--'
export const formatDuration = (ms) => {
  if (!Number.isFinite(ms)) return EMPTY
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)} 分`
  return `${(ms / 3_600_000).toFixed(1)} 小时`
}
const usd = (value) => (Number.isFinite(value) ? `$${value.toFixed(2)}` : EMPTY)
const mark = (ok) => (ok === null ? '' : ok ? ' ✅' : ' ⚠️')
const pct = (rate) => (rate === null ? EMPTY : `${Math.round(rate * 100)}%`)

// 分身一行：别人找负责人的事 = bot 替他接的 + 直接 @ 他的。观察账一条都没有、bot 也没替他答过别人 → 只说还没有记录（不编 0%）。
export const renderTwinLine = (t) => {
  if (!t.recorded && !t.botForOthers) return '- 分身：还没有记录（别人在群里 @你、你在群里回话，11-16 起记）'
  const total = t.botForOthers + t.asked
  if (!total) return `- 分身：没人在群里找你；记下你在群里说的 ${t.said} 句`
  const bot = `bot 替你接了 ${t.botForOthers}${t.botForOthers ? `（之后你又接话 ${t.steppedIn}）` : ''}`
  const forwarded = t.forwarded ? `，其中转给 bot ${t.forwarded}` : ''
  const direct = `直接 @你 ${t.asked}${t.asked ? `（你回了 ${t.replied}${t.replied && t.replyP50Ms !== null ? `，中位 ${formatDuration(t.replyP50Ms)}` : ''}${forwarded}；没见你回 ${t.noReply}）` : ''}`
  return `- 分身：别人找你 ${total} 条——${bot}，${direct}；代答覆盖率 ${pct(t.coverage)}；记下你在群里说的 ${t.said} 句`
}

export const renderScorecard = (card, { title = '线上指标（今天）' } = {}) => {
  const { accuracy: a, speed: s, cost: c, feedback: f, twin: t } = card
  const missOk = a.unanswered.length === 0 && a.duplicateCount === 0 && a.wrongPerson.length === 0
  const failed = a.taskCounts?.total ? `；没做成 ${a.taskCounts.failed}/${a.taskCounts.total}` : ''
  const lines = [
    `${title}`,
    `- 准：群里 @bot ${a.addressed} 条，漏回 ${a.unanswered.length}、重复回 ${a.duplicateCount}、回错人 ${a.wrongPerson.length}${a.addressed || a.duplicateCount || a.wrongPerson.length ? mark(missOk) : ''}；回了「收到」没给结论 ${a.owed.length}${failed}`,
  ]
  const ackOk = s.ack.n ? s.ack.p50 <= LIVE_LINES.ackP50Ms : null
  const answerOk = s.answer.n ? s.answer.p90 <= LIVE_LINES.answerP90Ms : null
  const speed = [
    `首句中位 ${formatDuration(s.ack.p50)}（线 ≤47 秒）${mark(ackOk)}`,
    `答疑 / 实测结论中位 ${formatDuration(s.answer.p50)}、P90 ${formatDuration(s.answer.p90)}（线 P90 ≤7 分）${mark(answerOk)}`,
    ...(s.change.n ? [`改码结论中位 ${formatDuration(s.change.p50)}`] : []),
    ...(s.retest?.n ? [`部署复测 ${s.retest.n} 条：中位 ${formatDuration(s.retest.p50)}、P90 ${formatDuration(s.retest.p90)}`] : []),
  ]
  lines.push(s.ack.n || s.answer.n || s.change.n || s.retest?.n ? `- 快：${speed.join('；')}` : '- 快：没有交付记录')
  lines.push(c.tasks
    ? `- 省：${c.tasks} 单共 ${usd(c.totalUsd)}，每单中位 ${usd(c.p50Usd)}，最贵 ${usd(c.top.usd)}（${c.top.summary || c.top.taskId}）`
    : '- 省：没有模型花费')
  const decided = f.decisions
    ? `你拍板 ${f.decisions} 次（放行 ${f.counts.release}、改了再发 ${f.counts.revise}、不做 ${f.counts.decline}、续跑 ${f.counts.resume}、指示 ${f.counts.instruct}），直接采纳率 ${pct(f.adoption.rate)}`
    : '你没拍板过'
  lines.push(`- 反馈：纠错 ${f.corrections} 条（当场重答 ${f.correctedLive}，根因没处理的共 ${f.openCorrections}）；${decided}`)
  if (t) lines.push(renderTwinLine(t))
  const shadowLine = card.shadow ? renderShadowLine(card.shadow) : null
  if (shadowLine) lines.push(shadowLine)
  for (const item of a.unanswered.slice(0, 3)) lines.push(`  · 漏回：${item.text || item.id}`)
  for (const item of a.duplicates.slice(0, 3)) lines.push(`  · 重复回：任务 ${item.taskId || item.anchor}（多发 ${item.extra} 次）`)
  for (const item of a.wrongPerson.slice(0, 3)) lines.push(`  · 回错人：任务 ${item.taskId || item.anchor}`)
  return lines
}

// ── 取数 ───────────────────────────────────────────────────

const readJsonDir = (dir) => (existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')) : []).flatMap((name) => {
  try {
    return [JSON.parse(readFileSync(join(dir, name), 'utf8'))]
  } catch {
    return []
  }
})
const readJsonlDir = (dir) => (existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.jsonl')) : []).flatMap((name) => readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean).flatMap((line) => {
  try {
    return [JSON.parse(line)]
  } catch {
    return []
  }
}))

// 只读真实运行态（义务 / 发件簿各留 7 天，时延 / 反馈 jsonl 不清）。runtimeDir 可指到别处（测试 / 看别的实例）。
const EMPTY_FACTS = Object.freeze({ latency: [], obligations: [], outbox: [], calls: [], corrections: [], decisions: [], twin: [], principalOpenId: null, shadow: [], labels: {} })
// node --test 下没指定目录：不读真实运行态（日报单测走 REAL_DEPS 时也不受本机数据影响）。
export const collectLiveFacts = ({ runtimeDir = null, sinceMs = 0 } = {}) => {
  if (!runtimeDir && process.env.NODE_TEST_CONTEXT && !process.env.LARK_RUNTIME_DIR) return { ...EMPTY_FACTS }
  return readLiveFacts({ runtimeDir: runtimeDir || larkRuntimeDir, sinceMs })
}
const readLiveFacts = ({ runtimeDir, sinceMs }) => ({
  latency: readLatency({ path: runtimeDir === larkRuntimeDir ? larkLatencyPath : join(runtimeDir, 'lark-latency.jsonl'), sinceMs }),
  obligations: readJsonDir(join(runtimeDir, 'lark-obligations')).flatMap((byId) => Object.values(byId || {})),
  outbox: readJsonlDir(join(runtimeDir, 'lark-outbox')),
  calls: auditCalls(runtimeDir === larkRuntimeDir ? larkAuditsRoot : join(runtimeDir, 'lark-audits')).filter((call) => call.at >= sinceMs),
  corrections: readCorrections({ path: runtimeDir === larkRuntimeDir ? null : join(runtimeDir, 'lark-corrections.jsonl') }),
  decisions: readDecisions({ path: runtimeDir === larkRuntimeDir ? null : join(runtimeDir, 'lark-decisions.jsonl'), sinceMs }),
  // 观察账不按 sinceMs 截：区间末尾 @ 负责人的那条，他的回话可能落在区间外；配对在 summarizeTwin 里按窗口做。
  twin: readTwinObservations({ path: runtimeDir === larkRuntimeDir ? null : join(runtimeDir, 'lark-twin-observations.jsonl') }),
  principalOpenId: principalOf(runtimeDir === larkRuntimeDir ? larkLocalConfigPath : join(runtimeDir, 'lark-bot.local.json')),
  // 分身旁观打分（lib/lark-twin-shadow-state）：判断 / 对分事件不按 sinceMs 截（对分晚 24 小时才落），按问的时间归区间；aven 的标注覆盖标准答案。
  shadow: readShadowEvents({ path: runtimeDir === larkRuntimeDir ? null : join(runtimeDir, 'lark-twin-shadow.jsonl') }),
  labels: readTwinLabels(runtimeDir === larkRuntimeDir ? {} : { path: join(runtimeDir, 'lark-twin-labels.json') }),
})
// 负责人的 open_id（运行配置 notifyOpenId）：读不到返回 null，summarizeTwin 自己从观察账兜底。
const principalOf = (configPath) => {
  try {
    return JSON.parse(readFileSync(configPath, 'utf8')).notifyOpenId || null
  } catch {
    return null
  }
}
