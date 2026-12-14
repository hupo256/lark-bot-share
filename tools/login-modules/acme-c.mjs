/**
 * Acme C 端（用户站）接口登录：只认 dev / test（aven 11-11「已经发布到 dev/test 了，全量测试下」要能打开登录态页面）。
 * 同时满足两个调用契约：
 *   tools/env-login.mjs  login({ base, env, mail, password, consumerRoot, fresh }) → { token, tokens, uid, slots, note }
 *   tools/verify-page.mjs login({ base })                                         → { slots, uid, note }（环境按 base 的主机认）
 * 登录链路（getValidateSwitch → login_in → confirm_login、密码加密、localStorage 槽位）全在 prd-to-commit 的共享库
 * scripts/lib/acme-c-login.mjs（lib/lark-paths P2C_C_LOGIN_LIB），这里只管：认环境、取账号、复用会话 / 设备号、落盘、报人话。
 *
 * 账号：~/.config/prd-to-commit/accounts.json 的 <环境>.bot = { account, password, countryCode? }——bot 专用号。
 *   同一个号再登一次会把别处的登录态踢掉，所以绝不借本机自测号（<环境>.account），两者相同也拒绝。
 *   对方在消息里给了账号（env-login --account … --password …）就用对方的，会话另存一份，不顶掉 bot 号的。
 * 会话：runtime/lark-env-login/<环境>.c-session.json（0600，{ env, accessToken, uid, deviceId, account, savedAt }），
 *   就是 selftest.mjs --deployed --session 要的格式；设备号一直复用（后端按设备风控，新设备号会被要求邮箱 / 短信二次验证）；
 *   20 分钟内复用登录态（env-login 与 verify-page 各登各的会互相踢），--fresh 才重登。
 * online 永不自动登录（pre 11-25 起同 dev / test）；登录校验开关（validateSwitch）不是 0 就报「<环境> 登录校验开关被改回 1，自动登录不了」，不去过滑块。
 * 只登录：不注册、不改数据。密码 / token 不打印、不进 note。
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { ENV_LOGIN_FRESH_MS, cSessionFileName, redactSecrets } from '../../lib/lark-env-login.mjs'
import { ptcEnvHostsOf, readPtcSites } from '../../lib/lark-env-sites.mjs'
import { P2C_C_LOGIN_LIB, P2C_SESSION_STORE_LIB, consumerRoot as defaultConsumerRoot, importShared, larkEnvLoginDir, p2cAccountsPath } from '../../lib/lark-paths.mjs'

// 能自动登录的环境 → 站点主域（www. / webapi. 等子域都算）：只认 PTC browser-sites.json 的 _envHosts（lib/lark-env-sites，现在是 dev / test / pre）。
// online 永不登记在那边；pre 11-25 加进来（aven：独立预发库，能自动的尽量实测）——同一套「登录校验开关关着才登」：pre 开关开着就照常报出来、不去过滑块，走人工导入登录态。
export const C_SITE_ENVS = Object.freeze(ptcEnvHostsOf(readPtcSites()))

// 给 verify-page 的识别提示（配置 verify.appHosts / loginProbePath 没写时用）：webapi.<主域> 算我方接口；
// user_info_v1 业务码 "0" = 登录态真生效了。不配 verify 也能 check --base <dev / test 站点> --login。
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export const verifyHints = Object.freeze({
  appHosts: `^webapi\\.(${Object.values(C_SITE_ENVS).map(escapeRe).join('|')})$`,
  loginProbePath: '/fe-ex-api/common/user_info_v1$',
})

export const cEnvOfBase = (base) => {
  let host
  try {
    host = new URL(String(base)).hostname.toLowerCase()
  } catch {
    return null
  }
  return Object.entries(C_SITE_ENVS).find(([, domain]) => host === domain || host.endsWith(`.${domain}`))?.[0] || null
}

const nonEmpty = (value) => typeof value === 'string' && value.trim() !== ''
const readJson = (readFile, path) => {
  try {
    return JSON.parse(readFile(path))
  } catch {
    return null
  }
}
const writeSession = (path, session) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
}
const loadSharedLib = async () => importShared(P2C_C_LOGIN_LIB)
// 共享库的失败码 / 说明里认出「登录校验开关」（validateSwitch ≠ 0）。
const isValidateSwitchFailure = (result) => /validate/i.test(`${result?.code ?? ''} ${result?.note ?? ''}`)

// deps（测试注入）：fetchImpl / readFile / writeFile / cLogin（共享库模块对象）/ sessionDir / now。登不上返回 { note }（不抛，调用方照 note 报）。
export const login = async ({
  base, env = null, mail = null, password = null, consumerRoot = defaultConsumerRoot, fresh = false,
  fetchImpl = fetch, readFile = (path) => readFileSync(path, 'utf8'), writeFile = writeSession, cLogin = null, sessionDir = larkEnvLoginDir, now = Date.now,
  // 读、判、登、写整段在会话文件的锁里（PTC lib/session-store，aven 11-26 pr-02374-cc 验收）：bot 几个任务同时登 bot 号只登一次，不互相踢。注入了假读写（单测）不碰真锁。
  lock = null,
} = {}) => {
  const siteEnv = cEnvOfBase(base)
  if (!siteEnv) return { note: `C 端自动登录只认 ${Object.entries(C_SITE_ENVS).map(([name, domain]) => `${name}（${domain}）`).join(' / ') || '（PTC browser-sites.json 读不到，没有环境）'}，${base || '(没给站点)'} 不登：online 永不自动登录，本地 dev 服务的登录也没接；结论里写明这部分没登录、测不了` }
  if (nonEmpty(env) && env !== siteEnv) return { note: `testAccounts.${env} 的站点是 ${siteEnv} 的（${base}），环境对不上，先对齐配置` }

  const accounts = readJson(readFile, p2cAccountsPath)
  const bot = accounts?.[siteEnv]?.bot || null
  const explicit = nonEmpty(password) && nonEmpty(mail) && mail !== bot?.account
  let creds
  if (explicit) {
    creds = { account: mail.trim(), password, countryCode: null }
  } else {
    if (!nonEmpty(bot?.account) || !nonEmpty(bot?.password)) return { note: `${p2cAccountsPath} 的 ${siteEnv}.bot 没配（bot 专用的 C 端测试号 { account, password, countryCode? }）：不借本机自测号（同号登录会把它踢下线），结论里写明 ${siteEnv} 还没有 bot 测试号、要登录的部分没测` }
    if (nonEmpty(mail) && mail !== bot.account) return { note: `testAccounts.${env || siteEnv}.mail 和 ${p2cAccountsPath} 的 ${siteEnv}.bot.account 对不上，先对齐配置` }
    if (bot.account === accounts?.[siteEnv]?.account) return { note: `${siteEnv}.bot 和本机自测号是同一个账号：bot 一登就会把本机自测踢下线，不登；给 bot 单独注册一个号` }
    creds = { account: bot.account, password: bot.password, countryCode: bot.countryCode ?? null }
  }
  const sessionPath = join(sessionDir, cSessionFileName(siteEnv, explicit ? creds.account : null))
  const secrets = [creds.password]

  let lib = cLogin
  if (!lib) {
    try {
      lib = await loadSharedLib()
    } catch (error) {
      return { note: `C 端共享登录库 ${P2C_C_LOGIN_LIB} 加载不了（${String(error?.message || error).slice(0, 80)}）：结论里写明登录工具没就位、要登录的部分没测` }
    }
  }
  const who = explicit ? '对方给的账号' : 'bot 专用测试号'
  const done = (session, reused) => ({
    token: session.accessToken,
    tokens: { accessToken: session.accessToken },
    uid: session.uid || null,
    slots: lib.cSiteSlots({ env: siteEnv, accessToken: session.accessToken, uid: session.uid, deviceId: session.deviceId, deployed: true }),
    note: `C 端 ${siteEnv} 已登录${who}${reused ? '（复用 20 分钟内的登录态）' : ''}，会话文件 ${sessionPath}，是调接口 / 看页面用的。跑浏览器自测（selftest）不用带它：自测用自测专用号，登录自己管。同号再登会把这份登录态踢掉：20 分钟内都复用它，不自己另写登录。`,
  })

  const withLock = lock || (writeFile === writeSession ? (await importShared(P2C_SESSION_STORE_LIB).catch(() => null))?.withFileLock : null) || ((_file, fn) => fn())
  return withLock(`${sessionPath}.lock`, async () => {
    const saved = readJson(readFile, sessionPath)
    const sameAccount = saved?.account === creds.account
    // --fresh 但别人 1 分钟内刚换过（拿锁时重读到的）：直接用，不连环重登
    const justRefreshed = fresh && sameAccount && saved?.env === siteEnv && nonEmpty(saved?.accessToken) && (() => { const age = now() - Date.parse(saved.savedAt || ''); return age >= 0 && age < 60_000 })() && !saved?.imported
    if (justRefreshed) return done(saved, true)
    if (!fresh && sameAccount && saved?.env === siteEnv && nonEmpty(saved.accessToken) && nonEmpty(saved.deviceId) && now() - Date.parse(saved.savedAt || '') < ENV_LOGIN_FRESH_MS) return done(saved, true)

    const deviceId = (sameAccount && nonEmpty(saved?.deviceId) && saved.deviceId) || lib.newDeviceId()
    let result
    try {
      result = await lib.loginC({ env: siteEnv, account: creds.account, password: creds.password, countryCode: creds.countryCode, deviceId, repoRoot: consumerRoot, fetchImpl })
    } catch (error) {
      return { note: redactSecrets(`C 端 ${siteEnv} 登录出错：${String(error?.message || error).slice(0, 200)}`, secrets) }
    }
    if (!result?.ok || !nonEmpty(result.accessToken)) {
      // 过不了极验（pre，aven 11-25）：有人工导入的登录态（env-login --import）就用它；失效了由调用方的请求报出来，私信里让人重新导入
      if (isValidateSwitchFailure(result) && saved?.imported && sameAccount && saved?.env === siteEnv && nonEmpty(saved.accessToken)) {
        return { ...done(saved, true), note: `C 端 ${siteEnv} 过不了极验，用人工导入的登录态（导入于 ${saved.savedAt}）；页面里显示没登录就是过期了，请 aven 重新导入：Chrome 登录 ${base} 后 Console 跑 copy(JSON.stringify({ origin: location.origin, ls: { ...localStorage } }))，再跑 node tools/env-login.mjs --env ${env || siteEnv} --import` }
      }
      if (isValidateSwitchFailure(result)) return { note: redactSecrets(`${siteEnv} 登录校验开关被改回 1，自动登录不了（${result?.note || result?.code}）：不去过滑块 / 验证码，结论里照这句报，请管理员把该环境现货后台 KV login_all_validate_switch 改回 0 并发布`, secrets) }
      return { note: redactSecrets(`C 端 ${siteEnv} ${who}没登上：${[result?.code, result?.note].filter((v) => v != null && v !== '').join(' ') || '登录接口没返回 token'}。不注册新号、不换别的号`, secrets) }
    }
    const session = { env: siteEnv, accessToken: result.accessToken, uid: result.uid != null ? String(result.uid) : '', deviceId: result.deviceId || deviceId, account: creds.account, savedAt: new Date(now()).toISOString() }
    try {
      writeFile(sessionPath, session)
    } catch (error) {
      return { ...done(session, false), note: `C 端 ${siteEnv} 已登录，但会话文件 ${sessionPath} 写不进去（${String(error?.message || error).slice(0, 80)}）：selftest --session 用不了，只能用页面工具` }
    }
    return done(session, false)
  })
}
