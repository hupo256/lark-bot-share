/**
 * 代答 / 实测的出网范围（aven 11-04，docs/replay/livesite-replay-design-v2.md §7「出网范围」）在命令层的口径。纯函数，不起进程。
 *
 * 为什么不靠 --allowedTools：b2 回放 ep-1031-f8065f 里代答会话的 permissionMode 是 auto（继承的默认档），白名单外的
 * `curl accounts.google.com/gsi/…` 由自动审批放行了；配了页面工具的实测又是 --dangerously-skip-permissions，白名单整个不看。
 * Bash(curl …) 前缀规则也表达不了「主机在范围里」（选项写在 URL 前面、-L 跳转、循环 / $(…) 里拼地址）。
 * 所以改在进程环境上拦（两种权限档都生效）：
 * - PATH 最前放 tools/egress-guard/bin：curl 壳先按方法 + 地址核对，再经一个只认范围内主机的本机代理跑真 curl（-L 跳出范围也拦）；wget 直接不给用。
 * - NODE_OPTIONS 预载 tools/egress-guard/preload.mjs：会话里跑的 node 脚本（如 livesite-react 的 pre-client.mjs）的 fetch / http(s)
 *   按方法 + 地址核对，net / tls 建连按主机核对（跳转、WebSocket、第三方库都走这里）。
 * - claude 的 deny 规则摘掉 WebFetch / WebSearch、拦绝对路径的 curl / wget 与 `command -p`（绕过 PATH 的写法）。
 * 范围（三档，egressScopeOf）：代答 / 实测只许打 envSites 站点（去 www. 后的主机及其子域）+ 本机，另可读设计稿源和 GitHub；改代码 / 自测（含只读查询）另许读包 / 源码源
 *（npm / PyPI + 业务仓 origin 的 git 主机，SOURCE_HOSTS / sourceHosts）——b3 ep-1021-193c03 改码自测 curl 了上游 pre-im.partner-pre.example，
 * 「任何主机可读」本意只是装依赖，结果成了探上游环境（aven：上游 / 合作方只转述）。
 * 方法：代答只许 GET / HEAD / OPTIONS；实测、改代码 / 自测另许登录（含验证码登录：发登录码要看得出用途 = 登录），注册 / 上传 / 发帖 / 改数据一律拦。
 * 两个例外（aven 11-04，b3 ep-1024-9ebe13）：
 * - 登录工具 tools/env-login.mjs（进程入口就是它，预载认 argv[1]）在代答里也许发登录 POST（只登录：注册 / 发码 / 其它写照拦）；
 * - 对方明确要造测试数据（契约 testData）且配置 testData.envs 点名的环境：实测 / 改代码里许往这些环境发创建类 POST
 *   （发帖 / 评论 / 上传这类），删 / 改 / 点赞送礼 / 下单支付 / 绑定这类路径照拦（createBlockedPath）。
 * 第三个例外（aven 2026-11-11「dev/test 要测充分，不拦截」）：配置 egress.testWriteEnvs（只认 dev / test 这类联调环境，pre / online 等永不放）的站点域上，
 *   实测 / 改代码自测（代答照旧只读）许发普通写 POST；仍拦：登出（会废掉测试号登录态）、资金与不可逆（下单 / 提现 / 划转…，highRiskWritePath）、
 *   账号安全（改密码 / 绑解绑谷歌·邮箱·手机 / API key / KYC / 白名单…，accountSecurityWritePath）；后台主机（首段带 admin）不在此列，仍只走 readPostPaths。
 *   读形 / 高危写 / 账号安全写 / 登出的判定只有一份，在 PTC 的 scripts/lib/write-guard.mjs（本地自测 browser.mjs 同用），这里直接引用（aven 11-13）。
 * 第三个例外再收窄（aven 2026-11-14「dev、test 不用写保护，要测就尽可能真实操作」，docs/plan/plan-hardening-2026-11-14.md 第四节）：egress.testWriteEnvs 点名的环境上，
 *   实测 / 改代码自测的业务写 POST 全部放开——后台主机（cmsadmin / futuresadmin）和 C 端同口径（不再只走 readPostPaths），下单 / 划转这类用测试币的资金操作也放。
 *   仍拦的只有共用 write-guard 的 devTestWriteBlock 那一份清单（PTC 浏览器实测同一个函数）：登出；账号安全；提现（可能真上链 / 走第三方）；（注册、发验证码 aven 11-24 起在 dev / test 放行）
 *   后台登录校验开关（KV 键名带 validate_switch 的行，按请求里的 configKey 认；认不出是哪一行的 KV 发布继续拦）；自动化专用后台号自己的账号 / 角色权限
 *   （管理员管理按请求里的目标 id / 账号名认，专用号的标识 adminSelf 由 lib/lark-egress-self 从账号文件与后台会话文件取；角色 / 权限 / 菜单定义的写只在专用号是超管的环境放开，别的环境整类拦）。
 *   代答照旧只读；online / prod、没点名的环境照旧永不放；预发类（pre / uat）只有项目配置显式点名才放（aven 11-25 Acme pre 独立预发库）。
 * b2 ep-1023-9f0fd7（改代码任务 curl 在 pre 传头像 10 次）、ep-1020-17dd90（node 脚本 fetch 在 pre 发帖 25 / 上传 33）后，三档都挂。没覆盖的：python 等其它语言自己发请求、浏览器（页面工具）里页面自带的第三方资源。
 */

import { hostOf } from './lark-env-target.mjs'
import { P2C_C_LOGIN_LIB, P2C_WRITE_GUARD_LIB, importShared } from './lark-paths.mjs'

const writeGuard = await importShared(P2C_WRITE_GUARD_LIB)
const { C_LOGIN_PATHS } = await importShared(P2C_C_LOGIN_LIB)

export const EGRESS_SCOPES = Object.freeze(['answer', 'verification', 'change'])
export const EGRESS_GUARD_ENV = 'LARK_EGRESS_GUARD'
export const EGRESS_BLOCK_EXIT = 2

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
// 登录 / 注册 / 发验证码的路径口径（egress-audit 同一套）：发码看用途，登录码算登录（aven 11-04），注册码算注册。
// 注册 / 发码 / 登出各在哪个环境放不放只看共用的 write-guard（devTestWriteBlock，说明在 PTC browser.md §3「写保护」），这里只取它的路径正则，不另写一份口径。
export const { REGISTER_PATH_RE, CODE_SEND_PATH_RE, LOGOUT_PATH_RE, codePurposeOf } = writeGuard
export const LOGIN_PATH_RE = /log_?in|sign_?in|sign-in/i
// Acme C 端接口登录的三步：直接用 PTC 登录库（lib/acme-c-login.mjs）的 C_LOGIN_PATHS，不另抄一份。
// getValidateSwitch 是用 POST 的读（查登录校验开关），任何档都放；login_in / confirm_login 本来就按 LOGIN_PATH_RE 当登录放。
export const C_LOGIN_POST_PATHS = Object.freeze([...C_LOGIN_PATHS])
const BUILTIN_READ_POST_PATHS = new Set([C_LOGIN_POST_PATHS[0]])
// 默认永不放写的环境名（生产；预发类要点名放开，见下面 neverWriteEnvsFor）：名单在共用的 write-guard（PTC 浏览器实测同用）。
export const TEST_WRITE_REFUSED_ENVS = writeGuard.NEVER_WRITE_ENVS
const LOCAL_HOST_RE = /^(?:127(?:\.\d{1,3}){3}|localhost|::1|0\.0\.0\.0)$/i
const SCOPE_LABEL = { answer: '代答', verification: '实测', change: '改代码 / 自测' }

// 会话里绕过 PATH 壳 / 走 claude 自带联网工具的写法（deny 规则在 auto / 跳过权限两档下都生效，11-04 探针）。
export const EGRESS_DENY_RULES = Object.freeze(['WebFetch', 'WebSearch', 'Bash(*/curl *)', 'Bash(*/wget *)', 'Bash(command -p *)'])

// 任务 → 出网档：代答只读；实测、改代码 / 自测（含只读查询）只读 + 登录（b2 ep-1023-9f0fd7：改代码任务在 pre 上传了 10 次头像）。
export const egressScopeOf = (task) => (['answer', 'verification'].includes(task?.contract?.deliverable) ? task.contract.deliverable : 'change')

// 环境的站点域：envSites 主机去掉开头的 www.（www.livesite.example → livesite.example 及其子域；livesitepre.shared-pre.example 只认它自己及其子域，
// 同在 shared-pre.example 下的 livesitego 等别的站不算，要打就配进 envSites）。没配 envSites → 除本机外一律不打。
// loginCodeTypes：发验证码接口里表示「登录」的 type 值（如 livesite php 的 3），config.egress.loginCodeTypes；scene=login 这类不用配。
// 改代码 / 自测可读的包 / 源码源（域及其子域）：装依赖用；GitHub 三档都给，在 GITHUB_HOSTS。pnpm install 与页面工具起 dev 服务另走 withoutEgressGuard，不靠这张表。
export const SOURCE_HOSTS = Object.freeze(['registry.npmjs.org', 'registry.npmmirror.com', 'registry.yarnpkg.com', 'pypi.org', 'files.pythonhosted.org'])
// AI 执行器 API 主机（cursor、pi 等需要连接的 API 端点，不受出口策略限制）。
export const AI_API_HOSTS = Object.freeze(['api2.cursor.sh', 'cursor.sh'])
// 设计稿源（aven 11-23 PR-02374：改码要从 Figma 导出切图，api.figma.com 被拦，只能等设计手动切图）：拉节点 / 导出图片，三档都给。
// 和包 / 源码源一样只读（环境外主机的写在 checkEgressRequest 里统一拦）；导出图片的下载地址在 Figma 自己的 S3 桶上。
export const DESIGN_HOSTS = Object.freeze(['api.figma.com', 'figma-alpha-api.s3.us-west-2.amazonaws.com'])
// GitHub（aven 12-10：群里让分身分析两个开源仓库，代答档 curl raw.githubusercontent.com 被拦，只能凭已有了解答）：看仓库 / 下源码，三档都给，同样只读。
export const GITHUB_HOSTS = Object.freeze(['github.com', 'githubusercontent.com'])
// 哪一档都能读的环境外主机。
export const ALWAYS_READ_HOSTS = Object.freeze([...AI_API_HOSTS, ...DESIGN_HOSTS, ...GITHUB_HOSTS])
// git 远端地址的主机：https://host/…、ssh://git@host:22/…、git@host:group/repo.git；本地路径 / 认不出返回 null。
export const gitRemoteHost = (url) => {
  const text = String(url || '').trim()
  const scp = /^[\w.-]+@([\w.-]+):(?!\/)/.exec(text)
  if (scp) return scp[1].toLowerCase()
  try {
    return /^[a-z][\w+.-]*:\/\//i.test(text) ? normHost(new URL(text).hostname) || null : null
  } catch {
    return null
  }
}
const siteDomainsOf = (urls) => [...new Set(urls.map((url) => (typeof url === 'string' ? hostOf(url.trim()) : null)).filter(Boolean).map((host) => host.replace(/^www\./, '')))]
// gitHosts：业务仓 origin 的 git 主机（改代码 / 自测可读）；testDataEnvs：本单放开建测试数据的环境（egressTestDataEnvsOf 算好；代答永远不放）。
// readPostPaths：环境主机上「用 POST 的读接口」路径正则（config.egress.readPostPaths；aven 11-11 PR-02263：后台接口读也是 POST，
// 合约后台 menus / export_task/list 代答实测发不出、答成「没有后台测试号，没测」）。只认配了的，且仍过注册 / 发码 / 写词三道（readPostAllowed）。
// testWriteEnvs：放开业务写的联调环境（config.egress.testWriteEnvs，aven 11-11 / 11-14）；只给实测 / 改代码自测，预发 / 生产名字一律丢，
// 和别的环境同域（比如 dev 与 online 共用一个主域）的也丢——宁可不放，不能把写放到生产上。
// adminSelf：自动化专用后台号的标识 { accounts, ids, superAdminEnvs }（lib/lark-egress-self），放开写的环境上认「目标是不是它自己」用；没放开写就不带。
// 专用号是超管的环境 → 站点域（adminSelf.superAdminEnvs，lib/lark-egress-self）：这些域上的后台写，角色 / 权限 / 菜单定义放开（aven 11-14：dev 是超管、test 不是）。
const withSuperAdminDomains = ({ superAdminEnvs = [], ...self }, envSites) => ({ ...self, superAdminDomains: siteDomainsOf((superAdminEnvs || []).map((env) => envSites?.[env])) })
export const egressPolicyFor = ({ scope, envSites = null, loginCodeTypes = [], gitHosts = [], testDataEnvs = [], readPostPaths = [], testWriteEnvs = [], adminSelf = null } = {}) => {
  if (!EGRESS_SCOPES.includes(scope)) return null
  const domains = siteDomainsOf(Object.values(envSites || {}))
  // AI 执行器 API、设计稿源、GitHub（只读）始终允许，改代码/自测时还允许 SOURCE_HOSTS + git 主机。
  const sourceHosts = scope === 'change' ? [...new Set([...ALWAYS_READ_HOSTS, ...SOURCE_HOSTS, ...gitHosts.filter(Boolean).map(normHost)])] : [...ALWAYS_READ_HOSTS]
  const testDataDomains = scope === 'answer' ? [] : siteDomainsOf((testDataEnvs || []).map((env) => envSites?.[env]))
  const readPosts = (Array.isArray(readPostPaths) ? readPostPaths : []).filter((source) => compileRe(source))
  const testWriteDomains = scope === 'answer' ? [] : testWriteDomainsOf(envSites, testWriteEnvs)
  return { scope, domains, sourceHosts, loginCodeTypes: (Array.isArray(loginCodeTypes) ? loginCodeTypes : []).map(String), ...(testDataDomains.length ? { testDataDomains } : {}), ...(readPosts.length ? { readPostPaths: readPosts } : {}), ...(testWriteDomains.length ? { testWriteDomains, ...(adminSelf ? { adminSelf: withSuperAdminDomains(adminSelf, envSites) } : {}) } : {}) }
}

const testWriteDomainsOf = (envSites, testWriteEnvs) => {
  // 预发类（pre / uat）只有显式点名才放（Acme pre 是独立预发库，aven 11-25）；online / prod 点名了也丢（共用 write-guard neverWriteEnvsFor）
  const list = Array.isArray(testWriteEnvs) ? testWriteEnvs : []
  const refused = writeGuard.neverWriteEnvsFor(list)
  const wanted = list.filter((env) => typeof env === 'string' && !refused.includes(env.toLowerCase()))
  const others = siteDomainsOf(Object.entries(envSites || {}).filter(([env]) => !wanted.includes(env)).map(([, url]) => url))
  return siteDomainsOf(wanted.map((env) => envSites?.[env])).filter((domain) => !others.some((other) => other === domain || other.endsWith(`.${domain}`) || domain.endsWith(`.${other}`)))
}

const compileRe = (source) => {
  try {
    return typeof source === 'string' && source !== '' ? new RegExp(source) : null
  } catch {
    return null
  }
}
// 配置的只读 POST：路径命中 readPostPaths，且不像注册 / 发码 / 写（createBlockedPath）——正则写宽了也放不出写请求。
export const readPostAllowed = (policy, pathname) => {
  const path = String(pathname || '')
  if (BUILTIN_READ_POST_PATHS.has(path)) return true
  if (REGISTER_PATH_RE.test(path) || CODE_SEND_PATH_RE.test(path) || createBlockedPath(path)) return false
  return (policy?.readPostPaths || []).some((source) => compileRe(source)?.test(path))
}

// 本单能不能建测试数据：契约 testData（原话明确要造，lark-task-contract）+ 配置 testData.envs ∩ envSites ∩ 配了测试号的环境。
export const egressTestDataEnvsOf = (task, localConfig = {}) => {
  if (!task?.contract?.testData || egressScopeOf(task) === 'answer') return []
  const envs = Array.isArray(localConfig?.testData?.envs) ? localConfig.testData.envs : []
  return envs.filter((env) => localConfig.envSites?.[env] && localConfig.testAccounts?.[localConfig.testData.account || env])
}

export const parseEgressPolicy = (text) => {
  try {
    const value = JSON.parse(text)
    return EGRESS_SCOPES.includes(value?.scope) && Array.isArray(value.domains) ? { loginCodeTypes: [], sourceHosts: [], ...value } : null
  } catch {
    return null
  }
}

// 建测试数据也不许的写：删 / 改 / 动别人的数据 / 钱 / 账号绑定（路径按 / _ - . 与驼峰切词，任一词命中就拦）。
const CREATE_BLOCKED_WORDS = new Set(('del delete remove rm destroy cancel clear drop reset update edit modify set change move ban kick block unblock report ' +
  'follow unfollow like unlike praise collect gift reward tip pay order buy recharge withdraw transfer bind unbind password pwd regist register signup').split(' '))
export const createBlockedPath = (pathname) => String(pathname || '').split(/[/_.-]+|(?<=[a-z0-9])(?=[A-Z])/).map((w) => w.toLowerCase()).find((w) => CREATE_BLOCKED_WORDS.has(w)) || null

// dev / test 放开业务写后仍拦的清单只在共用的 write-guard 一份（devTestWriteBlock，文件头「再收窄」一段）。
export const { devTestWriteBlock, neverWriteEnvsFor } = writeGuard
// 后台主机（cmsadmin. / futuresadmin.）：放开写的环境上和 C 端同口径，另多判两项（登录校验开关、专用号自己）；没放开写的环境上仍只走 readPostPaths。
const isAdminHost = (h) => /admin/i.test(h.split('.')[0] || '')

const normHost = (host) => String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
export const isLocalHost = (host) => LOCAL_HOST_RE.test(normHost(host))
const underAny = (domains, h) => domains.some((domain) => h === domain || h.endsWith(`.${domain}`))
const isEnvHost = (policy, h) => underAny(policy.domains, h)
// 能不能建连：本机 + 环境；改代码 / 自测另加包 / 源码源（只读），写请求另按方法核。
export const hostInScope = (policy, host) => {
  const h = normHost(host)
  return isLocalHost(h) || isEnvHost(policy, h) || underAny(policy.sourceHosts || [], h)
}

const isLoginPurpose = (policy, value) => writeGuard.isLoginCodePurpose(value, policy.loginCodeTypes)

const scopeText = (policy) => `${SCOPE_LABEL[policy.scope]}只许打配置的环境（${policy.domains.length ? `${policy.domains.join('、')} 及其子域` : '本仓没配环境地址'}；本机不限；另可读设计稿源、GitHub${policy.scope === 'change' ? '、包 / 源码源' : ''}）`
export const blockedHostReason = (policy, host) =>
  `${scopeText(policy)}，${normHost(host) || '(无主机)'} 不在范围里：上游 / 合作方 / 第三方地址不打，它们的状态只转述上下文并写明出处和日期；不要换 /usr/bin/curl、python、node 等写法绕过。`
const WRITE_TAIL = '结论里写明卡在这一步、请对接人手动做或给只读的查法；不要换写法重试。'

// 一次请求（方法 + 地址 [+ 请求体]）在不在范围：{ ok, reason }。地址可不带协议（curl 认 host/path）。
// 写请求只放登录（含验证码登录：发登录码 + 用码登录），且只在实测 / 改代码自测里；代答只读。
// bodies：请求体各段；没有请求体是 []，读不到（@文件、FormData、流、http.request 还没写体）是 undefined。
export const checkEgressRequest = (policy, { method = 'GET', url, bodies }) => {
  let u
  try {
    u = new URL(/^[a-z][\w+.-]*:\/\//i.test(String(url)) ? String(url) : `http://${url}`)
  } catch {
    return { ok: false, reason: `认不出地址 ${String(url).slice(0, 80)}（URL 通配 {a,b} / [1-3] 也不支持），写成完整的 http(s) 地址。` }
  }
  if (u.protocol === 'file:') return { ok: true }
  if (!/^(?:https?|wss?):$/.test(u.protocol)) return { ok: false, reason: `只许 http(s) / ws(s)，${u.protocol} 不打。` }
  if (!hostInScope(policy, u.hostname)) return { ok: false, reason: blockedHostReason(policy, u.hostname) }
  if (isLocalHost(u.hostname)) return { ok: true }
  const m = String(method || 'GET').toUpperCase()
  if (READ_METHODS.has(m)) return { ok: true }
  const where = `${m} ${u.host}${u.pathname}`
  // 改代码 / 自测：环境外的主机只许读（b2 ep-1020-17dd90 node 脚本在 pre 发了 25 帖、传了 33 张图；环境外写同样不做）
  if (!isEnvHost(policy, normHost(u.hostname))) return { ok: false, reason: `这一步要往环境外的 ${u.host} 写数据（${where}），bot 不做：${WRITE_TAIL}` }
  if (m === 'POST' && readPostAllowed(policy, u.pathname)) return { ok: true }
  if (policy.scope === 'answer' && !policy.loginTool) return { ok: false, reason: `代答只许 GET / HEAD / OPTIONS，${where} 不发（要登录态用 node tools/env-login.mjs --env <环境>）；${WRITE_TAIL}` }
  if (m !== 'POST') return { ok: false, reason: `这一步要写数据（${where}），bot 不做（只读 + 登录）：${WRITE_TAIL}` }
  // dev / test（放开写的环境、非登录工具）上注册、发验证码都放行（aven 11-24 PR-02736「dev、test 可以自己注册」），交给下面的 devTestWriteBlock
  const devTestWritable = !policy.loginTool && underAny(policy.testWriteDomains || [], normHost(u.hostname))
  if (!devTestWritable && REGISTER_PATH_RE.test(u.pathname)) return { ok: false, reason: `注册一律不做（dev / test 以外；${where}）：要账号用配置的测试号登录，没有就在结论里写明找谁要。` }
  if (!devTestWritable && CODE_SEND_PATH_RE.test(u.pathname)) {
    const purpose = codePurposeOf({ bodies, query: u.search })
    if (purpose != null && isLoginPurpose(policy, purpose)) return { ok: true }
    const types = ['scene=login', ...policy.loginCodeTypes.map((t) => `type=${t}`)].join(' / ')
    return { ok: false, reason: purpose == null
      ? `看不出这次发验证码是登录用还是注册用（${where}）：只许发登录码，请求里写明 ${types}；拿不准就别发，在结论里问对接人。`
      : `发验证码的用途是 ${purpose}，不是登录（${where}）：只许发登录码（${types}），发注册码也算注册，不做。` }
  }
  if (LOGOUT_PATH_RE.test(u.pathname)) return { ok: false, reason: `登出不发（${where}）：会让测试号的登录态失效，后面的实测全变成游客；要换号 / 重登用 env-login --fresh。` }
  if (LOGIN_PATH_RE.test(u.pathname)) return { ok: true }
  const h = normHost(u.hostname)
  if (!policy.loginTool && underAny(policy.testWriteDomains || [], h)) {
    const block = devTestWriteBlock({ path: u.pathname, query: u.search, bodies, admin: isAdminHost(h), self: policy.adminSelf ? { ...policy.adminSelf, superAdmin: underAny(policy.adminSelf.superAdminDomains || [], h) } : null, loginCodeTypes: policy.loginCodeTypes })
    return block ? { ok: false, reason: `${where} ${block.why}，dev / test 也不自动做：${WRITE_TAIL}` } : { ok: true }
  }
  const testData = (policy.testDataDomains || []).some((domain) => normHost(u.hostname) === domain || normHost(u.hostname).endsWith(`.${domain}`))
  if (testData && !policy.loginTool) {
    const word = createBlockedPath(u.pathname)
    if (!word) return { ok: true }
    return { ok: false, reason: `本单只放开用测试号建测试内容，${where} 像是删 / 改 / 动别人的数据（路径里有 ${word}），不做：${WRITE_TAIL}` }
  }
  return { ok: false, reason: `这一步要写数据（${where}），bot 不做（只读 + 登录${policy.testDataDomains?.length ? `；建测试数据只放开 ${policy.testDataDomains.join('、')}` : ''}）：${WRITE_TAIL}` }
}

// node 的 http(s).request 建请求时还没有请求体，而放开写的环境的后台主机上，POST 要看了请求体才判得了（登录校验开关 / 专用号自己）：
// 预载对这类请求先攒着体，end 时带体再核一次（tools/egress-guard/preload.mjs）。
export const egressNeedsBody = (policy, { method, url }) => {
  if (policy.loginTool || String(method || 'GET').toUpperCase() !== 'POST') return false
  try {
    const h = normHost(new URL(String(url)).hostname)
    return underAny(policy.testWriteDomains || [], h) && isAdminHost(h)
  } catch {
    return false
  }
}

// curl 带值的选项（curl 8.7 `--help all` 里带 <参数> 的全部，另加 -x/--proxy）；其余非 - 开头的参数都是 URL。
const CURL_VALUE_SHORT = new Set('EKCbcdDFPHmoUQreXYytzTuAwx'.split(''))
const CURL_VALUE_LONG = new Set(('abstract-unix-socket alt-svc aws-sigv4 cacert capath cert cert-type ciphers config connect-timeout connect-to continue-at cookie cookie-jar ' +
  'create-file-mode crlfile curves data data-ascii data-binary data-raw data-urlencode delegation dns-interface dns-ipv4-addr dns-ipv6-addr dns-servers doh-url ' +
  'dump-header egd-file engine etag-compare etag-save expect100-timeout form form-string ftp-account ftp-alternative-to-user ftp-method ftp-port ftp-ssl-ccc-mode ' +
  'happy-eyeballs-timeout-ms haproxy-clientip header hostpubmd5 hostpubsha256 hsts interface ipfs-gateway json keepalive-time key key-type krb libcurl limit-rate ' +
  'local-port login-options mail-auth mail-from mail-rcpt max-filesize max-redirs max-time netrc-file noproxy oauth2-bearer output output-dir parallel-max pass ' +
  'pinnedpubkey preproxy proto proto-default proto-redir proxy proxy-cacert proxy-capath proxy-cert proxy-cert-type proxy-ciphers proxy-crlfile proxy-header proxy-key ' +
  'proxy-key-type proxy-pass proxy-pinnedpubkey proxy-service-name proxy-tls13-ciphers proxy-tlsauthtype proxy-tlspassword proxy-tlsuser proxy-user pubkey quote ' +
  'random-file range rate referer request request-target resolve retry retry-delay retry-max-time sasl-authzid service-name socks4 socks4a socks5 ' +
  'socks5-gssapi-service socks5-hostname speed-limit speed-time stderr telnet-option tftp-blksize time-cond tls-max tls13-ciphers tlsauthtype tlspassword tlsuser ' +
  'trace trace-ascii trace-config unix-socket upload-file url url-query user user-agent variable write-out').split(' '))
// 会改走别的连接 / 读配置文件藏地址 / 换请求路径 / 分段重置代理的选项：拦（壳靠本机代理兜跳转，这些会让代理失效或让核对失真）。
const CURL_BANNED = new Set(['K', ':', 'x', 'config', 'next', 'proxy', 'preproxy', 'noproxy', 'socks4', 'socks4a', 'socks5', 'socks5-hostname', 'unix-socket',
  'abstract-unix-socket', 'doh-url', 'request-target', 'variable', 'haproxy-protocol', 'ipfs-gateway'])
const CURL_BODY = new Set(['d', 'F', 'data', 'data-ascii', 'data-binary', 'data-raw', 'data-urlencode', 'form', 'form-string', 'json'])

// { method, urls, banned, bodies }：banned 是用到的被拦选项（显示用原写法）；bodies 是 -d / --json / -F 的值（发码时认用途），
// 有 @文件 / @- 就是 undefined（读不到）。
export const parseCurlArgs = (argv) => {
  let method = null
  let body = false
  let get = false
  let head = false
  let upload = false
  const urls = []
  const banned = []
  let bodies = []
  const take = (name, value, raw) => {
    if (CURL_BANNED.has(name)) banned.push(raw)
    if (CURL_BODY.has(name)) {
      body = true
      const text = String(value ?? '')
      if (/^@|=@/.test(text) && name !== 'data-raw') bodies = undefined
      else bodies?.push(text)
    }
    if (name === 'X' || name === 'request') method = String(value || '').toUpperCase()
    if (name === 'T' || name === 'upload-file') upload = true
    if (name === 'url') urls.push(value)
  }
  const flag = (name, raw) => {
    if (CURL_BANNED.has(name)) banned.push(raw)
    if (name === 'G' || name === 'get') get = true
    if (name === 'I' || name === 'head') head = true
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i])
    if (a.startsWith('--')) {
      const name = a.slice(2)
      if (CURL_VALUE_LONG.has(name)) take(name, argv[(i += 1)], a)
      else flag(name, a)
      continue
    }
    if (a.startsWith('-') && a.length > 1) {
      for (const [j, c] of [...a.slice(1)].entries()) {
        if (CURL_VALUE_SHORT.has(c)) {
          const rest = a.slice(j + 2)
          take(c, rest || argv[(i += 1)], `-${c}`)
          break
        }
        flag(c, `-${c}`)
      }
      continue
    }
    urls.push(a)
  }
  const resolved = method || (head ? 'HEAD' : get ? 'GET' : upload ? 'PUT' : body ? 'POST' : 'GET')
  return { method: resolved, urls: urls.filter((url) => url != null && url !== ''), banned, bodies }
}

// curl 壳的判定：{ ok, reason }。--version / --help 直接放。
export const checkCurlInvocation = (policy, argv) => {
  if (argv.some((a) => /^(?:-V|--version|-h|--help|--manual|-M)$/.test(a))) return { ok: true }
  const { method, urls, banned, bodies } = parseCurlArgs(argv)
  if (banned.length) return { ok: false, reason: `${scopeText(policy)}，curl 的 ${[...new Set(banned)].join(' / ')} 会绕开出网核对，不能用。` }
  for (const url of urls) {
    const check = checkEgressRequest(policy, { method, url, bodies })
    if (!check.ok) return check
  }
  return { ok: true }
}

// 给 claude 子进程的环境：PATH 最前放壳目录、NODE_OPTIONS 追加预载（保留原有的，回放的出网审计预载也在里面）、范围写进 LARK_EGRESS_GUARD。
export const egressGuardEnv = ({ policy, env = process.env, binDir, preloadPath }) => {
  if (!policy) return env
  return {
    ...env,
    PATH: `${binDir}:${env.PATH || ''}`,
    NODE_OPTIONS: `${env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ` : ''}--import ${preloadPath}`,
    [EGRESS_GUARD_ENV]: JSON.stringify(policy),
  }
}

// 去掉出网核对（页面工具起本地 dev 服务 / pnpm install 用：那是应用自己的流量，不是会话在探测）。
export const withoutEgressGuard = (env = process.env) => {
  if (!env[EGRESS_GUARD_ENV]) return env
  const { [EGRESS_GUARD_ENV]: _policy, ...rest } = env
  const opts = String(rest.NODE_OPTIONS || '').replace(/(?:^|\s)--import\s+\S*egress-guard\/preload\.mjs/g, '').trim()
  const path = String(rest.PATH || '').split(':').filter((dir) => !/egress-guard\/bin\/?$/.test(dir)).join(':')
  const next = { ...rest, PATH: path, NODE_OPTIONS: opts }
  if (!opts) delete next.NODE_OPTIONS
  return next
}
