/**
 * AI 子进程出错的善后（lib/lark-ai-executor.mjs 的重试循环用）：非零退出凭退出原文 / 退出码判它属于哪一类，决定续会话、从头跑还是直接上抛；
 * 重试前可打断的等待；spawn 失败时裁掉错误里的整段提示。
 * 只看结构（退出码、信号）和 CLI 固定吐的错误原文，不解释人话。纯函数。
 *
 * 借鉴 multica 的「先分清为什么失败，再决定续不续会话」（server/internal/daemon/poisoned.go，aven 11-26）：
 *   · transient：API / 网络瞬时错误，会话是好的 → 退避后续最近的会话接着做；
 *   · killed：进程被外部信号杀了（不是我们自己的空闲 / 超时 / 取消，那几种在执行器里另有标记），会话同样是好的 → 一样续最近的会话。
 *     11-25 PR-02679：实施续分析会话跑到第 7 分钟被 SIGTERM（退出码 143），原来按「续不上」处理，换完整提示开新会话从头做，
 *     前 7 分钟白干、分析阶段的提示缓存整段重写。
 * 「会话本身坏了不能再续」（上下文满、400 invalid_request）multica 也单列了一类；我们 11-26 翻了 12 个需求 640 份审计和全部失败记录，
 * 一次都没出现过，按「不编前提」先不加，真出现了再在这里加一类。
 */

// 各 Agent CLI 调底层 API 时的**瞬时**错误：连接中途断开、过载、限流、网关 5xx、网络抖动。
// 这类错误重跑大概率成功，不该像真·工具失败那样直接判 failed 逼人工重试。CLI 退出码统一是 1、
// 不带区分信息，故只能靠它打到 stdout/stderr 的原文识别（例：`API Error: Connection closed mid-response`）。
// 刻意不匹配裸 `api error`：400/401/403 等**永久性**API 错误重试无意义，只会白等三轮。
export const isTransientAiError = (text) => {
  const s = String(text || '').toLowerCase()
  if (!s) return false
  return /connection closed mid-response|connection (?:closed|reset)|socket hang up|econnreset|etimedout|enetunreach|eai_again|enotfound|getaddrinfo|connection_failed|can.t reach the api server|fetch failed|network error|overloaded|rate.?limit|too many requests|\b(?:429|500|502|503|504|529)\b|internal server error|bad gateway|service unavailable|gateway timeout|temporarily unavailable/.test(s)
}

// 限流（429 / rate limit / too many requests）：isTransientAiError 那份里的一部分，单拎出来给「挂起、过一会儿再来、不算失败次数」的调用方
//（lib/lark-claude-json 记成 cause=rate_limit，分身判断据此挂起，lib/lark-twin-shadow）。
export const isRateLimitAiError = (text) => /rate.?limit|too many requests|\b429\b/i.test(String(text || ''))

// 被信号杀：node 拿到的是 signal（code 为 null），或 CLI 自己接住信号按 128+N 退出（SIGTERM 143、SIGKILL 137、SIGINT 130、SIGHUP 129）。
const KILL_SIGNALS = new Set(['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP'])
const KILL_EXIT_CODES = new Set([129, 130, 137, 143])
export const isKilledExit = ({ code, signal }) => KILL_SIGNALS.has(signal) || KILL_EXIT_CODES.has(code)

// 非零退出的错误对象：原文尾部附在 message 上（失败卡要看），transient / killed 两个标记给重试循环用。
// 只用于「我们自己没杀它」的退出；空闲 / 超时 / 取消由执行器先判掉。
export const exitErrorOf = ({ executor, code, signal = null, tail = '' }) => {
  const text = String(tail || '').trim()
  const how = code == null && signal ? `was killed by ${signal}` : `exited with code ${code}`
  const error = new Error(`${executor} exec ${how}${text ? `：${text.slice(-300)}` : ''}`)
  // message 只留尾部 300 字（失败卡看）；认额度 / 掉线要看整段：stream-json 最后一行把原因放在前面、后面跟着一长串字段，
  // 300 字正好切掉「token quota is not enough」（12-09 PR-02902 复测 pre 撞额度被当成「原因不明」判失败）。
  if (text) error.tail = text.slice(-4000)
  error.transient = isTransientAiError(tail)
  error.killed = isKilledExit({ code, signal })
  return error
}

// 认额度 / 掉线用的全文：Error 的 message 加执行器尾部（exitErrorOf 记的 tail），原文直接用。
export const errorTextOf = (error) => (error && typeof error === 'object' ? [error.message, error.tail].filter(Boolean).join('\n') : String(error ?? ''))

// spawn 失败（ENOENT / EACCES）的 error.spawnargs 带完整提示词（含不可信的群消息正文与规则，约 13KB），
// console.error(error) 会整个倒进 worker.log。命令名在 error.path / message 里，参数只留前 200 字（10-24 沙箱试跑发现）。
export const trimSpawnArgs = (error, max = 200) => {
  if (!Array.isArray(error?.spawnargs)) return error
  const text = error.spawnargs.join(' ')
  if (text.length > max) error.spawnargs = [`${text.slice(0, max)}…（已截断，原 ${text.length} 字）`]
  return error
}

// 可 abort 的等待：退避期间若 worker 被打断/任务换代，立即结束不空等。
export const delay = (ms, signal) =>
  new Promise((resolve) => {
    if (!(ms > 0)) return resolve()
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    if (signal?.aborted) return onAbort()
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
