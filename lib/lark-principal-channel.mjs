/**
 * 负责人（aven）私信 = 控制通道（从 livesite 搬来，去掉仓库 profile；11-01 对话层）。
 *
 * bot 的所有私信通知（疑似 / 开始 / 结果 / 判定不处理 / 扣下的草稿）都发到 aven 和 bot 的 p2p 会话；
 * aven 在那里回一句「是」「继续」「这个要礼貌拒绝」「就这样回」是对**上一条通知**说的，不是一条新的 hotfix 工单。
 * livesite 真机事故：三句私聊回复各建了一条 adhoc hotfix 任务，挂起 4h 后触发催办卡。
 *
 * 机制：p2p 消息先锚定到「bot 最近一条私信通知所属的任务」——显式「继续任务 <id>」> 回复了某条私信 > 12h 内最近一条（只认
 * 「在问他」的通知，或本条是短指代句）；锚到了就只走本通道：挂着的续跑、「就这样回」放行草稿、其它建「私聊指示」任务
 *（身份是私信消息 id，群 / 发送人 / 话题沿用被指示的群消息，回群对着原发送人说）。锚不到 → 放行老路径，独立私信任务。
 * 锚错了回「取消任务 <id>」（显式控制指令先于本通道处理）。
 */

import { principalSessionEnabled } from './lark-principal-session-mode.mjs'
import { downloadAttachments } from './lark-cli.mjs'
import { handleResume } from './lark-control-channel.mjs'
import { deliverHeldGroupReply, deliverNoted } from './lark-delivery.mjs'
import { linkMessageToTask } from './lark-directive-target.mjs'
import { appendCorrection, appendDecision, correctionRecordOf, decisionRecordOf, parseCorrection, readCorrections } from './lark-feedback-log.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { canTrigger } from './lark-grants.mjs'
import { parseCommandType, textForParse } from './lark-message.mjs'
import { isOwnDmTask, isTwinDmTask, twinApproved } from './lark-outbound-routes.mjs'
import { listOutbox } from './lark-outbox.mjs'
import { anchorTaskSnapshot } from './lark-reading.mjs'
import { openCorrectionTicket } from './lark-self-fix-correction.mjs'
import { OVERDUE_AFTER_MS, getObligation, heldDraftFor } from './lark-reply-obligation.mjs'
import { ASKING_RECEIPT_KINDS, DEFAULT_PRINCIPAL_REPLY_WINDOW_MS, followMerged, followupTargetOf, latestDmReceipt, noteTaskOf, quotedNoteOf, taskOfMessage, untaskedNoteKindOf } from './lark-followup-target.mjs'
import { isInFlight, isParked } from './lark-task-status.mjs'

// 「这条接的是哪张单」只在 lib/lark-followup-target 认（aven 12-09 R4）；这几个原来定义在这里，照旧从这里导出给老调用方。
export { ASKING_RECEIPT_KINDS, DEFAULT_PRINCIPAL_REPLY_WINDOW_MS, latestDmReceipt, noteTaskOf, untaskedNoteKindOf }

const firstLine = (text) => String(text || '').split('\n').find((line) => line.trim())?.trim() || ''
export const anchorHead = (task, max = 50) => firstLine(task?.summary || task?.text).replace(/^【[^】]*】/, '').slice(0, max)

// 锚定：显式「继续任务 <id>」→ 那条任务（via explicit，带 directive；点名的比「最近一条」强，livesite 10-16 真机）；
// 回复了某条私信通知 → 那条通知的任务（via reply）；都没有 → 这个会话里 bot 最近一条通知所属的任务（via recent，窗口内，
// 且通知类型是「在问他」或本条是短指代句）。锚不到返回 null（老路径：独立私信任务）。
// 只有群里发起的任务才能被 reply / recent 锚（「指示」是告诉 bot 怎么答那条群消息）：私信里发起的任务（aven 11-02 真机：
// 「你能发邮件吗」自答后，「那你看看，现在 test、pre 两个环境运行的代码是不是一样的」被 recent 锚成对它的指示，回了一句
// 「收到，当作对「…」这条的指示处理」还把 chat id 当群名发了开始通知）不算锚，放行成独立私信任务——它的对话包本来就带最近
// 私信上下文，连不连上由分类器的 continues 判。显式「继续任务 <id>」对任何任务都认。
// 「私信里发起的」只说他自己私信 bot 的（去向表 isOwnDmTask）：别人私聊他、分身替他接的单（代答的私聊）和群任务一样能被锚——
// 扣下的草稿 / 没做成是私信他的，他回「就这样回」「这样回：…」就是对那张单说的（aven 11-28 批 2；原来按会话形态判，这种单一律锚不上）。
export const resolvePrincipalAnchor = ({ msg, store, config, now = Date.now(), windowMs = config?.principalReplyWindowMs || DEFAULT_PRINCIPAL_REPLY_WINDOW_MS, list = listOutbox }) => {
  const found = followupTargetOf({ msg, store, config, now, windowMs, steps: ['explicit', 'reply', 'recent'], notes: { chatIds: [msg.chatId, config?.notifyOpenId], now, list } })
  if (!found) return null
  if (found.step === 'explicit') return found.task ? { task: found.task, via: 'explicit', directive: found.directive } : null
  // 回复了一条对不上任务的消息（bot 列候选的追问、不带任务的回话、别的 bot 的卡）：不拿「最近一条」去猜。
  if (found.step === 'reply') return found.task ? (isOwnDmTask(found.task) ? null : { task: found.task, via: 'reply' }) : { task: null, via: 'unresolved_reply' }
  // 最近一条通知是他自己私信发起的任务的：短句多半是接着它说的（交给分类器），不越过它去粘更早的群任务。
  // 最近一条通知是在问他（疑似 / 追问 / 停下来要人定 / 扣下草稿…）：没引用也默认是在答它（结构）。别的通知不在这里猜——
  // 放行成独立私信任务，最近私信过他的群里的事作为候选给分类器认（lib/lark-conversation notifiedCandidates）。
  if (isOwnDmTask(found.task) || !found.asking) return null
  return { task: found.task, via: 'recent' }
}

// 最近有扣下草稿的任务（窗口内给负责人发过私信的优先按回执时间，其次按草稿时间）；没有返回 null。
export const findHeldDraftTask = ({ store, config, msg, excludeId = null, now = Date.now(), windowMs = config?.principalReplyWindowMs || DEFAULT_PRINCIPAL_REPLY_WINDOW_MS }) => {
  let best = null
  for (const task of store.list?.() || []) {
    if (task.id === excludeId) continue
    const draft = heldDraftFor(task)
    if (!draft) continue
    const receipt = latestDmReceipt(task, msg?.chatId, config?.notifyOpenId)
    const at = receipt?.at || Date.parse(draft.at || '') || 0
    if (now - at > windowMs) continue
    if (at > (best?.at || 0)) best = { task, at }
  }
  return best?.task || null
}

// 最近私信过负责人的别人的事（群任务、代答的私聊；窗口内，按最后一条私信通知新的在前，最多 3 条）：他回的那条对不上任务时列出来让他挑。
// 他自己私信发起的不列（那不是「指示」的对象）。
export const principalCandidates = ({ msg, store, config, now = Date.now(), windowMs = config?.principalReplyWindowMs || DEFAULT_PRINCIPAL_REPLY_WINDOW_MS }) => (store.list?.() || [])
  .filter((task) => !isOwnDmTask(task))
  .map((task) => ({ task, at: latestDmReceipt(task, msg.chatId, config?.notifyOpenId)?.at || 0 }))
  .filter(({ at }) => now - at <= windowMs) // 没私信过的 at=0，自然在窗口外
  .sort((a, b) => b.at - a.at)
  .slice(0, 3)
  .map(({ task }) => task)

export const decidePrincipalAction = (anchorTask) => (isParked(anchorTask?.status) ? 'resume' : 'instruct')

// 对挂起任务（疑似 / 追问 / blocked / waiting_confirmation）回的话是答应、补料还是不做了，不在这里凭否定词 / 归属词表猜（原 classifyPrincipalReply，
// 11-03 起补过三轮词表）：有话的一律建成指示任务交分类器结合那张单读（解读字段 control=close 才结，lib/lark-routes-intake），
// 只有显式「继续任务 <id> …」和不带话的材料直接续跑（docs/plan/plan-architecture-2026-11-19.md 不变式 1）。

// 放行被扣下的群回复（livesite #56）：私聊「就这样回」原来被建成指示任务重跑一遍。只认以放行说法开头的短句（≤ 40 字）；
// 带了别的要求（「改成…再发」）的长句照旧走指示任务。
const RELEASE_HELD = /^就?(?:照着?|按)?(?:这样|这么|这个|原文|原样)?(?:直接|可以)?\s*(?:回|发)(?:吧|啊|呀|出去|群里|到群里)?(?=$|[，,。.!！\s]|哪|没|就|可以)/
export const isReleaseHeldReply = (text) => {
  const value = String(text || '').trim()
  return value.length > 0 && value.length <= 40 && RELEASE_HELD.test(value)
}

// 单字「发」也是发版口令（bot 结论里写「要发 pre 回我「发」」，aven 12-07 PR-02679：回「发」被当成放行草稿，回了「没有待放行的草稿」没发 pre）。
// 锚点（及「最近一条」锚时改找的别的任务）都没扣着草稿时，不在这里答「没草稿」，往下建成指示任务交分类器结合被引用的那条读（command kind=ship）。
// 「就这样回 / 照原文发」这类明说放行的照旧。
const BARE_SHIP_WORD = /^发(?:吧|啊|呀|了)?[。.!！]*$/
const isBareShipWordWithoutDraft = ({ text, anchor, store, config, msg }) => {
  if (!BARE_SHIP_WORD.test(String(text || '').trim()) || heldDraftFor(anchor.task)) return false
  const canSearch = anchor.via === 'recent' && !getObligation(anchor.task)?.heldAt
  return !(canSearch && findHeldDraftTask({ store, config, msg, excludeId: anchor.task.id }))
}

// 「负责人私聊指示」任务：身份是私聊消息 id，但群 / 发送人 / 话题沿用被指示的群消息，回群时对着原发送人说。
// 会话形态（chatType）和替谁说（onBehalf）也沿用锚点的（aven 11-28 批 2）：锚点是代答的私聊 / 分身在群里替他接的单时，
// 重答 / 按他的话回过去的那句照样走锚点的去向和身份——不带的话私聊会被当成群（开话题、@ 人）、从 bot 的账号发（bot 不在那个私聊里）。
// 这是他本人在交代：道记成 released（出口只认单上能说话的道，lib/lark-outbound-routes senderIdentityOf），场所沿用锚点写的。
export const buildPrincipalInstructionTask = (args) => twinApproved(principalInstructionOf(args))
const principalInstructionOf = ({ msg, anchor, attachments = [], commandType = null, commandTypeSource = null, now = new Date(), conversation = null, via = null }) => {
  const cls = anchor.intake?.classification
  const verdict = cls ? `，之前判定 ${cls.decision}${cls.reason ? `：${cls.reason}` : ''}` : ''
  const head = anchorHead(anchor)
  const text = [
    `【aven 私聊指示】${(msg.text || '').trim() || '（附件）'}`,
    `【指示针对的群消息（任务 ${anchor.id}，当前 ${anchor.status}${verdict}）】\n${String(anchor.text || '').slice(0, 3000)}`,
  ].join('\n\n')
  return {
    id: msg.messageId,
    source: 'lark',
    chatId: anchor.chatId,
    ...(anchor.chatType ? { chatType: anchor.chatType } : {}),
    ...(anchor.onBehalf ? { onBehalf: anchor.onBehalf, operatorName: anchor.operatorName || null, ...(anchor.twinVenue ? { twinVenue: anchor.twinVenue } : {}) } : {}),
    messageId: msg.messageId,
    // 回群回复被锚的那条群消息（回复目标），而不是私信。
    replyTarget: anchor.replyTarget || { messageId: anchor.messageId, inThread: Boolean(anchor.threadRootId) },
    // 被回的那条是什么时候说的：出口从这一刻起核他自己回过对方没有（lib/lark-group-exit-fresh relayAnswerCheckOf；指示套指示时沿用锚点记的）。
    ...(anchor.replyTargetAt || anchor.messageCreatedAt || anchor.createdAt ? { replyTargetAt: anchor.replyTargetAt || anchor.messageCreatedAt || anchor.createdAt } : {}),
    threadRootId: anchor.threadRootId || null,
    operator: anchor.operator,
    project: anchor.project || null,
    commandType,
    commandTypeSource,
    projectTitle: anchor.projectTitle || null,
    chatName: anchor.chatName || null,
    text,
    // 标题用被锚的群消息，不放私聊原话（livesite review C1）：summary 会被出口当标题 / 回落正文，私聊原话只留在 text 里给执行器看。
    summary: head || '（附件）',
    attachments: [...attachments, ...(anchor.attachments || [])],
    aiExecutor: anchor.aiExecutor || 'claude',
    status: 'received',
    // 锚点还挂着（等确认 / 等材料）：这句多半是对它的答复，分类器没点名 continues 时也按锚点并回去续跑（lark-merge-target resolveMergeTarget）。
    intake: { required: true, trigger: 'principal_private', mentionedOpenIds: [], lane: 'fast', notBefore: null, receivedAt: now.toISOString(), ...(isParked(anchor.status) ? { anchorTaskId: anchor.id } : {}) },
    ...(conversation ? { conversation } : {}),
    addressedToBot: true,
    fromPrincipal: true,
    // replyToDirect：他回的是哪条私信（结构），撤回按它找那条说的是哪次发送（lib/lark-recall-command）。
    // via=recent：他没引用、按「最近一条在问他的私信」猜的锚点——分类器读出不是对它说的，落地时退回成他自己的私信任务（lib/lark-routes-intake recentMisanchored）。
    privateOrigin: { chatId: msg.chatId, senderOpenId: msg.senderOpenId, anchorId: anchor.id, anchorHead: head, ...(msg.replyToDirect ? { replyToDirect: msg.replyToDirect } : {}), ...(via === 'recent' ? { via } : {}) },
    createdAt: now.toISOString(),
  }
}

// 纠错点名的是哪一单（批 1.2）：消息 id（任务 id / bot 发出的回执 / 对这单说过的话）> 引用了 bot 的哪条私信。对不上返回 null，
// 照样记（分诊时按链接再查）。不拿「最近一条通知」去猜——猜错了会把更正发到别的群里，比没对上更糟。
export const resolveCorrectionTask = ({ msg, parsed, store }) => {
  const byAny = (id) => taskOfMessage({ store, id })?.task || null
  for (const id of parsed.messageIds || []) {
    const task = followMerged(store, byAny(id))
    if (task) return { task, via: 'message' }
  }
  const replied = followMerged(store, byAny(msg.replyToDirect) || byAny(msg.replyTo))
  return replied ? { task: replied, via: 'reply' } : null
}

// 纠错两头一起做（aven 11-05）：① 当场更正——对上的群任务按纠正重做 / 重答，回原消息、对原提问人（群里 @bot 的人还在等正确回答）；
// ② 当场修根因——开纠错修复单（lib/lark-self-fix-correction），worker 空闲就查根因修、验收过自动合进运行分支、排空重启上线
//（「错一个修一个」：记下来攒批修，修好上线前同样的错会一直重犯）。纠错清单只是台账。
// action：rerun（建私聊指示任务重答）/ resume（挂起单带着纠正续跑）/ dm（他自己私信发起的单，直接接着说）/ none（没对上）。
// 代答的私聊单不是「他自己私信发起的」：对方还在那个私聊里等正确回答，和群任务一样重答 / 续跑（去向表 isOwnDmTask）。
export const CORRECTION_DIRECTIVE_HEAD = '【纠错·要更正】上一轮的结论不对，按下面的纠正重新核实后重新回复；回群开头一句说明是更正，不要重复原来错的部分：'
export const correctionDirectiveText = (body) => `${CORRECTION_DIRECTIVE_HEAD}${body}`

// quoted：他引用了一条不挂在单上的消息（上线通知、定时任务结论这类）——纠的就是那条，没有要重答的单，不再问「是哪一单」、不列不相干的单
//（aven 12-01 引用上线通知说「Quinn 的确是产品」，bot 回「没对上是哪一单」还列了三张 PR-02875 / PRE 部署的单）。
export const correctionAckText = ({ saved, task, count, action = 'none', candidates = [], ticket = null, quoted = false }) => {
  const head = task ? `「${anchorHead(task, 40) || task.id}」` : ''
  const now = action === 'rerun' ? `${head}已按你的纠正重新答，更正后回原消息。`
    : action === 'resume' ? `${head}带着你的纠正接着做，做完回原消息。`
      : action === 'dm' ? `${head}是你私信里发起的，要我重答直接接着说就行。`
        : quoted ? '收到，你引用的那条不挂在哪张单上，没有要重答的。'
        : candidates.length ? ['没对上是哪一单，先没重答。要更正的话回「继续任务 <id> <正确的说法>」：', ...candidates.map((item) => `- 「${anchorHead(item, 40) || item.id}」：继续任务 ${item.id}`)].join('\n')
          : '没对上是哪一单，先没重答。要更正的话回复那条 bot 消息再发一次纠错，或贴上消息链接。'
  const fix = ticket?.opened ? `根因：开了修复单 ${ticket.id}，空闲就查根因修，测过自动上线，修好私信你。` : `根因修复单没开（${ticket?.reason || '原因不明'}），这类错还会再犯，要人看一下。`
  const ledger = saved ? `（纠错第 ${count} 条）` : '（纠错清单没写上）'
  return `${now}\n${fix}${ledger}`
}

// 执行一次纠错：记进纠错清单、对上的群任务当场按纠正重答 / 续跑、开根因修复单、私信他一句。固定命令（「纠错：…」，下面的入口）和
// 分类器读出的纠错（解读字段 command=correct，lib/lark-intake-commands）共用。
// parsed：{ body, links, messageIds }；hintTask：点名 / 回复都没对上时，分类器认出的那单（它接着的 continues / 私聊指示的锚点）。
// attachments：已经下载好的附件（分类过的消息有），不给就按 msg.attachments 下载。epoch：重答的指示任务顶替同 id 的那条消息时换代。
// severity：分类器读的轻重（major / minor，aven 12-02 分身降级分轻重）；固定命令「纠错：…」不过分类器，不带（台账按重算）。
export const handlePrincipalCorrection = async ({ msg, parsed, severity = null, config, store, hintTask = null, attachments = null, epoch = null, deps = {} }) => {
  const note = (text, taskId = null, kind = 'private') => (deps.sendPrincipalNote || sendPrincipalNote)({ config, store, text, taskId, kind, idempotencyKey: `${msg.messageId}-pn`.slice(0, 50) })
  const now = deps.now?.() ?? Date.now()
  const found = resolveCorrectionTask({ msg, parsed, store }) || (hintTask ? { task: followMerged(store, hintTask), via: 'reading' } : null)
  const target = found?.task || null
  const action = !target ? 'none' : isOwnDmTask(target) ? 'dm' : decidePrincipalAction(target) === 'resume' ? 'resume' : 'rerun'
  const record = correctionRecordOf({ msg, parsed, task: target, via: found?.via || null, severity, now })
  const saved = (deps.appendCorrection || appendCorrection)({ ...record, action })
  const count = (deps.readCorrections || readCorrections)().length
  const directiveMsg = { ...msg, text: correctionDirectiveText(parsed.body) }
  if (action === 'resume') {
    linkMessageToTask({ store, taskId: target.id, messageId: msg.messageId })
    await (deps.handleResume || handleResume)({ msg: directiveMsg, config, store, resumeDirective: { taskId: target.id, supplementText: directiveMsg.text }, parentTask: { taskId: target.id, task: target, explicit: true } })
  } else if (action === 'rerun') {
    linkMessageToTask({ store, taskId: target.id, messageId: msg.messageId })
    const files = Array.isArray(attachments) ? attachments : await (deps.downloadAttachments || downloadAttachments)({ project: target.project || config.project, messageId: msg.messageId, attachments: msg.attachments || [] })
    // correctionOf：这条重答单本身不再被当成纠错（正文是纠错指示，分类器可能又读成 correct）。
    const rerun = { ...buildPrincipalInstructionTask({ msg: directiveMsg, anchor: target, attachments: files }), correctionOf: target.id }
    store.upsert(epoch == null ? rerun : { ...rerun, epoch })
  }
  const decide = (kind, task) => (deps.appendDecision || appendDecision)(decisionRecordOf({ kind, msg, task, now }))
  if (action === 'resume' || action === 'rerun') decide('correct', target)
  const quoted = action === 'none' && Boolean(msg.replyToDirect)
  const candidates = action === 'none' && !quoted ? principalCandidates({ msg, store, config, now }) : []
  const ticket = (deps.openCorrectionTicket || openCorrectionTicket)({ record: { ...record, action }, task: target, config, now })
  console.log(`[lark-gateway] 负责人纠错${saved ? '已记' : '没记上'}，${found ? `${found.via} → ${target.id}，${action}` : quoted ? `引用的 ${msg.replyToDirect} 不挂单` : '没对上任务'}；修复单 ${ticket.opened ? ticket.id : `没开（${ticket.reason}）`}：${(msg.text || '').slice(0, 60)}`)
  await note(correctionAckText({ saved, task: target, count, action, candidates, ticket, quoted }), action === 'rerun' ? msg.messageId : target?.id || null, action === 'rerun' ? 'ack' : 'private')
  return { action, target }
}

// 私信主通道入口（ingest 调）：返回 true = 已接管，调用方 return；false = 放行老路径（独立私信任务）。
export const maybeHandlePrincipalChannel = async ({ msg, config, store, deps = {} }) => {
  if (!canTrigger({ action: 'principal_channel', config, sender: msg.senderOpenId, chatType: msg.chatType })) return false
  const note = (text, taskId = null, kind = 'private') => (deps.sendPrincipalNote || sendPrincipalNote)({ config, store, text, taskId, kind, idempotencyKey: `${msg.messageId}-pn`.slice(0, 50) })
  const decide = (kind, task, draft = null) => (deps.appendDecision || appendDecision)(decisionRecordOf({ kind, msg, task, draft, now: deps.now?.() ?? Date.now() }))
  // 纠错（批 1.2）：「纠错」开头的固定命令先于一切锚定。记进纠错清单，并且对上的群任务当场按纠正重答（不让提问人干等）。
  const correction = parseCorrection(textForParse(msg))
  if (correction) {
    await handlePrincipalCorrection({ msg, parsed: correction, config, store, deps })
    return true
  }
  // 回的是我们发的、本来就不挂任务的一句（lib/lark-followup-target quotedNoteOf）：bot 的提问私信（lib/lark-ask，读消息的模型看着
  //【bot 在等你答的问题】填 answer）、分身私信他的提醒 / 草稿 / 升级问询（整句口令在 lib/lark-twin-label 已经办了）、不挂任务的通知
  //（发版自测结果、检查攒够次数…）。不拿去对任务、不列候选——放行成独立私信，分类器看着【被引用消息】读他说的是什么。
  if (quotedNoteOf({ msg, config, deps })) return false
  let anchor = (deps.resolveAnchor || resolvePrincipalAnchor)({ msg, store, config })
  if (!anchor) return false
  // 回的那条对不上任务：放行成独立私信，分类器看着【被引用消息】读他要什么（aven 12-01：不再列几张单反问「是不是这几条」——
  // 被引用的原文里该有的都有，反问只会答非所问；原来按消息种类逐个开例外，开一种漏一种）。
  if (!anchor.task) {
    console.log(`[lark-gateway] 负责人私聊回的 ${msg.replyToDirect} 不挂任务，按独立私信交分类器读：${(msg.text || '').slice(0, 60)}`)
    return false
  }
  // 这句是对锚点任务说的：记在任务上，之后拿这条消息的 id 下「继续任务 / 结单」能认回来（lark-directive-target，11-04 ep-1021-193c03）。
  linkMessageToTask({ store, taskId: anchor.task.id, messageId: msg.messageId })
  let head = anchor.task.privateOrigin?.anchorHead || anchorHead(anchor.task)
  if (isReleaseHeldReply(textForParse(msg)) && !isBareShipWordWithoutDraft({ text: textForParse(msg), anchor, store, config, msg })) {
    // 「就这样回」说的是被扣下的那份草稿：最近一条通知的任务没有草稿时，改找最近有草稿的那条（11-03 livesite 回放 10-20：aven 放行 13:00
    // lives 卡的草稿，锚到了刚私信过的 preload 任务，回「没有草稿」）。
    // 只在「最近一条」锚的、且锚点从没扣过草稿时改找（11-03 合入前 review）：引用回复 / 显式点名的就是说那条；锚点扣过草稿（heldAt：已放行 / 已清 /
    // 之后发了更新的结论），「没草稿」是对的——改找会把别的任务的草稿发进别的群，不可撤回。
    // 锚点正常答过（answered、没扣过）不挡（11-03 第二次 review）：13:00 Y 扣下草稿、13:05 私信 X「替你答了」、13:06「就这样回」说的是 Y。
    if (!heldDraftFor(anchor.task) && anchor.via === 'recent' && !getObligation(anchor.task)?.heldAt) {
      const alt = findHeldDraftTask({ store, config, msg, excludeId: anchor.task.id })
      if (alt) {
        anchor = { task: alt, via: 'held' }
        head = alt.privateOrigin?.anchorHead || anchorHead(alt)
      }
    }
    if (!heldDraftFor(anchor.task)) {
      await note(getObligation(anchor.task)?.state === 'answered' ? `「${head}」这条已经发过更新的结论了，没有待放行的草稿。` : `「${head}」这条没有扣下的草稿，没什么可发的。`, anchor.task.id)
      return true
    }
    const draft = heldDraftFor(anchor.task)?.text || null
    const sent = await (deps.deliverHeldGroupReply || deliverHeldGroupReply)({ config, store, task: anchor.task })
    if (sent.ok) decide('release', anchor.task, draft)
    console.log(`[lark-gateway] 负责人私聊（${anchor.via}）→ 放行 ${anchor.task.id} 扣下的群回复：${sent.ok ? '已发' : sent.reason}`)
    const back = isTwinDmTask(anchor.task) ? '回到那个私聊' : '回群'
    await note(sent.ok ? `已按原文${back}（${head}）。` : `没发出去：${sent.reason || '找不到要发的群'}。`, anchor.task.id)
    return true
  }
  // 挂起的单：显式「继续任务 <id> …」或不带话的材料直接续跑；带了话的（是 / 不做了 / 这是后端的 / 用 508 号…）往下建成指示任务交分类器读。
  const hasWords = textForParse(msg).replace(/https?:\/\/\S+/gi, ' ').trim().length > 0
  if (decidePrincipalAction(anchor.task) === 'resume' && (anchor.via === 'explicit' || !hasWords)) {
    const explicit = anchor.via === 'explicit'
    console.log(`[lark-gateway] 负责人私聊（${anchor.via}）→ 续跑 ${anchor.task.id}：${(msg.text || '').slice(0, 60)}`)
    decide('resume', anchor.task)
    await (deps.handleResume || handleResume)({ msg, config, store, resumeDirective: explicit ? anchor.directive : undefined, parentTask: { taskId: anchor.task.id, task: anchor.task, explicit } })
    return true
  }
  // 单发「继续任务 <id>」（没带话、没附件）对着还在飞的那条：已经在做了，回一句，不建指示任务（livesite 回放 b2 ep-1021-193c03：
  // 原先建指示任务 → 并进在跑的那条 → 跑完带着空补充又跑一轮）。只看结构；带了话的（「做」「用 508 号」）交分类器读。
  // 认领 / 更新超过 4 小时的不挡（可能跑丢了，sayOverdue 叫他回「继续任务 id」就是要重跑）。
  const since = Date.parse(anchor.task.claimedAt || anchor.task.updatedAt || anchor.task.createdAt || '')
  const inFlight = isInFlight(anchor.task.status) && Number.isFinite(since) && (deps.now?.() ?? Date.now()) - since < OVERDUE_AFTER_MS
  if (anchor.via === 'explicit' && !String(anchor.directive?.supplementText || '').trim() && !msg.attachments?.length && inFlight) {
    const doing = anchor.task.status === 'running' ? '正在做' : '已经排上了'
    await note(`「${head}」${doing}，跑完就发结论，不用再说一次；要改要求直接说具体内容。`, anchor.task.id)
    return true
  }
  const commandType = parseCommandType(textForParse(msg)) // 私聊指示只认显式前缀
  // 负责人私信会话开着（aven 12-10 试运行）：不建指示任务，按他自己的私信收（lib/lark-ingest），他引用的那条说的是哪张单由会话读，要回群由会话自己发。
  if (!commandType && principalSessionEnabled(config)) return false
  const attachments = await (deps.downloadAttachments || downloadAttachments)({ project: anchor.task.project || config.project, messageId: msg.messageId, attachments: msg.attachments || [] })
  // 草稿扣着时给的指示 = 没照草稿发、要改（直接采纳率的分母）；没草稿就是普通指示。
  const heldDraft = heldDraftFor(anchor.task)?.text || null
  decide(heldDraft ? 'revise' : 'instruct', anchor.task, heldDraft)
  const task = store.upsert(buildPrincipalInstructionTask({
    msg, anchor: anchor.task, attachments, commandType, commandTypeSource: commandType ? 'explicit' : null, via: anchor.via,
    conversation: { anchorTask: anchorTaskSnapshot({ task: anchor.task, outboxEntries: (deps.listOutbox || listOutbox)({ chatId: anchor.task.chatId }) }) },
  }))
  console.log(`[lark-gateway] 负责人私聊（${anchor.via}）→ 指示任务 ${task.id}，针对 ${anchor.task.id}（${anchor.task.status}）：${(msg.text || '').slice(0, 60)}`)
  await note(`收到，当作对「${head}」这条的指示处理；不是这条就回「取消任务 ${task.id}」。`, task.id, 'ack')
  void deliverNoted
  return true
}
