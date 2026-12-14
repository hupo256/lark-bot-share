/**
 * 起一次 claude 拿一份 JSON（单发、无工具、不吃本机个人设置）：旁观判断 / 对分、口吻改写、bug 备注、几个评测脚本共用。
 * 原在 lib/lark-twin-shadow（12-01 挪出来给那边腾行数，那边照旧转出）。返回 { json, usd }，失败抛错；被超时杀掉的带 transient。
 * callClaudeSession（aven 12-04 资料包方案 2.2）：同样单发，但能 --resume 续同一个会话，回会话 id 和用量（缓存命中多少），
 * 给分身的群消息资料包增量分析用（lib/lark-twin-pack-judge）。
 */
import { spawn } from 'node:child_process'

import { resolveClaudeBinary } from './lark-ai-executor.mjs'
import { isRateLimitAiError } from './lark-ai-exit-error.mjs'
import { quotaResetOf } from './lark-ai-quota.mjs'
import { claudeModelArgs } from './lark-claude-args.mjs'
import { parseModelJson } from './lark-twin-prompts.mjs'

// --output-format 放最后，--resume 在它前面（两种调用共用一份参数）。
// readDirs：要看本地文件（分身判断看消息里的图，lib/lark-twin-context judgeImagesOf）时给目录——只开 Read、plan 模式只读、限轮数；
// --add-dir 是变长参数，后面紧跟另一个 -- 选项。不给就和原来一样不带工具。
export const JSON_READ_MAX_TURNS = 6
const toolArgs = (readDirs = []) => (readDirs.length
  ? ['--tools', 'Read', '--permission-mode', 'plan', '--max-turns', String(JSON_READ_MAX_TURNS), '--add-dir', ...readDirs]
  : ['--tools', ''])
// systemPrompt：整个替掉 Claude Code 自带的系统提示（无工具的判断用不上那份）；不变的规则放这里，不同会话之间共用缓存。
const claudeArgs = ({ model, effort, resumeSessionId = null, readDirs = [], systemPrompt = null }) => ['-p', '--safe-mode', '--strict-mcp-config', ...toolArgs(readDirs), ...claudeModelArgs({ model, effort }), ...(systemPrompt ? ['--system-prompt', systemPrompt] : []), ...(resumeSessionId ? ['--resume', resumeSessionId] : []), '--output-format', 'json']

// 起进程、喂提示、收完输出。起不来（ENOENT 等）reject；其余（含被超时杀掉）都 resolve，由调用方读信封。
// cwd：claude 的会话文件按工作目录存，续会话的一方要每次用同一个目录；不给就不带（callClaudeJson 照旧）。
const runClaude = ({ args, prompt, cwd = null, timeoutMs, spawnImpl }) => new Promise((resolve, reject) => {
  const startedAt = Date.now()
  const child = spawnImpl(resolveClaudeBinary(), args, { stdio: ['pipe', 'pipe', 'pipe'], ...(cwd ? { cwd } : {}) })
  let stdout = ''
  let stderr = ''
  // 被我们超时杀掉（11-24 一次退出 143：本机睡着了一段，一趟跑了 34 分钟）算瞬时失败，不占三次的名额。
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM') }, timeoutMs)
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.on('error', (error) => { clearTimeout(timer); reject(error) })
  child.on('close', (code) => {
    clearTimeout(timer)
    resolve({ code, stdout, stderr, timedOut, ms: Date.now() - startedAt })
  })
  child.stdin.end(prompt)
})

// 失败原因（结构化，下游只读这个、不再认错误文字）：额度用完 → cause='quota' + quota.resetsAt（lib/lark-ai-quota 认 CLI / 代理固定吐的那句）；
// 限流 → cause='rate_limit'。认不出返回 {}。分身判断按它挂起、额度回来再补判，不算失败次数（lib/lark-twin-shadow，12-05 晾了 13 小时那条）。
export const failureCauseOf = (text, { now = Date.now() } = {}) => {
  const quota = quotaResetOf(text, { now })
  if (quota) return { cause: 'quota', quota }
  return isRateLimitAiError(text) ? { cause: 'rate_limit' } : {}
}

// 读信封：退出码非 0 / is_error / 抠不出 JSON 报「claude 退出」，信封本身读不了报「输出读不了」；被超时杀掉的带 transient；额度 / 限流带 cause。
const readEnvelope = ({ code, stdout, stderr, timedOut }) => {
  let resultText = ''
  try {
    const envelope = JSON.parse(stdout)
    resultText = String(envelope.result || '')
    const json = parseModelJson(envelope.result)
    if (code !== 0 || envelope.is_error || !json) throw new Error(`claude 退出 ${code}：${String(envelope.result || stderr).slice(0, 200)}`)
    return { envelope, json }
  } catch (error) {
    const out = error.message?.startsWith('claude 退出') ? error : new Error(`claude 输出读不了（退出 ${code}）：${(stderr || stdout).slice(-200)}`)
    // 只在真失败的输出上认（模型正常回了但 JSON 抠不出来的不认：result 是模型自己写的话）。
    const failedRun = code !== 0 || (() => { try { return Boolean(JSON.parse(stdout)?.is_error) } catch { return true } })()
    Object.assign(out, failedRun ? failureCauseOf(`${resultText}\n${stderr}`) : {})
    throw timedOut ? Object.assign(out, { transient: true }) : out
  }
}

// 起一次 claude：单发、无工具（给了 readDirs 只开只读 Read）、不吃本机个人设置。返回 { json, usd }，失败抛错。
export const callClaudeJson = async ({ prompt, model, effort, readDirs = [], timeoutMs = 5 * 60_000, spawnImpl = spawn }) => {
  const { envelope, json } = readEnvelope(await runClaude({ args: claudeArgs({ model, effort, readDirs: [...new Set(readDirs.filter(Boolean))] }), prompt, timeoutMs, spawnImpl }))
  return { json, usd: Number(envelope.total_cost_usd) || 0 }
}

// 续不上会话：12-04 实测 `--resume <不存在的 id>` 退出 1、stdout 空、stderr「No conversation found with session ID: …」。
// 宁可多认：续会话那趟非 0 退出、报错里提到 session / resume / not found / conversation 的都算续不上——认多了只是多重建一次，认少了这包就卡住。
const RESUME_FAILED_RE = /no conversation found|session|resume|not found|conversation/i

// 只看信封的 result（整段 stdout 里总有 session_id 这个键名，拿它比会把什么错都认成续不上）；不是信封就看原文。
const resultTextOf = (stdout) => {
  try {
    return String(JSON.parse(stdout)?.result ?? '')
  } catch {
    return String(stdout || '')
  }
}

// 续会话的单发：resumeSessionId 有值就 --resume 它（续上时信封里的 session_id 不变）。返回
// { json, usdTotal, sessionId, usage: { input, cacheRead, cacheWrite, output }, ms }；续不上抛错带 resumeFailed，调用方据此改成重建。
export const callClaudeSession = async ({ prompt, model, effort, systemPrompt = null, resumeSessionId = null, cwd = null, timeoutMs = 5 * 60_000, spawnImpl = spawn }) => {
  const run = await runClaude({ args: claudeArgs({ model, effort, systemPrompt, resumeSessionId }), prompt, cwd, timeoutMs, spawnImpl })
  try {
    const { envelope, json } = readEnvelope(run)
    const usage = envelope.usage || {}
    return {
      json,
      usdTotal: Number(envelope.total_cost_usd) || 0, // 整段会话累计的（续会话时含前几趟），这一趟的由调用方减
      sessionId: typeof envelope.session_id === 'string' && envelope.session_id ? envelope.session_id : null,
      usage: { input: Number(usage.input_tokens) || 0, cacheRead: Number(usage.cache_read_input_tokens) || 0, cacheWrite: Number(usage.cache_creation_input_tokens) || 0, output: Number(usage.output_tokens) || 0 },
      ms: run.ms,
    }
  } catch (error) {
    if (resumeSessionId && run.code !== 0 && !run.timedOut && RESUME_FAILED_RE.test(`${run.stderr}\n${resultTextOf(run.stdout)}`)) error.resumeFailed = true
    throw error
  }
}
