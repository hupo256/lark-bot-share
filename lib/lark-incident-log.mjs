/**
 * 乌龙台账（aven 11-18：「这两天 bot 发生了几次乌龙，要么显得 bot 很不 AI，要么产生严重、低级的 bug，要反应在日报里，还要简单说明下解决方案」）。
 * 两种来源，日报私发那份合在一节里列（lib/lark-daily-report）：
 *   ① 台账 runtime/lark-incidents.jsonl：会话里修完线上乌龙用 scripts/lark-incident.mjs 记一条（AGENTS.md），
 *      一条 = 那天 + 类型（not-ai 不够 AI / bug 低级 bug）+ 现象一句 + 解决方案一句 + 修复提交；
 *   ② 负责人私信「纠错」开的纠错修复单（runtime/lark-self-fix，kind=correction）：不另记，直接读工单（现象 = 纠正原话，解决 = AI 的修复摘要）。
 * 修好没修好按修复提交算：都进了已上线的 HEAD（runtime/lark-deployed-head.json）= 已上线；提交了还没上线 = 待上线；没提交 = 还没修。
 * 哪些进当天日报：那天出的；加上更早出、但在上一份日报发出之后才记上的（补记，只出现一次）。
 */
import { existsSync, readFileSync } from 'node:fs'

import { append, readJsonl, resolvePath } from './lark-feedback-log.mjs'
import { larkBotRoot, larkDeployedHeadPath, larkIncidentsPath } from './lark-paths.mjs'
import { localDateKey } from './lark-daily-schedule.mjs'
import { listTickets } from './lark-self-fix-store.mjs'

export const INCIDENT_KINDS = { 'not-ai': '不够 AI', bug: '低级 bug' }
const MAX_LINES = 12
const LATE_DAYS = 7
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const clip = (text, n) => {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > n ? `${value.slice(0, n - 1)}…` : value
}

// ── 台账读写 ───────────────────────────────────────────────

const incidentsPath = (path) => resolvePath(path, larkIncidentsPath, 'LARK_INCIDENTS_PATH')

// 一条台账记录；字段不对返回 { error }（脚本照原样报给人）。
// messageIds：出洋相的那几条消息（发出去的 om_ id），冻结成回归题候选按它找那次的原样输入（scripts/lark-fixture-candidate.mjs）。
export const incidentRecord = ({ date, kind, what, fix, commits = [], messageIds = [], now = Date.now() }) => {
  if (!DATE_RE.test(String(date || ''))) return { error: `date 要 YYYY-MM-DD：${date}` }
  if (!INCIDENT_KINDS[kind]) return { error: `kind 只能是 ${Object.keys(INCIDENT_KINDS).join(' / ')}：${kind}` }
  if (!String(what || '').trim() || !String(fix || '').trim()) return { error: '现象（--what）和解决方案（--fix）都要写' }
  return { at: new Date(now).toISOString(), id: `inc-${now}`, date, kind, what: String(what).trim(), fix: String(fix).trim(), commits: [...new Set(commits.filter(Boolean))], ...(messageIds.length ? { messageIds: [...new Set(messageIds.filter(Boolean).map(String))] } : {}) }
}

export const appendIncident = (record, { path = null, log = console.log } = {}) => append(incidentsPath(path), record, log)
export const readIncidents = ({ path = null } = {}) => readJsonl(incidentsPath(path), 0)

// ── 修复状态 ───────────────────────────────────────────────

// 提交是否进了已上线的 HEAD：true / false；上线记录或 git 读不到为 null。run：同步跑 git 的（worker / 脚本传 spawnSync；gateway 走不了同步子进程，
// 不传 run）。不给 run 一律 null。
export const deployedChecker = ({ root = larkBotRoot, headFile = larkDeployedHeadPath, run = null } = {}) => {
  if (!run) return () => null
  let head = null
  try {
    head = existsSync(headFile) ? JSON.parse(readFileSync(headFile, 'utf8')).head || null : null
  } catch {
    head = null
  }
  return (sha) => {
    if (!head) return null
    const out = run(['-C', root, 'merge-base', '--is-ancestor', sha, head])
    return out.status === 0 ? true : out.status === 1 ? false : null
  }
}

export const commitsState = (commits, isDeployed) => {
  if (!commits?.length) return '还没修'
  const states = commits.map((sha) => isDeployed(sha))
  if (states.every((state) => state === true)) return '已上线'
  return states.some((state) => state === false) ? '已提交，待上线' : '已提交'
}

// 纠错修复单的状态（lib/lark-self-fix-run）：合进运行分支了再按提交看上没上线。
const ticketState = (ticket, isDeployed) => {
  if (ticket.status === 'applied') return ticket.commit ? commitsState([ticket.commit], isDeployed) : '已合进运行分支'
  if (ticket.status === 'ready') return '修好了，等合进运行分支'
  if (ticket.status === 'pending' || ticket.status === 'running') return '在修'
  if (ticket.status === 'reported') return ticket.knowledgeAdded || ticket.peopleLearned?.length ? '补了固定知识，没改代码' : '没改代码'
  return `没修成：${clip(ticket.reason, 40) || ticket.status}`
}

// ── 挑当天日报的那几条 ─────────────────────────────────────

// incidents：台账记录；tickets：自修工单（只取纠错单）。prevSentAt：上一份日报发出的时间（毫秒，没有为 0）。
export const pickIncidents = ({ incidents = [], tickets = [], date, prevSentAt = 0, isDeployed = () => null }) => {
  const minDate = localDateKey(Date.parse(`${date}T12:00:00`) - LATE_DAYS * 86_400_000)
  const wanted = (day, at) => day === date || (day < date && day >= minDate && Date.parse(at || '') > prevSentAt)
  const fromLedger = incidents
    .filter((item) => DATE_RE.test(item.date || '') && wanted(item.date, item.at))
    .map((item) => ({ date: item.date, at: item.at, label: INCIDENT_KINDS[item.kind] || item.kind, what: item.what, fix: item.fix, state: commitsState(item.commits, isDeployed) }))
  const fromTickets = tickets
    .filter((ticket) => ticket.kind === 'correction' && ticket.createdAt)
    .map((ticket) => ({ ticket, day: localDateKey(Date.parse(ticket.createdAt)) }))
    .filter(({ ticket, day }) => wanted(day, ticket.createdAt))
    .map(({ ticket, day }) => ({ date: day, at: ticket.createdAt, label: '纠错', what: ticket.correction?.body || ticket.fingerprint?.label, fix: ticket.ai?.summary || '', state: ticketState(ticket, isDeployed) }))
  return [...fromLedger, ...fromTickets].sort((a, b) => (a.date === b.date ? String(a.at).localeCompare(String(b.at)) : a.date === date ? -1 : b.date === date ? 1 : a.date.localeCompare(b.date)))
}

export const renderIncidentSection = ({ items, date, ok = true, reason = '' }) => {
  if (!ok) return [`乌龙台账这次没读到：${reason}`]
  if (!items.length) return ['乌龙：今天没有']
  const today = items.filter((item) => item.date === date).length
  const late = items.length - today
  const lines = [`乌龙：今天 ${today} 起${late ? `，补记之前的 ${late} 起` : ''}`]
  for (const item of items.slice(0, MAX_LINES)) {
    const when = item.date === date ? '' : `${item.date.slice(5)} `
    lines.push(`- 【${item.label}】${when}${clip(item.what, 90)}（${item.state}）`)
    if (item.fix) lines.push(`  · 解决：${clip(item.fix, 90)}`)
  }
  if (items.length > MAX_LINES) lines.push(`- 还有 ${items.length - MAX_LINES} 起`)
  return lines
}

// 日报用：读台账 + 纠错单，挑当天的，渲染成一节。读坏了只说一句，不挡日报。
export const incidentSection = ({ date, prevSentAt = 0, deps = {} }) => {
  const { read = () => readIncidents(), tickets = () => listTickets(), isDeployed = deployedChecker() } = deps
  try {
    return renderIncidentSection({ items: pickIncidents({ incidents: read(), tickets: tickets(), date, prevSentAt, isDeployed }), date })
  } catch (error) {
    return renderIncidentSection({ items: [], date, ok: false, reason: clip(error?.message || error, 80) })
  }
}
