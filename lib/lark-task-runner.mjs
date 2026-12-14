/**
 * Lark Worker 的单任务生命周期层：执行一个**已领取**的任务——preflight、临时/既有 worktree 准备、
 * AI 运行、规范闸 + done 可信度评估、按正确 epoch 回写 Gateway、审计与 worktree 收尾。
 * 用 createTaskRunner({ client, workerConfig, deps }) 注入 gateway client 与 workerConfig，避免全局闭包；
 * deps 逐项覆盖 REAL_DEPS 里的外部副作用（AI / git / 闸 / 审计 / 定时器），单测用假件驱动这里的真实控制流（11-02）。
 */

import { dirname } from 'node:path'

import { expectsCodeChange, resolveWorkKind } from './lark-work-policy.mjs'
import { resolveScopeGate, scopeRequestFromBlockers } from './lark-scope-contract.mjs'
import { validateWorkContextRoute } from './lark-work-context.mjs'
import { kindPolicyOf, recordsLeftoverAt, taskKindOf } from './lark-task-kind.mjs'
import { botLeftoverAt, leftoverOf, sessionTakeoverAt } from './lark-resume-context.mjs'
import { formatViolations } from './lark-lint-diff.mjs'
import { isBlocking, redChecksOf } from './lark-check-policy.mjs'
import { preflightAiExecutor, resolveAiExecutor } from './lark-ai-executor.mjs'
import { formatStructuredAiResult } from './lark-ai-result-text.mjs'
import { buildOutcome, checkEnvTarget, mapStatusForContract, outcomeFromWorkerFailure, runEvidenceFor } from './lark-run-report.mjs'
import { runGroupReplyPass } from './lark-group-reply-pass.mjs'
import { runPreExecutionGates } from './lark-ops-run.mjs'
import { isCompletedAiStatus } from './lark-status-meta.mjs'
import { createTaskAudit, updateTaskAudit } from './lark-worker-audit.mjs'
import { formatWorkerVerificationLine, inspectWorkingTreeFingerprint, runFinalVerification } from './lark-final-verification.mjs'
import { finalizeExistingWorktree, finalizeTempWorktree, gitAt, gitAtAsync, inspectWorktreeIdentity, prepareTempWorktree, revertLockfileDrift, worktreeState } from './lark-worker-git.mjs'
import { runAI } from './lark-worker-run.mjs'
import { runPrincipalSession } from './lark-principal-session.mjs'
import { runGroupSession } from './lark-group-session.mjs'
import { appendSessionRun } from './lark-principal-session-store.mjs'
import { appendFrontShadow, frontRecordOf, runFrontDesk } from './lark-front-desk.mjs'
import { runIntakeStage } from './lark-intake-stage.mjs'
import { failurePlaybookEnabled, handleTaskFailure, logTaskException, selfHealHintFor } from './lark-failure-playbook.mjs'
import { readFailureEvidence } from './lark-failure-evidence.mjs'
import { maybeOpenSelfFix, selfFixEnabled } from './lark-self-fix.mjs'
import { enforceCodeQuality } from './lark-quality-gate.mjs'
import { syncHistoricalSpecs } from './lark-spec-sync.mjs'
import { runCodeRulesScan } from './lark-code-rules.mjs'
import { prefetchTaskReferences } from './lark-task-prefetch.mjs'
import { completionContradictionNote } from './lark-completion-check.mjs'
import { stopVerifyServer } from './lark-verify-page-stop.mjs'
import { prepareRootTools } from './lark-worktree-deps.mjs'
import { DUTY_BASE_REF, dutyAuthorsAfterCommit } from './lark-duty-authors.mjs'
import { repoRoot } from './lark-repo.mjs'
import { prepareProjectWorktree, preparePtcWorktree } from './lark-ptc-worktree.mjs'
import { execAiExecutor, integrateBugBranch, mergeConflictRules, parallelBugContext, readFileText } from './lark-bug-parallel.mjs'
import { mergeViaQueue } from './lark-bug-selftest-gate.mjs'
import { buildCommitFailedResult, buildFailureResult, buildNeedsReviewResult, buildVerificationFailedResult } from './lark-worker-results.mjs'
import { appendCompletionEvidence, applyArchiveRetest, auditWorkContextPatch, causeNotifier, createWorkFinalizer, doneContextOf, failureSummaryOf, noteBotLeftover, routeDirtyWorktree, recordArchiveDelta, releaseBugClaimStep, runWorkerVerification, judgeCodeRulesScan, judgeDoneResult, judgeQualityGate, taskScanBaseOf, reroutedWipNote, runArchiveRetest, runArchiveRetestStep, runCosmeticFixPass, runLateMessagesPass, runFixReviewPass, runResultPasses, runSayEvidencePass, runSayHandbackPass, runApiDocEvidencePass, recordArchiveDeltaStep, runVerifyFixPass } from './lark-runner-steps.mjs'
import {
  defaultClaudeMemoryDir,
  ensureSharedClaudeMemory,
  isExecutionSuperseded,
  isShutdownAbort,
  monitorExecutionCancellation,
  remainingTaskBudgetMs,
  startLeaseHeartbeat,
} from './lark-task-runner-support.mjs'

// 生命周期辅助在 lark-task-runner-support；这里转出口，旧引用（单测）不变。
export { isExecutionSuperseded, monitorExecutionCancellation } from './lark-task-runner-support.mjs'

// 外部副作用的缺省实现：createTaskRunner({ deps }) 逐项覆盖。纯函数（契约映射 / 范围核对 / 文案 / 执行器选择）不在此列，直接 import。
const REAL_DEPS = {
  preflightAiExecutor, createTaskAudit, updateTaskAudit, selfHealHintFor,
  runPrincipalSession, runGroupSession, recordSession: appendSessionRun, runFrontDesk, recordFront: (args) => appendFrontShadow(frontRecordOf(args)), runAI, runGroupReplyPass, runCosmeticFixPass, runFixReviewPass, runVerifyFixPass, runLateMessagesPass, runPreExecutionGates, prefetchTaskReferences,
  worktreeState, inspectWorktreeIdentity, prepareTempWorktree, preparePtcWorktree, prepareProjectWorktree, leftoverOf, botLeftoverAt, sessionTakeoverAt, noteBotLeftover, finalizeTempWorktree, finalizeExistingWorktree, gitAt, gitAtAsync, revertLockfileDrift, // prepare / finalize* 与 gitAtAsync 都是异步的（aven 11-25），不卡事件循环
  validateWorkContextRoute, inspectWorkingTreeFingerprint, runFinalVerification, enforceCodeQuality, syncHistoricalSpecs, runCodeRulesScan, prepareRootTools, stopVerifyServer, // 后两个也是异步子进程（aven 11-25）
  runEvidenceFor, ensureSharedClaudeMemory, defaultClaudeMemoryDir, monitorExecutionCancellation, startLeaseHeartbeat,
  handleTaskFailure, logTaskException, maybeOpenSelfFix, readFailureEvidence, causeNotifier, runArchiveRetest, recordArchiveDelta, runSayEvidencePass, runSayHandbackPass, runApiDocEvidencePass,
  integrateBugBranch, execAiExecutor, readFileText, mergeConflictRules, holdCwd: async () => () => {}, // holdCwd：worker 调度器注入（等需求 worktree 上没有别的任务再占住）；单测 / --once 直接放行
}

export const createTaskRunner = ({ client, workerConfig, deps = {} }) => {
  const d = { ...REAL_DEPS, ...deps }
  const { updateTask, getTask, resolveIntake } = client
  // 自愈环 2 剧本开关（selfHeal.playbook=false / LARK_FAILURE_PLAYBOOK=0 关），见 lark-failure-playbook。
  const playbookEnabled = failurePlaybookEnabled({ localConfig: workerConfig.localConfig })
  // 自修工单（selfHeal.selfFix=false / LARK_SELF_FIX=0 关），见 lark-self-fix：直接失败的复发 / 未归类开工单，worker 空闲时执行。
  const selfFixOn = selfFixEnabled({ localConfig: workerConfig.localConfig })

  // 执行一个**已领取**的任务（领取由调度器/--once 完成）。workContext 由调用方算好传入。
  // 异常在内部吞掉并回写 failed，不向外抛（调度器里各任务并行 detached，抛出会变未捕获 rejection）。
  // signal：worker 优雅退出信号——abort 时底层 AI 子进程被中断，且本函数跳过 failed 回写（任务已被
  // 交还队列 queued+epoch++，那条 failed 会因 epoch 不匹配被 gateway 409 挡掉，此处主动跳过更干净）。
  const runTaskBody = async (task, workContext, { signal } = {}) => {
    // 回写统一带上领取时的 epoch（fencing token）：若本次领取已被租约回收/人工 retry 作废，
    // 迟到回写会被 Gateway 以 409 拒掉，不覆盖新一代执行的状态。
    const reportStatus = (status, result, executor, owner, branch, extra) =>
      updateTask(task.id, status, result, executor, task.epoch, owner, branch, extra)
    // 协作式取消回查：拉网关实时状态，检出本次执行已被人工结单(superseded)/换代即中止。
    // 关键用途是**提交前**回查——done 回写虽会因 epoch 被 409 挡掉，但代码在回写前已 commit，
    // 若不在此拦下，已取消任务仍会把改动提进分支。读状态失败不误判取消（返回 false 继续）。
    const supersededMidRun = async (phase) => {
      const current = await getTask(task.id).catch(() => null)
      if (!isExecutionSuperseded({ current, claimedEpoch: task.epoch })) return false
      console.log(`[lark-worker] ${task.id} 在「${phase}」前检出已被取消/换代（status=${current?.status} epoch=${current?.epoch} vs 领取时 ${task.epoch}），中止本次执行、跳过提交`)
      d.updateTaskAudit(auditContext, { status: 'superseded_midrun', supersededPhase: phase, supersededAt: new Date().toISOString() })
      return true
    }
    if (!task.text?.trim() && !(task.attachments || []).length) {
      await reportStatus('failed', '处理失败。\n1. 这条 Lark 任务内容为空；\n2. 请重新 @ 应用并写清需要处理的事项。')
      return
    }

    let selectedExecutor
    let auditContext
    try {
      selectedExecutor = resolveAiExecutor(workerConfig, task)
      auditContext = d.createTaskAudit({ workerConfig, task, workContext, executor: selectedExecutor })
      // 自愈环 2：自动重排队后重领的任务，把上次失败的类别喂给模型（runAI 追加到提示末尾）。
      task.selfHealHint = d.selfHealHintFor({ task, auditContext, enabled: playbookEnabled })
      d.preflightAiExecutor(selectedExecutor, {
        localConfig: workerConfig.localConfig,
      })
    } catch (error) {
      d.updateTaskAudit(auditContext, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        completedAt: new Date().toISOString(),
      })
      if (task.intake?.required) {
        await resolveIntake(task.id, { epoch: task.epoch, error: error instanceof Error ? error.message : String(error) })
      } else {
        await reportStatus('failed', buildFailureResult(task, error))
      }
      return
    }

    // 前置意图分类是独立只读阶段：结束后由 Gateway 原子决定 queued / ignored / intake_failed，
    // 本次领取绝不继续准备 worktree 或执行代码。actionable 会在下一轮作为正式任务重新领取。
    if (task.intake?.required) {
      await runIntakeStage({ task, workerConfig, auditContext, signal, resolveIntake, deps: d })
      return
    }

    console.log(`[lark-worker] claimed ${task.id} via ${selectedExecutor}: ${task.text}`)
    // 开工前的两个出口（运维指令另走一条路；裸一句话的新需求先停等确认），见 lib/lark-ops-run.mjs runPreExecutionGates
    if (await d.runPreExecutionGates({ task, workContext, workerConfig, auditContext, signal, executor: selectedExecutor, reportStatus, listTasks: client.listTasks })) return
    // 并行修的 bug 单先换成隔离 worktree；已有 worktree 不干净时（是不是 bot 自己 / 别的单的半成品、还是人类 WIP）怎么办见 lib/lark-runner-steps routeDirtyWorktree。
    if (workContext.parallelBug) { // bug 并行修：基线 = 此刻需求 worktree 的 HEAD（lib/lark-bug-parallel）
      const based = parallelBugContext({ d, task, workContext })
      if (based.error) {
        d.updateTaskAudit(auditContext, { status: 'failed', error: based.error, completedAt: new Date().toISOString() })
        await reportStatus('failed', `处理失败。\n1. ${based.error}\n2. 没有创建隔离分支、没有碰需求 worktree。`)
        return
      }
      workContext = based.workContext
    }
    const routed = await routeDirtyWorktree({ d, task, kind: taskKindOf(task, workContext), policy: kindPolicyOf(task, workContext), workContext, auditContext, localConfig: workerConfig.localConfig })
    if (routed.error) {
      d.updateTaskAudit(auditContext, { status: 'failed', error: routed.error, completedAt: new Date().toISOString() })
      await reportStatus('failed', `处理失败。\n1. ${routed.error}\n2. 为保护现有 WIP，Worker 未创建隔离分支、未触碰项目 worktree。`)
      return
    }
    const { reroutedWip } = routed
    workContext = routed.workContext
    console.log(`[lark-worker] routing ${task.id} → ${workContext.cwd}${workContext.hotfixBranch ? ` (临时 worktree ${workContext.hotfixBranch})` : ''}`)
    // 收尾状态（见 lark-runner-steps createWorkFinalizer）：finalized——收尾提交只能一次（done 路径发卡前主动调，失败/阻塞/异常由 finally 兜底）；
    //   executionIdentity——开工时的 git 身份，提交前须仍是同一 root/branch/HEAD；workerVerification——终检回执，提交前重算 HEAD + diffHash 比对；
    //   taskChangedPaths——本任务实测改动清单（AI 跑完、规范闸之后测得），命中人类 worktree 时按它定向提交（scoped）；kind / recordLeftover——准备后的单类、
    //   真开了工且收尾没提交要不要记半成品（策略表，lib/lark-task-kind / lib/lark-resume-context）；workContext——准备后的现场。
    const state = { finalized: false, executionIdentity: null, workerVerification: null, taskChangedPaths: [], kind: null, recordLeftover: false }
    // 代答 / 实测 / 只记一笔（契约非 change）：交付的是结论，不进闸 / 不提交 / 不附实测栏，收尾只清临时 worktree（livesite I3；11-02 复核提到 try 外给 finally 用）。
    const answerLike = Boolean(task.contract) && task.contract.deliverable !== 'change'
    const finalizeWork = createWorkFinalizer({ task, workContext, auditContext, state, verify: workerConfig.localConfig?.verify, commitPrefix: workerConfig.localConfig?.commitPrefix || null, deps: d })
    try {
      let held = null // PTC 单（lib/lark-ptc-worktree）：worker 按 PTC 建 / 复用 ~/github/<需求号>；有未提交改动不碰，下面同预取读不到一样停在实施前
      const ptcPrep = kindPolicyOf(task, workContext).worktree === 'ptc' // worktree 怎么准备看策略表（lib/lark-task-kind）
      if (workContext.hotfixBranch || ptcPrep || workContext.needsWorktree) {
        try {
          if (ptcPrep) ({ workContext, held } = await d.preparePtcWorktree({ task, workContext })) // 预检没跑通按普通改码单在 feature/<需求号> 上做；worktree.mjs 拒绝 = held
          // 有需求号、本地还没 ~/github/<需求号>（lib/lark-work-context needsWorktree，judgment.md §3）：共用工具建 feature/<需求号>，拒绝了 held 停下问
          if (workContext.needsWorktree) ({ workContext, held } = await d.prepareProjectWorktree({ task, workContext }))
          if (!held && workContext.parallelBug && !workContext.baseRef) { // 并行修的 bug 单：需求 worktree 刚建好，基线现取
            const based = parallelBugContext({ d, task, workContext })
            if (based.error) throw new Error(based.error)
            workContext = based.workContext
          }
          if (!held && workContext.hotfixBranch) await d.prepareTempWorktree({ path: workContext.cwd, branch: workContext.hotfixBranch, baseRef: workContext.baseRef, taskId: task.id })
        } catch (prepError) {
          await reportStatus('failed', `处理失败。\n1. 项目 ${workContext.projectId} 需要准备${ptcPrep ? ' PTC 的 worktree' : workContext.hotfixBranch ? '隔离临时 worktree' : ` feature/${workContext.projectId} 的 worktree`}；\n2. ${prepError.message}`)
          return
        }
      }
      const policy = kindPolicyOf(task, workContext) // 准备后的现场定单类（PTC 退回原路会换 worktree、换成普通改码单那一行）
      Object.assign(state, { workContext, kind: taskKindOf(task, workContext), recordLeftover: !held && recordsLeftoverAt({ policy, workContext }) }) // 收尾按准备后的现场
      const routeValidation = d.validateWorkContextRoute({ task, workContext })
      if (!routeValidation.ok) throw new Error(`任务路由一致性校验失败：${routeValidation.problems.join('；')}`)
      if (!workContext.readOnly && !held) {
        state.executionIdentity = d.inspectWorktreeIdentity({
          cwd: workContext.cwd,
          expectedBranch: workContext.hotfixBranch || undefined,
        })
        if (!state.executionIdentity.ok) throw new Error(`worktree 身份校验失败：${state.executionIdentity.problems.join('；')}`)
      }
      d.updateTaskAudit(auditContext, {
        workContext: auditWorkContextPatch({ previous: auditContext.record.workContext, workContext, routeValidation, gitIdentity: state.executionIdentity }),
      })

      // Figma / Lark 文档预取（lib/lark-task-prefetch）：主消息里引用的读不到，实施任务停在实施前（不凭截图、不缺 PRD 硬做）；上下文里的、只读任务的读不到只记 skipped、照常跑。PTC 单 held 不预取、照样停。
      const prefetch = held ? { audit: {}, notes: [], block: held } : d.prefetchTaskReferences({ task, readOnly: Boolean(workContext.readOnly), outDir: auditContext?.logPath ? dirname(auditContext.logPath) : workContext.cwd })
      if (Object.keys(prefetch.audit).length) d.updateTaskAudit(auditContext, prefetch.audit)
      for (const note of prefetch.notes) console.log(`[lark-worker] ${task.id} ${note}`)
      if (prefetch.block) {
        console.warn(`[lark-worker] ⚠ ${task.id} ${held ? 'worktree 准备不了（不干净 / worktree.mjs 拒绝）' : '引用的设计稿 / 文档读不到'}，停在实施前转人工：${prefetch.block.blockers.join('；')}`)
        const waitText = formatStructuredAiResult({ status: 'waiting_confirmation', ...prefetch.block })
        await reportStatus('waiting_confirmation', waitText, selectedExecutor, undefined, undefined, { outcome: outcomeFromWorkerFailure({ summary: prefetch.block.summary, blockers: prefetch.block.blockers, nextStep: prefetch.block.nextStep }) })
        d.updateTaskAudit(auditContext, {
          status: 'waiting_confirmation',
          gateway: { status: 'waiting_confirmation', result: waitText },
          completedAt: new Date().toISOString(),
        })
        return
      }

      task.aiExecutor = selectedExecutor
      // 先持久化实际执行器 + 目标分支：都在 AI 跑之前定好，故 done 卡构建时 task.branch 已就位。
      // 只读任务不提交、无分支；hotfix 走临时分支；命中已有 worktree 用其当前分支。
      const targetBranch = workContext.readOnly ? null : state.executionIdentity?.branch || null
      await reportStatus('running', undefined, selectedExecutor, undefined, targetBranch)
      // 协作式取消·检查点①（烧 AI 之前）：人若在排队/刚 running 时就结单，这里直接省掉整趟 AI。
      if (await supersededMidRun('AI 执行')) return
      // 复测按用例账先跑（部署复测 / 实测单，lib/lark-runner-steps runArchiveRetestStep）：全绿、改动都有用例覆盖就直接交结论，不开模型。
      if ((await runArchiveRetestStep({ d, task, workContext, localConfig: workerConfig.localConfig, auditContext, reportStatus, executor: selectedExecutor }))?.settled) return
      const aiController = new AbortController()
      const forwardWorkerAbort = () => aiController.abort(signal?.reason)
      if (signal?.aborted) forwardWorkerAbort()
      else signal?.addEventListener('abort', forwardWorkerAbort, { once: true })
      const stopCancellationMonitor = d.monitorExecutionCancellation({
        getTask,
        taskId: task.id,
        claimedEpoch: task.epoch,
        controller: aiController,
        intervalMs: Number(process.env.LARK_CANCEL_POLL_MS || 1000),
        onSuperseded(current) {
          console.log(`[lark-worker] ${task.id} 在 AI 执行中检出已被取消/换代（status=${current?.status} epoch=${current?.epoch}），正在中止 AI 子进程`)
          d.updateTaskAudit(auditContext, { status: 'superseded_midrun', supersededPhase: 'AI 执行中', supersededAt: new Date().toISOString() })
        },
      })
      let aiRun
      try {
        // 项目记忆共享：bot 的 claude 和负责人在主仓里的会话读同一份 ~/.claude/projects/<主仓>/memory
        //（配置 claudeMemoryDir 覆盖；缺省按业务主仓推导，目录不存在就不做）。
        const memoryDir = workerConfig.localConfig?.claudeMemoryDir || d.defaultClaudeMemoryDir({ repoRoot: workContext.repoRoot })
        if (memoryDir && workContext.cwd && workContext.cwd !== workContext.repoRoot) {
          const shared = d.ensureSharedClaudeMemory({ cwd: workContext.cwd, memoryDir })
          if (shared.linked) console.log(`[lark-worker] ${task.id} 项目记忆已软链到主仓 memory`)
          else if (!shared.ok && shared.reason !== 'no memory dir') console.warn(`[lark-worker] ${task.id} 项目记忆软链失败：${shared.reason}`)
        }
        aiRun = await d.runAI(workerConfig, task, workContext, auditContext, aiController.signal, { onCause: d.causeNotifier({ task, localConfig: workerConfig.localConfig }) })
        // 续同一会话的补救（改口 / 回看群里新消息 / 补写群回复，见 lark-runner-steps runResultPasses）。
        await runResultPasses({ d, task, aiRun, workContext, localConfig: workerConfig.localConfig, auditLogPath: auditContext?.logPath, auditContext, signal: aiController.signal })
      } finally {
        stopCancellationMonitor()
        signal?.removeEventListener('abort', forwardWorkerAbort)
      }

      let latestTask = await getTask(task.id)
      let qualityGate = null
      // worker 自产失败的回写：文本给审计 / 旧卡，outcome（首行作 summary）给人话出口。
      // gate：停在哪道检查（检查表里能拦的那几道，lib/lark-check-policy），写进 outcome.change，私信照它说停在哪、没提交（不让改写去猜原因，12-09 TR-02342）。
      const failWith = (text, kind = 'worker', { carry = null, gate = null } = {}) => {
        const summary = failureSummaryOf(text)
        return reportStatus('failed', text, aiRun?.executor, undefined, undefined, { outcome: outcomeFromWorkerFailure({ summary, kind, carry, change: gate ? { committed: false, gate, reason: String(summary).slice(0, 300) } : null }) })
      }
      // 四种执行器都不自调 Gateway；结构化结果统一落盘，由 Worker 用正确 epoch 回写。
      if (aiRun.result && latestTask?.status === 'running') {
        const warnNotes = []
        // 系统实测数据（发完成卡时与 AI 自证分栏展示）：真实改动文件、diff 规模。
        // 在 isCompletedAiStatus 分支内测得，故在此外层声明供下方 reportStatus 使用。
        let actualChangedFiles = []
        let changeStat = ''
        // 修改范围契约核对结果（仅会改代码的任务）：完成卡附「契约 vs 实测」段落，越界则挂起待人确认扩大范围。
        let scopeGate = null
        // 修复 / 缺陷 / 需求类任务预期真改业务代码：done 可信度（只动测试 = 凑 diff）与范围契约核对共用此判据。
        const expectsCode = expectsCodeChange({ task, readOnly: workContext.readOnly })
        // changed-file 静态扫描摘要（与人类 `docs-tdd changed` 同一把尺子，非阻断）：在完成卡上给出
        // error/warn 计数，让「bot 改的代码有没有踩规则」不再只有 bot 自己知道（D5）。
        let codeRules = null
        // 规则上下文里辅助（非 required）章节缺失时的降级 warnings：随结果卡浮现给群，
        // 否则「用不完整规则执行」只在审计里、无人看见（A2）。required 章节缺失仍在 runAI 里 fail-closed。
        if (aiRun.ruleContext?.warnings?.length) warnNotes.push(...aiRun.ruleContext.warnings)
        // WIP 隔离提示（仅完成态）：failed/blocked 未提交无需提示。
        if (reroutedWip && isCompletedAiStatus(aiRun.result.status)) warnNotes.push(reroutedWipNote(reroutedWip))
        // 只有完成态（done/done_with_warnings）才进规范闸 + done 可信度评估。no_change_needed 是非完成态终局（本仓无对应改动、转后端/别的仓）：
        // 无 diff、无提交，故在此**天然短路**——不进空 diff 评估（否则又被误判失败），走下面与 waiting/blocked 同一条「非 done 直接回写」路径，finally 兜底以 allowCommit=false 回收临时 worktree。
        if (isCompletedAiStatus(aiRun.result.status) && !answerLike) {
          // 临时 worktree 里只有锁文件变了（package.json 没动）= 依赖安装噪音，还原后再核对范围 / 终检。
          const revertDrift = (phase) => {
            if (!workContext.hotfixBranch) return
            const reverted = d.revertLockfileDrift(workContext.cwd)
            if (!reverted.length) return
            console.warn(`[lark-worker] ${task.id} ${phase}：只有锁文件变了（依赖安装的漂移），已还原 ${reverted.join('、')}`)
            d.updateTaskAudit(auditContext, { lockfileDriftReverted: [...(auditContext?.record?.lockfileDriftReverted || []), ...reverted] })
          }
          revertDrift('AI 跑完')
          // 状态查询是严格只读：不跑会 `git add -N` / 触发纠正 AI 的代码规范闸，也不读取现有 WIP
          // 来证明本次完成；只要求 AI 正常返回结构化 done。普通变更任务照常跑全部检查。
          if (!workContext.readOnly) {
            // 纠正一轮后的残留只记不拦（quality-color / quality-note，lib/lark-check-policy，12-09 D4），每次跑都记账（aven 11-29）。
            qualityGate = judgeQualityGate({ d, task, evidence: auditContext?.jsonPath, gate: await d.enforceCodeQuality(workerConfig, task, workContext, auditContext, { base: taskScanBaseOf({ state, workContext }) }) })
            // 这次改掉的接口路径 / 字段还写在本需求历史用例里的，起一趟 AI 同步改用例（lib/lark-spec-sync，aven 12-08 PR-02418）；不拦提交
            const specSync = await d.syncHistoricalSpecs(workerConfig, task, workContext, auditContext, { base: taskScanBaseOf({ state, workContext }) })
            if (specSync.ran) d.updateTaskAudit(auditContext, { specSync: { tokens: specSync.tokens, hits: specSync.hits, changed: specSync.changed } })
          }
          // changedFiles 交叉校验 + 分级探测：enforceCodeQuality 已 `git add -A -N`，此处 name-only diff 含新增文件。
          actualChangedFiles = workContext.readOnly
            ? []
            : (d.gitAt(workContext.cwd, ['diff', '--name-only', 'HEAD']).stdout || '')
                .split('\n').map((line) => line.trim()).filter(Boolean)
          // 收尾提交的定向清单来自同一次实测，保证「提交了什么」与「卡片说改了什么」同源。
          state.taskChangedPaths = actualChangedFiles
          // 系统实测：真实 diff 规模（--shortstat）。
          changeStat = workContext.readOnly ? '' : (d.gitAt(workContext.cwd, ['diff', '--shortstat', 'HEAD']).stdout || '').trim()
          // 逐文件行数（范围契约的行数上限口径）：与 name-only 同一次 `git add -A -N` 之后取，新增文件也计入。
          const changeNumstat = workContext.readOnly ? '' : d.gitAt(workContext.cwd, ['diff', '--numstat', 'HEAD']).stdout || ''
          if (!workContext.readOnly) {
            const finalIdentity = d.inspectWorktreeIdentity({
              cwd: workContext.cwd,
              expectedBranch: state.executionIdentity?.branch,
              expectedHeadSha: state.executionIdentity?.headSha,
            })
            if (!finalIdentity.ok) {
              const failText = buildVerificationFailedResult({
                task,
                cwd: workContext.cwd,
                receipt: {
                  checks: [{ id: 'git-identity', ok: false, stderr: finalIdentity.problems.join('；') }],
                },
              })
              d.updateTaskAudit(auditContext, { finalVerification: { status: 'failed', ok: false, identity: finalIdentity } })
              await failWith(failText, 'worker', { carry: aiRun.result, gate: 'git-identity' }) // 拦的是提交不是回答：这轮写好的回话带上、出口扣成草稿（carry 只给这类闸，见 outcomeFromWorkerFailure）
              return
            }
            // 所有 AI 实施与规范纠正均已结束后再跑；因此回执覆盖的是将要提交的最终内容，而非纠正前快照。
            if (actualChangedFiles.length) await d.prepareRootTools(workContext.cwd) // 异步装依赖（aven 11-25），装的时候 worker 照常转
            revertDrift('准备提交工具后')
            // 改动相关的单测、有没有新增类型报错由 worker 自己跑（app-tests / app-typecheck，aven 11-27），AI 自报的 checks 不算数；finalChecks 是本机另配的老路径。
            // 只有提交前提（git add -N、读不到改动）没过才停；别的红在 runResultPasses 里交回去改过了，还红照常提交、结论里写红在哪（12-09 D4）。
            state.workerVerification = await runWorkerVerification({ d, task, aiRun, evidence: auditContext?.jsonPath, cwd: workContext.cwd, changedFiles: actualChangedFiles, baselineCwd: workContext.sourceWorktree || null, finalChecks: workerConfig.localConfig?.finalChecks || null })
            d.updateTaskAudit(auditContext, { finalVerification: { ...state.workerVerification, identity: finalIdentity, executor: aiRun.executor || null, sessionId: aiRun.sessionId || null } }) // 会话 id：审计里留着，排查时对得上是哪一趟
            if (!state.workerVerification.ok) {
              const failText = buildVerificationFailedResult({ task, receipt: state.workerVerification, cwd: workContext.cwd })
              console.error(`[lark-worker] ⛔ ${task.id} Worker 最终复验失败：${formatWorkerVerificationLine(state.workerVerification)}`)
              await failWith(failText, 'worker', { gate: state.workerVerification.checks.find(isBlocking)?.id || 'final-verification' })
              d.updateTaskAudit(auditContext, { status: 'failed', gateway: { status: 'failed', result: failText } })
              return
            }
          }
          // 静态扫描只在真有改动时跑（零改动的路径下面会被判不可信直接降级，跑它没意义）。
          if (!workContext.readOnly && actualChangedFiles.length) {
            codeRules = d.runCodeRulesScan({ cwd: workContext.cwd, base: taskScanBaseOf({ state, workContext }) })
            d.updateTaskAudit(auditContext, { codeRules })
            if (!codeRules.ran) console.warn(`[lark-worker] ⚠ ${task.id} 规则扫描未跑成（不阻断）：${codeRules.reason}`)
            // 只算本次实测改动文件里的命中，只记不拦（lib/lark-check-policy，12-09 D4），每次扫描记账、命中进提醒（aven 11-29 S5）。
            judgeCodeRulesScan({ d, task, evidence: auditContext?.jsonPath, summary: codeRules, changedFiles: actualChangedFiles, diffHash: state.workerVerification?.fingerprint?.diffHash || null, warnNotes })
          }
          // done 可信度三道（done-empty-diff / done-tests-only / done-l2-typecheck）：拦不拦只看检查表，每次记账（12-01 C4）；类型看 worker 终检跑的，不看 AI 自报的 checks。
          const assessment = judgeDoneResult({
            d, task, evidence: auditContext?.jsonPath, diffHash: state.workerVerification?.fingerprint?.diffHash || null, verificationChecks: state.workerVerification?.checks || [],
            reportedChangedFiles: aiRun.result.changedFiles, actualChangedFiles, readOnly: workContext.readOnly,
            // 修复/缺陷/需求类任务预期真改业务代码；只动测试文件=凑 diff 冒充完成，不可信（自测 / 文档任务本就以测试 / 文档为交付物，不列入）。
            expectsCodeFix: expectsCode,
            ...doneContextOf({ gitAt: d.gitAt, workContext, actualChangedFiles, task, startedAt: auditContext?.record?.startedAt }),
          })
          if (!assessment.trustworthy) {
            // done 但工作区零改动 / 修复类只动测试（检查表里有拦截权、没被降级）→ 不按已完成处理，降级需人工复核。
            const failText = `${buildNeedsReviewResult(task)}\n附：${assessment.notes.join('；')}`
            await failWith(failText, 'worker', { gate: assessment.checks.find(isBlocking)?.id || null })
            d.updateTaskAudit(auditContext, { status: 'failed', gateway: { status: 'failed', result: failText } })
            return
          }
          // 到这里 assessment.trustworthy 恒为 true。剩下的 notes 是「AI 漏报/虚报改动文件」、只记不拦的那几道没过 / L2 没验到类型这类
          // 非阻塞提醒——附到完成卡供人工核对即可。
          warnNotes.push(...assessment.notes)
          // 范围契约核对（可信之后、提交之前）：实测改动 ⊆ 分析阶段 scope ∪ 自动放行 ∪ 人工已批准扩大的文件，不碰禁区、集合型任务给了兄弟清单。
          // 只有碰了禁区（依赖 / 构建 / 提交钩子配置）才不提交、不回滚，挂起 waiting_confirmation：人回复本卡片「确认扩大范围」即走控制通道的续跑出口，
          // 被拦文件记入 task.scopeApprovals 后重跑；越界 / 缺兄弟清单照常提交、进提醒（12-09 D4，lib/lark-check-policy scope-contract）。
          if (expectsCode && policy.scopeContract) { // 策略表 scopeContract=false 的（PTC 单）不走分析阶段、没有范围契约：范围以 PTC 清单为准
            scopeGate = resolveScopeGate({
              task,
              scope: aiRun.scope,
              actualChangedFiles,
              numstat: changeNumstat,
              workKind: resolveWorkKind(task),
              budgets: workerConfig.localConfig?.scopeBudgets,
            })
            d.updateTaskAudit(auditContext, { scopeCheck: scopeGate.check, scopeApprovals: task.scopeApprovals || [] })
            if (scopeGate.blocking) { // 拦不拦只看检查表那行 scope-contract（拦下 = 不提交、挂起 waiting_confirmation）
              console.error(`[lark-worker] ⛔ ${task.id} 范围契约核对不通过，未提交，挂起待人工确认扩大范围：\n${scopeGate.blockedText}`)
              await reportStatus('waiting_confirmation', scopeGate.blockedText, aiRun.executor, null, undefined, {
                scopeRequest: scopeGate.scopeRequest,
                outcome: outcomeFromWorkerFailure({ summary: '改动碰了依赖 / 构建 / 提交钩子配置文件，没提交', blockers: scopeGate.scopeRequest?.paths || [], nextStep: '确认可以改这些文件就回「确认扩大范围」，我接着做', change: { committed: false, gate: 'scope-contract', reason: (scopeGate.scopeRequest?.paths || []).join('、').slice(0, 300) } }),
              })
              d.updateTaskAudit(auditContext, {
                status: 'waiting_confirmation',
                gateway: { status: 'waiting_confirmation', result: scopeGate.blockedText },
              })
              return
            }
            // 越界 / 缺兄弟清单 / 声明纳入但实测没改的兄弟位置：只提示不阻断。
            warnNotes.push(...scopeGate.warnNotes)
          }
        }
        let resultText = formatStructuredAiResult(aiRun.result, { readOnly: workContext.readOnly })
        if (qualityGate?.note) {
          // 没拦的残留（arbitrary value 等，可能无对应 token）附到完成消息供人工 review。
          task.qualityNote = qualityGate.note
          warnNotes.push(task.qualityNote)
        }
        const contradiction = completionContradictionNote(resultText) // 结论自相矛盾只提醒不扣卡（livesite #56 #58）
        if (contradiction) warnNotes.push(contradiction)
        if (warnNotes.length) resultText += `\n⚠ ${warnNotes.join('；')}`
        // 系统实测栏（见 lark-runner-steps appendCompletionEvidence）：只读任务没有实测改动，不加。
        if (isCompletedAiStatus(aiRun.result.status) && !workContext.readOnly && !answerLike) {
          resultText = appendCompletionEvidence({ resultText, task, actualChangedFiles, changeStat, workerVerification: state.workerVerification, scopeGate })
        }
        // 实施阶段按契约要求自停（waiting_confirmation 并在 blockers 里点名要追加的文件）：转成与收尾越界同形的
        // 待批准请求，人回复「确认扩大范围」即可一键放行，而不必再把路径抄一遍。
        const scopeRequest = aiRun.result.status === 'waiting_confirmation' && expectsCode
          ? scopeRequestFromBlockers({ scope: aiRun.scope, approvals: task.scopeApprovals, blockers: aiRun.result.blockers })
          : null
        if (scopeRequest) {
          resultText += `\n如确认可以改上述契约外文件（${scopeRequest.paths.join('、')}），回复本卡片「确认扩大范围」即并入修改范围续跑。`
        }
        // owner（AI 推断的责任人角色/关键词）随回写带给 Gateway，用于 waiting/blocked 卡片 @ 责任人。结构化 outcome（人话出口只读它）：report 按本轮会话里真跑过的探针 / 浏览器核实；代答 / 实测按契约映射状态（查不到也是 done）。
        const evidence = applyArchiveRetest({ task, aiRun, evidence: d.runEvidenceFor({ aiRun, cwd: workContext.cwd, verify: workerConfig.localConfig?.verify || null }) }) // 代码按用例账跑的那一轮并进结论
        const mapped = mapStatusForContract({ contract: task.contract || null, aiStatus: aiRun.result.status, outcome: buildOutcome({ aiResult: aiRun.result, actualChangedFiles, evidence, warnNotes, task, cause: aiRun.analysis?.causeNote || null, lateSeen: aiRun.lateSeen || null, config: workerConfig.localConfig || {}, envCheck: checkEnvTarget({ targets: task.envTargets || [], envSites: workerConfig.localConfig?.envSites, evidence }) }) })
        let gatewayStatus = mapped.status
        // 先落盘、再报喜：done 必须在收尾提交成功之后才回写，提交失败就地降级 failed，
        // 否则群里的「已完成」会跑在提交前面，改动只躺在工作区、下一轮清理就没了。
        if (gatewayStatus === 'done' && !workContext.readOnly && !answerLike) {
          // 协作式取消·检查点②（提交之前，最关键）：AI 跑完到提交之间人可能刚结单。此处检出即
          // 跳过提交、不回写 done、直接 return——finally 会以 allowCommit=false 收尾（temp worktree 清掉、
          // 命中的已有 worktree 不提交），已取消任务的改动绝不进分支。群里「已取消」卡由控制通道已发，不重复。
          if (await supersededMidRun('提交')) return
          const finalized = await finalizeWork({ allowCommit: true })
          if (!finalized.ok) {
            console.error(`[lark-worker] ⛔ ${task.id} AI 判完成但收尾提交失败，降级为 failed：${finalized.reason}`)
            gatewayStatus = 'failed'
            resultText = buildCommitFailedResult({ task, resultText, cwd: workContext.cwd, reason: finalized.reason })
            mapped.outcome.change = { committed: false, gate: 'commit', reason: String(finalized.reason || '').slice(0, 300) }
          } else {
            // 按真提交了没有记：交付私信据它补「已提交」（lark-delivery committedFactOf）；redChecks：交回去改过还红、照常提交的那几道和红在哪，日报列出来（12-09 D4）
            const redChecks = finalized.committed ? redChecksOf(state.workerVerification?.checks || []).filter((check) => check.enforce === 'fix').map(({ id, where }) => ({ id, where })) : []
            mapped.outcome.change = { committed: Boolean(finalized.committed), gate: null, reason: null, ...(redChecks.length ? { redChecks } : {}) }
            // 线上值班单改到了别人最近提交的代码（aven 12-04）：按 origin/online 算出是谁的，交付时私聊他们（lib/lark-duty-delivery）。
            if (task.duty && finalized.committed && workContext.hotfixBranch) {
              mapped.outcome.dutyAuthors = dutyAuthorsAfterCommit({ repo: workContext.repoRoot || repoRoot, branch: workContext.hotfixBranch, baseRef: workContext.baseRef || DUTY_BASE_REF, selfEmails: workerConfig.localConfig?.duty?.selfEmails || [], git: d.gitAt || gitAt })
            }
            if (workContext.parallelBug && finalized.committed) {
              // 合并队列（plan-local-gate-deploy-check §4.2）：接到需求分支最新代码后面、本地连环境自测绿了才快进进去；没进去改成待确认
              const held = await mergeViaQueue({ d, task, workContext, auditContext, aiRun, mapped, localConfig: workerConfig.localConfig, signal })
              if (held) ({ gatewayStatus, resultText } = held)
            }
          }
        }
        const reported = await reportStatus(gatewayStatus, resultText, aiRun.executor, aiRun.result.owner, workContext.parallelBug && gatewayStatus === 'done' ? workContext.sourceBranch : undefined, {
          noChangeReason: aiRun.result.noChangeReason,
          scopeRequest,
          outcome: mapped.outcome,
        })
        recordArchiveDeltaStep({ d, task, workContext, aiResult: aiRun.result, auditContext }) // 档案增量只在这里写（校验不过只记日志）
        if (reported?.queued) return // 网关没接住、结果已落盘待重发（lib/lark-report-outbox）：不读状态、不补报 failed（11-25 PR-02679 done 被补成 failed）
        latestTask = await getTask(task.id)
        d.updateTaskAudit(auditContext, { status: latestTask?.status || gatewayStatus, gateway: { status: latestTask?.status || gatewayStatus, result: latestTask?.result || resultText } })
      }

      if (latestTask?.status === 'running') {
        // AI 退出但没显式回写 done/failed → 一律判失败待人工复核（不分任务类型，绝不兜底成功）
        await reportStatus('failed', buildNeedsReviewResult(task))
        d.updateTaskAudit(auditContext, { status: 'failed', gateway: { status: 'failed', result: buildNeedsReviewResult(task) } })
        return
      }

      // 规范闸兜底：正常结构化 done 已在上面回写时跑过规范闸（qualityGate 已置），此处仅覆盖极端遗漏路径。
      // 结果卡已由上面的 reportStatus 发出，故此处不重发卡片，只保证「进分支的代码」变干净。
      if (latestTask?.status === 'done' && !qualityGate && !workContext.readOnly && !answerLike) { // 只读 / 代答没有进分支的代码，不跑（11-02：原来在主仓 git add -N）
        const gate = await d.enforceCodeQuality(workerConfig, task, workContext, auditContext, { base: taskScanBaseOf({ state, workContext }) })
        const judged = judgeQualityGate({ d, task, gate, evidence: auditContext?.jsonPath })
        if (judged.note) {
          task.qualityNote = judged.note
          console.error(`[lark-worker] ⚠ ${task.id} 规范闸残留：\n${formatViolations(gate.remaining)}`)
        }
      }
    } catch (error) {
      const latestTask = await getTask(task.id)
      let failureOutcome = null
      // 优雅退出中断（signal.aborted 且非截止超时）不写 failed：任务已被交还队列待重领；即便释放请求也失败了，
      // 也宁可保留 running 交给租约过期回收，绝不把一条正常任务误标成 failed。截止时间到（TimeoutError）要写 failed。
      if (latestTask?.status === 'running' && !isShutdownAbort(signal)) {
        // 自愈环 2：指纹 → 剧本（可重排队的类交还队列重领一次、不发失败卡）→ 台账 → 失败卡带归类与旁证。
        failureOutcome = await d.handleTaskFailure({
          client,
          task,
          error,
          reportStatus,
          auditContext,
          enabled: playbookEnabled,
          signal,
          onFail: (info) => d.maybeOpenSelfFix({ task, error, auditContext, enabled: selfFixOn, ...info }),
          collectEvidence: () => d.readFailureEvidence({
            cwd: workContext.cwd,
            sinceHeadSha: state.executionIdentity?.headSha,
            phase: auditContext?.record?.status,
            readOnly: Boolean(workContext.readOnly),
          }),
        })
      }
      d.updateTaskAudit(auditContext, {
        status: latestTask?.status === 'running' ? 'failed' : latestTask?.status || 'failed',
        error: error instanceof Error ? error.message : String(error),
      })
      d.logTaskException({ task, error, outcome: failureOutcome })
    } finally {
      let finalTask
      try {
        finalTask = await getTask(task.id)
      } catch (error) {
        console.error(`[lark-worker] ⚠ ${task.id} 收尾时无法读取最终状态，按未完成保留可能的半成品：${error.message}`)
        d.updateTaskAudit(auditContext, { error: `读取最终状态失败：${error.message}` })
      }
      d.updateTaskAudit(auditContext, {
        status: finalTask?.status || auditContext?.record.status || 'unknown',
        gateway: finalTask ? { status: finalTask.status, result: finalTask.result } : auditContext?.record.gateway,
        completedAt: new Date().toISOString(),
      })
      // 收尾兜底：正常 done 已在发卡前收尾过（finalized=true，此处跳过）。剩下的是失败/阻塞/异常路径——
      // 有改动就保留现场待人工，无改动才清理；命中已有 worktree 时一律不提交。
      if (!state.finalized) {
        // 代答 / 实测不提交：done 也只清临时 worktree（11-02 复核：原来按 done 走提交 → 缺终检指纹 → 只告警、worktree 留着）。
        const outcome = await finalizeWork({ allowCommit: finalTask?.status === 'done' && !answerLike }) // await：收尾做完 runTask 才 resolve，调度器的目录道（inFlight）占到这里
        // 极端路径：状态已是 done（非本函数回写，如遗漏路径）却收尾失败，卡片已发出无法降级，只能告警。
        if (!outcome.ok && finalTask?.status === 'done') {
          console.error(`[lark-worker] ⚠ ${task.id} 已置 done 但收尾提交失败（卡片已发出，无法降级）：${outcome.reason}`)
        }
      }
    }
  }

  // 租约心跳 + 单一截止时间：
  //   · 租约从领取起算、原来不续期，分析 + 实施 + 纠正 + 重试的长任务会被当孤儿回收重跑；
  //     现在每 leaseMs/3 给 gateway 续一次（epoch 不符即停，说明本次执行已被作废）。
  //   · 截止时间 = 领取时刻 + taskBudgetMs（默认 150min，LARK_TASK_BUDGET_MS），与退出信号合成一个 signal 传下去，
  //     到点统一中断。截止中断按失败处理（TimeoutError），退出中断不写 failed（isShutdownAbort）。
  return async function runTask(task, workContext, { signal } = {}) {
    const stopLease = d.startLeaseHeartbeat({ client, task })
    const deadline = AbortSignal.timeout(remainingTaskBudgetMs(task))
    const combined = typeof AbortSignal.any === 'function' ? AbortSignal.any([deadline, ...(signal ? [signal] : [])]) : signal || deadline
    try {
      return await runTaskBody(task, workContext, { signal: combined })
    } finally {
      stopLease()
      await releaseBugClaimStep({ task, workContext, getTask }) // 这张 bug 单了结了就放掉认领（lib/lark-bug-claim）；挂起等人的留着
    }
  }
}
