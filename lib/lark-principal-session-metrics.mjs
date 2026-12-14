/**
 * 负责人私信会话试运行每天看的数（docs/plan/plan-principal-session-2026-12-10.md 步骤 4）。纯函数，不读文件；读数据和打印在 scripts/lark-principal-session-report.mjs。
 * 新路：runtime/lark-principal-session-runs.jsonl，每趟会话一行（字段见 RUN_FIELDS，由接线的地方写）。
 * 老路：同一种私信以前走「前台 + 执行器」，从前台账 / 发件簿 / 交付时延账 / 审计花费拼成同样的一行，两边过同一个 summarizeItems——口径只有一份。
 * 拿不到的一律 null，汇总时另数「几条没有」，不按 0 算、不补猜的值。
 */
import { severityOf } from './lark-twin-tally.mjs'

// 每趟会话写一行。时刻是 ISO 串，时长是毫秒；没有的写 null。
export const RUN_FIELDS = Object.freeze({
  scope: 'group（群里 @bot / 回复 bot、同事私信 bot）/ twin（分身代接）；没写 = aven 私信',
  at: '这趟收尾的时刻',
  messageAt: '他那条私信发出的时刻（按它归天；没写按 at）',
  taskId: '这条私信的任务 id',
  messageId: '这条私信的消息 id',
  sessionId: 'claude 会话 id；没起来为 null',
  resumed: '是不是续的旧会话（true / false）',
  act: 'done / change / ship / ask / legacy',
  ms: '会话进程用时',
  firstSayMs: '私信发出 → 第一句私信到他；一句没发为 null',
  usd: '这一趟的花费（续会话只算这趟的增量，不是累计）',
  contextTokens: '这趟结束时会话上下文有多长',
  turns: '这趟几轮',
  fellBack: '退回老路没有（true / false）',
  acted: '做成几个对外动作（数组按长度算，true 算 1）',
  reason: '退回老路 / 反问的原因；没有为 null',
  error: '会话进程出的错；没有为 null',
})

const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const msOf = (value) => (typeof value === 'number' ? value : Date.parse(value || ''))
const actedCount = (value) => (Array.isArray(value) ? value.length : value === true ? 1 : value === false ? 0 : num(value))
const firstLine = (text) => String(text || '').split('\n')[0].trim().slice(0, 80)

export const dayOf = (at) => (Number.isFinite(msOf(at)) ? new Date(msOf(at)).toLocaleDateString('sv-SE') : null)

/** runs.jsonl 的一行 → 统一的一条；没有时刻的行不要（返回 null）。 */
export const sessionItemOf = (row) => {
  const at = row?.messageAt || row?.at
  if (!Number.isFinite(msOf(at))) return null
  const fellBack = row.fellBack === true
  return {
    road: 'session', scope: row.scope || 'dm', at, messageId: row.messageId || null, taskId: row.taskId || null, sessionId: row.sessionId || null,
    resumed: typeof row.resumed === 'boolean' ? row.resumed : null, act: row.act || null,
    firstSayMs: num(row.firstSayMs), firstRealSayMs: num(row.firstSayMs), usd: num(row.usd), usdPartial: false,
    contextTokens: num(row.contextTokens), turns: num(row.turns), acted: actedCount(row.acted),
    fellBack, fellBackWhy: fellBack ? firstLine(row.reason || row.error) || '没写原因' : null, failed: Boolean(row.error),
  }
}

// 发件簿里「收到，当作对……的指示处理」这种代码拼的回执：老路的第一句常常是它。
export const CANNED_PHASES = Object.freeze(['ack'])

/**
 * 老路一条私信 → 同样的一条。
 *   fronts   lark-front-shadow.jsonl 的行：负责人私信触发的（dm / principal_private），一条消息可能前台跑了几趟，花费相加
 *   outbox   两份私信发件簿（负责人 open_id 那份 + 会话那份）：回在这条下的、或挂在这条的任务上的，第一条算第一句。他的 bot 条目只留 7 天
 *   latency  lark-latency.jsonl：发件簿过期了用 ackMs（发出 → 回「收到」）顶
 *   replies  镜像里 bot 引用这条回的消息 [{ at, replyTo }]：前两样都没有时用
 *   calls    lib/lark-audit-cost auditCalls：执行器花费；审计也只留几天，callsFromMs 之前的单执行器花费算没有（usdPartial）
 */
export const oldRoadItems = ({ fronts = [], outbox = [], latency = [], replies = [], calls = [], callsFromMs = Infinity }) => {
  const byMessage = new Map()
  for (const row of fronts) {
    if (!row?.fromPrincipal || !['dm', 'principal_private'].includes(row.trigger) || !row.id) continue
    byMessage.set(row.id, [...(byMessage.get(row.id) || []), row])
  }
  return [...byMessage].map(([id, rows]) => {
    const at = rows[0].messageCreatedAt || rows[0].createdAt || rows[0].at
    const sentMs = msOf(at)
    const said = outbox.filter((entry) => !entry.gated && (entry.anchor === id || entry.taskId === id) && msOf(entry.at) >= sentMs).sort((a, b) => msOf(a.at) - msOf(b.at))
    const real = said.find((entry) => !CANNED_PHASES.includes(entry.phase))
    const delivered = latency.filter((entry) => entry.id === id && entry.stage !== 'ingest')
    const replied = replies.filter((entry) => entry.replyTo === id && msOf(entry.at) >= sentMs).sort((a, b) => msOf(a.at) - msOf(b.at))[0]
    // 发件簿里没有时，「收到」是不是代码拼的认不出来：两种第一句都按它算
    const fallbackMs = num(delivered.find((entry) => num(entry.ackMs) != null)?.ackMs) ?? (replied ? msOf(replied.at) - sentMs : null)
    const frontUsd = rows.map((row) => num(row.new?.usd)).filter((usd) => usd != null)
    const runUsd = calls.filter((call) => String(call.taskId || '').includes(id)).map((call) => num(call.usd) || 0)
    return {
      road: 'old', at, messageId: id, taskId: id, sessionId: null, resumed: null, act: rows.at(-1).new?.action || null,
      firstSayMs: said.length ? msOf(said[0].at) - sentMs : fallbackMs,
      firstRealSayMs: real ? msOf(real.at) - sentMs : said.length ? null : fallbackMs,
      usd: frontUsd.length ? [...frontUsd, ...runUsd].reduce((sum, usd) => sum + usd, 0) : null, usdPartial: sentMs < callsFromMs,
      contextTokens: null, turns: null, acted: null, fellBack: null, fellBackWhy: null,
      failed: outbox.some((entry) => entry.taskId === id && /(?:^|_)failed$/.test(entry.phase || '')) || delivered.some((entry) => entry.status === 'failed'),
    }
  }).sort((a, b) => msOf(a.at) - msOf(b.at))
}

const sorted = (values) => values.filter((value) => num(value) != null).sort((a, b) => a - b)
const sumOf = (values) => sorted(values).reduce((sum, value) => sum + value, 0)
const median = (values) => {
  const list = sorted(values)
  return list.length ? list[Math.floor((list.length - 1) / 2)] : null
}
const spread = (values) => {
  const list = sorted(values)
  return { known: list.length, missing: values.length - list.length, median: median(list), mean: list.length ? sumOf(list) / list.length : null, max: list.at(-1) ?? null }
}

/** 一段会话接了几条私信的分布：{ 1: 几段, 2: 几段, … }（只数有会话 id 的）。 */
export const messagesPerSession = (items) => {
  const bySession = new Map()
  for (const item of items) if (item.sessionId) bySession.set(item.sessionId, (bySession.get(item.sessionId) || 0) + 1)
  const out = {}
  for (const count of bySession.values()) out[count] = (out[count] || 0) + 1
  return out
}

/**
 * aven 纠正了几次。两个来源，只按结构认：
 *   ledger   纠错台账 lark-corrections.jsonl：他私信「纠错 / 这条不对」或在会话里说了被记下的（测试那种不算）
 *   recalled 发件簿里这些单发出去、后来被撤回的；外加改过 / 撤回事件（lark-twin-shadow 的 amended）
 * onRoad = 指得到这批私信的（台账的任务 id / 引用 / 点名的消息，对得上这批的消息、任务、或它们发出去的话）；
 * 对不上的另列 elsewhere（他在纠别的事），不混进来。同一句话既记了台账又被撤回只算一次。
 */
export const correctionsOn = ({ items, corrections = [], outbox = [], amended = [], within = () => true }) => {
  const ids = new Set(items.flatMap((item) => [item.messageId, item.taskId]).filter(Boolean))
  const sent = outbox.filter((entry) => entry.messageId && (ids.has(entry.taskId) || ids.has(entry.anchor)))
  const keyOf = new Map([...[...ids].map((id) => [id, id]), ...sent.map((entry) => [entry.messageId, entry.messageId])])
  const hits = new Map()
  let elsewhere = 0
  for (const row of corrections.filter((item) => item && item.status !== 'test' && within(item.at))) {
    const refs = [row.replyTo, row.task?.id, ...(row.messageIds || []), ...(row.links || [])].filter(Boolean).map(String)
    // 他那句纠错本身也是一条私信：引用对不上时不拿它自己当「被纠的那条」
    const key = [...keyOf.keys()].find((id) => refs.some((ref) => ref.includes(id)))
    if (!key) elsewhere += 1
    else hits.set(key, hits.get(key) === 'major' ? 'major' : severityOf(row))
  }
  const changed = [...sent.filter((entry) => entry.recalled && within(entry.recalled)).map((entry) => [entry.messageId, 'major']), ...amended.filter((event) => event.messageId && within(event.at) && sent.some((entry) => entry.messageId === event.messageId)).map((event) => [event.messageId, event.how === 'recalled' ? 'major' : 'minor'])]
  for (const [key, severity] of changed) if (!hits.has(key)) hits.set(key, severity)
  return { onRoad: hits.size, major: [...hits.values()].filter((severity) => severity === 'major').length, elsewhere }
}

/** 一批私信（一天 / 一段）的数。新路老路同一个函数；老路没有的项是 null。 */
export const summarizeItems = (items, corrections = null) => {
  const resumedKnown = items.filter((item) => item.resumed != null)
  const fellKnown = items.filter((item) => item.fellBack != null)
  const reasons = {}
  for (const item of items) if (item.fellBack) reasons[item.fellBackWhy] = (reasons[item.fellBackWhy] || 0) + 1
  const usd = spread(items.map((item) => item.usd))
  const fullUsd = items.filter((item) => !item.usdPartial).map((item) => item.usd)
  const full = spread(fullUsd)
  return {
    count: items.length,
    resumed: resumedKnown.length ? { count: resumedKnown.filter((item) => item.resumed).length, of: resumedKnown.length } : null,
    firstSay: spread(items.map((item) => item.firstSayMs)),
    // 去掉代码拼的「收到」之后的第一句：两条路真能比的是这个
    firstRealSay: spread(items.map((item) => item.firstRealSayMs)),
    fellBack: fellKnown.length ? { count: fellKnown.filter((item) => item.fellBack).length, reasons } : null,
    failed: items.filter((item) => item.failed).length,
    usd: { ...usd, total: usd.known ? sumOf(items.map((item) => item.usd)) : null },
    // 花费账全的那几条（老路 = 前台 + 执行器都还查得到的）：两条路比花费只看这一行
    usdFull: { ...full, total: full.known ? sumOf(fullUsd) : null },
    context: spread(items.map((item) => item.contextTokens)),
    turns: spread(items.map((item) => item.turns)),
    perSession: messagesPerSession(items),
    acts: items.reduce((all, item) => (item.act ? { ...all, [item.act]: (all[item.act] || 0) + 1 } : all), {}),
    corrections,
  }
}

/** 按天：[{ day, ...summarizeItems }]，只出有私信的那几天。sources = { corrections, outbox, amended }。 */
export const byDay = (items, sources = {}) => [...new Set(items.map((item) => dayOf(item.at)))].filter(Boolean).sort().map((day) => ({
  day,
  ...summarizeItems(items.filter((item) => dayOf(item.at) === day), correctionsOn({ ...sources, items, within: (at) => dayOf(at) === day })),
}))

// ── 打印 ─────────────────────────────────────────────

const NONE = '没有'
const sec = (ms) => (ms == null ? NONE : `${(ms / 1000).toFixed(ms < 100_000 ? 1 : 0)} 秒`)
const money = (value) => (value == null ? NONE : `$${value.toFixed(2)}`)
const kilo = (value) => (value == null ? NONE : `${Math.round(value / 1000)}k`)
const missing = (part) => (part.known && part.missing ? `（${part.missing} 条没有）` : '')
const pairs = (map, word) => Object.entries(map).map(([key, count]) => word(key, count)).join('、')

/** 一行一项：[名字, 值]。两条路并排时按名字对齐。 */
export const summaryRows = (sum) => [
  ['条数', String(sum.count)],
  ['续会话', sum.resumed ? `${sum.resumed.count}/${sum.resumed.of}（${Math.round((sum.resumed.count / sum.resumed.of) * 100)}%）` : NONE],
  ['第一句多久到（中位 / 最慢）', sum.firstSay.known ? `${sec(sum.firstSay.median)} / ${sec(sum.firstSay.max)}${missing(sum.firstSay)}` : NONE],
  ['去掉代码拼的「收到」', sum.firstRealSay.known ? `${sec(sum.firstRealSay.median)} / ${sec(sum.firstRealSay.max)}${missing(sum.firstRealSay)}` : NONE],
  ['退回老路', sum.fellBack ? `${sum.fellBack.count}${sum.fellBack.count ? `：${pairs(sum.fellBack.reasons, (why, count) => `${why} ×${count}`)}` : ''}` : NONE],
  ['没做成', String(sum.failed)],
  ['花费（合计 / 平均 / 中位 / 最贵）', sum.usd.known ? `${money(sum.usd.total)} / ${money(sum.usd.mean)} / ${money(sum.usd.median)} / ${money(sum.usd.max)}${missing(sum.usd)}` : NONE],
  ['其中账全的', sum.usdFull.known ? `${sum.usdFull.known} 条：${money(sum.usdFull.total)} / ${money(sum.usdFull.mean)} / ${money(sum.usdFull.median)} / ${money(sum.usdFull.max)}` : NONE],
  ['会话长度（上下文 中位 / 最长）', sum.context.known ? `${kilo(sum.context.median)} / ${kilo(sum.context.max)}${missing(sum.context)}` : NONE],
  ['一趟几轮（中位 / 最多）', sum.turns.known ? `${sum.turns.median} / ${sum.turns.max}` : NONE],
  ['一段会话接几条', Object.keys(sum.perSession).length ? pairs(sum.perSession, (messages, count) => `${messages} 条 ×${count} 段`) : NONE],
  ['aven 纠正', sum.corrections ? `${sum.corrections.onRoad} 次${sum.corrections.major ? `（重 ${sum.corrections.major}）` : ''}${sum.corrections.elsewhere ? `；另有 ${sum.corrections.elsewhere} 次对不上这批私信` : ''}` : NONE],
]

export const renderSummary = (title, sum) => [`${title}`, ...summaryRows(sum).map(([name, value]) => `  ${name}：${value}`)]

/** 两条路并排，同一行同一口径。 */
export const renderCompare = ({ session, old }) => {
  const right = summaryRows(old)
  return ['新路 | 老路', ...summaryRows(session).map(([name, value], index) => `  ${name}：${value} | ${right[index][1]}`)]
}
