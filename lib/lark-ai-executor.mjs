/**
 * Lark Worker 的 AI executor 适配层：选择优先级、命令边界、CLI 预检与结构化结果。
 * 只允许已知 CLI 执行器固定枚举，任何 Lark/config 输入都不能变成任意命令。
 */

import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { BUG_RECORD_TOOL, EGRESS_GUARD_BIN_DIR, EGRESS_GUARD_PRELOAD, ENV_LOGIN_TOOL, ENV_VERSION_TOOL } from './lark-paths.mjs'
import { egressGuardEnv, egressPolicyFor, gitRemoteHost } from './lark-egress-policy.mjs'
import { egressAdminSelfOf } from './lark-egress-self.mjs'
import {
  buildClaudeResultFileInstruction,
  buildClaudeAnalysisRecoveryInstruction, buildClaudeAnalysisResultFileInstruction, buildClaudeResultRecoveryInstruction, buildClaudeRetryContinueInstruction, parseClaudeEnvelope,
  parseStructuredAiResult,
  parseStructuredAnalysisResult,
  parseStructuredAnalysisValue,
  parseStructuredIntentResult,
  parseStructuredTriageResult,
} from './lark-ai-result.mjs'
import { delay, exitErrorOf, isTransientAiError, trimSpawnArgs } from './lark-ai-exit-error.mjs'
import { appendContextReceipt, createContextReceipt } from './lark-context-receipt.mjs'
import { attachClaudeSteer, steerCommandOf } from './lark-claude-steer.mjs'
import { createEventAudit } from './lark-ai-event-audit.mjs'
import { defaultSleepProbe } from './lark-ai-sleep-gate.mjs'
import { clearOutage } from './lark-ai-outage.mjs'
import { interruptionOf } from './lark-ai-interruptions.mjs'

// 结果正文渲染已搬到 lark-ai-result-text.mjs（11-01）；这里 re-export 兼容既有引用，新代码直接引那边。
export { formatStructuredAiResult } from './lark-ai-result-text.mjs'

const defaultAiTimeoutMs = Number(process.env.LARK_WORKER_AI_TIMEOUT_MS || process.env.LARK_WORKER_CODEX_TIMEOUT_MS || 1800000)
const intentClassificationTimeoutMs = Number(process.env.LARK_INTENT_CLASSIFIER_TIMEOUT_MS || 120000)
// Pi text 模式只在最终答案时输出，provider/工具卡死期间审计日志会一直为空。改走 JSON 事件流后，
// 用空闲超时识别「进程还活着但已无任何事件」的假运行，并交给瞬时错误重试；总超时仍是最终硬上限。
const piIdleTimeoutMs = Math.max(0, Number(process.env.LARK_PI_IDLE_TIMEOUT_MS || 300000))
// claude 事件流的空闲阈值：原来 Bash 工具执行期间不产出 stdout，阈值给到 10 分钟免得误杀数分钟的 tsc / vitest。
// Claude Code 2.1.32x（11-18 起）Bash 跑着时每 30 秒吐一个 tool_progress 心跳（审计里见过 991 秒的命令一路有心跳），
// 长命令不再静默；真正没事件的只剩 API 请求挂住（CLI 自己的请求超时就是 10 分钟）。aven 11-25 PR-02374 复测卡 API
// 两次、每次干等 10 分钟 → 降到 5 分钟：模型首个增量、CLI 自己的 API 退避（每次都有 api_retry 事件）都远在这之内；
// 被杀后续会话接着做（见下 retry），误杀的代价只是一次续跑。真正挂死 / watch 模式命令的兜底改由心跳之外的硬超时管。
const claudeIdleTimeoutMs = Math.max(0, Number(process.env.LARK_CLAUDE_IDLE_TIMEOUT_MS || 300000))
const idleTimeoutMsFor = (executor) => (executor === 'claude' ? claudeIdleTimeoutMs : piIdleTimeoutMs)
// 导出供 worker 启动断言用：AI 超时必须 < gateway 租约（否则孤儿回收会与活着的 AI 双跑）。
export const aiTimeoutMs = defaultAiTimeoutMs
// 瞬时 AI 错误自动重试的总尝试次数（含首发）：3 = 首发 + 2 次退避重试。仅对瞬时 API/网络错误生效。
const maxAiExecAttempts = Math.max(1, Number(process.env.LARK_AI_TRANSIENT_MAX_ATTEMPTS || 3))
const aiRetryBackoffMs = Math.max(0, Number(process.env.LARK_AI_TRANSIENT_BACKOFF_MS || 2000))

// 非零退出怎么归类（瞬时 / 被外部信号杀）拆在 lib/lark-ai-exit-error.mjs；isTransientAiError 在这里 re-export 兼容既有引用。
export { isTransientAiError, trimSpawnArgs }
// 结果文件缺失 / 不合法时续会话补写的硬超时：只写一个文件，5 分钟足够；超时即放弃，沿用原错误。
// 结果文件补写最多几次（每次续会话只写一个文件，约 $0.15；整单重做约 $3）。
const RESULT_RECOVERY_MAX = 3
const resultRecoveryTimeoutMs = Math.max(0, Number(process.env.LARK_CLAUDE_RESULT_RECOVERY_TIMEOUT_MS || 300000))
// 会话可读目录（--add-dir）拆在 lib/lark-executor-dirs.mjs。
export { executorReadableDirs }

import { resolveAiExecutor, validateAiExecutor } from './lark-ai-executor-select.mjs'
import { CLAUDE_GIT_DENY_RULES, CLAUDE_HEADLESS_DISALLOWED_TOOLS, resolveAiModelConfig, resolveClaudeSettingSources } from './lark-claude-args.mjs'
export { CLAUDE_GIT_DENY_RULES, CLAUDE_HEADLESS_DISALLOWED_TOOLS, resolveAiModelConfig, resolveClaudeSettingSources }
import { executorGuardSettings, executorReadableDirs } from './lark-executor-dirs.mjs'
import { killGroup } from './lark-process-group.mjs'
import { analysisSchemaText, deployedCheckCommandsOf, API_EVIDENCE_COMMANDS, buildAiExecutorCommand } from './lark-ai-executor-command.mjs'
// 拆到 lib/lark-ai-executor-command.mjs 的（体量预算），原名在这里再导出，调用方不用改。
export { deployedCheckCommandsOf, API_EVIDENCE_COMMANDS, DEPLOYED_SPEC_EDIT_RULE, QA_SPEC_EDIT_RULE, buildAiExecutorCommand } from './lark-ai-executor-command.mjs'
export { TEST_CLAUDE_BIN, buildClaudeReadinessCommand, buildCodexReadinessCommand, buildPiReadinessCommand, preflightAiExecutor, resolveAiExecutorBinary, resolveClaudeBinary } from './lark-ai-executor-cli.mjs'
export { resolveAiExecutor, validateAiExecutor }

const appendAudit = (auditLogPath, value) => {
  if (!auditLogPath) return
  mkdirSync(dirname(auditLogPath), { recursive: true })
  // 审计含群聊原文，只给本机用户读（新建时 0600）。
  appendFileSync(auditLogPath, value, { mode: 0o600 })
}

export const execAiExecutor = async ({
  executor,
  promptText,
  cwd,
  attachments = [],
  localConfig,
  model,
  reasoningEffort,
  codexModel,
  codexReasoningEffort,
  resultKind = 'task',
  readOnly = false,
  auditLogPath,
  signal,
  // 测试注入：假子进程演练「结果文件缺失 → 续会话补写」。
  spawnImpl = spawn,
  // 续会话实施：resumeSessionId 为分析阶段的 session_id，promptText 是增量提示；
  // 续不上（会话不存在 / 非零退出且非瞬时）就用 fallbackPromptText 开新会话跑一次，审计记 resume-fallback。
  resumeSessionId = null,
  fallbackPromptText = null,
  // 续的那段会话正被另一趟占着：--fork-session 分出新的一段（lib/lark-principal-session-store markSessionBusy）。
  forkSession = false,
  // 续的会话是用另一份系统层开的：CLI 续会话沿用开会话时的系统提示（--system-prompt-snapshot），这次给的 systemPromptText 不生效，
  // 要拼进本轮提示。分析阶段能续的只有听懂这条消息的那段会话，缺省就拼；单趟续它时调用方传 true。
  resumeCarriesSystem = resultKind === 'analysis',
  // resultKind=principal 的权限规则 / 可读目录 / 设置（buildAiExecutorCommand 同名参数）。
  principal = null,
  // 子进程每吐一段 stdout 回调原文（含重试）：负责人私信会话据此当场记下会话 id、认做成了哪些动作（lib/lark-principal-session）。
  onStdout = null,
  // 单次执行硬超时覆盖（自修工单给 40 分钟，不占网关租约）；不传按 resultKind 取默认。
  timeoutMs = null,
  // claude 分析 / 实施阶段的系统层驾驶规则（buildWorkerSystemPrompt）；其它执行器由调用方拼进 promptText。
  systemPromptText = null,
  // 每起一个子进程回调 { pid, cmd }（含重试 / 续会话）：自修工单记下进程组，worker 被 SIGKILL 后 recover 杀孤儿。
  onSpawn = null,
  // 'answer' / 'verification' / 'change'（egressScopeOf）：出网只许配置的环境（envSites 站点域 + 本机），写请求只放登录；
  // 子进程环境挂 curl 壳与 node 预载（lib/lark-egress-policy）。分类（只有 Read）不挂。
  egressScope = null,
  // 本单放开建测试数据的环境（egressTestDataEnvsOf：原话明确要造 + 配置 testData.envs），默认不放。
  egressTestDataEnvs = [],
  // 运行中插话（lib/lark-claude-steer）：{ poll, delivered }，只对 claude 事件流的任务 / 分析生效；补写结果文件那几次不插。
  steer = null,
  sleepProbe = defaultSleepProbe, // 测试注入：机器睡没睡过 / 盖子开没开（lib/lark-ai-sleep-gate）
  quotaGate = null, // 测试注入：额度暂停（lib/lark-ai-quota）的 { path, wait, now, notify }
  outageGate = null, // 测试注入：模型线路掉线（lib/lark-ai-outage）的 { path, quotaPath, wait, now, send, maxWaitMs }
}) => {
  // 改代码 / 自测另许读业务仓 origin 的 git 主机（公司 git 服务，lib/lark-egress-policy SOURCE_HOSTS 旁的那一项）。
  const gitHosts = egressScope === 'change' ? [gitRemoteHost(spawnSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).stdout)] : []
  const egressPolicy = resultKind === 'intent' ? null : egressPolicyFor({ scope: egressScope, envSites: localConfig?.envSites, loginCodeTypes: localConfig?.egress?.loginCodeTypes, readPostPaths: localConfig?.egress?.readPostPaths, testWriteEnvs: localConfig?.egress?.testWriteEnvs, adminSelf: egressScope && egressScope !== 'answer' ? await egressAdminSelfOf({ envs: localConfig?.egress?.testWriteEnvs }) : null, gitHosts, testDataEnvs: egressTestDataEnvs })
  const spawnEnv = egressPolicy ? egressGuardEnv({ policy: egressPolicy, binDir: EGRESS_GUARD_BIN_DIR, preloadPath: EGRESS_GUARD_PRELOAD }) : null
  const cfg = resolveAiModelConfig(localConfig, executor)
  // 按阶段选模型：只读分析 / 分诊用 claudeAnalysisModel（+ 其强度）；前置意图分类用 claudeIntentModel（+ 其强度）；实施与其它用任务模型。
  const isAnalysisKind = resultKind === 'analysis' || resultKind === 'triage'
  const isIntentKind = resultKind === 'intent'
  const m = (isAnalysisKind && cfg?.analysisModel) || (isIntentKind && cfg?.intentModel) || cfg?.model || model || codexModel
  const re = (isAnalysisKind && cfg?.analysisEffort) || (isIntentKind && cfg?.intentEffort) || cfg?.reasoningEffort || reasoningEffort || codexReasoningEffort
  // Pi/Cursor 的 Agent 沙箱通常只放行 cwd，把结果目录放在工作区内，避免写到 /tmp 被拒。
  const resultBaseDir = ['pi', 'cursor'].includes(executor) ? cwd : tmpdir()
  const resultDir = mkdtempSync(join(resultBaseDir, `lark-${executor}-result-`))
  const resultPath = join(resultDir, 'result.json')
  // codex 用 --output-schema/--output-last-message 落盘；claude/pi/cursor 由 prompt 末尾指示写入 resultPath。
  const needsResultInstruction = executor !== 'codex' && !(executor === 'claude' && ['intent', 'triage', 'analysis', 'principal'].includes(resultKind))
  const claudeAnalysisFile = executor === 'claude' && resultKind === 'analysis'
  const withResultInstruction = (text) => (claudeAnalysisFile
    ? `${text}\n\n${buildClaudeAnalysisResultFileInstruction(resultPath, analysisSchemaText)}`
    : needsResultInstruction
      ? `${text}\n\n${buildClaudeResultFileInstruction(resultPath)}`
      : text)
  const canResume = Boolean(resumeSessionId) && executor === 'claude' && ['task', 'analysis', 'principal'].includes(resultKind)
  const usesSystemLayer = executor === 'claude' && ['analysis', 'task', 'principal'].includes(resultKind)
  const carriedSystem = canResume && resumeCarriesSystem && systemPromptText ? `【从这一步起按下面这份规则做，前面那套只管读懂和回话】\n${systemPromptText}\n\n` : ''
  const effectivePrompt = withResultInstruction(`${carriedSystem}${promptText}`)
  const buildCommand = (prompt, { resumeSessionId = null, fork = false } = {}) =>
    buildAiExecutorCommand({
      extraReadOnlyCommands: [`node ${BUG_RECORD_TOOL}`, `node ${ENV_VERSION_TOOL}`, `node ${ENV_LOGIN_TOOL}`, ...API_EVIDENCE_COMMANDS, ...deployedCheckCommandsOf(localConfig)],
      executor,
      promptText: prompt,
      cwd,
      resultPath,
      attachments,
      model: m,
      reasoningEffort: re,
      provider: cfg?.provider,
      resultKind,
      readOnly,
      resumeSessionId, sharedTools: canResume,
      forkSession: fork,
      principal,
      settingSources: executor === 'claude' ? resolveClaudeSettingSources(localConfig).value : null,
      systemPromptText: usesSystemLayer ? systemPromptText : null,
      egressGuard: Boolean(egressPolicy), sandbox: executor === 'claude' && ['analysis', 'task'].includes(resultKind) && !readOnly ? executorGuardSettings({ config: localConfig, cwd }) : null,
    })
  let { cmd, args, stdin, resultMode, eventStream = false, env: extraEnv = null } = buildCommand(effectivePrompt, { resumeSessionId: canResume ? resumeSessionId : null, fork: canResume && forkSession })
  let resumeFallback = false
  const receipt = createContextReceipt({ kind: resultKind, executor, cwd, promptText: effectivePrompt, systemPromptText: usesSystemLayer ? systemPromptText : null, promptVia: steer && eventStream && executor === 'claude' ? 'stdin' : 'argv', resumeSessionId: canResume ? resumeSessionId : null })
  // stream-json 的 init 事件带 session_id：结果文件缺失时用它 `--resume` 续会话只补写文件（见下 recoverResultFile）。
  let lastSessionId = null

  const effectiveTimeoutMs = resultKind === 'intent' ? intentClassificationTimeoutMs : defaultAiTimeoutMs
  // intent 分类通常单发；Pi 上游偶发「连接不断但无响应」，只对 Pi 的瞬时超时允许补发一次。
  const maxAttempts = resultKind === 'intent' ? (executor === 'pi' ? 2 : 1) : maxAiExecAttempts

  // 单次子进程执行：resolve 出本次 stdout；非零退出时把 stdout/stderr 尾部原文附到错误上并标注是否瞬时。
  // trackSession=false：补写结果文件那几次不改 lastSessionId（返回给实施 / 审计的仍是干活的那个会话）。
  const runAttempt = ({ cmd, args, stdin, timeoutMs: attemptTimeoutMs = timeoutMs ?? effectiveTimeoutMs, trackSession = true } = {}) =>
    new Promise((resolve, reject) => {
      const idleTimeoutMs = idleTimeoutMsFor(executor)
      const steered = steer && eventStream && executor === 'claude' && trackSession ? steerCommandOf(args) : null
      const shouldCapture = Boolean(auditLogPath) || resultMode === 'stdout-structured' || eventStream
      const stdio = shouldCapture
        ? [stdin == null && !steered ? 'inherit' : 'pipe', 'pipe', 'pipe']
        : stdin == null
          ? 'inherit'
          : ['pipe', 'inherit', 'inherit']
      // detached：子进程成为新进程组组长，terminateChild 用 -pid 杀整组——claude 的 Bash 工具起的 tsc / dev server
      // 孙进程一起死，不会在取消 / 退出后继续改 worktree、与重领后的新 AI 双跑。
      const child = spawnImpl(cmd, steered ? steered.args : args, { cwd, stdio, detached: true, ...(spawnEnv || extraEnv ? { env: { ...(spawnEnv || process.env), ...(extraEnv || {}) } } : {}) })
      onSpawn?.({ pid: child.pid, cmd })
      const steering = steered ? attachClaudeSteer({ child, prompt: steered.prompt, steer: receipt.wrapSteer(steer), audit: (text) => appendAudit(auditLogPath, text) }) : null
      let capturedStdout = ''
      let attemptSessionSeen = false
      const appendEventAudit = createEventAudit((text) => appendAudit(auditLogPath, text), { enabled: Boolean(auditLogPath) })
      // stdout+stderr 尾部（限长）：退出码统一为 1、不带信息，靠这段原文识别瞬时错误并附到失败卡。
      let capturedTail = ''
      const appendTail = (text) => {
        capturedTail = (capturedTail + text).slice(-2000)
      }
      let timedOut = false
      let idleTimedOut = false
      let lastEventAt = Date.now() // 墙钟：空闲被杀后看这之后机器睡没睡过（lib/lark-ai-sleep-gate）
      let aborted = false
      let killTimer = null
      let idleTimer = null
      const killTree = (sig) => killGroup(child, sig)
      const terminateChild = (graceMs = 10000) => {
        killTree('SIGTERM')
        if (killTimer) clearTimeout(killTimer)
        killTimer = setTimeout(() => killTree('SIGKILL'), graceMs)
      }
      const timeout = Number.isFinite(attemptTimeoutMs) && attemptTimeoutMs > 0
        ? setTimeout(() => {
            timedOut = true
            terminateChild()
          }, attemptTimeoutMs)
        : null
      const resetIdleTimeout = () => {
        lastEventAt = Date.now()
        if (!eventStream || !(idleTimeoutMs > 0)) return
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = setTimeout(() => {
          idleTimedOut = true
          appendAudit(auditLogPath, `\n[worker] ${executor} event stream idle for ${idleTimeoutMs}ms; terminating for retry\n`)
          terminateChild()
        }, idleTimeoutMs)
      }
      // worker 优雅退出：abort 时中断 AI 子进程（SIGTERM，2s 内未退再 SIGKILL）。2s 宽限 < worker 侧
      // 收尾等待，确保子进程在 worker exit 前真正死掉，不会变孤儿继续改 worktree 与新一代 AI 双跑。
      const onAbort = () => {
        aborted = true
        terminateChild(2000)
      }
      const clearChildTimeout = () => {
        if (timeout) clearTimeout(timeout)
        if (idleTimer) clearTimeout(idleTimer)
        if (killTimer) clearTimeout(killTimer)
        signal?.removeEventListener('abort', onAbort)
      }
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
      child.on('error', (error) => {
        clearChildTimeout()
        reject(trimSpawnArgs(error))
      })
      if (shouldCapture) {
        child.stdout.setEncoding?.('utf8') // 汉字跨两段 chunk 时不拆成乱码（私信会话的回话从 stdout 取，12-10）
        child.stdout.on('data', (chunk) => {
          const text = chunk.toString()
          if (resultMode === 'stdout-structured') capturedStdout = eventStream ? (capturedStdout + text).slice(-262144) : capturedStdout + text // 事件流只需末尾 result 事件
          appendTail(text)
          resetIdleTimeout()
          onStdout?.(text)
          steering?.feed(text)
          receipt.feed(text)
          // 每次子进程都记它自己的会话 id（续会话重试 / 补写要续的是最近那个），没吐出 id 的那次不覆盖上一次的。
          if (eventStream && trackSession && !attemptSessionSeen) {
            const id = text.match(/"session_id":"([^"]+)"/)?.[1]
            if (id) {
              lastSessionId = id
              attemptSessionSeen = true
            }
          }
          if (resultMode !== 'stdout-structured' && !eventStream) process.stdout.write(chunk)
          if (eventStream) appendEventAudit(text)
          else appendAudit(auditLogPath, text)
        })
        child.stderr.on('data', (chunk) => {
          const text = chunk.toString()
          appendTail(text)
          resetIdleTimeout()
          process.stderr.write(chunk)
          appendAudit(auditLogPath, text)
        })
      }
      resetIdleTimeout()
      child.on('exit', (code, exitSignal) => {
        clearChildTimeout()
        steering?.close()
        if (eventStream) appendEventAudit('', { flush: true })
        if (aborted) return reject(new Error(`${executor} exec aborted（worker 退出或任务已取消/换代）`))
        if (idleTimedOut) {
          return reject(Object.assign(new Error(`${executor} exec produced no events for ${idleTimeoutMs}ms`), { transient: true, idle: true, since: lastEventAt }))
        }
        if (timedOut) {
          const error = new Error(`${executor} exec timed out after ${attemptTimeoutMs}ms`)
          error.transient = executor === 'pi' && resultKind === 'intent'
          error.timedOut = true
          return reject(error)
        }
        if (code === 0) return resolve(capturedStdout)
        reject(exitErrorOf({ executor, code, signal: exitSignal, tail: capturedTail }))
      })
      if (stdin != null) {
        child.stdin.on('error', (error) => {
          if (error.code !== 'EPIPE') reject(error)
        })
        child.stdin.end(stdin)
      }
    })

  // 瞬时重试续会话（aven 11-25）：claude 任务 / 分析被中断时 --resume 最近的会话接着做，不从头重跑。
  // 续不上（非瞬时失败，如会话不存在）就回到首发命令从头跑一次，之后不再续。
  const retryCanContinue = executor === 'claude' && ['task', 'analysis', 'principal'].includes(resultKind)
  const initialCommand = { cmd, args, stdin, resultMode, eventStream, env: extraEnv }
  let continuedFrom = null
  // 重试续最近的会话（瞬时出错 / 睡醒共用）：有会话可续就换成 --resume + 接着做的提示，没有就原命令再跑。
  const continueLastSession = (reason) => {
    if (!(retryCanContinue && lastSessionId)) return
    continuedFrom = lastSessionId
    const resultFileInstruction = resultKind === 'principal' ? '（没有结果文件：最后一条消息只交约定的那份 JSON。）' : claudeAnalysisFile ? buildClaudeAnalysisResultFileInstruction(resultPath, analysisSchemaText) : buildClaudeResultFileInstruction(resultPath)
    ;({ cmd, args, stdin, resultMode, eventStream = false, env: extraEnv = null } = buildCommand(buildClaudeRetryContinueInstruction({ reason, resultFileInstruction }), { resumeSessionId: continuedFrom }))
    console.warn(`[lark-worker] ${executor} 重试续会话 ${continuedFrom} 接着做，不从头重跑`)
    appendAudit(auditLogPath, `[retry-resume] --resume ${continuedFrom}，从中断处接着做\n`)
  }
  let sleepResumes = 0
  const outageWaits = { waits: 0, waitedMs: 0 } // 这一单等掉线恢复等了几轮、多久（lib/lark-ai-outage outageInterruption）
  try {
    let capturedStdout = ''
    for (let attempt = 1; ; attempt++) {
      if (signal?.aborted) throw new Error(`${executor} exec aborted（worker 退出或任务已取消/换代）`)
      appendAudit(
        auditLogPath,
        `\n=== ${new Date().toISOString()} ${executor} ${resultKind}${attempt > 1 ? `（瞬时错误重试 ${attempt - 1}/${maxAttempts - 1}）` : ''}${sleepResumes ? `（睡醒续跑 ${sleepResumes}）` : ''} ===\n`,
      )
      const attemptStartedAt = Date.now()
      try {
        capturedStdout = await runAttempt({ cmd, args, stdin })
        clearOutage(outageGate?.path ? { path: outageGate.path } : {}) // 调通了：这一次掉线结束，不追发「恢复了」
        break
      } catch (error) {
        // 额度用完 / 机器睡过 / 模型线路掉线：等恢复再续会话、不扣重试（lib/lark-ai-interruptions）
        const paused = await interruptionOf({ error, signal, executor, localConfig, audit: (text) => appendAudit(auditLogPath, text), quotaGate, outageGate, outageState: outageWaits, transientLeft: attempt < maxAttempts && Boolean(error?.transient), taskId: auditLogPath || null, sleep: { since: attemptStartedAt, resumes: sleepResumes, probe: sleepProbe } })
        if (paused) {
          ;[sleepResumes, attempt] = [sleepResumes + (paused === 'sleep' ? 1 : 0), attempt - 1]; continueLastSession(error.message); continue
        }
        // 会话是好的、续最近的会话接着做：API 瞬时错误，或进程被外部信号杀了（lib/lark-ai-exit-error，11-25 PR-02679 被 SIGTERM 后整单从头重做）。
        // 被杀只在有会话可续时才算：续不了就照旧上抛，交 worker 归因（别把人手动杀掉的进程从头再拉起来）。
        const resumable = Boolean(error?.transient || (error?.killed && retryCanContinue && lastSessionId))
        // 续会话重试续不上（会话不存在 / 非零退出且非瞬时）：回到首发命令从头跑，只回退一次。
        // 负责人私信会话不从头跑：它可能已经发过话、放行过草稿，重来一遍就发重了（直接上抛，由 lib/lark-principal-session 照实说做到哪）。
        if (continuedFrom && resultKind !== 'principal' && !resumable && !signal?.aborted && attempt < maxAttempts && !/aborted|timed out/.test(String(error?.message))) {
          appendAudit(auditLogPath, `[retry-resume-fallback] 续会话 ${continuedFrom} 失败，从头重跑：${String(error.message).slice(0, 200)}\n`)
          console.warn(`[lark-worker] 续会话 ${continuedFrom} 接着做失败，改从头重跑：${String(error.message).slice(0, 160)}`)
          continuedFrom = null
          ;({ cmd, args, stdin, resultMode, eventStream = false, env: extraEnv = null } = initialCommand)
          continue
        }
        // 实施续分析会话失败（会话不存在 / 被清理 / 非零退出且非瞬时）：回退到完整提示开新会话，只回退一次。
        // 瞬时中断不算续不上（会话是好的，只是 API 抖了）：交给下面的瞬时重试续最近的会话。
        if (canResume && !resumeFallback && !resumable && !signal?.aborted && !/aborted|timed out/.test(String(error?.message))) {
          // 只给了增量提示（事后复核、重写那句、补对接档这些续会话的补充步骤）：增量提示离开原会话没有上下文，开新会话硬跑会交出
          // 一份凭空的结论（late-messages 要「其余字段原样照抄」，新会话里根本没有原结果可抄）。直接上抛，调用方按原结果交付。
          if (!fallbackPromptText) {
            appendAudit(auditLogPath, `[resume-failed] ${new Date().toISOString()} 续会话 ${resumeSessionId} 续不上，只有增量提示，不开新会话：${String(error.message).slice(0, 200)}\n`)
            throw new Error(`续会话 ${resumeSessionId} 续不上（只有增量提示，不开新会话硬跑）：${String(error.message).slice(0, 200)}`)
          }
          resumeFallback = true
          lastSessionId = null // 失败的续会话 id 作废，补写结果文件要续的是新会话
          const fullPrompt = withResultInstruction(fallbackPromptText)
          ;({ cmd, args, stdin, resultMode, eventStream = false, env: extraEnv = null } = buildCommand(fullPrompt))
          console.warn(`[lark-worker] 续会话 ${resumeSessionId} 失败，改用完整提示开新会话：${String(error.message).slice(0, 160)}`)
          appendAudit(auditLogPath, `[resume-fallback] ${new Date().toISOString()} ${String(error.message).slice(0, 200)}\n`)
          continue
        }
        // 仅**瞬时** AI-API/网络错误（及有会话可续的被杀）在上限内自动退避重试；abort/timeout/硬错误立即上抛，交由 worker 归因与人工重试。
        if (attempt < maxAttempts && resumable && !signal?.aborted) {
          const backoffMs = aiRetryBackoffMs * attempt
          console.warn(`[lark-worker] ${executor} ${error?.transient ? '命中瞬时错误' : '进程被外部信号杀了'}，退避 ${backoffMs}ms 后重试（第 ${attempt}/${maxAttempts} 次）：${String(error.message).slice(0, 160)}`)
          appendAudit(auditLogPath, `[retry] ${executor} transient error, backing off ${backoffMs}ms\n`)
          continueLastSession(error.message)
          await delay(backoffMs, signal)
          continue
        }
        throw error
      }
    }
    if (resultMode === 'stdout-structured') {
      let envelope
      try {
        envelope = parseClaudeEnvelope(capturedStdout)
      } catch (error) {
        throw new Error(`${executor} 未返回合法 JSON envelope：${error.message}`)
      }
      const structured = envelope.structured_output ?? envelope.result
      // json 模式的 envelope 带 session_id：分析阶段的会话 id 交给实施阶段 --resume。
      const sessionId = envelope.session_id || lastSessionId || null
      if (resultKind === 'principal') return { executor, result: envelope.result ?? null, sessionId, resumedSession: canResume ? resumeSessionId : null, envelope }
      if (resultKind === 'triage') return { executor, result: parseStructuredTriageResult(structured, executor), sessionId }
      if (resultKind === 'analysis') return { executor, result: parseStructuredAnalysisValue(structured, executor), sessionId }
      return { executor, result: parseStructuredIntentResult(structured, executor), sessionId }
    }
    if (resultMode !== 'structured') return { executor, result: null }
    // 自纠偏（livesite 教训 #31）：claude 任务模式正常退出却没写 / 写坏结果文件时，续同一会话只让它补写这一个文件，
    // 不重跑任务。补写后换了一处不合约（修好 report.items 又写错 followUps）就带着新错误再补，最多 RESULT_RECOVERY_MAX 次；
    // 错误原样重复（多半根本写不出来）就停。还不合法按最后的错误上抛，交 worker 归因（会整单重排、从分析重做）。
    // aven 11-24 PR-02374：补写只试一次，第二处格式错就整单重做，白花 $4.14；一次补写约 $0.15。
    const recoverResultFile = async (parse, error) => {
      if (executor !== 'claude' || !['task', 'analysis'].includes(resultKind) || !lastSessionId || signal?.aborted) throw error
      let lastError = error
      for (let round = 1; round <= RESULT_RECOVERY_MAX; round += 1) {
        const sessionId = lastSessionId
        appendAudit(auditLogPath, `\n[self-heal] ${new Date().toISOString()} 结果文件缺失或不合法（${String(lastError.message).slice(0, 200)}），--resume ${sessionId} 只补写 result.json（第 ${round}/${RESULT_RECOVERY_MAX} 次）\n`)
        console.warn(`[lark-worker] claude 结果文件缺失或不合法，续会话 ${sessionId} 补写（第 ${round} 次）：${String(lastError.message).slice(0, 160)}`)
        const instruction = resultKind === 'analysis'
          ? buildClaudeAnalysisRecoveryInstruction(resultPath, lastError.message, analysisSchemaText)
          : buildClaudeResultRecoveryInstruction(resultPath, lastError.message)
        const recovery = buildCommand(instruction, { resumeSessionId: sessionId })
        try {
          await runAttempt({ cmd: recovery.cmd, args: recovery.args, stdin: recovery.stdin, timeoutMs: resultRecoveryTimeoutMs, trackSession: false })
          const result = parse()
          appendAudit(auditLogPath, `[self-heal] 补写成功：status=${result?.status}\n`)
          return result
        } catch (retryError) {
          appendAudit(auditLogPath, `[self-heal] 补写失败：${String(retryError.message).slice(0, 200)}\n`)
          const repeated = retryError.message === lastError.message
          if (repeated || round === RESULT_RECOVERY_MAX || signal?.aborted || /aborted|timed out/.test(String(retryError.message))) {
            throw new Error(`${error.message}（续会话补写也失败：${String(retryError.message).slice(0, 160)}）`)
          }
          lastError = retryError
        }
      }
    }
    if (resultKind === 'analysis') {
      const parseAnalysis = () => parseStructuredAnalysisResult(resultPath, executor)
      // claude 分析的会话交给实施 --resume（与实施同工具定义，续上读缓存）；不合法先续会话补写，不重跑分析。
      if (executor !== 'claude') return { executor, result: parseAnalysis() }
      const resumed = canResume ? { resumedSession: resumeFallback ? null : resumeSessionId, resumeFallback } : {}
      try {
        return { executor, result: parseAnalysis(), sessionId: lastSessionId, ...resumed }
      } catch (error) {
        return { executor, result: await recoverResultFile(parseAnalysis, error), sessionId: lastSessionId, ...resumed }
      }
    }
    if (resultKind === 'intent') {
      return { executor, result: parseStructuredIntentResult(readFileSync(resultPath, 'utf8'), executor) }
    }
    if (resultKind === 'triage') {
      return { executor, result: parseStructuredTriageResult(readFileSync(resultPath, 'utf8'), executor) }
    }
    const parseTask = () => parseStructuredAiResult(resultPath, executor)
    const resumedSession = canResume && !resumeFallback ? resumeSessionId : null
    try {
      return { executor, result: parseTask(), sessionId: lastSessionId, resumedSession, resumeFallback }
    } catch (error) {
      return { executor, result: await recoverResultFile(parseTask, error), sessionId: lastSessionId, resumedSession, resumeFallback }
    }
  } finally {
    try { appendContextReceipt(auditLogPath, receipt.build({ sessionId: lastSessionId, resumeFallback })) } catch (error) { console.warn(`[lark-worker] 上下文回执没记上（不影响执行）：${String(error?.message || error).slice(0, 120)}`) } // lib/lark-context-receipt
    rmSync(resultDir, { recursive: true, force: true })
  }
}
