/**
 * 问出去的话有人回了：是有结论了还是还在讨论（aven 11-30 PR-02679 Perry 回「@Aven.bot 启服务」被当成修好了；
 * aven 12-02 PR-02374：oakley 在话题里答了 bot 的问，没 @ bot，入口不认，第二天才有人回他）。
 *
 *   · 一个问 = 我们发出的那条 + 它开出的范围（lib/lark-parked-reminder askScopeOf：那条所在的话题，或直接引用它的回复），只看结构。
 *     范围里谁说的都算——被 @ 的人、替他答的、几个人一起讨论；负责人本人说的不算（他是在催或接手，不是在答我们）。
 *   · 入口（lib/lark-ingest）用 awaitedReplyOf 认「本条落在一个还开着的问的范围里」：没 @ bot 也进分类（ask_reply 触发）；
 *     同一个问已经有一张还没读完的讨论单就并进去重读（askDiscussionTarget：一个问同时只有一张，作废重读、发前再核），不各回各的。
 *     材料里带一块【我们在等回话】，读消息的模型填 waitReply：done = 有结论了 / 修好了 / 可以了；progress = 还在讨论 / 还在处理、没结论；
 *     other = 不是在说这件事。人话只由模型读一次（不变式 1），代码不认字。
 *   · 落地（lib/lark-intake-resolve applyWaitReply）：progress 本条不开工、不回字；done / other 照分类器往下走（回对方一句、接着做）。
 *     记到在等单上（noteWaitReply）：done 记 answeredAt——问不关，之后范围里的话照样进来读，安静满 24 小时才结（lib/lark-parked-reminder settleSessionWait）；
 *     挂着「好了要重跑什么」的（环境报错那种，lib/lark-env-down-post）由 resumeEnvDown 各重跑一次、那张单结掉、本条只贴表情。
 *   · 按事项认的在等单（aven 12-09，lib/lark-subject-waits，docs/plan/plan-subject-waits-2026-12-09.md）：同群对不上时再看两条结构规则——
 *     本条（正文 + 引用）的事项键和挂着的单对上、或发话人就是被等的人（宽的只在冲着我们时算，E4）；精确对上好几张就扇出（alsoWaitIds）。
 *     等到的东西记进那张单的 log；done / 带时间的 progress 由 resolveSubjectWait 定怎么走，开下文单回原话题（落地 actOnSubjectResults）；
 *     「在看」「在弄」只记不回（E2）。子单（任意在等单）第一次读成 done、挂着 parent 的，父单收到一个 child_wait 事件。
 */

import { isSessionWaitTask } from './lark-outbound-routes.mjs'
import { followOf } from './lark-session-wait.mjs'
import { askScopeOf, inAskScope, mirrorRowsOf } from './lark-parked-reminder.mjs'
import { principalIds } from './lark-grants.mjs'
import { waitsOf } from './lark-people.mjs'
import { resumeEnvDown } from './lark-env-down-post.mjs'
import { requestWaveRerun } from './lark-wave-store.mjs'
import { isAwaitingIntake, isParked } from './lark-task-status.mjs'
import { chatLabel, sayAskAnswered } from './lark-human-text.mjs'
import { deliverToSession } from './lark-session-inbox.mjs'
import { resumeOfWait, workAfterOfNote } from './lark-twin-owes.mjs'
import { i18nKeyChecker } from './lark-i18n-keys.mjs'
import { mirrorLookup } from './lark-msg-mirror.mjs'
import { ownMessageText } from './lark-message.mjs'
import { subjectCandidatesOf } from './lark-subject-keys.mjs'
import { appendWaitLog, childWaitEventOf, isSubjectWait, originOf, pickSubjectWaits, renderSubjectWaitBlock, subjectWaitMatches, subjectsOfWait } from './lark-subject-waits.mjs'

export const WAIT_REPLIES = Object.freeze(['done', 'progress', 'other'])
const oneLine = (text, max) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, max)
export const askItemOf = (wait) => oneLine(wait?.sessionWait?.item || wait?.waits?.[0]?.item || wait?.text, 160)

/**
 * 本条落在哪个还开着的问的范围里（纯结构）：返回 { waitId, item, askedAt, kind, resumes, waited, answered } 或 null。
 * waited = 本条发送人是被 @ 的在等的人；answered = 这个问之前已经有结论了（本条是之后的补充 / 推翻）。
 * rowsOf(waitTask) → 那个会话的镜像行（可注入，单测）。私信、bot、负责人本人说的不认。
 */
// 放行草稿后等着接着做的那种（lib/lark-twin-owes work_after）另认两条，都只看结构：负责人私信引用了放行后回他的那条（noteMessageId）；
// 没有话题的（scope=chat）被等的人在这个群里说的话都算。返回里 resumesFollowUp=true（单上挂着等到了要接着做的那份：work_after、按事项认的）：
// 读成 done 由落地带着原来的 owes 开下文单，本条不另开工。
const awaitedOf = ({ wait, msg, waited }) => ({
  waitId: wait.id,
  item: askItemOf(wait),
  askedAt: wait.waits?.[0]?.askedAt || wait.parkedAt || null,
  kind: wait.sessionWait?.kind || null,
  project: wait.project || null,
  resumes: (wait.sessionWait?.resumes || []).length,
  ...(resumeOfWait(wait) ? { resumesFollowUp: true } : {}),
  waited: waited ?? waitsOf(wait).some((item) => item.openId === msg.senderOpenId),
  answered: Boolean(wait.sessionWait?.answeredAt),
})

// 本条引用的那条的正文（事项键候选也从引用里收）：读本机镜像，读不到当没有。
const mirrorQuoteOf = ({ msg }) => (msg?.replyToDirect && msg.chatId ? String(mirrorLookup({ chatId: msg.chatId })(msg.replyToDirect)?.content || '') : '')
const openSubjectWaitsOf = (store) => (store?.list?.() || []).filter((task) => isSubjectWait(task) && isParked(task.status))
const resumedSenderName = (wait) => wait?.sessionWait?.resume?.drafted?.senderName || null

/**
 * 同群对不上时按事项认（纯结构）：候选来自本条正文 + 引用（lib/lark-subject-keys，只认固定格式、文案 key 只认语言包里有的）；
 * 宽的（只有需求号 / 只有人）只在冲着我们时算（addressed，E4）。精确对上的全给，第一张当这条接的，其余记 alsoWaitIds（扇出）。
 * 返回值和同群认上的同形，多带 via / keys / subjectBlock（给模型看的那块，lib/lark-subject-waits renderSubjectWaitBlock）。
 */
const subjectAwaitedOf = ({ store, msg, config, now, addressed, quoteOf, isI18nKey }) => {
  const open = openSubjectWaitsOf(store)
  if (!open.length) return null
  const needI18n = open.some((wait) => subjectsOfWait(wait).some((s) => s.type === 'i18n'))
  const candidates = subjectCandidatesOf({ texts: [{ text: msg.text, from: 'text' }, { text: quoteOf({ msg }), from: 'quote' }], isI18nKey: needI18n ? isI18nKey || i18nKeyChecker() : null })
  const matches = subjectWaitMatches({ store, candidates, senderOpenId: msg.senderOpenId, addressed: typeof addressed === 'function' ? addressed() : Boolean(addressed), atMs: Number(msg.createTimeMs) || now, principalIds: principalIds(config) })
  const { matches: picked, ambiguous } = pickSubjectWaits(matches)
  if (ambiguous.length) console.log(`[lark-gateway] ${msg.messageId} 按需求号 / 人对上好几张在等单（${ambiguous.join('、')}），认不出，不猜`)
  if (!picked.length) return null
  const [first, ...rest] = picked
  const names = Object.fromEntries(picked.map(({ wait }) => [originOf(wait).askerId, resumedSenderName(wait)]).filter(([id, name]) => id && name))
  return {
    ...awaitedOf({ wait: first.wait, msg, waited: first.via === 'who' ? true : undefined }),
    via: first.via,
    keys: first.keys,
    ...(rest.length ? { alsoWaitIds: rest.map(({ wait }) => wait.id) } : {}),
    subjectBlock: renderSubjectWaitBlock({ matches: picked, now, names }),
  }
}

// addressed：本条是不是冲着我们来的（按事项认时宽键 / 人对上才看它）；可以是函数，用到才算（lib/lark-followup-target addressedToUsOf）。
// quoteOf / isI18nKey 给测试换（默认读本机镜像、acme-web 语言包）。
export const awaitedReplyOf = ({ store, msg, config = {}, now = Date.now(), rowsOf = (task) => mirrorRowsOf({ task, config, now }), addressed = false, quoteOf = mirrorQuoteOf, isI18nKey = null }) => {
  if (!msg?.messageId || !String(msg.senderOpenId || '').startsWith('ou_') || msg.senderType === 'bot') return null
  if (principalIds(config).includes(msg.senderOpenId)) {
    const noted = msg.chatType === 'p2p' ? workAfterOfNote({ store, noteId: msg.replyToDirect || null }) : null
    return noted ? awaitedOf({ wait: noted, msg, waited: true }) : null
  }
  if (msg.chatType !== 'p2p') {
    for (const wait of (store?.list?.() || []).filter((task) => isSessionWaitTask(task) && isParked(task.status) && task.chatId === msg.chatId)) {
      const scope = askScopeOf({ task: wait, rows: rowsOf(wait) })
      const inChat = wait.sessionWait?.scope === 'chat' && waitsOf(wait).some((item) => item.openId === msg.senderOpenId)
      if (!inChat && !inAskScope({ scope, threadId: msg.threadId || null, replyTo: msg.replyToDirect || null, rootId: msg.rootId || null })) continue
      if (Number(msg.createTimeMs) && scope.askedAt && Number(msg.createTimeMs) < scope.askedAt) continue
      return awaitedOf({ wait, msg })
    }
  }
  return subjectAwaitedOf({ store, msg, config, now, addressed, quoteOf, isI18nKey })
}

// 同一个问还没读完的那张讨论单（还没分类 / 正在分类）：本条并进去重读，不另起一张（一段讨论只回一次）。
export const askDiscussionTarget = ({ store, waitId }) => [...(store?.list?.() || [])]
  .filter((task) => waitId && task.askId === waitId && isAwaitingIntake(task))
  .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0] || null

const hhmm = (iso) => {
  const at = new Date(iso || '')
  return Number.isNaN(at.getTime()) ? '' : `${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')} ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

// 这个问的依据（lib/lark-ask-basis，aven 12-05 PR-02653）：带了就让模型自己比对方说的和 PRD / 已定结论符不符，照 PRD 回、不让步。
// 冲突时照 PRD 原句回、不让步；只有依据里没有的才说对一下再回。从他账号说的（asPrincipal，问 lib/lark-outbound-routes speaksAsPrincipal）不说「跟 aven 确认」——
// 原来一律写「我们就是 aven 本人」，bot 账号的单读到会把只有他能拍板的事当成自己能定（K27）。
// （原来另填 prdFit、冲突的改码单挂疑似单等负责人放行，aven 12-09 R1 改法 6 撤了：回问的答复交回发起会话 / 会话不在由 bot 接着做，lib/lark-session-claim askSessionClaim。）
const renderBasisRule = (basis, asPrincipal = true) => {
  const self = asPrincipal ? '我们就是 aven 本人，不说「跟 aven 确认」。' : ''
  return basis
    ? `\n【这个问的依据】（PRD 原句和已定的结论，新的在前）\n${basis}\n- 拿对方说的和上面比：对方不同意 / 说做不了 / 只支持某种 / 不用改，和 PRD 或已定的冲突——回话照 PRD 原句说清还是要按 PRD 做，不让步、不说「这条不算了」，也不开改码的活；和依据一致（照做了 / 改好了 / 部署了 / 只是跟着契约改名改字段）照常接着做。${self}`
    : `\n- 对方不同意我们要的（说做不了 / 只支持某种 / 不用改）：回话不让步、不说「这条不算了」，只说我对一下 PRD 再回你。${self}`
}

// progress / waitEta 的做法两种块共用（同群认上的问、按事项认上的单）。
// progress 时各字段由落地收口（applyWaitReply 清成不开工、不回字），这里只说做法，不再让模型逐个字段填一遍（12-09 前台清理）。
const QUIET_RULE = '这时我们什么都不做、不回字、不去环境上测（落地时按 progress 收口：不开工、回话清空，别的字段不用为它改）'
const ETA_RULE = '对方说了大概什么时候好（明天 / 下午 / 3 点 / 下周一）就另填 waitEta：按【本条发出时间】照判断标准 §5 第 5 条换成带时区偏移的 ISO 8601 时间'
// 按事项认上的（不在当初许下文的那一串里，lib/lark-subject-waits）：许给谁、等什么、之前等到过什么在 subjectBlock 里（认单时拼好）；
// 有结论了回原话题、接着做由我们另开单（落地 actOnSubjectResults），这条只接住对方；「在看」「在弄」只记不回（E2）。
const renderSubjectAwaitedBlock = (awaited, asPrincipal) => `${awaited.subjectBlock}\n- 本条${awaited.via === 'who' ? '是被等的人说的' : `带着同一件事（${(awaited.keys || []).join('、')}）`}，不在当初许下文的那一串里。done：回原话题、接着做由我们另开单，这条只接住对方——say 填 null、emoji 填 OK，不在这里转述别处的事；progress：${QUIET_RULE}；${ETA_RULE}，我们把新的时间告诉原来等的人，没说时间填 null；other：照平常判。拿不准有没有结论按 progress。${renderBasisRule(awaited.basis, asPrincipal)}`

// 怎么填 waitReply 的说明跟着这块走：没有在等回话的问就没有这段，不占每条消息的规则。
// asPrincipal：这条的话从不从 aven 账号说（调用方问 speaksAsPrincipal），默认是（群里 12-01 起都从他账号发）。
export const renderAwaitedReplyBlock = (awaited, { asPrincipal = true } = {}) => (!awaited?.waitId ? ''
  : awaited.subjectBlock ? renderSubjectAwaitedBlock(awaited, asPrincipal)
  : `【我们在等回话】我们 ${hhmm(awaited.askedAt)} 在这一串里问了：${awaited.item}${awaited.answered ? '（之前已经有过结论，本条是后来又说的）' : ''}\n- 本条和【话题其它回复】里在那之后的话都是在接这个问（可能好几个人、好几条；${awaited.waited ? '本条是我们 @ 的那个人说的' : '本条不一定是我们 @ 的那个人说的'}）。把这段讨论连起来看，判走到哪了，填 waitReply：done = 有结论了（答了我们问的 / 修好了 / 部署了 / 可以了 / 让我们再试试），这时照平常回对方一句接住，要接着做的照常判；progress = 还在讨论 / 还在处理、没有结论（在看 / 在弄 / 在查 / 启服务 / 重启下 / 稍等 / 几个人还在商量），${QUIET_RULE}；${ETA_RULE}，我们到点自己去验，没说时间填 null；other = 不是在说这件事（问别的 / 跟别人说别的），照平常判。有人反问我们就照常回他。拿不准有没有结论按 progress。${renderBasisRule(awaited.basis, asPrincipal)}`)

/**
 * 落地时按 waitReply 执行（纯函数，改的是传进来的对象）：progress → 本条改成不用处理（被 @ 的那个人说的贴个表情接住，别人在讨论的不贴）；其余原样。
 * 记到在等单上的那一步要 store（noteWaitReply），调用方做。
 */
export const applyWaitReply = ({ task, cls }) => {
  const awaited = task?.conversation?.awaitedReply || null
  const verdict = awaited?.waitId && WAIT_REPLIES.includes(cls?.waitReply) ? cls.waitReply : null
  // done 且那张在等单挂着要重跑的步骤（环境报错那种，lib/lark-env-down-post）：重跑由 bot 自己做，本条同样不开工，免得同一件事跑两遍
  const selfResumed = verdict === 'done' && (awaited.resumes > 0 || awaited.resumesFollowUp === true)
  if (verdict !== 'progress' && !selfResumed) return { cls, verdict }
  const emoji = cls.emoji || (awaited.waited !== false ? 'OK' : null)
  return { cls: { ...cls, decision: 'ignore', deliverable: null, continues: null, command: null, reply: null, emoji }, verdict }
}

// 回我们的问（ask_reply）开的那条回复义务怎么查结（lib/lark-obligation-patrol deliverUnansweredAddressed，aven 12-02）：一段讨论并进一张单、只回一次——
// 读成还在讨论 / 不是在说这件事、都读完了 → 'discussing'（本来就不回字，不算欠）；读成有结论、那张单在这一串里回过话 → 'replied'
//（讨论里每个人都算接住了，回的那句不一定 @ 到每个说过话的人）；其余 null（照常查）。
// related = 跟这条有关的任务；answered = 这些任务在这一串里发过话；inFlight = 其中有还在排队 / 在跑的。
export const askObligationHow = ({ related = [], answered = false, inFlight = false }) => {
  const verdicts = related.map((task) => task.intake?.waitReply).filter(Boolean)
  if (!verdicts.length) return null
  if (verdicts.includes('done')) return answered ? 'replied' : null
  return inFlight ? null : 'discussing'
}

// 问第一次有结论、登记时要告诉负责人（then=principal，默认，aven 12-02：问的会话多半早结束了，答复要有人接）：私信他的那句——谁回了什么，
// 要接着做他回这条就行（主通道锚回这张讨论单）。挂着重跑步骤的那种 bot 自己接着做，不私信。不用私信返回 null。
export const askAnsweredNote = ({ noted, task, cls, config = {} }) => {
  // 提醒过的单（follow=remind，lib/lark-session-wait）：后端说好了由 bot 到点自己去验（lib/lark-wait-watch），验完回群，不再私信负责人「谁回了什么」。
  // 按事项认的（subjectResults）等到了由 bot 自己回原话题、接着做，也不私信。
  if (!noted?.first || noted.then !== 'principal' || noted.resumed?.length || noted.subjectResults?.length || noted.follow === 'remind') return null
  const conclusion = oneLine(cls?.reading?.state || cls?.summary || task?.summary, 200)
  return sayAskAnswered({ item: noted.item, who: task?.operatorName || '', conclusion, chatLabel: chatLabel(task, { chatNames: config.chatNames || {} }) })
}

// 记到在等单上：progress / other 记一笔（挂起催办据此从 progress 那句起重新计时）；done 记 answeredAt——问不关，范围里安静满 24 小时才结
//（lib/lark-parked-reminder settleSessionWait）；挂着要重跑的步骤（环境报错那种）各重跑一次、那张单结掉。
// 登记时带了发起会话（lark-say --ask，aven 12-04）：每读一次往那个会话的收件箱投一行（lib/lark-session-inbox），投不进不挡往下；cls 只用来带读下来的结论。
// 按事项认的单（scope=subject）和扇出的 alsoWaitIds：done / progress 记进 log，返回 subjectResults [{ wait, entry }]，怎么走（结掉、开下文单回原话题、
// 带时间的进展回一句、链上的父单）由落地交给 lib/lark-subject-waits actOnSubjectResults；other 不记。
// 子单（不是按事项认的）第一次读成 done、挂着 parent：返回 parentEvent（child_wait，形状同 resolveSubjectWait 给的），落地 publishSubjectEvent。
// 返回 { waitId, verdict, at, first（这个问第一次有结论）, then（登记时说的下文：principal / ack）, item, resumed, session（投进的收件箱路径）, followUp?, subjectResults?, parentEvent? }；没动返回 null。
const openWaitOf = (store, id) => {
  const wait = id ? store?.get?.(id) || null : null
  return wait && isSessionWaitTask(wait) && isParked(wait.status) ? wait : null
}
// 等到了什么（记进在等单 log 的凭据）：谁在哪说了什么，本条就是出处（ref）。
export const waitEvidenceOf = (task) => `${task?.operatorName || task?.operator || '对方'}在${task?.chatName ? `「${task.chatName}」` : task?.chatType === 'p2p' ? '私聊里' : '群里'}说：${oneLine(ownMessageText(task?.text) || task?.summary, 200)}`

export const noteWaitReply = ({ store, task, verdict, cls = null, now = Date.now(), deps = {} }) => {
  const awaited = task?.conversation?.awaitedReply || null
  const wait = openWaitOf(store, awaited?.waitId)
  if (!verdict || !wait) return null
  const at = new Date(now).toISOString()
  // 还在处理但说了什么时候好（waitEta，「明天」）：记下，到点由 lib/lark-wait-watch 去验；以最新一句为准。
  const eta = verdict === 'progress' && Number.isFinite(Date.parse(cls?.waitEta || '')) ? new Date(Date.parse(cls.waitEta)).toISOString() : null
  const subject = isSubjectWait(wait)
  const first = verdict === 'done' && !wait.sessionWait?.answeredAt
  wait.waitReplies = { ...(wait.waitReplies || {}), [task.id]: verdict }
  // 按事项认的：answeredAt / eta 由 resolveSubjectWait 记（它凭这两样判是不是第一次有结论、时间变没变），这里不先写。
  if (eta && !subject) wait.sessionWait = { ...(wait.sessionWait || {}), eta, etaFrom: task.id }
  if (first && !subject) wait.sessionWait = { ...(wait.sessionWait || {}), answeredAt: at, answeredBy: task.operator || null, answeredIn: task.id }
  store.upsert(wait)
  const delivered = (deps.deliverToSession || deliverToSession)({ wait, task, verdict, first, cls, now })
  if (delivered && !delivered.ok) console.warn(`[lark-gateway] 回问 ${wait.id} 投给发起会话 ${wait.sessionWait.session.id} 没投进（不挡往下）：${delivered.error}`)
  const base = { waitId: wait.id, verdict, at, first, then: wait.sessionWait?.then || 'principal', follow: followOf(wait), item: askItemOf(wait), session: delivered?.ok ? delivered.path : null }
  if (subject) {
    if (verdict === 'other') return { ...base, resumed: [] }
    const entry = { at, from: 'message', source: 'message', verdict, evidence: waitEvidenceOf(task), ref: task.id, ...(eta ? { eta } : {}) }
    // 扇出：精确对上的其余几张（认单时记的 alsoWaitIds），同一句话各记一笔、各回各的原话题。
    const targets = [wait, ...(awaited.alsoWaitIds || []).map((id) => openWaitOf(store, id)).filter((item) => item && isSubjectWait(item))]
    for (const item of targets) store.upsert(appendWaitLog(item, entry))
    return { ...base, resumed: [], subjectResults: targets.map((item) => ({ wait: item, entry })) }
  }
  const parentEvent = first && wait.sessionWait?.parent ? { parentEvent: childWaitEventOf({ wait, evidence: waitEvidenceOf(task), at }) } : {}
  // 等着接着做的（lib/lark-twin-owes）：第一次读成 done 就结掉这张，把原来的 owes 交回落地开下文单（一张在等单只开一次）。
  const followUp = first ? resumeOfWait(wait) : null
  if (followUp) {
    store.supersede?.({ id: wait.id, note: `等到了（${task.id}），带着原来的下文去开单，结掉。` })
    return { ...base, ...parentEvent, resumed: [], followUp }
  }
  if (verdict !== 'done' || !(wait.sessionWait?.resumes || []).length) return { ...base, ...parentEvent, resumed: [] }
  store.supersede?.({ id: wait.id, note: `在等的人说好了（${task.id}），重跑挂着的步骤，结掉。` })
  return { ...base, ...parentEvent, resumed: resumeEnvDown({ store, wait, reply: task, deps: { requestWaveRerun, ...deps } }) }
}
