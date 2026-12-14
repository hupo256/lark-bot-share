/**
 * Acme 后台管理员登录（配置 testAccounts.<环境>-admin，如 test-admin / dev-admin）。同时满足两个调用契约：
 *   tools/env-login.mjs   login({ base, env, mail, fresh }) → { token, tokens, uid, note }（接口用的 token）
 *   tools/verify-page.mjs login({ base })                    → { slots, cookies, storage, uid, note }（浏览器登录态；环境按 base 的主机认）
 *
 * 登录链路、会话复用、浏览器登录态都在 PTC 的共享库 scripts/lib/acme-admin-login.mjs（lib/lark-paths P2C_ADMIN_LOGIN_LIB，
 * PTC 的 browser.mjs --deployed 同用，只有一份），这里只管：认环境、取账号、定会话文件、报人话。
 *   · 账号：~/.config/prd-to-commit/accounts.json 的 <环境>.admin（aven 11-13：这个号归 bot 和 PTC 专用，他自己用别的号）；配了 <环境>.adminBot 就优先用它。
 *     同一个号再登一次，别处的登录立刻失效（11-13 实测）：所以 bot 和 PTC 用同一份会话文件（PTC 的 sessions/<环境>-admin.json，0600），
 *     每次先探活，活着就复用、失效才重登——两边不各登各的互相踢。
 *   · 这份会话文件就是部署后复测 `selftest.mjs --deployed --admin-session <文件>` 要的格式（不传也默认是它）。
 *   · 只认 PTC browser-sites.json 的 _envHosts 登记的环境（dev / test），和 _readOnlyEnvHosts 登记的只读环境（pre，aven 11-16：
 *     部署后复测要能登 pre 后台看页面、发查询；写照拦——出网核对不放 pre 的写，PTC 的已部署自动化也不认 pre）；online 不自动登录。
 * 只登录：不注册、不绑谷歌、不改数据。密码 / token 不打印、不进 note。
 */
import { readFileSync } from 'node:fs'

import { P2C_ADMIN_LOGIN_LIB, P2C_ADMIN_SPEC_DOC, P2C_BROWSER_SITES, P2C_SELFTEST_TOOL, P2C_TOTP_LIB, importShared, p2cAccountsPath } from '../../lib/lark-paths.mjs'

// env-login 不用自己那份「20 分钟内复用」：token 可能已被别处的登录踢掉，复用不复用由本模块探活后定。
export const sessionReuse = 'module'

// testAccounts 的键 → accounts.json 的环境：test-admin → test。
export const adminEnvOf = (env) => String(env || '').replace(/-admin$/, '')

// 给 verify-page 的识别提示：两个后台主机算我方接口；menus（现货）/ user_info（合约）业务码 0 = 登录态真生效了。
export const verifyHints = Object.freeze({
  appHosts: '^(cmsadmin|futuresadmin)\\.',
  loginProbePath: '/(operate-api/menus|fe-coadmin-api/user_info)$',
})

// 登录后打印给会话的用法（不含 token）。
// 只读环境（pre）的用法：只看、只查，不写 deployed spec、不提交。
export const readOnlyUsageNote = ({ domain, adminEnv }) => [
  `${adminEnv} 是只读环境：能登录、看页面、发查询接口；保存 / 审核 / 删除 / 提交这类写一律被拦，也不跑 deployed spec / selftest --deployed（PTC 不对 ${adminEnv} 跑会真写的自动化）。`,
  `现货后台 https://cmsadmin.${domain}/operate-api/<接口>：头 CSRFToken: __TOKEN__；合约后台 https://futuresadmin.${domain}/fe-coadmin-api/<接口>：头 admin-token: __TOKEN__、admin-inner: 1、-H 'admin-broker-id;'。都是 POST + JSON，用 env-login --curl 发，只放行查询类（menus / user_info / 以 list、detail 结尾的接口）。`,
  `看页面：\`node tools/verify-page.mjs check --base https://cmsadmin.${domain} --login <路径>\`（合约后台换 futuresadmin）；悬停才出现的提示（列头问号、图标 tooltip）加 \`--hover <选择器> --expect <文字>\`，如 \`--hover 'th:has-text("合约余额") .el-icon-question' --expect '新文案'\`；界面已按简体中文打开。要核请求参数就看它记下的接口请求，或照页面的查询接口用 env-login --curl 发一次。`,
  '必须提交 / 改数据才能验证的那一项记「没能验证」，原因写「pre 只读不写」，不换写法重试。',
].join('\n')

export const adminUsageNote = ({ domain, adminEnv, sessionFile }) => [
  `后台接口都是 POST + JSON（-H 'content-type: application/json' -d '{}'）。`,
  `现货后台 https://cmsadmin.${domain}/operate-api/<接口>：头 CSRFToken: __TOKEN__（用 env-login --curl 发，占位由工具换成 token）。`,
  `合约后台 https://futuresadmin.${domain}/fe-coadmin-api/<接口>：头 admin-token: __TOKEN__、admin-inner: 1、admin-broker-id 空值（curl 写 -H 'admin-broker-id;'）；缺 admin-inner 回 10002「用户未登陆」，缺 admin-broker-id 回 500。`,
  '菜单查 menus：data.menuList 里按 atName 找（如 exportTaskCenter），按钮权限在 data.actionY；看不到可能是没配，也可能是本账号没分到权限（superAdminUser=0），结论里两种都写上。',
  'curl / node：实测、改代码的会话里 dev / test 后台的 POST（查、增、删、改）都能发，要测就真提交；只读答疑的会话仍只发配置放行的只读 POST（menus / user_info / list / detail 这类）。',
  '仍被出网核对拦下的写只看共用 write-guard 的 devTestWriteBlock（说明在 PTC browser.md §3「写保护」）：被拦的 curl 退出码 2、带原因，不换写法重试，结论里写明这一步没验到、请人手动点。',
  `要在浏览器里看页面：\`node tools/verify-page.mjs check --base https://cmsadmin.${domain} --login <路径>\`（合约后台换 futuresadmin）；悬停才出现的提示（列头问号、图标 tooltip）加 \`--hover <选择器> --expect <文字>\`，如 \`--hover 'th:has-text("合约余额") .el-icon-question' --expect '新文案'\`；界面已按简体中文打开。`,
  `要真点、真填、真提交（部署后复测）：照 ${P2C_ADMIN_SPEC_DOC} 写一个 deployed = true 的 spec（业务写都真发，不用声明写范围），跑 \`node ${P2C_SELFTEST_TOOL} <需求号> --deployed --env ${adminEnv} --admin-session ${sessionFile} --only <spec 名>\`。`,
].join('\n')

const readJson = (readFile, path) => JSON.parse(readFile(path))
const domainOfBase = (base) => {
  try {
    return new URL(String(base)).hostname.toLowerCase().replace(/^[^.]+\./, '')
  } catch {
    return null
  }
}

// deps（测试注入）：fetchImpl / readFile / freshTotp / lib（共享库模块对象）/ sessionFile / writeFile。登不上返回 { note }（不抛，调用方照 note 报）。
export const login = async ({
  base, env = null, mail = null, fresh = false,
  fetchImpl = fetch, readFile = (path) => readFileSync(path, 'utf8'), freshTotp = null, lib = null, sessionFile: sessionFileOverride = null, writeFile = undefined,
} = {}) => {
  // 对方在消息里给了 C 端账号时 env-login 会借第一个配好的模块（lib/lark-env-login resolveTestAccount）：本模块只管后台，C 端在 acme-c.mjs。
  if (env != null && !/-admin$/.test(String(env))) return { note: `这是后台管理员登录模块，只认 <环境>-admin（如 test-admin）；${env} 的 C 端账号只在 dev / test 自动登录（testAccounts.dev / test 的 acme-c 模块），pre / online 不自动登录，结论里写明测不了、找谁要` }
  const shared = lib || (await importShared(P2C_ADMIN_LOGIN_LIB))
  const domain = domainOfBase(base)
  if (!domain || !shared.adminHostOf(base)) return { note: `后台登录只认 cmsadmin.<域> / futuresadmin.<域>，${base || '(没给站点)'} 不是后台地址` }
  let envHosts
  let readOnlyHosts
  let accounts
  try {
    const sites = readJson(readFile, P2C_BROWSER_SITES)
    readOnlyHosts = sites._readOnlyEnvHosts || {}
    envHosts = { ...(sites._envHosts || {}), ...readOnlyHosts }
    accounts = readJson(readFile, p2cAccountsPath)
  } catch (error) {
    return { note: `读不到后台账号 / 环境配置（${String(error?.message || error).slice(0, 80)}）` }
  }
  const adminEnv = Object.entries(envHosts).find(([, host]) => host === domain)?.[0] || null
  if (!adminEnv) return { note: `后台自动登录只认 ${Object.entries(envHosts).map(([name, host]) => `${name}（${host}）`).join(' / ')}，${domain} 不登：online 不自动登录，结论里写明这部分没登录、测不了` }
  const readOnly = Object.hasOwn(readOnlyHosts, adminEnv)
  if (env != null && adminEnvOf(env) !== adminEnv) return { note: `testAccounts.${env} 的站点是 ${adminEnv} 的（${base}），环境对不上，先对齐配置` }
  const account = shared.pickAdminAccount({ accounts, env: adminEnv })
  if (account.error) return { note: account.error }
  if (mail && ![accounts[adminEnv]?.admin?.account, accounts[adminEnv]?.adminBot?.account].includes(mail)) return { note: `testAccounts.${env || `${adminEnv}-admin`}.mail 和 ${p2cAccountsPath} 的 ${adminEnv}.admin / adminBot 的账号对不上，先对齐配置` }
  const sessionFile = sessionFileOverride || shared.adminSessionFileOf(adminEnv)
  const totp = freshTotp || (await importShared(P2C_TOTP_LIB)).freshTotp
  const result = await shared.ensureAdminSession({ env: adminEnv, domain, sessionFile, account: account.account, password: account.password, totpSecret: account.totpSecret, fresh, fetchImpl, freshTotp: totp, readFile, ...(writeFile ? { writeFile } : {}) })
  if (!result.ok) return { note: result.note }
  const { token, user } = result.session
  const state = shared.adminBrowserState({ domain, token, user })
  return {
    token, tokens: { admin_token: token }, uid: user.user_id ?? null,
    slots: {}, cookies: state.cookies, storage: state.storage,
    sessionFile, reused: result.reused,
    note: readOnly ? readOnlyUsageNote({ domain, adminEnv }) : adminUsageNote({ domain, adminEnv, sessionFile }),
  }
}
