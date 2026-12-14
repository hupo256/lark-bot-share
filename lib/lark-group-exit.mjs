/**
 * 发给人的消息的唯一出口（改写自 livesite sendGroupCard，去 webhook；对话层 11-01；11-19 收口：私信负责人、文件 / 图片、不带任务的会话消息都从这里出）。
 *   · sendReply          群 / 话题 / 私信里对任务说一句；
 *   · sendChatNote       不带任务的会话消息（指令回话、部署进展、自修工单回原话题、进群那句）——包一层假任务走 sendReply；
 *   · sendFileReply      文件 / 图片（对接文档 md、联调阻塞截图）；
 *   · sendPrincipalNote  私信负责人（去向表 principalChatOf：config.notifyOpenId）；文字 / 纯文本 / 卡片 / 图片文件都从它出，网关、worker、bug 表轮询三个进程共用。
 *   · sendBugComment     bug 表记录下的评论 / 评论楼里的回话（bot 身份，aven 12-01；实现在 lib/lark-group-exit-comment，体量预算拆出，从这里再导出）。
 * 每种消息（phase / 私信的 kind）适用哪些规则只看 lib/lark-group-phases.mjs 的表：超长转文档、出口闸去重、回复原消息还是直发、登记回执、要不要按说话方式重写。
 *   · 表里没有的 phase / kind 拒发；
 *   · 最后一道防线（查 lib/lark-outbound-routes.mjs 的去向表，不另写判断）：整行没有一格发原会话的任务——bug 表的拒发；
 *     只私信负责人的（部署复测）拉回负责人私信再发，上游把 chatId 改投成了群也进不了群；
 *   · 群里回人一律开话题回（aven 11-19）：只在这里判（去向表 isGroupConversation），调用方不自己带 --reply-in-thread；
 *   · 闸拦下（gated）返回 { ok: false, gated: true }——拦下就是没发，调用方不得当「群里已回」（livesite 10-16 真机：拦下返回 ok:true，
 *     私信告诉负责人「群里已回」，群里其实没发）；按幂等键去重的（私信负责人、文件）重复 = 这一条已经送到过，返回 ok + repeated，不发第二遍；
 *   · 发出去了记进发件簿（对着谁、哪个主题、哪个阶段、说了什么、message_id），receipt=task 的还登记成任务回执——回复 bot 任何一句都能锚回任务。
 *   · 发出前核一次这一串（aven 11-23「不等」，preSendCheck；哪些消息要核看阶段表 fresh 列）：负责人本人已经在这一串里回了 → 不发
 *     （返回 gated + principalAnswered，调用方把这句留给他）；读完之后别人又说了话、调用方说自己还能重判（rejudge）→ 不发、把新消息交回去重判；
 *     调用方重判不了的照发。「有没有新消息」「是不是他回的」只看结构（发送人、这一串、时间先后），读本机消息镜像，不调接口、不等。
 *     例外是分身代答的外场单（别人私聊负责人 / bot 不在的群里点名他：bot 读不到那个会话、没有镜像，aven 11-28）：发之前用他的身份现拉这个会话
 *     「读到的那一刻之后」的消息来核——私聊整个会话当一串，群照旧按话题 / 回复关系；他本人说过话就不发；拉不到 = 核不了，也不发
 *     （宁可扣下也不要两边同时回），和「他已经回了」走同一条路。
 *   · 用谁的账号发（aven 11-28「找谁谁回」）：只问去向表 senderIdentityOf——分身替负责人接的单（task.onBehalf）从他的账号回、文字结尾带「（Aven.bot）」，
 *     不是代答单的群消息 aven 12-01 起也从他的账号发（出口统一是分身，分身停着改投他私信、不退回 bot 发群）；只剩他的私信和 bot 自己的私聊会话用 bot。
 *     代答单上没写能说话的道（task.twinLane，lib/lark-twin-intake 落地时定）、分身停了（lib/lark-twin-lanes twinOpen）、或这张单的场所
 *     在演练（rehearsing：配置 twin.rehearse，场所读单上的 twinVenue）时，这种单的话不在原会话出声、表情也不贴：记成扣下的草稿、私信他，
 *     返回 held（不是 ok）。用他的账号调 lark-cli 只许这里（principalRun / reactAsPrincipal），单测扫源码。
 *     不是代答格子的那两格（主动发的 / 其它从他账号发的回话，lib/lark-twin-lanes sendCellOf）被降级了（aven 12-02，lib/lark-twin-tally）也一样扣下、回「发」才发。
 * lib/lark-cli 的 sendMarkdown / replyMarkdown / sendChatMessage / replyFile 只许这里调（单测扫源码，白名单逐条写理由）。
 * deps 可注入 replyMarkdown / sendMarkdown / sendChatMessage / replyFile / publish（单测桩掉 lark-cli）。
 */

import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'

import { reactAsAck, reactToMessage, reactToSocial } from './lark-ack-reaction.mjs'
import { formatLarkCliError, larkCallFailed, replyFile as replyFileCli, replyMarkdown as replyMarkdownCli, runLarkCli, sendChatMessage as sendChatMessageCli, sendMarkdown as sendMarkdownCli } from './lark-cli.mjs'
import { GROUP_TEXT_MAX, keepGroupTextShort, publishMarkdownDoc } from './lark-docs.mjs'
import { DAILY_KINDS, groupPhasePolicy, principalKindPolicy } from './lark-group-phases.mjs'
import { deferNote } from './lark-principal-daily.mjs'
import { dedupeMentions, headline, mentionTag, renderMentions, withDocLink } from './lark-human-text.mjs'
import { rewriteClean, templateHitOf } from './lark-chase-say.mjs'
import { BUG_COMMENT_PHASES, isGroupConversation, isTwinDmTask, repliesInThread, principalChatOf, senderIdentityOf, withTwinTag } from './lark-outbound-routes.mjs'
import { SENT_LOOKBACK_MS, listOutbox, listOutboxAll, recordRecall } from './lark-outbox.mjs'
import { gateOf, noteCommitment, safeRecord } from './lark-group-exit-ledger.mjs'
import { fetchChatRows, outsideRowsFor, preSendCheck, principalAnsweredSince, principalRun, relayAnswerCheckOf, replyAnchorsOf, twinOutside } from './lark-group-exit-fresh.mjs'
import { APPROVED_PHASES, HELD_REASON, exitHeldWhy, exitHome, twinDm, twinHeldWhy } from './lark-group-exit-home.mjs'
import { bugCommentRecallArgs } from './lark-group-exit-comment.mjs'
import { mentionOf, waitsOf, writtenMentionsOf } from './lark-people.mjs'
import { noteHeld } from './lark-reply-obligation.mjs'
import { recordChatActivity } from './lark-chat-activity.mjs'
import { renderReadingBlock } from './lark-reading.mjs'
import { externalChatIds } from './lark-twin-lanes.mjs'
import { sendViaWeb, webSendOpen, webTroubleNote } from './lark-web-send.mjs'
import { DOC_LINK_SLOT, detailDocMarkdown, fillDocSlot, placeDocLink, voiceRewrite } from './lark-voice.mjs'

export { sendBugComment } from './lark-group-exit-comment.mjs'
export { bugRoundAskOf, twinDm } from './lark-group-exit-home.mjs'
export { renderMentions } from './lark-human-text.mjs'
export { FRESH_REJUDGE_MAX, seenUntilOf, preSendCheck, chatRowOf, fetchChatRows, principalAnsweredSince, replyAnchorsOf, principalRun, twinOutside } from './lark-group-exit-fresh.mjs'

// 从他账号发的话去掉两种 @（aven 12-07 分身安全）：@所有人（分身不替他群发通知）和 @bot（他账号发出的 @bot 在入口就是负责人的指令，
// 发件簿漏记一次就会被当成他下的命令去执行）。只按 at 标签的结构认，标签换成同名纯文字，话照发、不拦不扣。纯函数。
export const defuseTwinMentions = (body, { botOpenIds = [] } = {}) => {
  const bots = new Set(botOpenIds.filter(Boolean))
  return String(body || '').replace(/<at user_id="([^"]*)">([^<]*)<\/at>/g, (tag, id, name) =>
    id === 'all' ? `@${name || '所有人'}` : bots.has(id) ? `@${name || 'bot'}` : tag)
}

// 幂等键：任务 + 代次 + 短码（≤ 50，代次不被截掉）。code ∈ ack / nt / done / fail / noop / blk / wait / ask / rm1 / rm2 / rel / sus / od / pn-xx。
export const replyKeyFor = (task, code, extra = '') => `${task?.id || 'na'}-e${task?.epoch || 0}-${code}${extra}`.slice(0, 50)

// 用负责人的账号调 lark-cli（分身代发，aven 11-28）：只有出口用，身份由去向表 senderIdentityOf 定。lib/lark-cli 的用户身份护栏（断网不调、凭证保护）照常生效。
const runOf = (identity, deps) => (identity === 'user' ? { run: deps.principalRun || principalRun } : {})

// 会话形态（'p2p' | 'group' | null）：会话手发（scripts/lark-say）只给了 oc_，私聊和群的 chat_id 都是 oc_，按群发会在私聊里开话题。
// 用他的账号查会话信息（bot 不在别人和他的私聊里，查不到）；ou_ 直接算私聊；查不到返回 null，调用方按原来的群处理。
export const conversationModeOf = async ({ chatId, deps = {} }) => {
  const id = String(chatId || '')
  if (id.startsWith('ou_')) return 'p2p'
  const mode = id.startsWith('oc_') ? (await chatDataOf(id, deps))?.chat_mode : null
  return mode === 'p2p' ? 'p2p' : mode ? 'group' : null
}
const chatDataOf = async (id, deps) => {
  const result = await (deps.principalRun || principalRun)(['api', 'GET', `/open-apis/im/v1/chats/${id}`, '--format', 'json'])
  if (larkCallFailed(result)) return null
  try {
    return JSON.parse(String(result.stdout || '{}'))?.data || null
  } catch {
    return null
  }
}

// 发件簿记账 / 出口闸 / 回复义务记账：lib/lark-group-exit-ledger（出口两个文件共用，体量预算拆出）。

// 重写时给模型的上下文：任务原文里已经带着本条 + 话题 / 群里前面的消息（lark-ingest 拼的【本条 @】【话题首条】…），再加是谁在说。
// 带上收到消息时读出来的那份解读（lib/lark-reading）：出口不再自己从头猜对方在说什么、等什么。
const voiceContextOf = (task) => [task.operatorName ? `说话人：${task.operatorName}` : null, task.chatName ? `群：${task.chatName}` : null, renderReadingBlock(task) || null, String(task.text || '')].filter(Boolean).join('\n')

// 这一句是不是说给负责人本人的（他的私信 / 他私信发起的任务在私信里回他）。
const toPrincipal = (task, config) => Boolean(config.notifyOpenId) && (task.chatId === config.notifyOpenId || (task.chatType === 'p2p' && task.operator === config.notifyOpenId))

// 按 aven 的说话方式重写（lib/lark-voice；哪种消息重写只看规则表 voice 列，调用方可按本轮改场景，如代答的回话轮把 done 当 reply）。
// 读的人是负责人本人时（他私信发起的任务回在他私信里）按 principal 说——对他说，不是替他说；原先这种一律不重写（11-20 计划 §5 改成只看表）。
// docUrl：执行时建好的细节文档。草稿里不再拼「材料在这里：/ 详细见：<url>」（模型要保住每个链接，就把模板尾巴原样留下了，11-20 群里「材料：…」+「详情：…」两个链接），
// 而是让模型在合适的位置写一次占位、出口换成链接；长汇报另写的详情文档末尾挂上这份细节文档，群里仍只一个链接。
// 返回要发的正文；没重写 / 不合格返回 null，调用方走原来的发法（草稿 + 「详细见：<url>」）。
const voiceBody = async ({ config, task, rendered, situation: tableSituation, policy, title, publish, docUrl, deps }) => {
  if (!tableSituation || tableSituation === 'keep') return null
  const situation = toPrincipal(task, config) ? 'principal' : tableSituation
  const long = policy.overflow === 'to_doc' && rendered.length > GROUP_TEXT_MAX
  const context = voiceContextOf(task)
  // 从负责人账号发的（分身代答，去向表 senderIdentityOf）：改写时告诉模型「你就是 aven」，不再按「你是 Aven.bot、不是 aven 本人」写（11-28 催办那一路盘出来的）。
  const voiced = await (deps.voiceRewrite || voiceRewrite)({ draft: rendered, context, situation, long, docLink: Boolean(docUrl), config, asPrincipal: senderIdentityOf(task) === 'user' })
  if (!voiced.ok) {
    console.log(`[lark-gateway] ${task.id || ''} 没按说话方式重写，原样发：${voiced.reason}`)
    return null
  }
  if (!voiced.text.includes(DOC_LINK_SLOT)) return voiced.text
  if (!long) return docUrl ? fillDocSlot(voiced.text, docUrl) : null
  const published = await publish({ title, markdown: detailDocMarkdown(voiced.doc, docUrl) })
  return published?.ok && published.url ? fillDocSlot(voiced.text, published.url) : null
}

// 写好的话不再改写（plan-fast-accurate-cheap 第 5 节：口吻在写的那一刻就对）：出口只做结构检查——去向（exitHome）、@ 谁（renderMentions /
// mentionOf）、断言凭据（写它的那一侧已核：前台落地时 lib/lark-intake-resolve unsupportedClaim，没过的记 replyDropped、不再算前台写的；
// 执行器回写时 lib/lark-run-report buildOutcome，没过的收回 say）、不重复（出口闸）、承诺记账（阶段表 commit 列），不走 lib/lark-voice 改写。
//   · 前台那句：认法只看结构——这条任务的分类结果是前台出的、要发的就是它那句 reply（调用方补的句尾标点不算）。纯函数。
//   · 执行器那句（outcome.say）：调用方（lib/lark-delivery）用的就是它，传 voiced=true。
const bareLine = (text) => String(text || '').trim().replace(/[。.！!]+$/, '')
export const isFrontDeskLine = (task, text) => {
  const cls = task?.intake?.classification
  return cls?.voiced === true && !cls.replyDropped && Boolean(cls.reply) && bareLine(text) === bareLine(cls.reply)
}

// 会话手发的（scripts/lark-say）单上只有群 id、没有群名：转他私信前现查一次，不然他不知道该贴到哪个群（aven 12-10「哪个群」）。查不到就照旧不写。
const withChatName = async (task, deps) => {
  if (!task?.chatId || task.chatName || twinDm(task)) return task
  const chatName = (await chatDataOf(task.chatId, deps))?.name
  return chatName ? { ...task, chatName } : task
}
// 改投他私信时写在前面的那句：这句原本要发到哪、为什么没发出去。
const heldNoteOf = (why, original, composed) => {
  const where = twinDm(original) ? '私聊里' : original?.chatName ? `「${original.chatName}」里` : ''
  const head = why === 'denied' ? '外部群我发不了，这句你贴一下' : `${{ rehearse: '演练', unchecked: '没核到你在那边回没回', lane: '草稿' }[why] || '分身停着'}，这句没发出去`
  return `【${head}】原本要回${where}${original?.operatorName ? ` ${original.operatorName}` : '对方'}：\n${composed}`
}

// 外部群接口发不了（230027），改从他登录的网页版发（lib/lark-web-send，aven 12-10）：已知的外部群直接走网页，不知道的先走接口、被拒了再走。
// 话、图片、文件共用；网页登录掉了 / 点了发送没核到，这里顺带私信他。chatId 为空（不是群）只走接口。
const sendOrWeb = async ({ config, store, identity, chatId, chatName = null, label, web, api, deps }) => {
  const open = identity === 'user' && webSendOpen({ config, chatId })
  if (!open || !(deps.externalChatIds || externalChatIds)().has(chatId)) {
    const sent = await api()
    if (!open || sent?.ok || !sent?.denied) return sent
  }
  const sent = await (deps.sendViaWeb || sendViaWeb)({ config, chatId, ...web })
  if (sent.reason) console.warn(`[lark-gateway] ${label} 网页版 Lark：${sent.reason}`)
  if (sent.login || sent.unconfirmed) {
    const named = await withChatName({ chatId, chatName }, deps)
    await sendPrincipalNote({ config, store, ...webTroubleNote({ sent, chatName: named.chatName, body: web.markdown || `[${web.file.image ? '图片' : '文件'}] ${basename(web.file.path)}`, now: new Date() }), voiced: true, deps })
  }
  return sent
}
// 图片 / 文件在外部群没发成：改投他私信，让他自己贴（和发不了的那句话同一条路）。
const handFileOver = async ({ config, store, original, filePath, image, key, deps }) => {
  const named = await withChatName(original, deps)
  const sent = await sendPrincipalNote({ config, store, text: `[${image ? '图片' : '文件'}] ${basename(filePath)}（「${named?.chatName || '外部群'}」里没发成，要你贴）`, kind: 'private', idempotencyKey: `web-file-${createHash('sha1').update(`${original?.chatId}|${key || filePath}`).digest('hex').slice(0, 16)}`, file: { path: filePath, image }, deps })
  return { ok: Boolean(sent?.ok), messageId: sent?.messageId || null }
}

// 群里 / 私信里对任务说一句。返回 { ok, messageId, gated, reason, via }。
// 代答单这句没从他的账号发（单上的道不让说 / 分身停着 / 演练，exitHome heldTwin）：返回 { ok: false, held: 'twin', heldTwin }——没回给对方，
//   调用方不得当「已经回了」（11-29 复查：原来返回 ok，交付私信他「群里已回」、回复义务记成答过、30 分钟 / 4 小时巡检都不再管）。
//   这句记成扣下的草稿（lib/lark-reply-obligation noteHeld：他回「就这样回」才发，义务不算答过）；onHeld='notify'（默认）由这里私信他草稿，
//   'return' 由调用方自己私信（交付的结论 / 要材料、放行草稿：它们有自己的那句，这里再发一条就重复了）。
// fresh：发出前核这一串用（阶段表 fresh=check 的才核）——{ rejudge: 调用方还能不能带上新消息重判, isTask: 这条消息是不是已经另起了任务, check: 可注入 }。
//   负责人已经回了：返回 { ok: false, gated: true, principalAnswered: true }；有新消息且 rejudge：返回 { ok: false, gated: true, fresh: [...] }，都没发。
// keepLeading：超长转文档时群里多留开头几行（lark-docs keepGroupTextShort）。
// headline：第一行单独成段加粗（话题收起时的摘要取它；lib/lark-cli headlinePostContent）。
// voice：本轮按哪种话重写（reply / report / ask / chase / keep），不传按规则表。
// docUrl：执行时建好的细节文档，text 里不带它；重写时由模型自然地带一次，没重写就在末行「详细见：<url>」。
// voiced：text 是执行器按 aven 口吻写好的那句（outcome.say），原样发：不改写，链接按结构放（写了占位就填，没写放末行）。
export const sendReply = async ({ config = {}, store, task: original, phase, text, mentions: given = [], idempotencyKey, keepLeading = false, headline: asHeadline = false, voice = null, docUrl = null, voiced = false, fresh: freshOpt = {}, onHeld = 'notify', deps = {} }) => {
  const home = exitHome({ task: original, config, what: phase, deps })
  if (!home.task) return home.refused
  const { task } = home
  // 用谁的账号发：去向表定（分身替负责人接的单 → 他的账号；被改投私信的已经去掉 onBehalf → bot）。
  const identity = senderIdentityOf(task)
  const policy = groupPhasePolicy(phase)
  if (!policy) {
    const reason = `群消息类型 ${phase} 不在出口规则表（lib/lark-group-phases.mjs），拒发`
    console.error(`[lark-gateway] ${task.id || '?'}：${reason}`)
    return { ok: false, messageId: null, gated: false, reason, via: null }
  }
  if (!task.chatId) return { ok: false, messageId: null, gated: false, reason: 'missing chatId', via: null }
  // dm：只有分身代答的私聊才核（放行的草稿 / 自动回的那句，aven 12-06），群里的那几种照旧不核。
  if (policy.fresh === 'check' || (policy.fresh === 'dm' && isTwinDmTask(original || task))) {
    const injected = freshOpt.check || deps.preSendCheck
    // 代答的外场单：现拉这个会话来核（注入了整个核对的单测除外）；核不了就不发，和「他已经回了」同一条路交回调用方（扣成草稿私信他）。
    const liveRows = twinOutside(original) && (deps.fetchChatRows || !injected) ? await outsideRowsFor({ task: original, config, deps }) : undefined
    if (liveRows === null) {
      console.log(`[lark-gateway] ${phase} ${task.id || ''} 不发：核不了他本人在这个会话里回没回`)
      const refused = { ok: false, messageId: null, gated: true, principalAnswered: true, unchecked: true, reason: '核不了他本人在这个会话里回没回，这句没发', via: null }
      // 结论那句交回交付（lib/lark-delivery 按扣下的草稿私信他，回「就这样回」才发）；其余的（收到 / 记下了 / 直接答的那句 / 追问…）调用方不扣，
      // 这里直接把这句交给他看，不然对方没收到、他也不知道（11-28 批 2 合并时补）。
      // onHeld='return' 的（放行草稿 / 分身自动回，lib/lark-twin-draft）调用方自己告诉他，这里不另私信。
      if (phase === 'done' || onHeld === 'return') return refused
      const handed = await sendPrincipalNote({ config, store, text: heldNoteOf('unchecked', original, renderMentions(text, given)), taskId: null, kind: 'private', idempotencyKey: replyKeyFor(task, 'unk', `-${phase}`.slice(0, 12)), deps })
      return { ...refused, handedBack: Boolean(handed?.ok) }
    }
    const seen = (injected || preSendCheck)({ task: original || task, config, isTask: freshOpt.isTask || ((id) => Boolean(store?.has?.(id)) && id !== task.id), ...(liveRows ? { rows: liveRows } : {}) })
    // 他私信交代、回到别人那条下的那句：从被回的那条算起再核一次他自己回过没有（lib/lark-group-exit-fresh relayAnswerCheckOf；核不了按没回，照发他交代的话）。
    const relay = seen.principalAnswered ? null : relayAnswerCheckOf(original)
    const relayAnswered = !relay ? false
      : injected && !deps.fetchChatRows ? Boolean(injected({ ...relay, config }).principalAnswered)
        : await principalAnsweredSince({ ...relay, config, deps: { ...deps, ...(injected ? { preSendCheck: injected } : {}) } }).catch(() => false)
    if (seen.principalAnswered || relayAnswered === true) {
      console.log(`[lark-gateway] ${phase} ${task.id || ''} 不发：负责人已经在这一串里回了${relayAnswered === true ? '（他交代之前就自己回过对方那条）' : ''}`)
      // 不挂任务的结论那句（分身自动回 / 放行的草稿）：他本人回过了，那条消息算答过，记进回复义务（有任务的由交付按 principalAnswered 结，lib/lark-delivery）。
      if (!original?.id && policy.commit === 'conclude') noteCommitment({ task: original || task, phase, commit: 'conclude', text: '（负责人本人已在这一串回过）' })
      return { ok: false, messageId: null, gated: true, principalAnswered: true, reason: '负责人已经在这一串里回了，这句没发', via: null }
    }
    if (seen.fresh.length && freshOpt.rejudge) {
      console.log(`[lark-gateway] ${phase} ${task.id || ''} 先不发：读完之后这一串又有 ${seen.fresh.length} 条新消息，带上重判`)
      return { ok: false, messageId: null, gated: true, fresh: seen.fresh, newestAt: seen.newestAt, reason: '发出前这一串有新消息，带上重判', via: null }
    }
  }
  if (home.heldTwin) return holdTwinLine({ config, store, original, phase, text, mentions: given, docUrl, voiced, why: home.heldTwin, notify: onHeld !== 'return', deps })
  // 正文里自己写的「@名字」（执行器 / 前台写好的话常这么开头）也换成真 @：认人只问 lib/lark-people，认不出的原样留文字。
  // 私聊里不 @ 人（有过一次：私聊的回话在行首 @ 了不在这个私聊里的第三个人，看着像发错了会话）：
  // 两个人的私聊没有第三个人可叫，对方也不用 @；名字留在正文里。调用方给的 mentions 一律不渲染，返回的 mentioned 照实是空的（在等谁按它记）。
  const inGroup = isGroupConversation(task)
  const mentions = !inGroup ? [] : [...given, ...(await (deps.writtenMentionsOf || writtenMentionsOf)({ text, task: original || {}, config, exclude: given, lookup: deps.lookup }))]
  // 写好的话（执行器 / 前台按 aven 口吻写的）原样发：细节文档链接按结构放（placeDocLink），不改写。
  const written = voiced || isFrontDeskLine(original, text)
  const linked = (body) => (written ? placeDocLink(body, docUrl) : withDocLink(body, docUrl))
  const draft = dedupeMentions(renderMentions(text, mentions))
  const rendered = linked(draft)
  // overflow=to_doc：群消息只放结论（aven 2026-10-22），仍超长就整段转云文档、群里留第一行 + 链接；不截断，建不成原样发。
  const publish = deps.publish || ((args) => publishMarkdownDoc({ ...args, identity: config.docIdentity || 'user' }))
  const title = `${headline(task) || task.id}（完整内容）`
  let voicedBody = written ? null : await voiceBody({ config, task, rendered: draft, situation: voice || policy.voice, policy, title, publish, docUrl, deps })
  // 改写出来的话里模型自己写的「@名字」（看上下文知道在回谁）同样换成真 @，与上面同一套：认人问 lib/lark-people，只换正文里点到名的、不往行首补，
  // 同一人只留一个（aven 11-25 PR-02679：改写写了纯文字「@Perry」，回落直发又在行首补了真 @，群里成了「@Perry @Perry」）。
  // 给别人看的话里还带固定套话（「还等你回：」「补上回我一句就继续」…）：当场带着反馈按上下文改写后发（lib/lark-chase-say rewriteClean，
  // aven 12-07 晚「写出来还带套话，你就根据上下文改成人话再发…不要老是停下来问我」）；写不成按发送失败返回，不转私信他。放行的、说给他本人的不管。
  if (!APPROVED_PHASES.has(phase) && !toPrincipal(task, config) && templateHitOf(voicedBody || text)) {
    const situation = ['reply', 'report', 'ask', 'chase'].includes(voice || policy.voice) ? voice || policy.voice : 'reply'
    const fixed = await (deps.rewriteClean || rewriteClean)({ first: voicedBody || text, draft, context: voiceContextOf(task), situation, docLink: Boolean(docUrl), config, asPrincipal: identity === 'user', deps: { voiceRewrite: deps.voiceRewrite } })
    if (!fixed.ok) {
      console.log(`[lark-gateway] ${phase} ${task.id || ''} 带套话、按上下文没改写成，不发：${fixed.reason}`)
      return { ok: false, messageId: null, gated: false, reason: `带套话、按上下文没改写成：${fixed.reason}`, via: null }
    }
    voicedBody = fixed.text.includes(DOC_LINK_SLOT) ? fillDocSlot(fixed.text, docUrl) : fixed.text
  }
  if (voicedBody && inGroup) mentions.push(...(await (deps.writtenMentionsOf || writtenMentionsOf)({ text: voicedBody, task: original || {}, config, exclude: mentions, lookup: deps.lookup })))
  const rewritten = voicedBody ? dedupeMentions(renderMentions(voicedBody, mentions.filter((m) => m.name && voicedBody.includes(`@${m.name}`)))) : null
  const { text: composed } = rewritten
    ? { text: rewritten }
    : policy.overflow === 'to_doc'
      ? await keepGroupTextShort({ text: rendered, title, publish, keepLeading })
      : { text: rendered }
  // 从负责人账号发的文字结尾带标记（去向表 withTwinTag）。
  const tagged = identity === 'user' ? withTwinTag(defuseTwinMentions(composed, { botOpenIds: [config.botOpenId] })) : composed
  // 群里回某人、正文 @ 了别人却没 @ 他：行首补 @ 他，被 @ 的其他人留在句尾当 cc（aven 12-07 PR-02653：Glenn 问能不能提测，回话只 @ 了 oakley，看着像在回 oakley）。
  // 只凭结构：阶段表里是回人的那几种（voice reply / report；对接档、催办、发版通知这类对别人说的不补）、回的是谁那条（task.operator）、正文里 @ 了谁；
  // 负责人本人不 @（mentionOf 默认排除）。正文一个人都没 @ 的照旧靠引用回复认人。
  const replyTo = inGroup && (policy.voice === 'reply' || policy.voice === 'report') && task.operator && !tagged.includes(`user_id="${task.operator}"`) && /<at user_id="ou_/.test(tagged) ? mentionOf(task.operator, { config, name: '' }) : null
  const body = replyTo ? `${mentionTag(replyTo.openId)} ${tagged}` : tagged
  // fullText：超长转文档前的原文。别人复制 bot 的话来回复时按它找原消息（lark-quote-lookup），被转进文档的那部分也得搜得到。
  // anchor：回的是哪条消息（直发的不记）——notice 按「同内容 + 同一条消息」去重、回复义务巡检按它认「这条消息回过没有」。
  const anchorId = task.replyTarget?.messageId || task.messageId
  const anchor = policy.anchor === 'reply_origin' && anchorId ? anchorId : null
  const entry = { chatId: task.chatId, taskId: task.id || null, topic: task.topic || null, phase, to: task.operator || null, mentions: mentions.map((m) => m.openId).filter(Boolean), text: body, ...(rendered !== composed ? { fullText: rendered } : {}), ...(anchor ? { anchor } : {}), ...(policy.dedupe === 'per_key_24h' && idempotencyKey ? { key: idempotencyKey } : {}), ...(identity === 'user' ? { as: 'user' } : {}) }
  const gate = gateOf({ chatId: task.chatId, taskId: task.id || null, topic: task.topic || null, phase, to: task.operator || null, text: body, anchor, key: idempotencyKey || null, dedupe: policy.dedupe })
  if (!gate.send) {
    console.log(`[lark-gateway] 出口闸拦下 ${phase} ${task.id || ''}：${gate.reason}`)
    safeRecord({ ...entry, gated: gate.reason })
    return { ok: false, messageId: null, gated: true, reason: `出口闸拦下：${gate.reason}`, via: null }
  }
  const logPrefix = `${phase} ${task.id || ''}`.trim()
  // 群里不是「回复那条 @bot 的消息」时（没有原消息可回 / 回复失败回落直发）就 @当事人，让人知道是对谁说的（aven 11-02）。
  // 群里回原消息一律开话题回（aven 11-19 PR-02374：oakley 一条「接口有更新」底下 bot 引用回了三条，挤在群主聊天里太吵）；私信照常引用回复。
  const asker = inGroup && !body.includes(`user_id="${task.operator}"`) ? mentionOf(task.operator, { allowPrincipal: true, name: '' }) : null
  const plainBody = asker ? `${mentionTag(asker.openId)} ${body}` : body
  const sent = await sendOrWeb({ config, store, identity, chatId: inGroup ? task.chatId : null, chatName: original?.chatName, label: logPrefix, web: { anchorId: anchor, markdown: anchor ? body : plainBody }, deps,
    api: async () => (policy.anchor === 'reply_origin' && anchorId ? await (deps.replyMarkdown || replyMarkdownCli)({ messageId: anchorId, markdown: body, headline: asHeadline, inThread: repliesInThread(task), fallbackChatId: task.chatId, fallbackMarkdown: plainBody, fallbackAnchors: replyAnchorsOf(task, anchorId), logPrefix, ...(idempotencyKey ? { idempotencyKey } : {}), ...runOf(identity, deps) })
      : { ...(await (deps.sendMarkdown || sendMarkdownCli)({ chatId: task.chatId, markdown: plainBody, headline: asHeadline, logPrefix, ...(idempotencyKey ? { idempotencyKey } : {}), ...runOf(identity, deps) })), via: 'send' }) })
  // 从他账号发、飞书说没权限（外部群里自建应用的用户身份发不了，aven 12-01 WEB多语言同步）：重试不会好，和分身停着同一条路——
  // 扣成草稿改投他私信（notify 时这里发；done 等 onHeld='return' 的交调用方），不当没发成挂着重试。
  if (!sent.ok && sent.denied && identity === 'user') return holdTwinLine({ config, store, original, phase, text, mentions, docUrl, voiced, why: 'denied', notify: onHeld !== 'return', deps })
  if (!sent.ok) return { ok: false, messageId: null, gated: false, reason: sent.reason || '发送失败', via: sent.via || null }
  safeRecord({ ...entry, messageId: sent.messageId })
  // bot 在群里回了任务（含 bug 表任务回到项目群）：这个群还在用，记一笔活跃（自动退死群算一次动静，lib/lark-chat-retention.mjs）。
  if (inGroup) recordChatActivity({ chatId: task.chatId, chatType: task.chatType })
  if (policy.receipt === 'task' && task.id && sent.messageId) store?.recordReceipt?.(task.id, { messageId: sent.messageId, kind: phase, epoch: task.epoch || 0, chatId: task.chatId })
  noteCommitment({ task: original, phase, commit: policy.commit, text: linked(text) })
  return { ok: true, messageId: sent.messageId || null, gated: false, reason: null, via: sent.via || 'send', ...(given.length || entry.mentions.length ? { mentioned: entry.mentions } : {}) }
}

// 代答单这句没从他的账号发（sendReply 见上）：记成扣下的草稿（原单的回复义务，「就这样回」放它），notify 时私信他一条——写明原本要回谁、为什么没发。
// 私信的幂等键按单 + 这句内容：同一句被「收到」和「补回一句」两条路各送一次时只私信一遍。不走改写（草稿要原样放）。
const holdTwinLine = async ({ config, store, original, phase, text, mentions, docUrl, voiced, why, notify, deps }) => {
  const reason = HELD_REASON[why] || why
  const held = { ok: false, messageId: null, gated: false, held: 'twin', heldTwin: why, reason, via: null }
  const draft = voiced || isFrontDeskLine(original, text) ? placeDocLink(text, docUrl) : withDocLink(text, docUrl)
  if (original?.id && original.chatId) noteHeld({ task: original, text: draft, mentions, reason })
  console.log(`[lark-gateway] ${phase} ${original?.id || ''} 代答单没从他的账号发（${reason}），扣成草稿${notify ? '、私信他' : '，交调用方私信'}`)
  if (!notify) return held
  const key = `twh-${original?.id || original?.chatId || 'na'}-${createHash('sha1').update(draft).digest('hex').slice(0, 10)}`.slice(0, 50)
  const sent = await sendPrincipalNote({ config, store, text: heldNoteOf(why, await withChatName(original, deps), dedupeMentions(renderMentions(draft, mentions))), taskId: original?.id && store?.get?.(original.id) ? original.id : null, kind: 'held', idempotencyKey: key, voiced: true, deps })
  return { ...held, handedBack: Boolean(sent?.ok), messageId: sent?.messageId || null }
}

// 不带任务的会话消息（指令回话、部署进展、自修工单回原话题、进群那句）：包一层假任务走 sendReply，阶段表 / 出口闸 / 发件簿 / 「群里开话题回」照管。
// chat = { chatId, chatType, messageId（回哪条，没有就直发）, inThread, operator（对谁说）, taskId（记账用，可无）}。
export const sendChatNote = ({ config = {}, store, chat = {}, phase, text, mentions = [], idempotencyKey, onHeld = 'notify', deps = {} }) => {
  const task = {
    id: chat.taskId || null, source: 'lark', chatId: chat.chatId || null, chatType: chat.chatType || null, operator: chat.operator || null,
    messageId: chat.messageId || null, replyTarget: chat.messageId ? { messageId: chat.messageId, inThread: Boolean(chat.inThread) } : null,
    // 分身替负责人说的（放行的草稿，lib/lark-twin-draft）：带上 onBehalf + 道（twinLane：他放行的是 released）才会从他的账号发。
    // twinVenue：草稿记着的场所（演练档按它认）；twinOutside：这个会话 bot 不在。
    ...(chat.onBehalf ? { onBehalf: chat.onBehalf, chatName: chat.chatName || null, operatorName: chat.operatorName || null, twinLane: chat.twinLane || null, ...(chat.twinVenue ? { twinVenue: chat.twinVenue } : {}), ...(chat.twinOutside ? { twinOutside: true } : {}) } : {}),
    // 读到哪一刻（发出前核这一串从这里算起，lib/lark-group-exit-fresh seenUntilOf）：分身私聊的放行 / 自动回传原消息的时刻，没有就不核。
    ...(Number(chat.seenUntil) > 0 ? { freshSeenUntil: Number(chat.seenUntil) } : {}),
  }
  return sendReply({ config, store, task, phase, text, mentions, idempotencyKey, onHeld, deps })
}

// 文件 / 图片消息（对接文档 md、联调阻塞截图）：单发成一条（不挂原话题——调用方要在它上面开新话题）。发到哪同样过去向表的最后一道防线：
// 只私信负责人的任务落他的私信，bug 表的不发。同一个幂等键发过就不再发，返回上次那条的 message_id（回执重试时接着在它的话题里回）。
// 返回 { ok, messageId, chatId, gated, repeated, reason }。
export const sendFileReply = async ({ config = {}, store, task: original, phase, filePath, image = false, idempotencyKey, deps = {} }) => {
  const home = exitHome({ task: original, config, what: phase, deps })
  if (!home.task) return { ...home.refused, chatId: null }
  const { task } = home
  const identity = senderIdentityOf(task)
  const policy = groupPhasePolicy(phase)
  if (!policy || policy.anchor !== 'send') {
    const reason = `文件消息类型 ${phase} 不在出口规则表（lib/lark-group-phases.mjs，直发的一行），拒发`
    console.error(`[lark-gateway] ${task.id || '?'}：${reason}`)
    return { ok: false, messageId: null, chatId: null, gated: false, reason }
  }
  if (!task.chatId) return { ok: false, messageId: null, chatId: null, gated: false, reason: 'missing chatId' }
  const entry = { chatId: task.chatId, taskId: task.id || null, topic: task.topic || null, phase, to: task.operator || null, text: `[${image ? '图片' : '文件'}] ${basename(filePath)}`, key: idempotencyKey || null, ...(identity === 'user' ? { as: 'user' } : {}) }
  const gate = gateOf({ ...entry, dedupe: policy.dedupe })
  if (!gate.send && gate.entry?.messageId) return { ok: true, messageId: gate.entry.messageId, chatId: task.chatId, gated: false, repeated: true, reason: null }
  const label = `${phase} ${task.id || ''}`.trim()
  const sent = await sendOrWeb({ config, store, identity, chatId: isGroupConversation(task) ? task.chatId : null, chatName: original?.chatName, label, web: { file: { path: filePath, image } }, deps,
    api: () => (deps.replyFile || replyFileCli)({ messageId: null, chatId: task.chatId, filePath, image, idempotencyKey, logPrefix: label, ...runOf(identity, deps) }) })
  if (!sent?.ok && sent?.denied && identity === 'user') {
    const handed = await handFileOver({ config, store, original, filePath, image, key: idempotencyKey, deps })
    if (handed.ok) return { ...handed, chatId: principalChatOf(config), gated: false, reason: null, heldTwin: 'denied' }
  }
  if (sent?.unconfirmed) return { ok: true, messageId: null, chatId: task.chatId, gated: false, reason: null } // 点了发送没核到：不当没发成（免得再发一遍），已私信他看
  if (!sent?.ok || !sent.messageId) return { ok: false, messageId: null, chatId: task.chatId, gated: false, reason: sent?.reason || '未拿到消息 ID' }
  safeRecord({ ...entry, messageId: sent.messageId })
  if (isGroupConversation(task)) recordChatActivity({ chatId: task.chatId, chatType: task.chatType })
  if (policy.receipt === 'task' && task.id) store?.recordReceipt?.(task.id, { messageId: sent.messageId, kind: phase, epoch: task.epoch || 0, chatId: task.chatId })
  // 分身停着 / 不能说时文件改投了他的私信（exitHome）：照旧算发成，但带上 heldTwin，调用方（scripts/lark-say.mjs）据此知道没进原会话。
  return { ok: true, messageId: sent.messageId, chatId: task.chatId, gated: false, reason: null, ...(home.heldTwin ? { heldTwin: home.heldTwin } : {}) }
}

// 结论附的截图（outcome.images，aven 11-23 PR-02698：Lena 要 pre 截图，bot 说「发不了图」把活推给 aven）：群回复发出去之后，
// 逐张回在同一条原消息下（群里开话题回，和 sendReply 同一规则）；只私信负责人的任务落他的私信，bug 表的不发。
// lark-cli 的 --image 只认 cwd 相对路径：先拷到临时目录、换成 image-<序号>.<后缀>（原文件名可能带中文 / 空格）。
// 同一代同一张只发一次（幂等键 = 任务 + 代次 + 序号）。返回 [{ ok, messageId, repeated, reason }]。
export const sendThreadImages = async ({ config = {}, task: original, files = [], deps = {} }) => {
  if (!files.length) return []
  const home = exitHome({ task: original, config, what: 'reply_image', deps })
  if (!home.task) return files.map(() => home.refused)
  const { task } = home
  const identity = senderIdentityOf(task)
  const policy = groupPhasePolicy('reply_image')
  const anchorId = task.replyTarget?.messageId || task.messageId || null
  const inThread = repliesInThread(task)
  const dir = mkdtempSync(join(tmpdir(), 'lark-reply-image-'))
  const results = []
  try {
    for (const [index, source] of files.entries()) {
      const key = `${task.id || 'task'}-${task.epoch || 0}-img${index}`.slice(0, 50)
      const entry = { chatId: task.chatId, taskId: task.id || null, topic: task.topic || null, phase: 'reply_image', to: task.operator || null, text: `[图片] ${basename(source)}`, key, ...(anchorId ? { anchor: anchorId } : {}), ...(identity === 'user' ? { as: 'user' } : {}) }
      const gate = gateOf({ ...entry, dedupe: policy.dedupe })
      if (!gate.send) {
        results.push({ ok: true, messageId: gate.entry?.messageId || null, repeated: true, reason: null })
        continue
      }
      const filePath = join(dir, `image-${index + 1}${extname(source).toLowerCase()}`)
      copyFileSync(source, filePath)
      const label = `reply_image ${task.id || ''}`.trim()
      const sent = await sendOrWeb({ config, identity, chatId: isGroupConversation(task) ? task.chatId : null, chatName: original?.chatName, label, web: { anchorId, file: { path: filePath, image: true } }, deps,
        api: () => (deps.replyFile || replyFileCli)({ messageId: anchorId, chatId: anchorId ? null : task.chatId, filePath, image: true, inThread: Boolean(anchorId) && inThread, idempotencyKey: key, logPrefix: label, ...runOf(identity, deps) }) })
      if (!sent?.ok && sent?.denied && identity === 'user') await handFileOver({ config, original, filePath, image: true, key, deps })
      if (sent?.ok) safeRecord({ ...entry, messageId: sent.messageId })
      results.push({ ok: Boolean(sent?.ok), messageId: sent?.messageId || null, repeated: false, reason: sent?.ok ? null : sent?.reason || '发送失败' })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return results
}

// 用负责人的账号在一条消息上贴表情（分身替他对通知贴 Get / OK，lib/lark-twin-takeover；aven 11-28）。表情带不了标记，只贴菜单里的。
// 分身停着不贴；这条消息的场所（venue：group / p2p / group_out，调用方给）在演练也不贴。贴上了记进发件簿（phase=twin_react、as=user：日报「分身今天以你的名义发了什么」按它列）。
// 返回 { ok, emoji, reason }。
export const reactAsPrincipal = async ({ config = {}, messageId, chatId, emoji = 'Get', venue = 'group', deps = {} }) => {
  const held = twinHeldWhy({ config, venue: () => venue, deps })
  if (held) return { ok: false, emoji: null, reason: HELD_REASON[held] }
  const sent = await (deps.react || reactToMessage)({ messageId, emoji, fallback: 'Get', run: deps.principalRun || principalRun })
  if (sent?.ok) safeRecord({ chatId, phase: 'twin_react', text: `（贴表情 ${sent.emoji || emoji}）`, anchor: messageId, key: `twin-react-${String(messageId).slice(-24)}`, as: 'user' })
  return { ok: Boolean(sent?.ok), emoji: sent?.emoji || null, reason: sent?.ok ? null : sent?.reason || '表情没贴上' }
}

// 在任务那条消息上贴表情（分类落地：寒暄 / 知会贴一个，要动手的单贴 OK 当回执；lib/lark-routes-intake）。用谁的账号贴同样问去向表：
// 分身替负责人接的单从他的账号贴（记进发件簿 twin_react），分身停着 / 这张单的场所在演练就不贴；群里别的单 aven 12-01 起也从他账号贴（分身停着不贴）；
// 私信 bot 的会话照旧 bot 身份。mode = social / ack。
// 原来还有 seen（转他本人定前先贴个 OK），aven 12-01 撤掉：「直接私信我说要我定什么，不要无脑贴个 OK」。
export const reactOnTask = async ({ config = {}, store, task, mode = 'social', deps = {} }) => {
  const identity = senderIdentityOf(task)
  // 代答单：单上的道不让说（草稿 / 只看 / 没写道）、分身停着、演练中都不贴——也不退成 bot 身份去贴（bot 多半不在那个会话里，贴了也是替他表态）。
  // 群里别的单（aven 12-01 起表情也从他账号贴，senderIdentityOf）：分身停着不贴，同样不退成 bot。私信 bot 的会话照旧 bot 贴。
  const held = exitHeldWhy({ config, task, deps })
  if (held) return { ok: false, emoji: null, reason: HELD_REASON[held] }
  const sent = mode === 'ack' ? await (deps.reactAsAck || reactAsAck)({ store, task, ...runOf(identity, deps) }) : await (deps.reactToSocial || reactToSocial)({ task, ...runOf(identity, deps) })
  if (sent?.ok && identity === 'user') safeRecord({ chatId: task.chatId, taskId: task.id || null, phase: 'twin_react', text: `（贴表情 ${sent.emoji}）`, anchor: task.messageId || task.id, as: 'user' })
  // 贴上了按阶段表记回复义务（react_ack = 许诺、react_social = 下文；12-01 C5，原来 lib/lark-ack-reaction 自己记）。
  // 寒暄贴表情记在那条消息自己的义务上（不挂私信指示的锚：它回应的就是这条）；回执记在任务的义务上。
  const phase = `react_${mode === 'ack' ? 'ack' : 'social'}`
  if (sent?.ok && task?.chatId) noteCommitment({ task: mode === 'ack' ? task : { id: task.messageId || task.id, chatId: task.chatId, operator: task.operator }, phase, commit: groupPhasePolicy(phase).commit, text: `（贴表情 ${sent.emoji}）` })
  return sent
}

// 负责人补料续跑（终端 lark-bot resume / 私信「继续」）：这单在群里等着别人的（task.waits，lib/lark-people），先在原话题里告诉对方不用再补、接着做，再开跑
// （aven 11-19 PR-02374：本机没开 VPN 读不到 YApi，bot 找 oakley 贴返回结构；开了 VPN 续跑，oakley 那边没人说，他还以为要补）。
// 对方自己在群里补的料不走这里（他知道自己补了）。在等的每个人都 @ 到。
export const RESUMED_ASKER_TEXT = '不用再补了，我这边已经能接着做，做完在这里回你结果。'
export const sendResumedAskerNotice = async ({ config = {}, store, task, deps = {} }) => {
  const askers = waitsOf(task).map((wait) => mentionOf(wait.openId, { task, config, name: '' })).filter(Boolean)
  if (!askers.length || !isGroupConversation(task)) return { ok: false, skipped: true }
  return (deps.sendReply || sendReply)({ config, store, task, phase: 'resumed_notice', text: RESUMED_ASKER_TEXT, mentions: askers, idempotencyKey: replyKeyFor(task, 'rsm'), deps })
}

// 私信负责人的重写：上下文是那单任务的原文（群里谁说了什么），没有任务就只给草稿。返回正文或 null（原样发）。
// 「开始做」这类是在网关收消息的路上等着发的：模型卡住不能拖住后面的消息，单次超时收短（默认 30 秒，config.voice.principalTimeoutMs），超时原样发。
const PRINCIPAL_VOICE_TIMEOUT_MS = 30_000
const principalVoice = async ({ config, task, text, label, logTag, deps }) => {
  const voice = { ...(config.voice || {}), timeoutMs: config.voice?.principalTimeoutMs || PRINCIPAL_VOICE_TIMEOUT_MS }
  const voiced = await (deps.voiceRewrite || voiceRewrite)({ draft: text, context: task ? voiceContextOf(task) : '', situation: 'principal', config: { ...config, voice } })
  if (voiced.ok) return voiced.text
  console.log(`${logTag} ${label} 私信没按说话方式重写，原样发：${voiced.reason}`)
  return null
}

// 私信负责人一句（落哪问去向表 principalChatOf：config.notifyOpenId，不往群里回落）：怎么发看阶段表「私信负责人」那段，表里没有的 kind 拒发。发件簿按他的 open_id 记；
// 带 taskId 的登记成任务回执（kind = 回执类型：suspected / held / ignored_after_ack …），他回复这条私信就能锚回任务（主通道 §3.4）。没配 notifyOpenId 不发。
// 同一个幂等键发过（任务 + 代次 + 短码：回执重试、定时器重跑）不发第二遍，返回 ok + repeated。
// plain：按纯文本消息发（worker 的体检 / 排空重启 / 自修工单报告——正文里有命令和符号，不当 markdown 渲染）；logTag：日志进程前缀。
// card：按卡片发（interactive content JSON，bug 表轮询的告警卡），text 是记进发件簿的那份正文；
// file：{ path, image }，发一个文件 / 图片（重新授权的二维码），text 记成「[图片] 文件名」这类说明。两者都不重写。
// about：这句说的是我们发出去的哪几条（message_id，记进发件簿；他引用这句说撤回时按它找，lib/lark-recall-command）。
// held：{ task, text, mentions, reason }——这条私信是在给他看群里扣下的那句（kind 的 commit=hold，阶段表「私信负责人」held 那一行）：
//   出口把它记成那条群消息扣下的草稿（「就这样回」放它，回复义务不算答过）。记在「扣下」这一刻，不看私信发没发成（和原来各调用方先记再私信一致：
//   私信没发成，回执重试 / 他问起时草稿照样能放）。调用方不自己 noteHeld（12-01 C5）。
// quote：接在正文（改写后）末尾原样发的一行（到期私信的「原话（时间 对谁）：…」），不进改写，免得被压成「那个」。
export const sendPrincipalNote = async ({ config = {}, store, text, taskId = null, kind = 'private', idempotencyKey, plain = false, card = null, file = null, voiced = false, about = null, held = null, quote = '', logTag = '[lark-gateway]', deps = {} }) => {
  const heldTask = held?.task || null
  if (heldTask?.chatId && held.text && principalKindPolicy(kind)?.commit === 'hold') noteCommitment({ task: heldTask, phase: kind, commit: 'hold', text: held.text, held })
  const to = principalChatOf(config)
  const label = `${kind}${taskId ? ` ${taskId}` : ''}`
  if (!to) {
    console.warn(`${logTag} 没配 notifyOpenId，${label} 私信不发`)
    return { ok: false, messageId: null, reason: 'no notifyOpenId' }
  }
  const policy = principalKindPolicy(kind)
  if (!policy) {
    const reason = `私信类型 ${kind} 不在出口规则表（lib/lark-group-phases.mjs「私信负责人」一段），拒发`
    console.error(`${logTag} ${label}：${reason}`)
    return { ok: false, messageId: null, reason }
  }
  // 只报不用他动手的几种（DAILY_KINDS）攒到日报，不当场发（aven 12-08）。
  if (DAILY_KINDS.has(kind) && !file) return { ...(deps.deferNote || deferNote)({ kind, text, key: idempotencyKey || null, taskId }), messageId: null, reason: null }
  const task = taskId ? store?.get?.(taskId) : null
  const entry = { chatId: to, taskId, topic: task?.topic || null, phase: kind, to, text, key: idempotencyKey || null }
  const gate = gateOf({ ...entry, dedupe: policy.dedupe })
  if (!gate.send) {
    console.log(`${logTag} 出口闸拦下私信 ${label}：${gate.reason}`)
    return { ok: true, messageId: gate.entry?.messageId || null, reason: null, repeated: true }
  }
  const key = idempotencyKey ? { idempotencyKey } : {}
  // 表里 voice=principal 的（知会类：开始 / 做完 / 替你答了 / 停下来 / 没做成 / 疑似…）按说话方式重写成对他说的人话；先过闸再重写，重复的不白调模型。
  // 纯文本（plain，worker 的体检 / 自修报告）和 keep 的原样发。重写失败 / 没过校验（口令、任务 id、链接任一不在）原样发草稿。
  // voiced：执行器按 aven 口吻写给他的那句（outcome.say.principal，lib/lark-delivery），原样发，不再改写。
  const verbatim = plain || Boolean(card) || Boolean(file) || voiced
  const said = !verbatim && policy.voice === 'principal' ? (await principalVoice({ config, task, text, label, logTag, deps })) || text : text
  const body = quote ? `${said}\n${quote}` : said
  const sent = file
    ? await (deps.replyFile || replyFileCli)({ messageId: null, chatId: to, filePath: file.path, image: Boolean(file.image), logPrefix: label, logTag, ...key })
    : card || plain
      ? await (deps.sendChatMessage || sendChatMessageCli)({ chatId: to, ...(card ? { card } : { text }), logPrefix: label, logTag, ...key })
      : await (deps.sendMarkdown || sendMarkdownCli)({ chatId: to, markdown: body, logPrefix: label, logTag, ...key })
  if (!sent.ok) return { ok: false, messageId: null, reason: sent.reason || '发送失败' }
  safeRecord({ ...entry, text: body, ...(said !== text ? { fullText: quote ? `${text}\n${quote}` : text } : {}), messageId: sent.messageId, about })
  // 11-02 复核：按 open_id 发的私信落在 p2p 会话里，他回过来的消息 chat_id 是 oc_；发送结果带 chatId（真实 p2p chat_id）就记它，没带仍记 open_id
  //（lib/lark-followup-target latestDmReceipt 两种都认）。发件簿照旧按 open_id 记。
  if (policy.receipt === 'task' && taskId && sent.messageId) {
    // 没给 store 就记不上回执，他回这条私信会对不上任务（aven 11-26 BUG-8441 转交私信：bug 表几处调用都漏传 store）。
    if (store?.recordReceipt) store.recordReceipt(taskId, { messageId: sent.messageId, kind, epoch: task?.epoch || 0, chatId: sent.chatId || to })
    else console.warn(`${logTag} ${label}：私信带了任务但调用方没给 store，回执没记上（他回这条会对不上任务）`)
  }
  return { ok: true, messageId: sent.messageId || null, reason: null }
}

// 撤回我们发出去的一条消息（aven 11-30：分身发错的对接档要撤，原来出口只能发不能撤，只好会话里手动用他的身份撤）。
// 只撤发件簿里记着的（7 天内、出口发出去的）：别人的消息、发件簿里没有的一律拒；用当初发它的身份撤（分身发的 as='user' 用负责人账号，
// 其余 bot），改错由原发送方改。撤成了追加撤回记号（lib/lark-outbox recordRecall），之后出口闸不再把它算「已发过」。
// 飞书撤回有时限（用户身份 24 小时内），过了会报错，原样带回原因。bug 表评论（sendBugComment）也走这里，按 reply_id 删（见下）。返回 { ok, chatId, as, reason }。
// 编辑出口发出去的消息、末尾追加一句（aven 12-07 PR-02653：并进别条一起答的问，在那条答完之后才认出来，给结论补「cc @人」，lib/lark-twin-joins）。
// 飞书编辑接口只收 bot 身份：只编辑发件簿里 bot 发的；用他账号发的返回 asUser（不发），调用方改成在那条下面回一句。
// replace=true：整条换成 text（分身草稿私信：同一会话又来了新的，改原来那条私信、不再发新的，lib/lark-twin-draft）；默认在原文后追加。
export const editSentAppend = async ({ messageId, chatId = null, text, mentions = [], replace = false, now = Date.now(), deps = {} }) => {
  if (!messageId || !String(text || '').trim()) return { ok: false, reason: '没给 message_id / 要追加的话' }
  const since = now - SENT_LOOKBACK_MS
  const entries = chatId ? (deps.listOutbox || listOutbox)({ chatId, sinceMs: since }) : (deps.listOutboxAll || listOutboxAll)({ sinceMs: since })
  const entry = entries.find((row) => row.messageId === messageId)
  if (!entry) return { ok: false, reason: '发件簿 7 天内没有这条：只改出口发出去的消息' }
  if (entry.recalled) return { ok: false, reason: '这条已经撤回了' }
  if (entry.as === 'user') return { ok: false, asUser: true, reason: '用他账号发的，编辑接口不收用户身份' }
  const added = dedupeMentions(renderMentions(text, mentions))
  const markdown = replace ? added : `${entry.fullText || entry.text || ''}\n${added}`
  const result = await (deps.runLarkCli || runLarkCli)(['im', '+messages-edit', '--as', 'bot', '--message-id', messageId, '--markdown', markdown])
  if (larkCallFailed(result)) return { ok: false, reason: formatLarkCliError(result) }
  return { ok: true, chatId: entry.chatId }
}

export const recallSent = async ({ messageId, chatId = null, now = Date.now(), deps = {} }) => {
  if (!messageId) return { ok: false, chatId, as: null, reason: '没给 message_id' }
  const since = now - SENT_LOOKBACK_MS
  const entries = chatId ? (deps.listOutbox || listOutbox)({ chatId, sinceMs: since }) : (deps.listOutboxAll || listOutboxAll)({ sinceMs: since })
  const entry = entries.find((row) => row.messageId === messageId)
  if (!entry) return { ok: false, chatId, as: null, reason: '发件簿 7 天内没有这条：只撤出口发出去的消息' }
  const as = entry.as === 'user' ? 'user' : 'bot'
  if (entry.recalled) return { ok: true, chatId: entry.chatId, as, reason: null, repeated: true }
  // bug 表评论（sendBugComment）：message_id 记的是 reply_id，按「表 token + 评论 id + reply_id」删那条回复（drive +delete-reply）。
  const comment = BUG_COMMENT_PHASES.has(entry.phase) ? bugCommentRecallArgs(entry) : null
  if (comment?.reason) return { ok: false, chatId: entry.chatId, as, reason: comment.reason }
  const args = comment?.args || ['im', 'messages', 'delete', '--params', JSON.stringify({ message_id: messageId }), '--yes']
  const result = await (as === 'user' ? deps.principalRun || principalRun : deps.runLarkCli || runLarkCli)(args)
  if (larkCallFailed(result)) return { ok: false, chatId: entry.chatId, as, reason: formatLarkCliError(result) }
  ;(deps.recordRecall || recordRecall)({ chatId: entry.chatId, messageId, as: as === 'user' ? 'user' : null, now })
  return { ok: true, chatId: entry.chatId, as, reason: null }
}

