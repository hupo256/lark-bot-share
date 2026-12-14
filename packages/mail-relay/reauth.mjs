/**
 * 邮箱授权掉了自动发重新授权链接（aven 11-11：Mac mini 上授权第二次掉线，等人 ssh 上去重新授权）。
 *
 * 背景：lark-cli 大约每 2 小时续一次用户令牌；续期接口偶尔被飞书限流，返回的不是 JSON，lark-cli 解析失败就把本机令牌整个清掉
 *（11-07 22:15、11-11 22:00 两次，日志都是连续两次 /oauth/v3/token 429，之后 auth status 显示 no token in keychain）。
 * 上游 lark-cli 1.0.99 / 1.0.100 没修。清掉以后只能人来重新授权，原来要 ssh 上 Mac mini（在家还得开 Tailscale）跑命令、生成二维码。
 * 笔记本 lark-bot 的 bug 通知 11-09 也遇到过，同一套做法（lib/lark-user-reauth.mjs），这里是独立包自带的一份。
 *
 * 现在：读收件箱失败、识别出是用户令牌没了，就
 *   1. deps.start() 拿授权链接（设备码 10 分钟有效）：配了自管令牌（user-token.mjs，11-12）走它自己的设备码授权，
 *      没配走 `lark-cli auth login --scope … --no-wait --json`（defaultReauthDeps）；
 *   2. 机器人私信负责人链接（只发链接：这个应用没开 im:resource 传图权限，11-12 二维码发不出去；手机飞书里点链接就行）；
 *   3. 后台 deps.waitAuthorized 等他点同意，成了回调 onRestored（引擎重启实时监听、马上补拉）并私信「已恢复」。
 * 防刷屏：上一个链接还在等就不再发；同一次掉线白天（9–22 点）每小时最多一次，夜里只发第一次；12 小时没恢复算新的一次。
 * 状态只在内存（进程常驻；重启后令牌还缺就会再发一次，正好）。所有外部依赖可注入。
 */
import { runLarkCliBare } from './lark.mjs'

export const REAUTH_COOLDOWN_MS = 60 * 60_000
export const REAUTH_OUTAGE_RESET_MS = 12 * 60 * 60_000

const MISSING_RE = /need_user_authorization|token_missing|User identity: missing/i
export const isUserAuthMissing = (text) => MISSING_RE.test(String(text || ''))

// 白天：本机时间 9–22 点（不分周末：审批邮件周末也有）。
export const isDaytime = (date = new Date()) => date.getHours() >= 9 && date.getHours() < 22

/** 这次要不要发：没发过 / 上次太久（新的一次掉线）→ 发；白天且过了冷却 → 再发；夜里同一次掉线不再发。 */
export const shouldSendReauth = ({ sentAt, now, daytime, cooldownMs = REAUTH_COOLDOWN_MS, outageResetMs = REAUTH_OUTAGE_RESET_MS }) => {
  if (!Number.isFinite(sentAt) || now - sentAt >= outageResetMs) return true
  return Boolean(daytime) && now - sentAt >= cooldownMs
}

/** `auth login --no-wait --json` 的输出 → { deviceCode, url, expiresIn }；认不出返回 null。 */
export const parseLoginStart = (stdout) => {
  try {
    const data = JSON.parse(String(stdout || ''))
    if (!data?.device_code || !data?.verification_url) return null
    return { deviceCode: data.device_code, url: data.verification_url, expiresIn: Number(data.expires_in) || 600 }
  } catch {
    return null
  }
}

export const reauthText = ({ url, expiresIn, prefix = '' }) => [
  `${prefix}⚠ 审批邮件转发：邮箱授权掉了（本机令牌被 lark-cli 清了），新邮件暂时转不进群。`,
  `点链接，用邮箱主人的飞书账号点「同意授权」，${Math.round(expiresIn / 60)} 分钟内有效。授权完会自动接上、补转这段时间的邮件，不用再回我：`,
  url,
  '过期了没点也没关系，之后会再发一个。',
].join('\n')
export const REAUTH_RESTORED_TEXT = '审批邮件转发：邮箱授权已恢复，转发接上了，掉线这段时间的邮件会自动补转。'

/**
 * 依赖契约：authStatusMissing() → 令牌是不是还缺；start() → { deviceCode, url, expiresIn, interval? } | null；
 * waitAuthorized(started) → 点了同意且接上了返回 true，过期 / 没点返回 false。
 * 这一份是 lark-cli 管令牌的老路：env 带 LARKSUITE_CLI_CONFIG_DIR（审批邮件助手那套凭证）。
 */
export const defaultReauthDeps = ({ env = null, scopes = [], run = runLarkCliBare } = {}) => {
  const call = (args, options = {}) => run(args, { ...options, ...(env ? { env } : {}) })
  return {
    authStatusMissing: async () => isUserAuthMissing((await call(['auth', 'status'])).stdout),
    start: async () => parseLoginStart((await call(['auth', 'login', '--scope', scopes.join(' '), '--no-wait', '--json'])).stdout),
    // 设备码有效期内阻塞等点同意（lark-cli 自己轮询，最长约 10 分钟）。
    waitAuthorized: async ({ deviceCode, expiresIn }) => {
      const result = await call(['auth', 'login', '--device-code', deviceCode], { timeoutMs: (expiresIn + 60) * 1000 })
      return result.code === 0 && /登录成功|OK/i.test(`${result.stdout}${result.stderr}`)
    },
  }
}

/** 自管令牌（user-token.mjs 的管家）当依赖。 */
export const managerReauthDeps = (manager) => ({
  authStatusMissing: async () => !manager.usable(),
  start: () => manager.startLogin(),
  waitAuthorized: (started) => manager.waitLogin(started),
})

/**
 * 返回 { handle(error) → Promise<{ sent, reason, waiting? }>, state() }。
 * sendText(text) 私信负责人；onRestored() 授权恢复后调（引擎重启监听、补拉）。
 */
export const createReauth = ({ deps, sendText, onRestored = async () => {}, now = () => Date.now(), daytime = () => isDaytime(), prefix = '', log = console.log }) => {
  let sentAt = Number.NaN
  let waiting = null
  const handle = async (error) => {
    if (!isUserAuthMissing(error)) return { sent: false, reason: 'not_auth' }
    if (waiting) return { sent: false, reason: 'waiting' }
    const at = now()
    if (!shouldSendReauth({ sentAt, now: at, daytime: daytime() })) return { sent: false, reason: 'cooldown' }
    // 报缺令牌，但这会儿可能已经有人手动授权过了：再看一眼，不白发。
    if (!(await deps.authStatusMissing())) {
      sentAt = Number.NaN
      await onRestored()
      return { sent: false, reason: 'already_restored' }
    }
    const started = await deps.start()
    if (!started) {
      log('[lark-mail-relay] 邮箱授权掉了，但取不到重新授权链接（没拿到 device_code），走普通告警')
      return { sent: false, reason: 'no_link' }
    }
    sentAt = at
    await sendText(reauthText({ url: started.url, expiresIn: started.expiresIn, prefix }))
    log(`[lark-mail-relay] 邮箱授权掉了，已私信重新授权链接（${started.expiresIn} 秒内有效），后台等点同意`)
    waiting = deps.waitAuthorized(started).then(async (authorized) => {
      waiting = null
      if (authorized) {
        sentAt = Number.NaN
        log('[lark-mail-relay] 邮箱授权已恢复，重启实时监听并补拉')
        await onRestored()
        await sendText(`${prefix}${REAUTH_RESTORED_TEXT}`)
        return 'restored'
      }
      log('[lark-mail-relay] 重新授权链接过期 / 没点 / 授权人不对，之后读收件箱失败再发')
      return 'expired'
    }).catch((error) => {
      waiting = null
      log(`[lark-mail-relay] 等授权出错：${error?.message || error}，之后读收件箱失败再发`)
      return 'error'
    })
    return { sent: true, reason: 'sent', waiting }
  }
  return { handle, state: () => ({ sentAt: Number.isFinite(sentAt) ? new Date(sentAt).toISOString() : null, waiting: Boolean(waiting) }) }
}
