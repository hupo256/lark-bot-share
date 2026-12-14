/**
 * lark-cli 子进程封装 + 依赖它的 IO（发消息、下载附件、群名缓存、拉引用消息）。
 * 事件源用长连接、bot 身份鉴权走 lark-cli 已登录态（keychain），无需 webhook secret / appSecret。
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { parseFetchedMessage, pickRecentContext, pickThreadContext } from './lark-chat-context.mjs'
import { larkCliEnv, larkCliErrorOf, larkCliErrorText, stripLarkCliNotice } from './lark-cli-output.mjs'
import { loadProjectChats, projectChatFor } from './lark-project-chats.mjs'
import { attachmentsDirFor } from './lark-paths.mjs'
// 退避等待就地写一份：原来从 lark-gateway-client 取，那边经 lark-config 又绕回本文件，先加载网关客户端时 sleep 还没初始化（11-26）。
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
import { attachmentTarget, directDownload, renameByImageMagic, reuseDownloaded, touchDir } from './lark-attachment-files.mjs'
import { openApi } from './lark-openapi.mjs'
export { imageExtFromBytes } from './lark-attachment-files.mjs'
import { headlinePostContent, leadPostContent } from './lark-post-content.mjs'
import { createTenantTokenProvider, isTokenInvalidResult } from './lark-tenant-token.mjs'
import { noteUserCall } from './lark-user-call-budget.mjs'
import { defaultUserAuthProbe, restoreUserTokens, shouldRestoreUserToken, skippedUserCallResult, snapshotUserTokens, uatClientNotes, USER_TOKEN_DIR } from './lark-user-auth-guard.mjs'

// 单测进程里（node --test 设 NODE_TEST_CONTEXT）没显式指定就用 /usr/bin/false：测试绝不碰真实 Lark（livesite 10-24 发现有测试每跑一次真访问 Lark 约 2 秒）。线上不受影响。
export const larkCliBin = process.env.LARK_CLI_BIN || (process.env.NODE_TEST_CONTEXT ? '/usr/bin/false' : 'lark-cli')
// lark-cli 子进程超时兜底：卡网/卡登录时不让调用永久挂起（默认 60s）
const larkCliTimeoutMs = Number(process.env.LARK_CLI_TIMEOUT_MS || 60000)
// 用户身份放宽到 120s（11-06）：lark-cli 自己刷新用户凭证的窗口就是 60s（uatRefreshTimeout），60s 杀进程可能正好杀在刷新中途——
// 服务端已换新、本机没存上，旧凭证作废。见 lib/lark-user-auth-guard.mjs。
const larkCliUserTimeoutMs = Number(process.env.LARK_CLI_USER_TIMEOUT_MS || 120000)

// 把 lark-cli 命令包成 Promise，返回 { code, stdout, stderr }。带超时兜底：
// 到点先 SIGTERM，宽限 3s 仍未退再 SIGKILL，并立即以 code -1 结算，避免调用方永久挂起。
// identity：显式指定身份（默认 bot）。lark-cli `defaultAs:auto` 在同时登录了 user + bot 时会解析成 user，
// 导致发消息/读表报 missing_scope（user 无 im:message 等 scope）；只有建云文档这类 bot 没 scope 的才传 'user'（对话层 11-01）。
// env：额外环境变量（邮件转发拆成独立应用时用 LARKSUITE_CLI_CONFIG_DIR 指向那个应用的凭证目录，11-02）；缺省继承本进程。
// 升级提示（lib/lark-cli-output，11-14）：环境里带关提示的开关；stderr 交出去前再剥一次（超时那条先剥再取尾部，否则 200 字全是提示）。
// killGraceMs：超时 SIGTERM 之后多久补 SIGKILL（默认 3 秒；单测传小值，免得这个定时器把测试进程多拖 3 秒）。
const spawnLarkCli = (args, { identity = 'bot', timeoutMs = identity === 'user' ? larkCliUserTimeoutMs : larkCliTimeoutMs, cwd, env, killGraceMs = 3000 } = {}) =>
  new Promise((resolve) => {
    const child = spawn(larkCliBin, ['--as', identity, ...args], { stdio: ['ignore', 'pipe', 'pipe'], cwd, env: larkCliEnv(env) })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // 进程可能已退出
        }
      }, killGraceMs)
      finish({ code: -1, stdout, stderr: `${stripLarkCliNotice(stderr)}\n[lark-cli timeout after ${timeoutMs}ms]`.slice(-200) })
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })
    child.on('error', (error) => finish({ code: -1, stdout, stderr: String(error) }))
    // 10-24（livesite 变异补测发现）：在 'close'（stdio 读完）上结算，不在 'exit'。机器有负载时进程已退出但 stdout 还没读完，
    // 'exit' 结算会拿到截断输出：发消息成功却解析不出 message_id（回执锚不到任务）、+chat-list 读成空（项目群解析失败）。
    child.on('close', (code) => finish({ code, stdout, stderr: stripLarkCliNotice(stderr) }))
  })

// 应用令牌跨进程缓存（lib/lark-tenant-token，11-03）：bot 身份的调用注入 LARKSUITE_CLI_APP_ID + LARKSUITE_CLI_TENANT_ACCESS_TOKEN，
// lark-cli 直接用、不再每个子进程铸一次（铸多了令牌接口 429）。只注 bot 身份、不注带 LARKSUITE_CLI_CONFIG_DIR（另一个应用）的；
// 没配 LARK_APP_SECRET 或铸失败 → 原样跑。返回 99991663 / 99991661（令牌无效）→ 作废缓存、换新令牌重试一次。
// tokenProvider 可注入（单测）。
// 单测进程里永远不开：免得开发机 shell 里恰好有 LARK_APP_SECRET 就真去铸。
const defaultTokenProvider = createTenantTokenProvider(process.env.NODE_TEST_CONTEXT ? { settings: null } : {})
// args 里自带 --as 的也不注：lark-cli 以后出现的 --as 为准，可能是 user，注了令牌会进 strict mode bot 被拒（11-03 bug 发现读通知会话）。
const shouldInjectToken = ({ args, identity, env }) => identity === 'bot' && !env?.LARKSUITE_CLI_CONFIG_DIR && !args.includes('--as')
// 用户身份（11-06，lib/lark-user-auth-guard）：先探测账号域名，连不上本轮不调（免得 lark-cli 断网刷新把本机凭证清掉）；
// 调完把 stderr 里 lark-cli 刷新凭证的 uat-client 行原样打进日志（失败账本会截断，事后查不到凭证为什么被清）。userAuthProbe 可注入（单测）。
const runAsUser = async (args, options) => {
  const { userAuthProbe = defaultUserAuthProbe, log = console.warn } = options
  const probe = await userAuthProbe()
  if (!probe.ok) {
    const skipped = skippedUserCallResult({ reason: probe.reason })
    log(`[lark-cli] ${skipped.stderr}`)
    return skipped
  }
  // 限流误删的凭证放回去（lib/lark-user-auth-guard，11-10）。tokenDir 可注入（单测）。
  const tokenDir = options.tokenDir === undefined ? USER_TOKEN_DIR : options.tokenDir
  const snapshot = snapshotUserTokens(tokenDir)
  const result = await spawnLarkCli(args, options)
  for (const note of uatClientNotes(result.stderr)) log(`[lark-cli] 用户身份 ${args.slice(0, 2).join(' ')}：${note}`)
  // 限流档位 / 授权掉了没有：只在 lib/lark-user-call-budget 记一份（两路轮询的间隔、分身总开关都问它）。凭证是被限流误删、已放回的算限流，不算授权掉了。
  const restored = shouldRestoreUserToken(result.stderr) ? restoreUserTokens({ dir: tokenDir, snapshot }) : []
  noteUserCall(restored.length ? { ...result, tokenRestored: true } : result, { log })
  if (restored.length) log(`[lark-cli] 用户凭证是被飞书限流误删的（服务端没处理，旧凭证有效），已放回：${restored.join('、')}；本次调用照常算失败，下一轮接着用`)
  return result
}

export const runLarkCli = async (args, options = {}) => {
  const { identity = 'bot', env, tokenProvider = defaultTokenProvider } = options
  if (identity === 'user') return runAsUser(args, options)
  const injected = shouldInjectToken({ args, identity, env }) ? await tokenProvider.acquire() : null
  if (!injected) return spawnLarkCli(args, options)
  const withToken = (grant) => spawnLarkCli(args, { ...options, env: { ...(env || {}), ...grant.env } })
  const result = await withToken(injected)
  // 换新重试只做一次；换了新的还是令牌无效就记冷却（lark-tenant-token：冷却期内不再作废重铸，免得每次调用都打令牌接口）
  if (!isTokenInvalidResult(result) || tokenProvider.canRetryInvalid?.() === false) return result
  tokenProvider.invalidate(injected.token)
  const fresh = await tokenProvider.acquire()
  const retried = await (fresh ? withToken(fresh) : spawnLarkCli(args, options))
  if (isTokenInvalidResult(retried)) tokenProvider.markStillInvalid?.()
  return retried
}

// lark-cli 成功判定：进程 0 退出且 stdout 未含 "ok":false
export const larkCallFailed = (result) => result.code !== 0 || /"ok"\s*:\s*false/.test(result.stdout)

// 把 lark-cli 失败结果压成一行人类可读原因：优先解析结构化 error（type/subtype/message；信封在 stdout 或 stderr 都认，
// lark-cli 1.0.98 的失败信封在 stderr），退回 stderr/stdout（先剥升级提示）。给告警卡 / 日志用，避免把截断到半句的原始 JSON 塞给人看。
export const formatLarkCliError = (result) => {
  const structured = larkCliErrorText(result)
  if (structured) return structured.slice(0, 200)
  // 没有结构化 error（超时 / spawn error 等）：落到 stderr/stdout
  return ((stripLarkCliNotice(result?.stderr).trim() || (result?.stdout || '').trim() || '未知错误').replace(/\s+/g, ' ').trim()).slice(0, 200)
}

// 判定失败是否为可重试的瞬时错误：网络层（DNS/拨号/连接抖动）或本地 spawn/超时（code=-1）。
// 权限 / scope / 参数类错误不可重试——重试也不会好，应尽快失败以触发告警，不拖延对上游的响应。
// 飞书侧限流 / 网关偶发坏响应也是瞬时的（11-02 真机：取 tenant token 频繁 HTTP 429，报 invalid_response / token_missing，
// 原来不算瞬时，日报读 bug 表、查群名一次失败就放弃，回复失败还会回落成直发群）。
// 本机钥匙串一时读不到用户凭证（「keychain Get failed: keychain access blocked」，11-28 网关日志 3 小时 27 次，几个进程同时用用户身份时出现）也是瞬时的：
// 隔一两秒再调就好。分身用负责人账号发消息靠用户凭证，不重试这句就丢了。
const TRANSIENT_MESSAGE_RE = /HTTP (?:429|5\d\d)|rate ?limit|too many requests|frequency limit|keychain \w+ failed|keychain access blocked/i
// 失败信封在 stderr 的也认（11-14：原来只解析 stdout，而 lark-cli 1.0.98 的失败信封在 stderr，网络 / 限流类一次都没判成瞬时）。
export const isTransientLarkError = (result) => {
  if (result?.code === -1) return true
  const error = larkCliErrorOf(result)
  return error?.type === 'network' || TRANSIENT_MESSAGE_RE.test(String(error?.message || ''))
}

// 读类调用的薄重试：瞬时错误退避重试，其余原样返回（调用方照旧按 code / stdout 判）。日报读 bug 表、查群名用。
export const runLarkCliRetrying = async (args, { run = runLarkCli, retries = 3, wait = sleep } = {}) => {
  let result
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    result = await run(args)
    if (!larkCallFailed(result) || !isTransientLarkError(result) || attempt === retries) return result
    await wait(attempt * 1500)
  }
  return result
}

// 通用「调用 + 重试 + 退避」封装（发消息 / bug 表回写共用）。返回 { ok, reason }。
// logTag：日志进程前缀，缺省 [lark-gateway]；worker 里发的传 [lark-worker]（10-24 沙箱试跑：worker.log 里满是 [lark-gateway]）。
// 飞书错误码：要回复的那条消息已被撤回（「The message was withdrawn.」）。重试不会好，回复类调用据此换同一话题里别的消息回（replyMarkdown）。
export const LARK_MESSAGE_WITHDRAWN_CODE = 230011
export const isWithdrawnLarkError = (result) => Number(larkCliErrorOf(result)?.code) === LARK_MESSAGE_WITHDRAWN_CODE
// 飞书错误码：这个身份在这个会话里没权限（230002 不在群 / 230006 / 230013 / 230027 无权操作，如自建应用的用户身份往外部群发消息）。
// 重试不会好：回复类调用据此不再重试、不回落直发（直发同样被拒），交出口改投负责人私信（lib/lark-group-exit）。读会话的分类（lark-twin-context）也用这一份。
export const LARK_DENIED_CODES = Object.freeze(new Set([230002, 230006, 230013, 230027]))
export const isDeniedLarkError = (result) => LARK_DENIED_CODES.has(Number(larkCliErrorOf(result)?.code))

// 失败重试的退避等待（attempt × 1.5 秒）。wait 可注入：和 run 一起沿调用链传（贴表情、bug 表读写）；
// 调用链太长、单测走的是真出口 + 假 lark-cli 二进制的（路由 → 回写 → 出口 → sendMarkdown），用下面的测试覆盖点。
let retryWait = sleep
// 只供单测：把缺省退避换成不等（假 lark-cli 失败时不白等 1.5 + 3 秒），返回还原函数。生产代码不调，不读环境变量。
export const setLarkRetryWaitForTest = (fn) => {
  const previous = retryWait
  retryWait = fn || sleep
  return () => { retryWait = previous }
}

export const runLarkCliWithRetry = async (args, { logPrefix, retries = 3, logTag = '[lark-gateway]', run = runLarkCli, wait = retryWait } = {}) => {
  let reason = ''
  let transient = false
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const result = await run(args)
    if (!larkCallFailed(result)) {
      console.log(`${logTag} ${logPrefix} ok${attempt > 1 ? ` (attempt ${attempt})` : ''}`)
      return { ok: true, result }
    }
    reason = (result.stderr || result.stdout || '').slice(0, 200)
    transient = isTransientLarkError(result)
    console.error(`${logTag} ${logPrefix} attempt ${attempt}/${retries} failed: ${reason}`)
    // 原消息已撤回：不再重试（aven 11-25 PR-02679：对撤回的消息重试 3 次、白等 7 秒）
    if (isWithdrawnLarkError(result)) {
      console.error(`${logTag} ${logPrefix} 原消息已撤回，不再重试`)
      return { ok: false, reason, withdrawn: true }
    }
    // 这个身份在这个会话里没权限：不再重试（aven 12-01 WEB多语言同步：外部群里分身回复被拒，6 次重试白等、回执一直挂着）
    if (isDeniedLarkError(result)) {
      console.error(`${logTag} ${logPrefix} 没权限（${larkCliErrorOf(result)?.code}），不再重试`)
      return { ok: false, reason, denied: true }
    }
    if (attempt < retries) await wait(attempt * 1500)
  }
  console.error(`${logTag} ${logPrefix} gave up after ${retries} attempts`)
  // transient：最后一次失败是不是瞬时错误（网络 / 超时）。回复原消息失败时据此决定要不要回落直发群（replyMarkdown）；
  // 只在为真时带字段，老调用方的 deepEqual 不受影响。
  return transient ? { ok: false, reason, transient } : { ok: false, reason }
}

// messages-send 成功输出在不同 lark-cli 版本中可能是 data.message_id、顶层 message_id，
// 或 data.message.message_id。统一提取后持久化，用户回复机器人回执卡时才能关联回原任务。
export const parseSentMessageId = (stdout) => {
  try {
    const payload = JSON.parse(String(stdout || ''))
    return payload?.data?.message_id || payload?.data?.message?.message_id || payload?.message_id || null
  } catch {
    return null
  }
}

// 发送结果里的会话 id：按 --user-id 私信时 lark-cli 回 data.chat_id（oc_…），回执记它才能和对方回私信的 chat_id 对上（11-02 复核）。
export const parseSentChatId = (stdout) => {
  try {
    const payload = JSON.parse(String(stdout || ''))
    return payload?.data?.chat_id || payload?.data?.message?.chat_id || null
  } catch {
    return null
  }
}

// Lark 用 id 前缀区分收信方：ou_ 是用户 open_id（私聊），其余（oc_ 群）走 chat_id。
// messages-send 的 --user-id / --chat-id 互斥，据此自动择一——让同一个 chatId 字段既能指群也能指人，
// bug 表兜底才能在找不到项目群时私聊负责人，而无需给整条发送链路（worker/status/writeback）另加收信方类型字段。
export const messageSendRecipientArgs = (recipientId) => {
  const id = String(recipientId || '')
  return id.startsWith('ou_') ? ['--user-id', id] : ['--chat-id', id]
}

// lark-cli 的 --text / --markdown 把「@开头」当「从文件读」、单独的「-」当「读 stdin」：正文以 @ 开头（如「@Toby.c 现货账单…」）
// 会报 cannot read file、重试永远失败（aven 11-17 PR-02418 回执卡 result_pending_receipt）。开头的 @ 写成 @@（lark-cli 还原成一个 @）。
export const cliTextArg = (value) => {
  const s = String(value ?? '')
  return s.startsWith('@') ? `@${s}` : s
}

// 发消息，带重试（网络/DNS 抖动时不丢消息）。idempotencyKey 让重试不会重复发（Lark 侧去重）。
// chatId 可为群 chat_id(oc_) 或用户 open_id(ou_)——见 messageSendRecipientArgs。
// 传 card（interactive 卡片 content JSON）优先走卡片；否则回退纯文本 text。
export const sendChatMessage = async ({ chatId, text, card, logPrefix, idempotencyKey, retries = 3, logTag = '[lark-gateway]' }) => {
  if (!chatId) {
    console.warn(`${logTag} ${logPrefix}: skipped, missing chatId`)
    return { ok: false, reason: 'missing chatId' }
  }
  const recipient = messageSendRecipientArgs(chatId)
  const args = card
    ? ['im', '+messages-send', ...recipient, '--msg-type', 'interactive', '--content', card]
    : ['im', '+messages-send', ...recipient, '--msg-type', 'text', '--text', cliTextArg(text)]
  if (idempotencyKey) {
    args.push('--idempotency-key', String(idempotencyKey).slice(0, 50))
  }
  const outcome = await runLarkCliWithRetry(args, { logPrefix: `${logPrefix} -> ${chatId}`, retries, logTag })
  if (!outcome.ok) return outcome
  return { ok: true, messageId: parseSentMessageId(outcome.result?.stdout) }
}

// Markdown 消息（lark-cli 自动转成 post 富文本；@ 人写 `<at user_id="ou_x">名</at>`）：对话层（11-01）群里的人话回复与负责人私信都走它，
// 卡片只剩网关告警（sendChatMessage）。idempotencyKey 缺省 = hash(收件人 + 正文)：超时重试不会把同一条发两遍（Lark 侧按 key 去重，50 字符上限）。
// run 可注入（单测桩掉子进程）。
// markdown 拼 post 的规则（首行原生段、表情码转 emotion）在 lib/lark-post-content.mjs。
export { LARK_EMOJI, headlinePostContent, leadPostContent } from './lark-post-content.mjs'
const markdownArgs = (markdown, headline) => {
  const content = leadPostContent(markdown, { bold: headline })
  return content ? ['--msg-type', 'post', '--content', content] : ['--markdown', cliTextArg(markdown || '')]
}

export const markdownIdempotencyKey = (target, markdown) => `md-${createHash('sha1').update(`${target}\n${markdown}`).digest('hex').slice(0, 40)}`
export const sendMarkdown = async ({ chatId, markdown, headline = false, logPrefix = 'markdown', idempotencyKey = markdownIdempotencyKey(chatId, markdown), retries = 3, logTag = '[lark-gateway]', run = runLarkCli }) => {
  if (!chatId) {
    console.warn(`${logTag} ${logPrefix}: skipped, missing chatId`)
    return { ok: false, messageId: null, reason: 'missing chatId' }
  }
  const args = ['im', '+messages-send', ...messageSendRecipientArgs(chatId), ...markdownArgs(markdown, headline), '--idempotency-key', String(idempotencyKey).slice(0, 50), '--format', 'json']
  const outcome = await runLarkCliWithRetry(args, { logPrefix: `${logPrefix} -> ${chatId}`, retries, logTag, run })
  if (!outcome.ok) return { ok: false, messageId: null, reason: outcome.reason, ...(outcome.denied ? { denied: true } : {}) }
  return { ok: true, messageId: parseSentMessageId(outcome.result?.stdout), chatId: parseSentChatId(outcome.result?.stdout), reason: null }
}

// 回复原消息（群里一律回复原消息，原消息在话题里才 --reply-in-thread；对话层 §4.2 anchor=reply_origin）。
// 非瞬时失败（原消息被撤回等）且给了 fallbackChatId；这个身份在会话里没权限（denied）不回落、带 denied 返回 → 回落直发群，键加 `-s`（仍 ≤ 50）；返回 via 标明走的哪条路。
// 瞬时失败（网络 / 超时）不回落：直发多半也发不出去，交调用方的重试机制（pendingReceipt）。
// fallbackAnchors：原消息被撤回时按序换着回的同一串里的别的消息（调用方给，lib/lark-group-exit replyAnchorsOf）——都回不了才直发群
//（aven 11-25 PR-02679：Perry 撤回了被回的那条，两条回复都掉进了群主聊天）。换着回的不是原来那条，正文用 fallbackMarkdown（带 @当事人）。
// 换着回成了的，返回带 anchor：实际回的是哪条。
export const replyMarkdown = async ({ messageId, markdown, headline = false, inThread = false, fallbackChatId = null, fallbackMarkdown = null, fallbackAnchors = [], logPrefix = 'reply', idempotencyKey = markdownIdempotencyKey(messageId, markdown), retries = 3, logTag = '[lark-gateway]', run = runLarkCli }) => {
  if (!messageId) {
    if (fallbackChatId) return { ...(await sendMarkdown({ chatId: fallbackChatId, markdown: fallbackMarkdown || markdown, headline, logPrefix, idempotencyKey, retries, logTag, run })), via: 'send' }
    return { ok: false, messageId: null, via: 'reply', reason: 'missing messageId' }
  }
  const key = String(idempotencyKey).slice(0, 50)
  const replyTo = (target, body, replyKey) => runLarkCliWithRetry(['im', '+messages-reply', '--message-id', target, ...markdownArgs(body, headline), ...(inThread ? ['--reply-in-thread'] : []), '--idempotency-key', replyKey, '--format', 'json'], { logPrefix: `${logPrefix} -> ${target}`, retries, logTag, run })
  let outcome = await replyTo(messageId, markdown, key)
  if (outcome.ok) return { ok: true, messageId: parseSentMessageId(outcome.result?.stdout), via: 'reply', reason: null }
  if (outcome.withdrawn) {
    const others = [...new Set(fallbackAnchors.filter((id) => id && id !== messageId))]
    for (const [index, other] of others.entries()) {
      console.warn(`${logTag} ${logPrefix}：${messageId} 已撤回，改回同一串里的 ${other}`)
      outcome = await replyTo(other, fallbackMarkdown || markdown, `${key.slice(0, 46)}-a${index + 1}`)
      if (outcome.ok) return { ok: true, messageId: parseSentMessageId(outcome.result?.stdout), via: 'reply', anchor: other, reason: null }
      if (!outcome.withdrawn) break
    }
  }
  // 没权限：直发进同一个会话同样被拒，不回落，带 denied 交给出口（改投负责人私信）。
  if (outcome.denied) return { ok: false, messageId: null, via: 'reply', reason: outcome.reason, denied: true }
  if (!fallbackChatId || outcome.transient) return { ok: false, messageId: null, via: 'reply', reason: outcome.reason }
  console.warn(`${logTag} ${logPrefix}：回复 ${messageId} 失败（${outcome.reason}），回落直发 ${fallbackChatId}`)
  // 回落直发不再是「回复那条」，群里看不出在对谁说：调用方给的 fallbackMarkdown 带着 @当事人（aven 11-02）。
  const sent = await sendMarkdown({ chatId: fallbackChatId, markdown: fallbackMarkdown || markdown, headline, logPrefix: `${logPrefix} fallback`, idempotencyKey: `${key.slice(0, 48)}-s`, retries, logTag, run })
  return { ...sent, via: 'send', reason: sent.ok ? null : `回复失败（${outcome.reason}），直发也失败（${sent.reason}）` }
}

// 回一个文件（接口对接文档 md，lib/lark-api-doc）：lark-cli 的 --file 只认 cwd 相对路径，在文件所在目录跑、传 ./文件名。
// 没有原消息可回就直发 chatId。返回 { ok, messageId, reason }。
// image：按图片消息发（--image，接口阻塞的报错截图，lib/lark-api-blocker）。
export const replyFile = async ({ messageId = null, chatId = null, filePath, image = false, inThread = false, idempotencyKey, logPrefix = 'file', retries = 3, logTag = '[lark-gateway]', run = runLarkCli }) => {
  const dir = dirname(filePath)
  const file = `./${basename(filePath)}`
  const kind = image ? '--image' : '--file'
  const key = String(idempotencyKey || markdownIdempotencyKey(messageId || chatId, filePath)).slice(0, 50)
  const args = messageId
    ? ['im', '+messages-reply', '--message-id', messageId, kind, file, ...(inThread ? ['--reply-in-thread'] : []), '--idempotency-key', key, '--format', 'json']
    : ['im', '+messages-send', ...messageSendRecipientArgs(chatId), kind, file, '--idempotency-key', key, '--format', 'json']
  const outcome = await runLarkCliWithRetry(args, { logPrefix: `${logPrefix} -> ${messageId || chatId}`, retries, logTag, run: (a) => run(a, { cwd: dir }) })
  return outcome.ok ? { ok: true, messageId: parseSentMessageId(outcome.result?.stdout), reason: null } : { ok: false, messageId: null, reason: outcome.reason, ...(outcome.denied ? { denied: true } : {}) }
}

// 下载 post 图片到本地附件目录，写入 localPath。鉴权走 lark-cli 已登录的 bot 身份（keychain）。
// 落盘目录走 attachmentsDirFor（runtime/lark-attachments/<PR>/<messageId>/）：附件是 bot 运行态，
// 归 bot 自己的目录；清扫器 lark-retention.sweepAttachments 扫的是同一个根，两边口径必须一致。
// 11-21 感知层：开了进程内直调（lib/lark-openapi）就先并发直接下（一张 0.5 秒，lark-cli 子进程 1 秒多、还一张张排队），
// 直调失败的那几个再按原来的方式用 lark-cli 一个个下；没开直调完全是原来的路。api 可注入（单测）。
// run：换一个身份下（别人私聊负责人的图 / 文件 bot 读不到，用他的身份下，lib/lark-twin-context userContextDeps，aven 11-28）。
// 给了 run 就不走进程内直调（那条路是应用身份），一个个交给它；不给完全是原来的路。
export const downloadAttachments = async ({ project, messageId, attachments, api = openApi, run = null }) => {
  if (!attachments.length) return attachments
  const outDir = attachmentsDirFor(project, messageId)
  mkdirSync(outDir, { recursive: true })
  // 同一条消息的同一个附件下过就直接用（「群里之前的消息」每次 @ 都会带上同一批图，内容不会变）；用到了刷新目录时间，免得被 7 天清扫删掉。
  const cached = attachments.map((a, index) => reuseDownloaded({ outDir, a, index }))
  if (cached.some(Boolean)) touchDir(outDir)
  const direct = !run && api?.enabled?.() ? await Promise.all(attachments.map((a, index) => cached[index] || directDownload({ api, messageId, a, index, outDir }))) : cached
  const resolved = []
  for (const [index, a] of attachments.entries()) {
    if (direct[index]) {
      resolved.push(direct[index])
      continue
    }
    // 文件附件按 fileKey + 原文件名下（11-02：原来一律当图片下，文件附件会带着 --file-key undefined 去下）
    const { isFile, key, fileName } = attachmentTarget(a, index)
    if (!key) {
      resolved.push({ ...a, downloadError: '缺下载键' })
      continue
    }
    // lark-cli `messages-resources-download` 的 --output 拒绝绝对路径（invalid_argument），
    // 故传相对文件名 + 把子进程 cwd 设到 outDir，落地路径仍是 join(outDir, fileName)。
    const result = await (run || runLarkCli)([
      'im', '+messages-resources-download',
      '--message-id', messageId,
      '--file-key', key,
      '--type', isFile ? 'file' : 'image',
      '--output', fileName,
    ], { cwd: outDir })
    resolved.push(larkCallFailed(result)
      ? { ...a, downloadError: (result.stdout || result.stderr).slice(0, 200) }
      : { ...a, localPath: isFile ? join(outDir, fileName) : renameByImageMagic(join(outDir, fileName)) })
  }
  return resolved
}

// chat_id → 群名 缓存：每个项目建一个群，群名形如 `[PR-02172]【…】…`，是项目号的权威来源。
// `+chat-list` 只列 bot 所在的群（数量小）。带 TTL：群随时可能改名/退群/新增，只在 miss 时刷会让
// 旧名永久 stale（踩过：群改名后仍路由到旧项目号）。@ 是人触发、频率低，过期重拉一次很便宜。
const chatNameCache = new Map()
let chatNamesRefreshedAt = 0
const chatNameTtlMs = Number(process.env.LARK_CHAT_NAME_TTL_MS || 60_000)
// 翻页拉全（11-02：原来只拉第一页、默认 20 个，bot 进到第 21 个群起那些群里 @bot 会被当成白名单外丢掉）。
const CHAT_LIST_MAX_PAGES = 10
const refreshChatNames = async (run = (args) => runLarkCliRetrying(args)) => {
  // 先构建再整体替换：任何一页失败 / 解析失败都不动旧缓存；成功则全量重建（改名覆盖、退群/移除的群失效）
  const next = new Map()
  let pageToken = null
  for (let page = 0; page < CHAT_LIST_MAX_PAGES; page += 1) {
    const result = await run(['im', '+chat-list', '--page-size', '100', ...(pageToken ? ['--page-token', pageToken] : []), '--format', 'json'])
    if (result.code !== 0) return false
    let data
    try {
      data = JSON.parse(result.stdout).data || {}
    } catch {
      return false // 解析失败不阻塞，resolveProject 会回落正文 / config.project
    }
    for (const chat of data.chats || data.items || []) {
      if (chat.chat_id) next.set(chat.chat_id, chat.name || '')
    }
    if (!data.has_more || !data.page_token) break
    pageToken = data.page_token
  }
  chatNameCache.clear()
  for (const [id, name] of next) chatNameCache.set(id, name)
  chatNamesRefreshedAt = Date.now()
  return true
}

// bot 当前所在群（chatId → 群名），强制现拉一次；拉失败返回 null（项目群同步据此跳过本轮，不把「读失败」当「退群」）。
export const listBotChats = async ({ run } = {}) => ((await refreshChatNames(run)) ? new Map(chatNameCache) : null)
// miss 才等着刷新（新群）；命中但超 TTL（群可能已改名 / 退群）先用缓存、后台刷新（11-21 感知层：原来每条 @ 都要等一次 +chat-list，
// 冷的时候 1–2 秒；能收到这个群的消息说明 bot 还在群里，群名晚一分钟更新无妨）。同一时刻只刷一次。
let backgroundRefresh = null
// LARK_CHAT_NAME_TTL_MS ≤ 0 = 不缓存，每次都现拉（单测数调用次数用）。
const ensureChatNamesFresh = async (chatId) => {
  if (!chatNameCache.has(chatId) || chatNameTtlMs <= 0) return refreshChatNames()
  if (Date.now() - chatNamesRefreshedAt > chatNameTtlMs && !backgroundRefresh) {
    backgroundRefresh = refreshChatNames().catch(() => false).finally(() => { backgroundRefresh = null })
  }
}
export const resolveChatName = async (chatId) => {
  if (!chatId) return ''
  await ensureChatNamesFresh(chatId)
  return chatNameCache.get(chatId) || ''
}

// 仅按 TTL 判新鲜（不针对某个具体 chatId）：反查项目群时手里只有项目号、没有 chatId，
// 不能用 has(chatId) 触发刷新（miss 必刷 = 每次都拉表）。空缓存或超 TTL 才整体重拉一次。
const ensureChatNamesFreshByTtl = async () => {
  if (chatNameCache.size === 0 || Date.now() - chatNamesRefreshedAt > chatNameTtlMs) {
    await refreshChatNames()
  }
}

// 项目号 → 项目群 chat_id。bug 表任务没有「来源群」，按 bug 的项目号找它自己的项目群，把回执/结果卡发到对的群。
// aven 2026-11-01：只查绑定表（lib/lark-project-chats.mjs，bot 入群时按 chat_id 绑定），不再按群名去 bot 所在群里搜
//（群名会改、不规范，改名后会投错群）。没绑定返回 ''，由调用方回落到私聊 / 通知群。
export const resolveChatIdByProject = async (project, { load = loadProjectChats } = {}) => {
  if (!project) return ''
  return projectChatFor(load(), project)
}

// 发送时按项目号改投项目群：命中项目群则用群 chat_id，否则回落到入队时冻结的 fallbackChatId
// （私聊 operator / 通知群）。修复「入队时 bot 未进群 → chatId 冻结成私聊，之后进了群仍私发」：
// 投递决策移到发送时，一进群下一张卡即改投群。resolve 可注入以便单测（默认走 resolveChatIdByProject）。
export const resolveDeliveryChatId = async ({ project, fallbackChatId, resolve = resolveChatIdByProject }) => {
  // 无项目号（adhoc / p2p）短路：不查 chat-list，保持 network-free，语义等同原冻结 chatId。
  if (!project) return fallbackChatId
  return (await resolve(project)) || fallbackChatId
}

// bot 所在群判定（动态成员制白名单用）：chatNameCache 只写入 bot 所在群，故 has(chatId) 即成员。
// 同样带 TTL：新加入的群 miss 会触发刷新；已退出的群超 TTL 后失效。
export const isChatMember = async (chatId) => {
  if (!chatId) return false
  await ensureChatNamesFresh(chatId)
  return chatNameCache.has(chatId)
}

// 拉取被引用/被回复的父消息内容（`lark-cli im +messages-mget`）。用户常在 QA 的原始 bug 消息下
// 回复 + @bot，真正的 bug 正文/截图在父消息里；把它并进 task 才有可执行落点。
// 带上谁、什么时候说的（sender / senderOpenId / createTime）：被引用的往往是别人几小时前的原话，没有发送人就分不清是后端的答复还是测试的反馈。
// onRaw：拿到原始消息时回调（取上下文把它补进本地消息镜像，lib/lark-context-fetch）。--no-reactions：表情回应用不上，省一次往返。
// run：调哪个身份（默认 bot；分身旁观读 bot 不在的群用 aven 的身份，lib/lark-twin-context）。
export const fetchReferencedContext = async (messageId, { onRaw, run = runLarkCli } = {}) => {
  if (!messageId) return null
  const result = await run(['im', '+messages-mget', '--message-ids', messageId, '--no-reactions', '--format', 'json'])
  if (result.code !== 0) return null
  let msg
  try {
    msg = (JSON.parse(result.stdout).data?.messages || [])[0]
  } catch {
    return null
  }
  if (!msg) return null
  onRaw?.(msg)
  return { ...parseFetchedMessage(msg.msg_type, msg.content), sender: msg.sender?.name || '', senderOpenId: msg.sender?.id || '', createTime: msg.create_time || '' }
}

// 拉取消息所在「话题(thread)」的其它消息（`lark-cli im +threads-messages-list`，输入 om_/omt_ 自动解析 thread_id）。
// 群里在话题内补充的关键澄清（目标页面名、接口字段、样例）常散落在**兄弟回复**里，只并被引用父消息会漏掉，
// 导致 AI 缺料误判（不属本仓 / 待补充）。取真人消息的文本 + 图片（返回各条 messageId 供调用方按需逐条下载图片，
// 因同话题图片分散在不同消息里）；机器人消息只要本 bot 自己的（sender.id ∈ botOpenIds，剥卡片与署名、标「bot，我们自己」）——
// 对方在话题里的短句常接 bot 上一句（livesite 教训 #23 / #48）；别家机器人 / 应用回执不要。挑选逻辑在 lark-chat-context.pickThreadContext。
// excludeIds：当前 @ 消息 + 已并入的被引用父消息，避免重复。需 bot 具备列消息历史 scope（im:message.group_msg）。
// 从新到旧拉一页（50 条）再翻回正序：按 asc 拉时话题超过 50 条只拿到最早那段，最新的讨论反而丢了。
// onRaw(新的在前的原始消息, { hasMore })：同 fetchReferencedContext。
export const fetchThreadContext = async (threadAnchorId, { excludeIds = [], limit = 40, botOpenIds = [], onRaw, run = runLarkCli } = {}) => {
  if (!threadAnchorId) return []
  const result = await run([
    'im', '+threads-messages-list', '--thread', threadAnchorId, '--order', 'desc', '--page-size', '50', '--no-reactions', '--format', 'json',
  ])
  if (result.code !== 0) return []
  let items
  try {
    const data = JSON.parse(result.stdout).data
    items = data?.messages || data?.items || []
    onRaw?.(items, { hasMore: Boolean(data?.has_more) })
  } catch {
    return []
  }
  return pickThreadContext([...items].reverse(), { excludeIds, botOpenIds, limit })
}

// bot 所在的群 id（chat-list 缓存，按 TTL 刷新）：开盖补拉用。
export const listBotChatIds = async () => {
  await ensureChatNamesFreshByTtl()
  return [...chatNameCache.keys()]
}

// 列群消息（bot 身份，需应用有读群消息权限）：开盖补拉合盖期间漏掉的 @。返回 { ok, messages, hasMore, pageToken, reason }。
export const listChatMessages = async ({ chatId, start, end, pageToken, pageSize = 50, order = 'asc', run = runLarkCli }) => {
  const args = ['im', '+chat-messages-list', '--chat-id', chatId, '--order', order, '--page-size', String(pageSize), '--no-reactions', '--format', 'json']
  if (start) args.push('--start', start)
  if (end) args.push('--end', end)
  if (pageToken) args.push('--page-token', pageToken)
  const result = await run(args)
  if (larkCallFailed(result)) return { ok: false, messages: [], hasMore: false, pageToken: null, reason: formatLarkCliError(result), transient: isTransientLarkError(result) }
  try {
    const data = JSON.parse(result.stdout).data || {}
    return { ok: true, messages: data.messages || data.items || [], hasMore: Boolean(data.has_more), pageToken: data.page_token || null }
  } catch (error) {
    return { ok: false, messages: [], hasMore: false, pageToken: null, reason: `解析失败：${error.message}`, transient: false }
  }
}

// 群里这条消息之前紧挨着的最近 limit 条（挑选口径见 lark-chat-context.pickRecentContext）：真人 + 本 bot 自己的话，不管隔多久。
// livesite 10-23 #74：原来按 3 小时（后改 6 小时）时间窗截——bot 22:46 在结果里 @Desmond 要主播号，他第二天 10:36 @bot 说「已经将 uid 508 设成主播」，
// 那张卡出了窗口，分类器接不上，挂到了 2 小时内别的条目上。时间窗只是兜底拉取范围（lookbackMs，默认 7 天）：
// 从 @ 往前倒着一页页拉，凑够 limit 条或翻到 maxPages 页 / 没有更多为止。拉失败 / 抛错返回已拿到的（一页都没有就是 []）。list 可注入（单测）。
// onPage(page)：每拉到一页回调（取上下文把它补进本地消息镜像）。
// enough(挑出来的)：翻够了没有（默认 = 挑够 limit 条）；默认上下文要带到「我们最后一次说话」为止时由调用方给（lib/lark-context-stream）。
export const fetchRecentChatContext = async ({ chatId, beforeMs, excludeIds = [], botOpenIds = [], limit = 20, lookbackMs = 7 * 24 * 60 * 60_000, maxPages = 4, list = listChatMessages, onPage, enough = null }) => {
  if (!chatId || !beforeMs) return []
  const start = String(Math.floor((beforeMs - lookbackMs) / 1000))
  const end = String(Math.ceil(beforeMs / 1000))
  const pick = (newestFirst) => pickRecentContext([...newestFirst].reverse(), { beforeMs, excludeIds, botOpenIds, limit })
  const newestFirst = []
  let pageToken = null
  for (let index = 0; index < maxPages; index += 1) {
    let page
    try {
      page = await list({ chatId, start, end, pageToken, pageSize: 50, order: 'desc' })
    } catch {
      break
    }
    if (!page?.ok) break
    newestFirst.push(...page.messages)
    onPage?.(page)
    if (!page.hasMore || !page.pageToken || (enough ? enough(pick(newestFirst)) : pick(newestFirst).length >= limit)) break
    pageToken = page.pageToken
  }
  return pick(newestFirst)
}

// bug 表「问题截图」「返工测试结果截图」和评论带的图下载到附件目录（与群消息图片同目录口径 runtime/lark-attachments/<项目>/<record_id>/），
// 按文件头改真实扩展名，返回与群消息附件同形的 { type:'image', imageKey, name, localPath | downloadError }。
// 逐张下载：lark-cli 单个 --file-token 时 --output 就是文件本身；失败只记 downloadError，不拦任务。
export const downloadBugScreenshots = async ({ project, recordId, bug, screenshots = [] }) => {
  if (!screenshots.length || !bug?.appToken || !bug?.tableId || !recordId) return []
  const outDir = attachmentsDirFor(project, recordId)
  mkdirSync(outDir, { recursive: true })
  const resolved = []
  for (const [index, shot] of screenshots.entries()) {
    const fileName = `${index + 1}-${String(shot.fileToken).replace(/[^\w.-]/g, '_').slice(0, 80)}.img`
    // 评论带的图是云文档素材，不是记录附件：走素材下载（aven 11-26 BUG-8366）
    const result = shot.kind === 'comment'
      ? await runLarkCli(['api', 'GET', `/open-apis/drive/v1/medias/${encodeURIComponent(shot.fileToken)}/download`, '--output', `./${fileName}`], { cwd: outDir })
      : await runLarkCli([
        'base', '+record-download-attachment',
        '--base-token', bug.appToken,
        '--table-id', bug.tableId,
        '--record-id', recordId,
        '--file-token', shot.fileToken,
        '--output', `./${fileName}`,
        '--overwrite',
      ], { cwd: outDir })
    const base = { type: 'image', imageKey: shot.fileToken, name: shot.name || null, source: 'bugtable', ...(shot.from ? { from: shot.from } : {}) }
    resolved.push(larkCallFailed(result)
      ? { ...base, downloadError: formatLarkCliError(result).slice(0, 200) }
      : { ...base, localPath: renameByImageMagic(join(outDir, fileName)) })
  }
  return resolved
}
