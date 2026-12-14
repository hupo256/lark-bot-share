/**
 * 分类结果落到任务上（从 livesite 10-21 P0 搬来，11-01 按 plan §3.3 的表重写）：入队门槛、代答 / 追问 / 疑似 / 只记一笔 / 终态，
 * 以及分类器派生出的任务字段（契约、waitsFor、topic、continues / relatedTaskId）。store 负责并发 / 幂等 / 持久化，这里只改任务对象。
 *
 * 规则表（addressedToBot = 直接 @bot 或私信；fromPrincipal = 负责人本人；「四类」= bug / requirement / api_reply / question）：
 *   任意      分类出错                                   → intake_failed（瞬时错误由 store 先重试，到不了这里）
 *   ✓ 负责人  command（commandOf 核过身份）                → 发版 / 发 pre 邮件：本条原地变成运维单排队；其余：ignored，动作在 lib/lark-intake-commands
 *   ✓ 负责人 / 读得准的别人  qaCases（qaCasesOf）           → ignored，交 lib/lark-qa-run 照 QA 用例跑（aven 12-07）
 *   ✓ 任何人  question + selfAnswer + 交付 answer         → selfAnswer：answered，ack 发 reply，不建执行（11-03 R9：原先只对负责人生效，
 *                                                          别人问「bot 能做什么」reply 已是完整答案却照样开跑，worker 再代答一遍发第二次）；
 *                                                          别人的要 high / medium，low 落疑似
 *   ✓ 负责人  四类 high / medium                         → actionable（api_reply + 交付 null 除外 → recordOnly，见下）
 *   ✓ 负责人  四类 low                                   → askBack：waiting_confirmation（分类器的追问当 reply 发），不催；下一条私信锚回
 *   ✓ 负责人  ignore                                     → ignored
 *   ✓ 别人    ignore + 交付 verification / answer，high / medium → actionable（帮测 / 帮答不看归属，aven 10-24）；
 *            回复 bot 消息没 @ 它、reply=null（在跟同事说，11-04）除外 → ignored，静默
 *   ✓ 别人    四类 high / medium，forMe ≠ false           → actionable
 *   ✓ 别人    四类，forMe = false                         → ignored（reply 礼貌转介）
 *   ✓ 任何人  api_reply + 交付 null                       → recordOnly：ignored（「收到，记下了」）；负责人的也一样（11-04 b3 ep-1019-57332a：
 *                                                          aven「这个待办清掉，之后到 uat 运营配数据」原先按只读派工，挂 waiting_confirmation 私信他重新派）
 *   ✓ 别人    四类 low                                   → suspected（私信 aven，不催，48h 关）
 *   ✗ 只 @ 负责人  bug / requirement high / medium        → actionable（现状）
 *   ✗         api_reply / question high / medium         → suspected（没叫 bot，先问 aven 再以他名义答）
 *   ✗         其它                                       → ignored，静默
 * 契约在可执行性判定前算（isReadOnlyAsk 要读）；question 无命令类型 → status，api_reply → api（livesite #38 顺序）。
 * 开跑之后再核一道（holdPtcStart，aven 12-01）：要按 PTC 开工的新需求，发起人不是 aven / Marlow / Ralph（授权表 ptc_start）→ 改落疑似单。
 * 工作单（aven 12-08 判断标准收口，lib/lark-work-order）：前台判的结论在这里落到 task.workOrder（唯一写的地方，分身判过放行带来的照原样留着），
 * 需求号按工作单定（lib/lark-project-candidates projectAfterFront）；定不出又要动手的，开跑后由 lib/lark-intake-holds holdProjectAsk 停下问 aven。
 */

import { ownMessageText } from './lark-message.mjs'
import { isOnBehalfTask, isPrivateInstruction, privateInstructionHomeOf } from './lark-outbound-routes.mjs'
import { SHIP_REF_ID } from './lark-project-id.mjs'
import { renderProbeLog } from './lark-report-render.mjs'
import { canTrigger, isPrincipal } from './lark-grants.mjs'
import { resolvePerson } from './lark-people.mjs'
import { registerWorkAfter } from './lark-twin-owes.mjs'
import { SHIP_SKIP_WAIT_RE } from './lark-ship.mjs'
import { deriveContract, isReadOnlyAsk, isRecordOnly } from './lark-task-contract.mjs'
import { applyWaitReply } from './lark-wait-reply.mjs'
import { isPtcTask } from './lark-work-context.mjs'
import { projectAfterFront } from './lark-project-candidates.mjs'
import { normalizeWorkOrder } from './lark-work-order.mjs'

const TASK_DECISIONS = new Set(['bug', 'requirement', 'api_reply', 'question'])
const SURE = new Set(['high', 'medium'])

export const isSure = (cls) => SURE.has(cls?.confidence)
// 旧任务没有 addressedToBot 字段：只 @ 负责人（intake.trigger=task_mention）与直接入队的老任务都按「没叫 bot」处理。
const addressed = (task) => task?.addressedToBot === true
// 本条能不能做某件事只问授权表（lib/lark-grants）：任务上的 fromPrincipal 是入口按身份记的，调用方的结构（addressed / toBot）各处自己核。
const may = (action, task, cls = null) => canTrigger({ action, fromPrincipal: task?.fromPrincipal === true, sure: isSure(cls) })
const principal = (task) => task?.fromPrincipal === true
const withCls = (task, cls) => ({ ...task, intake: { ...task?.intake, classification: cls } })
// 分类器已把关于 bot 自己的问题答完：只认 question，契约也得判成 answer（显式前缀 / 运维优先于分类器）。
const selfAnswerFor = (task, cls) => cls?.decision === 'question' && deriveContract(withCls(task, cls))?.selfAnswer === true

// 回复 bot 消息却没 @ 它、分类器判不是对机器人说的（ignore + reply=null；lib/lark-classify-prompt addressedBlock，11-04 livesite 回放）：
// 人在 bot 卡片下的话题里跟同事说话。不走「ignore 的帮测 / 帮答照样做」，routes 里也不回话。
// 分身替负责人接的单（onBehalf=principal）：分身就是他的账号，回分身那条又 @ 了他（入口按 taskMentionOpenIds 记进 mentionedOpenIds）就是在叫接单的人，
// 不算「回 bot 没 @ 它」（aven 12-07 PR-02653：Glenn 在分身那条下 @Aven.t 发测试文档说可以提测，前台写好了回话，被当成跟同事说话静默）。
const mentionedPrincipalOnBehalf = (task) => isOnBehalfTask(task) && (task?.intake?.mentionedOpenIds?.length || 0) > 0
export const isReplyWithoutAt = (task) => task?.intake?.trigger === 'bot_reply' && task.intake.mentionedBot !== true && !mentionedPrincipalOnBehalf(task)
export const saidToOthers = (task, cls) => isReplyWithoutAt(task) && cls?.decision === 'ignore' && !cls?.reply

// 分类器写的「收到」不许替 bot 断言没核过的状态（11-04 b3）：分类只读、本轮什么都没测，ep-1014-d74f19「之前实测这条已经通了」（前文是缺反代没通）、
// ep-1024-9ebe13「你说存取一致那就对上了」（原始返回仍是转义的）都是这一句先说出去的。规则在提示里（lib/lark-classify-prompt reply），这里兜底：
// 分类器自己交代这句有没有断言、依据是哪次带时间的实测（解读字段 replyClaims）；断言了却没依据的整句换成不带断言的说法。
// 11-21 前按句过状态断言正则（STATUS_CLAIM_RE / CLAIM_TIME_RE）删句，代码替模型读它自己写的话（docs/plan/plan-next-2026-11-20.md 第 4 步末条）。
// 这两句是固定句（lark-outbound §6 说发群没有固定话术）：留着是因为前台已经被打回重写过一次还在断言没核过的状态（lib/lark-front-desk unsupportedSayNote），
// 原句从 aven 账号发出去就是替他说了假话；落地这一刻没有模型可再问，只能换成不带断言的一句。
export const CLAIM_DROPPED_TAIL = '这个我先核实下再回你'
// 只记一笔的单不会再有下文：换成「记下了」，不许诺核实。
export const CLAIM_DROPPED_NOTED = '好，记下了'
export const unsupportedClaim = (cls) => cls?.replyClaims?.asserts === true && !cls.replyClaims.source && Boolean(cls.reply)

export const sameIntentClassification = (left, right) =>
  ['decision', 'confidence', 'summary', 'reason'].every((key) => left?.[key] === right?.[key])

// 解读字段落地（docs/plan/plan-architecture-2026-11-19.md 不变式 1：代码只按模型读出来的结构化结果执行，权限由代码核）。
//   controlOnlyOf  本条只是在管它接着的那张单（结束 / 先放着 / 问进度）：不另开工，动作在 lib/lark-routes-intake 落到那张单上。
//                  别人说的要 high / medium 才算；负责人本人不看置信度。reopen 不在这里——它就是「接着做」，走延续并入。
//   commandOf      负责人本人下的指令（解读字段 command；11-21 由只管发版的 opsNowOf 扩成，docs/plan/plan-next-2026-11-20.md 第 2 步）：
//                  分类器只给负责人的话填，这里再核一次身份——负责人本人、对 bot 说的（私信、群里 @bot、私聊指示）。
//                  发版另守两条：私聊指示里不发（那条的去向是群），「改完再发」（when=after_change）不在这里、随改码单建发版单；
//                  纠错只认私信 / 私聊指示（纠错台账和重答都按私信走），纠错重答单本身不算。
export const CONTROL_ONLY = new Set(['close', 'pause', 'progress'])
export const controlOnlyOf = (task, cls) => (addressed(task) && !task.privateOrigin && CONTROL_ONLY.has(cls?.control) && may('control', task, cls) ? cls.control : null)
// 回 bot 消息没 @（群里在 bot 那条下面的话题里回）：结构上是回 bot 的，再看解读 reading.to 是不是对 bot 说的——
// aven 11-25 PR-02679 在 bot「部署到 dev 后就能看到」下面回「发 dev」，原来只认 @bot，发版指令被丢、按只读实测跑完回「私信我部署 dev」。
const toBot = (task, cls) => Boolean(task.privateOrigin) || task.chatType === 'p2p' || task.intake?.mentionedBot === true
  || (task.intake?.trigger === 'bot_reply' && cls?.reading?.to === 'bot')
export const commandOf = (task, cls) => {
  const command = cls?.command || null
  if (!command || !addressed(task) || !may('principal_command', task) || !toBot(task, cls)) return null
  // 负责人私聊指示里说「发 X」也算（aven 12-01：分身私信「Perry 说可以发 pre 了、发不发你定」，他回「可以，发 pre」被丢、回「记下了不用动手」）；
  // 发哪条分支照固定命令那套：他回的那张单 / 指示锚的那张单（applyOpsNow）。
  if (command.kind === 'ship' && command.when !== 'now') return null
  // 纠错重答单（correctionOf，lib/lark-principal-channel handlePrincipalCorrection）正文就是纠错指示，再读成纠错会一直重建自己。
  if (command.kind === 'correct' && ((task.chatType !== 'p2p' && !task.privateOrigin) || task.correctionOf)) return null
  return command
}
// QA 交来本需求的测试用例文档（解读字段 qaCases，aven 12-07 PR-02653）：对 bot / 分身说的、授权表 qa_cases_intake 放行（负责人，或别人说的读得准）、
// 认得出需求号（解读里的，没有用本单的项目号）才算。本条不另开工，落 ignored 记一笔，开跑由 lib/lark-intake-commands applyQaCasesIntake 交给 lib/lark-qa-run。
export const qaCasesOf = (task, cls) => {
  const qa = cls?.qaCases || null
  if (!qa || !addressed(task) || !may('qa_cases_intake', task, cls)) return null
  const projectId = qa.projectId || task?.project || null
  return projectId ? { projectId, docUrl: qa.docUrl || null } : null
}

// 本条原地变成运维单的两种（发版、发 pre 邮件）：固定动作排队给 worker（lib/lark-ops-run）；其余指令在 lib/lark-intake-commands 落到各自的处理上。
const OPS_COMMAND_KINDS = new Set(['ship', 'premail_send'])
export const isOpsCommand = (command) => OPS_COMMAND_KINDS.has(command?.kind)
// 运维单的原话写成固定命令（lib/lark-ops-task parseOpsAction 只认这个写法）：环境来自解读，分支 / 项目号从本条原话里取（标识符，不是语义）。
const SHIP_REF_RE = new RegExp(`(?<![\\w/-])((?:feature|feat|fix|hotfix|bugfix|chore|refactor)/[\\w.\\-/]+|${SHIP_REF_ID})(?![\\w-])`, 'i')
// 他原话里带了固定命令的「不等了 / 直接发」就带上（lib/lark-ship SHIP_SKIP_WAIT_RE），否则改写成「发 X」后闸门又接着等（11-30）。
// fallbackRef：他原话里没写号、也没回在哪张单下面时用（负责人私信会话认出来的需求）。
export const opsCommandText = ({ env, ownText = '', afterChange = false, fallbackRef = null }) => {
  const ref = SHIP_REF_RE.exec(String(ownText || ''))?.[1]?.replace(/[.,，。]+$/, '') || fallbackRef || ''
  const skip = !afterChange && SHIP_SKIP_WAIT_RE.test(String(ownText || ''))
  return `${afterChange ? '改好后 ' : ''}发 ${env}${ref ? ` ${ref}` : ''}${skip ? ' 不等了' : ''}`
}
// 发 pre 邮件的固定命令写法（lib/lark-ops-task parseOpsAction）：回的是哪封预览由 ingest 按回复关系记在 quotedPreMail 上（结构），没回复预览用解读里的需求号。
export const premailCommandText = ({ task, command }) => {
  const projectId = task?.quotedPreMail?.projectId || command?.projectId || null
  return `发 pre 邮件${projectId ? ` ${projectId}` : ''}`
}

// 代答单的道（task.twinLane，分类落地前由 lib/lark-twin-intake 按这份读法写上）是草稿 / 只看：不开工、不以他的身份出声（11-29 复查）。
// 草稿道挂成待他放行（同疑似：他回「继续任务 <id> 做」才开工、「就这样回」才发那句）；只看道静默结掉。他本人的话 / 私聊指示不受它管。
export const twinHoldOf = (task) => (isOnBehalfTask(task) && !principal(task) && !task.privateOrigin && (task.twinLane === 'draft' || task.twinLane === 'watch') ? task.twinLane : null)
export const intakeActionable = (task, classification, error) => {
  if (error || twinHoldOf(task)) return false
  const cls = classification || null
  const command = commandOf(task, cls)
  if (command) return isOpsCommand(command)
  if (qaCasesOf(task, cls)) return false
  if (controlOnlyOf(task, cls)) return false
  // 负责人私聊指示只是问进度 / 先放着（「好」「继续」对着在跑的那条）：不另开工，落到「照常在做 / 没动它」那句（lib/lark-routes-intake）。
  // 11-20 前在分类前用放行词表认（lark-principal-channel isBareGoAhead）。
  if (task?.privateOrigin && (cls?.control === 'progress' || cls?.control === 'pause')) return false
  // 负责人在答 bot 的提问（解读字段 answer，lib/lark-ask）：答案由提问那一处执行，这条私信不另开工（lib/lark-routes-intake）。
  if (principal(task) && cls?.answer) return false
  const decision = cls?.decision
  if (addressed(task)) {
    if (selfAnswerFor(task, cls)) return false
    if (principal(task)) {
      if (!TASK_DECISIONS.has(decision) || isRecordOnly(task, cls)) return false
      return isSure(cls)
    }
    if (decision === 'ignore') return !saidToOthers(task, cls) && isReadOnlyAsk(task, cls) && isSure(cls)
    if (!TASK_DECISIONS.has(decision) || cls.forMe === false || isRecordOnly(task, cls)) return false
    return isSure(cls)
  }
  return (decision === 'bug' || decision === 'requirement') && isSure(cls)
}

const trimmed = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null)

// 接着 bot 之前那条另起的任务（continues / relatedTaskId；交付物不同没并进去）带上那条的结论给 worker（11-03 livesite 回放：Howard
//「测试的tid 发出来」接着上一单实测，tid 只在那单的条目 / detailDoc 里，本单只看得到群里那句摘要，回了「去翻文档」）。答案 + 条目在前，整段截到上限。
export const PRIOR_CONCLUSION_MAX = 2000
// 那单真发过的请求（outcome.probes，lib/lark-report-render collectProbeLog）单独一段、单独上限，不被前面的长 detailDoc 截掉
//（11-04 回放 ep-1014-d74f19：引用 bot 实测卡片问「几点调的哪个接口 / 请求头参数 url」，结论里只有摘要，答成估个范围）。
export const PRIOR_PROBES_MAX = 2500
export const PROBE_RECORD_HEAD = '那单真发过的请求（时刻 · 命令 → 返回开头，token 已打码）：对方问请求时间 / url / 请求头 / 参数就照这里给原值，时间到秒并写明时区，这里没有的直说没有记录、不估范围'
export const priorConclusionOf = (prior) => {
  const outcome = prior?.outcome
  const lines = [
    // 执行器按 aven 口吻写、群里原样发的那句（outcome.say.text，11-21）：对方接着问的往往就是它。
    outcome?.say?.text ? `群里回的：${outcome.say.text}` : null,
    outcome?.report?.answer || outcome?.groupReply || outcome?.summary,
    ...(outcome?.report?.items || []).map((item) => (item?.name ? `- ${item.name}${item.note ? `：${item.note}` : ''}` : null)),
    outcome?.detailDoc ? `详细：\n${outcome.detailDoc}` : null,
  ].filter(Boolean)
  const probes = renderProbeLog(outcome?.probes)
  if (!lines.length && !probes) return null
  const text = [lines.join('\n').slice(0, PRIOR_CONCLUSION_MAX), probes ? `${PROBE_RECORD_HEAD}：\n${probes}`.slice(0, PRIOR_PROBES_MAX) : null].filter(Boolean).join('\n')
  return { taskId: prior.id, summary: prior.summary || null, text }
}

// 负责人现在下的发版 / 发 pre 邮件指令：本条变成运维单（固定动作，lib/lark-ops-run），原话换成固定命令写法，回执 / 结果只私信他（去向表）。
// 没写分支 / 项目号时发哪条分支：他回复的那张结果卡的单（quotedTaskId），没有就是这句话接着的 / 落在的那张单——和固定命令回在结果卡下同一口径。
const applyOpsNow = (task, { cls, command, now, lookup = () => null }) => {
  const sourceId = task.quotedTaskId || cls.continues || task.intake?.anchorTaskId || null
  const source = sourceId && sourceId !== task.id ? lookup(sourceId) : null
  if (source) {
    task.quotedTaskId = source.id
    if (source.branch) task.quotedBranch = source.branch
    if (source.project) task.quotedProject = source.project
  }
  // 私聊指示里说的（发版、发 pre 邮件）：运维单归回他那条私信——发令人是他、回执 / 结果在私信（lib/lark-ops-run 只认负责人发的）；归到哪问去向表。
  if (isPrivateInstruction(task)) {
    Object.assign(task, privateInstructionHomeOf(task))
    delete task.privateOrigin
  }
  task.intake = { ...task.intake, required: false, classification: cls, error: null, resolvedAt: now }
  task.claimedAt = null
  delete task.priorConclusion
  delete task.quotedConclusion
  task.commandType = 'ops'
  task.commandTypeSource = 'classified'
  task.text = command.kind === 'premail_send' ? premailCommandText({ task, command }) : opsCommandText({ env: command.env, ownText: ownMessageText(task.text), fallbackRef: cls.session && !source ? command.projectId : null })
  task.summary = task.text
  task.contract = deriveContract(task)
  task.updatedAt = now
  return { actionable: true, ops: true, command: command.kind, suspected: false, recordOnly: false, selfAnswer: false, askBack: false, control: null, requeue: true }
}

// 其余负责人指令（日报 / QA 用例 / 纠错 / 扩大范围）：本条不开工，落 ignored 记一笔，动作由 lib/lark-intake-commands 按 kind 交给原有的处理。
const applyCommandOnly = (task, { cls, command, now }) => {
  task.intake = { ...task.intake, required: false, classification: cls, error: null, resolvedAt: now }
  task.claimedAt = null
  delete task.priorConclusion
  delete task.quotedConclusion
  task.status = 'ignored'
  task.result = `负责人指令：${command.kind}`
  task.continues = trimmed(cls.continues, 80)
  task.updatedAt = now
  return { actionable: false, command: command.kind, suspected: false, recordOnly: false, selfAnswer: false, askBack: false, control: null, requeue: false }
}

// QA 交来的用例文档：同其余指令，本条落 ignored 记一笔（回 QA 的那句和开跑在 lib/lark-routes-intake → lib/lark-intake-commands applyQaCasesIntake）。
const applyQaCasesOnly = (task, { cls, qaCases, now }) => {
  task.intake = { ...task.intake, required: false, classification: cls, error: null, resolvedAt: now }
  task.claimedAt = null
  delete task.priorConclusion
  delete task.quotedConclusion
  task.status = 'ignored'
  task.result = `QA 用例文档：${qaCases.projectId}${qaCases.docUrl ? ` ${qaCases.docUrl}` : ''}`
  task.continues = trimmed(cls.continues, 80)
  if (trimmed(cls.summary, 80)) task.summary = trimmed(cls.summary, 80)
  task.updatedAt = now
  return { actionable: false, qaCases, suspected: false, recordOnly: false, selfAnswer: false, askBack: false, control: null, requeue: false }
}

// 返回 { actionable, suspected, recordOnly, selfAnswer, askBack, control, requeue }：requeue=true 由 store 换代排队（requeueTask 在 store 闭包里）。
// lookup(id) 由 store 给（按 id 取别的任务），用来带上接着的那条的结论。
// 前台判的工作单落到单上（工作单的唯一写处之一，__tests__/lark-work-order.test.mjs WRITERS）：收口形状、核需求号在不在候选里，再按它定单上的 project。
// 分身判过、放行后接着做的单（by=twin，lib/lark-twin-takeover 原样带过来）不覆盖：判过一次就往下传，不另判。
// 没摆过候选的旧单（没有 projectCandidates 字段）不核候选，只核需求号格式。等的事项键（waitFor.subjects）只认 task.subjectCandidates 里的（aven 12-09）。
export const landWorkOrder = (task, cls, now) => {
  if (task.workOrder?.by === 'twin' || !cls?.workOrder) return null
  // 等的事项键只留本条候选里的（入口没摆候选的 = 一个都不收，前台也看不到候选，lib/lark-subject-keys pickSubjects）。
  // 负责人私信会话（cls.session）是查了分支 / 需求才定的号，入口那份候选里可能没有：只核格式。
  const order = normalizeWorkOrder(cls.workOrder, { by: 'front', candidates: !cls.session && Array.isArray(task.projectCandidates) ? task.projectCandidates : null, subjectCandidates: Array.isArray(task.subjectCandidates) ? task.subjectCandidates : [], now: Date.parse(now) || Date.now() })
  if (!order) return null
  task.workOrder = order
  const project = projectAfterFront(task, order)
  if (project !== (task.project || null)) {
    task.project = project
    if (project) task.projectVia = 'front'
    else delete task.projectVia
  }
  return order
}

// 前台判的工作单许了「等 X 来了再做」（workOrder.owes.when = after，aven 12-09 docs/plan/plan-subject-waits-2026-12-09.md）：原先没人登记在等，
// 东西来了也接不上（只有分身草稿放行那条路会登记，lib/lark-twin-takeover openDraftFollowUp → lib/lark-twin-owes registerWorkAfter）。
// 在前台判的这一方落地处按同一个单形登记，drafted = 本条消息的形状（等到了照原来的路开下文单，回在本条下面）。纯函数，返回 { drafted, owes } 或 null。
// 不登记的：本条不是前台判的 / 没许 after；本条在回一张在等单（那边自己接）；本条要开工 / 落成指令（执行器交付时自己写 task.waits）；
// 负责人本人发的（他许给自己的不用盯）；私聊（只登记群里的话，私聊的许诺走分身草稿那条）。
export const frontWorkAfterOf = ({ task, outcome = {}, reply = null }) => {
  const order = task?.workOrder
  const owes = order?.by === 'front' && order.owes?.when === 'after' ? order.owes : null
  if (!owes || task.intake?.waitReply || task.fromPrincipal || task.chatType === 'p2p' || !task.chatId) return null
  if (outcome.alreadyResolved || outcome.actionable || outcome.ops || outcome.command || outcome.qaCases || outcome.control) return null
  const id = task.messageId || task.id
  const drafted = {
    id, chatId: task.chatId, thread: task.replyTarget?.inThread ? task.threadRootId || null : null,
    source: 'group', venue: task.twinVenue || 'group', outside: false, chatName: task.chatName || null,
    sender: task.operator || null, senderName: task.operatorName || null,
    draft: reply || null, followUp: owes.todo, owes, workOrder: order,
  }
  return { drafted, owes }
}

// 登记那一步（异步，lib/lark-routes-intake 落地时调，不等它）：没有事项键又认不出等谁（或等的就是负责人自己）的不登记——
// 负责人自己说的话从来不算等到，这种单谁也等不到、只会到期静默结掉，白占一张、还拉低兑现率。返回 { ok, waitId?, existing?, reason? } 或 null（不该登记）。
export const registerFrontWorkAfter = async ({ config = {}, store, task, outcome = {}, reply = null, deps = {} }) => {
  const workAfter = frontWorkAfterOf({ task, outcome, reply })
  if (!workAfter) return null
  const { owes, drafted } = workAfter
  const subjects = owes.waitFor?.subjects || []
  const who = owes.waitFor?.who || null
  const person = !subjects.length && who ? await (deps.resolvePerson || resolvePerson)(who, { task: { project: task.workOrder?.project || null }, config }).catch(() => null) : null
  const out = !subjects.length && (!person?.openId || isPrincipal(config, person.openId))
    ? { ok: false, reason: who ? `认不出要等的「${who}」或等的是负责人` : '没写等谁、也没有事项键' }
    : await (deps.registerWorkAfter || registerWorkAfter)({ config, store, drafted, owes })
  console.log(`[lark-gateway] 分类落地 ${task.id}：前台许了等着做（${owes.todo.slice(0, 40)}）${out?.ok ? `，登记在等 ${out.waitId}${out.existing ? '（已有）' : ''}` : `，不登记（${out?.reason || '?'}）`}`)
  return out
}

export const applyIntakeClassification = (task, { classification, error, now = new Date().toISOString(), lookup = () => null }) => {
  // 本条在回一张在等单（lib/lark-wait-reply）：模型读成「还在处理」（waitReply=progress）就不开工、只贴表情接住；记到那张在等单上由落地做（noteWaitReply）。
  const { cls: replied, verdict: waitReply } = error ? { cls: classification, verdict: null } : applyWaitReply({ task, cls: classification || null })
  const cls = replied || null
  if (cls && !error) landWorkOrder(task, cls, now)
  const actionable = intakeActionable(task, cls, error)
  const command = error ? null : commandOf(task, cls)
  const control = error ? null : controlOnlyOf(task, cls)
  if (command) return isOpsCommand(command) ? applyOpsNow(task, { cls, command, now, lookup }) : applyCommandOnly(task, { cls, command, now })
  const qaCases = error || twinHoldOf(task) ? null : qaCasesOf(task, cls)
  if (qaCases) return applyQaCasesOnly(task, { cls, qaCases, now })
  const isAddressed = addressed(task)
  const taskDecision = TASK_DECISIONS.has(cls?.decision)
  // 判 ignore 却被放行的（只读活归别人）：它写的 reply 多半是「找 xx 联调」的推托，不能当「收到」发出去，改用固定句。
  const overridden = actionable && cls?.reply && cls.decision === 'ignore'
  task.intake = {
    ...task.intake,
    required: false,
    classification: overridden ? { ...cls, reply: null, replyDropped: cls.reply } : cls,
    error: error ? String(error).slice(0, 1000) : null,
    resolvedAt: now,
    ...(waitReply ? { waitReply } : {}),
  }
  task.claimedAt = null
  // 只写不清会让重新分类后还带着上一次分类接着的那单（11-03 第二次 review #5）：每次落态先清，开跑且查到 prior 再带上。
  delete task.priorConclusion
  delete task.quotedConclusion
  let contract = null
  if (cls && !error) {
    // 任务契约只在这里算一次（livesite P2）：交付什么、怎样算完成，后面各处都读它。要在 intake.classification 落上之后算。
    contract = deriveContract(task)
    if (contract) task.contract = contract
    // waitsFor：分类器的自由文本（「等 X 再做」），只当展示（执行器提示 / 解读里的 waiting），不参与任何分支；在等谁的判断只看 task.waits（lib/lark-delivery 交付时写，12-01 C6）。
    task.waitsFor = trimmed(cls.waitsFor, 120)
    if (!task.topic && trimmed(cls.topic, 60)) task.topic = trimmed(cls.topic, 60)
    task.continues = trimmed(cls.continues, 80)
    task.relatedTaskId = trimmed(cls.relatedTaskId, 80)
  }
  const lane = !error && cls ? twinHoldOf(task) : null
  // 草稿道是「拟好回话 / 转他本人，等他看」：读局面读成寒暄应声（reading.act=social，没有请求）就没什么要他看的，按只看不出声收掉，
  // 不挂成疑似进「等你决定的」（aven 12-02：Wendy「我看到群里最后的消息了」、Nora「靠」被列成待办）。decision=ignore 不能当这个信号：
  // 它也包括「转他本人处理」（Nora「帮我喊一下亨利」，act=instruct），那种得他看到。
  const hold = lane === 'draft' && cls.reading?.act === 'social' ? 'watch' : lane
  if (hold) {
    if (trimmed(cls.summary, 80)) task.summary = trimmed(cls.summary, 80)
    Object.assign(task, hold === 'draft'
      ? { status: 'waiting_confirmation', suspected: true, twinHeld: true, parkedAt: now, parkedRemindedRound: 99, waitRound: (task.waitRound || 0) + 1, result: `代答单按道表走草稿道，等 aven 放行（${cls.decision || '-'}）：${cls.summary || ''}` }
      : { status: 'ignored', result: lane === 'draft' ? `代答单是寒暄应声，不挂待放行：${cls.summary || ''}` : '代答单按道表只看，不出声' })
    task.updatedAt = now
    return { actionable: false, suspected: false, recordOnly: false, selfAnswer: false, askBack: false, control: null, requeue: false, twinHold: hold }
  }
  // 非负责人自答要 high / medium（11-03 合入前 review）：low 照旧落疑似私信负责人；负责人本人不看置信度。
  const selfAnswer = !error && !control && isAddressed && may('self_answer', task, cls) && cls?.decision === 'question' && contract?.selfAnswer === true
  const recordOnly = !error && !control && !actionable && !selfAnswer && isAddressed && isRecordOnly(task, cls)
  const askBack = !error && !control && !actionable && !selfAnswer && !recordOnly && isAddressed && may('ask_back', task) && taskDecision && cls.confidence === 'low'
  // 负责人自己 @ 的 low 已经被 askBack 接走，这里不用再区分是不是负责人。
  const suspected = !error && !control && !actionable && !selfAnswer && !askBack && !recordOnly && taskDecision && (isAddressed
    ? cls.forMe !== false && cls.confidence === 'low'
    : (cls.decision === 'api_reply' || cls.decision === 'question') && isSure(cls))
  // 要发出去当「收到」/「记下了」的那句断言了没依据的状态：整句换掉（自答 / 追问是在答 / 问，不动；ignore 的回话不动）。
  if ((actionable || suspected || recordOnly) && !overridden && unsupportedClaim(cls)) {
    task.intake.classification = { ...task.intake.classification, reply: recordOnly ? CLAIM_DROPPED_NOTED : `好，${CLAIM_DROPPED_TAIL}`, replyDropped: cls.reply }
  }
  const summary = trimmed(cls?.summary, 80)
  if (selfAnswer) {
    task.status = 'answered'
    task.selfAnswered = true
    task.result = trimmed(cls.reply, 400) || summary || ''
    if (summary) task.summary = summary
  } else if (actionable) {
    if (summary) task.summary = summary
    const priorId = task.continues || task.relatedTaskId
    const prior = priorId === task.id ? null : priorConclusionOf(lookup(priorId))
    if (prior) task.priorConclusion = prior
    // 引用的是 bot 自己的消息（ingest 按回执查到出自哪单，task.quotedTaskId）而分类器没接那单：那单的结论和请求记录也带上。
    const quotedId = task.quotedTaskId || null
    const quoted = quotedId && quotedId !== task.id && quotedId !== priorId ? priorConclusionOf(lookup(quotedId)) : null
    if (quoted) task.quotedConclusion = quoted
    // 提问：只读作答（status），答案回群；须先于「api_reply 按 api」，否则提问被当改代码工单（livesite #38）。
    if (cls.decision === 'question' && !task.commandType) {
      task.commandType = 'status'
      task.commandTypeSource = 'explicit'
    }
    if (cls.decision === 'api_reply' && !task.commandType) {
      task.commandType = 'api'
      task.commandTypeSource = 'explicit'
    }
  } else if (askBack) {
    // 负责人自己 @ 的、分类器拿不准：把它的追问发给他，挂着等他下一条私信锚回；parkedRemindedRound=99 让催办器不碰。
    task.status = 'waiting_confirmation'
    task.askBack = true
    task.parkedAt = now
    task.parkedRemindedRound = 99
    task.waitRound = (task.waitRound || 0) + 1
    task.result = trimmed(cls.reply, 400) || summary || ''
    if (summary) task.summary = summary
  } else if (suspected) {
    // 疑似：不开跑，挂待确认，由负责人在私聊里一句「继续任务 <id> 做」放行；不催办，48h 自动关。
    task.status = 'waiting_confirmation'
    task.suspected = true
    task.parkedAt = now
    task.parkedRemindedRound = 99
    task.waitRound = (task.waitRound || 0) + 1
    task.result = `疑似需要处理但没把握（${cls.decision} / ${cls.confidence}）：${cls.summary || ''}\n理由：${cls.reason || ''}`
    if (summary) task.summary = summary
  } else if (recordOnly) {
    // 只记一笔：一句中性确认就结单；不私聊、不开 worktree（livesite #74）。
    task.status = 'ignored'
    task.recordOnly = true
    task.result = `只记一笔：${cls.summary || ''}`
    if (summary) task.summary = summary
  } else {
    task.status = error ? 'intake_failed' : 'ignored'
    if (control) task.result = `对接着的那张单：${control}`
  }
  task.updatedAt = now
  return { actionable, suspected, recordOnly, selfAnswer, askBack, control, requeue: actionable }
}

// PTC 开工只限 aven / Marlow / Ralph（aven 12-01，授权表 ptc_start）：一趟约 2.5 小时、改几十上百个文件，别人发的 PRD 不直接开。
// 停法复用疑似单（上面 suspected 那支）：挂待确认、私信负责人，他回「继续任务 <id> 做」放行——疑似单只有负责人能放行（release_suspect，
// 控制通道 / 并单都按它核），放行后续跑照常按 PTC 跑（isPtcTask 是纯结构，不变；suspected 标记续跑后还在，worker 不再核发起人）。
// 只看结构：这单要不要按 PTC 开工（isPtcTask）+ 谁发的（task.operator / 入口按身份记的 fromPrincipal）。store.resolveIntake 已经换代排上队，
// 调用方（lib/lark-routes-intake）在同一个同步段里调，worker 领不到；返回 true = 改成了疑似单（task 就地改，持久化由调用方）。
// continues()：这条是不是在续一张已有的单（会并进去当补充），是就不拦、照并单走；people 只给单测注入。
export const holdPtcStart = (task, { config = {}, people = null, continues = () => null, now = new Date().toISOString() } = {}) => {
  if (task?.status !== 'queued' || !isPtcTask(task)) return false
  if (canTrigger({ action: 'ptc_start', config, sender: task.operator || null, fromPrincipal: task.fromPrincipal === true, people })) return false
  if (continues()) return false
  Object.assign(task, {
    status: 'waiting_confirmation',
    suspected: true,
    ptcHeld: true,
    parkedAt: now,
    parkedRemindedRound: 99,
    waitRound: (task.waitRound || 0) + 1,
    result: `新需求按 PTC 开工只限 aven / Marlow / Ralph 发起，这条先等负责人放行：${task.summary || ''}`.trim(),
    updatedAt: now,
  })
  return true
}
