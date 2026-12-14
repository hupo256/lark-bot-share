/**
 * 任务的人话出口（改写自 livesite lark-repo-delivery，去 webhook / profile / 台账；对话层 11-01）。
 * 出口只有两条：群里回复原消息（结论、收到、记下了、要材料、放行的草稿）；负责人（config.notifyOpenId）私信（扣下的草稿、
 * 没做成、疑似、判错了、答应了没结论）。发送全部走 lib/lark-group-exit.mjs。
 * 说什么（11-21，plan-fast-accurate-cheap 第 5 节）：执行器在结果里按 aven 口吻写好 say（text 群里那句、principal 给负责人那句），这里原样交出口（voiced，
 * 出口只做结构检查、不改写）；没写 say 的（旧任务 / 凭据没过被收回 / 没交）把结构化结果拼成事实草稿交出口改写（lib/lark-human-text factsDraft）。
 * 约定格式（部署复测结论、扣下的草稿、口令类私信）照旧在 lib/lark-human-text.mjs。
 * 数据源是结构化结果 task.outcome（normalizeOutcome 过的）；旧任务没有 outcome 时从 result 文本里抠（humanizeLegacyResult）。
 * 回复义务（lib/lark-reply-obligation.mjs）：许诺 / 下文 / 扣下的草稿都由出口按阶段表 commit 列记；这里只登记欠账 noteOwed；巡检查结在 lib/lark-obligation-patrol.mjs。
 * aven 自己私信发起的任务（chatId 是 ou_）：「群」就是他的私信，不扣草稿、不另发一条私信；运维 / 没做成的文案直接发到私信。
 * 哪类任务在哪个状态发到哪、能用哪些形式（扣不扣草稿、另不另私信、细节文档、对接文档、联调阻塞、@ 要材料）查 lib/lark-outbound-routes.mjs 的去向表。
 */

import { deliverApiBlocker } from './lark-api-blocker.mjs'
import { deliverApiDoc } from './lark-api-doc.mjs'
import { apiDocEvidenceGap } from './lark-api-doc-shape.mjs'
import { withDutyNote } from './lark-duty-delivery.mjs'
import { withChangeShipLine } from './lark-ship-ready.mjs'
import { askBlockersOf, buildBlockedAskText, extractLegacyBlockers } from './lark-blocked-ask.mjs'
import { publishMarkdownDoc } from './lark-docs.mjs'
import { deliverEnvDownAsk } from './lark-env-down-post.mjs'
import { isPrincipal } from './lark-grants.mjs'
import { requestItemsOf, uncoveredItems } from './lark-request-items.mjs'
import { bugRoundAskOf, isFrontDeskLine, replyKeyFor, sendPrincipalNote, sendReply, sendThreadImages } from './lark-group-exit.mjs'
import {
  chatLabel, factsDraft, headline, humanizeLegacyResult, withDocLink, sayAck, sayDoneAnswerPrincipal, sayDoneChangePrincipal,
  sayContractConflict, sayFailedPrincipal, sayHeldDraft, sayHeldFailed, sayHeldReleased, sayHeldStale, sayIgnoredAfterAck, sayMissingSpeak, sayNoted, sayOps,
  sayOwnItemsPrincipal, sayResumedPrincipal, sayRetestResult, saySuspected, trimPunct,
} from './lark-human-text.mjs'
import { FORM_PHASES, deliverableExitOf, intakeReplyTargetFor, isBugTableTask, isDmOriginTask, isOnBehalfTask, isOwnDmTask, originExitOf, outboundRouteFor, twinApproved } from './lark-outbound-routes.mjs'
import { loadOutboundPhrases, outboundRuleGap } from './lark-outbound-rules.mjs'
import { mentionOf, mergedAskersOf, resolveAskTargets, resolveFollowUps, waitsFrom, waitsOf } from './lark-people.mjs'
import { clearHeldDraft, getObligation, heldDraftFor, noteOwed, obligationIdFor, settleAddressed } from './lark-reply-obligation.mjs'
import { unbackedClaimOf } from './lark-report-render.mjs'
import { replyRoundOf, roundAskOf } from './lark-round-ask.mjs'
import { placeDocLink } from './lark-voice.mjs'
import { deliverableOf, isConcluded, isParked } from './lark-task-status.mjs'
import { publishTaskSubjectEvents } from './lark-subject-events.mjs'
import { workOrderOf } from './lark-work-order.mjs'

// 交付物（lib/lark-task-status deliverableOf，唯一一份）照旧从这里转出。
export { deliverableOf }
const isAnswerLike = (task) => ['answer', 'verification'].includes(deliverableOf(task))
// 任务类型的判定（bug 表 / 私信形态）在去向表那边，这里照旧转出给别处用。
export { isBugTableTask, isDmOriginTask }
const isDmOrigin = isDmOriginTask

// 去向表里「只私信负责人」、原会话出口又关着的格子（现在是 bug 表任务的没做成 / 卡住；aven 11-13「BUG 的处理工作流尽量静默处理，
// 频繁发群消息会很吵」，群里一条不发由 lib/lark-group-exit 兜底拦）：没做成 / 卡住要材料要人出手，私信负责人一句，别的不说。
const deliverPrincipalOnly = async ({ config, store, task, status, outcome, where, deps }) => {
  // 执行器写了给他的那句（say.principal）就发它（voiced，原样）；没写照旧拼草稿交出口改写。
  const said = outcome?.say?.principal || null
  if (status === 'failed') {
    const sent = await principalNote({ config, store, task, text: said || sayFailedPrincipal({ task, chatLabel: where, outcome, probablyDone: isProbablyDone(task, outcome) }), kind: 'failed', voiced: Boolean(said), deps })
    return { ok: sent.ok, messageId: sent.messageId, reason: sent.reason, ...(sent.gated ? { gated: true } : {}) }
  }
  if (isParked(status)) {
    const sent = await principalNote({ config, store, task, text: said || sayHeldDraft({ task, chatLabel: where, status, outcome, ackText: null, draft: '' }), kind: status === 'blocked' ? 'blocked' : 'waiting', voiced: Boolean(said), deps })
    return { ok: sent.ok, messageId: sent.messageId, reason: sent.reason, ...(sent.gated ? { gated: true } : {}) }
  }
  return { ok: true, messageId: null, reason: null, silent: true }
}
// 真出结论的终态（isConcluded）：并入人的「补充也一起处理了」与 mergedNotified 只在 done / no_change_needed 做（代答类 blocked / failed 也发群，但不是结论；fix10 review）。
// 幂等键短码（§4.2）：同一任务同一代次同一种结论只发一次。
const STATUS_CODE = { done: 'done', failed: 'fail', no_change_needed: 'noop', blocked: 'blk', waiting_confirmation: 'wait' }

// 旧任务（没有 outcome）：从 result 文本抠出摘要 / 下一步 / 待补充，形状对齐 normalizeOutcome。
export const legacyOutcome = (task) => {
  const lines = humanizeLegacyResult(task?.result)
  const take = (prefix) => {
    const index = lines.findIndex((line) => line.startsWith(prefix))
    return index < 0 ? null : lines.splice(index, 1)[0].slice(prefix.length).trim()
  }
  const blockers = extractLegacyBlockers(task?.result)
  take('待补充：')
  const nextStep = take('下一步：')
  return {
    kind: 'ai', summary: lines.join('\n') || null, nextStep, blockers, report: null, groupReply: null, detailDoc: null, followUps: null,
    changedFiles: Array.isArray(task?.changedFiles) ? task.changedFiles : null, owner: task?.owner || null, speak: null, text: task?.result || null,
  }
}
const outcomeOf = (task) => task?.outcome || legacyOutcome(task)
export const labelOf = (task, config, deps) => chatLabel(task, { chatNames: deps.chatNames || config.chatNames || {} })
const firstLine = (text) => trimPunct(String(text || '').split('\n').find((line) => line.trim()) || '')
// 有完成旁证（worker 自愈环：结果文件丢了但有新提交）：不说「没做成」，说「可能做成了但没拿到结果」。
const isProbablyDone = (task, outcome) => /活可能已经干成|可能做成了/.test(String(outcome?.text || task?.result || ''))

// 群里怎么说只看工作单的 speak（aven 12-08 判断标准收口，lib/lark-work-order）：执行器这轮写的 speak > 前台工作单上的 speak。纯函数。
export const speakOf = (task) => task?.outcome?.speak || workOrderOf(task)?.speak || null
// 执行器交的结果（kind=ai）缺了 speak 不发群、私信 aven（不拿 report 顶上）；bot 自己拼的结论（运维 / worker 失败 / 部署复测的固定格式）不在此列。纯函数。
const speakRequired = (task) => task?.outcome?.kind === 'ai' && !task?.deployRetest
// 工作单冲突的单停下了，群里一句不发（含续跑回话 / bug 单回话 / 要材料）。
const speaksInGroup = (task) => !task?.outcome?.contractConflict && (['reply', 'report'].includes(speakOf(task)) || (!speakOf(task) && !speakRequired(task)))

// 本轮是别人一句话续起来的（task.roundAsk，lib/lark-round-ask）：改码单的 groupReply 就是给他的回话，单独回到他那条消息下、@ 他，
// 不看本单做没做完（回答一句话不依赖提交；11-17 PR-02418：Toby 问「前端的 biz_type 有枚举吗」，答案只在分析里，群里只发了阻塞清单）。
// 代答 / 实测本来就回 report / groupReply，不走这里；没做成（failed）的照旧扣成草稿给负责人看。返回 { ask, text } 或 null。
export const roundAnswerOf = ({ task, status }) => {
  const outcome = task?.outcome || null
  const ask = roundAskOf(task)
  const said = String(outcome?.say?.text || '').trim()
  const text = said || String(outcome?.groupReply || '').trim()
  if (!ask || !text || !speaksInGroup(task) || isAnswerLike(task) || status === 'failed' || twinUnbackedOf(task)) return null
  return { ask, text, voiced: Boolean(said) }
}

// 代 aven 发的单（isOnBehalfTask）结论里还有没核到的（lib/lark-report-render unbackedClaimOf：say 被收回 / 断言没写依据 / 条目没凭据）：
// 这句从他的账号发出去对方就当成他本人说的，不原样发——扣成草稿私信他，回「就这样回」/「发」才发（11-28 全链路回放「提示 1」）。
// 选扣草稿、不回「我核一下」：不产生新的许诺，不用谁去兑现。只看结构字段；bot 自己的单不走这里。返回理由或 null。纯函数。
export const twinUnbackedOf = (task) => (isOnBehalfTask(task) ? unbackedClaimOf(task?.outcome) : null)

// 执行器写好的群里那句（outcome.say.text）这一轮用在哪：本轮续跑那句的回话（roundAnswerOf）> 改码单停下来时找人要东西（blocked_ask）> 结论。纯函数。
export const sayUseOf = ({ task, status }) => {
  if (!task?.outcome?.say?.text) return null
  if (roundAnswerOf({ task, status })?.voiced) return 'round'
  return deliverableOf(task) === 'change' && isParked(status) ? 'ask' : 'conclusion'
}

// 回的是他那句话：那条消息自己的回复义务一并结掉（出口 noteAnswer 按 answerFor 补；续跑并进来的那条不在 answerFor 里，原来一直停在「答应了没结论」）。
const sendRoundAnswer = ({ config, store, task, answer, deps }) => {
  const { ask, text, voiced } = answer
  const asker = [mentionOf(ask.operator, { task, config, name: ask.operatorName || '' })].filter(Boolean)
  const target = { ...task, replyTarget: { messageId: ask.messageId, inThread: ask.inThread }, operator: ask.operator || task.operator, answerFor: [...new Set([...(task.answerFor || []), ask.messageId])] }
  return sendReply({ config, store, task: target, phase: 'round_answer', text, mentions: asker, idempotencyKey: replyKeyFor(task, 'ra'), voiced, deps })
}

// bug 表的单群里静默，只有一种回话（去向表 BUG_ROUND_PHASE，aven 11-28）：这一轮是群里某个人一句话续起来的、bot 对那句话回过字许了下文
//（出口 bugRoundAskOf）——结论照常只写表，另回一两句到那句话下面。11-25 PR-02374 BUG-8444：Lena 问「之前是咋样的」，bot 回「之前有没有缓存我翻下代码」，
// 这句并进 bug 单；执行器写好了给她的那句（say.text），结论却只写了表（这一格哪都不发，下面直接返回了），10 分钟后 aven 自己接的话。
// 那句话：执行器写好的（say.text，原样发）> groupReply > 代答的 answer（后两种交出口按回话改写）。没做成（failed）的不回；执行侧判无事可说的不回。
export const bugRoundAnswerOf = ({ task, status, ask }) => {
  const outcome = task?.outcome || null
  if (!ask || !outcome || !speaksInGroup(task) || status === 'failed') return null
  const said = String(outcome.say?.text || '').trim()
  const text = said || String(outcome.groupReply || outcome.report?.answer || '').trim()
  return text ? { ask, text, voiced: Boolean(said) } : null
}
const sendBugRoundAnswer = async ({ config, store, task, status, deps }) => {
  const ask = isBugTableTask(task) ? (deps.bugRoundAskOf || bugRoundAskOf)(task) : null
  if (!ask) return null
  const answer = bugRoundAnswerOf({ task, status, ask })
  if (!answer) {
    console.log(`[lark-gateway] ${task.id} 这一轮是 ${ask.operatorName || ask.operator || '群里的人'} 一句话续起来的、群里回过字，但这次没有给他的回话（${status}），群里没下文`)
    return null
  }
  const sent = await sendRoundAnswer({ config, store, task, answer, deps })
  if (!sent.ok) console.warn(`[lark-gateway] ${task.id} bug 单这一轮的回话没发出去：${sent.reason}`)
  return sent
}

// 这次的回答发不发群（§4.3）。纯函数，返回 { mode: post | hold | none, reason }。
// 只按工作单的 speak（speakOf，aven 12-08 判断标准收口；不再从 say.text 空不空推断，12-08「群里不回」：执行器写「这次先不回」、text=null，旧代码拿 report 拼了一段照发）：
//   · 执行器报了工作单冲突（contractConflict）→ none（deliverOutcome 私信 aven 冲突在哪）；
//   · silent → none；draft → hold（先给 aven 看，不看去向表 hold 列）；
//   · 执行器的结果没写 speak → none + missingSpeak（私信 aven 一句，不拿 report 顶）；bot 自己拼的结论（speakRequired=false）按下面的老规矩；
//   · reply / report：answer / verification 写了回复 → post（不看 status，回答不依赖提交）；done / no_change_needed → post（没写群回复的由调用方按「没写群回复」处理）；
//     change 类其它终态写了回复 → hold（没做成的事不能当结论发出去，草稿私信负责人，回「就这样回」再发）；其它终态没写回复 → none（阻塞要材料另有出口 blocked_ask）；
//   · 本轮续跑那句话的回话（roundAnswerOf）不算这里的回复：它单独回到那条消息下，不扣草稿；有那句回话、又没有汇报（report）/ 结论用的 say：
//     done / no_change_needed 不再另发一条结论——一轮群里只回一条（aven 11-25 PR-02679）；
//   · 代 aven 发的单结论里有没核到的（twinUnbackedOf）→ hold，done 也扣、不看去向表 hold 列；停下来找人要东西的那句一样扣，带 unbacked 理由。
export const decideGroupReply = ({ task, status }) => {
  const outcome = task?.outcome || null
  if (outcome?.contractConflict) return { mode: 'none', reason: `工作单的 ${outcome.contractConflict.field} 不对，执行器停下了`, conflict: outcome.contractConflict }
  const speak = speakOf(task)
  if (speak === 'silent') return { mode: 'none', reason: '执行侧判群里不发' }
  const base = groupReplyBase({ task, status, outcome })
  if (!speak && speakRequired(task)) return base.mode === 'none' ? base : { mode: 'none', reason: '执行器没写群里怎么说（speak），这轮没往群里发', missingSpeak: true }
  if (speak === 'draft') return { mode: 'hold', reason: '执行侧判这句先给你看', draft: true }
  const unbacked = twinUnbackedOf(task)
  if (!unbacked || (base.mode === 'none' && !outcome?.say?.text)) return base
  return { mode: 'hold', reason: `代你发的话里有没核到的（${unbacked}），先给你看`, unbacked }
}
const groupReplyBase = ({ task, status, outcome }) => {
  const roundAnswer = roundAnswerOf({ task, status })
  const hasReply = Boolean(outcome?.report || sayUseOf({ task, status }) === 'conclusion' || (outcome?.groupReply && !roundAnswer))
  if (isAnswerLike(task) && hasReply) return { mode: 'post', reason: null }
  if (roundAnswer && !hasReply) return { mode: 'none', reason: null }
  if (status === 'done' || status === 'no_change_needed') return { mode: 'post', reason: null }
  if (!hasReply) return { mode: 'none', reason: null }
  const why = outcome.change?.committed === false && outcome.change.gate ? `改动没提交（${outcome.change.gate || '?'}：${outcome.change.reason || ''}）` : `任务没做成（${status}）`
  return { mode: 'hold', reason: `${why}，回答先给你看` }
}

// 群里那段：执行器写了 say 就是它那句（voiced，原样发）；部署后复测是他定过的格式（sayRetestResult）；其余（没写 say）拼事实草稿交出口改写。
// 代答 / 实测这一轮是别人一句话续起来的（replyRoundOf：「這個好了」「部署了」，不是要汇报）：草稿只用一两句（groupReply，没写就用 answer），
// 不列条目、不附文档——条目和细节文档是给负责人的，链接进他的私信（aven 11-19 PR-02766）。
const replyOutcomeOf = (outcome) => ({ groupReply: String(outcome?.groupReply || outcome?.report?.answer || '').trim() || null })
// 细节文档的链接不拼进这段：发群时交给出口（sendReply docUrl）；扣下的草稿末行「详细见：」（withDocLink）。
// @ 谁不拼进正文：mentions 交给出口，正文没点到名的出口补在行首（renderMentions）。
// 代答单没凭据扣下的（unbacked）：草稿就是执行器写的那句（含停下来找人要东西的那句），给他看的是会从他账号发出去的原文。
const composeGroupText = ({ task, status, outcome, mentions, unbacked = null }) => {
  if (task.deployRetest) return { text: sayRetestResult({ task, outcome }), voiced: false }
  if (sayUseOf({ task, status }) === 'conclusion' || (unbacked && outcome.say?.text)) return { text: outcome.say.text, voiced: true }
  // speak=reply：群里那句就是执行器写的 say.text，没写就是没写（出口按「没写群回复」扣），不拿 report / 摘要拼一段顶上（12-08「群里不回」）。
  if (speakOf(task) === 'reply') return { text: '', voiced: false }
  if (isAnswerLike(task)) return { text: factsDraft({ outcome: replyRoundOf(task) ? replyOutcomeOf(outcome) : outcome, mentions }), voiced: false }
  return { text: factsDraft({ outcome, mentions, lead: isConcluded(status) ? outcome.summary : null }), voiced: false }
}

// 这一轮要按规则文件的固定话术发（对接文档那句 / 联调阻塞首行）却抽不出来：返回缺哪节，否则 null。
const outboundGapFor = ({ outcome, route, deps }) => {
  const need = { apiDoc: Boolean(outcome.apiDoc?.ask) && Boolean(route.apiDoc), apiBlocker: Boolean(outcome.apiBlocker) && Boolean(route.apiBlocker) }
  return need.apiDoc || need.apiBlocker ? outboundRuleGap((deps.outboundPhrases || loadOutboundPhrases)(), need) : null
}

// 这一轮真在拿对接档向后端要东西（有 ask），文档里却有没证据的条目：返回一句理由，否则 null（aven 11-17）。
// 只在有 ask 时查：文档只是更新一版、不问人时不拦。
// 到这一步执行器已经续会话补过一次（lib/lark-api-doc-pass）仍不过：私信负责人只说缺什么，不带给执行器的命令。
const apiDocEvidenceGapFor = ({ outcome, route }) =>
  Boolean(outcome.apiDoc?.ask) && Boolean(route.apiDoc) ? apiDocEvidenceGap(outcome.apiDoc.markdown, { forExecutor: false }) : null

export const principalNote = ({ config, store, task, text, kind, voiced = false, held = null, deps }) => sendPrincipalNote({ config, store, text, taskId: task.id, kind, idempotencyKey: replyKeyFor(task, `pn-${kind.slice(0, 2)}`), voiced, held, deps })

// 任务结束：群里一段（按 decideGroupReply）+ 阻塞要材料 + 回复义务 + 负责人私信。返回 { ok, messageId, reason }，ok = 主交付发出去了
//（群里发了 / 扣下并私信了 / 只私信的发了）。
// 交付成功之后发这单的结构事件（lib/lark-subject-events：自己的改码单交付 own_task、部署复测已生效 deploy，aven 12-09）：
// 等这件事的在等单（按事项认的）等到了，开下文单回原话题。先交付、后发事件——原话题里我们自己的结论先落地；回执重试时 ref 相同、只记一笔。
export const deliverOutcome = async (args) => {
  const result = await deliverTaskOutcome(args)
  if (result?.ok) await (args.deps?.publishTaskSubjectEvents || publishTaskSubjectEvents)({ config: args.config || {}, store: args.store, task: args.task, status: args.status })
  return result
}

const deliverTaskOutcome = async ({ config = {}, store, task, status, deps = {} }) => {
  const outcome = outcomeOf(task)
  const where = labelOf(task, config, deps)
  const dm = isDmOrigin(task)
  const deliverable = deliverableOf(task)
  // 按交付物定去向的（去向表 deliverableExitOf）：日报 / 分身旁观打分 worker 自己私发了，出口不说话；运维结果只私信负责人（下面）。
  const byDeliverable = deliverableExitOf(deliverable)
  if (byDeliverable === 'silent') return { ok: true, messageId: null, reason: null }
  // 去向表：这一格哪都不发（bug 表做完 / 不用改）→ 不说话；只私信负责人且原会话出口关着（bug 表没做成 / 卡住）→ 私信一句。
  // 只私信、原会话就是负责人私信的（部署复测）照常往下走，出口 sendReply 保证落在私信。
  const route = outboundRouteFor(task, status)
  if (!route) {
    const reason = `状态 ${status} 不在消息去向表（lib/lark-outbound-routes.mjs），拒发`
    console.error(`[lark-gateway] ${task?.id || '?'}：${reason}`)
    return { ok: false, messageId: null, reason }
  }
  // 执行器报工作单冲突（contractConflict，aven 12-08）：任务已停下（blocked），群里一句不发（bug 单的回话 / 环境报错 @ 后端也不发，所以放在去向表那几格之前），私信 aven 哪一项不对、为什么；冲突记在 outcome 上（分叉计数用）。
  if (outcome.contractConflict) {
    console.log(`[lark-gateway] ${task.id} 工作单冲突（分叉）：${outcome.contractConflict.field}：${outcome.contractConflict.why}`)
    const sent = await principalNote({ config, store, task, text: sayContractConflict({ task, chatLabel: where, conflict: outcome.contractConflict }), kind: 'blocked', deps })
    return { ok: sent.ok, messageId: sent.messageId, reason: sent.reason, conflict: true, ...(sent.gated ? { gated: true } : {}) }
  }
  // 环境接口报错（部署复测 / bug 自测闸，结论带 envDown）：另回群 @ 后端、登记在等；之前说过、这轮跑通了在那条话题里说已解决（lib/lark-env-down-post，aven 11-30）。
  // bug 单「群里静默」在这件事上例外，所以放在去向表那一格之前；私信那条照旧。
  const envDownAsk = task.deployRetest || isBugTableTask(task) ? await (deps.deliverEnvDownAsk || deliverEnvDownAsk)({ config, store, task, outcome, status, deps: deps.envDownDeps || {} }) : null
  // bug 单这一轮欠群里那句话的回话先回（见 sendBugRoundAnswer）；发没发成都不改这一格原来的交付结果（写表 / 私信照旧）。
  const bugRound = await sendBugRoundAnswer({ config, store, task, status, deps })
  if (route.to === 'none') return { ok: true, messageId: null, reason: null, ...(bugRound?.ok ? { roundAnswered: true } : { silent: true }) }
  if (route.to === 'principal' && originExitOf(task) === 'closed') return deliverPrincipalOnly({ config, store, task, status, outcome, where, deps })
  if (byDeliverable === 'principal') {
    const sent = await principalNote({ config, store, task, text: sayOps({ text: outcome.text || outcome.summary || '', failed: status === 'failed' }), kind: 'ops', deps })
    return { ok: sent.ok, messageId: sent.messageId, reason: sent.reason, ...(sent.gated ? { gated: true } : {}) }
  }
  // 发群形式的固定话术只有一份（~/.ai-rules/rules/lark-outbound.md，lib/lark-outbound-rules，aven 11-14）。规则缺失不拿旧口径硬发：
  // 这一轮群里一条不发，私信负责人停在哪（与解冲突规则缺失同一口径，lib/lark-ship-run）。
  // 对接档每条问题都要有当天重放的证据（aven 11-17）：没有就同样扣下整轮——手写的清单和实际逻辑对不上，发出去是在浪费后端。
  const ruleGap = outboundGapFor({ outcome, route, deps })
  const evidenceGap = ruleGap ? null : apiDocEvidenceGapFor({ outcome, route })
  if (ruleGap || evidenceGap) {
    const reason = ruleGap ? `规则缺失：${ruleGap}` : evidenceGap
    const note = sayHeldDraft({ task, chatLabel: where, status: 'blocked', outcome: { blockers: [reason, ruleGap ? '这一轮没往群里发，规则补好后再让我接着做' : '对接档是手写的，续会话补跑 api-evidence 也没补上，这一轮群里一条没发（结论和对接档都扣着）'] }, draft: '' })
    const sent = await principalNote({ config, store, task, text: note, kind: 'blocked', deps })
    return { ok: sent.ok, messageId: sent.messageId, reason, ...(sent.gated ? { gated: true } : {}), ...(ruleGap ? { ruleMissing: true } : { evidenceMissing: true }) }
  }
  const decision = decideGroupReply({ task, status })
  // 扣不扣草稿看去向表（hold）：私信发起的「群」就是他的私信，没有扣草稿这回事。代答单没凭据的（unbacked）不看这列，照扣。
  const mode = decision.mode === 'hold' && !route.hold && !decision.unbacked && !decision.draft ? 'post' : decision.mode
  let docUrl = null
  let docMs = null
  let text = ''
  let voiced = false // text 是执行器按 aven 口吻写好的那句（outcome.say.text）：出口原样发
  // @ 谁一律问 lib/lark-people（名字 → open_id 的来源顺序、角色括注、认不出不猜都在那边）；认不出的名字留在正文里，这里只记一行日志。
  const people = { task, config, lookup: deps.nameLookup }
  const logUnresolved = (what, names) => names.length && console.log(`[lark-gateway] ${task.id} ${what}里这些名字没认出是谁，没 @：${names.join('、')}`)
  // 待跟进的 @ 只在做成时才有意义（群里每人一行）。不用改（no_change_needed）也算做成：对接答复逐项复测后归别人跟的照样每人一行（11-04 b3）。
  // 负责人本人不 @（他看私信；11-03 livesite 回放 10-30：结论里「找 aven」把群里 @ 了 aven 讲内部限制，扰民）；
  // 他的事项改进给他的私信（ownItems），不能丢（fix10 review）。他私信发起的「群」就是私信，照常列。
  const followed = isConcluded(status) ? await resolveFollowUps({ followUps: outcome.followUps || [], ...people }) : { mentions: [], unresolved: [] }
  logUnresolved('待跟进', followed.unresolved)
  // 负责人的事项不在原会话 @ 他、改私信他：他自己私信发起的单除外（就在跟他说）。分身代答的私聊（别人私聊他）照群里算——这句从他的账号发，@ 他自己就成了笑话（11-28 批 2 合并时补）。
  const isOwn = (m) => !isOwnDmTask(task) && isPrincipal(config, m.openId)
  const followUpMentions = followed.mentions.filter((m) => !isOwn(m))
  const ownItems = followed.mentions.filter(isOwn).flatMap((m) => m.items)
  // 代答 / 实测：只 @ 要动手的（没写事项的不 @），行首 @ 提问人（11-03 livesite 回放 wrong_target；回复的那条消息的发送人不是负责人、
  // 也不在要 @ 的待跟进里）。改码类照旧。
  const mentions = isAnswerLike(task) ? followUpMentions.filter((m) => m.items.length) : followUpMentions
  const asker = isAnswerLike(task) && !dm && !mentions.some((m) => m.openId === task.operator) ? mentionOf(task.operator, { task, config }) : null
  const merged = dm || !isConcluded(status) ? [] : mergedAskersOf({ task, store, config, exclude: [...mentions, asker] })
  const replyMentions = [...(asker ? [asker] : []), ...mentions, ...merged]
  // 在等谁（task.waits，lib/lark-people）：这一代群里 @ 了谁、等他做什么，边发边攒，函数末尾整份写一次。
  const waits = []
  // 只算真 @ 到了的（出口返回 mentioned：私聊里不 @ 人，没 @ 到的不算在等他）。
  const reached = (mentions, sentTo) => (Array.isArray(sentTo?.mentioned) ? mentions.filter((m) => sentTo.mentioned.includes(m.openId)) : mentions)
  const waitOn = (mentions, sentTo, item = '') => sentTo?.ok && waits.push(...waitsFrom({ mentions: reached(mentions, sentTo), item, messageId: sentTo.messageId }))
  // 对接文档 / 联调阻塞要 @ 的人（结果里的 askTo）+ 那句话里提到的认识的人。发成了他们就是在等的人（waitOnAsked）。
  const asks = []
  const askMentions = async (names, said) => {
    const asked = await resolveAskTargets({ named: names, text: said, items: [said], ...people })
    logUnresolved('对接要 @ 的人', asked.unresolved)
    asks.push(asked.mentions)
    return asked.mentions
  }
  const waitOnAsked = (sentTo) => asks.splice(0).forEach((mentions) => waitOn(mentions, sentTo))
  // 接口对接文档（lib/lark-api-doc，aven 11-12）：停在等后端契约时，「md 文件 + 文件消息话题里 @ 后端一句」就是这轮的群回复，不再另发阻塞摘要 / 要材料；
  // 发不出去照旧走下面的老出口。出了结论的，结论照常发，文档跟在后面。
  const sendApiDoc = () => deliverApiDoc({ config, store, task, outcome, dm, resolveMentions: askMentions, deps, opts: deps.apiDocOpts || {} })
  const hasApiDoc = route.apiDoc && Boolean(outcome.apiDoc)
  const apiDocFirst = isParked(status) && hasApiDoc
  let apiDoc = apiDocFirst ? await sendApiDoc() : null
  waitOnAsked(apiDoc)
  // 接口阻塞（lib/lark-api-blocker，aven 11-13）：报错截图 + 话题里「@人 联调阻塞：…」。只在对接主流程做不下去（任务停下）时发，它就是这轮的群回复；
  // 做完了的不发（零星问题进结论），复测也不用这个格式——哪些格子能用看去向表（apiBlocker）。
  const apiBlocker = outcome.apiBlocker && route.apiBlocker ? await deliverApiBlocker({ config, store, task, outcome, resolveMentions: askMentions, deps }) : null
  waitOnAsked(apiBlocker)
  if (apiBlocker && !apiBlocker.ok) console.warn(`[lark-gateway] ${task.id} 接口阻塞消息没发出去：${apiBlocker.reason}`)
  const blockerAsked = Boolean(apiBlocker?.ok || apiBlocker?.held) // 降级扣下整组、已私信他草稿的（held，aven 12-02）也算这轮的回复：不再走老出口另发一句
  const apiAsked = Boolean(apiDoc?.ok || apiDoc?.held) || blockerAsked
  if (mode !== 'none' && !apiAsked) {
    // 细节（curl、复现步骤、逐项证据）放文档，群里只附链接；建不成就不附（正文本身是结论，不丢）。
    // 建成的 docUrl 按「任务 + 代次 + 状态」记在 task.publishedDoc（与回复幂等键同一把）：回执没送达时 retryPendingReceipts 每 5 分钟重跑本函数，
    // 原先每次都新建一份同内容文档（上限 12 份，11-03 静态 review R12）；同键复用，换代 / 换状态才另建。
    // 部署后复测只要一句结论 + 每项是否生效（aven 11-13），不建细节文档。
    if (outcome.detailDoc && route.doc) {
      const docKey = replyKeyFor(task, STATUS_CODE[status] || 'st')
      if (task.publishedDoc?.key === docKey && task.publishedDoc.url) {
        docUrl = task.publishedDoc.url
      } else {
        const docStartedAt = Date.now()
        docUrl = (await (deps.publish || publishMarkdownDoc)({ title: `${headline(task) || task.id}（细节）`, markdown: outcome.detailDoc, identity: config.docIdentity || 'user' })).url || null
        docMs = Date.now() - docStartedAt // 时延记账：建细节文档单独记一段（lib/lark-latency）
        if (docUrl) {
          task.publishedDoc = { key: docKey, url: docUrl }
          store?.upsert?.(task)
        }
      }
    }
    ;({ text, voiced } = composeGroupText({ task, status, outcome, mentions, unbacked: decision.unbacked }))
  }
  // 回话轮（代答 / 实测由别人一句话续起来）群里只回一两句，细节文档只进负责人私信（detailUrl）；其余的结论带上它。
  const groupDocUrl = isAnswerLike(task) && replyRoundOf(task) ? null : docUrl
  let groupOutcome = !apiAsked ? null : (blockerAsked ? apiBlocker : apiDoc).held ? { ok: false, held: true, handed: true, reason: (blockerAsked ? apiBlocker : apiDoc).reason, text: (blockerAsked ? apiBlocker : apiDoc).text } : { ok: true, text: (blockerAsked ? apiBlocker : apiDoc).text, messageId: (blockerAsked ? apiBlocker : apiDoc).messageId, asked: true }
  if (apiAsked) {
    // 对接文档那句已经是这轮的回复
  } else if (decision.missingSpeak) groupOutcome = { ok: false, missingSpeak: true, reason: decision.reason, text: '' }
  else if (mode !== 'none' && !text) groupOutcome = { ok: false, missingReply: true, reason: '没写群回复', text: '' }
  else if (mode === 'hold') groupOutcome = { ok: false, held: true, reason: decision.reason, text: voiced ? placeDocLink(text, groupDocUrl) : withDocLink(text, groupDocUrl), mentions: replyMentions, unbacked: decision.unbacked || null }
  else if (mode === 'post') {
    // 改码 done 带了复测条目（兑现「收到」里答应的只读事）：超长转文档时条目开头几行留在群里，不只留改码摘要。
    const keepLeading = deliverable === 'change' && status === 'done' && Boolean(outcome.report?.items?.length)
    // 执行器写好的那句原样发（voiced）。没写的：代答 / 实测的回话轮（replyRoundOf）结论是回话，不是汇报，按 reply 重写（lib/lark-voice）；
    // 部署后复测的结论是他定过的格式（aven 11-13「只说改了哪些东西，是否已生效」，sayRetestResult），原样发。
    const voice = task.deployRetest ? 'keep' : isAnswerLike(task) && replyRoundOf(task) ? 'reply' : null
    const sent = await sendReply({ config, store, task, phase: FORM_PHASES.conclusion, text, docUrl: groupDocUrl, mentions: replyMentions, idempotencyKey: replyKeyFor(task, STATUS_CODE[status] || 'st'), keepLeading, voice, voiced, onHeld: 'return', deps })
    const drafted = voiced ? placeDocLink(text, groupDocUrl) : withDocLink(text, groupDocUrl)
    // 他本人已在这一串回了：了了，不发不扣（aven 12-02）；核不了（unchecked）/ 代答没从他账号发（held，11-29）照旧扣成草稿私信他。
    groupOutcome = sent.ok ? { ok: true, text: drafted, messageId: sent.messageId }
      : sent.principalAnswered && !sent.unchecked ? { ok: false, gated: true, principalAnswered: true, reason: sent.reason }
      : sent.principalAnswered || sent.held ? { ok: false, held: true, reason: sent.reason, text: drafted, mentions: replyMentions, ...(sent.heldTwin === 'denied' ? { denied: true } : {}) }
      : { ok: false, gated: sent.gated, reason: sent.reason, text: drafted }
    waitOn(mentions.filter((m) => m.items.length), sent)
    // 一单并进了几句补充：结论里有没交代到的那件，私信负责人一句（兜底提醒，不拦发；aven 12-07 PR-02679）
    const items = requestItemsOf(task.text)
    const missed = sent.ok && items.length > 1 ? uncoveredItems({ items, text }) : []
    if (missed.length) await principalNote({ config, store, task, text: `${headline(task) || task.id} 的结论发了，但没提到这几件：${missed.map((item) => `「${item}」`).join('、')}，看一眼要不要补一句`, kind: 'private', deps })
    // 这轮结论覆盖到的并入都记下（含本来就不用 @ 的）：下一轮（换提单人的重开 / 续跑）不再 @ 他们。
    const covered = [...(task.mergedFrom || []), ...(task.joinedAsks || []).map((ask) => ask.messageId)]
    if (sent.ok && isConcluded(status) && covered.length && task.rerunAfterDone !== true) {
      task.mergedNotified = [...new Set([...(task.mergedNotified || []), ...covered])]
      store?.upsert?.(task)
    }
  }
  // 本轮续跑那句话先回（见 roundAnswerOf）：回在他那条消息下，再往下要材料。群里这轮没别的回复时它就是这轮的群回复。
  const roundAnswer = roundAnswerOf({ task, status })
  if (roundAnswer) {
    const sent = await sendRoundAnswer({ config, store, task, answer: roundAnswer, deps })
    if (!sent.ok) console.warn(`[lark-gateway] ${task.id} 本轮续跑那句的回话没发出去：${sent.reason}`)
    else if (!groupOutcome?.ok && !groupOutcome?.held) groupOutcome = { ok: true, text: roundAnswer.text, messageId: sent.messageId }
  }
  // 阻塞 / 缺材料（改码类）：群里 @ 责任人要材料（去向表 ask）。疑似不往群里要；没人可 @ 只私信负责人。在等谁只看 task.waits（同一批人不再 @），waitsFor 只展示（12-01 C6）。
  if (route.ask && deliverable === 'change' && !task.suspected && !apiAsked && !decision.unbacked && speaksInGroup(task)) {
    const blockers = askBlockersOf({ blockers: outcome.blockers || [], owner: outcome.owner || task.owner || null, config })
    // 责任人（执行器写的 owner）+ 待补充里提到的认识的人 / 写了「@名字」的；都没有就 @ 发起人。
    const asked = blockers.length ? await resolveAskTargets({ named: [outcome.owner || task.owner].filter(Boolean), text: blockers.join('\n'), items: blockers, ...people }) : { mentions: [], unresolved: [] }
    logUnresolved('要材料', asked.unresolved)
    const askMentions = asked.mentions
    // 负责人私信续跑的这一轮又停在上一轮群里要过的同一批人身上：不再 @ 一遍，只私信他（b4 ep-1021-193c03 2b0063a6：37 分钟 4 张「需要帮忙」卡，两张是私信续跑后重发的）。
    const ids = (list) => list.map((m) => m.openId).sort().join(',')
    if (askMentions.length && resumedFromPrincipalDm(task, config) && ids(waitsOf(task)) === ids(askMentions)) waits.push(...waitsOf(task))
    else if (askMentions.length) {
      // 执行器写好的那句（停下来的改码单，say.text 就是找人要东西）原样发；没写的拼事实草稿交出口按「找人要东西」改写。
      const askVoiced = sayUseOf({ task, status }) === 'ask'
      const askText = askVoiced ? outcome.say.text : buildBlockedAskText({ task, blockers })
      const sent = await sendReply({ config, store, task, phase: FORM_PHASES.ask, text: askText, mentions: askMentions, idempotencyKey: replyKeyFor(task, 'ask'), keepLeading: true, voiced: askVoiced, onHeld: 'return', deps })
      // 出口闸有意不发（负责人已在这一串里回了 / 同内容发过）要带着 gated 往下传：丢了它回执当发送失败每 5 分钟重试到放弃（12-07 PR-02653，私信 15:01 已发、群里被拦，重试 7 轮）
      if (!groupOutcome?.ok) groupOutcome = sent.ok ? { ok: true, text: askText, messageId: sent.messageId, asked: true } : { ok: false, held: Boolean(sent.held), reason: sent.reason, text: askText, mentions: askMentions, ...(sent.gated ? { gated: true } : {}), ...(sent.principalAnswered ? { principalAnswered: true } : {}) }
      waitOn(askMentions, sent)
    }
  }
  // 出了结论（或没停在等契约）的：结论之后再发对接文档（有就发，不影响主交付成败）。
  if (!apiDocFirst && hasApiDoc) {
    apiDoc = await sendApiDoc()
    waitOnAsked(apiDoc)
  }
  if (apiDoc && !apiDoc.ok) console.warn(`[lark-gateway] ${task.id} 接口对接文档没发出去：${apiDoc.reason}`)
  // 结论附的截图（outcome.images，aven 11-23 PR-02698）：群回复真发出去了才接着把图发在同一个话题里；扣下 / 没发成的不发图。
  if (outcome.images?.length && groupOutcome?.ok && !groupOutcome.held) {
    const images = await (deps.sendThreadImages || sendThreadImages)({ config, task, files: outcome.images, deps })
    const failed = images.filter((item) => !item.ok)
    if (failed.length) console.warn(`[lark-gateway] ${task.id} 结论附的截图 ${failed.length}/${images.length} 张没发出去：${failed.map((item) => item.reason).join('；')}`)
  }
  if (envDownAsk?.ok) waitOn(envDownAsk.mentions, envDownAsk, envDownAsk.item)
  // 在等谁只在这里写：每一代交付整份换一次（这一代没等谁就清空）；同一代重试交付（回执重试，消息被闸拦着不会再发）不动上一次写的。
  if (waits.length || (waitsOf(task).length && (task.waitsEpoch ?? null) !== (task.epoch || 0))) {
    task.waits = waits
    task.waitsEpoch = task.epoch || 0
    delete task.lastAskTo
    store?.upsert?.(task)
  }
  const ackText = getObligation(task)?.ackText || task.ackReply || null
  // 下文 / 扣下的草稿由出口记（commit=conclude / 下面那条 held 私信 commit=hold）；这里只登记欠账（许诺过没有由 noteOwed 自己判）。
  if (groupOutcome?.principalAnswered) settleAddressed({ chatId: task.chatId, id: obligationIdFor(task), how: 'replied' }); else if (!groupOutcome?.ok && !groupOutcome?.held) noteOwed({ task, status })
  const detailUrl = isAnswerLike(task) && replyRoundOf(task) ? docUrl : null
  const note = await withDutyNote({ config, store, task, status, outcome, note: principalTextFor({ task, config, status, outcome, where, copy: route.copy, groupOutcome, ackText, ownItems, detailUrl }), deps }) // 值班单补作者通知 / 发版口令（lib/lark-duty-delivery，aven 12-04）
    .then((dutied) => withChangeShipLine({ note: dutied, task, status, outcome, shipQueued: Boolean(store?.get?.(`${task.id}-ship`)) })) // 接活改码做完补发版口令（lib/lark-ship-ready，aven 12-09）
  const held = note?.kind === 'held' && groupOutcome?.held ? { task, text: groupOutcome.text, mentions: groupOutcome.mentions || replyMentions, reason: groupOutcome.reason } : null
  const sent = note ? await principalNote({ config, store, task, text: note.text, kind: note.kind, voiced: note.voiced, held, deps }) : null
  // ok：群里发了；或扣下 / 只私信的那条私信发了。群里没发、私信也没发（或没什么可说）就不算交付。
  // 群里被出口闸有意不发（负责人已回 / 同内容发过）、私信到了（重试时同幂等键被拦也回 ok + repeated）：算交付。
  // 不算的话回执每 5 分钟重试到放弃（12-07 PR-02653 om_0000000000001…：私信 15:01 已发，重试 9 轮）
  // 执行侧判群里不发（speak=silent）、私信也没什么可说：本来就不发，算交付（不然回执空转重试）。
  const silentTurn = speakOf(task) === 'silent' && !groupOutcome && !note
  const ok = silentTurn || Boolean(groupOutcome?.ok) || (Boolean(sent?.ok) && (Boolean(groupOutcome?.held) || Boolean(groupOutcome?.gated) || Boolean(groupOutcome?.missingSpeak) || !groupOutcome))
  const reason = groupOutcome?.ok ? null : groupOutcome?.reason || sent?.reason || null
  // 主消息被出口闸有意不发（同内容发过 / 同一条消息回过）、私信也没发出：带上 gated，回执那边按「不用发」结掉，不当发送失败重试（lark-status sendTaskReceipt）
  const gated = !ok && Boolean(groupOutcome?.gated) && !sent?.ok
  return { ok, messageId: groupOutcome?.messageId || sent?.messageId || null, reason, groupOutcome, docUrl, docMs, apiDoc, apiBlocker, ...(gated ? { gated: true } : {}), ...(silentTurn ? { silent: true } : {}) }
}

// 负责人在私信里点名续跑的这一轮（handleResume 记 task.resumeAsk，代次对得上才算）：结论 / 找人要材料都在群里，他私信里只剩一句「接着做」
//（b3 ep-1023-9f0fd7「继续任务 <id>」、ep-1030-167d28「自己登录进去看看，这个是账号…」：续跑真跑了、群里 @ 了人，私信里没下文）。
export const resumedFromPrincipalDm = (task, config = {}) =>
  isPrincipal(config, task?.resumeAsk?.by) && task.resumeAsk.epoch === (task.epoch || 0)
// 执行器写给他的那句（say.principal）是在 worker 收尾提交之前写的：它说的「还没提交」这类提交状态当时是真的、发出去时已经不对了
//（全链路回放 11-28 om_x100b7f73…：私信写「还没提交、没发 dev」，worker 随后就提交了）。这一轮改码真提交了（worker 收尾回写的结构字段
// outcome.change.committed，lib/lark-task-runner）就补一条事实给出口：这句不再原样发，交出口按说话方式重写，以这条为准。只看结构、不读正文。
// 返回补的那行或 null。纯函数。
export const committedFactOf = ({ task, status, outcome }) => {
  if (deliverableOf(task) !== 'change' || status !== 'done' || outcome?.change?.committed !== true) return null
  return `（系统核实，以这条为准：上面这句写在提交之前；改动已经提交到 ${task?.branch || '本单分支'}）`
}
// 负责人私信说什么（§4.1）：扣下的发草稿（约定格式：他回「就这样回」放行）；没做成 / 停下来又没人可 @ 的一条；去向表不让另发的（copy=false：私信发起的，
// 结论已经回在他的私信里）到此为止；群里发成了（或本来不发群）的结论另私信他一条。
// 执行器写了 say 的（11-21）：给他的那句就是 say.principal，原样发（voiced）；没写 principal = 执行器判没什么要他知道的，不发——他这边的事项（ownItems）照旧单发，不能丢。
// 没写 say 的（旧任务 / 凭据没过被收回）照旧拼草稿交出口按说话方式改写。他自己在群里提的代答不私信（结论就回在他的消息下）。
// 返回 { text, kind, voiced? }（kind 是回执类型，主通道按它锚回）或 null。
const principalKindOf = ({ task, config, status }) => (isParked(status) ? (status === 'blocked' ? 'blocked' : 'waiting') : status === 'failed' ? 'failed' : isAnswerLike(task) ? 'answered' : resumedFromPrincipalDm(task, config) ? 'resumed' : 'done')
const principalTextFor = ({ task, config, status, outcome, where, copy, groupOutcome, ackText, ownItems = [], detailUrl = null }) => {
  const said = outcome?.say?.principal || null
  // 提交状态写早了的（committedFactOf）：带上核实过的那行交出口重写（voiced=false），不原样发。
  const fact = committedFactOf({ task, status, outcome })
  const voicedNote = (kind) => (fact ? { text: `${placeDocLink(said, detailUrl)}\n${fact}`, kind, voiced: false } : { text: placeDocLink(said, detailUrl), kind, voiced: true })
  if (groupOutcome?.missingSpeak) return { text: sayMissingSpeak({ task, chatLabel: where, said, summary: outcome?.summary }), kind: principalKindOf({ task, config, status }) }
  if (groupOutcome?.held && !groupOutcome.handed) return { text: sayHeldDraft({ task, chatLabel: where, status, outcome, ackText, draft: groupOutcome.text, unbacked: groupOutcome.unbacked, denied: Boolean(groupOutcome.denied) }), kind: 'held' }
  if (status === 'failed' && !groupOutcome?.ok) return said ? voicedNote('failed') : { text: sayFailedPrincipal({ task, chatLabel: where, outcome, probablyDone: isProbablyDone(task, outcome) }), kind: 'failed' }
  const parkedKind = status === 'blocked' ? 'blocked' : 'waiting'
  if (isParked(status) && !groupOutcome?.ok) return said ? voicedNote(parkedKind) : { text: sayHeldDraft({ task, chatLabel: where, status, outcome, ackText, draft: '' }), kind: parkedKind }
  if (!copy) return null
  const ownAnswer = isAnswerLike(task) && isPrincipal(config, task.operator) && !ownItems.length && !detailUrl
  const ownItemsNote = () => (ownItems.length ? { text: sayOwnItemsPrincipal({ task, chatLabel: where, groupOutcome, ownItems }), kind: isAnswerLike(task) ? 'answered' : 'done' } : null)
  if (groupOutcome?.principalAnswered) return ownItemsNote() // 他自己已经回了：结论不另私信，他那边的事项照旧单发（aven 12-02）
  if (outcome?.say && (groupOutcome?.ok || !groupOutcome)) return said && !ownAnswer ? voicedNote(principalKindOf({ task, config, status })) : ownItemsNote()
  if (deliverableOf(task) === 'change' && status === 'done') return { text: sayDoneChangePrincipal({ task, chatLabel: where, groupOutcome, ownItems }), kind: 'done' }
  if (isAnswerLike(task) && groupOutcome?.ok && !ownAnswer) return { text: sayDoneAnswerPrincipal({ chatLabel: where, firstLine: firstLine(groupOutcome.text), ownItems, detailUrl }), kind: 'answered' }
  // 他这边的事项：代答群里没发成（闸拦 / 没写回复）、speak=silent、交付物本不私信（record）时也单发一条，不能丢（fix16 review）；
  // 群里发成功那条（上面两格）已含就走不到这。代答类用同一 kind（幂等键 pn-an）：回执重试时群里补发成功不再私信第二遍。
  if (ownItems.length) return ownItemsNote()
  if (groupOutcome?.ok && resumedFromPrincipalDm(task, config)) return { text: sayResumedPrincipal({ task, where, status, outcome, groupOutcome }), kind: 'resumed' }
  return null
}

// 「收到」：分类器按上下文写的那句（有就用），没有用固定句；发成了出口开义务（阶段表 ack 是许诺）。负责人私聊指示群里没人在等，不回（去向表 intakeReplyTargetFor）。
// phase：「收到」那一格这句按阶段表哪一行发（lib/lark-intake-ack flushPendingAck 传；默认 ack）。幂等键不随它变：一条消息的「收到」那一格只发一次。
export const deliverAck = async ({ config = {}, store, task, reply = null, phase = 'ack', deps = {} }) => {
  if (intakeReplyTargetFor(task) === 'none') return { ok: false, skipped: true, reason: 'private origin' }
  // 前台写好的那句原样发（不补句号——aven 整条一般不收句号）；其余照旧套「收到」那句。
  const text = isFrontDeskLine(task, reply) ? String(reply).trim() : sayAck({ reply })
  return sendReply({ config, store, task, phase, text, idempotencyKey: replyKeyFor(task, 'ack'), deps })
}

// 「记下了」：@ 了 bot、最后判定不用处理——不能没下文；就是这条的下文，义务到此了结（livesite #74）。
export const deliverNoted = async ({ config = {}, store, task, reply = null, deps = {} }) => {
  if (intakeReplyTargetFor(task) === 'none') return { ok: false, skipped: true, reason: 'private origin' }
  // 前台判了不回字（voiced 且没话）：不补「收到，记下了。」——那是旧链路（mode=off）的固定句；要贴的表情由调用方贴。
  if (task?.intake?.classification?.voiced === true && !String(reply || '').trim()) return { ok: false, skipped: true, reason: '前台没写话' }
  const text = isFrontDeskLine(task, reply) ? String(reply).trim() : sayNoted({ reply })
  return sendReply({ config, store, task, phase: 'noted', text, idempotencyKey: replyKeyFor(task, 'nt'), deps })
}

// 已在群里回过「收到」、最后却判断不用处理：私信负责人一句，别让人以为 bot 死了。
export const deliverIgnoredAfterAck = async ({ config = {}, store, task, reason = null, deps = {} }) => {
  const why = reason || task.intake?.classification?.reason || task.intake?.classification?.summary || null
  return principalNote({ config, store, task, text: sayIgnoredAfterAck({ task, chatLabel: labelOf(task, config, deps), reason: why }), kind: 'ignored_after_ack', deps })
}

// 疑似（分类拿不准 / 没叫 bot）：只私信负责人问一句，不催。
export const deliverSuspected = async ({ config = {}, store, task, deps = {} }) => principalNote({ config, store, task, text: saySuspected({ task, chatLabel: labelOf(task, config, deps) }), kind: 'suspected', deps })

// 任务开始：没有可说的就不发（aven 11-21：bot 是他的分身，「🛠 开始做：标题（群）」是模板，占他私信一半）。要发只发写它的模型按他口吻写好的那句
//（text，原样发；现在开跑时还没有哪个模型写这句，调用点都不带，就都不发）；去向表 start 一格是 none 的照旧不发——他自己私信发起的、bug 表的。
// 他要知道的（做完 / 没做成 / 卡住 / 要他定）由执行器在结论里写给他（say.principal）。
export const deliverStart = async ({ config = {}, store, task, text = null, deps = {} }) => {
  if (outboundRouteFor(task, 'start').to === 'none') return { ok: false, skipped: true, reason: isDmOrigin(task) ? 'dm origin' : isBugTableTask(task) ? 'bug 工作流静默' : '去向表：开始不知会' }
  if (!text) return { ok: false, skipped: true, reason: '没有模型写好的话，开始不知会' }
  return principalNote({ config, store, task, text, kind: 'start', voiced: true, deps })
}

// 负责人放行被扣下的群回复（「就这样回」）：按原文发群，不重跑；text：他会话里改过的话（lib/lark-principal-actions release），不给就是扣着的原句。草稿存在回复义务上；扣下之后又有更新的结论发出去了就没草稿可放（stale）。
// 返回 { ok, reason, stale, messageId, note }：note 是回给负责人的那句（调用方发到私信）。
export const deliverHeldGroupReply = async ({ config = {}, store, task, text = null, deps = {} }) => {
  const held = heldDraftFor(task)
  if (!held?.text) return { ok: false, stale: true, reason: 'no held draft', messageId: null, note: sayHeldStale({ task }) }
  const mentions = Array.isArray(held.mentions) ? held.mentions : []
  // 他回「就这样回」= 点了头：代答单道记成 released（twinApproved）；出口仍不让发（分身停着 / 演练）的返回 held，照实说没发出去、草稿留着。
  const sent = await sendReply({ config, store, task: twinApproved(task), phase: 'held_release', text: text || held.text, mentions, idempotencyKey: replyKeyFor(task, 'rel'), onHeld: 'return', deps })
  if (!sent.ok) return { ok: false, stale: false, reason: sent.reason, messageId: null, note: sayHeldFailed({ reason: sent.reason }) }
  clearHeldDraft({ task })
  return { ok: true, stale: false, reason: null, messageId: sent.messageId, note: sayHeldReleased({ task }) }
}

// 负责人说这条扣下的不用发了（会话的 drop 动作）：草稿清掉，之后「就这样回」不再放它；单子本身不动（要结另走结单）。返回 { ok, reason }。
export const dropHeldGroupReply = ({ task }) => {
  if (!heldDraftFor(task)?.text) return { ok: false, reason: 'no held draft' }
  clearHeldDraft({ task })
  return { ok: true, reason: null }
}
