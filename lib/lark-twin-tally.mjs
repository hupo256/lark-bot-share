/**
 * 分身从 aven 账号发出去的话的统计（aven 12-02「一份统计」）：每条话归哪一格、每条纠正归哪一条、轻重怎么分、纠正率怎么算。
 * 日报（lib/lark-twin-daily twinSignals）用这里，不另算。纯函数，不读文件。
 *   格子：代答格子「场所:类别」（按那条被找的消息的旁观状态）/ proactive 主动发的（phase 在 PROACTIVE_PHASES）/ unknown 其它（lib/lark-twin-lanes）。
 *         纠正率按计条数格子（tallyCellOf：同一类别 group 和 group_out 合并，私聊单算）。
 *   纠正：纠错台账一条（severity：major 重 / minor 轻；12-02 前的老记录没有这个字段，按重算，保守）、他把那条撤回（重）/ 改过（轻）（amended 事件）。
 *     归哪一条只按结构（aven 12-02）：带任务 id、点名的消息 id、链接里带着、或引用的那条消息，对得上旁观事件（代答 takeover / 放行 released）或发件簿那条。
 *     对不上的不归任何格子，分两种（aven 12-06 周复盘：两条私信纠错被列成「没对上」，其实都引用了 bot 自己的私信）：
 *       · aboutBot：带着引用 / 任务 / 消息 id，只是指到的不是从他账号发的话（bot 的上线通知、复测私信、bot 自己的单）——纠的是 bot，不是分身；
 *       · unmatched：什么都没指（没引用、没任务、没 id、没链接），日报列在「没对上的纠正」里。
 *     原来「对不上就算到它之前 24 小时内最近一条代答」删了：
 *     有一次他私信确认某人的角色（没任务、没消息 id、没链接），被算到 4 小时前一条接口对接代答上，「接口对接」被错降级。
 *     同一条原消息既纠错又被撤回 / 改过只算一次：条数取 max(台账条数, 撤回或改过 ? 1 : 0)，轻重取最重的。
 *   纠正之后不再退回草稿道（aven 12-09 D3：撤掉「一条纠正整格退回」——退回后 13 张草稿没人理、对方没收到）：纠正当场修规则（错一个修一个），
 *   近 7 天纠正率超过 CORRECTION_RATE_LIMIT（5%）只在日报提一句（weeklyCorrectionRate），不自动退、不私信。
 */
import { PROACTIVE_CELL, PROACTIVE_PHASES, SEND_CELLS, UNKNOWN_CELL, VENUES, cellKey, tallyCellOf } from './lark-twin-lanes.mjs'

// 纠正率提一句的线（aven 12-09 D3）：近 7 天从他账号发的话里被纠正的占比超过它，日报写一句。
export const CORRECTION_RATE_LIMIT = 0.05
export const CORRECTION_WINDOW_MS = 7 * 24 * 3_600_000

const msOf = (value) => (typeof value === 'number' ? value : Date.parse(value || ''))
const within = (range, value) => msOf(value) >= range.fromMs && msOf(value) < range.toMs

// ── 每条话归哪一格 ─────────────────────────────────────────

// session：会话里手动发的（lark-say 走出口，phase session_say）——用的是他的账号，但话不是分身写的：
// 不算分身的代发、不进第一句多快、不进纠正率（aven 12-02：Nora 三条是会话补回的，被算成分身慢 16 分钟、撤回算成分身的重纠正）。
export const laneOfEntry = (entry) => (entry?.phase === 'twin_react' ? 'react' : entry?.phase === 'twin_release' ? 'release' : entry?.phase === 'session_say' ? 'session' : 'auto')
export const isTwinAuthored = (row) => row?.lane !== 'session'
// 进纠正归条 / 纠正率的：分身自己写的文字（贴表情不算）。
const countsForTally = (row) => isTwinAuthored(row) && row.lane !== 'react'

// 旁观状态 → 那条被找的消息落在哪一格。类别都没有（没判过）返回 null；场所没记的按判断来源（私聊 / 群里）。
export const cellOfState = (state) => {
  const category = state?.takeover?.category || state?.released?.category || state?.drafted?.category || state?.judged?.verdict?.category || null
  if (!category) return null
  const venue = [state?.takeover?.venue, state?.released?.venue, state?.drafted?.venue].find((item) => VENUES.includes(item))
    || (state?.drafted?.source === 'p2p' || state?.judged?.source === 'p2p' ? 'p2p' : 'group')
  return cellKey(venue, category)
}
// 一条旁观事件落在哪一格：带 cell 的（12-09 前出口降级扣下的老记录）按它；其余按类别 / 场所，没有就按那条消息的状态。
export const cellOfEvent = (event, states) => (SEND_CELLS.includes(event?.cell) ? event.cell
  : event?.category ? cellKey(VENUES.includes(event.venue) ? event.venue : 'group', event.category) : cellOfState(states.get(event?.id))) || UNKNOWN_CELL

// 这条是回哪条被找的消息的：anchor / taskId 里对得上旁观事件（接过 / 出过草稿）或观察账的那个；都对不上就用 anchor（没有为 null）。
export const originOf = (entry, states, asked) => {
  const candidates = [entry.anchor, entry.taskId].filter(Boolean).map(String)
  return candidates.find((id) => states.get(id)?.takeover || states.get(id)?.drafted || asked.has(id)) || entry.anchor || null
}
// 同一条原消息的几句（「收到」+ 结论）算一次代发；没对上原消息的各算各的。
export const takeKey = (row) => row.origin || row.messageId || `${row.chatId}|${row.at}`

// 发件簿里从他账号发出去的（as=user、没被出口闸拦下，range 可选）→ 一条一行，旧 → 新：at / lane / chatId / messageId / anchor / taskId / origin / cell。
// 主动发的按 phase 归 proactive（催办回在原消息下也是）；其余按那条原消息的旁观状态，对不上为 null（算 unknown）。
export const sentRowsOf = ({ outbox = [], states = new Map(), asked = new Map(), range = null }) => outbox
  .filter((entry) => entry?.as === 'user' && !entry.gated && (!range || within(range, entry.at)))
  .sort((a, b) => msOf(a.at) - msOf(b.at))
  .map((entry) => {
    const origin = originOf(entry, states, asked)
    return {
      entry, at: entry.at, lane: laneOfEntry(entry), chatId: entry.chatId, messageId: entry.messageId || null, anchor: entry.anchor || null, taskId: entry.taskId || null,
      origin, cell: PROACTIVE_PHASES.includes(entry.phase) ? PROACTIVE_CELL : cellOfState(origin ? states.get(origin) : null),
    }
  })

// ── 每条纠正归哪一条 ───────────────────────────────────────

// 纠正怎么指到那条话的（只看结构）：任务快照的 id、点名的消息 id、链接、引用的那条消息（replyTo）。
const refsOf = (correction) => [correction?.task?.id, correction?.replyTo, ...(correction?.messageIds || []), ...(correction?.links || [])].filter(Boolean).map(String)
const idsOf = (target) => (Array.isArray(target?.ids) ? target.ids : [target?.id]).filter(Boolean).map(String)
// 一条纠错算到哪条上：引用里对得上的第一个 target（按给的顺序：旁观事件在前、发件簿在后）；对不上返回 null（不再按时间兜底，见文件头）。
export const attributeCorrection = (correction, targets = []) => {
  const refs = refsOf(correction)
  if (!refs.length) return null
  return targets.find((target) => idsOf(target).some((id) => refs.some((ref) => ref.includes(id)))) || null
}
// 纠错台账一条的轻重：分类器 / 会话记账写的 severity；老记录没有这个字段按重（保守）。
export const severityOf = (correction) => (correction?.severity === 'minor' ? 'minor' : 'major')

/**
 * 纠正 → 归哪一条（日报用）。rows：sentRowsOf 的行；events：旁观事件；corrections：纠错台账（调用方按时间筛好，测试纠错这里去掉）；
 * amended：撤回 / 改过事件（调用方按时间筛好）。返回 { fixes: [{ origin, cell, ways, count, severity }], aboutBot: [指到 bot 自己的话 / 单的纠错…], unmatched: [什么都没指的纠错…] }。
 * fixes 按「格子 + 原消息」合并：count = max(台账条数, 撤回或改过 ? 1 : 0)，severity 取最重的。
 */
export const twinFixes = ({ rows = [], events = [], states = new Map(), corrections = [], amended = [] }) => {
  const targets = [
    ...events.filter((event) => (event?.kind === 'takeover' && !event.skipped) || event?.kind === 'released').map((event) => ({ id: event.id, key: event.id, cell: cellOfEvent(event, states) })),
    ...rows.filter(countsForTally).map((row) => ({ ids: [row.messageId, row.taskId, row.origin], key: takeKey(row), cell: row.cell || UNKNOWN_CELL })),
  ]
  const fixes = new Map()
  // refs：这条纠正指到的话的各个 id（发出去的消息 id、原消息、任务 id）。
  const fixOf = (key, cell) => fixes.get(`${cell}|${key}`) || fixes.set(`${cell}|${key}`, { origin: key, cell, ledger: 0, ways: new Set(), major: false, refs: new Set([key]) }).get(`${cell}|${key}`)
  const addRefs = (fix, ids) => ids.filter(Boolean).forEach((id) => fix.refs.add(String(id)))
  const unmatched = []
  const aboutBot = []
  for (const correction of corrections.filter((item) => item && item.status !== 'test')) {
    const hit = attributeCorrection(correction, targets)
    if (!hit) {
      ;(refsOf(correction).length ? aboutBot : unmatched).push(correction)
      continue
    }
    const fix = fixOf(hit.key, hit.cell)
    addRefs(fix, idsOf(hit))
    fix.ledger += 1
    fix.ways.add('correction')
    fix.major ||= severityOf(correction) === 'major'
  }
  // 撤回 / 改过的那条：按发出去的消息 id 对回发件簿那一行（它在哪一格就算哪一格）；对不上的按事件上记的原消息和类别。
  for (const event of amended.filter((item) => item?.kind === 'amended')) {
    const row = event.messageId ? rows.find((item) => item.messageId === event.messageId) : null
    if (row && !isTwinAuthored(row)) continue
    const fix = row ? fixOf(takeKey(row), row.cell || UNKNOWN_CELL) : fixOf(event.id, cellOfEvent(event, states))
    addRefs(fix, [event.messageId, event.id])
    fix.ways.add(event.how === 'recalled' ? 'recalled' : 'edited')
    fix.major ||= event.how === 'recalled'
  }
  return {
    fixes: [...fixes.values()].map((fix) => ({ origin: fix.origin, cell: fix.cell, ways: [...fix.ways], count: Math.max(fix.ledger, 1), severity: fix.major ? 'major' : 'minor', refs: [...fix.refs] })),
    aboutBot,
    unmatched,
  }
}

// ── 纠正率 ─────────────────────────────────────────────

/**
 * 近 7 天从他账号发出去的话（分身自己写的文字，贴表情 / 会话手发不算）里被纠正的占比（日报那一句，aven 12-09 D3）。
 * rows：sentRowsOf 的行（调用方按时间筛好）；fixes：twinFixes 的结果（同一窗口）。按条数：一条原消息的几句算一次代发，纠正按原消息算一次。
 * 返回 { sent, corrected, rate, over（超过 CORRECTION_RATE_LIMIT）, cells: [{ cell, sent, corrected, rate }]（超线的格子，按纠正率从高到低） }。没发过返回 sent=0、over=false。
 */
export const weeklyCorrectionRate = ({ rows = [], fixes = [] }) => {
  const sentByCell = new Map()
  for (const row of rows.filter(countsForTally)) {
    const cell = tallyCellOf(row.cell)
    ;(sentByCell.get(cell) || sentByCell.set(cell, new Set()).get(cell)).add(takeKey(row))
  }
  const fixedByCell = new Map()
  for (const fix of fixes) {
    const cell = tallyCellOf(fix.cell)
    if (sentByCell.get(cell)?.has(fix.origin)) (fixedByCell.get(cell) || fixedByCell.set(cell, new Set()).get(cell)).add(fix.origin)
  }
  const sent = [...sentByCell.values()].reduce((sum, set) => sum + set.size, 0)
  const corrected = [...fixedByCell.values()].reduce((sum, set) => sum + set.size, 0)
  const rateOf = (n, d) => (d ? n / d : 0)
  const cells = [...fixedByCell.entries()].map(([cell, set]) => ({ cell, sent: sentByCell.get(cell).size, corrected: set.size, rate: rateOf(set.size, sentByCell.get(cell).size) }))
    .filter((item) => item.rate > CORRECTION_RATE_LIMIT).sort((a, b) => b.rate - a.rate)
  return { sent, corrected, rate: rateOf(corrected, sent), over: rateOf(corrected, sent) > CORRECTION_RATE_LIMIT, cells }
}
