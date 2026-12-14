/**
 * 机器人令牌（tenant_access_token）自己铸、进程内复用（aven 12-08「查 429 的根因并修掉」）。
 *
 * 根因：lark-cli 的 bot 令牌只缓存在进程内存里（上游 larksuite/cli#2863；lark-bot 11-03 撞过同一个，见 lib/lark-tenant-token.mjs），
 * 转发程序每次 bot 身份调用都是一个新的 lark-cli 子进程，所以每次都先打一次令牌接口。审批群转发每 90 秒拉一次群（+chat-messages-list，
 * 还会逐条取消息），加上回分数、私信，令牌接口一小时被打上百次，飞书回 429「TAT endpoint rate limited」，拉群一阵一阵失败。
 *
 * 做法（照 lark-bot 那份精简，本包不依赖 lark-bot）：用 App Secret（和自管邮箱令牌同一个文件）直连令牌接口铸一枚，进程内缓存，
 * 剩余不足 10 分钟才续；bot 身份的调用注入 LARKSUITE_CLI_APP_ID + LARKSUITE_CLI_TENANT_ACCESS_TOKEN + LARKSUITE_CLI_BRAND，
 * lark-cli 直接用、不再自己铸（品牌必须一起注，不然 lark-cli 按默认 feishu 绕国内域名）。
 * 只按子进程注入、只注 bot 身份：这两个变量一设 lark-cli 进「strict mode bot」，user 身份会被拒。
 * 铸失败（429 / 网络）回落原样（lark-cli 自己铸），退避期内不再试；令牌无效（99991661 / 99991663）作废、换新重试一次。
 * 常驻进程只有一个（launchd 单实例），forward / grant 子命令各自铸一次，不需要跨进程缓存。
 */

export const TENANT_TOKEN_PATH = '/open-apis/auth/v3/tenant_access_token/internal'
// 飞书剩余 < 30 分钟才发新令牌，提前太多只会拿回同一枚。
export const TENANT_TOKEN_REFRESH_AHEAD_MS = 10 * 60_000
export const TENANT_TOKEN_DEFAULT_TTL_SEC = 7200
export const TENANT_MINT_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000]
export const TOKEN_INVALID_CODES = new Set([99991661, 99991663])
const REQUEST_TIMEOUT_MS = 20_000

const openHost = (brand) => (brand === 'feishu' ? 'https://open.feishu.cn' : 'https://open.larksuite.com')

const parseJson = (text) => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// lark-cli 失败信封在 stdout 或 stderr（1.0.98 起失败信封在 stderr）；取 error.code。
const errorCodeOf = (result) => {
  for (const text of [result?.stdout, result?.stderr]) {
    const start = String(text || '').indexOf('{')
    if (start < 0) continue
    const code = parseJson(String(text).slice(start))?.error?.code
    if (code !== undefined) return Number(code)
  }
  return null
}
export const isTokenInvalidResult = (result) => TOKEN_INVALID_CODES.has(errorCodeOf(result))

const defaultHttp = async ({ url, body }) => {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  return { status: response.status, text: await response.text() }
}

/**
 * 令牌提供者。acquire() → 注入用的 env，或 null（铸失败 / 退避中：调用方原样跑）。
 * http / now 可注入（单测）。
 */
export const createTenantTokenProvider = ({ appId, appSecret, brand = 'lark', http = defaultHttp, now = Date.now, log = console } = {}) => {
  let entry = null
  let failures = 0
  let retryAt = 0
  let minting = null
  const fresh = () => entry && entry.expiresAt - now() > TENANT_TOKEN_REFRESH_AHEAD_MS
  const mint = async () => {
    let status = 0
    let payload = null
    try {
      const response = await http({ url: `${openHost(brand)}${TENANT_TOKEN_PATH}`, body: JSON.stringify({ app_id: appId, app_secret: appSecret }) })
      status = response.status
      payload = parseJson(response.text)
    } catch (error) {
      payload = { msg: `网络：${error?.message || error}` }
    }
    const token = payload?.tenant_access_token
    if (status === 200 && payload?.code === 0 && typeof token === 'string' && token) {
      const expire = Number(payload.expire)
      entry = { token, expiresAt: now() + (expire > 0 ? expire : TENANT_TOKEN_DEFAULT_TTL_SEC) * 1000 }
      failures = 0
      retryAt = 0
      return entry
    }
    const wait = TENANT_MINT_BACKOFF_MS[Math.min(failures, TENANT_MINT_BACKOFF_MS.length - 1)]
    failures += 1
    retryAt = now() + wait
    log.error(`[lark-mail-relay] 铸机器人令牌没成（HTTP ${status || '-'}${payload ? ` code=${payload.code ?? '?'} ${payload.msg || ''}` : ' 不是 JSON'}），${wait / 1000} 秒内回落 lark-cli 自己铸`)
    return null
  }
  const acquire = async () => {
    if (!fresh()) {
      if (now() < retryAt) return entry && entry.expiresAt > now() ? envOf(entry) : null
      minting ||= mint().finally(() => {
        minting = null
      })
      await minting
    }
    return entry && entry.expiresAt > now() ? envOf(entry) : null
  }
  const envOf = ({ token }) => ({ LARKSUITE_CLI_APP_ID: appId, LARKSUITE_CLI_TENANT_ACCESS_TOKEN: token, LARKSUITE_CLI_BRAND: brand })
  return {
    acquire,
    // 只在缓存里还是这枚时作废（换过新的就不动）。
    invalidate: (token) => {
      if (entry?.token === token) entry = null
    },
    state: () => ({ hasToken: Boolean(entry), expiresAt: entry ? new Date(entry.expiresAt).toISOString() : null, failures }),
  }
}

/** lark-cli 包装：bot 身份（缺省）的调用递现成令牌；令牌无效作废换新重试一次；拿不到令牌原样跑。args 里自带 --as 的不注。 */
export const withTenantToken = ({ run, provider }) => async (args, options = {}) => {
  if ((options.identity && options.identity !== 'bot') || args.includes('--as')) return run(args, options)
  const injected = await provider.acquire()
  if (!injected) return run(args, options)
  const withEnv = (tokenEnv) => run(args, { ...options, env: { ...(options.env || {}), ...tokenEnv } })
  const result = await withEnv(injected)
  if (!isTokenInvalidResult(result)) return result
  provider.invalidate(injected.LARKSUITE_CLI_TENANT_ACCESS_TOKEN)
  const again = await provider.acquire()
  return again ? withEnv(again) : run(args, options)
}
