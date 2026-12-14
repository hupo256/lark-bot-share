#!/usr/bin/env node
/**
 * 用配置的测试号登录环境，拿登录态（只登录：不注册、不发注册码、不改数据）。给 worker 里的 AI 在代答 / 实测 / 自测时用，也可以手动跑。
 *
 * 用法：node tools/env-login.mjs --env pre [--account <登录名>] [--token [名]] [--fresh] [--curl <curl 参数…>]
 *   --account <登录名> --password <密码>：对方在消息里给的账号（邮箱 / 手机号；密码也可放环境变量 ENV_LOGIN_PASSWORD）。
 *     登录方式照本环境配的测试号（没配就借已配的那套），只登录不注册；密码不打印，登录态另存，取 token 带同样的 --account（不用再给密码）。
 *   默认：登录（20 分钟内登过就复用），登录态写 runtime/lark-env-login/<环境>.json（0600：token / 具名凭证 / localStorage 槽位 / uid），只打印打码摘要。
 *     后台（<环境>-admin，登录模块自己管会话文件）不在这边存：会话只有 PTC 的 ~/.config/prd-to-commit/sessions/<环境>-admin.json 一份，每次由模块探活后复用 / 重登。
 *   --curl <curl 参数…>：带登录态发请求（bot 会话里用这个）：后面全是 curl 的参数，其中 `__TOKEN__` 换成主 token、`__TOKEN:<名>__` 换成具名凭证
 *     （摘要里列的，如 partnerim_token），例：node tools/env-login.mjs --env dev-admin --curl -sS 'https://…/list' -H 'CSRFToken: __TOKEN__'。
 *     只打印 curl 的输出（可以接 `| jq`），输出里出现凭证原文会打码。经 curl 壳发（tools/egress-guard/curl-guard.mjs）：范围 / 方法和会话里直接写 curl 同一口径；
 *     只在挂了出网核对的会话里可用——没挂的会话白名单本来就不放 curl，不从这里开口子。
 *     为什么不用 TOKEN=$(…)：命令替换 / 变量过不了只读会话的权限检查，被拒一次白走一轮（11-10 ~ 11-13 被拒 13 次）。
 *   --token：只打印 token 原文一行（手动排查用：TOKEN=$(node tools/env-login.mjs --env pre --token)）；--token <名> 取具名凭证。
 *   --fresh：不复用，重登一次。
 * 账号与登录方式：runtime/lark-bot.local.json 的 testAccounts.<环境>（口径见 lib/lark-env-login.mjs）。密码永不打印。
 * 出网：代答 / 实测会话里照样过出网核对（tools/egress-guard/preload.mjs 认出本工具后只多放登录 POST；注册路径一律拦）。
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { EGRESS_GUARD_ENV } from '../lib/lark-egress-policy.mjs'
import { cSessionFileName, buildLoginRequest, fillCurlTokens, freshLogin, maskToken, namedTokensOf, pickPath, pickSessionToken, readTestPassword, redactBytes, redactSecrets, resolveTestAccount, sessionFileName, sessionFileShown, storesOwnSession } from '../lib/lark-env-login.mjs'
import { withPtcEnvs } from '../lib/lark-env-sites.mjs'
import { EGRESS_CURL_GUARD, consumerRoot, larkBotRoot, larkEnvLoginDir, larkLocalConfigPath } from '../lib/lark-paths.mjs'

// --curl 之后全是 curl 的参数，不当本工具的选项认。
const rawArgs = process.argv.slice(2)
const curlAt = rawArgs.indexOf('--curl')
const args = curlAt >= 0 ? rawArgs.slice(0, curlAt) : rawArgs
const curlArgs = curlAt >= 0 ? rawArgs.slice(curlAt + 1) : null
const valueOf = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null }
const tokenOnly = args.includes('--token')
// --token 后面跟的不是选项就是凭证名（不当环境认）
const tokenName = tokenOnly && valueOf('--token') && !valueOf('--token').startsWith('--') ? valueOf('--token') : null
const login = valueOf('--account')
if (valueOf('--password') && !process.env.ENV_LOGIN_PASSWORD) process.env.ENV_LOGIN_PASSWORD = valueOf('--password')
const env = valueOf('--env') || args.find((arg, i) => !arg.startsWith('--') && !['--env', '--account', '--password'].includes(args[i - 1]) && !(args[i - 1] === '--token' && arg === tokenName)) || null
const say = (line) => (tokenOnly ? process.stderr : process.stdout).write(`${line}\n`)
const fail = (line) => { process.stderr.write(`[env-login] ${line}\n`); process.exit(1) }
const expand = (path) => (path.startsWith('~/') ? join(homedir(), path.slice(2)) : isAbsolute(path) ? path : resolve(larkBotRoot, path))

let config = {}
try { config = JSON.parse(readFileSync(larkLocalConfigPath, 'utf8')) } catch { config = {} }
// 站点地址取 PTC browser-sites.json，运行配置只补 PTC 没有的（lib/lark-env-sites）
config = withPtcEnvs(config)
const target = resolveTestAccount(config, env, { login })
if (target.error) fail(target.error)
const { base, account } = target
const outPath = join(larkEnvLoginDir, sessionFileName(env, login))

// --import（aven 11-25：pre 过不了极验）：剪贴板是在已部署 C 端站点登录后 copy(JSON.stringify({ origin: location.origin, ls: { ...localStorage } })) 的结果，
// 写成这个测试号的 C 端会话（imported: true，登录模块在登不上时用它）。不打印任何值。
if (args.includes('--import')) {
  let payload = null
  try { payload = JSON.parse(spawnSync('pbpaste', { encoding: 'utf8' }).stdout || '') } catch { payload = null }
  if (!payload?.ls) fail('剪贴板不是 copy(JSON.stringify({ origin: location.origin, ls: { ...localStorage } })) 的结果')
  if (payload.origin !== new URL(base).origin) fail(`剪贴板来自 ${payload.origin}，不是 ${new URL(base).origin}`)
  const read = (key) => { try { return JSON.parse(payload.ls[key]) } catch { return payload.ls[key] ?? null } }
  if (!read('accessToken')) fail('localStorage 里没有 accessToken：先在这个页面登录再复制')
  const cPath = join(larkEnvLoginDir, cSessionFileName(env))
  mkdirSync(larkEnvLoginDir, { recursive: true })
  writeFileSync(cPath, `${JSON.stringify({ env, accessToken: read('accessToken'), uid: read('uid') != null ? String(read('uid')) : '', deviceId: read('deviceId') || '', account: account.mail, savedAt: new Date().toISOString(), imported: true }, null, 2)}\n`, { mode: 0o600 })
  chmodSync(cPath, 0o600)
  say(`[env-login] 已导入 ${env} 的 C 端登录态（${account.mail}，${cPath}）`)
  process.exit(0)
}

let saved = null
try { saved = JSON.parse(readFileSync(outPath, 'utf8')) } catch { saved = null }
// 登录模块导出 sessionReuse = 'module' 的（后台：同号再登会踢掉旧 token）不用这里的 20 分钟复用，每次交给模块探活后决定复用还是重登。
const loginMod = account.loginModule ? await import(pathToFileURL(expand(account.loginModule)).href) : null
let session = args.includes('--fresh') || !storesOwnSession(loginMod) ? null : freshLogin(saved, { env, mail: account.mail })
// 摘要里报的登录态文件：这边存的是 outPath；登录模块自己管会话文件的（后台）报模块那份，这边不另存
let shownFile = sessionFileShown({ outPath, loginMod })

if (!session) {
  if (login && !process.env.ENV_LOGIN_PASSWORD) fail(`--account ${login} 没给密码：加 --password <对方给的密码>（不打印），或先用同一账号登过（20 分钟内复用）`)
  const password = readTestPassword(account, { readFile: (path) => readFileSync(expand(path), 'utf8') })
  const secrets = [password]
  try {
    let result
    if (account.loginModule) {
      const mod = loginMod
      if (typeof mod.login !== 'function') fail(`${account.loginModule} 没有导出 login()`)
      result = await mod.login({ base, env, mail: account.mail, password, consumerRoot, fresh: args.includes('--fresh') })
    } else {
      const request = buildLoginRequest({ base, request: account.request, mail: account.mail, password })
      const response = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body, signal: AbortSignal.timeout(15_000) })
      const json = await response.json().catch(() => null)
      result = { token: pickPath(json, account.request.tokenPath || 'data.token'), uid: account.request.uidPath ? pickPath(json, account.request.uidPath) : null, note: json && !pickPath(json, account.request.tokenPath || 'data.token') ? `HTTP ${response.status} ${String(json.msg ?? json.message ?? '').slice(0, 80)}` : null }
    }
    const tokens = namedTokensOf(result)
    secrets.push(result?.token, ...Object.values(tokens))
    if (!result?.token && !Object.keys(result?.slots || {}).length) fail(redactSecrets(`${env} 测试号 ${account.mail} 没登上${result?.note ? `：${result.note}` : ''}。不注册新号、不换别的号；在结论里写明登录失败和返回信息`, secrets))
    session = { env, base, mail: account.mail, uid: result.uid ?? account.uid ?? null, token: result.token || null, tokens, slots: result.slots || {}, note: result.note || null, at: new Date().toISOString() }
    shownFile = sessionFileShown({ outPath, loginMod, result })
    if (storesOwnSession(loginMod)) {
      mkdirSync(larkEnvLoginDir, { recursive: true, mode: 0o700 })
      writeFileSync(outPath, JSON.stringify(session, null, 2), { mode: 0o600 })
      chmodSync(outPath, 0o600)
    }
  } catch (error) {
    fail(redactSecrets(`${env} 登录出错：${String(error?.message || error).slice(0, 200)}`, secrets))
  }
}

if (curlArgs) {
  if (!process.env[EGRESS_GUARD_ENV]) fail('--curl 只在 bot 的代答 / 实测会话里用（出网核对挂着才发）；手动要 token 用 --token')
  if (!curlArgs.length) fail('--curl 后面接 curl 的参数（地址、-H 头…），凭证位置写 __TOKEN__')
  const filled = fillCurlTokens(curlArgs, session)
  if (filled.error) fail(filled.error)
  const run = spawnSync(process.execPath, [EGRESS_CURL_GUARD, ...filled.args], { stdio: ['inherit', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 })
  const secrets = [session.token, ...Object.values(session.tokens || {})]
  process.stdout.write(redactBytes(run.stdout, secrets))
  process.stderr.write(redactBytes(run.stderr, secrets))
  if (run.error) process.stderr.write(`[env-login] curl 没跑起来：${String(run.error.message || run.error).slice(0, 160)}\n`)
  process.exitCode = run.status ?? 1
} else if (tokenOnly) {
  const picked = pickSessionToken(session, tokenName)
  if (picked.error) fail(picked.error)
  process.stdout.write(`${picked.token}\n`)
} else {
  const named = Object.entries(session.tokens || {})
  say(`已登录 ${env} 测试号 ${session.mail}${session.uid != null ? `（uid ${session.uid}）` : ''}${session === saved ? '（复用 20 分钟内的登录态）' : ''}：token ${session.token ? maskToken(session.token) : '无'}${named.length ? `；另有凭证 ${named.map(([name, value]) => `${name} ${maskToken(value)}`).join('、')}` : ''}${Object.keys(session.slots || {}).length ? `，localStorage 槽位 ${Object.keys(session.slots).join(' / ')}` : ''}。`)
  say(`${shownFile ? `登录态文件：${shownFile}（0600）。` : ''}带登录态发请求：node ${join(larkBotRoot, 'tools', 'env-login.mjs')} --env ${env}${login ? ` --account ${login}` : ''} --curl <curl 参数>，参数里写 __TOKEN__${named.length ? `（别的凭证 ${named.map(([name]) => `__TOKEN:${name}__`).join(' / ')}）` : ''}，工具换成真值、不打印；不要用 $(…) / 变量取 token（会被权限拦下）。`)
  if (session.note) say(session.note)
}
