/**
 * 用户身份 lark-cli 调用的护栏（aven 11-06）。
 *
 * 背景：用户访问凭证 2 小时过期，过期前后的那次用户身份调用里 lark-cli 会顺手拿刷新凭证换新。飞书刷新凭证一次性、换完旧的作废，
 * 所以 lark-cli（internal/auth/uat_client.go）在「刷新请求已发出、没拿到有效响应」时（断网、连接断、进程被杀）判定旧凭证可能已作废，
 * 直接删掉本机存的凭证 → 之后每次都报 need_user_authorization，要人重新 `lark-cli auth login`。
 * 11-05 19:29 就是这样：刷新时 DNS 解析 accounts.larksuite.com 失败，凭证被清，bug 通知读不到 13 小时。
 *
 * 这里做两件事：
 *   1. 调用前探测 accounts 域名能不能连上（DNS + TCP 443），连不上就本轮不调、返回一个可重试的失败结果，不让 lark-cli 在断网时去刷新；
 *   2. 从 stderr 里挑出 lark-cli 的 uat-client 行（刷新重试 / 清凭证的原因），调用方原样写进日志——失败账本只留 300 字、会截掉这些。
 * 探测通过也不保证刷新途中不断网，只是把「明知断网还去刷」这一段挡掉。
 *   3. 限流误删的凭证放回去（11-10）：飞书账号接口限流时回 HTTP 429 + 纯文本「ratelimit triggered」，lark-cli 不看状态码直接按 JSON 解析、
 *      解析失败当「刷新结果不确定」把凭证删了（11-09 08:52、11-10 06:38 两次，日志 `token cleared: token refresh returned invalid JSON`）。
 *      429 时服务端什么都没做，旧凭证照样有效，所以调用前把本机凭证文件（~/Library/Application Support/lark-cli/cli_<应用>_<用户>.enc，
 *      lark-cli internal/keychain StorageDir + safeFileName）复制一份，调用后见到是这个原因被删的就原样放回。
 *      只认「invalid JSON / 429 / ratelimit」这类服务端没处理的情况；断网、连接断开这类可能已经换过凭证的不放回。
 *      lark-cli 修好（上游 issue）后这一段可以撤。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

// 品牌 lark（国际版）的账号域名；飞书国内版是 accounts.feishu.cn。换应用 / 品牌时用环境变量覆盖。
export const USER_AUTH_HOST = process.env.LARK_USER_AUTH_HOST || 'accounts.larksuite.com'
export const USER_AUTH_PROBE_TIMEOUT_MS = 5000

/** DNS + TCP 连一下 host:443，连上即断。返回 { ok, reason }，不抛。 */
export const probeReachable = ({ host = USER_AUTH_HOST, port = 443, timeoutMs = USER_AUTH_PROBE_TIMEOUT_MS } = {}) =>
  new Promise((resolve) => {
    let settled = false
    const socket = connect({ host, port })
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(result)
    }
    // 措辞别带「超时」「timed out after」：失败指纹会把它归成执行超时；这里要归「接口瞬时错误」（见 skippedUserCallResult）。
    const timer = setTimeout(() => finish({ ok: false, reason: `${timeoutMs}ms 内没连上` }), timeoutMs)
    socket.once('connect', () => finish({ ok: true }))
    socket.once('error', (error) => finish({ ok: false, reason: error?.code || error?.message || 'unknown' }))
  })

// 单测进程里不碰网络（同 larkCliBin 的 /usr/bin/false 约定）。
export const defaultUserAuthProbe = process.env.NODE_TEST_CONTEXT ? async () => ({ ok: true }) : () => probeReachable()

/**
 * 探测不通时代替真实调用的结果：形状同 spawnLarkCli（code -1 → isTransientLarkError 判瞬时、读类调用会退避重试）。
 * 文案带 network error、不带「登录 / login / token」字眼：失败指纹归 transient_api（外部原因只告警），不误归「权限 / 登录」。
 */
export const skippedUserCallResult = ({ host = USER_AUTH_HOST, reason }) => ({
  code: -1,
  stdout: '',
  stderr: `[lark-bot] 用户身份调用前探测 ${host} 不通（${reason}，network error），本轮跳过：断网时让 lark-cli 刷新用户凭证，它会把本机凭证清掉、要重新授权`,
})

/** stderr 里 lark-cli 刷新用户凭证相关的行（uat-client: …），没有返回 []。 */
export const uatClientNotes = (stderr) =>
  String(stderr || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.includes('uat-client:'))

// ── 限流误删的凭证放回去（11-10）────────────────────────────

// 单测进程里不碰真实目录（同 larkCliBin 的约定）；LARK_CLI_TOKEN_DIR 可覆盖。
export const USER_TOKEN_DIR = process.env.LARK_CLI_TOKEN_DIR || (process.env.NODE_TEST_CONTEXT ? null : join(homedir(), 'Library', 'Application Support', 'lark-cli'))
const USER_TOKEN_FILE_RE = /^cli_[A-Za-z0-9]+_ou_[A-Za-z0-9]+\.enc$/

/** 调用前的用户凭证文件快照：Map(文件名 → 内容)。目录不在 / 读不了返回空 Map。 */
export const snapshotUserTokens = (dir = USER_TOKEN_DIR) => {
  const snapshot = new Map()
  if (!dir || !existsSync(dir)) return snapshot
  try {
    for (const name of readdirSync(dir)) if (USER_TOKEN_FILE_RE.test(name)) snapshot.set(name, readFileSync(join(dir, name)))
  } catch {
    // 读不了就不兜底
  }
  return snapshot
}

// lark-cli 清凭证的那行，且原因是服务端没处理的响应（限流纯文本 / 非 JSON）。
const CLEARED_RE = /token cleared/i
const SERVER_REJECTED_RE = /invalid JSON|ratelimit|\b429\b|too many requests/i
export const shouldRestoreUserToken = (stderr) => {
  const text = String(stderr || '')
  return CLEARED_RE.test(text) && SERVER_REJECTED_RE.test(text.split('\n').find((line) => CLEARED_RE.test(line)) || '')
}

/** 快照里有、现在没了的文件放回去；返回放回的文件名。 */
export const restoreUserTokens = ({ dir = USER_TOKEN_DIR, snapshot }) => {
  if (!dir || !snapshot?.size) return []
  const restored = []
  for (const [name, content] of snapshot) {
    if (existsSync(join(dir, name))) continue
    writeFileSync(join(dir, name), content, { mode: 0o600 })
    restored.push(name)
  }
  return restored
}
