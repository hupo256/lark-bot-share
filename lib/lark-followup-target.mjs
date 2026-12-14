/**
 * 「这条消息接的是哪张单」只在这里认（aven 12-09 R4，docs/plan/plan-bot-finish-work-2026-12-09.md 第 4 步）。
 * 原来入口（lib/lark-ingest）、控制通道（lib/lark-control-channel 锚定 / 续跑）、负责人私信（lib/lark-principal-channel 锚定 / 纠错）、
 * 点名任务（lib/lark-directive-target）、跟到底（lib/lark-follow-command）各拿回执 / 原消息 / 说过的话 / 发件簿自己比一遍，
 * 比的东西和先后各不一样（有的只认当前代次的回执、有的不认原消息、有的不认说过的话），同一条回复在这处认得出、那处认不出
 *（11-26 BUG-8441、11-27 PR-02679、11-30 ship-regression、12-01 定时跟进的私信都落到「对不上是哪个任务」）。
 *
 * 只凭结构，按这个先后（followupTargetOf 的 steps）：
 *   explicit 带任务 id 的固定口令「继续任务 <id>」点名的那张（并进别的单的跟到并入的那张）；
 *   reply    本条回的那条消息：bot 为某张单发的消息（回执，不分代次）→ 那张单的原消息 → 对那张单说过的话（linkedMessageIds）
 *            → 发件簿里那条挂着的单；直接回的认不出再看话题根；
 *   thread   落在话题里：话题里恰好一张还开着的单（0 张或 ≥2 张归属不明，不认）；
 *   ask      我们登记过的问（在等单，lib/lark-wait-reply awaitedReplyOf）：同群里同话题 / 引用那条、在问之后；同群对不上再按事项认
 *            （aven 12-09，lib/lark-subject-waits）——本条正文 + 引用的事项键和挂着的单对上，或发话人就是被等的人，不限群；
 *            只有需求号 / 只有人对上的，只在这条冲着我们时算（addressedToUsOf：私信、@ bot / 负责人、回在我们发的消息下，E4）；
 *            精确对上好几张的第一张是这条接的，其余记 alsoWaitIds（扇出）；返回多带 via（subject / who）、keys；
 *   recent   负责人私信、没引用：这个私信里 bot 最近一条「在问他」的通知所属的单（12 小时内）。
 * 调用方只挑要哪几步、拿到之后按自己的状态规则用（挂着才续跑、他自己私信发起的不当锚点…），不再自己去比回执 / 原消息。
 * 认不出就是认不出：不拿词表读话、不落默认单。
 */

import { askByMessageId } from './lark-ask.mjs'
import { principalIds } from './lark-grants.mjs'
import { mentionsBot, parseResumeDirective, textForParse } from './lark-message.mjs'
import { SENT_LOOKBACK_MS, isOwnSentMessage, listOutbox } from './lark-outbox.mjs'
import { isSessionWaitTask } from './lark-outbound-routes.mjs'
import { sessionWaitIdOf } from './lark-session-wait.mjs'
import { twinNoteKindOf } from './lark-twin-label.mjs'
import { awaitedReplyOf } from './lark-wait-reply.mjs'

export const DEFAULT_PRINCIPAL_REPLY_WINDOW_MS = 12 * 60 * 60 * 1000
// 「在问他」的私信通知：回这些的短句默认是对它说的。结果 / 开始类通知只在本条是短指代句时才锚（长的独立私信不粘旧通知）。
// ignored_after_ack 不算（aven 12-01）：那是 bot 回他「记下了 / 照常在做」，不是在问他——原来算进来，之后 12 小时里他没引用说的每句都被粘到那张单上当指示
//（「已经加好了」粘到上一条指示单上）。
export const ASKING_RECEIPT_KINDS = new Set(['suspected', 'ask', 'waiting_confirmation', 'blocked', 'held', 'wait', 'blk', 'sus'])

// bot 在这个私信会话里对该任务最后一次发通知的时刻与类型（回执由出口登记，带 chatId；老回执没有 chatId 不算私信）。
// 11-02 复核：私信通知按负责人 open_id（ou_）发、回执也记 ou_，而他回过来的 p2p 消息 chat_id 是 oc_，只比 msg.chatId 永远对不上；
// 回执的 chatId 等于本次私信的 chat_id、或等于负责人 open_id 的都算这个会话。
export const latestDmReceipt = (task, dmChatId, principalOpenId = null) => (task?.receipts || [])
  .filter((receipt) => [dmChatId, principalOpenId].filter(Boolean).includes(receipt?.chatId))
  .reduce((best, receipt) => {
    const at = Date.parse(receipt.createdAt || '') || 0
    return at > (best?.at || 0) ? { at, kind: receipt.kind || null } : best
  }, null)

// 点名的那条已并进别的单（superseded + supersededBy）：认并入的那单（最多跟 5 层）。b3 ep-1021-d4e64d：aven「继续任务 <已并入的 id> 确认扩大范围」
// 锚在 superseded 那条上，走成了「指示任务」再并回去续跑，确认扩大范围没落成批准。
export const followMerged = (store, task) => {
  let current = task
  for (let hop = 0; hop < 5 && current?.status === 'superseded' && current.supersededBy; hop += 1) {
    const next = store?.get?.(current.supersededBy) || null
    if (!next) break
    current = next
  }
  return current
}

// 发件簿里这条消息（bot / 分身发出去的）。私信他的通知按 open_id（ou_）发、记的也是 ou_，他回过来的 chat_id 是 oc_，几个会话都查。
const outboxEntryOf = ({ messageId, chatIds = [], now = Date.now(), list = listOutbox }) => {
  if (!messageId) return null
  for (const chatId of [...new Set(chatIds.filter(Boolean))]) {
    const entry = list({ chatId, sinceMs: now - SENT_LOOKBACK_MS }).find((item) => item.messageId === messageId)
    if (entry) return entry
  }
  return null
}

// 他回的这条私信在发件簿里挂着哪张单（出口记的 taskId）：不登记回执的通知（每日汇总这类，receipt=none）也认得回来——
// 摘要只列一张单时挂在它上面（lib/lark-daily-digest），引用摘要说「回复他 可以」就是对这张单说的（aven 12-04 Ruth）。没挂单 / 不是我们发的返回 null。
export const noteTaskOf = (args) => outboxEntryOf(args)?.taskId || null
// 发件簿里记着、没挂任务的通知（发版自测结果、检查攒够次数要他定、体检、定时任务结论…）：返回它的 phase。那条背后本来就没有任务，
// 对不上是必然的（11-30 aven 回「不拦，维持只记」在 ship-regression 攒够 10 次的私信下，bot 回「对不上是哪个任务」）。
export const untaskedNoteKindOf = (args) => {
  const entry = outboxEntryOf(args)
  return entry ? (entry.taskId ? null : entry.phase || 'note') : null
}

// 本条回的是我们发的、本来就不挂任务的一句（负责人私信里）：bot 的提问（lib/lark-ask）、分身的提醒 / 草稿 / 升级问询（lib/lark-twin-label）、
// 发件簿里没挂任务的通知。返回 { kind, ... }，不是返回 null。deps 让测试换掉这三处（名字照私信主通道原来的注入名）。
export const quotedNoteOf = ({ msg, config, deps = {} }) => {
  const id = msg?.replyToDirect
  if (!id) return null
  const asked = (deps.askByMessageId || askByMessageId)(id)
  if (asked) return { kind: 'ask', ask: asked }
  const twin = (deps.twinNoteKindOf || twinNoteKindOf)(id)
  if (twin) return { kind: 'twin_note', note: twin }
  const untasked = (deps.untaskedNoteKindOf || untaskedNoteKindOf)({ messageId: id, chatIds: [msg.chatId, config?.notifyOpenId], list: deps.list })
  return untasked ? { kind: 'note', note: untasked } : null
}

// 一个消息 id 是哪张单的：bot 为它发的消息（回执，不分代次——续跑过 epoch++ 后人回旧卡也要认回来）→ 它的原消息（task.id 就是原 @ 的 message_id）
// → 对它说过的话（控制通道 / 私信主通道登记的 linkedMessageIds、记成 messageId 的）→ 发件簿里那条挂着的单（给了 notes 才查）。
// 返回 { task, via: receipt | origin | linked | note }，认不出 null。
export const taskOfMessage = ({ store, id, notes = null }) => {
  if (!id || !store) return null
  const byReceipt = store.findTaskByAnyReceipt?.(id) || store.findByReceiptMessageId?.(id) || null
  if (byReceipt) return { task: byReceipt, via: 'receipt' }
  const origin = store.get?.(id) || null
  if (origin) return { task: origin, via: 'origin' }
  const linked = (store.list?.() || []).find((task) => (task.linkedMessageIds || []).includes(id) || task.messageId === id) || null
  if (linked) return { task: linked, via: 'linked' }
  const taskId = notes ? noteTaskOf({ messageId: id, ...notes }) : null
  const noted = taskId ? followMerged(store, store.get?.(taskId) || null) : null
  return noted ? { task: noted, via: 'note' } : null
}

// 这个消息 id 是哪张在等单的（会话登记的「在等别人」单，lib/lark-session-wait）：它问的那条（sw-<om_>）、或它私信过他的那条（回执）。
export const waitOfMessage = ({ store, id }) => {
  if (!id || !store) return null
  const asked = store.get?.(sessionWaitIdOf(id))
  if (asked && isSessionWaitTask(asked)) return { wait: asked, via: 'quoted_ask' }
  const owner = taskOfMessage({ store, id })?.task
  return owner && isSessionWaitTask(owner) ? { wait: owner, via: 'quoted_receipt' } : null
}

// 话题里恰好一张还开着的单（0 张或 ≥2 张归属不明，退回新任务，绝不误关）。
export const threadTaskOf = ({ msg, store }) => {
  const threadRoot = msg?.threadRootId || msg?.replyTo
  const active = threadRoot ? store?.listActiveByThread?.(threadRoot, { excludeId: msg.messageId }) || [] : []
  return active.length === 1 ? active[0] : null
}

// 本条是在回我们吗（入口的「回复 bot」触发）：直接回 / 话题根是 bot 为某张单发的消息；或话题根是别人找我们的那条（一张单的原消息）、
// 我们已经在同一个群里回过它（aven 12-08 ai秘密探索：Amy @ 后我们在话题里答了，他接着在话题里追问没再 @，只进了镜像）。
// 是不是对我们说的照旧由分类器读（mentionedBot=false）。
export const repliesToUs = ({ msg, store }) => {
  const viaReceipt = (id) => Boolean(id && (store?.findTaskByAnyReceipt?.(id) || store?.findByReceiptMessageId?.(id)))
  if (viaReceipt(msg?.replyToDirect) || viaReceipt(msg?.threadRootId)) return true
  const rootTask = msg?.rootId ? store?.get?.(msg.rootId) : null
  if (!rootTask || rootTask.chatId !== msg.chatId) return false
  return (rootTask.receipts || []).some((receipt) => !receipt.chatId || receipt.chatId === msg.chatId)
}

// 这条是不是冲着我们来的（按事项认在等单时，只有需求号 / 只有人对上的只在这时算，E4）：私信、@ 了 bot 或负责人、回在我们发的消息下
//（任务回执 / 话题根，repliesToUs；或发件簿里记着的那条——分身从 aven 账号说的许下文就在这里）。只看结构。isOwn 给测试换。
export const addressedToUsOf = ({ msg, store, config = {}, isOwn = isOwnSentMessage }) => {
  if (!msg) return false
  if (msg.chatType === 'p2p' || mentionsBot({ msg, config })) return true
  const ours = principalIds(config)
  if ((msg.mentions || []).some((mention) => ours.includes(mention.id))) return true
  return repliesToUs({ msg, store }) || Boolean(msg.replyToDirect && isOwn({ chatId: msg.chatId, messageId: msg.replyToDirect }))
}

// 负责人私信里 bot 最近一条通知所属的单（窗口内、类型是「在问他」）。最近一条是他自己私信发起的单（isOwn）也照实返回、由调用方决定不锚。
const recentDmTaskOf = ({ msg, store, config, now, windowMs }) => {
  let best = null
  for (const task of store?.list?.() || []) {
    const receipt = latestDmReceipt(task, msg.chatId, config?.notifyOpenId)
    if (receipt && receipt.at > (best?.receipt.at || 0)) best = { task, receipt }
  }
  if (!best || now - best.receipt.at > windowMs) return null
  return { task: best.task, asking: ASKING_RECEIPT_KINDS.has(best.receipt.kind) }
}

const STEPS = ['explicit', 'reply', 'thread', 'ask', 'recent']

/**
 * 这条消息接的是哪张单。返回第一步认出的：
 *   { step: 'explicit', task, directive }          点名的（task 可能是 null：点名的 id 不在库里，调用方照实回话）；
 *   { step: 'reply', task, via, from }             from = direct（直接回的那条）| root（话题根）；
 *   { step: 'reply', task: null, unknown: true }   直接回了一条认不出的消息（只在后面几步也认不出时返回，调用方别拿「最近一条」去猜）；
 *   { step: 'thread', task }；{ step: 'ask', awaited }；{ step: 'recent', task, asking }。
 * 都认不出返回 null。deps.awaitedReplyOf / deps.rowsOf / deps.isOwn / deps.quoteOf / deps.isI18nKey 给测试换。
 */
export const followupTargetOf = ({ msg, store, config = {}, now = Date.now(), steps = STEPS, notes = null, windowMs = config?.principalReplyWindowMs || DEFAULT_PRINCIPAL_REPLY_WINDOW_MS, deps = {} }) => {
  if (!msg) return null
  const want = new Set(steps)
  if (want.has('explicit')) {
    const directive = parseResumeDirective(textForParse(msg))
    if (directive) return { step: 'explicit', task: followMerged(store, store?.get?.(directive.taskId) || null), directive }
  }
  if (want.has('reply')) {
    const direct = msg.replyToDirect
    const hit = taskOfMessage({ store, id: direct, notes })
    if (hit) return { step: 'reply', task: hit.task, via: hit.via, from: 'direct' }
    const root = msg.replyTo && msg.replyTo !== direct ? taskOfMessage({ store, id: msg.replyTo }) : null
    if (root) return { step: 'reply', task: root.task, via: root.via, from: 'root' }
  }
  if (want.has('thread')) {
    const task = threadTaskOf({ msg, store })
    if (task) return { step: 'thread', task }
  }
  if (want.has('ask')) {
    const addressed = () => addressedToUsOf({ msg, store, config, ...(deps.isOwn ? { isOwn: deps.isOwn } : {}) })
    const awaited = (deps.awaitedReplyOf || awaitedReplyOf)({ store, msg, config, now, addressed, ...(deps.rowsOf ? { rowsOf: deps.rowsOf } : {}), ...(deps.quoteOf ? { quoteOf: deps.quoteOf } : {}), ...(deps.isI18nKey ? { isI18nKey: deps.isI18nKey } : {}) })
    if (awaited) return { step: 'ask', awaited }
  }
  // 直接回了一条认不出的消息：不拿「最近一条」去猜（11-04 b3 cacad3d4：回在列了两条候选的追问下，被 recent 锚到刚私信过的送礼单）。
  if (want.has('reply') && msg.replyToDirect) return { step: 'reply', task: null, unknown: true }
  if (want.has('recent')) {
    const recent = recentDmTaskOf({ msg, store, config, now, windowMs })
    if (recent) return { step: 'recent', ...recent }
  }
  return null
}
