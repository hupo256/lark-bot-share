/**
 * 分身私信他的那条（aven 11-28 立，docs/plan/plan-twin-week-2026-11-28.md 第 2 节；12-09 收窄，docs/plan/plan-bot-finish-work-2026-12-09.md R1）：
 * 12-09 起整条落草稿只剩演练中的场所要动手的；要他拍板的（escalate）接话那句先从他账号回（posted），这条私信只说要他定什么；
 * 要发环境 / 发 OL 的照旧等他回「发」。判完马上私信他一条「原消息 + 要回的那句 / 要他定的事」，不等 2 小时：
 *   · 他引用这条私信回「发」（整句，固定口令）→ 那句从他的账号回在原消息下（出口 sendChatNote，phase=twin_release，结尾带标记）；
 *   · 他引用这条私信回「不用回」（lib/lark-twin-label 的标注）→ 结掉，记一条标注；
 *   · 引用它说了别的（改几个字、问一句）→ 交分类器读（lib/lark-twin-label 放行、私信主通道不拿它对任务）；
 *   · 他自己去原消息回了 → 旁观对分照常认。
 * 没拟出接话的（要他本人定的事）只告诉他有人找、要他定什么、给原话和链接，没有「发」可回。
 * 外部群（你的账号发不了，飞书 230027，aven 12-01 不加 webhook）：不出「放行就发」的草稿，私信他一次「外部群我发不了，这句你贴一下」（drafted 记 external，不算开着）；
 * 自动回的那句发出去才被飞书拒的（没记成外部群），sendTwinReply 同样改发这一条（aven 12-09）。
 * 转本人的只私信他、不先从他的账号贴 OK（11-28 加过，aven 12-01 撤：「直接私信我说要我定什么，不要无脑贴个 OK」）。
 * 账记在旁观事件里（runtime/lark-twin-shadow.jsonl）：drafted（私信发出去了，带草稿原文和原消息的会话信息；私信那条的 id 记 noteId，12-06 前叫 messageId）/ released（放行发出去了）/ dismissed（不用回；
 * 带 reason: 'merged' 的是过期结掉的，不是他说的不用回）。
 * 不猜是哪条（aven 11-28 批 2：私聊开了之后会同时挂几条，含上级的，发错人撤不回）：
 *   · 不引用的「发」：只开着一条就放这条；开着好几条不放，回一句让他引用那条草稿私信再回「发」（lib/lark-twin-label）；
 *   · 连发并进后面那条的旧草稿（旁观事件 merged：同一个人接着又发了，判断 / 草稿都以最新那条为准）过期了，结掉——引用它回「发」不会把过期的发出去。
 * bot 不在的会话（别人的私聊、bot 不在的群；drafted 上记 outside，放行时带给出口 twinOutside）出口在演练档 / 分身停着时不真发、改投他私信（返回 heldTwin）：
 * 这种放行 released 上带 held，不算放行成功，回他的那句照实说没真发（lib/lark-twin-label）。
 * gateway 侧：读写本机文件 + 异步 lark-cli。
 */
import { createHash } from 'node:crypto'

import { editSentAppend, reactAsPrincipal, sendChatNote, sendPrincipalNote } from './lark-group-exit.mjs'
import { RELEASED_LANE, externalChatIds } from './lark-twin-lanes.mjs'
import { refreshDraftBeforeRelease } from './lark-twin-draft-fresh.mjs'
import { owesOfDrafted } from './lark-twin-owes.mjs'
import { webSendOpen } from './lark-web-send.mjs'
import { appendShadow, noteIdOf, readShadowEvents, reduceShadow, stateOfNote } from './lark-twin-shadow-state.mjs'

// 草稿发出后多久还算「开着」：过了还没放行 / 结掉的不再认（他改了再发、自己去回了）。
export const DRAFT_WINDOW_MS = 12 * 3_600_000
// 草稿私信的去重键：同一条消息、同一句草稿只发一次；重判后草稿变了照发新的（aven 12-02：按消息 id 去重，重判的新草稿被当成重复、
// 出口回了旧那条的 id，以为发了其实没发）。
export const draftNoteKey = ({ messageId, draft = '', emoji = '' }) => `twin-draft-${String(messageId).slice(-24)}-${createHash('sha1').update(`${draft}|${emoji}`).digest('hex').slice(0, 8)}`
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text)

// 草稿私信：谁在哪找你、原话、要回的那句、链接、口令。私聊的不引用原话（正文不存档），引用判断时写的那句 gist。
// external：原消息在你账号发不了的外部群（lib/lark-twin-lanes externalChatIds，或发出去被飞书拒了）——不出「发」的口令，让他贴过去（aven 12-01 公司禁了对外共享，12-09 只说一次）。
// posted：那句已经从他的账号回在原消息下了（要他拍板的接话 / 要发环境等他点头的，lib/lark-twin-ops-ack），私信只说要他定什么 / 等他回「发」去做下文。
// verdict.ask：要他定的那件事（判断 escalate 时写的一句，aven 12-09）。
export const draftNoteText = ({ record, verdict, chatName, external = false, posted = null }) => {
  const when = new Date(record.at).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' })
  const quote = String((record.source === 'p2p' ? verdict?.gist : record.text) || '').replace(/\s+/g, ' ').trim()
  const where = record.source === 'p2p' ? `${when} 私聊找你` : `在「${chatName || record.chatName || '群'}」${when} 找你`
  const draft = String(verdict?.draft || '').trim()
  // 只挑了表情、没拟回话的（判成贴个表情）：放行就是用他的账号贴这个表情（12-02 Nora 晒图那条原来什么都放不了）。
  const emoji = !draft && verdict?.action === 'ack' && verdict?.emoji ? verdict.emoji : ''
  const ask = String(verdict?.ask || '').trim()
  const head = [`${record.senderName || '有人'} ${where}`, ...(quote ? [`> ${clip(quote, 200)}`] : [])]
  const decide = ask && verdict?.action === 'escalate' ? [`要你定：${ask}`] : []
  const link = record.link ? [record.link] : []
  if (external && draft) return [...head, `外部群我发不了，这句你贴一下：${draft}`, ...decide, ...link].join('\n')
  if (posted && draft) {
    return [
      ...head,
      `已经从你的账号回了：${draft}`,
      ...decide,
      ...(verdict?.followUp ? [`回「发」我就去：${verdict.followUp}，做完回对方结果。`] : []),
      ...link,
      verdict?.followUp ? '回「不用回」就不去做了（同时开着好几条时要引用这条回）。'
        : decide.length && record.source === 'p2p' ? '引用这条回我一句你的决定，我照着回对方；回「不用回」就结掉。' : '回「不用回」就结掉（同时开着好几条时要引用这条回）。',
    ].join('\n')
  }
  return [
    ...head,
    // 私聊缺他才知道的事（aven 12-06）：不拟回话，说清对方问了什么、我不知道什么，他引用这条回一句实情，我照着写（lib/lark-twin-ask）。
    draft ? `我想这么回：${draft}` : emoji ? `我想给这条贴个 [${emoji}]，不回字。` : ask ? ask : '这条要你本人定，我没拟回话。',
    // 许了下文的（aven 12-02「看过之后还要回复结果吧」）：放行后接着做，先说清要做什么。
    ...(draft && verdict?.followUp ? [`发出去之后我接着去：${verdict.followUp}，做完回对方结果。`] : []),
    ...link,
    draft ? '回「发」或「回」就从你的账号发这句、回「不用回」就结掉（同时开着好几条时要引用这条回）。'
      : emoji ? '回「发」就贴上、回「不用回」就结掉（同时开着好几条时要引用这条回）。'
        : ask ? '引用这条回我一句实情，我照着写成回话；回「不用回」就结掉。' : '回「不用回」就结掉（同时开着好几条时要引用这条回）。',
  ].join('\n')
}

// 判完落在草稿道：私信他。发出去了记 drafted；没发出去不记（下一轮挑选还会再来）。返回 { ok, noteId }（noteId：私信他那条的 id，不是原会话里的消息）。
// outside：原消息在不在 bot 不在的会话里（调用方判：私聊、bot 不在的群是；听群的群 bot 在里面，不是）。不给就不记，放行时按场所回落。
// 同一会话（群里按话题）还开着一条草稿私信：新来的这条（或同一条重判出的新草稿）改那条私信，不再发新的（aven 12-08：7 天 56 条草稿里 24 条是
// 同一个人 15 分钟内接着说、每句各起一条私信，有人 4 分钟 4 条）。改成什么就是最新这条的草稿；他引用那条私信回「发」放的是最新的（stateOfNote）。
export const openDraftInChat = ({ states = new Map(), record, now = Date.now() }) => [...states.values()]
  .filter((state) => state?.drafted && state.drafted.via !== 'held' && !state.released && !state.dismissed && !state.merged && noteIdOf(state.drafted))
  .map((state) => state.drafted)
  .filter((event) => event.chatId === record.chatId && (event.thread || null) === (record.thread || null) && now - Date.parse(event.at || '') <= DRAFT_WINDOW_MS)
  .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] || null

// external：调用方已知发不了（自动回的那句被飞书拒了）；不给就按已知外部群名单认。
export const sendTwinDraft = async ({ config, store, record, verdict, venue, outside = null, chatName = null, posted = null, external = null, now = Date.now(), deps = {} }) => {
  const draft = String(verdict?.draft || '').trim()
  const emoji = !draft && verdict?.action === 'ack' && verdict?.emoji ? verdict.emoji : ''
  const outsideOrg = external ?? (record.source !== 'p2p' && (deps.externalChatIds || externalChatIds)().has(record.chatId) && !webSendOpen({ config, chatId: record.chatId }))
  const text = draftNoteText({ record, verdict, chatName, posted, external: outsideOrg })
  const append = deps.appendEvent || appendShadow
  const prior = openDraftInChat({ states: reduceShadow((deps.readEvents || readShadowEvents)()), record, now })
  // 改不成（超了编辑时限 / 发件簿里没有）就照常发新的。
  const edited = prior ? await (deps.edit || editSentAppend)({ messageId: noteIdOf(prior), text, replace: true, now }) : null
  const sent = edited?.ok ? { ok: true, messageId: noteIdOf(prior) } : await (deps.send || sendPrincipalNote)({ config, store, text, kind: 'twin_draft', idempotencyKey: draftNoteKey({ messageId: record.messageId, draft, emoji }) })
  if (!sent?.ok) return { ok: false, noteId: null, reason: sent?.reason || '草稿私信没发出去' }
  if (edited?.ok && prior.id !== record.messageId) append({ kind: 'dismissed', id: prior.id, at: new Date(now).toISOString(), category: prior.category, venue: prior.venue || null, reason: 'merged', into: record.messageId })
  append({
    kind: 'drafted', id: record.messageId, at: new Date(now).toISOString(), category: verdict.category, venue, draft, ...(emoji ? { emoji } : {}),
    // owes：工作单里欠的下文（{ todo, when, waitFor }，lib/lark-work-order），followUp 是它的 todo、给旧消费方读。
    // 交给他、问他实情的那句（打过码）和原消息的时刻：他回了实情后重判（lib/lark-twin-ask）、放行前核他在那之后有没有自己回过都用它。
    ...(verdict.ask && ((!draft && !emoji) || (posted && record.source === 'p2p')) ? { ask: verdict.ask } : {}), ...(record.at ? { askedAt: record.at } : {}), ...(draft && verdict.followUp ? { followUp: verdict.followUp } : {}), ...(draft && verdict.workOrder?.owes ? { owes: verdict.workOrder.owes } : {}), ...(record.duty ? { duty: record.duty } : {}),
    noteId: sent.messageId || null, chatId: record.chatId, source: record.source || null, thread: record.thread || null,
    sender: record.sender || null, senderName: record.senderName || null, chatName: chatName || record.chatName || null,
    ...(typeof outside === 'boolean' ? { outside } : {}), ...(edited?.ok ? { edited: true } : {}), ...(posted && draft ? { posted } : {}), ...(outsideOrg && draft ? { external: true } : {}),
  })
  // 新草稿发出去了：这个人前面连发、已并进后面的那几条的旧草稿这时就过期了，顺手结掉（没结成不影响这条草稿）。
  try {
    settleMergedDrafts({ states: reduceShadow((deps.readEvents || readShadowEvents)()), now, deps })
  } catch (error) {
    console.warn(`[lark-gateway] 分身草稿：结掉并掉的旧草稿失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
  }
  return { ok: true, noteId: sent.messageId || null, ...(edited?.ok ? { edited: true } : {}) }
}

// 一条草稿还开着：有草稿原文、没放行、没结掉、没被连发并进后面那条。states = reduceShadow 的结果，下同。
// 出口扣成草稿的（via=held，老记录）放行走「扣下的回话」那条路，这里不认。
// 只挑了表情的（drafted.emoji）也算开着：放行就是贴表情。
// 让他贴去外部群的（drafted.external）没有「发」可放，不算开着。
export const isOpenDraft = (state) => Boolean(state?.drafted?.draft || state?.drafted?.emoji) && state.drafted.via !== 'held' && !state.drafted.external && !state.released && !state.dismissed && !state.merged

// 一条问他实情的私信还开着（aven 12-06）：带 ask、没放行、没结掉、没被连发并掉。他引用它回的话按实情重判（lib/lark-twin-ask）。
export const isOpenAsk = (state) => Boolean(state?.drafted?.ask) && state.drafted.via !== 'held' && !state.released && !state.dismissed && !state.merged
// 他引用的是哪条问实情的私信（只看结构：引用了哪条）：还开着返回那条 drafted，否则 null；quoted 说明引用的是不是问实情的私信。
export const pickAskTarget = ({ states = new Map(), replyTo = null }) => {
  if (!replyTo) return { drafted: null, quoted: false }
  const hit = stateOfNote(states, replyTo)
  const quoted = hit?.drafted?.ask ? hit : null
  return { drafted: quoted && isOpenAsk(quoted) ? quoted.drafted : null, quoted: Boolean(quoted) }
}

// windowMs 内还开着的草稿私信（drafted 事件，新的在前）。needText=false：没拟回话的（要他本人定的）也算——那种只能回「不用回」。
export const openDraftsOf = ({ states = new Map(), now = Date.now(), windowMs = DRAFT_WINDOW_MS, needText = true }) => [...states.values()]
  .filter((state) => state?.drafted && state.drafted.via !== 'held' && !state.released && !state.dismissed && !state.merged && (!needText || isOpenDraft(state)))
  .map((state) => state.drafted)
  .filter((event) => now - Date.parse(event.at || '') <= windowMs)
  .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))

// 连发并进后面那条的旧草稿结掉：记 dismissed、带 reason: 'merged'（和他说的「不用回」分开，升级评定不算它）。返回结掉的消息 id。
// 发新草稿后、他回「发」挑草稿前各跑一次；没记上也不要紧——挑草稿时并掉的本来就不算开着。
export const settleMergedDrafts = ({ states = new Map(), now = Date.now(), deps = {} }) => {
  const stale = [...states.values()].filter((state) => state.merged && state.drafted?.draft && !state.released && !state.dismissed)
  for (const state of stale) {
    (deps.appendEvent || appendShadow)({ kind: 'dismissed', id: state.id, at: new Date(now).toISOString(), category: state.drafted.category, venue: state.drafted.venue || null, reason: 'merged', into: state.merged.into || null })
  }
  return stale.map((state) => state.id)
}

// 「发」放的是哪条草稿，返回 { drafted, quoted }（只看结构：引用了哪条）：
//   · 引用了某条草稿私信（quoted）：还开着就是它（超过 12 小时也认）；已放行 / 已结掉 / 被并掉 / 没拟草稿 → drafted=null；
//   · 引用了别的消息、没引用：都空。没引用时只开着一条的，由 lib/lark-twin-label 把引用补成那条再来问；开着好几条让他引用。
export const pickDraftTarget = ({ states = new Map(), replyTo = null }) => {
  if (!replyTo) return { drafted: null, quoted: false }
  const quoted = stateOfNote(states, replyTo)
  return { drafted: quoted && isOpenDraft(quoted) ? quoted.drafted : null, quoted: Boolean(quoted) }
}

// 原消息在不在 bot 不在的会话里：草稿上记了（outside）就按它；老草稿没记的按场所——私聊、bot 不在的群算在外面（宁可多算：演练档 / 停着时少真发一条）。
const OUTSIDE_VENUES = new Set(['p2p', 'group_out'])
export const draftOutside = (drafted) => (typeof drafted?.outside === 'boolean' ? drafted.outside : OUTSIDE_VENUES.has(drafted?.venue))

// 放行：那句从他的账号回在原消息下（群里开话题回，私聊直接回）。发出去了记 released。返回出口的结果。
// 他回「发」就是点了头：道记成 released（出口只认单上能说话的道，lib/lark-outbound-routes senderIdentityOf）；场所用草稿记着的。
// 出口没真发的（返回 held：'rehearse' 演练档 / 'paused' 分身停着）：出口不另私信（onHeld='return'，回他的那句 releaseNoteText 已带上原话），
// 这里换回 { ok, heldTwin } 交给 lib/lark-twin-label——released 照记、带 held，这条草稿到此了结，但不算放行成功。
export const releaseTwinDraft = async ({ config, store, drafted, now = Date.now(), deps = {} }) => {
  const p2p = drafted.source === 'p2p'
  // 只挑了表情的草稿：放行 = 用他的账号在原消息上贴这个表情（出口 reactAsPrincipal，不回字）。
  if (!String(drafted.draft || '').trim() && drafted.emoji) {
    const reacted = await (deps.react || reactAsPrincipal)({ config, messageId: drafted.id, chatId: drafted.chatId, emoji: drafted.emoji, venue: drafted.venue || (p2p ? 'p2p' : 'group') })
    if (reacted?.ok) (deps.appendEvent || appendShadow)({ kind: 'released', id: drafted.id, at: new Date(now).toISOString(), category: drafted.category, venue: drafted.venue || null, reacted: reacted.emoji || drafted.emoji })
    return reacted?.ok ? { ok: true, messageId: null, reacted: reacted.emoji || drafted.emoji } : { ok: false, reason: reacted?.reason || '表情没贴上' }
  }
  // 那句已经回出去了（posted，lib/lark-twin-ops-ack）：不再发一遍，记 released，交给调用方接着做下文。
  if (drafted.posted) {
    ;(deps.appendEvent || appendShadow)({ kind: 'released', id: drafted.id, at: new Date(now).toISOString(), category: drafted.category, venue: drafted.venue || null, messageId: drafted.posted, posted: true })
    return { ok: true, messageId: drafted.posted, posted: true }
  }
  // 群里：起草之后这一串又有人说了话，按新情况改了再发（lib/lark-twin-draft-fresh，aven 12-09 PR-02418）。私聊出口自己核。
  const refreshed = p2p ? null : await (deps.refresh || refreshDraftBeforeRelease)({ config, drafted, outside: draftOutside(drafted), deps: deps.refreshDeps || {} })
  const out = await (deps.sendChatNote || sendChatNote)({
    config, store, phase: 'twin_release', text: refreshed?.text || drafted.draft, idempotencyKey: `twin-rel-${String(drafted.id).slice(-24)}`, onHeld: 'return',
    chat: { chatId: drafted.chatId, chatType: p2p ? 'p2p' : 'group', messageId: drafted.id, inThread: Boolean(drafted.thread), operator: drafted.sender, onBehalf: 'principal', twinLane: RELEASED_LANE, ...(drafted.venue ? { twinVenue: drafted.venue } : {}), chatName: drafted.chatName, operatorName: drafted.senderName, ...(draftOutside(drafted) ? { twinOutside: true } : {}), seenUntil: Date.parse(drafted.askedAt || drafted.at || '') || null },
  })
  // 私聊里他在原消息之后自己说过话了（出口核出来的，aven 12-06）：这句不发、草稿结掉（reason=answered），回他的那句照实说。
  if (out?.principalAnswered && !out.unchecked) {
    dismissTwinDraft({ drafted: { ...drafted, reason: 'answered' }, now, deps })
    return { ...out, answered: true }
  }
  const sent = out?.held === 'twin' ? { ok: true, messageId: null, heldTwin: out.heldTwin } : out
  if (sent?.ok) (deps.appendEvent || appendShadow)({ kind: 'released', id: drafted.id, at: new Date(now).toISOString(), category: drafted.category, venue: drafted.venue || null, messageId: sent.messageId || null, ...(sent.heldTwin ? { held: sent.heldTwin } : {}), ...(refreshed?.rewritten ? { rewritten: true } : {}) })
  return refreshed?.lines?.length ? { ...sent, refreshed } : sent
}

// 自动道判成回一句、凭现有材料答得上的（lib/lark-twin-takeover repliesDirectly）：判断拟的那句直接从他的账号回在原消息下（群里开话题回、私聊直接回），
// 不建单（aven 12-02：分身代收不是工作，不生成 task）。outside：原消息在 bot 不在的会话里（私聊、bot 不在的群），出口据此用他的身份核新消息。
// 发出去了记 takeover（带 replied = 发出去那条的 id，降级 / 纠错按结构对得上它）；出口没真发的（演练档 / 分身停着）照记、带 held。返回出口的结果。
export const sendTwinReply = async ({ config, store, record, verdict, venue = 'p2p', outside = true, now = Date.now(), deps = {} }) => {
  const p2p = record.source === 'p2p' || venue === 'p2p'
  const out = await (deps.sendChatNote || sendChatNote)({
    config, store, phase: 'twin_release', text: String(verdict?.draft || '').trim(), idempotencyKey: `twin-auto-${String(record.messageId).slice(-24)}`, onHeld: 'return',
    chat: { chatId: record.chatId, chatType: p2p ? 'p2p' : 'group', messageId: record.messageId, inThread: !p2p && Boolean(record.thread), operator: record.sender || null, onBehalf: 'principal', twinLane: 'auto', twinVenue: venue, operatorName: record.senderName || null, ...(record.chatName ? { chatName: record.chatName } : {}), ...(outside ? { twinOutside: true } : {}), seenUntil: Date.parse(record.at || '') || null },
  })
  const sent = out?.held === 'twin' ? { ok: true, messageId: null, heldTwin: out.heldTwin } : out
  if (sent?.ok) (deps.appendEvent || appendShadow)({ kind: 'takeover', id: record.messageId, at: new Date(now).toISOString(), category: verdict?.category || null, venue, replied: sent.messageId || null, ...(sent.heldTwin ? { held: sent.heldTwin } : {}) })
  // 出口核出他已经在那段私聊里自己回过了（aven 12-06）：记成跳过，代答挑选不再拿它重试。
  else if (sent?.principalAnswered && !sent.unchecked) (deps.appendEvent || appendShadow)({ kind: 'takeover', id: record.messageId, at: new Date(now).toISOString(), category: verdict?.category || null, venue, skipped: 'aven 已回', answered: true })
  return sent
}

// 放行之后回他的那句（固定格式）：真发出去了「发了。」；出口没真发的照实说、带上原本要发的那句；没发成的说原因。
const HELD_RELEASE_TEXT = { rehearse: '演练中，没真发', paused: '分身停着，没发出去' }
export const releaseNoteText = ({ sent, drafted }) => {
  if (sent?.answered) return '你已经在那段私聊里自己回过了，这句没发，草稿结掉了。'
  if (!sent?.ok) return `没发出去：${sent?.reason || '发送失败'}。草稿还在，可以再引用它回一次「发」，或者你直接去原消息回。`
  if (sent.reacted) return `贴了 [${sent.reacted}]。`
  const owes = sent.heldTwin ? null : owesOfDrafted(drafted)
  // 放行前核出这一串有新话（lib/lark-twin-draft-fresh）：发出去的跟他看过的不一样，照实说改成了什么；改不成照原句发的也说一声。
  const lead = sent.refreshed?.rewritten ? `起草后那边又有人说了话，按新情况改成了：${sent.refreshed.text}\n` : sent.refreshed?.lines?.length ? `起草后那边又有人说了话，没改成（${sent.refreshed.reason || '改写失败'}），照原句发的。\n` : ''
  if (lead && !sent.heldTwin) return lead + (owes ? (owes.when === 'after' ? `等${owes.waitFor?.who || '对方'}${owes.waitFor?.what ? `给${owes.waitFor.what}` : '那边好了'}再去${owes.todo}。` : `接着去${owes.todo}，做完回对方结果。`) : '')
  if (sent.posted) return owes ? (owes.when === 'after' ? `好，等${owes.waitFor?.who || '对方'}${owes.waitFor?.what ? `给${owes.waitFor.what}` : '那边好了'}再去${owes.todo}。` : `好，这就去${owes.todo}，做完回对方结果。`) : '那句之前已经回过了，没有要接着做的。'
  // 下文要等别人的东西（owes.when=after，lib/lark-twin-owes）：不马上开单，等到了再接着做；他引用这条回一句（东西来了）也算等到。
  if (owes?.when === 'after') return `发了。等${owes.waitFor?.who || '对方'}${owes.waitFor?.what ? `给${owes.waitFor.what}` : '那边好了'}再去${owes.todo}；东西来了你也可以回这条说一声。`
  if (!sent.heldTwin) return owes ? `发了。接着去${owes.todo}，做完回对方结果。` : '发了。'
  return `${HELD_RELEASE_TEXT[sent.heldTwin] || `没真发（${sent.heldTwin}）`}。原本会从你的账号发这句：${drafted?.draft || ''}`
}

// reason：不是他说的「不用回」时写明（answered = 放行前核出他已经自己回过了），同 merged。
export const dismissTwinDraft = ({ drafted, now = Date.now(), deps = {} }) =>
  (deps.appendEvent || appendShadow)({ kind: 'dismissed', id: drafted.id, at: new Date(now).toISOString(), category: drafted.category, venue: drafted.venue || null, ...(drafted.cell ? { cell: drafted.cell } : {}), ...(drafted.reason ? { reason: drafted.reason } : {}) })
