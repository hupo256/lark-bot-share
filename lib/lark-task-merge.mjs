/**
 * 主题归并（livesite store.mergeIntoTask 的函数体拆成纯函数，11-01 对话层）：分类器判定本条是已有任务的延续
 *（cls.continues）或控制通道锚到了旧任务 → 把本条并入目标任务，本条落 superseded（不再独立执行）。
 *
 * 为什么拆出来：store 只管并发 / 幂等 / 持久化，归并怎么改两份任务对象在这里一眼看全，单测直接喂对象、不建目录。
 *
 * 目标任务按状态分五种模式（plan §3.3）：
 *   appended            目标还没开跑（received / queued）：追加正文一起跑
 *   rerun_after_done    目标在跑（running）：跑完带补充再跑一轮、不发第二张
 *   appended_suspected  目标是挂着等负责人放行的疑似任务：只追加内容、继续等人，绝不因为又来一条就自动开跑
 *   resumed             目标挂起（waiting_confirmation / blocked）：当作补料续跑（经 store 的 requeueTask 换代）
 *   reopened            目标已了结（done / failed / no_change / ignored / answered…，终态含 answered）：重开直接排队
 *                      （11-01「有哪些差别」并入「test / pre 是否一样」那条续答，契约随新消息）
 *   nudge_running       目标在跑、本条只是催 / 重复同一个请求（isNudgeFollowUp）：不打 rerunAfterDone，这轮结论顺带答它（answerFor + 末行 @）
 *   answered_before     目标已了结、本条只是催，且发在这轮结论送达之前（人还没看到结论）：不重开，结论就是答它
 *                      （livesite 回放 b2 ep-1014-d74f19：「这也麻烦在测试下」「麻烦在看看 有没有问题」各触发一轮重跑，群里 4 分钟连发 3 条几乎一样的结论）
 *   superseded 的目标一律不并（返回 null，11-02 复核）：被兄弟归并掉的 / 人工结单取消的，复活它等于把取消的活再跑一遍或双跑；
 *   该指到谁由调用方（lark-merge-target mergeableTarget 顺 supersededBy）决定，这里只守底线。
 *   分身代回的私聊单清过正文的（dmCleared，lib/lark-twin-dm-clear）也不并：没有原话可接着跑，本条按新单走、上下文现读。
 *
 * 并进来的那条消息记进目标的 answerFor（这轮结论也是答它的：出结论时它的回复义务一并结，lib/lark-reply-obligation noteAnswer）——
 * 除了 rerun_after_done（这轮不是答它的，重跑那轮的结论回到它下面，巡检按回的是哪条认）和 answered_before（结论已经发了，调用方当场记）。
 * 原先只有 nudge_running / reopened 记，appended / appended_suspected / resumed 漏了：结论回在别的消息下面（或就回在这条下面、但任务 id 是目标的），
 * 这条的义务一直停在 acked，4 小时后被当成「回了收到没给结论」（aven 11-28 盘近 7 天指标：11-25 18:04、11-26 14:11 Perry 两条都是）。
 *
 * 新消息的对话包覆盖目标的（latest wins）；契约只在终态重开时随新消息（续答要按新问题的交付物跑），其余模式保留目标的
 *（还是那件事：挂着的改码单来了补料，不能变成只读代答）。
 * 终态重开（reopened）时回复目标 / 提单人 / 话题根也换成新消息的（messageId 不换，见下方注释）（11-03 静态 review R8：A 问「test / pre 是否一样」
 * 答完，B 同话题「有哪些差别」并入重开，结论原先回到 A 的消息、回落直发 @ 的是 A，B 的回复义务停在 acked）；挂起续跑（resumed）是补料，
 * 不换（11-03 合入前 review：A 报 bug 挂着等文档，Howard「@bot 文档在这」并入，换了结论就回到 Howard、A 收不到；补料人由 delivery 的
 * 并入人末行 @ 覆盖）；在跑 / 没开跑的并入（rerun_after_done / appended / appended_suspected）本轮结论仍回原消息，只记 mergedFrom，不换目标。
 */

import { canTrigger } from './lark-grants.mjs'
import { PRIOR_CONCLUSION_MAX, priorConclusionOf } from './lark-intake-resolve.mjs'
import { ownMessageText } from './lark-message.mjs'
import { roundAskFromMessage, roundAskOf } from './lark-round-ask.mjs'
import { isScopeApprovalCommand, resolveScopeApproval } from './lark-scope-contract.mjs'
import { mergeContractNeeds } from './lark-task-contract.mjs'
import { isDmCleared } from './lark-twin-dm-clear.mjs'
import { isConcluded } from './lark-task-status.mjs'

// 并进来的这句是不是批准扩大范围：分类器读出的负责人指令（command=approve_scope），或整句固定口令；两种都只认负责人本人或他的私聊指示（授权表 approve_scope，aven 11-26）。
const approvesScope = (from) => canTrigger({ action: 'approve_scope', fromPrincipal: from?.fromPrincipal === true }) && (from.intake?.classification?.command?.kind === 'approve_scope' || isScopeApprovalCommand(ownMessageText(from?.text)))

const MERGED_FROM_MAX = 50
const HISTORY_MAX = 20
// 这轮结论也是答这几条的（见文件头）。只记 id，去重，留最近 HISTORY_MAX 条。
const answersToo = (task, ids) => { task.answerFor = [...new Set([...(task.answerFor || []), ...ids])].slice(-HISTORY_MAX) }

// 重开时目标自己上一轮的结论（11-03 第二次 review #5）：B 接着的是这一轮，不是目标第一次分类时接着的那单。outcome 优先，
// 没有（自答 / 老任务只有 result）退到 result 文本。续跑 / 追加不动 priorConclusion：还是同一件事没跑完，当初接着的那单仍是背景。
const ownLastConclusion = (task) => priorConclusionOf(task) || (typeof task.result === 'string' && task.result.trim()
  ? { taskId: task.id, summary: task.summary || null, text: task.result.trim().slice(0, PRIOR_CONCLUSION_MAX) }
  : null)

// 只是催 / 问进度、没带新内容：由分类器结合上下文判（解读字段 control=progress，docs/plan/plan-architecture-2026-11-19.md 不变式 1；
// 原先靠一张催办词表拆字，拆完没剩东西才算）。自己带了附件的不算催（带了材料）。
const squash = (text) => String(text || '').replace(/@\S+/g, '').replace(/[\s，,。.!！?？~～、：:]+/g, '')
const ownAttachment = (task) => (task?.attachments || []).some((item) => !item?.origin)
export const isNudgeFollowUp = (task) => task?.intake?.classification?.control === 'progress' && !ownAttachment(task)
// 把目标单已经带着的一段话原样再发一遍（11-05 b3 ep-1029-8aca6e 26c9c800：Desmond 17:33 发了 uat / online 域名、紧接着空 @ 建了单，
// 17:36 同一段带 @bot 又发一遍，并进在跑单打了 rerunAfterDone，重跑出一条和上一条口径相反的「不用改」）：跟催一样，这轮结论就是答它。
// 本条原话去掉 @ / 标点后 ≥ 12 字（短句交给 isNudgeFollowUp），自己没带附件，且整段出现在目标单的正文里（原话 / 引用 / 前文 / 补充都算）。
const REPEAT_MIN_CHARS = 12
export const repeatsTargetText = (from, into) => {
  if (ownAttachment(from)) return false
  const own = squash(ownMessageText(from?.text))
  return own.length >= REPEAT_MIN_CHARS && squash(into?.text).includes(own)
}
// 这轮结论（done / no_change_needed）已送达、且本条发在送达之前：人发这句时还没看到结论。
const sentBeforeConclusion = (from, into) => {
  const receipt = into.lastDeliveredReceipt
  if (!receipt || !isConcluded(receipt.status) || !isConcluded(into.status) || (receipt.epoch ?? 0) !== (into.epoch || 0)) return false
  const sentAt = Date.parse(from.messageCreatedAt || from.createdAt || '')
  const deliveredAt = Date.parse(receipt.deliveredAt || '')
  return Number.isFinite(sentAt) && Number.isFinite(deliveredAt) && sentAt <= deliveredAt
}

// 交结果前核这一串时（lib/lark-late-messages）看到、并已按它改过结论的消息（outcome.lateSeen）：网关落结果时（lib/lark-status）调，发群之前。
// · 都记进 task.lateSeen（带代次）：这些消息之后再分类并进来，走 answered_before 不重开（见 mergeTaskObjects）；
// · 其中本轮在答的那个人（roundAsk 的发话人，没有就是提单人）挂在提问下面说的：记进 answerFor（义务一并记 answered），最新那条换成回复目标 / roundAsk——
//   结论回到他最后说的那句下面，不回到他撤回 / 说旧了的那条（aven 11-25 PR-02679：Perry 撤回重发，结论回到撤回的那条，回落直发进了主群）。
// 只看结构（谁发的、哪条、什么时候），不读话的内容。返回有没有改动。
export const foldLateSeen = (task) => {
  const seen = (task?.outcome?.lateSeen || []).filter((item) => item?.messageId)
  if (!seen.length) return false
  const epoch = task.epoch || 0
  const before = task.lateSeen?.epoch === epoch ? task.lateSeen.ids || [] : []
  task.lateSeen = { epoch, ids: [...new Set([...before, ...seen.map((item) => item.messageId)])].slice(-MERGED_FROM_MAX) }
  // 在跑时并进来、本来要跑完再带上补充跑一轮的（rerunAfterDone）：欠的那几条这轮都已经用上了（运行中插话 / 交结果前复核），这轮结论就是答它们的，
  // 不再多跑一轮；结论末行照常 @ 并进来的人（lib/lark-delivery mergedAskers）。原来不管用没用上都重跑（11-26 盘 82 张单还没碰上过，
  // lateSeen 11-25 才有）；运行中插话（lib/lark-claude-steer）上线后跑的期间的消息多半当轮就用上了，不收口就会同一件事回两遍。
  if (task.rerunAfterDone === true && task.rerunFor?.length && task.rerunFor.every((id) => task.lateSeen.ids.includes(id))) {
    answersToo(task, task.rerunFor)
    delete task.rerunAfterDone
    delete task.rerunFor
    delete task.rerunReplyTo
  }
  const ask = roundAskOf(task)
  const asker = ask?.operator || task.operator || null
  // 只认挂在提问下面的（replied：回复它 / 同一话题里，lib/lark-context-local freshInStream）：提问人在群主界面另说的话只拿来核结论，
  // 不当成这一问的新说法——aven 11-26 PR-02374：Felix 17:02 在主界面问字段，17:35 在主界面回 Paula「会，晚点在解决点bug」，
  // 结论被挪到那句下面开了话题。撤回的情况由出口换同一串回（lib/lark-group-exit replyAnchorsOf），不靠这里。
  const own = seen.filter((item) => asker && item.senderOpenId === asker && item.replied).sort((a, b) => (a.at || 0) - (b.at || 0))
  const latest = own.at(-1)
  if (!latest) return true
  answersToo(task, own.map((item) => item.messageId))
  task.replyTarget = { messageId: latest.messageId, inThread: Boolean(task.replyTarget?.inThread || latest.replied) }
  if (ask) task.roundAsk = { ...task.roundAsk, messageId: latest.messageId, text: latest.text || ask.text, inThread: Boolean(ask.inThread || latest.replied) }
  return true
}
// 本条是不是这一代交结果前已经核过、按它改过结论的（foldLateSeen 记的）。
const lateSeenIn = (into, from) => into.lateSeen?.epoch === (into.epoch || 0) && (into.lateSeen.ids || []).includes(from.messageId || from.id)

// 在跑时并入（rerun_after_done）的那轮跑完、回队重跑前（store.requeueMergedFollowUp 调，回队换代由 store 做）：本轮存进 threadHistory、
// 清结果 / 挂起字段，priorConclusion 换成本单刚发出去的这轮结论（11-03 review 遗留：原先还是当初接着的那单，重跑看不到自己刚在群里说了什么，
// 把答过的再答一遍）；这轮没结论（失败没 outcome / result）就留着原来的背景。
export const prepareMergedRerun = (task) => {
  task.threadHistory = [...(task.threadHistory || []), { status: task.status, result: task.result || null, closedAt: task.updatedAt || null }].slice(-HISTORY_MAX)
  const own = ownLastConclusion(task)
  if (own) task.priorConclusion = own
  if (task.rerunReplyTo?.replyTarget) {
    Object.assign(task, task.rerunReplyTo)
    if (!task.rerunReplyTo.operatorName) task.operatorName = null
  }
  delete task.rerunReplyTo
  task.result = null
  task.owner = null
  task.noChangeReason = null
  task.scopeRequest = null
  task.parkedAt = null
  task.parkedRemindedRound = 0
}

// 把 from 并进 into，返回模式字符串；两份对象都被就地改写，持久化由调用方负责。from / into 缺失或同一条 → null。
// requeueTask(into)：store 传进来的「回队 + 换代」（queued / claimedAt=null / epoch++ / 删 pendingReceipt）。
export const mergeTaskObjects = ({ from, into, requeueTask, now = new Date().toISOString() }) => {
  if (!from || !into || from.id === into.id || into.status === 'superseded' || isDmCleared(into)) return null
  const nudge = isNudgeFollowUp(from) || repeatsTargetText(from, into) // 先比，再把本条追加进目标正文
  // 补充带上是谁说的（ingest 记的 operatorName；11-05 b3 ep-1029-8aca6e 4abde287：结论把提问的 Howard 叫成 Desmond）。
  const supplement = `【同主题补充 ${now.slice(0, 16)}${from.operatorName ? ` · ${from.operatorName}` : ''}】${String(from.text || '').trim() || '（附件）'}`
  into.text = `${into.text || ''}\n\n${supplement}`.trim()
  if (from.attachments?.length) into.attachments = [...(into.attachments || []), ...from.attachments]
  into.mergedFrom = [...(into.mergedFrom || []), from.id].slice(-MERGED_FROM_MAX)
  let mode
  if (into.status === 'received' || into.status === 'queued') {
    mode = 'appended'
  } else if (into.status === 'running' && nudge) {
    // 在跑的这轮就是在做它要的事：不再欠一轮；这轮结论末行 @ 它（delivery mergedAskers），义务一并记 answered（answerFor，下面统一记）。
    mode = 'nudge_running'
  } else if (into.status === 'running') {
    into.rerunAfterDone = true
    // 欠的这一轮是为哪几条（foldLateSeen：都在跑的期间被插话 / 交结果前复核用上了，就不欠了）。
    into.rerunFor = [...new Set([...(into.rerunFor || []), from.messageId || from.id])].slice(-MERGED_FROM_MAX)
    // 重跑那轮是答这条的：回复目标 / 提问人跟它走（同 reopened），这轮跑完回队时（prepareMergedRerun）再换，这轮结论照旧回原处。
    // b4 ep-1023-9f0fd7 e39f13a4：Bruno 在主流 @bot 问「你说的文档在哪里」，并进话题里在跑的单，重跑结论仍回进话题，主流只有一句「收到」。
    into.rerunReplyTo = Object.fromEntries(['operator', 'operatorName', 'replyTarget', 'threadRootId'].filter((key) => from[key]).map((key) => [key, from[key]]))
    mode = 'rerun_after_done'
  } else if (lateSeenIn(into, from) || (nudge && sentBeforeConclusion(from, into))) {
    // 交结果前已经核过这条、结论按它改过（lateSeen）同样不重开：这轮结论就是答它的。
    // 结论刚送达、这句发在它之前：结论就是答它，不重开（调用方回一句指过去，并记它的义务 answered）。已指过，下一轮不再 @。
    into.mergedNotified = [...new Set([...(into.mergedNotified || []), from.id])].slice(-MERGED_FROM_MAX)
    mode = 'answered_before'
  } else if (into.status === 'waiting_confirmation' && into.suspected && !canTrigger({ action: 'release_suspect', fromPrincipal: from.fromPrincipal === true })) {
    // 疑似单只有负责人能放行：别人的话只追加，继续等；负责人说的照下面续跑。
    mode = 'appended_suspected'
  } else if (into.status === 'waiting_confirmation' || into.status === 'blocked') {
    into.waitingHistory = [...(into.waitingHistory || []), { round: into.waitRound || 1, epoch: into.epoch || 0, status: into.status, result: into.result ?? null, resumedAt: now }].slice(-HISTORY_MAX)
    // 在等确认扩大范围、这句是批准：整句就是口令「确认扩大范围」，或分类器读出负责人同意扩大（command=approve_scope）——和直接续跑同一口径落成批准
    //（原先只有直接续跑认，并进来的丢了批准、续跑又被原契约拦）。
    const approval = resolveScopeApproval({ request: into.scopeRequest, approved: approvesScope(from), supplementText: ownMessageText(from.text), approvedBy: from.privateOrigin?.senderOpenId || from.operator || null })
    if (approval) into.scopeApprovals = [...(into.scopeApprovals || []), approval].slice(-20)
    into.scopeRequest = null
    requeueTask(into)
    // 新一轮从补料那条消息发出算（lib/lark-latency；aven 11-12 日报时延把等人的时间也算进去了）。
    into.roundStartedAt = from.messageCreatedAt || from.createdAt || now
    // 补料那条收单时读过一遍上下文（lib/lark-conversation-bundle）：发前核这一串从这里算起（lib/lark-group-exit-fresh seenUntilOf）。
    into.contextReadAt = from.createdAt || now
    into.resumeCount = (into.resumeCount || 0) + 1
    into.result = null
    into.owner = null
    into.parkedAt = null
    into.parkedRemindedRound = 0
    mode = 'resumed'
  } else {
    // 终态重开：不走 requeueTask（它会删 pendingReceipt、记 requeuedAt，那是续跑语义）；换代挡掉旧执行的迟到回写。
    into.threadHistory = [...(into.threadHistory || []), { status: into.status, result: into.result || null, closedAt: into.updatedAt || null }].slice(-HISTORY_MAX)
    const own = ownLastConclusion(into)
    if (own) into.priorConclusion = own
    else delete into.priorConclusion
    into.result = null
    into.owner = null
    into.noChangeReason = null
    into.scopeRequest = null
    into.parkedAt = null
    into.parkedRemindedRound = 0
    into.claimedAt = null
    into.status = 'queued'
    into.epoch = (into.epoch || 0) + 1
    into.roundStartedAt = from.messageCreatedAt || from.createdAt || now
    into.contextReadAt = from.createdAt || now
    // 这一轮是谁开的（结构，at 认轮次）：bug 单领取时据此判是不是负责人重开、要不要把表状态改回修复中（lib/lark-bug-flow claimTransitionOf）。
    into.roundBy = { by: from.privateOrigin?.senderOpenId || from.operator || null, fromPrincipal: from.fromPrincipal === true, at: into.roundStartedAt }
    mode = 'reopened'
  }
  // 结论已答到它：目标的执行字段（ackReply / 契约 / 环境 / 对话包）都不动，只记来源、本条落 superseded。
  if (mode === 'answered_before') return supersede({ from, into, now, mode })
  // 这轮结论也是给来源那条的：出口发结论时 noteAnswer 按 answerFor 把它的回复义务一并记 answered（11-03 合入前 review 只给重开记了，11-28 补齐其余几种）。
  // 负责人的私信指示不记：它的义务就挂在它针对的那条群消息上（obligationIdFor），而它自己是私信里的消息——记进来的话，要回的那条被撤回时
  // 出口会换着回它（lib/lark-group-exit replyAnchorsOf），群里的结论就回进了私信。
  if (mode !== 'rerun_after_done' && !from.privateOrigin) answersToo(into, [from.id])
  // 负责人私信指示（「继续任务 <id> 做」走指示任务并进来）把目标续跑 / 重开的这一代：记 resumeAsk，出口在群里回完 / 要完材料后也私信他一句
  //（lark-delivery resumedFromPrincipalDm；11-05 b3 ep-1021-d4e64d 99cadc79：群里 blocked_ask 了，aven 私信里没有下文）。别人续跑 / 重开的清掉。
  if (mode === 'resumed' || mode === 'reopened') {
    if (from.privateOrigin) into.resumeAsk = { by: from.privateOrigin.senderOpenId || from.operator || null, epoch: into.epoch || 0, at: now }
    else delete into.resumeAsk
    // 本轮是这句话续起来的（lib/lark-round-ask，aven 11-17 PR-02418：Toby 纠正「biz_type 是在哪个接口提的」并进挂起单，这轮做成了别的事，他那句没人回）。
    // 私信指示不记（resumeAsk 管）；没有原话（只发了附件）不记。
    const roundAsk = from.privateOrigin ? null : roundAskFromMessage({
      messageId: from.messageId, operator: from.operator, operatorName: from.operatorName,
      text: ownMessageText(from.text), inThread: Boolean(from.replyTarget?.inThread), epoch: into.epoch,
      reading: from.intake?.classification?.reading || null, expects: from.intake?.classification?.expects || null,
    })
    if (roundAsk) into.roundAsk = roundAsk
    else delete into.roundAsk
  }
  // 续跑：同一个人追问 / 负责人发的新指示，这轮结论（要材料）回给这条——话题跟它走，提问人不换（末行照旧 @ 原提问人）；第三人补的材料、
  // 私信指示仍回原消息（b4 ep-1021-193c03 108fd4fd、ep-1021-d4e64d c1955d62、ep-1030-167d28 a4e9e86e：结论回到半小时前的原消息，发话的人只有一句「收到」）。
  if (mode === 'resumed' && !from.privateOrigin && (from.fromPrincipal || (from.operator && from.operator === into.operator))) {
    for (const key of ['replyTarget', 'threadRootId']) if (from[key]) into[key] = from[key]
  }
  // messageId 不换：它是任务自己那条消息（routes retry 按它重下原附件），回复目标只看 replyTarget。
  if (mode === 'reopened') {
    for (const key of ['operator', 'replyTarget', 'threadRootId']) if (from[key]) into[key] = from[key]
    if (from.operator) into.operatorName = from.operatorName || null
  }
  // 命令类型决定任务性质（resolveWorkKind：api / fix → 缺陷修复），与契约同口径：只在重开或目标还没契约时随新消息。b3 ep-1023-9f0fd7：
  // 头像切 Go 接口的需求单挂着，Bruno「是的」判 api_reply 并入续跑，commandType=api 带过去把需求单变成缺陷修复。
  if (from.commandType && !into.commandType && (mode === 'reopened' || !into.contract)) {
    into.commandType = from.commandType
    into.commandTypeSource = from.commandTypeSource || 'explicit'
  }
  // 「群里已先回了一句」（worker 只读 ackReply）换成来源那条已发出的「收到」；来源还没发的（routes 并入后才 flush，届时写到这里），
  // 重开 / 续跑时目标那句是上一轮的，删掉；在跑 / 没开跑的那句这轮仍欠着，留着（11-03 第二次 review #4）。
  if (from.ackReply) into.ackReply = from.ackReply
  else if (mode === 'reopened' || mode === 'resumed') delete into.ackReply
  // 负责人私聊指示里口述的回话（分类器读出的 reply，如「回复 web 端没问题了…」）：记到本代上。平常由执行器看着指示写群里那句，
  // 不用它；只有不跑执行器的单要它——改 bot 自己的（botSelf）开完工单就结束，原来这句话就丢了（aven 12-07 PR-02653）。
  // 被换成固定句的（replyDropped：断言没依据）不算口述。
  const said = from.privateOrigin ? from.intake?.classification : null
  if (said?.reply && !said.replyDropped) into.directiveReply = { text: String(said.reply).trim(), asserts: said.replyClaims?.asserts === true, source: said.replyClaims?.source || null, epoch: into.epoch || 0 }
  else if (mode === 'reopened' || mode === 'resumed') delete into.directiveReply
  // 契约只在重开时随新消息（续答按新问题的交付物跑）；续跑 / 在跑 / 没开跑的还是目标那件事，保留目标的（11-03 第二次 review #6：
  // A 的改码单挂着等文档，Howard「@bot 文档在这，你看还缺啥吗」判 answer 并入续跑，原先换成只读代答、不改代码就 done）。
  if (from.contract && (mode === 'reopened' || !into.contract)) into.contract = from.contract
  // 保留目标契约时，并进来的这句读出的需要（给了账号 / 要造数 / 要文档 / 要页面验证）照样带上（11-21：原先这几块按正文正则，补料里的也认得到）。
  else if (from.contract?.needs && into.contract) into.contract = mergeContractNeeds(into.contract, from.contract)
  // 点名的环境跟新消息走（11-03 livesite 回放 r3-c：「复测 OL」并进 uat 那条，收尾核对还拿 uat 比，结论开头警告「测的不是你说的 uat」）；
  // 在跑 / 没开跑的合并取并集（这轮或下一轮两个都要测）。
  if (from.envTargets?.length) into.envTargets = mode === 'reopened' || mode === 'resumed' ? [...from.envTargets] : [...new Set([...(into.envTargets || []), ...from.envTargets])]
  if (from.conversation) into.conversation = from.conversation
  return supersede({ from, into, now, mode })
}

const supersede = ({ from, into, now, mode }) => {
  into.updatedAt = now
  from.status = 'superseded'
  from.supersededBy = into.id
  from.epoch = (from.epoch || 0) + 1
  from.updatedAt = now
  return mode
}
