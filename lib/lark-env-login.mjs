/**
 * 测试号登录（tools/env-login.mjs）与造测试数据开关的配置口径。纯函数，不发请求、不读盘（读密码文件由调用方注入）。
 *
 * 为什么有它（b3 回放 ep-1024-9ebe13，aven 11-04）：代答 / 实测要登录态时，会话自己写脚本 import 业务仓的 pre-client、
 * 再 `process.env.PROBE_ALLOW_WRITE = "1"` 去发登录 POST，被 Claude Code 自动审批判成「Safety Bypass」拦下，几条复测都没测成；
 * pre-client 的 login() 登录失败还会自动注册（越界）。改成一个只登录的固定工具：账号从配置读，密码不打印，token 存盘打码。
 *
 * 配置（runtime/lark-bot.local.json 顶层；不放 verify 下：verify 配了就等于开页面工具）：
 *   testAccounts: { <环境>: { mail, uid?, passwordFile? | passwordEnv?, apiBase?, loginModule? | request? } }
 *     loginModule：导出 async login({ base, env, mail, password, consumerRoot, fresh }) → { token, tokens?, slots?, uid?, note? }，只许登录、不许注册；
 *       fresh = env-login --fresh（模块自己也复用登录态的，如 acme-c，要据此重登）；C 端（dev / test）用 tools/login-modules/acme-c.mjs，mail 填 accounts.json 的 <环境>.bot.account。
 *       tokens：同一测试号在本环境另一套登录拿到的具名凭证（{ partnerim_token, portal_token … }，b4 ep-1014-d74f19：live 登录只给 live token，
 *       合作方IM要的 partnerim_token 是 portal 登录签发的，会话只能用工具、拿不到就答「测不了」）；工具存盘、`--token <名>` 取，同样不打印。
 *       password 没配时传 null，模块可用业务仓自己的测试密码缺省（如 livesite pre-client）。
 *     request：{ path, method = 'POST', body: { 字段: '{mail}' | '{password}' | 常量 }, form = false, tokenPath = 'data.token', uidPath? }
 *   testData: { envs: ['pre'], account? }：对方原话明确要造测试数据时，这些环境放开用测试号建测试内容（lib/lark-egress-policy）；
 *     account = testAccounts 的键，缺省同环境名。不配 = 一律不造。
 */

import { createHash } from 'node:crypto'

export const ENV_LOGIN_FRESH_MS = 20 * 60_000

const isObject = (value) => value != null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== ''

export const validateTestAccess = (config = {}) => {
  const errors = []
  const accounts = config.testAccounts
  if (accounts != null && !isObject(accounts)) errors.push('testAccounts 必须是对象 { <环境>: { mail, passwordFile | passwordEnv, loginModule | request } }')
  for (const [env, account] of Object.entries(isObject(accounts) ? accounts : {})) {
    const at = `testAccounts.${env}`
    if (!isObject(account)) { errors.push(`${at} 必须是对象`); continue }
    if (!nonEmpty(account.mail)) errors.push(`${at}.mail 必填（测试号登录名）`)
    if (!nonEmpty(account.loginModule) && !isObject(account.request)) errors.push(`${at} 要配 loginModule（登录模块路径）或 request（登录请求）`)
    if (isObject(account.request) && !nonEmpty(account.request.path)) errors.push(`${at}.request.path 必填`)
    if (isObject(account.request) && !nonEmpty(account.passwordFile) && !nonEmpty(account.passwordEnv)) errors.push(`${at} 用 request 登录要配 passwordFile 或 passwordEnv`)
    for (const key of ['passwordFile', 'passwordEnv', 'apiBase']) if (account[key] != null && !nonEmpty(account[key])) errors.push(`${at}.${key} 必须是非空字符串`)
    // sites：这个测试号还管哪些站点（页面工具 --login 按被查站点的主机挑登录模块；后台 cmsadmin. / futuresadmin. 共用一个号）。
    if (account.sites != null && !(Array.isArray(account.sites) && account.sites.every((site) => nonEmpty(site) && /^https?:\/\//.test(site)))) errors.push(`${at}.sites 必须是站点地址数组（http(s)://…）`)
  }
  const testData = config.testData
  if (testData != null) {
    if (!isObject(testData) || !Array.isArray(testData.envs) || !testData.envs.every(nonEmpty)) errors.push('testData 必须是对象 { envs: ["pre"], account? }')
    else {
      for (const env of testData.envs) {
        if (!config.envSites?.[env]) errors.push(`testData.envs 的 ${env} 不在 envSites 里`)
        if (!config.testAccounts?.[testData.account || env]) errors.push(`testData 要用的测试号 testAccounts.${testData.account || env} 没配`)
      }
    }
  }
  return errors
}

// { env, base, account } 或 { error }：base = account.apiBase || envSites[env]。
// login：对方在消息里给的账号（tools/env-login --account，密码走 ENV_LOGIN_PASSWORD）——登录方式照本环境配的测试号，本环境没配就借第一个配了的
//（同一套站点的登录模块按 base 打），apiBase / uid / 密码配置不带过去（b4 ep-1023-9f0fd7 f09ac193、ep-1030-167d28 c13d396a：给了账号，会话自己写
// 登录脚本，不签名被 pre 网关 407、登 online 被自动审批拦）。
export const resolveTestAccount = (config = {}, env, { login = null } = {}) => {
  const configured = Object.keys(config.testAccounts || {})
  if (!nonEmpty(env)) return { error: `要指定环境：--env <${configured.join(' / ') || '环境'}>` }
  const own = config.testAccounts?.[env]
  const template = isObject(own) ? own : nonEmpty(login) ? Object.values(config.testAccounts || {}).find(isObject) : null
  if (!isObject(template)) return { error: `${env} 没有配测试号（runtime/lark-bot.local.json 的 testAccounts.${env}；已配：${configured.join(' / ') || '无'}）：登录不了就在结论里写明缺测试号、找谁要，不注册新号` }
  const account = nonEmpty(login)
    ? Object.fromEntries(Object.entries({ ...template, mail: login.trim(), passwordEnv: 'ENV_LOGIN_PASSWORD' }).filter(([key]) => !['uid', 'passwordFile', ...(template === own ? [] : ['apiBase'])].includes(key)))
    : template
  const base = String(account.apiBase || config.envSites?.[env] || '').replace(/\/+$/, '')
  if (!base) return { error: `${env} 没有站点地址（envSites.${env}）` }
  return { env, base, account }
}

// 登录态存哪个文件：配置的测试号 <环境>.json；消息里给的账号另存 <环境>--<登录名摘要>.json，不顶掉测试号的。
export const sessionFileName = (env, login = null) => (nonEmpty(login) ? `${env}--${createHash('sha256').update(login.trim()).digest('hex').slice(0, 10)}.json` : `${env}.json`)

// 登录态要不要在 env-login 这边再存一份（runtime/lark-env-login/<环境>.json）。登录模块自己管会话文件的（导出 sessionReuse = 'module'：
// 后台，bot 和 PTC 共用 PTC 的 sessions/<环境>-admin.json、每次先探活）不存：原来每登一次都把 token 再写一份到这边，这份没人读
//（env-login 对这类模块本来就不复用它），只是 PTC 那份的镜像，两处各有一个 token、过期了也不同步（aven 11-28，PTC v1.14 O4：登录只留一份）。
export const storesOwnSession = (loginMod) => loginMod?.sessionReuse !== 'module'
// 摘要里告诉会话「登录态文件在哪」：这边存的给这边的路径；模块自己管的给模块报的那份（没报就不提）。
export const sessionFileShown = ({ outPath, loginMod, result = null }) => (storesOwnSession(loginMod) ? outPath : result?.sessionFile || null)

// C 端登录模块（tools/login-modules/acme-c.mjs）另存一份 selftest --session 认的会话文件 { env, accessToken, uid, deviceId }（0600），
// 与 env-login 的 <环境>.json 同目录：bot 专用号 <环境>.c-session.json，消息里给的账号 <环境>--<摘要>.c-session.json。设备号也从这里复用。
export const cSessionFileName = (env, login = null) => sessionFileName(env, login).replace(/\.json$/, '.c-session.json')
// 配了 C 端登录模块的环境（testAccounts.<环境>.loginModule 指向 acme-c.mjs）：有它们才给「部署后实测」流程、放行 selftest。
export const cSiteLoginEnvsOf = (testAccounts = null) => Object.entries(isObject(testAccounts) ? testAccounts : {})
  .filter(([, account]) => /(?:^|\/)acme-c\.mjs$/.test(String(account?.loginModule || ''))).map(([env]) => env)

// 密码：passwordEnv（进程环境变量名）> passwordFile（读第一行）> null（交给登录模块的缺省）。readFile 由调用方注入。
export const readTestPassword = (account, { env = process.env, readFile } = {}) => {
  if (nonEmpty(account?.passwordEnv) && nonEmpty(env[account.passwordEnv])) return env[account.passwordEnv]
  if (nonEmpty(account?.passwordFile) && readFile) {
    const text = String(readFile(account.passwordFile) || '').split('\n')[0].trim()
    if (text) return text
  }
  return null
}

export const pickPath = (value, path) => String(path || '').split('.').filter(Boolean).reduce((node, key) => (node == null ? undefined : node[key]), value)

// request 登录的请求体：'{mail}' / '{password}' 换成真值（只认整值，不做字符串内插）。
export const buildLoginRequest = ({ base, request, mail, password }) => {
  const fill = (value) => (value === '{mail}' ? mail : value === '{password}' ? password : value)
  const body = Object.fromEntries(Object.entries(request.body || { mail: '{mail}', password: '{password}' }).map(([key, value]) => [key, fill(value)]))
  const form = request.form === true
  return {
    url: `${base}${request.path.startsWith('/') ? '' : '/'}${request.path}`,
    method: String(request.method || 'POST').toUpperCase(),
    headers: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', ...(request.headers || {}) },
    body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
  }
}

export const maskToken = (token) => {
  const text = String(token || '')
  return text.length <= 8 ? '****' : `${text.slice(0, 4)}…${text.slice(-2)}（${text.length} 位）`
}
// 报错 / 输出里出现的 token、密码一律换掉（模块抛的错可能带原文）。
export const redactSecrets = (text, secrets = []) => secrets.filter((s) => nonEmpty(s) && s.length >= 4).reduce((out, s) => out.split(s).join('****'), String(text ?? ''))

// 模块返回的具名凭证：只收名字像标识符、值是非空字符串的（名字进提示 / 输出，值不进）。
const TOKEN_NAME_RE = /^[A-Za-z][\w.-]{0,39}$/
export const namedTokensOf = (result) => Object.fromEntries(Object.entries(isObject(result?.tokens) ? result.tokens : {})
  .filter(([name, value]) => TOKEN_NAME_RE.test(name) && nonEmpty(value)))
// --token [名]：不带名取主 token；带名取 tokens 里的；{ token } 或 { error }（列出有哪些名字）。
export const pickSessionToken = (session, name = null) => {
  if (!name) return session?.token ? { token: session.token } : { error: '这次登录没有 token（登录态在 localStorage 槽位里，见登录态文件）' }
  const value = session?.tokens?.[name]
  if (nonEmpty(value)) return { token: value }
  const names = Object.keys(session?.tokens || {})
  return { error: `这次登录没有 ${name}（${names.length ? `有：${names.join(' / ')}` : '只有主 token'}）：登录模块拿不到就在结论里写明缺这个凭证、找谁要，不注册、不换别的号` }
}

// --curl <curl 参数…>：参数里的占位换成存盘登录态的凭证——`__TOKEN__` 主 token，`__TOKEN:<名>__` 具名凭证（摘要里列的）。
// 会话不用再写 `TOKEN=$(… --token)`：命令替换过不了只读会话的权限检查（11-10 ~ 11-13 被拒 13 次，E3），token 也不用进变量。
// 占位不带花括号 / $（那些写法同样会被权限检查拦）。{ args } 或 { error }（缺哪个凭证）。纯函数。
const CURL_TOKEN_RE = /__TOKEN(?::([A-Za-z][\w.-]{0,39}))?__/g
export const fillCurlTokens = (args, session) => {
  let error = null
  const filled = (args || []).map((arg) => String(arg).replace(CURL_TOKEN_RE, (_all, name) => {
    const picked = pickSessionToken(session, name || null)
    error ||= picked.error || null
    return picked.token || ''
  }))
  return error ? { error } : { args: filled }
}
// curl 的输出里出现凭证原文（-v 打印请求头、接口把 token 回显）就打码；按字节处理，下载的二进制不被改坏。
export const redactBytes = (buffer, secrets = []) => Buffer.from(redactSecrets(Buffer.from(buffer || '').toString('latin1'), secrets), 'latin1')

// 存盘的登录态还新鲜（同环境、同账号、ENV_LOGIN_FRESH_MS 内）就复用，免得每个命令都重登一次。
export const freshLogin = (saved, { env, mail, now = Date.now() }) => (
  saved?.env === env && saved?.mail === mail && saved?.token && now - Date.parse(saved.at || '') < ENV_LOGIN_FRESH_MS ? saved : null
)
