#!/usr/bin/env node
/**
 * 页面验证工具：bot 改完页面后自己验证用（从 livesite 移植，aven 2026-10-23「确保准确的基础上提速」；11-01 去掉 livesite 专属的登录 / 站点，改读配置）。
 *
 * 原来每个任务现写 Playwright 脚本（等加载 / 截图 / 找元素，写错再改，10-22 清扫改了 3 轮约 2 分钟），
 * 改完代码才冷启动本地服务（约 1 分钟）；查什么全看当时想没想到。这里固定成一条命令：
 *   start  在工作区后台起本地 dev 服务（命令来自配置 verify.localDev，缺省 `pnpm dev`），立刻返回并预热首页——判断要看页面时先起，和改代码并行
 *   check  等服务就绪 → 逐页打开 → 固定检查下面几类问题 → 截图 → 最后一行给结论
 *   stop   停掉这个工作区的服务（任务结束前调）
 *   status 列出在跑的服务
 * 固定检查：回落 mock（浏览器 console + SSR 日志两边，出现即是假数据）、页面脚本报错、失败请求（网络失败 / HTTP ≥400 /
 * 业务码为负或 ±700 登录失效）、--expect 的文字是否出现、--wait 的元素是否出来。
 * 悬停（aven 11-17，PR-01723 hover 文案 pre 复测因悬停不了记「没验证」）：`--hover <选择器>` 可给多个，页面加载后依次把鼠标放上去、
 * 停一下再挪开，悬停时页面上的文字（tooltip / popover 多半这时才插进 body）并进 --expect 的检查范围；找不到元素记一条问题。
 * 选择器是 Playwright 的写法，如 'th:has-text("合约余额") .el-icon-question'、'text=合约余额'。
 * 不往工作区写任何文件（状态 / 日志 / 截图都在 /tmp/lark-verify），不触发提交前的工作树指纹漂移。
 * 点击走查（aven 2026-10-27，起因 Bug-5030：首页喇叭钮画了 16 天没接行为，两轮「全面自测」都没点过）：`--click-sweep` 时对页面上
 * 每个可见、未禁用的 button / role=button|tab|menuitem / summary / 没有 href 的 a 依次点一下，看点击后有没有任何反应
 * （跳转、新窗口、发请求、弹出层、aria 状态、自身内容、明显超过本底的 DOM 变化）；都没有的记为「点了没反应」（deadControl），
 * 和已部署站点同页比对后同样标「<站点> 上也有 / 本地新出现」。带 href 的链接不点（有 href 就不是死控件）；文字含发布 / 关注 / 退出等
 * 副作用词、或在表单里的不点，只列为「跳过」。跳转走了就回到原页重新收集；每页最多 80 个控件、120 秒。
 *
 * 用法：
 *   node verify-page.mjs start  --cwd <工作区>
 *   node verify-page.mjs check  --cwd <工作区> [--login] [--expect 文字]... [--wait CSS] [--hover 选择器]... [--viewport 1440x900] [--no-compare] <路径>...
 *     （配了 verify.compareBase 时同时打开已部署的同一页比对，问题标「本地新出现 / <站点> 上也有」；坏图另按同一路径直接请求该站点判是不是数据问题）
 *   node verify-page.mjs check  --base https://<已部署站点> [--login] ... <路径>...   （已部署的直接查）
 *   node verify-page.mjs check  ... --click-sweep <路径>...   （点击走查：把页面上每个可点控件点一遍，点了没反应的报「死控件」；见下）
 *   node verify-page.mjs stop   --cwd <工作区>
 *   node verify-page.mjs status
 * 登录：--login 调配置的 verify.loginModule（导出 async login({ base }) → { slots, uid }），把返回的 localStorage 槽位写进页面；
 *   没配 verify.loginModule 时，查已部署站点（--base）按站点主机找 envSites 里对应的环境、用 testAccounts.<环境>.loginModule（pre / online 不找）；都没有就报错。
 *   登录模块可再导出 verifyHints { appHosts, loginProbePath }（正则源码），配置没写这两项时用它的（配置优先）。
 * 配置：runtime/lark-bot.local.json 的 verify { localDev, compareBase, compareLabel, appHosts, loginModule, loginProbePath, mockLogPattern, visitorKey }，
 * 环境变量 VERIFY_DEV_CMD / VERIFY_COMPARE_BASE / VERIFY_APP_HOSTS / VERIFY_LOGIN_MODULE 可覆盖。
 * 退出码：0 通过；1 有问题；2 工具本身出错（服务起不来、登录失败等）。
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { withoutEgressGuard } from '../lib/lark-egress-policy.mjs'
import { withPtcEnvs } from '../lib/lark-env-sites.mjs'
import { larkLocalConfigPath, resolveFromLarkBotRoot } from '../lib/lark-paths.mjs'
import { VERIFY_READ_ONLY_ENV, VERIFY_STATE_ROOT } from '../lib/lark-verify-page.mjs'

const STATE_ROOT = VERIFY_STATE_ROOT
const TOOL_HOME = process.env.LARK_VERIFY_HOME || join(homedir(), '.lark-verify') // playwright-core 装在这里，装一次长期用
const MAX_AGE_MS = 3 * 3600_000 // 超过 3 小时的服务视为残留，下次 start 时回收
const READY_TIMEOUT_MS = 180_000
const FIRST_PAGE_TIMEOUT_MS = 180_000 // 新起的服务第一次打开页面要现编译
const PAGE_TIMEOUT_MS = 60_000
const IDLE_TIMEOUT_MS = 20_000
// 站点 / 登录 / 本地 dev 命令都来自配置（livesite 时期写死在这里；acme 等别的仓改配置就能用）。纯函数，单测钉住。
export const resolveVerifyConfig = ({ raw = {}, env = process.env } = {}) => {
  const regex = (value) => (value ? new RegExp(value, 'i') : null)
  const devCmd = env.VERIFY_DEV_CMD ? env.VERIFY_DEV_CMD.split(/\s+/).filter(Boolean) : Array.isArray(raw.localDev) && raw.localDev.length ? raw.localDev : null
  return {
    localDev: devCmd || ['pnpm', 'dev'],
    compareBase: String(env.VERIFY_COMPARE_BASE || raw.compareBase || '').replace(/\/+$/, '') || null,
    compareLabel: env.VERIFY_COMPARE_LABEL || raw.compareLabel || 'pre',
    // 算作「我方接口」的主机：本地服务同源 + 这里配的后端域名。其余（字体、统计等第三方）失败只列出、不算问题。
    appHosts: regex(env.VERIFY_APP_HOSTS || raw.appHosts),
    loginModule: env.VERIFY_LOGIN_MODULE || raw.loginModule || null,
    // 登录态真的生效的信号：这个接口（正则）code 0 返回过。没配就不判「登录可能没生效」。
    loginProbePath: regex(raw.loginProbePath),
    // 浏览器 console / SSR 日志里「接口不可用回落 mock」的日志样式（第 1 个捕获组是接口名）。
    mockLogPattern: regex(raw.mockLogPattern || '\\[api\\] (\\S+) 接口不可用，回落 mock'),
    // 登录后要在 localStorage 里看到的游客 / 设备标识键；没配就不查。
    visitorKey: raw.visitorKey || null,
  }
}
const readLocalConfig = () => {
  try {
    return JSON.parse(readFileSync(larkLocalConfigPath, 'utf8')) || {}
  } catch {
    return {}
  }
}
// envSites 以 PTC browser-sites.json 为准、运行配置只补（lib/lark-env-sites）
const LOCAL_CONFIG = withPtcEnvs(readLocalConfig())
const CONFIG = resolveVerifyConfig({ raw: LOCAL_CONFIG.verify || {} })

// 已部署站点（--base）的登录模块兜底：不配 verify 也能 check --base <dev / test 站点> --login（aven 11-11「已发布到 dev/test，测一下」）。
// verify.loginModule 配了就用它；否则按 base 主机在 envSites 里找环境（先认同主机，再认同主域如 www. / webapi.，同主域多个环境算认不准），
// 用 testAccounts.<环境>.loginModule。online 永不自动登录，连模块都不挑；pre 只认后台号（pre-admin，只读，aven 11-16），pre 的 C 端不挑。纯函数，单测钉住。
const NEVER_AUTO_LOGIN_ENVS = new Set(['pre', 'online'])
const ADMIN_LOGIN_ENVS = new Set(['pre'])
const autoLoginBlocked = (key) => {
  const env = key.replace(/-admin$/, '')
  return NEVER_AUTO_LOGIN_ENVS.has(env) && !(key !== env && ADMIN_LOGIN_ENVS.has(env))
}
const hostOf = (url) => {
  try {
    return new URL(String(url)).hostname.toLowerCase()
  } catch {
    return null
  }
}
const siteDomainOf = (host) => (/^[\d.]+$|:/.test(host) ? host : host.split('.').slice(-2).join('.'))
export const resolveLoginModule = ({ configured = null, base = null, envSites = null, testAccounts = null } = {}) => {
  if (configured) return { module: configured, env: null }
  const host = base ? hostOf(base) : null
  if (!host) return null
  // 先认「这个主机就是某个测试号的站点」（testAccounts.<键>.apiBase / sites，后台 cmsadmin. / futuresadmin. 这类和 C 端同主域的子站，
  // 11-13：check --base https://cmsadmin.… --login 原来按主域挑成了 C 端模块，后台页面一直是没登录）。online 照样不挑，pre 只挑 pre-admin。
  const direct = Object.entries(testAccounts && typeof testAccounts === 'object' ? testAccounts : {})
    .filter(([key, account]) => !autoLoginBlocked(key) && typeof account?.loginModule === 'string' && account.loginModule)
    .filter(([, account]) => [account.apiBase, ...(Array.isArray(account.sites) ? account.sites : [])].some((site) => site && hostOf(site) === host))
  if (direct.length === 1) return { module: testAccounts[direct[0][0]].loginModule, env: direct[0][0] }
  const candidates = Object.entries(envSites && typeof envSites === 'object' ? envSites : {})
    .filter(([env]) => !NEVER_AUTO_LOGIN_ENVS.has(env) && typeof testAccounts?.[env]?.loginModule === 'string' && testAccounts[env].loginModule)
    .map(([env, site]) => [env, hostOf(site)])
    .filter(([, siteHost]) => siteHost)
  const exact = candidates.filter(([, siteHost]) => siteHost === host)
  const sameDomain = exact.length ? exact : candidates.filter(([, siteHost]) => siteDomainOf(siteHost) === siteDomainOf(host))
  if (sameDomain.length !== 1) return null
  const [env] = sameDomain[0]
  return { module: testAccounts[env].loginModule, env }
}
// 登录模块导出的识别提示（verifyHints { appHosts, loginProbePath }）只补配置（含环境变量）没写的项。
export const applyLoginHints = ({ config, hints = null }) => {
  const regex = (value) => (typeof value === 'string' && value ? new RegExp(value, 'i') : null)
  return { ...config, appHosts: config.appHosts || regex(hints?.appHosts), loginProbePath: config.loginProbePath || regex(hints?.loginProbePath) }
}
const COMPARE_BASE = CONFIG.compareBase
const LABEL = CONFIG.compareLabel

/* ------------------------------ 参数 ------------------------------ */

export const parseArgs = (argv) => {
  const out = { cmd: argv[0], paths: [], expect: [], hover: [], login: false }
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => argv[++i]
    if (arg === '--cwd') out.cwd = resolve(next())
    else if (arg === '--base') out.base = String(next()).replace(/\/+$/, '')
    else if (arg === '--login') out.login = true
    else if (arg === '--expect') out.expect.push(next())
    else if (arg === '--wait') out.wait = next()
    else if (arg === '--hover') out.hover.push(next())
    else if (arg === '--viewport') out.viewport = next()
    else if (arg === '--port') out.port = Number(next())
    else if (arg === '--no-compare') out.noCompare = true
    else if (arg === '--click-sweep') out.clickSweep = true
    else if (arg.startsWith('--')) throw new Error(`不认识的参数 ${arg}`)
    else out.paths.push(arg.startsWith('/') ? arg : `/${arg}`)
  }
  return out
}

// 只读会话（执行器带 VERIFY_READ_ONLY_ENV）不许点击走查：浏览器请求不经过出网拦截，点一遍页面可能真写数据。
export const readOnlySweepError = ({ clickSweep = false, env = process.env } = {}) =>
  (clickSweep && env[VERIFY_READ_ONLY_ENV] === '1' ? '只读会话不做点击走查（--click-sweep）：浏览器请求不经过出网拦截，去掉 --click-sweep 只看页面；要点一遍得在可写的实测会话里' : null)

/* ---------------------------- 本地服务 ---------------------------- */

const keyOf = (cwd) => createHash('sha1').update(cwd).digest('hex').slice(0, 10)
const dirOf = (cwd) => join(STATE_ROOT, keyOf(cwd))
const readState = (dir) => {
  try {
    return JSON.parse(readFileSync(join(dir, 'server.json'), 'utf8'))
  } catch {
    return null
  }
}
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

const portFree = (port) =>
  new Promise((done) => {
    const server = createServer()
    server.once('error', () => done(false))
    server.listen(port, '0.0.0.0', () => server.close(() => done(true)))
  })
const pickPort = async (cwd) => {
  // 按工作区固定一个起点，三个任务并发时不挤同一个端口；被占就往后找。
  const start = 3300 + (parseInt(keyOf(cwd).slice(0, 4), 16) % 400)
  for (let port = start; port < start + 200; port += 1) if (await portFree(port)) return port
  throw new Error('3300 起 600 个端口都被占了')
}

// vite 的 /@vite/client 不走 SSR，服务一起来就能返回：用它判「就绪」，页面编译留给第一次打开。
const serverUp = async (port) => {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/@vite/client`, { signal: AbortSignal.timeout(3000) })
    return res.ok
  } catch {
    return false
  }
}

const tail = (file, lines = 30) => {
  try {
    return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n')
  } catch {
    return '（没有日志）'
  }
}

const stopServer = async (dir, { reason = '' } = {}) => {
  const state = readState(dir)
  if (!state) return false
  if (pidAlive(state.pid)) {
    try {
      process.kill(-state.pid, 'SIGTERM') // detached 起的进程组：pnpm → vite 一起停
    } catch { /* 已退出 */ }
    for (let i = 0; i < 25 && pidAlive(state.pid); i += 1) await sleep(200)
    if (pidAlive(state.pid)) {
      try {
        process.kill(-state.pid, 'SIGKILL')
      } catch { /* 已退出 */ }
    }
  }
  try {
    unlinkSync(join(dir, 'server.json'))
  } catch { /* 已删 */ }
  if (reason) console.log(`已停掉 ${state.cwd} 的本地服务（端口 ${state.port}，${reason}）`)
  return true
}

const reapStale = async () => {
  if (!existsSync(STATE_ROOT)) return
  for (const name of readdirSync(STATE_ROOT)) {
    const dir = join(STATE_ROOT, name)
    const state = readState(dir)
    if (!state) continue
    if (!pidAlive(state.pid)) {
      try {
        unlinkSync(join(dir, 'server.json'))
      } catch { /* 已删 */ }
      continue
    }
    // 工作区删了、或删到一半（git 记录没了，服务还在往里写缓存）都算已删：边跑边删会删不干净，要先停服务。
    if (!existsSync(join(state.cwd, '.git')) || !existsSync(join(state.cwd, 'package.json'))) await stopServer(dir, { reason: '工作区已删' })
    else if (Date.now() - Date.parse(state.startedAt) > MAX_AGE_MS) await stopServer(dir, { reason: '超过 3 小时，视为残留' })
  }
}

// 起服务（已在跑就复用）。返回 { port, log, fresh }；wait=false 时不等就绪。
const ensureServer = async ({ cwd, wait, fixedPort = null }) => {
  if (!existsSync(join(cwd, 'package.json'))) throw new Error(`${cwd} 不是前端工作区（没有 package.json）`)
  await reapStale()
  const dir = dirOf(cwd)
  mkdirSync(dir, { recursive: true })
  const log = join(dir, 'dev.log')
  const state = readState(dir)
  if (state && pidAlive(state.pid)) {
    if (!wait) return { port: state.port, log, fresh: false }
    await waitReady({ state, log })
    return { port: state.port, log, fresh: !state.warmed }
  }
  if (!existsSync(join(cwd, 'node_modules'))) {
    console.log('工作区还没装依赖，先装（pnpm install --frozen-lockfile --prefer-offline）…')
    // 装依赖 / dev 服务是应用自己的流量（npm 源、dev 代理到后端），不受代答 / 实测会话的出网核对（lib/lark-egress-policy）
    const installed = spawnSync('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], { cwd, encoding: 'utf8', timeout: 300_000, env: withoutEgressGuard(process.env) })
    if (installed.status !== 0) throw new Error(`装依赖失败：${(installed.stderr || installed.stdout || '').trim().slice(-600)}`)
  }
  const port = fixedPort || (await pickPort(cwd))
  const [devBin, ...devArgs] = CONFIG.localDev
  writeFileSync(log, `--- ${new Date().toISOString()} ${CONFIG.localDev.join(' ')} --port ${port}（${cwd}）\n`)
  const fd = openSync(log, 'a')
  const child = spawn(devBin, [...devArgs, '--port', String(port)], { cwd, detached: true, stdio: ['ignore', fd, fd], env: { ...withoutEgressGuard(process.env), PORT: String(port) } })
  closeSync(fd)
  child.unref()
  const next = { pid: child.pid, port, cwd, startedAt: new Date().toISOString(), warmed: false }
  writeFileSync(join(dir, 'server.json'), JSON.stringify(next))
  if (!wait) {
    // 后台预热：就绪后打开一次首页，把首屏编译做掉，等真正 check 时省掉这段。
    const warm = spawn(process.execPath, [new URL(import.meta.url).pathname, '__warm', '--cwd', cwd], { detached: true, stdio: 'ignore' })
    warm.unref()
    return { port, log, fresh: true }
  }
  try {
    await waitReady({ state: next, log })
  } catch (error) {
    // 两个任务同时挑中同一个空闲端口，后起的那个会因端口被占退出：换一个端口重起一次，不把这种偶发冲突丢给模型。
    if (fixedPort || !/already in use|EADDRINUSE/i.test(tail(log, 60))) throw error
    console.log(`端口 ${port} 被占，换一个端口重起`)
    try {
      unlinkSync(join(dir, 'server.json'))
    } catch { /* 已删 */ }
    return ensureServer({ cwd, wait, fixedPort: await pickPort(cwd) })
  }
  return { port, log, fresh: true }
}

const waitReady = async ({ state, log }) => {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (await serverUp(state.port)) return
    if (!pidAlive(state.pid)) throw new Error(`本地服务启动失败（端口 ${state.port}），日志最后几行：\n${tail(log)}`)
    await sleep(1000)
  }
  throw new Error(`本地服务 ${READY_TIMEOUT_MS / 1000} 秒还没就绪（端口 ${state.port}），日志最后几行：\n${tail(log)}`)
}

const warmUp = async (cwd) => {
  const dir = dirOf(cwd)
  const state = readState(dir)
  if (!state) return
  try {
    await waitReady({ state, log: join(dir, 'dev.log') })
    await fetch(`http://127.0.0.1:${state.port}/`, { signal: AbortSignal.timeout(FIRST_PAGE_TIMEOUT_MS) })
    const latest = readState(dir)
    if (latest && latest.pid === state.pid) writeFileSync(join(dir, 'server.json'), JSON.stringify({ ...latest, warmed: true }))
  } catch { /* 预热失败不影响，check 时照样会等 */ }
}

/* ------------------------------ 登录 ------------------------------ */

// 登录方式由配置的模块提供（每个仓的登录链路不同，不写死在工具里）：
// 模块导出 async login({ base }) → { slots: { <localStorage 键>: 值 }, uid, note? }；token 不打印。
// siteBase：--base 给的已部署站点（本地检查为 null，不走 testAccounts 兜底）。
const runLogin = async ({ base, siteBase }) => {
  const source = resolveLoginModule({ configured: CONFIG.loginModule, base: siteBase, envSites: LOCAL_CONFIG.envSites, testAccounts: LOCAL_CONFIG.testAccounts })
  if (!source) throw new Error('--login 要先在 runtime/lark-bot.local.json 的 verify.loginModule 配登录模块（导出 async login({ base }) → { slots, uid }）；查已部署站点时也可以由 envSites 里该站点对应环境的 testAccounts.<环境>.loginModule 提供（online、pre 的 C 端不自动登录；pre 后台用 testAccounts.pre-admin，只读）')
  // 相对路径按本仓根解析（会话的 cwd 是业务仓工作区，按 cwd 解析就找不到 tools/login-modules/…），~/ 展开成家目录。
  const modulePath = source.module.startsWith('~/') ? join(homedir(), source.module.slice(2)) : resolveFromLarkBotRoot(source.module)
  const mod = await import(pathToFileURL(modulePath).href)
  if (typeof mod.login !== 'function') throw new Error(`${source.module} 没有导出 login()`)
  Object.assign(CONFIG, applyLoginHints({ config: CONFIG, hints: mod.verifyHints }))
  const result = await mod.login({ base })
  // 登录态两种形状：localStorage 槽位（slots，写进被查站点的源）；cookie + 按源分的 localStorage（cookies / storage，后台这类跨子域的）。
  const hasCookies = Array.isArray(result?.cookies) && result.cookies.length > 0
  if ((!result?.slots || typeof result.slots !== 'object' || !Object.keys(result.slots).length) && !hasCookies) throw new Error(`${source.module} 的 login() 没返回登录态${result?.note ? `：${result.note}` : ''}`)
  // 模块给会话看的用法说明（多行）不进页面检查的输出，只留登录失败时的原因。
  return { slots: result.slots || {}, cookies: hasCookies ? result.cookies : [], storage: result.storage || {}, uid: result.uid ?? null, note: hasCookies ? null : result.note || null }
}

/* ---------------------------- 页面检查 ---------------------------- */

const loadPlaywright = () => {
  try {
    return createRequire(join(TOOL_HOME, 'package.json'))('playwright-core')
  } catch {
    throw new Error(`没找到 playwright-core：在 ${TOOL_HOME} 下跑一次 npm i playwright-core@1.61.1（与本机缓存的 chromium 1243 配套）`)
  }
}

// 用本机缓存里的浏览器（playwright-core 1.61.1 默认找 1228 版，本机缓存是 1243）：优先无界面版，取版本号最大的。
const findChromium = () => {
  if (process.env.VERIFY_CHROMIUM) return process.env.VERIFY_CHROMIUM
  const cache = join(homedir(), 'Library', 'Caches', 'ms-playwright')
  const dirs = existsSync(cache) ? readdirSync(cache) : []
  const newest = (prefix) => dirs.filter((name) => name.startsWith(prefix)).sort((a, b) => Number(b.split('-').pop()) - Number(a.split('-').pop()))
  for (const dir of newest('chromium_headless_shell-')) {
    const bin = join(cache, dir, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell')
    if (existsSync(bin)) return bin
  }
  for (const dir of newest('chromium-')) {
    const bin = join(cache, dir, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
    if (existsSync(bin)) return bin
  }
  throw new Error(`${cache} 里没找到 chromium（可设 VERIFY_CHROMIUM 指定）`)
}

const shortUrl = (url) => {
  try {
    const u = new URL(url)
    return `${u.pathname}${u.search ? u.search.slice(0, 60) : ''}`
  } catch {
    return String(url).slice(0, 100)
  }
}
const pathOf = (url) => {
  try {
    return new URL(url).pathname
  } catch {
    return String(url).slice(0, 100)
  }
}
const MOCK_RE = CONFIG.mockLogPattern
const AUTH_FAIL_RE = /登[录陆]状态失效|AuthError|无TOKEN|未授权|\b-?700\b/i
const API_TYPES = new Set(['xhr', 'fetch'])

// 一条问题：key 用来跟 pre 站点比对（接口按「方法 + 路径」、资源按路径、错误码按「接口 + 码」，不带查询串和域名），text 给人看。
export const problem = (kind, key, text, extra = {}) => ({ kind, key: `${kind}:${key}`, text, ...extra })

/* ---------------------------- 点击走查 ---------------------------- */

const SWEEP_MAX = 80
const SWEEP_BUDGET_MS = 120_000
const SWEEP_SELECTOR = 'button, [role="button"], [role="tab"], [role="menuitem"], summary, a:not([href]), a[href=""], a[href="#"], a[href^="javascript:"]'
// 点了会留下痕迹的（写接口、退出、跳第三方）不点：只报「跳过」，由人按清单手点。
export const SWEEP_SKIP_RE = /退出|登出|注销|发布|发帖|提交|送礼|送出|关注|预约|签到|补签|兑换|删除|举报|充值|发送|点赞|收藏|评论|确认|确定|继续|Google|登录|注册|上传|保存|修改|开播|关播|购买|复制/
// 说明性控件（「签到规则」「关注说明」）只是打开解释，不是动作本身，要点。
export const SWEEP_EXPLAIN_RE = /规则|说明|帮助|详情|了解|更多|教程|›|»/
export const shouldSkipControl = ({ text = '', inForm = false }) => {
  if (inForm) return '表单内'
  if (SWEEP_EXPLAIN_RE.test(text)) return ''
  const hit = text.match(SWEEP_SKIP_RE)
  return hit ? `含「${hit[0]}」` : ''
}
// 点击前后的快照比较（纯函数，单测钉住）：任一维度变了就算有反应；DOM 变化要明显超过点击前的本底（轮播 / 跑马灯一直在动）。
export const judgeReaction = ({ before, after }) => {
  if (after.url !== before.url) return { reacted: true, why: `跳转 ${after.url}` }
  if (after.popups > before.popups) return { reacted: true, why: '打开新窗口' }
  if ((after.choosers ?? 0) > (before.choosers ?? 0)) return { reacted: true, why: '打开文件选择框' }
  if (after.dialogs > before.dialogs) return { reacted: true, why: '弹出层出现' }
  if (after.requests > before.requests) return { reacted: true, why: `发起请求 ${after.requests - before.requests} 个` }
  if (after.aria !== before.aria) return { reacted: true, why: `状态 ${before.aria} → ${after.aria}` }
  if (after.html !== before.html) return { reacted: true, why: after.html === null ? '自身消失（内容切换）' : '自身内容变化' }
  if ((after.stateSig ?? '') !== (before.stateSig ?? '')) return { reacted: true, why: '页面状态变化（展开 / 收起 / 选中等属性）' }
  // 点击前页面是静止的（本底 0）→ 点后有任何 DOM 变化都算（toast 只是加一个 DIV）；页面本身在动 → 要明显超过本底。
  if (before.mutations === 0 ? after.mutations > 0 : after.mutations > before.mutations * 2 + 2) return { reacted: true, why: `DOM 变化 ${after.mutations} 处（本底 ${before.mutations}）` }
  return { reacted: false, why: '' }
}
// 已选中的 tab / 筛选项再点一次本来就不该有变化（首页标签「全部」），不算死控件。
export const isActiveState = (aria = '') => /\b(true|active|on|checked|selected|page)\b/.test(aria)
// 同一组按钮（同父级）里别的点了有反应、它没反应：大概率是当前选中的 tab（没写 aria-selected，工具分不出）。降级为「疑似」，不算死控件，
// 但提示给 tab 加 aria-selected / aria-pressed，下次就能准确判。
export const markSuspectTabs = (controls) => {
  const reactedParents = new Set(controls.filter((item) => item.outcome === 'reacted' && item.parentKey).map((item) => item.parentKey))
  for (const item of controls) {
    if (item.outcome === 'dead' && item.parentKey && reactedParents.has(item.parentKey)) {
      item.outcome = 'suspect'
      item.why = '同组里别的按钮点了有反应，它没反应——多半是当前选中的 tab；请给 tab 加 aria-selected，否则分不清是不是死控件'
    }
  }
  return controls
}
// 走查结果 → 问题条目：只有「点了没反应」算问题，key 带页面路径 + 控件文字，和 pre 同页比对。
export const sweepProblems = ({ path, controls }) =>
  controls.filter((item) => item.outcome === 'dead').map((item) => problem('deadControl', `${path} ${item.text}`, `点了没反应：「${item.text}」（${item.tag}）`))
export const summarizeSweep = (sweep) => {
  const count = (outcome) => sweep.controls.filter((item) => item.outcome === outcome).length
  return { total: sweep.controls.length, reacted: count('reacted'), dead: count('dead'), skipped: count('skipped'), lost: count('lost'), suspect: count('suspect') }
}

const SWEEP_COLLECT = ({ selector, max }) => {
  const visible = (el) => {
    const rect = el.getBoundingClientRect()
    if (!rect.width || !rect.height) return false
    const style = getComputedStyle(el)
    if (style.visibility === 'hidden' || style.display === 'none' || style.pointerEvents === 'none') return false
    return !el.closest('[aria-hidden="true"]')
  }
  for (const el of document.querySelectorAll('[data-sweep]')) el.removeAttribute('data-sweep')
  const out = []
  for (const el of document.querySelectorAll(selector)) {
    if (out.length >= max) break
    if (el.matches('[disabled], [aria-disabled="true"]') || !visible(el)) continue
    const tag = el.tagName.toLowerCase()
    const raw = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 40)
    const firstClass = String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || '').split(/\s+/)[0]
    el.setAttribute('data-sweep', String(out.length))
    const parent = el.parentElement
    const parentKey = parent ? `${parent.tagName}#${parent.id}.${String(parent.className && parent.className.baseVal !== undefined ? parent.className.baseVal : parent.className || '').slice(0, 60)}@${[...parent.children].length}` : ''
    out.push({ id: out.length, tag, text: raw || `无文字的 ${tag}${firstClass ? `.${firstClass}` : ''}`, inForm: Boolean(el.closest('form')) && el.getAttribute('type') !== 'button', parentKey })
  }
  window.__sweepMut = 0
  if (!window.__sweepObserver) {
    window.__sweepObserver = new MutationObserver((records) => { window.__sweepMut += records.length })
    window.__sweepObserver.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true })
  }
  return out
}
const SWEEP_SNAP = (id) => {
  const el = document.querySelector(`[data-sweep="${id}"]`)
  const aria = el ? ['aria-pressed', 'aria-expanded', 'aria-selected', 'aria-checked', 'data-state', 'aria-current', 'data-active'].map((name) => el.getAttribute(name) ?? '-').join('/') : '-'
  // 弹出层也含 toast（role=status / alert）：「分享 = 复制链接」的钮唯一可见反应就是一条「已复制」提示。
  const dialogs = [...document.querySelectorAll('[role="dialog"], dialog[open], [role="menu"], [role="listbox"], [role="status"], [role="alert"]')].filter((node) => node.getClientRects().length).length
  // 页面级状态签名：所有带状态属性的元素（侧栏 data-sidebar、折叠 aria-expanded、tab aria-selected…）的取值串。
  // 侧栏收展这类只改一个属性的反应，靠它识别，不会被跑马灯 / 倒计时的 DOM 本底淹没。
  const stateSig = [...document.querySelectorAll('[data-sidebar], [data-state], [aria-expanded], [aria-pressed], [aria-selected], [aria-checked], [open], [hidden]')]
    .map((node) => `${node.getAttribute('data-sidebar') ?? ''}|${node.getAttribute('data-state') ?? ''}|${node.getAttribute('aria-expanded') ?? ''}|${node.getAttribute('aria-pressed') ?? ''}|${node.getAttribute('aria-selected') ?? ''}|${node.getAttribute('aria-checked') ?? ''}|${node.hasAttribute('open') ? 1 : 0}|${node.hasAttribute('hidden') ? 1 : 0}`)
    .join(';') + `#${document.documentElement.className}#${document.body.className}`
  return { aria, html: el ? el.outerHTML.slice(0, 4000) : null, dialogs, mutations: window.__sweepMut, url: location.href, stateSig }
}

const clickSweep = async ({ page, context, base, path }) => {
  const pageUrl = `${base}${path}`
  const controls = []
  let requests = 0
  let popups = 0
  let choosers = 0
  const onRequest = () => { requests += 1 }
  const onPopup = (popup) => { popups += 1; popup.close().catch(() => {}) }
  const onChooser = () => { choosers += 1 } // 「添加图片 / 视频」打开的是系统文件框，DOM 不变
  page.on('request', onRequest)
  context.on('page', onPopup)
  page.on('filechooser', onChooser)
  const settle = async () => {
    await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {})
    await sleep(300)
  }
  const reopen = async () => {
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT_MS }).catch(() => {})
    await settle()
  }
  // 回到原页后 DOM 顺序可能变（懒加载的 tab 内容、列表顺序），剩下没点的按「文字」在新收集里对上，对不上才算没找到。
  const rematch = (oldList, fresh, from) => {
    const used = new Set(fresh.slice(0, 0))
    return oldList.map((item, index) => {
      if (index < from) return item
      const hit = fresh.find((cand) => cand.text === item.text && !used.has(cand.id))
      if (!hit) return { ...item, id: -1 }
      used.add(hit.id)
      return { ...item, id: hit.id, parentKey: hit.parentKey }
    })
  }
  const started = Date.now()
  let list = await page.evaluate(SWEEP_COLLECT, { selector: SWEEP_SELECTOR, max: SWEEP_MAX }).catch(() => [])
  let truncated = false
  for (let index = 0; index < list.length; index += 1) {
    if (Date.now() - started > SWEEP_BUDGET_MS) { truncated = true; break }
    let item = list[index]
    const recollect = async (from = index + 1) => {
      let fresh = await page.evaluate(SWEEP_COLLECT, { selector: SWEEP_SELECTOR, max: SWEEP_MAX }).catch(() => null)
      // 回到原页时内容明显少了（pre 同一接口 4 次 / 秒限流，刚打开过的页再开可能回「重试」态）：缓 2.5 秒再开一次，最多两次。
      for (let retry = 0; fresh && fresh.length < list.length * 0.6 && retry < 2; retry += 1) {
        await sleep(2_500)
        await reopen()
        fresh = await page.evaluate(SWEEP_COLLECT, { selector: SWEEP_SELECTOR, max: SWEEP_MAX }).catch(() => fresh)
      }
      if (process.env.VERIFY_SWEEP_DEBUG) console.error(JSON.stringify({ recollect: fresh ? fresh.map((cand) => cand.text) : null, remaining: list.slice(from).map((cand) => cand.text) }))
      if (fresh) list = rematch(list, fresh, from)
    }
    const skip = shouldSkipControl(item)
    if (skip) { controls.push({ ...item, outcome: 'skipped', why: skip }); continue }
    let locator = page.locator(`[data-sweep="${item.id}"]`).first()
    if (item.id < 0 || !(await locator.count())) {
      // 上一个点击让 React 整块重渲染（如「重试」重拉列表），旧节点连同 data-sweep 一起没了：按当前 DOM 重新收集、按文字对回来。
      await recollect(index)
      item = list[index]
      locator = page.locator(`[data-sweep="${item.id}"]`).first()
      if (item.id < 0 || !(await locator.count())) {
        // 还没有：多半是点了别的 tab 把它换走了（他人主页「帖子」tab 换掉了回放列表），回到原页的默认态再找一次。
        await reopen()
        await recollect(index)
        item = list[index]
        locator = page.locator(`[data-sweep="${item.id}"]`).first()
        if (item.id < 0 || !(await locator.count())) { controls.push({ ...item, outcome: 'lost', why: '页面变了，重开也没找到' }); continue }
      }
    }
    await page.evaluate(() => { window.__sweepMut = 0 }).catch(() => {})
    await sleep(500) // 点击前本底：页面自己在动的量
    const before = { ...(await page.evaluate(SWEEP_SNAP, item.id).catch(() => null)), requests, popups, choosers }
    if (!before.html) { controls.push({ ...item, outcome: 'lost', why: '点前已不在页面上' }); continue }
    if (isActiveState(before.aria)) { controls.push({ ...item, outcome: 'skipped', why: '已是选中态（再点本来就不该变）' }); continue }
    await page.evaluate(() => { window.__sweepMut = 0 }).catch(() => {})
    try {
      await locator.scrollIntoViewIfNeeded({ timeout: 3_000 })
      await locator.click({ timeout: 4_000, noWaitAfter: true })
    } catch (error) {
      controls.push({ ...item, outcome: 'lost', why: `点不到：${String(error?.message || error).split('\n')[0].slice(0, 80)}` })
      continue
    }
    await sleep(700)
    const snap = await page.evaluate(SWEEP_SNAP, item.id).catch(() => null)
    const after = { ...(snap || { aria: '-', html: null, dialogs: 0, mutations: 0, url: page.url(), stateSig: before.stateSig }), requests, popups, choosers }
    const verdict = judgeReaction({ before, after })
    controls.push({ ...item, outcome: verdict.reacted ? 'reacted' : 'dead', why: verdict.why })
    // 调口径用：VERIFY_SWEEP_DEBUG=1 把每个控件点击前后的快照打到 stderr（本底 / 变化量 / 弹层数）。
    if (process.env.VERIFY_SWEEP_DEBUG) console.error(JSON.stringify({ text: item.text, verdict, before: { ...before, html: before.html?.slice(0, 120), stateSig: before.stateSig?.length }, after: { ...after, html: after.html?.slice(0, 120), stateSig: after.stateSig?.length } }))
    if (after.url !== before.url) {
      await reopen()
      await recollect()
    } else if (after.dialogs > before.dialogs || verdict.reacted) {
      await page.keyboard.press('Escape').catch(() => {})
      await sleep(200)
      const still = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"], dialog[open]')].some((node) => node.getClientRects().length)).catch(() => false)
      if (still) {
        await reopen()
        await recollect()
      }
    }
  }
  page.off('request', onRequest)
  context.off('page', onPopup)
  page.off('filechooser', onChooser)
  markSuspectTabs(controls)
  return { controls, truncated, ms: Date.now() - started }
}

// 把鼠标放到 target（Playwright 选择器，取第一个）上，停一下取悬停时页面上的文字，再挪开（下一个悬停不叠着上一个的提示框）。
export const HOVER_SETTLE_MS = 800
const hoverText = async ({ page, target }) => {
  const locator = page.locator(target).first()
  try {
    if (!(await locator.count())) return { error: `没找到要悬停的元素 ${target}` }
    await locator.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {})
    await locator.hover({ timeout: 4_000 })
    await sleep(HOVER_SETTLE_MS)
    const text = await page.locator('body').innerText().catch(() => '')
    await page.mouse.move(0, 0).catch(() => {})
    await sleep(200)
    return { text }
  } catch (error) {
    return { error: `悬停 ${target} 失败：${String(error?.message || error).split('\n')[0].slice(0, 120)}` }
  }
}

const checkPage = async ({ context, base, path, opts, log, firstLoad }) => {
  const page = await context.newPage()
  const found = new Map() // 同一个问题只记一次
  const add = (item) => {
    if (!found.has(item.key)) found.set(item.key, item)
  }
  const info = { consoleErrors: [], thirdParty: [], notes: [], sweep: null }
  let apiCount = 0
  let loginProbeOk = false // 登录检查时配置的用户信息接口成功返回 = 登录态真的生效
  const origin = new URL(base).origin
  const appUrl = (url) => {
    try {
      const u = new URL(url)
      return u.origin === origin || Boolean(CONFIG.appHosts && CONFIG.appHosts.test(u.host))
    } catch {
      return false
    }
  }
  page.on('console', (msg) => {
    const text = msg.text()
    const mock = MOCK_RE ? text.match(MOCK_RE) : null
    if (mock) {
      // 带上回落原因（withApiFallback 把原始错误一起打在 warn 里），分得清是接口报错、请求写错还是没登录。
      const why = text.slice(mock.index + mock[0].length).replace(/^[:：\s]+/, '').replace(/\s+/g, ' ').slice(0, 160)
      add(problem('mock', mock[1], `回落 mock（假数据）：${mock[1]}${why ? `，原因 ${why}` : ''}`))
      return
    }
    if (msg.type() !== 'error') return
    const flat = text.replace(/\s+/g, ' ').slice(0, 200)
    // 水合不匹配只以 console error 出现，是真 bug；资源加载失败由请求监听统一记，这里不重复。
    if (/hydrat/i.test(flat)) add(problem('hydration', flat.slice(0, 60), `水合不匹配（服务端和客户端渲染不一致）：${flat}`))
    else if (!/^Failed to load resource/.test(flat)) info.consoleErrors.push(flat)
  })
  page.on('pageerror', (error) => {
    const message = String(error?.message || error).replace(/\s+/g, ' ').slice(0, 200)
    add(problem('pageError', message.slice(0, 80), `页面报错：${message}`))
  })
  // 本地和 pre 对同一个坏资源的表现不同（本地转发回非图片内容被浏览器拦成 ERR_BLOCKED_BY_ORB，pre 是 404），统一按路径记一类。
  const failRequest = (req, detail) => {
    const url = req.url()
    if (!appUrl(url)) {
      info.thirdParty.push(`${req.method()} ${shortUrl(url)} → ${detail}`)
      return
    }
    if (API_TYPES.has(req.resourceType())) add(problem('request', `${req.method()} ${pathOf(url)}`, `接口请求失败：${req.method()} ${shortUrl(url)} → ${detail}`))
    else add(problem('resource', pathOf(url), `资源加载失败（${req.resourceType()}）：${shortUrl(url)} → ${detail}`, { resourcePath: pathOf(url), resourceType: req.resourceType() }))
  }
  page.on('requestfailed', (req) => {
    const reason = req.failure()?.errorText || ''
    if (/ERR_ABORTED/.test(reason)) return // 跳转 / 组件卸载时取消的请求，不是故障
    failRequest(req, reason)
  })
  page.on('response', async (res) => {
    const req = res.request()
    const isApi = API_TYPES.has(req.resourceType()) && appUrl(res.url())
    if (isApi) apiCount += 1
    if (res.status() >= 400) {
      if (req.resourceType() !== 'document') failRequest(req, `HTTP ${res.status()}`)
      return
    }
    if (!isApi || !String(res.headers()['content-type'] || '').includes('json')) return
    try {
      const body = await res.json()
      // 业务码有数字也有数字串（Acme 回 "0" / "10002"）：数字串按数字认，否则 loginProbePath 永远判不到成功。
      const code = typeof body?.code === 'number' ? body.code : typeof body?.code === 'string' && /^-?\d+$/.test(body.code) ? Number(body.code) : Number.NaN
      if (code === 0 && CONFIG.loginProbePath && CONFIG.loginProbePath.test(pathOf(res.url()))) loginProbeOk = true
      if (code < 0 || Math.abs(code) === 700) {
        const msg = String(body.msg ?? body.message ?? '').slice(0, 60)
        add(problem('biz', `${req.method()} ${pathOf(res.url())} ${code}`, `接口返回错误码：${req.method()} ${shortUrl(res.url())} → code ${code}${Math.abs(code) === 700 ? '（登录失效）' : ''}${msg ? ` ${msg}` : ''}`))
      }
    } catch { /* 读不了 body 的（流式 / 已释放）跳过 */ }
  })

  const logBefore = log && existsSync(log) ? statSync(log).size : 0
  const started = Date.now()
  let status = 0
  try {
    const res = await page.goto(`${base}${path}`, { waitUntil: 'domcontentloaded', timeout: firstLoad ? FIRST_PAGE_TIMEOUT_MS : PAGE_TIMEOUT_MS })
    status = res?.status() || 0
  } catch (error) {
    add(problem('open', path, `页面打不开：${String(error?.message || error).split('\n')[0].slice(0, 160)}`))
  }
  if (status) {
    await page.waitForLoadState('networkidle', { timeout: IDLE_TIMEOUT_MS }).catch(() => info.notes.push(`${IDLE_TIMEOUT_MS / 1000} 秒内请求没停（可能有轮询 / 长连接），按当时的状态检查`))
    await sleep(500) // 等水合后的首轮渲染
    if (status >= 400) add(problem('open', path, `页面本身返回 HTTP ${status}`))
    if (opts.wait) await page.waitForSelector(opts.wait, { timeout: 15_000 }).catch(() => add(problem('expect', opts.wait, `没等到元素 ${opts.wait}`)))
    const texts = [await page.locator('body').innerText().catch(() => '')]
    for (const target of opts.hover || []) {
      const hovered = await hoverText({ page, target })
      if (hovered.error) add(problem('expect', `hover:${target}`, hovered.error))
      else texts.push(hovered.text)
    }
    const text = texts.join('\n')
    for (const want of opts.expect) if (!text.includes(want)) add(problem('expect', want, `页面上没看到「${want}」${opts.hover?.length ? '（含悬停时出现的文字）' : ''}`))
    if (opts.clickSweep) {
      info.sweep = await clickSweep({ page, context, base, path })
      for (const item of sweepProblems({ path, controls: info.sweep.controls })) add(item)
      if (info.sweep.truncated) info.notes.push(`点击走查超过 ${SWEEP_BUDGET_MS / 1000} 秒，只点了前 ${info.sweep.controls.length} 个控件`)
    }
  }
  if (status && opts.login && CONFIG.loginProbePath && !loginProbeOk) add(problem('login', path, `登录可能没生效：这一页没有用户信息接口（${CONFIG.loginProbePath.source}）成功返回，登录态下的检查结果不可信`))
  // SSR 侧的回落只在服务端日志里（console.warn 打在 dev 进程）：取本次打开期间新增的日志。
  if (log && existsSync(log)) {
    for (const line of readFileSync(log, 'utf8').slice(logBefore).split('\n')) {
      const mock = MOCK_RE ? line.match(MOCK_RE) : null
      if (mock) add(problem('mock', mock[1], `回落 mock（假数据）：${mock[1]}（服务端渲染）`))
    }
  }
  const title = status ? await page.title().catch(() => '') : ''
  const shotDir = join(log ? join(log, '..') : join(STATE_ROOT, 'remote'), 'shots')
  mkdirSync(shotDir, { recursive: true })
  const shot = join(shotDir, `${origin.includes('127.0.0.1') ? 'local' : 'site'}-${path.replace(/[^\w-]+/g, '_').replace(/^_|_$/g, '') || 'home'}-${Date.now()}.png`)
  if (status) await page.screenshot({ path: shot, fullPage: true }).catch(() => info.notes.push('截图失败'))
  await page.close()
  return { path, status, title, ms: Date.now() - started, apiCount, shot: status ? shot : null, problems: [...found.values()], ...info }
}

// 期望类（--expect / --wait）和页面打不开只看本地：新功能在 pre 上本来就没有，比对没意义。
const COMPARABLE = new Set(['mock', 'hydration', 'pageError', 'request', 'resource', 'biz', 'deadControl'])

// 图片等资源跟着内容走，两边打开时显示的帖子 / 直播可能不同，按「这次两边是否都失败」比会误判。
// 本地新出现的坏资源，直接拿同一路径去 pre 请求一次：pre 上也打不开 = 数据问题（图本身不存在）；pre 上正常才算本地新问题。
const probeOnSite = async ({ compareBase, item }) => {
  try {
    const res = await fetch(`${compareBase}${item.resourcePath}`, { signal: AbortSignal.timeout(10_000) })
    const type = String(res.headers.get('content-type') || '')
    const ok = res.ok && (item.resourceType !== 'image' || type.startsWith('image/'))
    return ok ? 'site-ok' : 'site-broken'
  } catch {
    return null
  }
}
const annotateResources = async ({ result, site, compareBase }) => {
  if (!site || !compareBase) return
  const siteKeys = new Set(site.problems.map((item) => item.key))
  await Promise.all(result.problems.filter((item) => item.kind === 'resource' && !siteKeys.has(item.key)).map(async (item) => {
    item.siteProbe = await probeOnSite({ compareBase, item })
  }))
}

// 给每条问题标来源（纯函数，单测钉住）：tag 为「pre 上也有」/「本地新出现」/ 空（期望类、页面打不开只看本地）。
export const classifyProblems = ({ result, site }) => {
  const siteKeys = site ? new Set(site.problems.map((item) => item.key)) : null
  // 没登录时调了要登录的接口：本地开发模式会把这个错误回落成 mock（线上不回落、显示为空），和 pre 上的登录失效是同一个根因。
  const siteAuthFail = Boolean(site?.problems.some((item) => item.kind === 'biz' && /登录失效/.test(item.text)))
  const preExisting = (item) => siteKeys.has(item.key) || item.siteProbe === 'site-broken' || (item.kind === 'mock' && siteAuthFail && AUTH_FAIL_RE.test(item.text))
  const items = result.problems.map((item) => {
    if (!siteKeys || !COMPARABLE.has(item.kind)) return { ...item, tag: '', note: '' }
    const pre = preExisting(item)
    let note = ''
    if (!siteKeys.has(item.key)) {
      if (item.kind === 'mock' && pre) note = `（没登录调了要登录的接口，${LABEL} 上同样报登录失效；本地开发模式会回落成 mock，线上显示为空）`
      else if (item.siteProbe === 'site-broken') note = `（${LABEL} 上同一地址也打不开，是数据问题：资源本身不存在）`
      else if (item.siteProbe === 'site-ok') note = `（${LABEL} 上同一地址正常：可能是本次改动把地址拼错了，或本地转发没覆盖这个路径）`
    }
    return { ...item, tag: pre ? `［${LABEL} 上也有］` : '［本地新出现］', note }
  })
  const localKeys = new Set(result.problems.map((item) => item.key))
  const fixedOnLocal = site ? site.problems.filter((item) => COMPARABLE.has(item.kind) && !localKeys.has(item.key)) : []
  return { items, fixedOnLocal, total: items.length, fresh: items.filter((item) => item.tag !== `［${LABEL} 上也有］`).length }
}

const report = ({ result, site }) => {
  const { items, fixedOnLocal, total, fresh } = classifyProblems({ result, site })
  const lines = [`== ${result.path}  HTTP ${result.status || '-'}  ${(result.ms / 1000).toFixed(1)}s  接口请求 ${result.apiCount} 次${result.title ? `  标题「${result.title}」` : ''}`]
  if (!items.length) lines.push(`  ✅ 没有回落 mock、页面报错、失败请求${result.sweep ? '、死控件' : ''}`)
  for (const item of items.slice(0, 20)) lines.push(`  ⚠️ ${item.tag}${item.text}${item.note}`)
  if (items.length > 20) lines.push(`  ⚠️ 另有 ${items.length - 20} 条同类问题`)
  for (const item of fixedOnLocal.slice(0, 10)) lines.push(`  ✔ ${LABEL} 上有、本地已没有：${item.text}`)
  if (site && !site.status) lines.push(`  · ${LABEL} 站点这一页没打开，没法比对`)
  for (const item of result.consoleErrors.slice(0, 5)) lines.push(`  · console error：${item}`)
  for (const item of result.thirdParty.slice(0, 3)) lines.push(`  · 第三方请求失败（不算问题）：${item}`)
  for (const item of result.notes) lines.push(`  · ${item}`)
  if (result.sweep) {
    const sum = summarizeSweep(result.sweep)
    lines.push(`  点击走查（${(result.sweep.ms / 1000).toFixed(0)}s）：可点控件 ${sum.total} 个 → 有反应 ${sum.reacted}、没反应 ${sum.dead}、疑似当前 tab ${sum.suspect}、跳过 ${sum.skipped}（可能有副作用 / 表单内，按清单手点）、没点到 ${sum.lost}`)
    const suspect = result.sweep.controls.filter((item) => item.outcome === 'suspect')
    if (suspect.length) lines.push(`    疑似当前 tab（没 aria-selected，分不清）：${suspect.map((item) => `「${item.text}」`).join('')}`)
    const reacted = result.sweep.controls.filter((item) => item.outcome === 'reacted')
    if (reacted.length) lines.push(`    有反应：${reacted.slice(0, 30).map((item) => `「${item.text}」${item.why.replace(/^跳转 .*?\/\/[^/]+/, '跳转 ')}`).join('；')}${reacted.length > 30 ? `；另 ${reacted.length - 30} 个` : ''}`)
    const skipped = result.sweep.controls.filter((item) => item.outcome === 'skipped')
    if (skipped.length) lines.push(`    跳过：${skipped.slice(0, 20).map((item) => `「${item.text}」`).join('')}${skipped.length > 20 ? ` 另 ${skipped.length - 20} 个` : ''}`)
    const lost = result.sweep.controls.filter((item) => item.outcome === 'lost')
    if (lost.length) lines.push(`    没点到：${lost.slice(0, 10).map((item) => `「${item.text}」${item.why}`).join('；')}`)
  }
  if (result.shot) lines.push(`  截图：${result.shot}${site?.shot ? `（${LABEL} 同页：${site.shot}）` : ''}`)
  console.log(lines.join('\n'))
  return { total, fresh }
}

/** 同版本的普通桌面 Chrome UA（去掉 Headless 标记）；拿不到版本返回 null。纯函数，单测钉住。 */
export const desktopChromeUserAgent = (version) => {
  const major = String(version ?? '').match(/(\d+)\./)?.[1]
  if (!major) return null
  return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
}

const newContext = async ({ browser, base, login, viewport, firstLoad }) => {
  // 无头 Chrome 的 UA 带 HeadlessChrome，PostHog 当爬虫不下发 flag（/flags 回 {}），AB 实验页永远落未分组（PR-02736 11-24 复测误判）；换成同版本普通 Chrome UA
  const userAgent = desktopChromeUserAgent(browser.version())
  const context = await browser.newContext({ viewport, locale: 'zh-CN', ...(userAgent ? { userAgent } : {}) })
  // 剪贴板权限：无头浏览器里 navigator.clipboard.writeText 没权限会一直挂起，「分享 = 复制链接」的钮连失败 toast 都不出，点击走查会误报成死控件。
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(base).origin }).catch(() => {})
  if (!login) return { context, notes: [] }
  // cookie + 按源分的 localStorage（后台）：直接写进 context，不用先开游客首页。
  if (login.cookies?.length) {
    await context.addCookies(login.cookies)
    await context.addInitScript((storage) => {
      try {
        const slots = storage[location.origin]
        if (!slots) return
        for (const [key, value] of Object.entries(slots)) if (localStorage.getItem(key) === null) localStorage.setItem(key, String(value))
      } catch { /* 拿不到 localStorage 的页面不管 */ }
    }, login.storage || {})
    // 后台的按钮权限是首页布局调完 menus 才写进 localStorage 的（现货老后台 ADMIN_ACTIONY，views/home/index.vue）：新开的无头浏览器
    // 直接打开深层页时它还是空的，按权限显示的 tab / 按钮全不出来（aven 11-17 PR-01723 pre：账号有 agentSubUserList，「经纪人」tab 却没有）。
    // 先进一次首页让页面自己存好，不在这里照抄页面的权限处理。
    const notes = []
    const warm = await context.newPage()
    try {
      await warm.goto(`${base}/`, { waitUntil: 'domcontentloaded', timeout: FIRST_PAGE_TIMEOUT_MS })
      await warm.waitForLoadState('networkidle', { timeout: IDLE_TIMEOUT_MS }).catch(() => {})
    } catch (error) {
      notes.push(`后台首页预热没打开（${String(error?.message || error).split('\n')[0].slice(0, 80)}），按权限显示的 tab / 按钮可能缺`)
    } finally {
      await warm.close().catch(() => {})
    }
    if (!Object.keys(login.slots || {}).length) return { context, notes }
  }
  const page = await context.newPage()
  const notes = []
  try {
    await page.goto(`${base}/`, { waitUntil: 'domcontentloaded', timeout: firstLoad ? FIRST_PAGE_TIMEOUT_MS : PAGE_TIMEOUT_MS })
    await page.waitForLoadState('networkidle', { timeout: IDLE_TIMEOUT_MS }).catch(() => {})
    const visitor = await page.evaluate(({ slots, visitorKey }) => {
      for (const [key, value] of Object.entries(slots)) localStorage.setItem(key, String(value))
      return visitorKey ? localStorage.getItem(visitorKey) : 'n/a'
    }, { slots: login.slots, visitorKey: CONFIG.visitorKey })
    if (!visitor) notes.push(`以游客身份打开首页后没拿到 ${CONFIG.visitorKey}，登录后的请求可能验签失败`)
    if (login.note) notes.push(login.note)
  } catch (error) {
    notes.push(`登录前的游客首页没打开：${String(error?.message || error).split('\n')[0].slice(0, 120)}`)
  } finally {
    await page.close()
  }
  // 首页可能跳到别的源（11-11 实测 https://www.site-dev.example/ 跳 http://www.site-dev.example/zh-CN），游客首页那次就写进了别的源的 localStorage，
  // 被查的页面仍是游客、被踢去登录页。这里再挂一个只认 base 源的初始化脚本：该源之后第一次加载页面、应用脚本跑之前写一次槽位（打戳，不反复覆盖应用后来的改动）。
  const stamp = createHash('sha256').update(JSON.stringify(login.slots)).digest('hex').slice(0, 16)
  await context.addInitScript(({ slots, origin, stamp: mark }) => {
    try {
      if (location.origin !== origin || localStorage.getItem('__larkVerifyLogin') === mark) return
      for (const [key, value] of Object.entries(slots)) localStorage.setItem(key, String(value))
      localStorage.setItem('__larkVerifyLogin', mark)
    } catch { /* 拿不到 localStorage 的页面（about:blank 等）不管 */ }
  }, { slots: login.slots, origin: new URL(base).origin, stamp })
  return { context, notes }
}

const runCheck = async (opts) => {
  if (!opts.paths.length) throw new Error('check 要给至少一个页面路径，如 / 或 /room/260')
  const sweepRefused = readOnlySweepError({ clickSweep: opts.clickSweep })
  if (sweepRefused) throw new Error(sweepRefused)
  let base = opts.base
  let log = null
  let firstLoad = false
  if (!base) {
    if (!opts.cwd) throw new Error('check 要 --cwd <工作区>（本地起服务）或 --base <站点>（查已部署的）')
    const server = await ensureServer({ cwd: opts.cwd, wait: true, fixedPort: opts.port })
    base = `http://127.0.0.1:${server.port}`
    log = server.log
    firstLoad = server.fresh
  }
  // 本地检查时同时打开已部署站点（verify.compareBase）同一页比对，标出哪些问题那边本来就有（不是本次改动带来的）；没配就只看本地。
  const compareBase = opts.base || opts.noCompare ? null : COMPARE_BASE
  const { chromium } = loadPlaywright()
  const login = opts.login ? await runLogin({ base, siteBase: opts.base || null }) : null
  const [width, height] = String(opts.viewport || '1440x900').split('x').map(Number)
  const viewport = { width: width || 1440, height: height || 900 }
  const browser = await chromium.launch({ headless: true, executablePath: findChromium() })
  let total = 0
  let fresh = 0
  try {
    const [local, site] = await Promise.all([
      newContext({ browser, base, login, viewport, firstLoad }),
      compareBase ? newContext({ browser, base: compareBase, login, viewport, firstLoad: false }) : null,
    ])
    if (login) firstLoad = false // 登录前的游客首页已经把首屏编译做掉
    for (const note of [...local.notes, ...(site?.notes || []).map((item) => `${LABEL} 站点：${item}`)]) console.log(`· ${note}`)
    console.log(`页面检查：${opts.base ? `已部署站点 ${base}` : `本地 ${CONFIG.localDev.join(' ')} ${base}（${opts.cwd}）`}，${login ? `已登录测试号${login.uid != null ? `（uid ${login.uid}）` : ''}` : '未登录'}${compareBase ? `，同时比对已部署的 ${compareBase}` : ''}`)
    for (const [index, path] of opts.paths.entries()) {
      const [result, siteResult] = await Promise.all([
        checkPage({ context: local.context, base, path, opts, log, firstLoad: firstLoad && index === 0 }),
        site ? checkPage({ context: site.context, base: compareBase, path, opts: { ...opts, expect: [], wait: null }, log: null, firstLoad: false }) : null,
      ])
      await annotateResources({ result, site: siteResult, compareBase })
      const counted = report({ result, site: siteResult })
      total += counted.total
      fresh += counted.fresh
    }
  } finally {
    await browser.close()
  }
  if (!total) console.log('结论：通过')
  else if (compareBase) console.log(`结论：有 ${total} 处问题，其中本地新出现 ${fresh} 处、${LABEL} 上本来就有 ${total - fresh} 处。本地新出现的要处理；${LABEL} 上也有的不是本次改动带来的，但这次要修的如果正是它，说明还没修好。`)
  else console.log(`结论：有 ${total} 处问题（见上）`)
  return total ? 1 : 0
}

/* ------------------------------ 入口 ------------------------------ */

const main = async () => {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.cmd === '__warm') return warmUp(opts.cwd)
  if (opts.cmd === 'start') {
    if (!opts.cwd) throw new Error('start 要 --cwd <工作区>')
    const server = await ensureServer({ cwd: opts.cwd, wait: false, fixedPort: opts.port })
    console.log(`本地服务${server.fresh ? '已在后台启动' : '已在跑，直接复用'}：http://127.0.0.1:${server.port}（日志 ${server.log}）。改完代码直接 check，不用等。`)
    return 0
  }
  if (opts.cmd === 'check') return runCheck(opts)
  if (opts.cmd === 'stop') {
    if (!opts.cwd) throw new Error('stop 要 --cwd <工作区>')
    const stopped = await stopServer(dirOf(opts.cwd), { reason: '任务结束' })
    if (!stopped) console.log('这个工作区没有在跑的本地服务')
    return 0
  }
  if (opts.cmd === 'status') {
    await reapStale()
    const rows = existsSync(STATE_ROOT) ? readdirSync(STATE_ROOT).map((name) => readState(join(STATE_ROOT, name))).filter(Boolean) : []
    console.log(rows.length ? rows.map((row) => `端口 ${row.port}  pid ${row.pid}  起于 ${row.startedAt}  ${row.cwd}`).join('\n') : '没有在跑的本地服务')
    return 0
  }
  console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((line) => /^ \*   node /.test(line)).map((line) => line.slice(3)).join('\n'))
  return 2
}

// 直接运行才执行（单测 import 纯函数时不跑）。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code ?? 0), (error) => {
    console.error(`验证工具出错：${error?.message || error}`)
    process.exit(2)
  })
}
