/**
 * task-runner 的纯步骤（11-02：给 createTaskRunner 开 deps 注入点时从 lark-task-runner 拆出，体量预算）：
 * worker 自产失败的 summary 行、WIP 改路由提示、审计里的 workContext 快照、完成卡的系统实测栏、收尾提交（createWorkFinalizer）、AI 跑完后的续会话补救（runResultPasses）。
 * 这里不直接碰 git / 审计 / 页面验证服务：都由 runner 解析好的 deps 传进来，单测用假件驱动同一段真实控制流。
 */

import { demotedChecks, recordCheckRuns } from './lark-check-ledger.mjs'
import { codeRulesReceiptOf } from './lark-code-rules.mjs'
import { COMMIT_MODES, resolveCommitMode } from './lark-commit-policy.mjs'
import { assessDoneResult, qualityGateReceiptOf } from './lark-quality-gate.mjs'
import { formatWorkerVerificationLine } from './lark-final-verification.mjs'
import { appendPublicCompletionEvidence } from './lark-worker-results.mjs'
import { BASE_REF } from './lark-worker-git.mjs'
import { waveSpecEditsOf } from './lark-wave-red.mjs'
import { sendPrincipalNote, sendReply } from './lark-group-exit.mjs'
import { tempWorktreeContextFor } from './lark-work-context.mjs'
import { progressTargetFor } from './lark-outbound-routes.mjs'
import { hasRunEvidence } from './lark-report-render.mjs'
import { buildOutcome, checkEnvTarget, mapStatusForContract, runEvidenceFor } from './lark-run-report.mjs'
import { formatStructuredAiResult } from './lark-ai-result-text.mjs'
import { recordArchiveDelta } from './lark-archive.mjs'
import { releaseBugFix } from './lark-bug-claim.mjs'
import { applyArchiveRetest, archiveRetestAiResult, archiveRetestEnvOf, deployCheckStopAiResult, envDownAiResult, needsModel, retestSummaryLine } from './lark-archive-retest.mjs'

// 续会话补救的缺省实现（runner 的 REAL_DEPS 从这里取，单测按名字换假件）。
export { runCosmeticFixPass } from './lark-cosmetic-diff.mjs'
export { runLateMessagesPass } from './lark-late-messages.mjs'
export { runArchiveRetest } from './lark-archive-retest-run.mjs'
export { applyArchiveRetest } from './lark-archive-retest.mjs'
export { runVerifyFixPass } from './lark-verify-fix.mjs'
export { runFixReviewPass } from './lark-fix-review.mjs'

/**
 * 本单的扫描基线（规范闸 enforceCodeQuality、规则扫描 code-rules 共用，只在这里定）：开工时锁定的 HEAD（executionIdentity.headSha）。
 * 扫描只看「开工时的 HEAD → 现在的工作区」，需求分支上开工前已有的提交（人写的、上一单的）不归这单，命中了也不拦（11-29 复查 P1：
 * 原来规则扫描传的是 workContext.baseRef，只有隔离 worktree 才有；需求 worktree 上为空，扫描器退回和 origin/online 的 merge-base，
 * 文件级求交后分支旧提交里的 error 会拦这单）。没锁到身份（只读）退回 baseRef，再没有给 null（调用方各自的默认）。纯函数。
 */
export const taskScanBaseOf = ({ state, workContext } = {}) => state?.executionIdentity?.headSha || workContext?.baseRef || null

// worker 终检：哪道检查有拦截权看检查表（lib/lark-check-policy：只剩提交前提），每次结果记账（lib/lark-check-ledger，aven 11-27）。
// 没过但没拦的那几项（交回去改过还红的、只记的）：照常往下走，结论的提醒里各带一句。返回终检回执。
// 下面四个 judge / run 的 evidence：这次的审计 json 路径（auditContext.jsonPath），没过的那行账带上，判的人去那里看全文。
export const runWorkerVerification = async ({ d, task, aiRun, evidence = null, ...options }) => {
  const receipt = await d.runFinalVerification(options)
  ;(d.recordCheckRuns || recordCheckRuns)({ task, receipt, evidence })
  for (const note of receipt.ok ? receipt.notes || [] : []) {
    console.warn(`[lark-worker] ${task.id} ${note.text}`)
    if (aiRun?.result) aiRun.result.warnings = [...(Array.isArray(aiRun.result.warnings) ? aiRun.result.warnings : []), note.text]
  }
  return receipt
}

// 规则扫描（PTC code-rules，终检之后跑）：只记不拦（lib/lark-check-policy，12-09 D4），每次扫描记账；命中进 warnNotes（结论里带一句）。返回 codeRulesReceiptOf 的回执。
export const judgeCodeRulesScan = ({ d, task, summary, changedFiles, diffHash = null, warnNotes = [], evidence = null }) => {
  const receipt = codeRulesReceiptOf({ summary, changedFiles, diffHash })
  ;(d.recordCheckRuns || recordCheckRuns)({ task, receipt, evidence })
  for (const note of receipt.notes) {
    console.warn(`[lark-worker] ${task.id} ${note.text}`)
    warnNotes.push(note.text)
  }
  return receipt
}

// 规范闸（lib/lark-quality-gate enforceCodeQuality 纠正一次后的残留）：两道（quality-color / quality-note）都只记不拦（lib/lark-check-policy，12-09 D4），
// 每次跑都记账。有残留出 note：完成卡上那句「含 N 处未修正规范问题」。返回 qualityGateReceiptOf 的回执 + note。
export const judgeQualityGate = ({ d, task, gate, evidence = null }) => {
  const receipt = qualityGateReceiptOf({ violations: gate.remaining || [], colorJudged: gate.colorJudged !== false, diffHash: gate.diffHash || null })
  ;(d.recordCheckRuns || recordCheckRuns)({ task, receipt, evidence })
  for (const note of receipt.notes) console.warn(`[lark-worker] ${task.id} ${note.text}`)
  const count = receipt.remaining.length
  return { ...receipt, note: count ? `含 ${count} 处未修正规范问题（arbitrary value / 失效色类等），需人工确认` : null }
}
// done 可信度（lib/lark-quality-gate assessDoneResult 的三道：done-empty-diff / done-tests-only / done-l2-typecheck）：拦不拦看检查表，
// 拦错过的自动降成只记，每次记账（12-01 C4，原来在检查表外直接判 failed）。diffHash 取终检指纹。返回 assessDoneResult 的结果；只读任务不记。
export const judgeDoneResult = ({ d, task, diffHash = null, now = () => new Date(), evidence = null, ...options }) => {
  const assessment = assessDoneResult({ ...options, demoted: (d.demotedChecks || demotedChecks)() })
  if (assessment.checks.length) (d.recordCheckRuns || recordCheckRuns)({ task, evidence, receipt: { generatedAt: now().toISOString(), fingerprint: { diffHash }, checks: assessment.checks } })
  return assessment
}
export { recordArchiveDelta } from './lark-archive.mjs'
export { runSayEvidencePass } from './lark-say-pass.mjs'
export { runSayHandbackPass } from './lark-say-handback.mjs'
export { runApiDocEvidencePass } from './lark-api-doc-pass.mjs'

// AI 跑完、回写前续同一会话的补救，各最多一次（只 claude 有会话可续，各 pass 自己判）：缺陷单只改了注释 / 文档就改口（lark-cosmetic-diff，
// 只在可写工作区，现取 git diff HEAD）；结论在向人要东西、跑的期间群里有新消息就回看（lark-late-messages）；群里答应过下文、结果却没写群回复就补写（livesite #79）；
// 群里那句自称做不了 / 把活推回给 aven 就让它去做了再重写（lark-say-handback，aven 11-24）；
// 对接档要问后端却是手写的、没有当天重放的证据就让它跑 api-evidence 生成（lark-api-doc-pass，aven 11-24 PR-02679）；
// 修 bug 的先另开一个没参与修改的会话复核，有发现交回改的会话核实一次（lark-fix-review，12-10）；
// 改了代码的先由 worker 自己跑检查表里要交回去改的那几道（格式 / biome / 相关单测…），红了就让它接着改，这一项最多 2 轮（lark-verify-fix，aven 11-27；12-09 D4）；
// 群里那句（say）说了环境现状却站不住就让它重写一次（lark-say-pass，证据口径同回写：会话记录 + 代码按用例账跑的那轮）。
export const runResultPasses = async ({ d, task, aiRun, workContext, localConfig, auditLogPath, auditContext = null, signal }) => {
  if (!aiRun?.result) return
  const options = { task, aiRun, cwd: workContext.cwd, attachments: task.attachments || [], localConfig, auditLogPath, readOnly: Boolean(workContext.readOnly), signal }
  const diffOf = () => (d.gitAt(workContext.cwd, ['add', '-A', '-N']), d.gitAt(workContext.cwd, ['diff', 'HEAD']).stdout || '')
  if (!workContext.readOnly) d.updateTaskAudit(auditContext, { fixReview: await d.runFixReviewPass({ ...options, workContext, diffOf }) })
  // 改了代码的：worker 自己跑终检同一把尺子（runDefinitionChecks），有红就续会话改，最多 2 轮（lib/lark-verify-fix，aven 11-27：不听模型自述）；还红照常提交、结论里写红在哪（12-09 D4）
  if (!workContext.readOnly && d.runVerifyFixPass) await d.runVerifyFixPass({ ...options, finalChecks: localConfig?.finalChecks || null, baselineCwd: workContext.sourceWorktree || null, changedFilesOf: () => (d.gitAt(workContext.cwd, ['add', '-A', '-N']), (d.gitAt(workContext.cwd, ['diff', '--name-only', 'HEAD']).stdout || '').split('\n').map((line) => line.trim()).filter(Boolean)) })
  if (!workContext.readOnly) await d.runCosmeticFixPass({ ...options, diffOf })
  await d.runLateMessagesPass(options)
  if (task.ackedInGroup) await d.runGroupReplyPass(options)
  await d.runSayHandbackPass(options)
  await d.runApiDocEvidencePass(options)
  const evidenceOf = () => applyArchiveRetest({ task, aiRun, evidence: d.runEvidenceFor({ aiRun, cwd: workContext.cwd, verify: localConfig?.verify || null }) })
  await d.runSayEvidencePass({ ...options, evidenceOf, envSites: localConfig?.envSites || null })
}

// worker 自产失败的 summary（人话出口首行）：跳过「处理失败。/ 已完成。/ 无需改动。」这类定型首行，取第一句实质内容；全是定型行就整段。
// 失败文本是 worker 自己拼的固定格式「处理失败。\n1. 任务：…；\n2. 原因…；\n3. …」（lib/lark-worker-results、lark-quality-gate 等）：
// 摘要要的是原因，不是任务那行（12-09 TR-02342：摘要取成「1. 任务：再麻煩了」，给负责人的私信改写只拿到这句，编出了「等排期」）。
// 按自己拼的格式取第 2、3 项，不是在读人话。没有编号格式的（单行原因）原样取第一行。
export const failureSummaryOf = (text) => {
  const lines = String(text).split('\n').map((line) => line.trim()).filter((line) => line && !/^(处理失败|已完成|无需改动)[。．]?$/.test(line))
  const at = lines.findIndex((line) => /^1\.\s*任务：/.test(line))
  const reasons = at >= 0 ? lines.slice(at + 1, at + 3) : []
  return (reasons.length ? reasons.join('') : lines[0]) || text
}

// WIP 隔离提示（仅完成态）：任务开始时 worktree 有未提交改动，改动已隔离到旁支而非原分支。
// 不说清就容易被误读成「改在原分支、直接发布即可」（PR-02273）。改动认得出是 bot 别的单留下的半成品（botLeftover，12-01 C3）就点名是哪单的，不说成「你的」。
export const reroutedWipNote = (reroutedWip) => {
  const target = reroutedWip.originalBranch || '你的工作分支'
  const half = reroutedWip.botLeftover
  const whose = half ? `worktree 里有 bot 任务 ${half.taskId}（第 ${half.epoch} 代）没做完留下的未提交改动（不是人的 WIP），为不叠在那单的半成品上` : '你的 worktree 有未提交改动，为不碰你的现场'
  return `任务开始时${whose}，本次从 ${target}@${reroutedWip.sourceHeadSha.slice(0, 12)} 创建隔离分支 \`${reroutedWip.hotfixBranch}\`（完全没动${half ? '那些改动' : '你的工作区'}）；发布前需把它 cherry-pick / merge 回 ${target}`
}

// 别的单留下的半成品私信负责人一次（走出口，阶段表「私信负责人」bot_leftover 一行）：同一份半成品（按指纹）24 小时只发一次。发不出去不挡开工。
// 文案先拼好再交出口：这条不锚任务（ALERT，没有回执），不带任务 id 参数。
const botLeftoverText = ({ task, cwd, half, hotfixBranch }) => `${cwd} 里的未提交改动是 bot 任务 ${half.taskId}（第 ${half.epoch} 代）没做完留下的半成品（${half.files.slice(0, 5).join('、')}${half.fileCount > 5 ? ` 等 ${half.fileCount} 个` : ''}），不是人的 WIP。任务 ${task.id} 没碰它们，改到隔离分支 ${hotfixBranch} 做了；那单要接着做就重跑它，不要了就把这些改动撤掉。`
export const noteBotLeftover = ({ localConfig, half, ...rest }) => {
  const text = botLeftoverText({ half, ...rest })
  const idempotencyKey = `bot-leftover-${String(half.hash || half.epoch).slice(0, 24)}`
  return sendPrincipalNote({ config: { notifyOpenId: localConfig?.notifyOpenId }, kind: 'bot_leftover', text, idempotencyKey, plain: true, logTag: '[lark-worker]' })
}

/**
 * 开工时已有 worktree 不干净怎么办（策略表 worktree=isolateWip 的单，lib/lark-task-kind；PTC 单在 lib/lark-ptc-worktree 另判）：
 *   · 这一轮是接着会话没做完的做（d.sessionTakeoverAt，lib/lark-resume-context，aven 12-09 R2），会话的工作目录就是这个工作区 → 未提交改动是会话的半成品，
 *     原地接着做（workContext.sessionTakeover.inPlace，提示里说清；收尾和本轮一起提交）。不管干不干净、改没改道，认出的那份都带进 workContext.sessionTakeover；
 *   · 再问是不是 bot 某单留下的半成品（策略表 resume=inPlace 才问，lib/lark-resume-context botLeftoverAt）：
 *     本单上一代的 → 就在原 worktree 接着做（workContext.resumeLeftover，提示里告诉执行器；收尾一起提交）；
 *     别的单的 → 不当人类 WIP，但照旧改道隔离分支（不往别的单的半成品上叠），结论里点名是哪单、私信负责人一次；
 *   · 认不出 = 人类 WIP：绝不自动提交（混进 bot 的提交会毁掉人的现场），改道隔离临时 worktree。隔离分支必须从该 worktree 当前分支的已提交 HEAD 开，
 *     不能退回 origin/online（开发中的需求往往已远离 online，退回会让 AI 看不到目标代码并误报「缺材料」）。reroutedWip 记原分支，供完成卡提示「需 cherry-pick 回来」（PR-02273）。
 * 返回 { workContext, reroutedWip } 或 { error }（锁不住基线，调用方报失败）。
 */
export const routeDirtyWorktree = async ({ d, ...rest }) => {
  const takeover = d.sessionTakeoverAt?.({ task: rest.task, workContext: rest.workContext }) || null
  const routed = await routeDirty({ d, ...rest, takeover })
  return takeover && routed.workContext && !routed.workContext.sessionTakeover ? { ...routed, workContext: { ...routed.workContext, sessionTakeover: takeover } } : routed
}
const routeDirty = async ({ d, task, kind, policy, workContext, auditContext, localConfig, takeover }) => {
  if (policy.worktree !== 'isolateWip' || workContext.hotfixBranch || workContext.readOnly || d.worktreeState(workContext.cwd) !== 'dirty') return { workContext, reroutedWip: null }
  if (takeover?.sameCwd) {
    console.log(`[lark-worker] ${task.id} ${workContext.cwd} 的未提交改动是会话 ${takeover.session} 没交接留下的（${takeover.fileCount} 个文件），在原 worktree 接着做`)
    d.updateTaskAudit(auditContext, { sessionTakeover: { session: takeover.session, endedBy: takeover.endedBy, files: takeover.files, commits: takeover.commits.length } })
    return { workContext: { ...workContext, sessionTakeover: { ...takeover, inPlace: true } }, reroutedWip: null }
  }
  const half = policy.resume === 'inPlace' ? d.botLeftoverAt({ task, kind, workContext }) : { own: null, other: null }
  if (half.own) {
    const { stop, hash: _hash, ...own } = half.own
    console.log(`[lark-worker] ${task.id} ${workContext.cwd} 的未提交改动是本单上一代（e${own.epoch}）留下的半成品（${own.via}），在原 worktree 接着做`)
    d.updateTaskAudit(auditContext, { resumedLeftover: { ...own, stop: stop?.kind || null } })
    return { workContext: { ...workContext, resumeLeftover: half.own }, reroutedWip: null }
  }
  const sourceWorktree = workContext.cwd
  const sourceIdentity = d.inspectWorktreeIdentity({ cwd: sourceWorktree })
  if (!sourceIdentity.ok) return { error: `WIP 隔离前无法锁定项目分支基线：${sourceIdentity.problems.join('；')}` }
  const isolated = tempWorktreeContextFor(task, { baseRef: sourceIdentity.headSha, sourceBranch: sourceIdentity.branch, sourceWorktree })
  const other = half.other ? { taskId: half.other.taskId, epoch: half.other.epoch, kind: half.other.kind } : null
  console.warn(`[lark-worker] ⚠ ${task.id} 命中的已有 worktree ${sourceWorktree} 有未提交${other ? `改动（bot 任务 ${other.taskId} e${other.epoch} 留下的半成品）` : ' WIP'}，基于 ${sourceIdentity.branch}@${sourceIdentity.headSha.slice(0, 12)} 改到隔离 worktree ${isolated.cwd}（分支 ${isolated.hotfixBranch}），不触碰${other ? '那些改动' : '你的 WIP'}`)
  const reroutedWip = { hotfixBranch: isolated.hotfixBranch, originalBranch: sourceIdentity.branch, sourceHeadSha: sourceIdentity.headSha, ...(other ? { botLeftover: other } : {}) }
  d.updateTaskAudit(auditContext, {
    workContext: { cwd: isolated.cwd, hotfixBranch: isolated.hotfixBranch, baseRef: isolated.baseRef, reroutedFrom: other ? 'bot-leftover' : 'preexisting-wip', reroutedFromWorktree: sourceWorktree, reroutedFromBranch: sourceIdentity.branch, reroutedFromHeadSha: sourceIdentity.headSha, ...(other ? { reroutedFromLeftover: other } : {}) },
  })
  if (half.other) await Promise.resolve().then(() => d.noteBotLeftover({ localConfig, task, cwd: sourceWorktree, half: half.other, hotfixBranch: isolated.hotfixBranch })).catch((error) => console.warn(`[lark-worker] ${task.id} 私信别的单的半成品没发成：${String(error?.message || error).slice(0, 120)}`))
  return { workContext: isolated, reroutedWip }
}

// 路由校验 + git 身份校验后写进审计的 workContext 快照（保留 WIP 改路由时已写入的 reroutedFrom* 字段）。
export const auditWorkContextPatch = ({ previous, workContext, routeValidation, gitIdentity }) => ({
  ...(previous || {}),
  cwd: workContext.cwd,
  projectId: routeValidation.projectId,
  hotfixBranch: workContext.hotfixBranch || null,
  ptc: workContext.ptc || null, // PTC 单（lib/lark-ptc-worktree）：分支、是续做还是新建、预检退出码
  baseRef: workContext.baseRef || null,
  sourceBranch: workContext.sourceBranch || null,
  sourceWorktree: workContext.sourceWorktree || null,
  routeValidation,
  gitIdentity,
})

// 系统实测栏：与 AI 自证（summary）分栏，给群里领导 / PM 一个 worker 亲测的事实基准
// ——真实改动规模 + 设计稿是否已由 Worker 落盘供 AI 读——防止「截图代打卡还报完成」这类虚报（PR-02172）。
export const appendCompletionEvidence = ({ resultText, task, actualChangedFiles, changeStat, workerVerification, scopeGate }) => {
  const figmaLabel = !task.figmaSpec?.referencesFigma
    ? '不涉及'
    : `✓ 已落盘设计稿 ${task.figmaSpec.specs.length} 处`
  const changeLabel = changeStat
    ? `实测改动 ${actualChangedFiles.length} 处（${changeStat}）`
    : `实测改动 ${actualChangedFiles.length} 处`
  return appendPublicCompletionEvidence({
    resultText,
    changeLabel,
    figmaLabel,
    workerVerificationLine: workerVerification ? formatWorkerVerificationLine(workerVerification) : null,
    scopeSection: scopeGate?.section || null,
  })
}

/**
 * 收尾提交器。返回的 finalizeWork({ allowCommit }) 是异步的（aven 11-25：提交跑业务仓钩子、删 worktree 不卡 worker），resolve 成 { ok, committed, reason }，
 * 调用方必须 await（runner 的 finally 里也是：任务的目录道要占到收尾做完），**必须在回写 done 之前调用**：
 * 曾经是先回写 done（Gateway 立刻发完成卡 + 回写 bug 表），再提交，提交失败只打一行 worker 日志——
 * 群里显示「已完成」而改动只躺在工作区，人按完成处理，下一次 retry/清理就把它带走了。
 * 现在提交失败会把任务降级成 failed，群里看到的「已完成」恒等于「改动已落到分支上」。
 * 收尾只能发生一次：正常 done 路径在发完成卡之前主动调用，其余路径（失败/阻塞/异常）由 runner 的 finally 兜底；
 * state.finalized 防止两处重复收尾。state 还带 runner 开工时记下的 git 身份（executionIdentity）、终检回执（workerVerification）
 * 与本任务实测改动清单（taskChangedPaths，命中人类 worktree 时按它定向提交）。
 */
export const createWorkFinalizer = ({ task, workContext, auditContext, state, verify, commitPrefix = null, deps }) => async ({ allowCommit }) => {
  if (state.finalized) return { ok: true, committed: false, reason: '已收尾' }
  state.finalized = true // 在第一个 await 之前置位：两处收尾哪怕交错调用也只收一次
  // 准备阶段换过现场（PTC 单预检没跑通退回原路的临时 worktree，lib/lark-ptc-worktree）就按换过的收尾：runner 把准备后的现场记在 state.workContext（单类 state.kind、记不记半成品 state.recordLeftover 同时定）。
  if (state.workContext) workContext = state.workContext
  const outcome = await finalizeOnce({ task, workContext, auditContext, state, verify, commitPrefix, deps, allowCommit })
  // 开了工却没提交（超时 / 失败 / 停下 / 提交没成）、已有 worktree 里还有改动：记下这一趟的现场（策略表 recordLeftover，PTC / 普通改码单 / bug 单，lib/lark-task-kind），
  // 下一趟认得出是 bot 自己的半成品接着做、别的单认得出不是人的 WIP（lib/lark-resume-context）。
  if (state.recordLeftover && !outcome?.committed && deps.leftoverOf) {
    try {
      const leftover = deps.leftoverOf({ task, kind: state.kind, cwd: workContext.cwd, reason: auditContext?.record?.error || outcome?.reason || auditContext?.record?.status || null })
      if (leftover) deps.updateTaskAudit(auditContext, { leftover })
    } catch (error) {
      console.warn(`[lark-worker] ${task.id} 记半成品现场失败（下一趟认不出、照原规矩办）：${String(error?.message || error).slice(0, 120)}`)
    }
  }
  return outcome
}

const finalizeOnce = async ({ task, workContext, auditContext, state, verify, commitPrefix, deps, allowCommit }) => {
  if (verify) await deps.stopVerifyServer(workContext.cwd) // 页面验证服务要在提交 / 删 worktree 前停掉（异步，await 完才往下，aven 11-25）；没配就没起过
  // 提交模式的唯一口径在 lark-commit-policy：只读 / 未完成 → none，隔离分支 → auto（全量），
  // 命中人类 worktree → scoped（只提交本任务实测清单）。这里只按模式分派，不再各自判条件。
  const { mode, reason } = resolveCommitMode({
    isolatedBranch: Boolean(workContext.hotfixBranch),
    readOnly: Boolean(workContext.readOnly),
    taskDone: Boolean(allowCommit),
  })
  let commitIdentity = null
  let commitFingerprint = null
  let outcome
  // 提交前必须仍是开工时的 root/branch/HEAD；否则说明任务执行期间有人切分支/提交，或 AI 绕过 Worker 自行提交，fail-closed。
  if (allowCommit && state.executionIdentity) {
    commitIdentity = deps.inspectWorktreeIdentity({
      cwd: workContext.cwd,
      expectedBranch: state.executionIdentity.branch,
      expectedHeadSha: state.executionIdentity.headSha,
    })
    if (!commitIdentity.ok) {
      outcome = { ok: false, committed: false, reason: `提交前 git 身份校验失败：${commitIdentity.problems.join('；')}` }
      deps.updateTaskAudit(auditContext, { commit: { mode, identity: commitIdentity, fingerprint: null, ...outcome } })
      return outcome
    }
  }
  // 终检回执绑定 HEAD + diffHash；提交前重算并比较，避免异步取消回查期间同一路径被继续修改后提交未经终检的内容。
  if (allowCommit && !workContext.readOnly) {
    if (!state.workerVerification?.ok || !state.workerVerification.fingerprint?.diffHash) {
      outcome = { ok: false, committed: false, reason: '提交前缺少已通过的 Worker 最终复验指纹' }
      deps.updateTaskAudit(auditContext, { commit: { mode, identity: commitIdentity, fingerprint: null, ...outcome } })
      return outcome
    }
    commitFingerprint = deps.inspectWorkingTreeFingerprint({
      cwd: workContext.cwd,
      expectedHeadSha: state.workerVerification.fingerprint.headSha,
      expectedDiffHash: state.workerVerification.fingerprint.diffHash,
    })
    if (!commitFingerprint.ok) {
      outcome = { ok: false, committed: false, reason: `提交前工作树指纹校验失败：${commitFingerprint.problems.join('；')}` }
      deps.updateTaskAudit(auditContext, { commit: { mode, identity: commitIdentity, fingerprint: commitFingerprint, ...outcome } })
      return outcome
    }
  }
  if (workContext.hotfixBranch) {
    outcome = await deps.finalizeTempWorktree({
      path: workContext.cwd,
      branch: workContext.hotfixBranch,
      baseRef: workContext.baseRef,
      task,
      allowCommit: mode === COMMIT_MODES.auto,
      ...(commitPrefix ? { commitPrefix } : {}),
    })
  } else if (mode === COMMIT_MODES.none) {
    // 命中已有 worktree：失败/阻塞一律不提交（不往你的活跃分支写半成品），改动留在工作区。
    outcome = { ok: true, committed: false, reason }
  } else {
    outcome = await deps.finalizeExistingWorktree({ cwd: workContext.cwd, task, taskPaths: state.taskChangedPaths })
  }
  deps.updateTaskAudit(auditContext, { commit: { mode, identity: commitIdentity, fingerprint: commitFingerprint, ...outcome } })
  return outcome
}

// 本轮工作区零改动时，本单分支相对开工基线（没记就是默认基线）已有的提交改到的文件：在跑时并入的重跑轮复核后不用再改，
// 零改动闸据此沿用那份提交（lark-quality-gate assessDoneResult priorCommitFiles；b4 ep-1026-350ff1 93d15b6e）。有新改动 / 不在隔离分支上 → []。
export const priorBranchFiles = ({ gitAt, workContext, actualChangedFiles = [] }) => {
  if (actualChangedFiles.length || !workContext?.hotfixBranch) return []
  return (gitAt(workContext.cwd, ['diff', '--name-only', `${workContext.baseRef || BASE_REF}...HEAD`]).stdout || '').split('\n').map((line) => line.trim()).filter(Boolean)
}

// done 但仓库这轮没改动时还要看的两样（lib/lark-quality-gate assessDoneResult）：分支上本单已有的提交（重跑轮），
// 发版前自测退回的单这轮改过的用例（在 ~/.prd-cache，不在仓库；startedAt 是这一代任务开工时间，审计记录上的）。
export const doneContextOf = ({ gitAt, workContext, actualChangedFiles = [], task, startedAt }) => ({
  priorCommitFiles: priorBranchFiles({ gitAt, workContext, actualChangedFiles }),
  specEdits: actualChangedFiles.length ? [] : waveSpecEditsOf({ text: task?.text, sinceMs: Date.parse(startedAt || '') }),
})

// 缺陷单的「原因 + 正在修复」那句（lib/lark-worker-run runAI 的 onCause，aven 11-18：「确定原因先加群说明 + 正在修复」）：
// 只给发原会话的群里的单（私信发起、只私信负责人、bug 表静默的都不发；去向表 progressTargetFor），回到原消息的话题里。不该发的单返回 null。
// 证据规则（lib/lark-report-render hasRunEvidence，aven 11-19「没在报的环境上复现就说原因」）：分析会话里一次探针 / 页面调用都没有
//（没复现，原因是读代码推的；不是 Claude 执行器读不到会话也算没有）就不先说——这句不发，结论照常在最后发。
export const causeNotifier = ({ task, localConfig, send = sendReply, evidenceFor = runEvidenceFor }) => {
  if (progressTargetFor(task) === 'none') return null
  return (text, { sessionId = null, cwd = null } = {}) => {
    if (!hasRunEvidence(evidenceFor({ aiRun: { analysisSessionId: sessionId }, cwd, verify: localConfig?.verify || null }))) return { ok: false, skipped: true, reason: '分析阶段没有复现记录（没发过请求 / 没开过页面），原因先不发群' }
    // 分析会话的系统层带着口吻（buildWorkerSystemPrompt），这句是它按 aven 口吻写好的：原样发（voiced），凭据就是上面的复现记录。
    return send({ config: localConfig || {}, task, phase: 'cause', text, idempotencyKey: `cause-${String(task.id).slice(-24)}-e${task.epoch || 0}`, voiced: true })
  }
}

// 审计里记这一轮挑了什么、跑了什么（不带整份用例账）。
const retestAuditOf = (result) => ({
  env: result.env, deployCommit: result.deployCommit, ms: result.ms, summary: retestSummaryLine(result),
  specs: result.plan.specs, run: result.plan.run.map((r) => ({ key: r.key, spec: r.spec, reason: r.reason, base: r.base, matched: r.matched.slice(0, 5) })),
  green: result.green.map((r) => r.key), red: result.red.map((r) => r.key), blocked: result.blocked.map((r) => r.key),
  carry: result.carry.map((r) => r.key), unknown: result.unknown.map((r) => `${r.key}:${r.reason}`), uncovered: result.uncovered,
  trivial: (result.trivial || []).map((r) => r.key), envDown: result.envDown || null,
  deployCheck: result.deployCheck ? { verdict: result.deployCheck.verdict, stop: result.deployCheck.stop, suspect: result.deployCheck.suspect ? { verdict: result.deployCheck.suspect.verdict, app: result.deployCheck.suspect.app, settled: result.deployCheck.suspect.settled } : null, smoke: result.deployCheck.smoke || null, note: result.deployCheck.note, ms: result.deployCheck.ms, apps: result.deployCheck.apps.map((a) => ({ app: a.app, verdict: a.verdict, page: a.page, live: a.version?.live || null, download: a.download || null })) } : null,
  specRuns: result.specRuns.map((r) => ({ name: r.name, status: r.status, outDir: r.outDir, note: r.note })),
})

/**
 * 复测按用例账先跑（开 AI 之前，lib/lark-archive-retest）：部署复测全绿、改动都有用例覆盖 → 直接交结论、不开模型（返回 { settled: true }）；
 * 要模型（有红的 / 没 spec 能跑 / 改了没覆盖 / 群里问的实测单）→ 这一轮挂到 task.archiveRetest，提示带给模型、跑完 applyArchiveRetest 并进结论。
 * 不走、出错返回 null，照旧整单交给 AI。结论走同一个 buildOutcome（证据规则按代码这一轮的实测记录核）。
 */
export const runArchiveRetestStep = async ({ d, task, workContext, localConfig, auditContext, reportStatus, executor }) => {
  if (!archiveRetestEnvOf(task)) return null
  let result
  try {
    result = await d.runArchiveRetest({ task, projectId: workContext.projectId, localConfig })
  } catch (error) {
    d.updateTaskAudit(auditContext, { archiveRetest: { error: String(error?.message || error).slice(0, 300) } })
    console.warn(`[lark-worker] ⚠ ${task.id} 按用例账复测出错，整单交给 AI：${String(error?.message || error).slice(0, 160)}`)
    return null
  }
  if (!result) return null
  d.updateTaskAudit(auditContext, { archiveRetest: retestAuditOf(result) })
  console.log(`[lark-worker] ${task.id} ${retestSummaryLine(result)}`)
  if (needsModel({ task, result })) {
    task.archiveRetest = result
    return { settled: false }
  }
  // 环境挂了（关键接口 5xx）：不开模型、不重跑，blocked 报出来让人催后端（aven 11-25）；部署核对没过（产物旧 / 页面走另一份代码 / 版本不含）同样停下报出来
  const aiResult = result.envDown ? envDownAiResult(result) : result.deployCheck?.stop ? deployCheckStopAiResult(result) : archiveRetestAiResult(result)
  const envCheck = checkEnvTarget({ targets: task.envTargets || [], envSites: localConfig?.envSites, evidence: result.evidence })
  const mapped = mapStatusForContract({ contract: task.contract || null, aiStatus: aiResult.status, outcome: buildOutcome({ aiResult, evidence: result.evidence, task, envCheck, config: localConfig || {} }) })
  await reportStatus(mapped.status, formatStructuredAiResult(aiResult, { readOnly: true }), executor, undefined, undefined, { outcome: mapped.outcome })
  d.updateTaskAudit(auditContext, { status: mapped.status, final: aiResult })
  return { settled: true }
}

// 任务收尾写执行器交的档案增量（lib/lark-archive recordArchiveDelta，worker 只在这一处调）：写不进去只记日志和审计，不影响交付。
export const recordArchiveDeltaStep = ({ d, task, workContext, aiResult, auditContext }) => {
  if (aiResult?.archiveDelta == null) return null
  const written = d.recordArchiveDelta({ projectId: workContext.projectId || task.project, delta: aiResult.archiveDelta })
  d.updateTaskAudit(auditContext, { archiveDelta: written })
  if (!written.ok) console.warn(`[lark-worker] ⚠ ${task.id} 档案增量没写进去：${[...written.dropped, ...written.errors.map((e) => `${e.key ?? e.book ?? ''} ${e.problems.join('；')}`)].join(' / ').slice(0, 300) || written.skipped}`)
  else if (written.dropped.length) console.warn(`[lark-worker] ${task.id} 档案增量部分没收：${written.dropped.join(' / ').slice(0, 300)}`)
  return written
}

/**
 * 任务收场时放掉这张 bug 单的认领（lib/lark-bug-claim，共用库 bug-claims，aven 11-28）：按任务最后的状态定——了结了才放，
 * 挂起等人的先留着；状态读不到也不放（24 小时没动静共用库按过期算）。出错只记日志，不影响任务收场。
 */
export const releaseBugClaimStep = async ({ task, workContext, getTask, release = releaseBugFix }) => {
  try {
    const status = (await getTask(task.id))?.status || null
    if (await release({ task, workContext, status })) console.log(`[lark-worker] ${task.id} 这张 bug 单的认领放掉了（${status}）`)
  } catch (error) {
    console.warn(`[lark-worker] ${task.id} 放掉 bug 单认领没成（不影响，24 小时后自动过期）：${String(error?.message || error).slice(0, 160)}`)
  }
}
