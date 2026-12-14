/**
 * 邮件转发包自带的 lark-cli 调用层（11-05 P1 拆分，见 docs/plan/plan-mail-relay-standalone-2026-11-05.md）。
 * 只放转发用得到的：跑子进程、判失败、带退避重试、发 / 回 Markdown。不依赖 lark-bot 的任何模块，独立运行（Mac mini）就用这一份。
 *
 * lark-bot 内置使用时注入它自己的 runLarkCli（带应用令牌缓存、单测不碰真飞书），下面这些拼参数的函数只调注入的 run，
 * 所以内置时行为与 lark-bot 的 lib/lark-cli.mjs 逐字相同——__tests__/lark-mail-relay.test.mjs 有一段对照测试钉住两边参数一致。
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

// 单测进程里没显式指定就用 /usr/bin/false：测试绝不碰真实飞书。
export const larkCliBin = process.env.MAIL_RELAY_LARK_CLI_BIN || process.env.LARK_CLI_BIN || (process.env.NODE_TEST_CONTEXT ? '/usr/bin/false' : 'lark-cli')
const timeoutMsDefault = Number(process.env.LARK_CLI_TIMEOUT_MS || 60000)

// 升级提示（11-14，与 lark-bot 的 lib/lark-cli-output.mjs 同一口径，本包不依赖 lark-bot 所以自带一份）：有新版本时 lark-cli 在 JSON 输出末尾带
// "_notice": { "update": { … } }，失败时跟着信封打在 stderr，取 stderr 尾部当报错就全是它。子进程环境带这两个开关从源头不产生；
// 超时取尾部前再剥一次兜底。
export const LARK_CLI_QUIET_ENV = Object.freeze({ LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' })
// GODEBUG=netdns=go（11-25，同任务状态助手 11-18）：lark-cli（Go）不走 macOS 系统解析器（mDNSResponder），自己按 /etc/resolv.conf 问 DNS。
// Mac mini 的系统解析器隔一阵就单单解析不了 accounts / open.larksuite.com（直问网关 DNS 正常），助手日志 700 多次 no such host，DNS 守护刷缓存治标。
export const larkCliEnv = (extra = null, base = process.env) => ({ ...base, GODEBUG: base.GODEBUG || 'netdns=go', ...LARK_CLI_QUIET_ENV, ...(extra || {}) })
const NOTICE_OBJECT = String.raw`"_notice"\s*:\s*\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}`
const NOTICE_RE = new RegExp(String.raw`,\s*${NOTICE_OBJECT}|${NOTICE_OBJECT}\s*,?`, 'g')
export const stripLarkCliNotice = (text) => String(text || '').replace(NOTICE_RE, '')

// 杀整个进程组（11-12 发现）：`lark-cli` 命令是 npm 包里的 node 包装（scripts/run.js，execFileSync 跑真正的 Go 程序），
// 只杀包装的话 Go 进程变孤儿接着跑——+watch 换令牌重启后，旧进程带着过期令牌留在长连接上，分到它的事件取不了邮件详情。
// 所以子进程都单独开进程组（detached），停的时候按组杀；本进程退出时把还活着的组一起带走。
const liveGroups = new Set()
let exitHookInstalled = false
export const killGroup = (child, signal = 'SIGTERM') => {
  if (!child?.pid) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // 已经退了
    }
  }
}
export const trackGroup = (child) => {
  if (!child?.pid) return
  liveGroups.add(child)
  // 包装退了但组里还有人（Go 进程没跟着退）：顺手清掉，免得重连后两条长连接并存。
  child.once('exit', () => {
    liveGroups.delete(child)
    killGroup(child)
  })
  if (!exitHookInstalled) {
    exitHookInstalled = true
    process.once('exit', () => {
      for (const live of liveGroups) killGroup(live)
    })
  }
}

// 跑一次 lark-cli，返回 { code, stdout, stderr }。identity 默认 bot（邮箱读写传 user）；env 额外环境变量（LARKSUITE_CLI_CONFIG_DIR 换应用）。
// 超时先 SIGTERM，3 秒后 SIGKILL，以 code -1 结算；在 'close' 上结算（stdout 读完）。
export const runLarkCli = (args, { identity = 'bot', ...options } = {}) => runLarkCliBare(['--as', identity, ...args], options)

// 不带 --as 的原样调用：auth login / auth status / auth qrcode 这类不分身份的命令用（reauth.mjs）。
export const runLarkCliBare = (args, { timeoutMs = timeoutMsDefault, cwd, env } = {}) =>
  new Promise((resolve) => {
    const child = spawn(larkCliBin, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd, detached: true, env: larkCliEnv(env) })
    trackGroup(child)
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
      killGroup(child, 'SIGTERM')
      setTimeout(() => killGroup(child, 'SIGKILL'), 3000).unref?.()
      finish({ code: -1, stdout, stderr: `${stripLarkCliNotice(stderr)}\n[lark-cli timeout after ${timeoutMs}ms]`.slice(-200) })
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })
    child.on('error', (error) => finish({ code: -1, stdout, stderr: String(error) }))
    child.on('close', (code) => finish({ code, stdout, stderr: stripLarkCliNotice(stderr) }))
  })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 成功判定：进程 0 退出且 stdout 没有 "ok":false。
export const larkCallFailed = (result) => result.code !== 0 || /"ok"\s*:\s*false/.test(result.stdout)

// 瞬时错误（网络 / 超时 / 限流）：重试；权限 / 参数类不重试。
const TRANSIENT_MESSAGE_RE = /HTTP (?:429|5\d\d)|rate ?limit|too many requests|frequency limit/i
// 失败信封 { ok:false, error:{ type, subtype, code, message } } 在 stdout 或 stderr 都认（11-14，与 lark-bot 的 lib/lark-cli-output.mjs 同一口径）：
// lark-cli 1.0.98 失败时 stdout 为空、信封多行打在 stderr（前面可能还有 tip 行），原来只解析 stdout，网络 / 限流类从没判成瞬时。
const envelopeErrorIn = (text) => {
  const raw = String(text || '')
  const start = raw.search(/^\s*\{/m)
  if (start < 0) return null
  try {
    return JSON.parse(raw.slice(start, raw.lastIndexOf('}') + 1))?.error || null
  } catch {
    return null
  }
}
export const larkCliErrorOf = (result) => envelopeErrorIn(result?.stdout) || envelopeErrorIn(result?.stderr)
export const isTransientLarkError = (result) => {
  if (result?.code === -1) return true
  const error = larkCliErrorOf(result)
  return error?.type === 'network' || TRANSIENT_MESSAGE_RE.test(String(error?.message || ''))
}

// 调用 + 重试 + 退避，返回 { ok, result } / { ok: false, reason, transient? }。
export const runLarkCliWithRetry = async (args, { logPrefix, retries = 3, logTag = '[lark-mail-relay]', run = runLarkCli, wait = sleep } = {}) => {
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
    if (attempt < retries) await wait(attempt * 1500)
  }
  console.error(`${logTag} ${logPrefix} gave up after ${retries} attempts`)
  return transient ? { ok: false, reason, transient } : { ok: false, reason }
}

const parseJson = (stdout) => {
  try {
    return JSON.parse(String(stdout || ''))
  } catch {
    return null
  }
}
export const parseSentMessageId = (stdout) => {
  const payload = parseJson(stdout)
  return payload?.data?.message_id || payload?.data?.message?.message_id || payload?.message_id || null
}
export const parseSentChatId = (stdout) => {
  const payload = parseJson(stdout)
  return payload?.data?.chat_id || payload?.data?.message?.chat_id || null
}

// ou_ 是用户 open_id（私信），其余按群 chat_id。
export const messageSendRecipientArgs = (recipientId) => {
  const id = String(recipientId || '')
  return id.startsWith('ou_') ? ['--user-id', id] : ['--chat-id', id]
}

// 与 lark-bot lib/lark-cli.mjs 逐字一致（包边界不 import bot，mail-relay-package-steps 对拍）。
// 话题里收起的回复、话题群收起的话题只显示一行摘要，而摘要不取 post 的 md 段——整条都在 md 里（lark-cli --markdown 就是这样）
// 群里只剩一个「Aven.bot」、没有内容（aven 11-03 审批转发群真机对照：text 段 / 标题能显示；11-19 PR-02698 话题里 bot 连着三条都只剩名字）。
// 所以 markdown 一律自己拼 post：首个非空行转成原生元素（<at> → at、[文字](链接) / 裸链接 → a、**粗体** 保留加粗、`代码` 去反引号），
// 其余行照旧放 md 段，按 lark-cli --markdown 的规整（h1 → ####、h2~h6 → #####、连续空行并成一个）处理，展开后样子不变。
// headline：首行整行加粗（接口对接 / 联调阻塞的话题主题「@人 联调阻塞：…」aven 11-13、审批转发的标题）。
// 首行是代码块 / 表格、或正文带图片（--markdown 会自动上传图片）时不拼，退回 --markdown。
const LEAD_INLINE_RE = /(<at user_id="[^"]*">[^<]*<\/at>|\[[^\]]+\]\([^)\s]+\)|https?:\/\/[^\s<>()\u3000-\u303f\uff00-\uffef]+|\*\*[^*]+\*\*|`[^`]+`)/
const MD_IMAGE_RE = /!\[[^\]]*\]\([^)]+\)/
const MD_SYNTAX_RE = /^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||```)|\*\*|\[[^\]]+\]\(/m
const leadElements = (line, bold) => line.split(LEAD_INLINE_RE).filter((part) => part !== '').map((part) => {
  const at = part.match(/^<at user_id="([^"]*)">/)
  if (at) return { tag: 'at', user_id: at[1] }
  const link = part.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/)
  if (link) return { tag: 'a', text: link[1], href: link[2] }
  if (/^https?:\/\//.test(part)) return { tag: 'a', text: part, href: part }
  const strong = part.match(/^\*\*([^*]+)\*\*$/)
  const code = part.match(/^`([^`]+)`$/)
  return { tag: 'text', text: strong?.[1] ?? code?.[1] ?? part, style: bold || strong ? ['bold'] : [] }
})
const normalizeMdBody = (body) => {
  let fenced = false
  return body.split('\n').map((line) => {
    if (/^\s*```/.test(line)) fenced = !fenced
    const heading = !fenced && line.match(/^(#{1,6})\s+(.*)$/)
    return heading ? `${heading[1].length === 1 ? '####' : '#####'} ${heading[2]}` : line
  }).join('\n').replace(/\n{3,}/g, '\n\n')
}
export const leadPostContent = (markdown, { bold = false } = {}) => {
  const text = String(markdown || '')
  const lines = text.split('\n')
  const start = bold ? 0 : lines.findIndex((line) => line.trim() !== '')
  if (start < 0) return null
  const first = lines[start]
  if (!bold && (/^\s*(```|\|)/.test(first) || MD_IMAGE_RE.test(text))) return null
  const heading = first.match(/^#{1,6}\s+(.*)$/)
  const line = (heading ? heading[1] : first).replace(/^>\s?/, '').replace(/^[-*]\s+/, '• ')
  const head = leadElements(bold ? line.replace(/\*\*/g, '') : line, bold || Boolean(heading))
  const body = normalizeMdBody(lines.slice(start + 1).join('\n').trim())
  // 正文没有 markdown 语法时每行拼原生段：旧版手机不认 md 段（aven 12-02，与 lark-bot lib/lark-post-content.mjs 同步）。
  const bodyRows = !body ? [] : !MD_SYNTAX_RE.test(body) ? body.split('\n').map((row) => (row.trim() ? leadElements(row, false) : [{ tag: 'text', text: '' }])) : [[{ tag: 'md', text: body }]]
  const rows = [head.length ? head : [{ tag: 'text', text: '', style: ['bold'] }], ...bodyRows]
  return JSON.stringify({ zh_cn: { content: rows } })
}
export const headlinePostContent = (markdown) => leadPostContent(markdown, { bold: true })
const markdownArgs = (markdown, headline) => {
  const content = leadPostContent(markdown, { bold: headline })
  return content ? ['--msg-type', 'post', '--content', content] : ['--markdown', String(markdown || '')]
}

export const markdownIdempotencyKey = (target, markdown) => `md-${createHash('sha1').update(`${target}\n${markdown}`).digest('hex').slice(0, 40)}`

export const sendMarkdown = async ({ chatId, markdown, headline = false, logPrefix = 'markdown', idempotencyKey = markdownIdempotencyKey(chatId, markdown), retries = 3, logTag = '[lark-mail-relay]', run = runLarkCli }) => {
  if (!chatId) {
    console.warn(`${logTag} ${logPrefix}: skipped, missing chatId`)
    return { ok: false, messageId: null, reason: 'missing chatId' }
  }
  const args = ['im', '+messages-send', ...messageSendRecipientArgs(chatId), ...markdownArgs(markdown, headline), '--idempotency-key', String(idempotencyKey).slice(0, 50), '--format', 'json']
  const outcome = await runLarkCliWithRetry(args, { logPrefix: `${logPrefix} -> ${chatId}`, retries, logTag, run })
  if (!outcome.ok) return { ok: false, messageId: null, reason: outcome.reason }
  return { ok: true, messageId: parseSentMessageId(outcome.result?.stdout), chatId: parseSentChatId(outcome.result?.stdout), reason: null }
}

// 回复一条消息；非瞬时失败且给了 fallbackChatId → 回落直发（键加 -s）。
export const replyMarkdown = async ({ messageId, markdown, headline = false, inThread = false, fallbackChatId = null, fallbackMarkdown = null, logPrefix = 'reply', idempotencyKey = markdownIdempotencyKey(messageId, markdown), retries = 3, logTag = '[lark-mail-relay]', run = runLarkCli }) => {
  if (!messageId) {
    if (fallbackChatId) return { ...(await sendMarkdown({ chatId: fallbackChatId, markdown: fallbackMarkdown || markdown, headline, logPrefix, idempotencyKey, retries, logTag, run })), via: 'send' }
    return { ok: false, messageId: null, via: 'reply', reason: 'missing messageId' }
  }
  const key = String(idempotencyKey).slice(0, 50)
  const args = ['im', '+messages-reply', '--message-id', messageId, ...markdownArgs(markdown, headline), ...(inThread ? ['--reply-in-thread'] : []), '--idempotency-key', key, '--format', 'json']
  const outcome = await runLarkCliWithRetry(args, { logPrefix: `${logPrefix} -> ${messageId}`, retries, logTag, run })
  if (outcome.ok) return { ok: true, messageId: parseSentMessageId(outcome.result?.stdout), via: 'reply', reason: null }
  if (!fallbackChatId || outcome.transient) return { ok: false, messageId: null, via: 'reply', reason: outcome.reason }
  console.warn(`${logTag} ${logPrefix}：回复 ${messageId} 失败（${outcome.reason}），回落直发 ${fallbackChatId}`)
  const sent = await sendMarkdown({ chatId: fallbackChatId, markdown: fallbackMarkdown || markdown, headline, logPrefix: `${logPrefix} fallback`, idempotencyKey: `${key.slice(0, 48)}-s`, retries, logTag, run })
  return { ...sent, via: 'send', reason: sent.ok ? null : `回复失败（${outcome.reason}），直发也失败（${sent.reason}）` }
}
