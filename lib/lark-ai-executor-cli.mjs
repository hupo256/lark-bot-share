/**
 * AI 执行器 CLI 的定位与就绪预检（从 lark-ai-executor 拆出，11-25：那边已到体量预算上限）。
 * 定位：执行器名 → 本机二进制（claude 测试里落到不存在的路径，绝不调真 claude）。
 * 预检：worker 启动时验 CLI / 登录，lark-bot restart 额外真调一次模型（probeModel），结果按执行器 + 模型档位缓存。
 * lark-ai-executor 原样 re-export，老的引用点不用改。
 */

import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'

import { claudeIsolationArgs, claudeModelArgs, namespacedClaudeModel, resolveAiModelConfig, resolveClaudeSettingSources } from './lark-claude-args.mjs'

// claude 二进制：LARK_CLAUDE_BIN 覆盖（与 LARK_CLI_BIN 同风格，沙箱 / 假 claude 用）。node --test 进程里（NODE_TEST_CONTEXT）
// 没显式指定就用一个不存在的路径：测试绝不调真 claude（10-24 沙箱试跑事故：只靠 PATH 遮挡，假 claude 一失效就落到真 claude）。
// 调用时读 env（不在加载时定死），线上不受影响。
export const TEST_CLAUDE_BIN = '/nonexistent/lark-bot-test-no-claude'
export const resolveClaudeBinary = (env = process.env) => env.LARK_CLAUDE_BIN || (env.NODE_TEST_CONTEXT ? TEST_CLAUDE_BIN : 'claude')

// 部分执行器名称（用户侧）与本地 CLI 二进制名称不一致，统一在这里映射，避免散落各处。
export const resolveAiExecutorBinary = (executor) => {
  switch (executor) {
    case 'pi':
      return 'pi'
    case 'cursor':
      return 'cursor-agent'
    case 'claude':
      return resolveClaudeBinary()
    default:
      return executor
  }
}

const preflightedExecutors = new Map()

export const buildCodexReadinessCommand = ({ codexModel, codexReasoningEffort, cwd = tmpdir() } = {}) => ({
  cmd: 'codex',
  args: [
    '--ask-for-approval', 'never',
    'exec', '--ephemeral', '--skip-git-repo-check',
    ...(codexModel ? ['--model', codexModel] : []),
    ...(codexReasoningEffort ? ['--config', `model_reasoning_effort=${JSON.stringify(codexReasoningEffort)}`] : []),
    '--sandbox', 'read-only',
    '--cd', cwd,
    'This is a read-only readiness check. Reply with exactly: CODEX_MODEL_READY',
  ],
})

export const buildPiReadinessCommand = ({ provider, model, reasoningEffort } = {}) => ({
  cmd: resolveAiExecutorBinary('pi'),
  args: [
    '--print', '--no-session', '--mode', 'text', '--no-tools',
    ...(provider ? ['--provider', provider] : []),
    ...(model ? ['--model', model] : []),
    ...(reasoningEffort ? ['--thinking', reasoningEffort] : []),
    '--', 'Reply with exactly: PI_MODEL_READY',
  ],
})

// 与任务命令同一模型来源：配了 claudeModel 就探那个模型（账号没权限只有真调才暴露），没配由 claude.env / 账号默认决定。
export const buildClaudeReadinessCommand = ({ model = null, effort = null, settingSources = null } = {}) => ({
  cmd: resolveAiExecutorBinary('claude'),
  args: [
    '-p',
    '--permission-mode', 'plan',
    '--tools', 'Read',
    ...claudeModelArgs({ model, effort }),
    ...claudeIsolationArgs(settingSources),
    '--no-session-persistence',
    'This is a read-only readiness check. Reply with exactly: CLAUDE_MODEL_READY',
  ],
})

// Worker 启动时做 CLI/auth 预检；lark-bot restart 额外传 probeModel=true，真实验证指定模型可调用。
// 结果按 executor+模型档位缓存，任务领取时不会重复烧一次模型请求。
export const preflightAiExecutor = (executor, {
  localConfig,
  model,
  reasoningEffort,
  codexModel,
  codexReasoningEffort,
  probeModel = false,
  cwd = tmpdir(),
} = {}) => {
  const cfg = resolveAiModelConfig(localConfig, executor)
  const m = cfg?.model || model || codexModel
  const re = cfg?.reasoningEffort || reasoningEffort || codexReasoningEffort
  const key = [executor, cfg?.provider || '', m || '', re || ''].join(':')
  const cached = preflightedExecutors.get(key)
  if (cached && (!probeModel || cached.modelProbe === 'passed')) return cached

  const cmd = resolveAiExecutorBinary(executor)
  const version = spawnSync(cmd, ['--version'], { encoding: 'utf8', stdio: 'pipe' })
  if (version.error || version.status !== 0) {
    throw new Error(`${cmd} CLI 不可用：${version.error?.message || (version.stderr || version.stdout || '').trim() || `exit ${version.status}`}`)
  }

  if (executor === 'codex') {
    const auth = spawnSync('codex', ['login', 'status'], { encoding: 'utf8', stdio: 'pipe' })
    if (auth.error || auth.status !== 0) {
      throw new Error(`Codex 未登录：${auth.error?.message || (auth.stderr || auth.stdout || '').trim() || `exit ${auth.status}`}`)
    }
    if (probeModel) {
      const command = buildCodexReadinessCommand({ codexModel: m, codexReasoningEffort: re, cwd })
      const probe = spawnSync(command.cmd, command.args, { encoding: 'utf8', stdio: 'pipe', timeout: 120_000 })
      const output = `${probe.stdout || ''}\n${probe.stderr || ''}`
      if (probe.error || probe.status !== 0 || !output.includes('CODEX_MODEL_READY')) {
        throw new Error(
          `Codex 模型就绪检查失败（model=${m || 'default'}, reasoning=${re || 'default'}）：` +
          `${probe.error?.message || output.trim().slice(-500) || `exit ${probe.status}`}`,
        )
      }
    }
  }

  if (executor === 'pi') {
    const provider = cfg?.provider || 'google'
    const auth = spawnSync(cmd, ['auth', 'check', '--provider', provider, '--json', '--no-refresh'], { encoding: 'utf8', stdio: 'pipe' })
    let authResult
    try {
      authResult = JSON.parse(auth.stdout)
    } catch {
      authResult = { status: 'unknown' }
    }
    if (authResult.status !== 'ready') {
      const detail = authResult.reason || (auth.stdout || auth.stderr || '').trim() || `exit ${auth.status}`
      throw new Error(`Pi 未就绪（provider=${provider}）：${detail}`)
    }
    if (probeModel) {
      const command = buildPiReadinessCommand({ provider, model: m, reasoningEffort: re })
      const probe = spawnSync(command.cmd, command.args, { encoding: 'utf8', stdio: 'pipe', timeout: 120_000 })
      const output = `${probe.stdout || ''}\n${probe.stderr || ''}`
      if (/insufficient_quota|insufficient balance|402/.test(output) || probe.error || probe.status !== 0 || !output.includes('PI_MODEL_READY')) {
        throw new Error(`Pi 模型就绪检查失败（provider=${provider}, model=${m || 'default'}）：${probe.error?.message || output.trim().slice(-500) || `exit ${probe.status}`}`)
      }
    }
  }

  // claude 的 --version 不验鉴权：代理 key 欠费（402）或本机未登录时照样通过，只有真实调用才暴露。
  if (executor === 'claude' && probeModel) {
    const command = buildClaudeReadinessCommand({ model: m, effort: re, settingSources: resolveClaudeSettingSources(localConfig).value })
    const probe = spawnSync(command.cmd, command.args, { encoding: 'utf8', stdio: 'pipe', timeout: 120_000, cwd })
    const output = `${probe.stdout || ''}\n${probe.stderr || ''}`
    // 11-07：apipro.ai 会改写提示词，不返回 CLAUDE_MODEL_READY 而是 "I'm ready to help" 之类；只要没报错、有正常回复就算通过
    const hasValidResponse = output.includes('CLAUDE_MODEL_READY') || /I'm (ready|here)/i.test(output) || /What (can|would) (I|you)/i.test(output)
    if (probe.error || probe.status !== 0 || !hasValidResponse) {
      throw new Error(`Claude 模型就绪检查失败（model=${namespacedClaudeModel(m) || 'default'}, effort=${re || 'default'}, auth=${process.env.ANTHROPIC_BASE_URL ? `proxy ${process.env.ANTHROPIC_BASE_URL}` : 'local'}；切线路用 apikey <线路>，会连 lark-bot 一起切）：${probe.error?.message || output.trim().slice(-500) || `exit ${probe.status}`}`)
    }
  }

  if (executor === 'cursor') {
    const auth = spawnSync(cmd, ['status'], { encoding: 'utf8', stdio: 'pipe' })
    const authText = `${auth.stdout || ''}\n${auth.stderr || ''}`.trim()
    if (/not logged in/i.test(authText)) {
      throw new Error(`Cursor Agent 未登录：${authText}`)
    }
  }

  const readiness = {
    ok: true,
    executor,
    model: m || 'default',
    reasoningEffort: re || 'default',
    provider: cfg?.provider || null,
    modelProbe: probeModel ? 'passed' : (cached?.modelProbe || 'not_run'),
    checkedAt: new Date().toISOString(),
  }
  preflightedExecutors.set(key, readiness)
  return readiness
}
