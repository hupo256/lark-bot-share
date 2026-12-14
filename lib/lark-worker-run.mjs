/**
 * Lark Worker 的 AI 编排层：装载 worker 本地配置，
 * 以及 AI 运行：非只读任务不分执行器一律「只读分析（输出范围契约 scope）→ 实施」两阶段并校验只读约束；
 * 只读查询 claude/pi/cursor 单趟。
 * bug 表修复任务在此之前统一先跑只读分诊（lark-triage），只有判定 frontend_fix 才进入上述流程。
 */

import { readKnowledge } from './lark-knowledge.mjs'
import { ensureArchive, readArchiveIndex } from './lark-archive.mjs'
import { prepareTaskCodeMap } from './lark-code-map.mjs'
import { loadExecutorVoice } from './lark-voice.mjs'
import { readFileSync } from 'node:fs'
import { repoRoot } from './lark-worker-env.mjs'
import { resolveFromLarkBotRoot } from './lark-paths.mjs'
import { appEvidenceOf, buildFocusedRuleContext, readRuleRevisions, rebuildRuleContextForScope, stripAutoLoadedRules, userClaudeMdHasHardRules } from './lark-rule-context.mjs'
import { taskTextForRuleRouting } from './lark-doc.mjs'
import { resolveCommandType } from './lark-message.mjs'
import { expectsCodeChange, resolveAnalysisGate, resolveWorkKind } from './lark-work-policy.mjs'
import { blockerTexts } from './lark-analysis-blockers.mjs'
import { applyScopeApprovals, declaredScopePaths, extractRepoPaths, resolveLineBudget } from './lark-scope-contract.mjs'
import { createHash } from 'node:crypto'
import { buildAnalysisPrompt, buildTaskPrompt, buildTaskPromptParts, buildTriagePrompt, buildWorkerSystemPrompt } from './lark-worker-prompts.mjs'
import { priorFixRoundsOf } from './lark-fix-rounds.mjs'
import { buildPtcResumePrompt } from './lark-worker-modes.mjs'
import { clearResumable, markResumable } from './lark-resumable.mjs'
import { kindPolicyOf, needsAnalysisFor, resumableFor } from './lark-task-kind.mjs'
import { readPersona } from './lark-classify-prompt.mjs'
import { execAiExecutor, resolveAiExecutor, resolveAiModelConfig, resolveClaudeSettingSources } from './lark-ai-executor.mjs'
import { egressScopeOf, egressTestDataEnvsOf } from './lark-egress-policy.mjs'
import { detectShadowedAgentsDoc } from './lark-work-context.mjs'
import { BASE_REF, COMMIT_TIMEOUT_MS, gitAt, snapshotWorktree } from './lark-worker-git.mjs'
import { updateTaskAudit } from './lark-worker-audit.mjs'
import { analysisInputKey, findReusableAnalysis, findReusableImplementation } from './lark-analysis-reuse.mjs'
import { APP_CHECKS_TIMEOUT_MS, captureWorkingTreeFingerprint, formatWorkerVerificationLine, runFinalVerification } from './lark-final-verification.mjs'
import { spawnSync } from 'node:child_process'
import { blockedResultFromAnalysis } from './lark-worker-results.mjs'
import { prepareSelfTestSpec } from './lark-bug-selftest-gate.mjs'
import { alreadyFixedResult } from './lark-bug-already-fixed.mjs'
import { startBugFix } from './lark-bug-claim.mjs'
import { taskSteerOf } from './lark-late-messages.mjs'
import { sessionToResume } from './lark-principal-session-land.mjs'
import { groupScopeOf, sessionScopeKeyOf } from './lark-principal-session-mode.mjs'
import { markSessionBusy, releaseSession, rememberSession } from './lark-principal-session-store.mjs'
import { remainingTaskBudgetMs } from './lark-task-runner-support.mjs'
import { collectTriageFacts, envFixStateOf, formatTriageFacts, resolveTriageOutcome, shouldRunTriage } from './lark-triage.mjs'
import { withPtcEnvs } from './lark-env-sites.mjs'

// 执行器超时给收尾留余量（策略表 executorTimeout=finalizeReserve，现在只有 PTC 单，lib/lark-task-kind；aven 12-01）：原来 = 任务剩余预算，执行器跑满时任务截止也到了，终检和提交没时间跑、整趟白做。
// 余量 = 终检里最长的应用内自测（单测 / 类型检查并行，APP_CHECKS_TIMEOUT_MS = 5 分钟）+ git commit 的超时（业务仓提交钩子，COMMIT_TIMEOUT_MS = 5 分钟）。
// 剩余预算本来就不到余量时照旧给 1 分钟下限（同 remainingTaskBudgetMs 的下限），不给 0。纯函数。
export const PTC_FINALIZE_RESERVE_MS = APP_CHECKS_TIMEOUT_MS + COMMIT_TIMEOUT_MS
export const ptcExecutorTimeoutMs = (task, now = Date.now()) => Math.max(60_000, remainingTaskBudgetMs(task, now) - PTC_FINALIZE_RESERVE_MS)

// 测试反馈类任务不该被 G2 / PRD / 历史门禁等流程材料卡住，但「一律放行」同样错。
// 判定已下沉到 lark-work-policy.mjs：AI 给出的 blockers 自带归类（kind / sensitive，lib/lark-analysis-blockers），
// 再由 workKind 决定哪些类构成停机理由；soft / decision 转成显式假设随实施 prompt 下发。
// 这里只保留一层薄适配（旧签名 (task, analysis) → analysis），供既有调用点与单测使用。
// 工作目录的 HEAD（分析复用指纹的一部分）；不是 git 仓库返回 null。
// 现场已有的改动（续跑 / 重开时上一代留下的）：git status 里的路径，判本单在哪类工程用。读不到给 []。
const worktreeChangedPaths = (cwd) => {
  const result = gitAt(cwd, ['status', '--porcelain'])
  if (result.status !== 0) return []
  return String(result.stdout || '').split('\n').map((line) => line.slice(3).split(' -> ').pop().trim().replace(/^"|"$/g, '')).filter(Boolean).slice(0, 200)
}

// 需求分支上已提交的改动（相对线上 origin/online 的合并基点到 HEAD）：判本单在哪类工程最强的结构信号——bug 单开工时现场常是干净的、
// 正文里也没有路径，但分支上整个需求改过哪些文件是现成的（11-29 复查 P4：回放里 bug 单开工时工程一律判不出）。读不到给 []。
const branchChangedPaths = (cwd) => {
  const result = gitAt(cwd, ['diff', '--name-only', `${BASE_REF}...HEAD`])
  if (result.status !== 0) return []
  return String(result.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 200)
}

const gitHead = (cwd) => (cwd ? spawnSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() || null : null)

export const normalizeAnalysisForTask = (task, analysis) => resolveAnalysisGate({ task, analysis }).analysis

export const loadWorkerLocalConfig = (configPath) => {
  if (!configPath) return {}
  // 入口包装传的是锚定 larkRuntimeDir 的绝对路径；相对路径（手工调用）按本仓根解析，不再依赖业务主仓 cwd。
  const absolutePath = resolveFromLarkBotRoot(configPath)
  let raw
  try {
    raw = JSON.parse(readFileSync(absolutePath, 'utf8'))
  } catch (error) {
    throw new Error(`worker config 读取失败（${absolutePath}）：${error.message}`)
  }
  // 环境 → 站点地址 / 能真写的环境以 PTC browser-sites.json 为准（lib/lark-env-sites）
  return withPtcEnvs(raw)
}

// deps 仅供单测注入 mock 执行器 / 快照（不起真实 AI CLI、不读真实 git）；生产调用不传。
/**
 * 分析阶段判 blocked（按提示 scope 填 null）、阻塞分类又把它放行成 ready 时，契约就空了——实施改完必被 missingScope 拦下挂起
 *（11-04 b3 ep-1021-193c03：Pablo「关闭直播间内的礼物入口」，三条都是 soft / decision 放行，第三条已点名只改 ChatInput.tsx，
 * 实施照改、收尾按「分析阶段未给出 scope」挂起等 aven 确认，群里只剩一句「接着做」）。这时用分析结论里点名的文件补一份契约：
 * blockers / requirements / summary 里写到的仓库相对路径即 targets。一个都没点名返回 null（照旧按缺契约处理）。纯函数便于单测。
 */
export const scopeFromAnalysisText = (analysis) => {
  if (!analysis || typeof analysis !== 'object') return null
  const texts = [analysis.summary, ...blockerTexts(analysis.blockers), ...(Array.isArray(analysis.requirements) ? analysis.requirements : [])]
  const paths = extractRepoPaths(texts.filter((text) => typeof text === 'string').join('\n'))
  if (!paths.length) return null
  return { targets: paths.map((path) => ({ path, symbols: [], reason: '分析结论里点名要改的文件（阻塞放行后补的契约）' })), siblings: { searchQueries: [], items: [] } }
}

// 运行中插话（lib/lark-claude-steer）：分析 / 实施 / 单趟共用一份「读到哪了」（lib/lark-late-messages taskSteerOf）；跑的期间塞进去的消息
// 并进 lateSeen（网关据此换回复目标、不为它们重开，同交结果前的复核），steerSeenUntil 让交结果前的复核从这里接着看。
export const runAI = async (workerConfig, task, workContext, auditContext, signal, options = {}) => {
  // 插话开不开看策略表（lib/lark-task-kind steer）：PTC 单不开——插话见到 result 事件就关 stdin，PTC 派的子 agent 之后的工具调用会被拒（11-28 无头长任务探针）。
  const steer = options.steer === undefined ? (kindPolicyOf(task, workContext).steer ? taskSteerOf({ task, localConfig: workerConfig.localConfig }) : null) : options.steer
  // 续着他的私信会话改码期间占住它：他又来一条私信时，那边分叉出新会话，不和这一趟同写一份记录（lib/lark-principal-session-store）。
  const heldSession = sessionToResume(task)
  const { holdSession = markSessionBusy, freeSession = releaseSession } = options
  const forkSession = heldSession ? !holdSession({ sessionId: heldSession, taskId: task.id }).ok : false
  const run = await runAIStages(workerConfig, task, workContext, auditContext, signal, { ...options, steer, forkSession })
    .finally(() => heldSession && freeSession({ sessionId: heldSession, taskId: task.id }))
  if (!run || !steer?.state.seen.length) return run
  return { ...run, lateSeen: [...(run.lateSeen || []), ...steer.state.seen], steerSeenUntil: steer.state.sinceMs }
}

const runAIStages = async (workerConfig, task, workContext, auditContext, signal, { exec: execImpl = execAiExecutor, snapshot = snapshotWorktree, findReusable = findReusableAnalysis, findReusableImpl = findReusableImplementation, recheck = runFinalVerification, fingerprintOf = captureWorkingTreeFingerprint, gitHeadOf = gitHead, detectAgentsDoc = detectShadowedAgentsDoc, hasGlobalRules = userClaudeMdHasHardRules, changedPathsOf = worktreeChangedPaths, branchPathsOf = branchChangedPaths, fixRoundsOf = priorFixRoundsOf, onCause = null, steer = null, forkSession = false, noteSession = rememberSession } = {}) => {
  // 自愈重跑提示（task.selfHealHint，task-runner 开工时从失败台账算出）追加到分诊 / 分析 / 实施提示末尾。
  const exec = (options) => execImpl(task.selfHealHint ? { ...options, promptText: `${options.promptText}\n\n${task.selfHealHint}` } : options)
  const executor = resolveAiExecutor(workerConfig, task)
  const cwd = workContext.cwd || repoRoot
  // 续着的会话分叉 / 续不上另开了：新的那段记到这张单名下（场景跟着原来那段），之后引用结果再说时续的是真动过手的那段
  const noteFork = ({ heldSession, sessionId }) => heldSession && sessionId && sessionId !== heldSession && noteSession({ sessionId, cwd, project: task.project || null, taskIds: [task.id], forkedFrom: heldSession, ...(groupScopeOf(task) ? { scope: sessionScopeKeyOf(task) } : {}) })
  const policy = kindPolicyOf(task, workContext) // 按单类分叉的都问这一行（lib/lark-task-kind）
  // 只取规则来源版本（~/.ai-rules 与 lark-bot 仓库的 git HEAD）用于审计/AI 上下文注入，不判 stale：
  // 拆仓后不再读 docs_tdd 引擎的发布指纹，版本号足以事后还原当次注入的规则原文。
  const ruleRevisions = readRuleRevisions()
  const leanRuleRouting = workContext.readOnly || workContext.singlePass
  const routingText = taskTextForRuleRouting(task, { lean: leanRuleRouting })
  // 本单在哪类工程只认结构（lib/lark-rule-context appEvidenceOf）：正文 / 附件名里的 apps/… 路径、上一代改过的 / 待批的文件、现场已有改动、
  // 需求分支上已提交的改动（branch）。
  const ruleInput = {
    taskText: routingText,
    hasImage: (task.attachments || []).some((item) => item?.type === 'image'),
    isFix: resolveCommandType(task).type === 'fix',
    ruleRevisions,
    appEvidence: appEvidenceOf({ text: routingText, task, extra: [
      ...(workContext.cwd && !workContext.readOnly ? changedPathsOf(workContext.cwd) : []).map((path) => ({ path, via: 'worktree' })),
      ...(workContext.cwd ? branchPathsOf(workContext.cwd) : []).map((path) => ({ path, via: 'branch' })),
    ] }),
    repoRoot: workContext.cwd || null,
  }
  const ruleContext = buildFocusedRuleContext(ruleInput)
  // claude 会自动加载 CLAUDE.md / ~/.ai-rules/AGENT.md：提示里不再重复这些章节（审计仍记完整 sources）。
  // AGENT.md 章节只在本机 ~/.claude/CLAUDE.md 真带着它时才剔（换机器没软链就照常注入，不裸跑）。
  const settingSources = executor === 'claude' ? resolveClaudeSettingSources(workerConfig.localConfig) : null
  const globalAutoLoaded = executor === 'claude' && hasGlobalRules()
  const promptRules = executor === 'claude' ? stripAutoLoadedRules(ruleContext, { globalAutoLoaded }) : ruleContext
  const verify = workerConfig.localConfig?.verify || null
  // 上下文分层（docs/plan/upgrade-plan-context-layers-2026-11-01.md S2）：claude 的驾驶规则走 --append-system-prompt，
  // 分析与实施共用同一份（续会话沿用首轮快照）；其它执行器没有系统层参数，由 buildTaskPrompt 拼进同一份提示。
  // AGENTS.md 遮蔽只对 claude 有意义（codex 原生读 AGENTS.md），在主仓检测一次。
  const agentsDocShadowed = executor === 'claude' && detectAgentsDoc(repoRoot)
  // 口吻（lib/lark-voice loadExecutorVoice：说话方式 + 固定例子）进系统层，执行器写的 say 就是发出去的原话（出口不再改写）。没有 persona 文件不带。
  const voice = loadExecutorVoice()
  const systemPromptText = executor === 'claude' ? buildWorkerSystemPrompt({ verify, agentsDocShadowed, voice }) : null
  updateTaskAudit(auditContext, {
    executorLayers: executor === 'claude'
      ? {
          settingSources: settingSources.value,
          isolated: settingSources.isolated,
          isolationReason: settingSources.reason,
          strictMcp: true,
          systemPrompt: workContext.readOnly ? null : { chars: systemPromptText.length, sha256: createHash('sha256').update(systemPromptText).digest('hex').slice(0, 16) },
        }
      : null,
    status: executor === 'codex' || !workContext.readOnly ? 'analyzing' : 'running',
    rules: {
      omittedAutoLoaded: promptRules.omittedAutoLoaded || [],
      scenario: ruleContext.scenario,
      scenarios: ruleContext.scenarios,
      signals: ruleContext.signals,
      scenes: ruleContext.scenes,
      appKinds: ruleContext.appKinds,
      fingerprint: ruleContext.fingerprint,
      aiRulesRevision: ruleContext.aiRulesRevision,
      larkBotRevision: ruleContext.larkBotRevision,
      sources: ruleContext.sources,
      warnings: ruleContext.warnings,
      notes: ruleContext.notes,
      contained: ruleContext.contained,
    },
  })

  const commonOptions = {
    executor,
    cwd,
    attachments: task.attachments || [],
    localConfig: workerConfig.localConfig,
    auditLogPath: auditContext?.logPath,
    // 只读命令（状态/status）：codex 用只读沙箱，绝不落任何写。
    readOnly: Boolean(workContext.readOnly),
    // 优雅退出信号：abort 时中断底层 AI 子进程（worker 收到 SIGTERM -> 交还任务 -> 杀 AI）。
    signal,
    // 代答 / 实测：出网只许配置的环境（命令层核对，lib/lark-egress-policy）。
    egressScope: egressScopeOf(task),
    // 原话明确要造测试数据（契约 testData）+ 配置 testData.envs：这些环境放开用测试号建测试内容。
    egressTestDataEnvs: egressTestDataEnvsOf(task, workerConfig.localConfig),
    // 运行中插话：只对 claude 事件流的分析 / 实施 / 单趟生效（分诊走 stdout 结构化，执行器自己不插）。
    ...(steer ? { steer } : {}),
  }

  // 开工前看需求分支上是不是别人已经修了这单（lib/lark-bug-already-fixed，aven 11-25 BUG-8382 重复修）：修了就不再分诊 / 改
  const alreadyFixed = await alreadyFixedResult({ task, repo: workContext.sourceWorktree || cwd, ref: workContext.sourceBranch || 'HEAD' }).catch(() => null)
  if (alreadyFixed) {
    console.log(`[lark-worker] ${task.id} ${alreadyFixed.summary}`)
    updateTaskAudit(auditContext, { status: alreadyFixed.status, alreadyFixed: alreadyFixed.envFix, final: alreadyFixed })
    return { executor, result: alreadyFixed, ruleContext, scope: null }
  }
  // 认领（lib/lark-bug-claim，共用库 bug-claims，aven 11-28）：PTC 会话在修这张单、或这张单建任务之前分支上就有同号提交 → 不改码，原因带给负责人；
  // 能修就记一笔认领（了结时放掉，lib/lark-runner-steps releaseBugClaimStep）。这一步自己出错不挡修 bug
  const claim = await startBugFix({ task, workContext }).catch((error) => (console.warn(`[lark-worker] ${task.id} bug 单认领没查成（照常开修）：${String(error?.message || error).slice(0, 160)}`), null))
  if (claim?.held) {
    console.log(`[lark-worker] ${task.id} ${claim.result.summary}`)
    updateTaskAudit(auditContext, { status: claim.result.status, bugClaim: claim.audit, final: claim.result })
    return { executor, result: claim.result, ruleContext, scope: null }
  }

  // 上一代改完只卡在终检、现场一字没动：先只重跑检查，过了（且正文没变）就用上一代的结果往下走，不让模型重做一遍（lib/lark-analysis-reuse，aven 11-27）。
  // 12-09 D4 起终检只有提交前提会没过（检查红不再挂单），上一代卡在别的检查上的单（升级前停下的），这次重跑检查就过了、直接往下提交。其余照常让模型接着改（现场还在）。
  if ((task.epoch || 0) > 0 && !workContext.readOnly) {
    const kept = findReusableImpl({ auditJsonPath: auditContext?.jsonPath, taskId: task.id, epoch: task.epoch || 0, taskText: task.text, diffHash: fingerprintOf({ cwd })?.diffHash || null })
    const receipt = kept ? await recheck({ cwd, changedFiles: kept.changedFiles, baselineCwd: workContext.sourceWorktree || null, finalChecks: workerConfig.localConfig?.finalChecks || null }).catch(() => null) : null
    if (kept && !kept.textChanged && receipt?.ok) {
      console.log(`[lark-worker] ${task.id} 上一轮（第 ${kept.epoch} 代）改完只卡在终检，改动没变、这次检查过了（${formatWorkerVerificationLine(receipt)}）：不重跑模型，直接往下走`)
      updateTaskAudit(auditContext, { status: kept.result.status, final: kept.result, analysis: kept.analysis, scope: kept.scope, implementationReused: { fromEpoch: kept.epoch } })
      return { executor, result: kept.result, analysis: kept.analysis, ruleContext, scope: kept.scope }
    }
    if (kept) console.log(`[lark-worker] ${task.id} 上一轮留下的改动${kept.textChanged ? '（之后正文有新话）' : ''}这次检查${receipt?.ok ? '过了' : `仍没过（${receipt ? formatWorkerVerificationLine(receipt) : '检查没跑成'}）`}，照常让模型接着改`)
  }

  let triageForImplementation = null
  if (shouldRunTriage(task, workContext)) {
    updateTaskAudit(auditContext, { status: 'triaging' })
    const facts = collectTriageFacts({ cwd, task })
    const beforeTriage = snapshot(cwd)
    const triageRun = await exec({
      ...commonOptions,
      promptText: buildTriagePrompt(workContext, task, formatTriageFacts(facts)),
      resultKind: 'triage',
    })
    const afterTriage = snapshot(cwd)
    if (beforeTriage.status !== afterTriage.status || beforeTriage.diff !== afterTriage.diff) {
      throw new Error(`${executor} 分诊阶段违反只读约束：git status/diff 在分诊前后发生变化，已停止实施`)
    }
    const triage = triageRun.result
    const outcome = resolveTriageOutcome(triage)
    updateTaskAudit(auditContext, { triage, triageFacts: facts, triageProceed: outcome.proceed })
    console.log(`[lark-worker] ${task.id} 分诊判定 ${triage.verdict}${outcome.proceed ? '，进入实施' : '，不改代码'}：${triage.summary}`)
    if (!outcome.proceed) {
      // 验退单「修复已在代码里」：修复进没进这单的环境由 git 定（不让模型猜），网关据此改已推版 / 待推版（lib/lark-bug-qa-return）
      // 代码里已修好、环境还没包含：修复进没进这单的环境由 git 定（新单、验退单都算，aven 11-24 BUG-8438：新单被判「不是问题」，其实是待推版）
      if (outcome.result.noChangeReason === 'env_version' && policy.triage) outcome.result.envFix = envFixStateOf({ cwd, task, relatedCommits: outcome.result.relatedCommits })
      updateTaskAudit(auditContext, { status: outcome.result.status, final: outcome.result })
      return { executor, result: outcome.result, triage, ruleContext, scope: null }
    }
    triageForImplementation = triage
  }

  // 只读分析阶段（范围契约）：所有执行器在非只读任务上都先只读分析、输出结构化 scope，再实施。
  // 只读命令任务（状态查询）不改文件、无需契约，claude/pi/cursor 仍单趟；codex 保持原有两阶段不变。
  // 分诊已判 frontend_fix 的 bug 表任务同样继续走「分析 → 实施」。
  // 代答 / 实测（契约 answer / verification，11-01）同样单趟：readOnly 或 singlePass（配了页面工具的实测在隔离 worktree 里跑）。
  // 策略表 analysis=never 的（PTC 单，lib/lark-ptc-worktree）也单趟：PTC 自己的清单（§2）和计划（§3.5）就是分析，再跑一遍 bot 的只读分析会拿范围契约 / 行数 / 阻塞闸卡一个整需求。
  const needsAnalysis = needsAnalysisFor({ policy, executor, workContext })
  // 需求档案目录页（有需求号且建过档才有，lib/lark-archive）：单趟提示、分析提示、实施提示同一份。
  ensureArchive(workContext.projectId) // 没档案先同步建骨架（不调模型、1 秒内），这一单就能带上目录页；模型归纳日报后补
  const archiveIndex = readArchiveIndex(workContext.projectId)
  // 工程地图（lib/lark-code-map，plan 3.2 L1）：online 过期先刷；在需求分支上干活就现生成分支地图（同提交 noop），目录随 user 走。
  const codeMap = prepareTaskCodeMap({ projectId: workContext.projectId, cwd: workContext.cwd || null })
  if (!needsAnalysis) {
    // ruleContext 必须随执行结果一并返回：task-runner 要把降级规则章节的 warnings 推到卡片/审计，
    // 否则辅助规则缺失只在此静默降级、群里看不到（A2）。
    // claude 的只读单趟也有系统层（「对人说的话」+ 口吻，buildExecutorVoiceLayer）：走 --append-system-prompt 吃缓存；其它执行器拼成一份。
    const parts = buildTaskPromptParts(workContext, task, executor, {
      ruleContext: promptRules,
      triage: triageForImplementation,
      verify,
      persona: readPersona() || '',
      envSites: workerConfig.localConfig?.envSites || null,
      knowledge: readKnowledge(),
      testAccounts: workerConfig.localConfig?.testAccounts || null,
      testDataEnvs: commonOptions.egressTestDataEnvs,
      // dev / test 放开业务写（config.egress.testWriteEnvs，aven 11-11 / 11-14）：只有实测模式块用，提示与命令层同口径。
      testWriteEnvs: workerConfig.localConfig?.egress?.testWriteEnvs || [],
      archiveIndex,
      codeMap,
      voice,
      agentsDocShadowed, // 只有改码的单趟（PTC 单）用得上：只读单趟的系统层只有口吻
    })
    const fullPrompt = executor === 'claude' ? parts.user : [parts.system, parts.user].filter(Boolean).join('\n\n')
    // PTC 单续上一趟被打断的会话（lib/lark-ptc-worktree priorSessionOf）：只给增量；续不上 executor 用完整提示开新会话（fallbackPromptText）。
    const ptcResume = executor === 'claude' && policy.resume === 'session' ? workContext.ptc?.resumeSessionId || null : null
    // 排空等满时可以打断这一趟（lib/lark-resumable）：策略表 resumable 且是 claude（打断后续得上原会话，现在只有 PTC）；跑完就撤，收尾阶段不打断
    const resumable = resumableFor({ policy, executor })
    if (resumable) markResumable(task.id)
    // 群里 / 分身那段会话判成要长答 / 实测的：续它接着做，已经听懂、查过（PTC 单除外：它自己从头按流程走）；续不上就照常开新会话。
    const heldSession = executor === 'claude' && policy.resume !== 'session' ? sessionToResume(task) : null
    const run = await exec({
      ...commonOptions,
      ...(heldSession ? { resumeSessionId: heldSession, forkSession, fallbackPromptText: fullPrompt, resumeCarriesSystem: true } : {}),
      promptText: ptcResume ? buildPtcResumePrompt({ ptc: workContext.ptc }) : fullPrompt,
      ...(ptcResume ? { resumeSessionId: ptcResume, fallbackPromptText: fullPrompt } : {}),
      systemPromptText: executor === 'claude' ? parts.system : null,
      // PTC 单是一个会话跑完整个需求（清单 → 编码 → 检查 → 冷读 / 浏览器 → 修复）：不套单次 30 分钟上限，到任务截止时间前留出收尾（终检 + 提交）的余量为止
      ...(policy.executorTimeout === 'finalizeReserve' ? { timeoutMs: ptcExecutorTimeoutMs(task) } : {}),
    }).finally(() => resumable && clearResumable(task.id))
    noteFork({ heldSession, sessionId: run.sessionId })
    return { ...run, ruleContext, scope: null }
  }

  // 收尾只对会改代码的任务核对契约（与 task-runner 同一判据）；文档 / 自测 / 只读任务不向 AI 宣称「越界不提交」。
  const scopeEnforced = expectsCodeChange({ task, readOnly: workContext.readOnly })
  // 行数上限按 workKind 取（本机 scopeBudgets 覆盖默认值）；分析与实施两段提示用同一个数，与收尾核对同口径。
  const lineLimit = scopeEnforced ? resolveLineBudget(resolveWorkKind(task), workerConfig.localConfig?.scopeBudgets) : null
  // bug 表并行修单：自测用例放哪、连哪个环境挂到 task.selfTestSpec，实施提示里带上（改完由修的人自己写，lib/lark-bug-selftest-gate §4.1）
  prepareSelfTestSpec({ task, workContext, localConfig: workerConfig.localConfig })
  // 这单之前修过几轮没好（lib/lark-fix-rounds）：分析提示带上前几轮的提交，修过 2 轮的要换思路；挂到任务上，改完的复核（lib/lark-fix-review）也看它
  task.priorFixRounds = fixRoundsOf({ task, workContext: { ...workContext, cwd } })
  if (task.priorFixRounds) updateTaskAudit(auditContext, { priorFixRounds: task.priorFixRounds })
  const analysisPrompt = buildAnalysisPrompt(workContext, task, promptRules, { fixRounds: task.priorFixRounds, lineLimit, scopeEnforced, envSites: workerConfig.localConfig?.envSites || null, archiveIndex, codeMap, alwaysInSystem: Boolean(systemPromptText) })
  // 换代重跑：分析输入一字没变就用上一代 ready 的结论（lib/lark-analysis-reuse，aven 11-24 省钱），不重新分析。
  const analysisModelCfg = resolveAiModelConfig(workerConfig.localConfig, executor)
  const inputKey = analysisInputKey({ prompt: analysisPrompt, systemPrompt: systemPromptText, head: gitHeadOf(cwd), model: analysisModelCfg?.analysisModel || analysisModelCfg?.model || null, effort: analysisModelCfg?.analysisEffort || analysisModelCfg?.reasoningEffort || null })
  const reused = (task.epoch || 0) > 0 ? findReusable({ auditJsonPath: auditContext?.jsonPath, taskId: task.id, epoch: task.epoch || 0, key: inputKey }) : null
  let analysisRun
  let gate
  let scope
  if (reused) {
    analysisRun = { executor, result: reused.analysis, sessionId: null }
    gate = { analysis: reused.analysis, ...reused.gate }
    scope = reused.scope
  } else {
    const beforeAnalysis = snapshot(cwd)
    // 会话判成要改码的单（lib/lark-principal-session-land）：续那段会话来分析，它已经听懂、查过；续不上就照常开新会话。
    const heldSession = executor === 'claude' ? sessionToResume(task) : null
    analysisRun = await exec({ ...commonOptions, promptText: analysisPrompt, resultKind: 'analysis', systemPromptText, ...(heldSession ? { resumeSessionId: heldSession, forkSession, fallbackPromptText: analysisPrompt } : {}) })
    noteFork({ heldSession, sessionId: analysisRun.sessionId })
    const afterAnalysis = snapshot(cwd)
    if (beforeAnalysis.status !== afterAnalysis.status || beforeAnalysis.diff !== afterAnalysis.diff) {
      throw new Error(`${executor} 分析阶段违反只读约束：git status/diff 在分析前后发生变化，已停止实施`)
    }
    // 阻塞分类：AI 的 blocked 结论不被覆写，只被归类。哪些类真的构成停机由 workKind 决定，
    // 分类明细进审计——「为什么这条 blocker 被放行/被保留」事后必须可追。
    gate = resolveAnalysisGate({ task, analysis: analysisRun.result })
    // 范围契约只认分析阶段这一份（实施阶段自报的不算）；task-runner 收尾用它核对实测改动。
    // 分析判 blocked（scope 照提示填 null）又被阻塞分类放行成 ready：用它结论里点名的文件补契约（scopeFromAnalysisText，b3 ep-1021-193c03）。
    const flippedToReady = analysisRun.result?.status === 'blocked' && gate.analysis?.status === 'ready'
    scope = gate.analysis?.scope ?? (scopeEnforced && flippedToReady ? scopeFromAnalysisText(analysisRun.result) : null)
  }
  const analysis = gate.analysis
  updateTaskAudit(auditContext, {
    analysis,
    scope,
    workKind: gate.workKind,
    blockerClasses: gate.classified,
    suppressedBlockers: gate.suppressed,
    assumptions: gate.assumptions,
    analysisInput: { key: inputKey, at: new Date().toISOString() },
    ...(reused ? { analysisReused: { fromEpoch: reused.epoch } } : {}),
  })

  if (analysis.status === 'blocked') {
    const result = blockedResultFromAnalysis(analysis, { classified: gate.classified })
    updateTaskAudit(auditContext, { status: 'blocked', final: result })
    return { executor, result, analysis, ruleContext, scope }
  }

  // 缺陷单确定了原因：开始改之前先在群里说一句「原因 + 正在修复」（aven 11-18；DEFECT_ANALYSIS_BLOCK）。发不出去不挡实施。
  // 发不发还要过证据规则（分析会话里有没有复现记录，lib/lark-runner-steps causeNotifier）：把分析会话交给它。
  const causeNote = typeof analysis.causeNote === 'string' ? analysis.causeNote.trim() : ''
  if (causeNote && onCause && !reused?.causeNoteSent) {
    const sent = await Promise.resolve().then(() => onCause(causeNote, { sessionId: analysisRun.sessionId || null, cwd })).catch((error) => ({ ok: false, reason: String(error?.message || error) }))
    updateTaskAudit(auditContext, { causeNote: { text: causeNote, ok: Boolean(sent?.ok), reason: sent?.reason || null } })
  }
  updateTaskAudit(auditContext, { status: 'implementing' })
  // 分析定了范围、判出了开工时不知道的工程：实施提示换成带这类工程规则的那份（续会话只列补读的规则，见 buildTaskPromptParts）。
  const scopedRules = scope ? rebuildRuleContextForScope({ previous: ruleContext, scopePaths: declaredScopePaths(scope), ...ruleInput }) : null
  if (scopedRules) updateTaskAudit(auditContext, { rulesForImplementation: { appKinds: scopedRules.appKinds, addedKinds: scopedRules.addedKinds, fingerprint: scopedRules.fingerprint, sources: scopedRules.sources, warnings: scopedRules.warnings, notes: scopedRules.notes } })
  const implementationRules = scopedRules ? (executor === 'claude' ? stripAutoLoadedRules(scopedRules, { globalAutoLoaded }) : scopedRules) : promptRules
  const promptOptions = {
    ruleContext: implementationRules,
    analysis,
    voice, // 非 claude 执行器没有系统层参数：buildTaskPrompt 把系统层（含口吻）拼在最前
    triage: triageForImplementation,
    // 有效契约 = 分析阶段 scope ∪ 人工已批准扩大的文件；行数上限按本机 scopeBudgets 覆盖默认值。
    scopeContract: scopeEnforced ? { scope: applyScopeApprovals(scope, task.scopeApprovals), lineLimit } : null,
    // 配了页面验证工具（config.verify）才给「自己验证」规则；不配 = 老口径「不要启动 dev server」。
    verify,
    agentsDocShadowed,
    // 「收到」里答应的只读复测要本轮兑现（buildAckPromiseBlock）：环境地址和固定知识（测试号）实施阶段也得给。
    // 11-04 b3 ep-1031-35935b：这里原先没传，提示成了「本仓没配环境地址，测不了就写明」，worker 照做、pre 没复测。
    envSites: workerConfig.localConfig?.envSites || null,
    knowledge: task.ackReply ? readKnowledge() : '',
    testAccounts: workerConfig.localConfig?.testAccounts || null,
    testDataEnvs: commonOptions.egressTestDataEnvs,
    archiveIndex,
    codeMap,
  }
  // 实施续分析的会话：同一执行器、同一模型才续；提示用增量版（任务正文 / 规则已在会话里），续不上回退完整提示。
  const modelCfg = resolveAiModelConfig(workerConfig.localConfig, executor)
  const canResume = executor === 'claude' && Boolean(analysisRun.sessionId) && (modelCfg?.analysisModel || null) === (modelCfg?.model || null)
  // claude：驾驶规则走系统层，user 只放本轮；其它执行器拼成一份。
  const promptFor = (options) => (systemPromptText ? buildTaskPromptParts(workContext, task, executor, options).user : buildTaskPrompt(workContext, task, executor, options))
  const fullPrompt = promptFor(promptOptions)
  const implementationRun = await exec({
    ...commonOptions,
    promptText: canResume ? promptFor({ ...promptOptions, followUp: true }) : fullPrompt,
    resumeSessionId: canResume ? analysisRun.sessionId : null,
    fallbackPromptText: canResume ? fullPrompt : null,
    systemPromptText,
  })
  updateTaskAudit(auditContext, {
    status: implementationRun.result.status,
    final: implementationRun.result,
    implementation: { resumedSession: implementationRun.resumedSession || null, resumeFallback: Boolean(implementationRun.resumeFallback), analysisSessionId: analysisRun.sessionId || null },
  })
  return { ...implementationRun, analysis, ruleContext, scope }
}
