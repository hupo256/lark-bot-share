/**
 * 分类结果落地后的出口（POST /lark/tasks/:id/intake；11-01 对话层，plan §3.3 / §E）。
 * store.resolveIntake 已把怎么落（开跑 / 自答 / 追问 / 疑似 / 只记一笔 / 忽略）算好，这里只管：
 *   · 把挂着的「收到」用分类器写的 reply 发出去（或撤掉）；
 *   · 延续（continues / 控制通道锚到的任务）→ 并入原任务，不开平行工单；
 *   · 按结果给群里 / 负责人该说的那一句；开跑的改投项目群。
 * 幂等重放（worker 重试同一结果）：只在 actionable 且任务仍在队列 / 在跑时重发开跑知会，其余什么都不发。
 */

import { ownMessageText } from './lark-message.mjs'
import { noteBugReply, planBugReplyNote } from './lark-bug-reply-note.mjs'
import { deliverIgnoredAfterAck, deliverNoted, deliverStart, deliverSuspected } from './lark-delivery.mjs'
import { FRESH_REJUDGE_MAX, preSendCheck, reactOnTask, sendPrincipalNote, sendResumedAskerNotice } from './lark-group-exit.mjs'
import { planFreshRejudge } from './lark-intake-retry.mjs'
import { chatLabel, sayHeldHandback, sayIntakeFailed } from './lark-human-text.mjs'
import { linkMessageToTask } from './lark-directive-target.mjs'
import { listOutbox } from './lark-outbox.mjs'
import { anchorHead, buildPrincipalInstructionTask } from './lark-principal-channel.mjs'
import { closeOwesAsk } from './lark-close-say.mjs'
import { anchorTaskSnapshot } from './lark-reading.mjs'
import { deliverFollowUpReply, flushPendingAck } from './lark-intake-ack.mjs'
import { appendLatency } from './lark-latency.mjs'
import { isOnBehalfTask, isPrivateInstruction, mayTwinSpeak, principalRelayOf, twinApproved } from './lark-outbound-routes.mjs'
import { landTwinHold, stampTwinLane } from './lark-twin-intake.mjs'
import { notePerson, personName } from './lark-people-directory.mjs'
import { holdPtcStart, isReplyWithoutAt, isSure, registerFrontWorkAfter, saidToOthers } from './lark-intake-resolve.mjs'
import { applyPrincipalCommand, applyQaCasesIntake, withoutDeadQaRerun } from './lark-intake-commands.mjs'
import { getObligation, noteOwed, obligationIdFor, settleAddressed } from './lark-reply-obligation.mjs'
import { clearOutage, noteOutageAndNotify } from './lark-ai-outage.mjs'
import { handbackGap } from './lark-say-handback-gap.mjs'
import { isControlActiveStatus, isParked, isQueuedOrRunning, isReopenableClosedTask } from './lark-task-status.mjs'
import { REMIND_UNPLANNED_REPLY, scheduleReminder } from './lark-timed-remind.mjs'
import { applyAnswer } from './lark-ask.mjs'
import { landChatDecision } from './lark-archive.mjs'
import { askAnsweredNote, noteWaitReply } from './lark-wait-reply.mjs'
import { actOnSubjectResults, publishSubjectEvent } from './lark-subject-waits.mjs'
import { askSessionClaim, claimBlocking, holdForSessionClaim, holdProjectAsk, landProjectAsk, landPtcHeld, landSessionHeld } from './lark-intake-holds.mjs'
import { resolveMergeTarget } from './lark-merge-target.mjs'
import { workOrderOf } from './lark-work-order.mjs'
import { sendDictatedReply } from './lark-dictated-reply.mjs'
import { NUDGE_RUNNING_ACK_REPLY, intakeEnvTargets, queueShipAfter, recordOnlyClosesParked, privateInstructionDeclines, isPrincipalAckOnly, selfReplyLatencyRecord, controlTargetOf, applyControl, principalReplyTarget, recentMisanchored, ownDmFromInstruction } from './lark-intake-land.mjs'
// 拆到 lib/lark-intake-land.mjs 的（体量预算），原名在这里再导出，调用方不用改。
export { NUDGE_RUNNING_ACK_REPLY, intakeEnvTargets, recordOnlyClosesParked, privateInstructionDeclines, isPrincipalAckOnly, selfReplyLatencyRecord, controlTargetOf, principalReplyTarget, recentMisanchored, ownDmFromInstruction } from './lark-intake-land.mjs'

// 并入在跑的任务（跑完带补充再跑一轮）时的回执：前台写 say 时不知道目标正在跑，没写话时由这三句兜底说清会怎么处理。
// 发群的话按理没有固定话术（~/.ai-rules/rules/lark-outbound.md §6 核心第 1 条），这三句留着是因为机制要：aven 12-07「补充并进在跑的单，前台没写话也回一句，
// 不只贴表情」，而并进哪种（重跑 / 催 / 已答过）只有落地时才知道。措辞照 §6 核心第 4 条不说「收到」（12-09 去掉）。
export const RERUN_ACK_REPLY = '这条等上一轮跑完一起弄'
export const ANSWERED_BEFORE_ACK_REPLY = '结论刚发在上面了，有问题再叫我'
const MERGED_ACK_REPLY = { rerun_after_done: RERUN_ACK_REPLY, nudge_running: NUDGE_RUNNING_ACK_REPLY, answered_before: ANSWERED_BEFORE_ACK_REPLY }

export const handleIntakeResolution = async ({ config, store, id, body = {}, deliverTo = async () => {}, latencyPath = null, deps = {} }) => {
  const say = {
    flush: deps.flushPendingAck || flushPendingAck,
    noted: deps.deliverNoted || deliverNoted,
    ignoredAfterAck: deps.deliverIgnoredAfterAck || deliverIgnoredAfterAck,
    suspected: deps.deliverSuspected || deliverSuspected,
    start: deps.deliverStart || deliverStart,
    principal: deps.sendPrincipalNote || sendPrincipalNote,
    followUp: deps.deliverFollowUpReply || deliverFollowUpReply,
    // 贴表情走出口（用谁的账号贴由去向表定：分身替负责人接的单从他的账号贴，lib/lark-group-exit reactOnTask）。
    react: deps.reactToSocial || ((args) => reactOnTask({ config, mode: 'social', ...args })),
    ackReact: deps.reactAsAck || ((args) => reactOnTask({ config, mode: 'ack', ...args })),
  }
  // 落地前核一次这一串（aven 11-23「不等」，出口 lib/lark-group-exit preSendCheck）：模型读完之后同一串又有人说了话 → 这轮结果作废，
  // 带上新消息重判（最多 FRESH_REJUDGE_MAX 次，之后照落地；连发几条只回一次、回的是看全了的）。必须在落地之前：落地会开跑 / 结单 / 并单，
  // 不能先做了再反悔。负责人本人已经回了的不在这里拦——照常落地，要对人说的话由出口按阶段表 fresh 列扣下。
  const pending = store.get?.(id)
  const awaiting = pending?.status === 'running' && pending.intake?.required && body.classification && !body.error
  const seen = awaiting ? (deps.preSendCheck || preSendCheck)({ task: pending, config, isTask: (messageId) => messageId !== pending.id && Boolean(store.has?.(messageId)) }) : null
  // 掉线恢复后补判（aven 12-09 R5，intake.outage 由 lib/lark-intake-retry 记）：掉线这段时间里 aven 已经在这一串回了（K1，preSendCheck 里
  // lib/lark-principal-answered 那一处判）、或这条我们已经答过（回复义务账），这轮结果不落地——不开工、不回话、不私信，「收到」还挂着就撤掉。
  // 别人接了 / 事情已经过去由前台按「现在」的局面读（lib/lark-front-desk-prompt outageReplayNoteOf），这里不另判。
  const staleReplay = seen && pending.intake.outage ? (seen.principalAnswered ? 'principal_answered' : getObligation(pending)?.state === 'answered' ? 'answered' : null) : null
  if (staleReplay) {
    const dropped = store.dropStaleIntake?.({ id, epoch: body.epoch, reason: staleReplay })
    if (dropped?.ok) {
      ;(deps.clearOutage || clearOutage)() // 前台这一趟调通了：这一次掉线结束
      await say.flush({ config, store, task: dropped.task, reply: null, send: false, reason: 'outage_stale' })
      // 「收到」已经发过的：他本人回了就算这条有了下文，不再按「答应了没结论」提醒他（同交付时他已回的那条，lib/lark-delivery）。
      if (staleReplay === 'principal_answered') settleAddressed({ chatId: dropped.task.chatId, id: obligationIdFor(dropped.task), how: 'replied' })
      console.log(`[lark-gateway] 分类落地 ${id}：掉线恢复后补判，${staleReplay === 'principal_answered' ? '这期间负责人已经在这一串回了' : '这条已经答过了'}，跳过不回`)
      return { status: 200, body: { ok: true, actionable: false, staleReplay } }
    }
  }
  if (seen && !seen.principalAnswered && planFreshRejudge(pending, { ...seen, max: FRESH_REJUDGE_MAX })) {
    store.upsert(pending)
    if (pending.intake.reclassify) console.log(`[lark-gateway] ${id} 读完之后这一串又有 ${seen.fresh.length} 条新消息，这轮结果作废、带上重判（第 ${pending.intake.rejudged} 次）`)
  }
  // 读成 qa_rerun 但这个需求没有可重跑的那轮 / 读成 qa_run 但接着的那张单上次就没落成：不当指令，照普通任务走（lib/lark-intake-commands withoutDeadQaRerun）。
  const classification = pending && body.classification ? (deps.withoutDeadQaRerun || withoutDeadQaRerun)({ task: pending, classification: body.classification, store }) : body.classification
  // 猜错锚点的私信退回成他自己的私信任务（recentMisanchored）：要在落地之前（落地会对那张单开跑 / 回群），这轮结果作废、按新的事重分类。
  if (pending?.status === 'running' && pending.intake?.required && classification && !body.error && recentMisanchored(pending, classification)) {
    const head = pending.privateOrigin.anchorHead
    const own = ownDmFromInstruction(pending)
    for (const key of Object.keys(pending)) if (!(key in own)) delete pending[key]
    Object.assign(pending, own)
    store.upsert(pending)
    console.log(`[lark-gateway] ${id} 按最近一条猜的锚点不对（分类器读成新的事），退回成负责人私信任务重分类`)
    await say.principal({ config, store, text: `这句不是对「${head}」那条说的，按新的事处理。`, taskId: id, kind: 'ack' })
  }
  // 代答单落哪条道只在这里定（lib/lark-twin-intake，11-29 复查）：按这份读法 + 单上的场所问道表、写在单上，下面落地和出口都只认它。
  if (pending?.status === 'running' && pending.intake?.required && classification && !body.error) (deps.stampTwinLane || stampTwinLane)({ task: pending, cls: classification, config, store })
  const outcome = store.resolveIntake({ id, epoch: body.epoch, classification, error: body.error, ...(body.docProject ? { docProject: body.docProject } : {}), ...(body.failure ? { failure: body.failure } : {}) })
  if (!outcome.ok) return { status: outcome.code || 404, body: outcome }
  // 前台调通了：模型线路这一次掉线结束（lib/lark-ai-outage 掉线账清掉，不追发「恢复了」，aven 12-09）。
  if (classification && !body.error && !outcome.alreadyResolved) (deps.clearOutage || clearOutage)()
  const task = outcome.task
  const cls = task.intake?.classification || null
  // 读到有人在定口径（解读字段 archiveDecision，aven 12-05 PR-02653）：当场记进需求档案（lib/lark-archive landChatDecision）。放在各种挂起 / 开工之前，重放不再写。
  if (cls?.archiveDecision && !outcome.alreadyResolved) landChatDecision({ cls, task, config, sure: isSure(cls), record: deps.recordChatDecision })
  // PTC 开工只限 aven / Marlow / Ralph（aven 12-01，授权表 ptc_start，lib/lark-intake-resolve holdPtcStart）：别人发的 PRD 不开工，落疑似单私信负责人放行。
  // 要在这一个同步段里改（resolveIntake 刚排上队，再 await 一下 worker 就可能领走）；是在续一张已有的单（补充并进去）的不拦，照下面并单走。
  // 同一份落地结果重放（alreadyResolved）：上一次已经改成疑似单、私信过，不再发第二遍。
  if (outcome.alreadyResolved && (task.ptcHeld || task.sessionHeld || task.projectAskHeld)) return { status: 200, body: { ok: true, actionable: false, suspected: true, alreadyResolved: true } }
  if (outcome.actionable && !outcome.alreadyResolved && holdPtcStart(task, { config, continues: () => resolveMergeTarget({ task, store }) }) && store.upsert(task)) return { status: 200, body: { ok: true, actionable: false, ...(await landPtcHeld({ config, store, task, say })) } }
  // 这个需求有会话盯着（lib/lark-session-claim / lark-intake-holds landSessionHeld，aven 12-04 PR-02838；12-09 起 bot 要出声的都算，含当场自答的）：挂成交给会话，不开工、不私信、群里只贴表情。
  // 回会话问出去的话（askId）：登记它的会话还盯着在等单的需求也交回它（askSessionClaim）；会话不在了不拦，bot 接着做（aven 12-09 R1 改法 6，不再挂疑似单等放行）。放在问需求号之前：单上没需求号、在等单上有的，交回会话不问 aven。
  const claim = (outcome.actionable || outcome.selfAnswer) && !outcome.alreadyResolved ? (deps.claimBlocking || claimBlocking)(task) || (deps.askSessionClaim || askSessionClaim)(task, { store }) : null
  if (claim && holdForSessionClaim(task, { claim }) && store.upsert(task)) return { status: 200, body: { ok: true, actionable: false, ...(await landSessionHeld({ config, store, task, cls, claim, say, deps })) } }
  // 定不出归哪个需求又要动手（aven 12-08 §2，lib/lark-intake-holds holdProjectAsk）：停下私信负责人问，不猜、不落默认项目。
  if (outcome.actionable && !outcome.alreadyResolved && holdProjectAsk(task, { continues: () => resolveMergeTarget({ task, store }) }) && store.upsert(task)) return { status: 200, body: { ok: true, actionable: false, ...(await landProjectAsk({ config, store, task, say })) } }
  // 道表没给自动道的代答单（草稿 / 只看）：不开工、不以他的身份出声，草稿私信他（lib/lark-twin-intake landTwinHold）。
  if (outcome.twinHold) return { status: 200, body: { ok: true, actionable: false, ...(await (deps.landTwinHold || landTwinHold)({ config, store, task, say, log: (line) => console.log(`[lark-gateway] 分类落地 ${task.id}：${line}`) })) } }
  // 点名的环境（intakeEnvTargets）：分类后定下来，并入判断、worker 的提示与收尾核对都读它。
  if (cls && !outcome.alreadyResolved) {
    const envTargets = intakeEnvTargets({ task, cls, store, envSites: config.envSites })
    if (envTargets.length) {
      task.envTargets = envTargets
      store.upsert(task)
    }
  }
  // 人员画像（数字分身地基）：谁在哪个群问过什么，累积到名录（runtime/people.json）；名字按名录反查，查不到只记 open_id。角色在配置里，读时合并，不抄进画像。
  if (cls && !outcome.alreadyResolved && task.operator) {
    const name = personName(task.operator, { config }) || null
    try {
      (deps.notePerson || notePerson)({ openId: task.operator, name, topic: task.topic || cls.summary || null, ...(task.project ? { project: task.project } : {}), chatId: task.chatId, taskId: task.id })
    } catch (error) {
      console.warn(`[lark-gateway] 人员画像写入失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
    }
  }
  let reply = cls?.reply || null
  // 按时提醒（解读字段 remind，aven 11-24）：先排上再回话；排不上（时间过了 / 超 7 天）就不答应，换成如实的一句。
  if (cls?.remind && !outcome.alreadyResolved) {
    const planned = await (deps.scheduleReminder || scheduleReminder)({ config, task, remind: cls.remind })
    console.log(`[lark-gateway] 分类落地 ${task.id}：按时提醒${planned.ok ? `已排到 ${planned.at}` : `没排上（${planned.reason}）`}`)
    if (!planned.ok) reply = REMIND_UNPLANNED_REPLY
  }
  // 分类器 / 前台那句自称 bot 做不了、或把活推回给 aven（lib/lark-say-handback，aven 11-24：执行器那句早就核，这一句原先没核）：
  // 不在群里说，扣下草稿私信负责人——他说怎么做 / 怎么回，或回「就这样回」原样放（lib/lark-delivery deliverHeldGroupReply）。
  // 不用开工的单到这里就收住（群里不补「收到」）；要开工的单只是这句不发，活照做。
  // 负责人私信会话的话本来就是说给他的，不扣（cls.session）。
  const handback = !outcome.alreadyResolved && reply && !cls?.session ? handbackGap(reply, { config }) : null
  if (handback) {
    // 扣下的草稿由出口记（私信 kind=held 的 commit=hold，带上 held）。
    const note = await say.principal({ config, store, text: sayHeldHandback({ task, chatLabel: chatLabel(task, { chatNames: config.chatNames || {} }), reason: handback, draft: reply }), taskId: task.id, kind: 'held', held: { task, text: reply, reason: handback } })
    console.log(`[lark-gateway] 分类落地 ${task.id}：回话${handback}，扣下、私信负责人${note?.ok ? '' : '（没发出去）'}：${reply.slice(0, 60)}`)
    reply = null
    if (!outcome.actionable && !outcome.ops && !outcome.command && !outcome.qaCases) {
      await say.flush({ config, store, task, reply: null, send: false, reason: 'held_handback' })
      return { status: 200, body: { ok: true, actionable: false, suspected: Boolean(outcome.suspected), selfAnswer: Boolean(outcome.selfAnswer), ignored: true, held: true } }
    }
  }
  // 前台判这条不用回字（lib/lark-front-desk：voiced 且 say 没话，对方只是知会 / 说了不用回）：只贴表情，不再补「收到，记下了」这类固定句
  //（aven 11-21：aven 怎么回 bot 就怎么回，不要暴露 bot 身份的机器动作）。旧分类器没话时照旧回固定句。
  const written = cls?.voiced === true
  const frontQuiet = written && !reply
  // 只贴表情不回字（aven 11-23：能用表情说清的就用表情，简洁明了）：模型挑了表情（菜单见 lib/lark-emoji）、没写回话。
  const emoji = cls?.emoji || null
  const quiet = frontQuiet || (Boolean(emoji) && !reply)
  // 这条欠一个回执（@bot / 私信挂了 ackPending）：flush 会清掉它，先记下来——要动手的单贴 OK 只在这时贴，跟原来的「收到」同一个口径。
  const ackDue = Boolean(task.ackPending)
  const ackWithEmoji = async () => (ackDue && emoji ? say.ackReact({ store, task }) : null)
  // 分身替他接、要动手的单：开工前对方那边至少要有一声（aven 11-30「至少要先回复个 ok/get 的图标，或者『好的，我去 xxx，稍后同步状态给你』」）。
  // 前台写了话（flush 发出去了）或贴了表情、之前已经回过收到的不再补；都没有就从他的账号贴一个 OK。只看结构，演练 / 分身停着由出口拦。
  const twinActAck = async ({ flushed, acked }) => (isOnBehalfTask(task) && !flushed?.sent && !acked?.ok && !task.ackedInGroup ? say.ackReact({ store, task }) : null)
  const log = (line) => console.log(`[lark-gateway] 分类落地 ${task.id}：${line}`)
  const result = (extra = {}) => ({ status: 200, body: { ok: true, actionable: Boolean(outcome.actionable), suspected: Boolean(outcome.suspected), selfAnswer: Boolean(outcome.selfAnswer), ...extra } })
  // 前台许了「等 X 来了再做」（owes.when=after）：按分身草稿同一个单形登记在等（lib/lark-intake-resolve registerFrontWorkAfter，后台跑、不挡落地）。
  registerFrontWorkAfter({ config, store, task, outcome, reply, deps }).catch((error) => console.warn(`[lark-gateway] ${task.id} 登记前台许的在等失败：${String(error?.message || error).slice(0, 160)}`))
  // 答 bot 的提问（解读字段 answer，lib/lark-ask，aven 11-26 BUG-8441）：负责人私信答了待答的某一问 → 按问题类型执行（记进名录、挂着的单重跑那一步），
  // 回他一句结果（事实由提问那一处给，不用模型的 reply）；本条不另开工（lark-intake-resolve intakeActionable）。没用上（认不出 / 问题已关）照实说。
  if (cls?.answer && task.fromPrincipal && !outcome.alreadyResolved) {
    const applied = await (deps.applyAnswer || applyAnswer)({ answer: cls.answer, config, store })
    const text = applied.said || cls.reply || '这一问已经答过了 / 过期了，没再动。'
    await say.flush({ config, store, task, reply: null, send: false, reason: 'answer' })
    // 回他的是私信，不是哪条群消息的下文：不记回复义务（12-01 C5 删了原来的 noteAnswer——私信单没开义务，记了只会凭空建一条 answered，
    // 私信指示单还会把它针对的那条群消息误结成答过）。
    await say.principal({ config, store, text, taskId: task.id, kind: 'private' })
    log(`负责人答了提问 ${cls.answer.ask}（${cls.answer.value}）：${applied.ok ? `已执行，${applied.done.length} 张单重跑` : '没用上'}`)
    return result({ answered: Boolean(applied.ok) })
  }

  // 本条在回一张在等单（lib/lark-wait-reply，aven 11-30 PR-02679）：读成的 done / progress / other 记到那张单上——progress 接着等（催办从这句起重新计时，
  // 本条已改成不用处理、只贴表情）；done 结掉那张单，挂着「好了要重跑什么」的由 bot 自己各重跑一次（lib/lark-env-down-post resumeEnvDown），本条贴个表情就收住。
  if (task.intake?.waitReply && !outcome.alreadyResolved) {
    const noted = noteWaitReply({ store, task, verdict: task.intake.waitReply, cls })
    if (noted) log(`在回在等单 ${noted.waitId}，读成 ${noted.verdict}${noted.session ? '，已投给发起会话' : ''}${noted.verdict === 'progress' ? '（还在处理 / 讨论：不开工、不回字，接着等）' : ''}${noted.resumed?.length ? `；重跑 ${noted.resumed.map((r) => `${r.taskId || `${r.project} ${r.env}`}:${r.how}`).join('、')}` : ''}`)
    const askNote = askAnsweredNote({ noted, task, cls, config })
    if (askNote) log(`问 ${noted.waitId} 有结论了，私信负责人${(await say.principal({ config, store, text: askNote, taskId: task.id, kind: 'ask_answered' }))?.ok ? '' : '（没发出去）'}`)
    // 等着接着做的（lib/lark-twin-owes work_after）等到了：带着原来那份 owes 开下文单（lib/lark-twin-takeover openDraftFollowUp，后台跑），本条只贴表情。
    if (noted?.followUp) {
      const open = deps.openFollowUp || (async (args) => (await import('./lark-twin-takeover.mjs')).openDraftFollowUp(args))
      Promise.resolve().then(() => open({ config, store, drafted: { ...noted.followUp.drafted, owes: noted.followUp.owes }, resumed: true }))
        .then((out) => log(`在等 ${noted.waitId} 等到了，${out?.ok ? '开下文单接着做' : `下文单没开成（${out?.reason || '?'}）`}`))
        .catch((error) => console.warn(`[lark-gateway] 在等 ${noted.waitId} 开下文单失败：${String(error?.message || error).slice(0, 160)}`))
    }
    // 按事项认的（lib/lark-subject-waits，aven 12-09）：记过账的几张（含扇出）交给 actOnSubjectResults——done 结掉、带着等到的凭据开下文单回原话题，
    // 给了时间的进展回原话题一句、单不关，「在看」只记（E2）；链上的父单跟着等到。后台跑，本条有结论的只贴表情。
    if (noted?.subjectResults?.length) {
      const act = deps.actOnSubjectResults || actOnSubjectResults
      Promise.resolve().then(() => act({ config, store, results: noted.subjectResults, deps: deps.openFollowUp ? { openFollowUp: deps.openFollowUp } : {} }))
        .then((out) => log(`在回在等单（按事项）：${(out || []).map((o) => `${o.waitId}:${o.how}${o.ok ? '' : `（${o.reason || '?'}）`}`).join('、') || '没动'}`))
        .catch((error) => console.warn(`[lark-gateway] 在等 ${noted.waitId}（按事项）接着做失败：${String(error?.message || error).slice(0, 160)}`))
    }
    // 子单（我们去问的那个）第一次有结论、挂着父单：父单收到 child_wait 事件（publishSubjectEvent 失败只记日志）。
    if (noted?.parentEvent) Promise.resolve().then(() => (deps.publishSubjectEvent || publishSubjectEvent)({ config, store, event: noted.parentEvent, deps: deps.openFollowUp ? { openFollowUp: deps.openFollowUp } : {} }))
    if (noted?.resumed?.length || noted?.followUp || (noted?.subjectResults?.length && noted.verdict === 'done')) {
      await say.flush({ config, store, task, reply: null, send: false, reason: 'wait_reply_done' })
      await say.ackReact({ store, task })
      return result({ resumed: noted.resumed.length || 1 })
    }
  }
  if (outcome.alreadyResolved && !(outcome.actionable && isQueuedOrRunning(task.status))) return result({ replayed: true })
  // 掉线 / 超时：任务放回待分类，「收到」继续挂着，到点由巡检发固定句。掉线的进掉线账，连续 30 分钟调不通私信负责人一次
  //（哪条线路、影响几条，lib/lark-ai-outage，aven 12-09 R5）；一条一条的不私信。
  if (outcome.retried) {
    const outage = body.error ? task.intake?.outage : null
    if (outage) {
      const noted = await (deps.noteOutageAndNotify || noteOutageAndNotify)({ kind: outage.kind, line: outage.line, id: task.id, text: body.error, send: (args) => say.principal({ config, store, ...args }) })
      log(`模型线路掉线（${outage.kind}），第 ${outage.attempts} 次等恢复，排在 ${task.intake.notBefore}${noted?.notified ? `；连续 ${Math.round((Date.now() - noted.state.since) / 60_000)} 分钟调不通，已私信负责人` : ''}`)
    }
    return result({ retried: true })
  }
  // 非瞬时分类失败（11-03 R6）：挂着的「收到」撤掉不发——先承诺「稍后回你」再永久静默等于骗人；私信负责人看一眼（intake_failed 不能续跑，
  // 只能他另起）。「收到」已经发过固定句的（分类超 45s）义务记 owed，和 deliverOutcome 没做成一个口径，不当了结。
  if (body.error || task.status === 'intake_failed') {
    await say.flush({ config, store, task, reply: null, send: false, reason: 'intake_failed' })
    noteOwed({ task, status: 'intake_failed' })
    const sent = await say.principal({ config, store, text: sayIntakeFailed({ task, chatLabel: chatLabel(task, { chatNames: config.chatNames || {} }) }), taskId: task.id, kind: 'intake_failed' })
    log(`分类失败，已私信负责人${sent?.ok ? '' : '（没发出去）'}：${String(body.error || '').slice(0, 160)}`)
    return result({ intakeFailed: true })
  }
  // 分类器那句就是答案 / 追问：「收到」还挂着就用它当「收到」回（一条 @bot 只有一个下文）；「收到」已经发过固定句、或被闸按人
  // 拦了、或没 reply 只有 result → flush 发不出这句，单独回一条到原消息（11-02 复核）。返回 ok 才算这句到了人眼前。
  // 两条路都按 kind 那一行发（self_answer / ask_back，阶段表 commit=conclude）：出口发成了就结义务，这里不另记（12-01 C5）。
  const answerOrFollowUp = async ({ reason, kind, text }) => {
    const flushed = await say.flush({ config, store, task, reply, send: true, reason, phase: kind })
    if (flushed?.usedReply) return { ok: true, via: 'ack' }
    const sent = await say.followUp({ config, store, task, text, kind })
    return { ok: Boolean(sent?.ok), via: 'follow_up', reason: sent?.reason || null }
  }
  // 负责人的指令（解读字段 command，lark-intake-resolve commandOf 已核身份）：发版 / 发 pre 邮件本条已变成运维单排队，群里不出声，回执 / 结果只私信他；其余（日报 / QA 用例 / 纠错 / 扩大范围）按 kind 交给原有的处理（lib/lark-intake-commands）；QA 交来用例文档（qaCases，aven 12-07 PR-02653）回 QA 一句、交 lib/lark-qa-run 照跑。先于下面「当作对哪件事的指示」——指令本身就是要做的事。
  if (outcome.ops) {
    await say.flush({ config, store, task, reply: null, send: false, reason: 'ops' })
    log(`负责人的${outcome.command === 'premail_send' ? '发 pre 邮件' : '发版'}指令，转运维单：${task.text}`)
    return result({ ops: true })
  }
  if (outcome.command) return result({ ignored: true, ...(await (deps.applyPrincipalCommand || applyPrincipalCommand)({ config, store, task, command: cls.command, say, deliverTo, log })) })
  if (outcome.qaCases) return result({ ignored: true, ...(await (deps.applyQaCasesIntake || applyQaCasesIntake)({ config, store, task, qaCases: outcome.qaCases, reply, say, log })) })
  // 负责人私信、没引用哪条，分类器认出他说的是最近私信过他的某件群里的事（conversation.notified，lib/lark-conversation）：
  // 这句就是对那件事的指示——转成指示任务（同引用回复那条路，lib/lark-principal-channel buildPrincipalInstructionTask）放回去重新分类，
  // 按「指示」的口径读（回群对谁说、做不做、结不结那件事）。原先这一步靠指代词表在分类前猜（isShortDeictic，11-20 删）。
  const notifiedTarget = principalReplyTarget({ task, store, cls })
  if (notifiedTarget) {
    await say.flush({ config, store, task, reply: null, send: false, reason: 'principal_instruction' })
    const own = { messageId: task.messageId || task.id, chatId: task.chatId, senderOpenId: task.operator, text: ownMessageText(task.text) }
    const instruction = buildPrincipalInstructionTask({
      msg: own, anchor: notifiedTarget, attachments: (task.attachments || []).filter((item) => !item.origin),
      conversation: { anchorTask: anchorTaskSnapshot({ task: notifiedTarget, outboxEntries: listOutbox({ chatId: notifiedTarget.chatId }) }) },
    })
    store.upsert({ ...instruction, epoch: (task.epoch || 0) + 1 })
    linkMessageToTask({ store, taskId: notifiedTarget.id, messageId: own.messageId })
    await say.principal({ config, store, text: `收到，当作对「${anchorHead(notifiedTarget)}」这条的指示处理。`, taskId: instruction.id, kind: 'ack' })
    log(`负责人私信说的是 ${notifiedTarget.id}，转成指示任务重新分类`)
    return result({ instruction: notifiedTarget.id })
  }
  if (outcome.control) return result({ ignored: true, ...(await applyControl({ config, store, task, control: outcome.control, reply, say, log, quietReact: written ? () => (emoji ? (ackDue ? say.ackReact({ store, task }) : say.react({ task })) : null) : null })) })
  // 问 bot 自己的问题，分类器一句就答完：发那句，不建执行。发成了出口记义务 answered；没发出去（闸拦 / 发送失败）义务留着。
  if (outcome.selfAnswer) {
    const answer = reply || task.result || ''
    const sent = await answerOrFollowUp({ reason: 'self_answer', kind: 'self_answer', text: answer })
    if (sent.ok && latencyPath) appendLatency(selfReplyLatencyRecord({ task, kind: 'self_answer' }), { path: latencyPath })
    log(sent.ok ? `自答（${sent.via}）：${answer.slice(0, 60)}` : `自答没发出去（${sent.reason || 'unknown'}），义务留着：${answer.slice(0, 60)}`)
    return result({ answered: sent.ok })
  }
  // 结了又要做（解读字段 control=reopen）：接着的那张单是被人结掉的 → 原单复活重排（复用原分支 / worktree），本条并进去当补充。
  // 不是被人结掉的（已做完 / 没做成）照下面的延续并入走（终态重开）。
  if (cls?.control === 'reopen' && outcome.actionable) {
    const closedTarget = controlTargetOf({ task, store })
    const reopened = closedTarget && isReopenableClosedTask(closedTarget)
      ? store.reopenClosed({ id: closedTarget.id, operator: task.operator, messageId: task.id })
      : null
    if (reopened) {
      store.mergeIntoTask({ fromId: task.id, intoId: reopened.id }) // 复活后在排队：本条并进去当补充（appended），本条落 superseded
      await (deps.sendDictatedReply || sendDictatedReply)({ config, store, from: task, into: reopened, deps })
      await say.flush({ config, store, task, reply, send: true, reason: 'reopened' })
      await ackWithEmoji()
      await deliverTo(reopened)
      await say.start({ config, store, task: reopened })
      queueShipAfter({ store, config, from: task, source: reopened, log })
      log(`重开被结掉的 ${reopened.id}（epoch=${reopened.epoch}）`)
      return result({ mergedInto: reopened.id, mode: 'reopened' })
    }
  }
  // 延续：并入原任务（追问并入上一条代答、补充并入在跑的改码单），本条落 superseded；本条的「收到」照发 reply。
  if (outcome.actionable || outcome.suspected) {
    const target = resolveMergeTarget({ task, store })
    const merged = target ? store.mergeIntoTask({ fromId: task.id, intoId: target.id }) : null
    if (merged) {
      // 他私聊指示里口述了回群的话：当场代他回在那条群消息下，不等执行器（lib/lark-dictated-reply，aven 12-09 TR-02342）
      await (deps.sendDictatedReply || sendDictatedReply)({ config, store, from: task, into: merged.into, deps })
      // 他私聊里对一张代答单下的指示并了进去（续起扣着的草稿道单）：他点了头，那张单之后以他的身份说（twinApproved）。
      if (task.fromPrincipal && isOnBehalfTask(merged.into) && !mayTwinSpeak(merged.into)) store.upsert(Object.assign(merged.into, twinApproved(merged.into)))
      // 并入在跑的那条：说清楚是等这轮跑完再带上补充跑一轮（跑完后由状态回写处 rerunAfterDone 换代重排），不是马上处理。
      // 固定句（「收到，这条等上一轮跑完一起处理」…）只给旧链路；前台写了就发它那句，没写就贴它挑的表情。
      // 结论已经答到它了（answered_before）：这句指过去就是下文，按 noted 那一行发（commit=conclude），出口结义务——不然 4 小时后催办「答应了没结论」。
      // 补充并进在跑的单：前台没写话也回一句（等这轮跑完一起弄），不只贴表情（aven 12-07）
      const flushed = await say.flush({ config, store, task, reply: (written && reply) || MERGED_ACK_REPLY[merged.mode] || reply, send: true, reason: `merged:${merged.mode}`, ...(merged.mode === 'answered_before' ? { phase: 'noted' } : {}) })
      const mergeAcked = written && !reply ? await ackWithEmoji() : null
      if (merged.mode === 'resumed' || merged.mode === 'reopened') await twinActAck({ flushed, acked: mergeAcked })
      log(`延续 ${target.id}（${merged.mode}）`)
      if (merged.mode === 'resumed' || merged.mode === 'reopened') {
        await deliverTo(merged.into)
        await say.start({ config, store, task: merged.into })
        // 负责人私信里把挂起的单续起来：群里被要过材料的人先告诉一声不用再补（aven 11-19）。
        if (merged.mode === 'resumed' && task.privateOrigin) await (deps.sendResumedAskerNotice || sendResumedAskerNotice)({ config, store, task: merged.into })
      }
      // 并进去的这句里说了「改完发 X」：发版单跟着接手的那张单走（原先只在新开单时建，并入的这条路没有，说了会发却没发）。
      queueShipAfter({ store, config, from: task, source: merged.into, log })
      return result({ mergedInto: target.id, mode: merged.mode })
    }
  }
  if (outcome.actionable) {
    // 开工回不回字、回什么只由前台写（reply）；并进了话题补充要不要列出几件也由它按 SAY_RULES 定，代码不拼话：
    // 12-07 加的代码兜底（「收到：<原文>；<补充>，改好在这里说」）在 12-08 TR-02342 把 Marlow 的客套当成第二件、推翻了前台「09:49 已回过、不回」的判断。
    const flushed = await say.flush({ config, store, task, reply, send: true })
    // 回执贴表情（OK = 接了、会去做），模型另写了要先说清的话就照发那句（上一行）。
    // 人问的是问题、交付的是答案（deliverable=answer）：不贴——问句底下一个 OK 读起来像「好的」、答非所问，答案本身就是回执
    //（aven 12-01 WEB多语言同步：molly 问「这个字段显示在哪里」，只收到一个 OK）。11-30「分身动手前至少先回个 OK」管的是要去做的事。
    const askedQuestion = cls?.deliverable === 'answer'
    // 接活改码开工那句发出去了：那句就是回执，不再贴 OK（aven 12-09 PR-02902，lark-outbound「接活改码：开工、做完、发完各回一句」）；前台没写话才退回贴表情。
    const startSaid = cls?.deliverable === 'change' && flushed?.usedReply
    const emojiAck = askedQuestion || startSaid ? null : await ackWithEmoji()
    const acked = askedQuestion ? null : emojiAck?.ok ? emojiAck : (await twinActAck({ flushed, acked: emojiAck })) || emojiAck
    if (acked) log(`回执贴表情 ${acked.emoji}：${acked.ok ? 'ok' : acked.reason || '没贴上'}`)
    await deliverTo(task)
    await say.start({ config, store, task })
    // 同一条里说了「改完 / 然后 发 X」（解读字段 command ship·after_change）：顺带入队一张发版单，等这单收口、做成了才发（aven 11-17 PR-02374）。
    queueShipAfter({ store, config, from: task, source: task, log })
    log(`${cls.decision}/${cls.confidence}${cls.deliverable ? `·${cls.deliverable}` : ''}，正式入队`)
    return result()
  }
  if (outcome.askBack) {
    const question = reply || task.result || ''
    const sent = await answerOrFollowUp({ reason: 'ask_back', kind: 'ask_back', text: question })
    // 追问没发出去：任务已挂 waiting_confirmation、人却没看到问题。记在任务上（askBackUndelivered），日志报出来；不假装问过。
    if (!sent.ok) store.upsert(Object.assign(task, { askBackUndelivered: { reason: sent.reason || 'unknown', at: new Date().toISOString() } }))
    if (sent.ok && latencyPath) appendLatency(selfReplyLatencyRecord({ task, kind: 'ask_back' }), { path: latencyPath })
    log(sent.ok ? `负责人的话拿不准，先追问（${sent.via}）：${question.slice(0, 60)}` : `追问没发出去（${sent.reason || 'unknown'}）：${question.slice(0, 60)}`)
    return result({ askBack: true, asked: sent.ok })
  }
  if (outcome.suspected) {
    await say.flush({ config, store, task, reply, send: Boolean(task.addressedToBot), reason: 'suspected' })
    const sent = await say.suspected({ config, store, task })
    log(`${cls.decision}/${cls.confidence} forMe=${cls.forMe}，疑似：已私信负责人${sent?.ok ? '' : '（没发出去）'}`)
    return result()
  }
  if (outcome.recordOnly) {
    await say.flush({ config, store, task, reply: null, send: false })
    if (quiet) await say.react({ task })
    else await say.noted({ config, store, task, reply })
    // 接着的是已收尾的 bug 表单：答复写回那条记录的备注（判归后端的顺带去掉前端），不等它、失败只记日志（lib/lark-bug-reply-note）。
    // 先于结挂起单判：挂起的不归这条，结掉之后它就成了已收尾，不能再被当成这里的目标。
    const bugNote = planBugReplyNote({ task, store, config })
    const closed = recordOnlyClosesParked({ task, store, config })
    log(`对接答复、前端不用动，记下了${closed ? `；接着的挂起单 ${closed.task.id} 由 ${closed.previousStatus} 结掉` : ''}`)
    if (bugNote) {
      Promise.resolve().then(() => (deps.noteBugReply || noteBugReply)({ config, store, note: bugNote }))
        .then((done) => log(done?.ok ? `答复已写回 bug 单 ${bugNote.targetId} 的备注${done.handedTo?.length ? `，负责RD 转 ${done.handedTo.map((p) => p.name || p.id).join('、')}` : ''}` : `答复没写回 bug 单 ${bugNote.targetId}：${done?.reason || 'unknown'}`))
        .catch((error) => console.warn(`[lark-gateway] 分类落地 ${task.id}：答复写回 bug 单 ${bugNote.targetId} 出错（不影响群回话）：${String(error?.message || error).slice(0, 120)}`))
    }
    return result({ recordOnly: true, ...(closed ? { anchorClosed: true } : {}) })
  }
  // ignore
  if (isPrivateInstruction(task)) {
    // 负责人私聊指示判「不做」：他说怎么回群就回群（reply），再私信他一句记下了。
    // 锚点任务还在活动态（在跑 / 排队 / 挂起 / 没做成）→ 一并结掉（externalResolution，换代挡掉迟到回写；worker 轮询到换代就中止）：
    // 11-03 静态 review R3——对在跑的锚点私信「不做，这是后端的」原先只建指示任务，锚点照跑到 done 再回群，群里先「不归我们」后「改好了」。
    // 只有明确拒绝才结（见 privateInstructionDeclines）；寒暄不动锚点，私信说一句它照常在做。
    const anchor = task.privateOrigin.anchorId ? store.get(task.privateOrigin.anchorId) : null
    const active = Boolean(anchor) && isControlActiveStatus(anchor.status)
    // 锚点挂着在等他（草稿道扣下的代答 / 等确认，aven 12-01 Nora：「回复她说 我是 aven 的分身，试跑中」被当成「照常在做」没回）：
    // 它自己不会再给结论，他说怎么回就照回，回了这张单就算他答过、结掉；只有在飞的（排队 / 在跑）才不插话，等它自己的结论。
    const parked = active && isParked(anchor.status)
    const declines = privateInstructionDeclines({ task })
    const relays = Boolean(reply) && !isPrincipalAckOnly(task) && (!active || parked || declines)
    const operator = task.privateOrigin.senderOpenId || task.operator || null
    const closed = active && (declines || (parked && relays))
      ? store.closeAsExternallyResolved({ id: anchor.id, operator, messageId: task.id, closureReason: declines ? 'no_longer_needed' : 'completed_elsewhere' })
      : null
    // 回群跟同一份原话判定走：原话是拒绝 → 回那句礼貌拒绝；寒暄 → 不回；锚点还在跑又没结掉 → 不回（它自己会给结论，
    // 先回一句拒绝再来「改好了」自相矛盾，fix14 留的口子）；其余（锚点已了结 / 挂着等他、他说怎么回）照旧回。
    const relayed = relays ? await say.noted({ config, store, task: principalRelayOf(task), reply }) : null
    // 他让对挂着的那条贴个表情（「回个点赞」，分类器挑了 emoji、没写话）：贴在那条原消息上，用谁的账号贴照去向表（aven 12-01：原来回「照常在做」什么都没贴）。
    const reacted = !relays && parked && emoji && !reply && anchor?.messageId
      ? await say.react({ task: { ...principalRelayOf(task), messageId: anchor.messageId } })
      : null
    const reactClosed = reacted?.ok && !closed ? store.closeAsExternallyResolved({ id: anchor.id, operator, messageId: task.id, closureReason: 'completed_elsewhere' }) : null
    const head = task.privateOrigin.anchorHead
    // 结掉的那张单在原会话里还欠提问人一句、他这句又没给回过去的话（分类结果没有 reply / 上面那句没发成，义务还开着）：这条私信里问他要回什么，
    // 不替他编一句发出去（lib/lark-close-say，和终端 lark-bot close 同一口径；aven 11-28）。带了这一问的整条原样发（固定格式，不过改写）。
    const owed = closed && declines ? closeOwesAsk({ task: closed.task, config }) : null
    const text = reacted ? (reacted.ok ? `给「${head}」那条贴了表情。` : `「${head}」那条表情没贴上：${reacted.reason || '原因不明'}。`)
      : relays && parked && !declines ? (relayed?.ok === false ? `「${head}」那句没发出去：${relayed.reason || '原因不明'}。` : `按你说的回了「${head}」那条。`)
      : active && !declines ? `好，「${head}」那条照常在做，没动它。` : `记下了，「${head}」这条不用动手${closed ? '；原来在跑的那条也关掉了，不再回群结论' : ''}。${owed ? `\n${owed}` : ''}`
    await say.principal({ config, store, text, taskId: task.id, kind: 'ignored_after_ack', ...(owed ? { voiced: true } : {}) })
    log(`负责人指示：不处理${closed || reactClosed ? `，锚点 ${anchor.id} 由 ${(closed || reactClosed).previousStatus} 结掉` : ''}`)
    return result({ ignored: true, ...(closed ? { anchorClosed: anchor.id } : {}) })
  }
  // 回复 bot 消息、没 @ 它，分类器判不是对机器人说的（ignore 且 reply=null，见 lib/lark-classify-prompt addressedBlock）：人在 bot 卡片下的话题里
  // 跟同事说话，不插话、不私信负责人（11-04 livesite 回放：aven「cc @Desmond」被回「收到，记下了」）；「收到」已经按固定句发出去的照旧私信一句。
  // 回复 bot 消息没 @ 它、判不用处理的，分类器写了 reply 也不回（11-04 b3 ep-1031-f8065f：aven 在 bot 卡片话题里发半句「如果不方便补信息,」，
  // 分类器判 ignore 却写了「这句好像没发完…」，原先只认 reply=null 才静默，这句发进了群）。没 @ 的话 bot 只在有事可做时出声。
  if (task.addressedToBot && isReplyWithoutAt(task)) {
    await say.flush({ config, store, task, reply: null, send: false })
    if (task.ackedInGroup) await say.ignoredAfterAck({ config, store, task })
    log(saidToOthers(task, cls) ? '回复 bot 消息没 @ 它、不是对机器人说的，静默' : '回复 bot 消息没 @ 它、判不用处理，静默')
    return result({ ignored: true })
  }
  if (task.addressedToBot) {
    await say.flush({ config, store, task, reply: null, send: false })
    // 纯寒暄（cls.social，aven 11-17：「发现你真的很棒啊」「今天也是元气满满的一天」）贴表情不回字；贴不上再回那句。
    // 负责人私聊指示走不到这里（上面 isPrivateInstruction 那段已经 return），原来这里再判一遍 privateOrigin 是死条件，11-21 删。
    // 分身替负责人接的单（aven 11-28）：只有模型明确挑了表情才贴（知会 / 寒暄）；没写话也没挑表情 = 这条要他本人回，
    // 不许从他的账号贴兜底的赞（11-28 回放考试：108 条里 17 条这样判，如「部署 test 吧」「今晚还来得及上线吗」，原来会贴一个赞、他本人收不到私信）。
    const twin = isOnBehalfTask(task)
    const mayReact = twin ? Boolean(emoji) && !reply : cls?.social === true || quiet
    const reacted = mayReact && (await say.react({ task })).ok
    if (!reacted && !frontQuiet) await say.noted({ config, store, task, reply })
    // 分身没接、群里也没出声（没贴表情、没回字）：一律私信他一句——这条本来是找他的，得让他知道。
    const twinSilent = twin && !reply && !reacted
    // 转他本人定的（工作单 handler=principal，§1 拍板的事）：接话那句照常从他账号回（aven 12-09 R1），再私信他说要他定什么；
    // 不先从他的账号贴个 OK（aven 12-01「直接私信我说要我定什么，不要无脑贴个 OK」）。要动手的单开工前回一声（ack，aven 11-30）不在这里，照旧。
    const twinDecide = twin && !twinSilent && workOrderOf(task)?.handler === 'principal'
    const handBack = twinSilent ? { reason: `这条是找你的，分身没接${cls?.reason ? `：${cls.reason}` : ''}` } : twinDecide ? { reason: `${reply ? '接话已从你的账号回了，' : ''}这件要你定${cls?.reason ? `：${cls.reason}` : ''}` } : {}
    if ((!reacted || twinDecide) && (cls?.forMe !== true || twinSilent || twinDecide) && !task.fromPrincipal) await say.ignoredAfterAck({ config, store, task, ...handBack })
    log(reacted ? (quiet && cls?.social !== true ? '@ 了机器人、判只贴表情不回字，贴了表情' : '@ 了机器人的纯寒暄，贴了表情') : frontQuiet ? '@ 了机器人、前台判不用回字，表情没贴上' : '@ 了机器人但判不用处理，已回一句')
    return result({ ignored: true })
  }
  await say.flush({ config, store, task, reply: null, send: false })
  if (task.ackedInGroup) await say.ignoredAfterAck({ config, store, task })
  log('判不用处理，静默')
  return result({ ignored: true })
}
