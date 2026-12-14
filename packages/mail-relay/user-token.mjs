/**
 * 邮箱用户令牌自己管（aven 11-12 选方案 A）：不再让 lark-cli 续期，免得飞书限流一来令牌就被清。
 *
 * 根因（lark-cli 源码 internal/auth/uat_client.go）：续期响应不是 JSON（飞书 429 限流页）算「结果不确定」，
 * 只重试 1 次、间隔不到 1 秒，第二次还 429 就把本机令牌删掉（refreshRetryAndClear）。这个应用的令牌接口限流很重
 *（11-12 设备码等待期间约四成请求 429），所以每隔几天掉一次（11-07 22:15、11-11 22:00、11-12 06:14）。
 * 429 是网关直接拒的，refresh_token 根本没被用掉，删掉纯属多余。
 *
 * 这里：
 *   · 设备码授权、续期都自己发请求（协议照 lark-cli：accounts 域 /oauth/v1/device_authorization、/oauth/v3/token，不用 DPoP，发 Bearer 令牌）；
 *   · 令牌存 tokenFile（0600），过期前 15 分钟续；429 / 5xx / 非 JSON / 网络错一律保留令牌、退避重试（30 秒起，最长 10 分钟一次），
 *     只有飞书明确回了业务错误（refresh_token 失效之类）才标 dead、等重新授权；文件从不删；
 *   · 调 lark-cli 时用环境变量把令牌递进去（LARKSUITE_CLI_APP_ID + LARKSUITE_CLI_USER_ACCESS_TOKEN，lark-cli 的 env 凭证源），
 *     lark-cli 拿到的是现成令牌，不会自己续、也就不会删。
 * 续期成功回调 onRefreshed（引擎重启 +watch：长连接进程启动时拿的令牌是固定的）；新授权成功不回调（reauth 的 onRestored 管）。
 * 只有常驻的 run 进程续期（launchd 单实例）；check / forward 子命令只读文件。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const USER_TOKEN_REFRESH_AHEAD_MS = 15 * 60_000
export const USER_TOKEN_RETRY_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 600_000]
const REQUEST_TIMEOUT_MS = 20_000
const MAX_POLL_INTERVAL_S = 60
const LOGIN_RETRY_MS = [5_000, 15_000, 30_000]

export const oauthHosts = (brand) =>
  brand === 'feishu' ? { accounts: 'https://accounts.feishu.cn', open: 'https://open.feishu.cn' } : { accounts: 'https://accounts.larksuite.com', open: 'https://open.larksuite.com' }

const parseJson = (text) => {
  try {
    const data = JSON.parse(text)
    return data && typeof data === 'object' ? data : null
  } catch {
    return null
  }
}

const RATE_LIMIT_RE = /rate.?limit|too many|frequency|频率|限流/i

/**
 * 令牌接口一次响应 → 结论。{ status, text } 是 HTTP 结果；networkError 是请求没拿到响应。
 *   ok：拿到 access_token；pending / slow_down：设备码还在等人点；transient：限流 / 服务端错 / 非 JSON / 网络，令牌原样留着；
 *   dead：飞书明确拒了（refresh_token 失效、设备码过期、用户拒绝……），reason 带原文。
 */
export const classifyTokenResponse = ({ status, text, networkError } = {}) => {
  if (networkError) return { kind: 'transient', reason: `网络：${networkError}` }
  const data = parseJson(text)
  if (!data) return { kind: 'transient', reason: `HTTP ${status} 不是 JSON（多半是限流页）` }
  const error = String(data.error || '')
  const code = Number(data.code || 0)
  if (!error && !code && data.access_token) return { kind: 'ok', data }
  if (error === 'authorization_pending') return { kind: 'pending' }
  if (error === 'slow_down') return { kind: 'slow_down' }
  const message = String(data.error_description || data.msg || data.message || error || `code ${code}`)
  if (status === 429 || status >= 500 || ['server_error', 'temporarily_unavailable'].includes(error) || RATE_LIMIT_RE.test(message)) return { kind: 'transient', reason: `HTTP ${status}：${message}` }
  return { kind: 'dead', reason: `HTTP ${status}：${message}${code ? `（code ${code}）` : ''}` }
}

/** 令牌接口返回 → 落盘的令牌记录（续期没回新 refresh_token 就沿用旧的）。 */
export const tokenRecordFrom = ({ data, now, previous = null, user = null }) => {
  const expiresIn = Number(data.expires_in) > 0 ? Number(data.expires_in) : 7200
  const refreshExpiresIn = Number(data.refresh_token_expires_in) > 0 ? Number(data.refresh_token_expires_in) : null
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || previous?.refreshToken || '',
    expiresAt: now + expiresIn * 1000,
    refreshExpiresAt: refreshExpiresIn ? now + refreshExpiresIn * 1000 : previous?.refreshExpiresAt || null,
    scope: data.scope || previous?.scope || '',
    openId: user?.openId ?? previous?.openId ?? null,
    name: user?.name ?? previous?.name ?? null,
    grantedAt: previous?.grantedAt || new Date(now).toISOString(),
    refreshedAt: new Date(now).toISOString(),
  }
}

export const fileTokenStore = (path) => ({
  read: () => {
    try {
      return parseJson(readFileSync(path, 'utf8'))
    } catch {
      return null
    }
  },
  write: (record) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(`${path}.tmp`, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
    renameSync(`${path}.tmp`, path)
  },
})

const defaultPost = async ({ url, headers = {}, body }) => {
  try {
    const response = await fetch(url, { method: body == null ? 'GET' : 'POST', headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    return { status: response.status, text: await response.text() }
  } catch (error) {
    return { networkError: error?.message || String(error) }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 令牌管家。appSecret 读不到时 enabled=false（引擎退回老路：lark-cli 自己管令牌）。
 * 依赖可注入：http（{url, headers, body} → {status, text} | {networkError}）、store、now、wait、log。
 */
export const createUserTokenManager = ({
  appId,
  appSecret,
  brand = 'lark',
  scopes = [],
  expectedOpenId = null,
  store,
  http = defaultPost,
  now = () => Date.now(),
  wait = sleep,
  log = console.log,
  onRefreshed = async () => {},
}) => {
  const hosts = oauthHosts(brand)
  let record = store.read()
  let failures = 0
  let nextAttemptAt = 0
  let refreshing = null
  const tag = '[lark-mail-relay] 邮箱令牌'

  const save = (next) => {
    record = next
    store.write(record)
  }
  const usable = (at = now()) => Boolean(record?.accessToken && !record.dead && record.expiresAt > at + 30_000)
  const env = () =>
    usable()
      ? { LARKSUITE_CLI_APP_ID: appId, LARKSUITE_CLI_APP_SECRET: appSecret, LARKSUITE_CLI_USER_ACCESS_TOKEN: record.accessToken, LARKSUITE_CLI_BRAND: brand }
      : null
  const tokenPost = (fields, json = false) =>
    http({
      url: `${hosts.accounts}/oauth/v3/token`,
      headers: { 'Content-Type': json ? 'application/json; charset=utf-8' : 'application/x-www-form-urlencoded' },
      body: json ? JSON.stringify(fields) : new URLSearchParams(fields).toString(),
    })
  const userInfo = async (accessToken) => {
    const result = await http({ url: `${hosts.open}/open-apis/authen/v1/user_info`, headers: { Authorization: `Bearer ${accessToken}` } })
    const data = parseJson(result.text || '')?.data
    return data?.open_id ? { openId: data.open_id, name: data.name || null } : null
  }

  // 续期一次。返回 'missing' | 'fresh' | 'backoff' | 'refreshed' | 'transient' | 'dead'。
  const refreshOnce = async ({ force = false } = {}) => {
    const at = now()
    if (!record?.refreshToken || record.dead) return 'missing'
    if (!force && record.expiresAt - at > USER_TOKEN_REFRESH_AHEAD_MS) return 'fresh'
    if (!force && at < nextAttemptAt) return 'backoff'
    const verdict = classifyTokenResponse(
      await tokenPost({ grant_type: 'refresh_token', refresh_token: record.refreshToken, client_id: appId, client_secret: appSecret }, true),
    )
    if (verdict.kind === 'ok') {
      save(tokenRecordFrom({ data: verdict.data, now: now(), previous: record }))
      failures = 0
      nextAttemptAt = 0
      log(`${tag}续期成功，有效到 ${new Date(record.expiresAt).toISOString()}`)
      await onRefreshed()
      return 'refreshed'
    }
    if (verdict.kind === 'dead') {
      save({ ...record, dead: { at: new Date(now()).toISOString(), reason: verdict.reason } })
      log(`${tag}续期被飞书拒了，等重新授权：${verdict.reason}`)
      return 'dead'
    }
    const delay = USER_TOKEN_RETRY_BACKOFF_MS[Math.min(failures, USER_TOKEN_RETRY_BACKOFF_MS.length - 1)]
    failures += 1
    nextAttemptAt = now() + delay
    log(`${tag}续期第 ${failures} 次没成（${verdict.reason}），令牌留着，${Math.round(delay / 1000)} 秒后再试`)
    return 'transient'
  }
  const refreshIfDue = (options) => {
    if (!refreshing) refreshing = refreshOnce(options).finally(() => (refreshing = null))
    return refreshing
  }

  // 设备码授权第一步：拿链接。限流就退避再要，最多 4 次；拿不到返回 null。
  const startLogin = async () => {
    const scope = scopes.includes('offline_access') ? scopes.join(' ') : [...scopes, 'offline_access'].join(' ')
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (attempt) await wait(LOGIN_RETRY_MS[attempt - 1])
      const result = await http({
        url: `${hosts.accounts}/oauth/v1/device_authorization`,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${Buffer.from(`${appId}:${appSecret}`).toString('base64')}` },
        body: new URLSearchParams({ client_id: appId, scope }).toString(),
      })
      const data = parseJson(result.text || '')
      if (data?.device_code && (data.verification_uri_complete || data.verification_uri)) {
        return { deviceCode: data.device_code, url: data.verification_uri_complete || data.verification_uri, expiresIn: Number(data.expires_in) || 600, interval: Number(data.interval) || 5 }
      }
      log(`${tag}拿授权链接没成（${result.networkError || `HTTP ${result.status}`}）${attempt < 3 ? '，再试' : ''}`)
    }
    return null
  }

  // 第二步：等人点同意。成功（且授权人对得上）落盘、回调 onRefreshed，返回 true；过期 / 拒绝 / 授权人不对返回 false。
  const waitLogin = async ({ deviceCode, expiresIn, interval = 5 }) => {
    const deadline = now() + expiresIn * 1000
    let pause = Math.max(1, interval)
    while (now() < deadline) {
      await wait(pause * 1000)
      const verdict = classifyTokenResponse(
        await tokenPost({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode, client_id: appId, client_secret: appSecret }),
      )
      if (verdict.kind === 'pending') continue
      if (verdict.kind === 'slow_down') {
        pause = Math.min(pause + 5, MAX_POLL_INTERVAL_S)
        continue
      }
      if (verdict.kind === 'transient') {
        pause = Math.min(pause + 1, MAX_POLL_INTERVAL_S)
        continue
      }
      if (verdict.kind === 'dead') {
        log(`${tag}授权没成：${verdict.reason}`)
        return false
      }
      const user = await userInfo(verdict.data.access_token)
      if (expectedOpenId && user && user.openId !== expectedOpenId) {
        log(`${tag}授权人不对：${user.name || ''}（${user.openId}），要邮箱主人 ${expectedOpenId}，不用这个令牌`)
        return false
      }
      save(tokenRecordFrom({ data: verdict.data, now: now(), user }))
      failures = 0
      nextAttemptAt = 0
      log(`${tag}已授权：${user?.name || '（没查到名字）'}，有效到 ${new Date(record.expiresAt).toISOString()}`)
      // 不调 onRefreshed：接上监听由 reauth 的 onRestored 做，免得重启两遍。
      return true
    }
    return false
  }

  return {
    enabled: true,
    usable,
    env,
    refreshIfDue,
    startLogin,
    waitLogin,
    state: () => ({
      hasToken: Boolean(record?.accessToken),
      usable: usable(),
      expiresAt: record?.expiresAt ? new Date(record.expiresAt).toISOString() : null,
      dead: record?.dead || null,
      failures,
    }),
  }
}

/** 引擎用的 lark-cli 包装：user 身份的调用换成自管令牌（env 凭证源）；没有可用令牌就不调，直接回一个「缺授权」结果走重新授权。 */
export const MISSING_TOKEN_RESULT = { code: 3, stdout: '', stderr: 'need_user_authorization：本机没有可用的邮箱令牌（mail-relay 自管令牌，等重新授权）' }
export const withUserToken = ({ run, manager }) => (args, options = {}) => {
  if (options.identity !== 'user') return run(args, options)
  const tokenEnv = manager.env()
  if (!tokenEnv) return Promise.resolve({ ...MISSING_TOKEN_RESULT })
  return run(args, { ...options, env: { ...(options.env || {}), ...tokenEnv } })
}

/** lark-cli 配置目录里的 config.json → { appId, brand, openId }（appId / 期望的授权人从这里取，不在 mail-relay 配置里再写一遍）。 */
export const readCliAppInfo = (cliConfigPath) => {
  const app = parseJson(readFileSync(cliConfigPath, 'utf8'))?.apps?.[0]
  if (!app?.appId) return null
  return { appId: app.appId, brand: app.brand || 'lark', openId: app.users?.[0]?.userOpenId || null }
}
