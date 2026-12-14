/**
 * 分身的每日清单 + 三个结构信号（aven 11-28，docs/plan/plan-twin-week-2026-11-28.md 第 2 节第 4 条、第 4 节）。
 * 19:00 日报多一节「分身今天以你的名义发了什么」，`node scripts/lark-metrics.mjs --twin-daily` 手看同一份。不跑模型、不读正文的意思，只看结构：
 *   清单  发件簿里 as=user 的每一条（lib/lark-outbox listOutboxAll），按道分：自动道发的文字 / 贴的表情（twin_react）/ 放行的草稿（twin_release）；
 *         每条靠 anchor（回的哪条）对回旁观事件里那条被找的消息，拿到「场所:类别」那一格、群名、对谁、原消息链接。对不上的照列，格子记 unknown。
 *   信号 a 他纠正了：纠错台账里按结构对得上某条从他账号发出去的话的（lib/lark-twin-tally twinFixes；对不上的单列「没对上的纠正」），
 *         加上他把那条撤回 / 改了——checkRecalled 用他的身份批量查消息，看 deleted / updated，新发现的记一条 amended 事件（同一条同一种只记一次）。
 *         同一条原消息的代发既被纠错又被撤回 / 改过（纠错后原地改掉就是这样）只算一次：按原消息取 max(纠错条数, 撤回或改过 ? 1 : 0)。
 *         近 7 天纠正率超过 5% 提一句、点出超线的格子（lib/lark-twin-tally weeklyCorrectionRate，aven 12-09：不再自动退回草稿道，只在这里看）。
 *   信号 b 他又接话了：分身发出一条之后 2 小时内，他本人在同一个会话同一串里又说了话（观察账 said：回的是分身那条 / 回的是同一条原消息 / 同一个话题）。
 *         按原消息算（一条原消息回了「收到」又回结论，他接一次话算一次）。私聊（11-28 起观察账记他私聊里说的话，只存结构）整个会话算一串：
 *         分身那句之后窗口内他在这个私聊里说过话就算——私聊里他多半直接打字，不引用。
 *   信号 c 草稿放行：当天发出的草稿 / 要他定的私信数、原样放行（他回「发」）、不用回、还没了结。
 *   信号 d 第一句多快：自动道每条原消息，分身最早一句（文字 / 表情）减它进来的时刻，出中位和最慢（方案第 3 节目标中位 ≤ 60 秒）。
 *         进来的时刻要到秒（12-06）：搜索那路记的只到分钟（整分），这几条按 id 批量 mget 补毫秒级 create_time 再算——原来整分起算，
 *         群里搜到的那些平均多算 30 秒（12-05 周复盘「中位 79 秒」，补成真实时刻是 49 秒）；走过草稿道的，草稿之后的话含他看草稿的时间，不算。
 *   主动发的（对接档 / 催办，PROACTIVE_PHASES）单列一格，不算代发、不算第一句（12-01）。每条话归哪一格、纠正归哪一条都在 lib/lark-twin-tally。
 * 撤回 / 编辑标记的实测（11-28 用他的身份查了 295 条真实消息）：撤回 = deleted:true（正文变成 This message was recalled，update_time 是撤回时刻）；
 * updated:true 不等于人改过——带 @ 的消息发出后服务端自己会更新一次，31 条全在 35–124 毫秒内；真改过的 7 条都在 94 秒以上。
 * 所以「改过」= updated:true 且 update_time − create_time ≥ 3 秒。查不到的（没权限 / 会话没了）不算。
 * 纯函数为主；读文件 / 调 lark-cli 的只有 checkRecalled、collectTwinDaily、twinDailySection。这里只读消息，不发、不改、不撤。
 */
import { formatLarkCliError, runLarkCli } from './lark-cli.mjs'
import { readCorrections } from './lark-feedback-log.mjs'
import { TWIN_TAG } from './lark-outbound-routes.mjs'
import { listOutboxAll, localHHMM } from './lark-outbox.mjs'
import { nameOfOpenId } from './lark-people.mjs'
import { CATEGORY_TEXT, PROACTIVE_CELL, PROACTIVE_PHASES, UNKNOWN_CELL, cellText } from './lark-twin-lanes.mjs'
import { TWIN_WINDOWS, readTwinObservations } from './lark-twin-ledger.mjs'
import { fetchExactCreateTimes } from './lark-twin-search.mjs'
import { appendShadow, readShadowEvents, reduceShadow } from './lark-twin-shadow-state.mjs'
import { CORRECTION_RATE_LIMIT, CORRECTION_WINDOW_MS, cellOfEvent, cellOfState, isTwinAuthored, laneOfEntry, originOf, sentRowsOf, takeKey, twinFixes, weeklyCorrectionRate } from './lark-twin-tally.mjs'
import { atTagsToNames } from './lark-human-text.mjs'

const DAY_MS = 86_400_000
// 撤回 / 改过往回核多久：近 7 天（飞书用户身份撤回也只有 24 小时；纠正率按近 7 天算，见 lib/lark-twin-tally）。
export const RECALL_LOOKBACK_MS = 7 * DAY_MS
export const EDIT_MIN_MS = 3000
export const MGET_BATCH = 50
export const LIST_MAX = 15
export const QUOTE_MAX = 60
// 一格怎么叫、主动发的 / 其它两格（PROACTIVE_PHASES 按阶段表的 phase 认）：lib/lark-twin-lanes，这里转出去给老调用方。
// 主动发的单列一格，不算进「代发」也不算第一句多快：12-01 跑 11-28 起的数据，PR-02875 对接档一份文件 + 一句话 + 撤回重发 5 条全进了代发。
// 每条话归哪一格、纠正归哪一条（cellOfState / originOf / laneOfEntry …）在 lib/lark-twin-tally。
export { PROACTIVE_CELL, PROACTIVE_PHASES, UNKNOWN_CELL, cellOfState, cellText, laneOfEntry }

const msOf = (value) => (typeof value === 'number' ? value : Date.parse(value || ''))
const within = (range, value) => msOf(value) >= range.fromMs && msOf(value) < range.toMs
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text)

// ── 清单 ───────────────────────────────────────────────────

// 发出去的话给人看的样子：@ 标签换成 @名字、去掉结尾的分身标记、压成一行。
export const plainSentText = (text) => {
  const flat = atTagsToNames(text).replace(/\s+/g, ' ').trim()
  return flat.endsWith(TWIN_TAG) ? flat.slice(0, -TWIN_TAG.length).trim() : flat
}

/**
 * 当天分身以他的名义做了什么。outbox：发件簿条目（只取 as=user、没被出口闸拦下、落在 range 里的）；states：reduceShadow 的结果；
 * observations：观察账（取原消息的群名 / 发的人 / 话题 / 链接）；nameOf：open_id → 名字（查不到 null）；chatNames：{ chatId → 群名 }。
 * 返回 { rows（旧 → 新）, auto, reacted, released }，每条：at / lane / chatId / chat / p2p / to / toName / text / messageId / anchor / origin / thread / link / cell。
 */
export const twinSentOf = ({ outbox = [], states = new Map(), observations = [], range, nameOf = () => null, chatNames = {}, exactAsked = new Map() }) => {
  const asked = new Map(observations.filter((record) => record?.kind === 'asked' && record.messageId).map((record) => [record.messageId, record]))
  const rows = sentRowsOf({ outbox, states, asked, range })
    .map(({ entry, origin, cell, lane }) => {
      const state = origin ? states.get(origin) : null
      const ask = origin ? asked.get(origin) : null
      const p2p = cell?.startsWith('p2p:') || ask?.source === 'p2p' || ask?.chatType === 'p2p'
      const to = entry.to || ask?.sender || state?.drafted?.sender || null
      return {
        at: entry.at,
        lane,
        chatId: entry.chatId,
        chat: p2p ? null : state?.drafted?.chatName || ask?.chatName || chatNames[entry.chatId] || null,
        p2p: Boolean(p2p),
        to,
        toName: state?.drafted?.senderName || ask?.senderName || (to ? nameOf(to) : null) || null,
        text: plainSentText(entry.text),
        messageId: entry.messageId || null,
        anchor: entry.anchor || null,
        taskId: entry.taskId || null,
        origin,
        thread: ask?.thread || state?.drafted?.thread || null,
        link: ask?.link || null,
        cell,
        askedAt: (origin && exactAsked.has(origin) ? new Date(exactAsked.get(origin)).toISOString() : null) || ask?.at || state?.judged?.askedAt || null,
        // 这条原消息走过草稿道的时刻：之后的话（放行、放行后的下文单）含他看草稿的时间，第一句多快不算（12-06）。
        draftedAt: state?.drafted?.at || null,
      }
    })
  return { rows, session: rows.filter((row) => !isTwinAuthored(row)), auto: rows.filter((row) => row.lane === 'auto' && row.cell !== PROACTIVE_CELL), proactive: rows.filter((row) => row.cell === PROACTIVE_CELL), reacted: rows.filter((row) => row.lane === 'react'), released: rows.filter((row) => row.lane === 'release') }
}

// ── 信号 a：撤回 / 改过 ─────────────────────────────────────

// 批量查询返回的一条消息 → 撤回了 / 改过 / 没动（null）。at = 撤回或最后一次改的时刻（毫秒，读不到为 null）。判定口径见文件头。
export const amendmentOf = (item) => {
  if (!item?.message_id) return null
  const created = Number(item.create_time)
  const updated = Number(item.update_time)
  const at = Number.isFinite(updated) && updated > 0 ? updated : null
  if (item.deleted === true) return { messageId: item.message_id, how: 'recalled', at }
  if (item.updated === true && at !== null && Number.isFinite(created) && at - created >= EDIT_MIN_MS) return { messageId: item.message_id, how: 'edited', at }
  return null
}

/**
 * 用负责人的身份批量查这些消息现在的样子（只读），挑出撤回了 / 改过的。run 可注入（单测不调 lark-cli）。
 * 返回 { ok, amended: [{ messageId, how: recalled|edited, at }], checked（查到几条）, missing（没查到的 id）, reason }；
 * 中途有一批失败就停，ok=false，已经查到的照样返回。
 */
export const checkRecalled = async ({ messageIds = [], run = runLarkCli } = {}) => {
  const ids = [...new Set(messageIds.filter(Boolean).map(String))]
  const amended = []
  const got = new Set()
  for (let from = 0; from < ids.length; from += MGET_BATCH) {
    const result = await run(['api', 'GET', '/open-apis/im/v1/messages/mget', '--params', JSON.stringify({ message_ids: ids.slice(from, from + MGET_BATCH) }), '--format', 'json'], { identity: 'user' })
    let items = null
    try {
      items = result.code === 0 ? JSON.parse(result.stdout).data?.items : null
    } catch {
      items = null
    }
    if (!Array.isArray(items)) return { ok: false, amended, checked: got.size, missing: ids.filter((id) => !got.has(id)), reason: result.code === 0 ? '返回解析不了' : formatLarkCliError(result) }
    for (const item of items) {
      if (!item?.message_id || got.has(item.message_id)) continue
      got.add(item.message_id)
      const hit = amendmentOf(item)
      if (hit) amended.push(hit)
    }
  }
  return { ok: true, amended, checked: got.size, missing: ids.filter((id) => !got.has(id)), reason: null }
}

const amendKey = (event) => `${event.messageId}|${event.how}`
// 查出来的撤回 / 改过 → 要新记的 amended 事件：已经记过的（同一条消息同一种）不再记。事件的 id 是那条被找的原消息（对不上就是发出去那条自己），
// 这样和 takeover / released 记在同一条状态上；at 是发现的时刻（当天的日报算当天的），changedAt 是飞书记的撤回 / 修改时刻。
export const newAmendments = ({ found = [], events = [], outbox = [], states = new Map(), now = Date.now() }) => {
  const seen = new Set(events.filter((event) => event?.kind === 'amended').map(amendKey))
  const sentById = new Map(outbox.filter((entry) => entry?.messageId).map((entry) => [entry.messageId, entry]))
  const fresh = []
  for (const hit of found) {
    if (!hit?.messageId || seen.has(amendKey(hit))) continue
    seen.add(amendKey(hit))
    const entry = sentById.get(hit.messageId) || null
    const origin = entry ? originOf(entry, states, new Map()) : null
    const [venue, category] = (cellOfState(origin ? states.get(origin) : null) || ':').split(':')
    fresh.push({
      kind: 'amended', id: origin || hit.messageId, at: new Date(now).toISOString(), messageId: hit.messageId, how: hit.how,
      ...(hit.at ? { changedAt: new Date(hit.at).toISOString() } : {}),
      ...(entry?.chatId ? { chatId: entry.chatId } : {}),
      ...(category ? { category, venue } : {}),
    })
  }
  return fresh
}

// ── 信号 b：他又接话了 ──────────────────────────────────────

// 他这句和分身那条是不是同一串：回的是分身那条 / 回的是同一条原消息 / 同一个话题（话题 id，或话题根就是那条原消息）。只看结构。
const sameStrand = (said, row) => Boolean(
  (said.replyTo && (said.replyTo === row.messageId || said.replyTo === row.anchor))
  || (said.thread && (said.thread === row.thread || said.thread === row.anchor)),
)

// 他又接话的代发（takeKey 的集合）。ownIds：分身自己用他账号发出去的消息 id——万一被记进观察账也不能算成他本人说的。私聊整个会话算一串。
export const steppedInKeys = ({ rows = [], observations = [], ownIds = new Set(), windowMs = TWIN_WINDOWS.stepInMs }) => {
  const said = observations.filter((record) => record?.kind === 'said' && !ownIds.has(record.messageId))
  const hit = new Set()
  for (const row of rows) {
    const sentAt = msOf(row.at)
    if (said.some((record) => record.chatId === row.chatId && msOf(record.at) > sentAt && msOf(record.at) - sentAt <= windowMs && (row.p2p || sameStrand(record, row)))) hit.add(takeKey(row))
  }
  return hit
}

// ── 三个信号合起来 ──────────────────────────────────────────

const EMPTY_COUNT = Object.freeze({ sent: 0, reacted: 0, released: 0, corrected: 0, steppedIn: 0, drafted: 0, draftReleased: 0, dismissed: 0, pending: 0 })

/**
 * rows：twinSentOf 的 rows（当天）；events：旁观事件原始行；corrections：纠错台账；observations：观察账。
 * 返回 { total, byCell, takes（当天接了几条原消息）, corrected: [{ origin, cell, ways, count, severity }], aboutBot: [纠的是 bot 自己的…], unmatched: [没对上的纠错…], steppedIn: [takeKey…] }。
 */
export const twinSignals = ({ rows: allRows = [], states = new Map(), events = [], corrections = [], observations = [], range, ownIds = new Set() }) => {
  // 会话里手动发的不算分身的（只为让撤回 / 改过能对上它、不错算到原消息那格，交给 twinFixes 时带着）。
  const rows = allRows.filter(isTwinAuthored)
  const byCell = {}
  const bump = (cell, field, n = 1) => {
    const key = cell || UNKNOWN_CELL
    byCell[key] = { ...(byCell[key] || EMPTY_COUNT), [field]: (byCell[key]?.[field] || 0) + n }
  }
  for (const row of rows) bump(row.cell, row.lane === 'react' ? 'reacted' : row.lane === 'release' ? 'released' : 'sent')

  // a. 纠正：纠错台账按结构对得上某条话的 + 撤回 / 改过的，按原消息合并（lib/lark-twin-tally twinFixes，纠正率用的同一份）；对不上的单列。
  const { fixes: corrected, aboutBot, unmatched } = twinFixes({
    rows: allRows, events, states,
    corrections: corrections.filter((item) => within(range, item?.at)),
    amended: events.filter((item) => item?.kind === 'amended' && within(range, item.at)),
  })
  for (const fix of corrected) bump(fix.cell, 'corrected', fix.count)

  // b. 又接话：按原消息算。
  const stepped = steppedInKeys({ rows, observations, ownIds })
  const cellByTake = new Map(rows.map((row) => [takeKey(row), row.cell]))
  for (const key of stepped) bump(cellByTake.get(key), 'steppedIn')

  // c. 草稿：当天发出的草稿、当天放行 / 结掉的；还没了结 = 当天发出、到现在既没放行也没结掉。
  // 演练档 / 分身停着时回「发」的（released 带 held：没真发到对方那里）、连发并掉过期结掉的（dismissed 带 reason=merged：不是他说不用回）都不算。
  for (const event of events.filter((item) => within(range, item?.at) && !item.held && item.reason !== 'merged')) {
    if (event.kind === 'drafted') {
      bump(cellOfEvent(event, states), 'drafted')
      const state = states.get(event.id)
      if (!state?.released && !state?.dismissed) bump(cellOfEvent(event, states), 'pending')
    } else if (event.kind === 'released') bump(cellOfEvent(event, states), 'draftReleased')
    else if (event.kind === 'dismissed') bump(cellOfEvent(event, states), 'dismissed')
  }

  const total = Object.values(byCell).reduce((sum, count) => Object.fromEntries(Object.keys(EMPTY_COUNT).map((field) => [field, sum[field] + count[field]])), { ...EMPTY_COUNT })
  return {
    total,
    byCell,
    firstReply: firstReplyOf(rows),
    takes: new Set(rows.map(takeKey)).size,
    corrected,
    aboutBot,
    unmatched,
    steppedIn: [...stepped],
  }
}

// d. 第一句多快（方案第 3 节：点名 / 私聊他到他账号回第一句，目标中位 ≤ 60 秒）：每条原消息取分身最早的一句（文字或表情）减它进来的时刻。
// 只算自动道（文字 / 表情）——放行的草稿含他自己看草稿的时间，主动发的没有「谁在等」。搜索那路的进来时刻只到分钟（观察账 at，exactAt 标的是私聊那路精确到毫秒），照记。
export const firstReplyOf = (rows = []) => {
  const first = new Map()
  for (const row of rows) {
    if (row.lane === 'release' || !isTwinAuthored(row) || row.cell === PROACTIVE_CELL || !row.askedAt) continue
    if (row.draftedAt && msOf(row.at) >= msOf(row.draftedAt)) continue
    const sec = (msOf(row.at) - msOf(row.askedAt)) / 1000
    if (!Number.isFinite(sec) || sec < 0) continue
    const key = takeKey(row)
    if (!first.has(key) || sec < first.get(key)) first.set(key, sec)
  }
  const secs = [...first.values()].sort((a, b) => a - b)
  if (!secs.length) return { n: 0, medianSec: null, maxSec: null }
  const mid = Math.floor(secs.length / 2)
  const median = secs.length % 2 ? secs[mid] : (secs[mid - 1] + secs[mid]) / 2
  return { n: secs.length, medianSec: Math.round(median), maxSec: Math.round(secs[secs.length - 1]) }
}

// ── 渲染 ───────────────────────────────────────────────────

const pad2 = (n) => String(n).padStart(2, '0')
const whenText = (at, withDate) => {
  const date = new Date(msOf(at))
  return withDate ? `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${localHHMM(at)}` : localHHMM(at)
}
const secText = (sec) => (sec < 120 ? `${sec} 秒` : `${Math.round(sec / 60)} 分钟`)
const FLAG_TEXT = Object.freeze({ recalled: '你撤回了', edited: '你改过', correction: '你纠正过', steppedIn: '你又接话了' })

// 近 7 天纠正率超过 5% 才出这一行（aven 12-09 D3：不再自动退回草稿道，超了只提一句；纠正当场修规则）。weekly：lib/lark-twin-tally weeklyCorrectionRate。
export const correctionRateLine = (weekly) => {
  if (!weekly?.over) return null
  const pct = (rate) => `${Math.round(rate * 100)}%`
  const cells = weekly.cells.slice(0, 3).map((item) => `${cellText(item.cell, { merged: true })} ${item.corrected}/${item.sent}`).join('、')
  return `近 7 天纠正率 ${pct(weekly.rate)}（${weekly.corrected}/${weekly.sent}，线 ${pct(CORRECTION_RATE_LIMIT)}）${cells ? `：${cells}` : ''}`
}

/**
 * 日报的一节（行数组）。没有任何代发 / 草稿 / 纠正的那天返回空数组（整节不出）。
 * amendedByMessage：{ 发出去的消息 id → recalled | edited }（标在那一行后面）；recallNote：撤回 / 改过这次没核成时的一句。
 * signals.weekly（collectTwinDaily 算的）：近 7 天纠正率，超线才出一行。
 */
export const renderTwinDaily = ({ sent, signals, amendedByMessage = new Map(), title = '分身今天以你的名义发了什么', withDate = false, recallNote = null }) => {
  const t = signals.total
  if (!sent.rows.length && !t.drafted && !t.draftReleased && !t.dismissed && !signals.unmatched?.length && !signals.aboutBot?.length) return []
  const drafts = t.drafted || t.draftReleased || t.dismissed
    ? `草稿 ${t.drafted} 条（放行 ${t.draftReleased}${t.dismissed ? `、不用回 ${t.dismissed}` : ''}${t.pending ? `、还没了结 ${t.pending}` : ''}）`
    : '草稿 0 条'
  const proactive = sent.proactive?.length ? `；主动发的（对接档 / 催办）${sent.proactive.length} 条` : ''
  // 会话里手动发的：回的是分身在看的那条（对上了观察账的原消息）就是「补回分身没接的」——分身漏了的信号，单列（aven 12-02）。
  const session = sent.session || []
  const patched = session.filter((row) => row.askedAt).length
  const manual = session.length ? `；你在会话里手动发 ${session.length} 条${patched ? `（补回分身没接的 ${patched} 条）` : ''}` : ''
  const lines = [title, `代发 ${sent.auto.length} 条、贴表情 ${sent.reacted.length} 个、${drafts}${proactive}${manual}；你纠正 ${t.corrected} 条、又接话 ${t.steppedIn} 条`]
  const fast = signals.firstReply
  if (fast?.n) lines.push(`第一句多快（自动道 ${fast.n} 条）：中位 ${secText(fast.medianSec)}、最慢 ${secText(fast.maxSec)}`)
  const correctedWays = new Map(signals.corrected.map((fix) => [fix.origin, fix.ways]))
  const stepped = new Set(signals.steppedIn)
  for (const row of sent.rows.slice(0, LIST_MAX)) {
    const amended = row.messageId && isTwinAuthored(row) ? amendedByMessage.get(row.messageId) : null
    const flags = [...new Set([
      ...(amended ? [amended] : []),
      ...((correctedWays.get(row.origin) || []).filter((way) => way === 'correction')),
      ...(stepped.has(takeKey(row)) ? ['steppedIn'] : []),
    ])].map((flag) => FLAG_TEXT[flag])
    const where = row.p2p ? '私聊' : `「${clip(row.chat || row.chatId || '--', 24)}」`
    // 开头就是「@对方」的不重复一遍（前面已经写了对谁）。
    const words = row.toName && row.text.startsWith(`@${row.toName} `) ? row.text.slice(row.toName.length + 2) : row.text
    const said = `${row.lane === 'release' ? '（放行的草稿）' : !isTwinAuthored(row) ? '（会话里手动发的）' : ''}${clip(words, QUOTE_MAX) || '--'}`
    lines.push(`- ${whenText(row.at, withDate)} ${where} → ${row.toName || '--'}：${said}${flags.length ? `【${flags.join('、')}】` : ''}`)
  }
  if (sent.rows.length > LIST_MAX) lines.push(`- 还有 ${sent.rows.length - LIST_MAX} 条`)
  const marked = Object.entries(signals.byCell).filter(([, count]) => count.corrected || count.steppedIn)
  if (marked.length) lines.push(`落在哪类：${marked.map(([cell, count]) => `${cellText(cell)}${count.corrected ? ` 纠正 ${count.corrected}` : ''}${count.steppedIn ? ` 又接话 ${count.steppedIn}` : ''}`).join('；')}`)
  // 纠错台账里没按结构对上哪条话的（没带任务 / 消息 / 链接、也没引用）：不算进哪一类，列出来让他看（aven 12-02）。
  // 指到了 bot 自己的话 / 单的（引用了上线通知、复测私信这类）另列一句：纠的是 bot，不算分身（aven 12-06）。
  const quoteOf = (list) => list.slice(0, 3).map((item) => `「${clip(String(item.body || item.text || '').replace(/\s+/g, ' ').trim(), 30) || '--'}」`).join('、')
  if (signals.unmatched?.length) lines.push(`没对上的纠正 ${signals.unmatched.length} 条（没指到哪条话，不算进哪一类）：${quoteOf(signals.unmatched)}`)
  if (signals.aboutBot?.length) lines.push(`纠的是 bot 自己的 ${signals.aboutBot.length} 条（指到的是 bot 的私信 / 单，不是分身从你账号发的话，不算进哪一类）：${quoteOf(signals.aboutBot)}`)
  const rate = correctionRateLine(signals.weekly)
  if (rate) lines.push(rate)
  if (recallNote) lines.push(recallNote)
  return lines
}

// ── 取数 ───────────────────────────────────────────────────

// 进来的时刻只到分钟的原消息（搜索那路记的整分、没补过毫秒）：日报按 id 补真实时刻。返回要补的 id（去重）。纯函数。
export const minuteAskedIds = (rows = []) => [...new Set(rows.filter((row) => row.origin && row.askedAt && msOf(row.askedAt) % 60_000 === 0).map((row) => row.origin))]

// 一批批 mget（每次最多 MGET_BATCH 条）补毫秒级时间；取不到的照用分钟级的。
export const exactAskedTimes = async ({ ids = [], fetch = fetchExactCreateTimes }) => {
  const times = new Map()
  for (let index = 0; index < ids.length; index += MGET_BATCH) {
    const out = await fetch({ ids: ids.slice(index, index + MGET_BATCH) })
    for (const [id, ms] of out?.times || []) times.set(id, ms)
  }
  return times
}

const REAL_DEPS = {
  listOutbox: (args) => listOutboxAll(args),
  readEvents: () => readShadowEvents(),
  readObservations: (args) => readTwinObservations(args),
  readCorrections: (args) => readCorrections(args),
  checkRecalled: (args) => checkRecalled(args),
  // 单测进程没注入就不调接口（只读、按 id 取消息时间）。
  exactTimes: (args) => (process.env.NODE_TEST_CONTEXT ? { times: new Map(), limited: false } : fetchExactCreateTimes(args)),
  appendEvent: (record) => appendShadow(record),
  chatName: null,
}

/**
 * 读账、（check 时）核一遍撤回 / 改过、算清单和信号。range：{ fromMs, toMs }。
 * check：用他的身份查近 7 天分身发的文字消息（已经记成撤回的不再查）；record：新发现的写进旁观事件（日报写；手看脚本不写，只在这次的结果里算上）。
 * deps 全可注入。返回 { sent, signals, amendedByMessage, recall }。
 */
export const collectTwinDaily = async ({ range, config = {}, check = false, record = false, now = Date.now(), deps = {} }) => {
  const d = { ...REAL_DEPS, ...deps }
  const lookFrom = Math.min(range.fromMs, now - RECALL_LOOKBACK_MS)
  // 纠正率按近 7 天算（CORRECTION_WINDOW_MS），和撤回往回核的窗口取早的那个。
  const tallyFrom = Math.min(lookFrom, now - CORRECTION_WINDOW_MS)
  const outbox = d.listOutbox({ sinceMs: tallyFrom, as: 'user' }).filter((entry) => !entry.gated)
  let events = d.readEvents()
  let recall = null
  if (check) {
    const recalled = new Set(events.filter((event) => event?.kind === 'amended' && event.how === 'recalled').map((event) => event.messageId))
    const ids = outbox.filter((entry) => entry.messageId && laneOfEntry(entry) !== 'react' && msOf(entry.at) >= now - RECALL_LOOKBACK_MS && !recalled.has(entry.messageId)).map((entry) => entry.messageId)
    if (ids.length) {
      recall = await d.checkRecalled({ messageIds: ids })
      const fresh = newAmendments({ found: recall.amended, events, outbox, states: reduceShadow(events), now })
      if (record) for (const event of fresh) d.appendEvent(event)
      events = [...events, ...fresh]
    }
  }
  const states = reduceShadow(events)
  // 原消息可能比代发早不少（改码的单跑得久），观察账多读两天；他后来说的话也在里面。
  const observations = d.readObservations({ sinceMs: lookFrom - 2 * DAY_MS })
  const chatNames = Object.fromEntries(observations.filter((item) => item?.chatId && item.chatName).map((item) => [item.chatId, item.chatName]))
  if (d.chatName) {
    for (const chatId of new Set(outbox.filter((entry) => within(range, entry.at) && !chatNames[entry.chatId]).map((entry) => entry.chatId))) {
      const name = await d.chatName(chatId)
      if (name) chatNames[chatId] = name
    }
  }
  const sentArgs = { outbox, states, observations, range, nameOf: (openId) => nameOfOpenId({ openId, config }), chatNames }
  let sent = twinSentOf(sentArgs)
  // 第一句多快要到秒：只到分钟的原消息补真实时刻再算一遍（只读，几十条一次调用）。补不到不挡日报。
  const minuteIds = minuteAskedIds(sent.rows)
  if (minuteIds.length) {
    const exactAsked = await exactAskedTimes({ ids: minuteIds, fetch: d.exactTimes }).catch(() => new Map())
    if (exactAsked.size) sent = twinSentOf({ ...sentArgs, exactAsked })
  }
  const corrections = d.readCorrections({ sinceMs: Math.min(range.fromMs, tallyFrom) })
  const signals = twinSignals({
    rows: sent.rows, states, events, observations, range, corrections,
    ownIds: new Set(outbox.map((entry) => entry.messageId).filter(Boolean)),
  })
  // 近 7 天纠正率：近 7 天他账号发的话 + 这 7 天里的纠正 / 撤回改过，按条归格（lib/lark-twin-tally）。
  const week = { fromMs: now - CORRECTION_WINDOW_MS, toMs: now + 1 }
  const asked = new Map(observations.filter((item) => item?.kind === 'asked' && item.messageId).map((item) => [item.messageId, item]))
  const weekRows = sentRowsOf({ outbox, states, asked, range: week })
  const { fixes } = twinFixes({ rows: weekRows, events, states, corrections: corrections.filter((item) => within(week, item?.at)), amended: events.filter((item) => item?.kind === 'amended' && within(week, item.at)) })
  signals.weekly = weeklyCorrectionRate({ rows: weekRows, fixes })
  const amendedByMessage = new Map(events.filter((event) => event?.kind === 'amended' && event.messageId).map((event) => [event.messageId, event.how === 'recalled' ? 'recalled' : 'edited']))
  return { sent, signals, amendedByMessage, recall }
}

// 日报那一节（lib/lark-daily-report 调）：核撤回 / 改过并记账，没内容返回 null；算不出来不挡日报，只说一句。
// 单测进程没注入依赖时不读真实账、不调接口（同「读上下文」那节的口径）。
export const twinDailySection = async ({ range, config = {}, check = true, record = true, title, withDate = false, now = Date.now(), deps = null } = {}) => {
  if (process.env.NODE_TEST_CONTEXT && !deps) return null
  try {
    const { sent, signals, amendedByMessage, recall } = await collectTwinDaily({ range, config, check, record, now, deps: deps || {} })
    const recallNote = recall && !recall.ok ? `撤回 / 改过这次没核成（${String(recall.reason || '原因不明').slice(0, 80)}），这两项可能少算` : null
    const lines = renderTwinDaily({ sent, signals, amendedByMessage, withDate, recallNote, ...(title ? { title } : {}) })
    return lines.length ? lines : null
  } catch (error) {
    return [`分身今天发了什么这次没算出来：${String(error?.message || error).trim().split('\n')[0].slice(0, 120)}`]
  }
}

export { CATEGORY_TEXT }
