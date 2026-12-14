/**
 * 执行结束 → 回写网关的结构化结果 task.outcome（worker only；11-01 对话层，母本是 livesite lark-run-report）。
 *
 * 为什么：出口要说人话，就不能再靠正则去「读」结果文本（livesite I4）；worker 把 summary / blockers / report / 分支 / 改了几个文件
 * 一次装成结构化 outcome 随 status 回写，网关只渲染。文本 result 仍并存（审计、lark-bot status、旧任务兜底）。
 * 三件事：
 *   · buildOutcome：AI 结果 + 实际改动 + 本轮会话证据 → outcome；report 里自称实测（pre / browser）但会话里没跑过的降「待验证」。
 *   · mapStatusForContract：按契约把 AI 状态映射成网关状态——代答 / 实测「查不到 / 没测通」也是 done（答案就是结论），
 *     不再落 blocked 去催办（11-01 真机：「test / pre 是否一样」答对了却发成「无需改动」卡）。
 *   · outcomeFromWorkerFailure：worker 自产的失败（质量闸 / 终检 / 提交失败）也有同形 outcome。
 */

import { applyEnvCheck } from './lark-env-target.mjs'

export { checkEnvTarget } from './lark-env-target.mjs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { normalizeApiBlocker, normalizeResultImages, normalizeApiDoc } from './lark-api-doc-shape.mjs'
import { normalizeEnvDown } from './lark-env-down-ask.mjs'
import { DEFAULT_BROWSER_PATTERN, applyRunEvidence, outcomeSpeakOf, collectProbeLog, collectRunEvidence, needsTestedEvidence, normalizeReport, normalizeSay, unsupportedSay } from './lark-report-render.mjs'
import { handbackGap } from './lark-say-handback.mjs'
import { claudeProjectKey } from './lark-task-runner-support.mjs'
import { gatewayStatusForAiStatus } from './lark-status-meta.mjs'
import { contractConflictOf } from './lark-work-order.mjs'

// detailDoc 是结果顶层字段，但执行器常把它写进 report 里（livesite #88）。两处都认，顶层优先。
const docText = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null)
export const detailDocOf = (result) => docText(result?.detailDoc) || docText(result?.report?.detailDoc)

// envCheck：点名环境 vs 本轮真打过的环境（lib/lark-env-target.checkEnvTarget）；不匹配时结论前明说、实测通过降成待验证。
// task：交付物是实测结论的任务（实测 / 部署复测）按严格的证据规则核（lib/lark-report-render「证据规则」）；不传按一般任务。
// say（执行器按 aven 口吻写好的话）说了环境现状却站不住的（lib/lark-report-render unsupportedSay；worker 已续会话让它重写过一次，lib/lark-say-pass）：
// 收回不用、记下理由（sayDropped），出口按没写 say 处理——不由代码删字改字。自称做不了 / 把活推回给 aven 的同样收回（lib/lark-say-handback，aven 11-24）。
const supportedSayOf = ({ aiResult, evidence, envCheck, task, config }) => {
  const say = normalizeSay(aiResult?.say)
  const gap = handbackGap(say?.text, { config }) || unsupportedSay({ say, report: normalizeReport(aiResult?.report), evidence, strict: needsTestedEvidence(task), envCheck })
  return gap ? { say: null, sayDropped: gap } : { say, sayDropped: null }
}
export const buildOutcome = ({ aiResult, status = null, actualChangedFiles = [], change = null, evidence = null, warnNotes = [], envCheck = null, task = null, cause = null, lateSeen = null, config = {} }) => ({
  ...supportedSayOf({ aiResult, evidence, envCheck, task, config }),
  kind: 'ai',
  summary: docText(aiResult?.summary),
  nextStep: docText(aiResult?.nextStep),
  failureKind: aiResult?.failureKind ?? null,
  owner: docText(aiResult?.owner),
  warnings: [...(Array.isArray(aiResult?.warnings) ? aiResult.warnings : []), ...warnNotes].filter(Boolean),
  blockers: Array.isArray(aiResult?.blockers) ? aiResult.blockers.filter(Boolean) : [],
  noChangeReason: aiResult?.noChangeReason ?? null,
  // 设计如此的依据原文（分诊 basis）：网关改 bug 表时写进备注（lib/lark-bug-as-designed）。
  basis: docText(aiResult?.basis),
  // 分析阶段定的原因（causeNote）：bug 表修完时写进备注「原因 + 怎么修」（lib/lark-bug-remark-io，aven 11-23）。
  cause: docText(cause),
  // 停下等别人（产品 / 后端）时，别人定完 / 做完前端还要不要改：false → bug 表负责RD 去掉我（lib/lark-bug-waiting-note）。
  webChangeAfter: typeof aiResult?.webChangeAfter === 'boolean' ? aiResult.webChangeAfter : null,
  otherPortsPending: Array.isArray(aiResult?.otherPortsPending) ? aiResult.otherPortsPending.map((p) => String(p || '').trim()).filter(Boolean) : null,
  // 验退单的修复进没进该环境（worker 用 git 定，lib/lark-triage envFixStateOf）：{ env, commits, inEnv }
  envFix: aiResult?.envFix && typeof aiResult.envFix === 'object' ? { env: aiResult.envFix.env || null, commits: Number(aiResult.envFix.commits) || 0, inEnv: typeof aiResult.envFix.inEnv === 'boolean' ? aiResult.envFix.inEnv : null } : null,
  taskState: aiResult?.taskState ?? null,
  rootCauseLayer: aiResult?.rootCauseLayer ?? null,
  report: applyEnvCheck(applyRunEvidence(normalizeReport(aiResult?.report), evidence, { strict: needsTestedEvidence(task) }), envCheck),
  groupReply: docText(aiResult?.groupReply),
  detailDoc: detailDocOf(aiResult),
  apiDoc: normalizeApiDoc(aiResult?.apiDoc),
  apiBlocker: normalizeApiBlocker(aiResult?.apiBlocker),
  // 部署复测碰上环境接口报错（lib/lark-archive-retest envDownAiResult）：网关据此回群 @ 后端（lib/lark-env-down-post）
  envDown: normalizeEnvDown(aiResult?.envDown),
  images: normalizeResultImages(aiResult?.images),
  followUps: Array.isArray(aiResult?.followUps) ? aiResult.followUps : null,
  probes: evidence?.probes?.length ? evidence.probes : null,
  changedFiles: actualChangedFiles.length ? actualChangedFiles : null,
  change: change ? { committed: Boolean(change.committed), gate: change.gate || null, reason: change.reason || null } : null,
  // 群里怎么说（工作单 speak）+ 工作单不对的冲突（aven 12-08 判断标准收口：执行器不改工作单，不对就报、停下）
  speak: outcomeSpeakOf(aiResult),
  contractConflict: contractConflictOf(aiResult?.contractConflict),
  text: null,
  // 交结果前核到、已按它改过结论的新消息（lib/lark-late-messages 记在 aiRun.lateSeen）：网关据此换回复目标（lib/lark-task-merge foldLateSeen）
  ...(Array.isArray(lateSeen) && lateSeen.length ? { lateSeen } : {}),
  aiStatus: aiResult?.status || status || null,
})

// worker 自产失败 / 阻塞（质量闸、终检、提交失败、needs_review、需求闸）：summary 一句 + 可选 blockers / nextStep。
// carry：AI 这轮已经写好的回话（report / groupReply / detailDoc）。终检这类 worker 闸拦下的是「提交」，不是「回答」——
// 带上它，出口按「没做成的改码单写了回复」扣成草稿私信负责人（回「就这样回」发群），不再整轮丢掉
//（11-17 PR-02418：别的会话 amend 了同一工作区的提交，git 身份终检判失败，已写好给 Neil 的 md 转写和给 Toby 的 test 复测一个字没出去）。
export const outcomeFromWorkerFailure = ({ summary, blockers = [], nextStep = null, kind = 'worker', change = null, failureKind = null, carry = null }) => ({
  kind,
  summary: docText(summary),
  nextStep: docText(nextStep),
  failureKind,
  owner: null,
  warnings: [],
  blockers: blockers.filter(Boolean),
  noChangeReason: null,
  taskState: null,
  rootCauseLayer: null,
  report: carry ? normalizeReport(carry.report) : null,
  groupReply: carry ? docText(carry.groupReply) : null,
  say: carry ? normalizeSay(carry.say) : null,
  detailDoc: carry ? detailDocOf(carry) : null,
  apiDoc: null,
  apiBlocker: null,
  followUps: null,
  changedFiles: null,
  change: change ? { committed: Boolean(change.committed), gate: change.gate || null, reason: change.reason || null } : null,
  speak: carry ? outcomeSpeakOf(carry) : null,
  contractConflict: null,
  text: null,
})

// 改码单的交付到本地为止（aven 11-10，PR-02263：回群列了「❌ dev / test 环境实测：还在 feature 分支上、没合进 dev / test 部署，部署后由 QA 验收」）。
// 提示里已有驾驶规则（lark-worker-prompts SHIP_SCOPE_RULE），执行器还是列了的那条要标 scope=after_delivery，这里整条去掉。
// 11-21 前是 SHIP_PENDING_RE 读条目原文（「由 QA 验收 / 提测后 / 没合进 dev / 由 Worker 提交 / 打 Label 后」，11-17 PR-02374 换个说法又漏一条），
// 现在只看执行器交的 scope，不读句子；对方后端「还没发到 test」这类对接复测条目是本轮复测的，标 this_round，不碰。
export const dropAfterDeliveryItems = (report) => {
  if (!report?.items?.length) return report
  const items = report.items.filter((item) => item.scope !== 'after_delivery')
  if (items.length === report.items.length) return report
  return items.length || report.answer ? { ...report, items } : null
}

// 按契约映射状态（plan §4.3）。answerLike = answer / verification：答案就是交付物，查不到 / 没测通照样 done，answer 写明；
// failed 只留工具 / 环境 / 权限类（requirement 类失败对代答没意义，也转 done）。change / ops / 无契约：原样。
export const mapStatusForContract = ({ contract, aiStatus, outcome }) => {
  const deliverable = contract?.deliverable || null
  const gateway = gatewayStatusForAiStatus(aiStatus)
  // 执行器报工作单冲突：任务停下（blocked），不按契约改成「答完了」——交付只私信 aven 冲突在哪（lib/lark-delivery）。
  if (outcome?.contractConflict) return { status: 'blocked', outcome }
  if (deliverable !== 'answer' && deliverable !== 'verification') {
    const report = dropAfterDeliveryItems(outcome?.report)
    return { status: gateway, outcome: report === outcome?.report ? outcome : { ...outcome, report } }
  }
  const next = { ...outcome }
  const ensureAnswer = (fallback) => {
    if (next.report?.answer || next.report?.items?.length || next.groupReply) return
    next.report = { subject: next.report?.subject || null, answer: next.summary || fallback, items: [] }
  }
  if (aiStatus === 'done' || aiStatus === 'done_with_warnings') {
    ensureAnswer('已经看过了，结论见上。')
    return { status: 'done', outcome: next }
  }
  if (aiStatus === 'failed' && ['tool', 'env', 'permission'].includes(outcome?.failureKind)) {
    return { status: 'failed', outcome: next }
  }
  // no_change_needed / blocked / waiting_confirmation / requirement 类 failed：结论就是「查不到 / 没测通 / 得问谁」，照常回答。
  const reasons = (next.blockers || []).filter(Boolean)
  const head = deliverable === 'verification' ? '这次没测通' : '查不到'
  const answer = next.summary || `${head}：${reasons.join('；') || '缺少必要信息'}`
  next.report = next.report?.answer
    ? next.report
    : { subject: next.report?.subject || null, answer, items: [...(next.report?.items || []), ...reasons.map((name) => ({ mark: 'not_done', name, note: '', evidence: 'none' }))] }
  next.blockers = []
  return { status: 'done', outcome: next }
}

// 本轮会话（分析 + 实施，续会话时是同一份）里真跑过的探针 / 浏览器次数；只有 claude 落盘会话记录，别的执行器返回 null（不核）。
export const runEvidenceFor = ({ aiRun, cwd, verify = null, claudeHome = join(homedir(), '.claude') }) => {
  const ids = [...new Set([aiRun?.implementation?.analysisSessionId, aiRun?.analysisSessionId, aiRun?.sessionId].filter(Boolean))]
  if (!ids.length || !cwd) return null
  const sessionFiles = ids.map((id) => join(claudeHome, 'projects', claudeProjectKey(cwd), `${id}.jsonl`))
  const browserPattern = verify?.browserPattern ? new RegExp(verify.browserPattern, 'i') : DEFAULT_BROWSER_PATTERN
  const evidence = collectRunEvidence({ sessionFiles, probeCommand: verify?.probeCommand || null, browserPattern })
  // 真发过的请求（时刻 / 命令 / 返回开头）随结果存下来，下一单接着它或引用它时带给执行器（collectProbeLog，11-04 回放 ep-1014-d74f19）。
  const probes = evidence ? collectProbeLog({ sessionFiles, probeCommand: verify?.probeCommand || null }) : []
  return probes.length ? { ...evidence, probes } : evidence
}

