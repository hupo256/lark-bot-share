/**
 * Lark 组件共享的配置与本地 API 鉴权基座：读配置 JSON、与 Gateway 约定的共享密钥及其请求头。
 * gateway / worker / poller 统一复用，避免各自重复 loadConfig 与 x-lark-gateway-secret 拼装。
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { validateForwardedProxy } from './lark-forwarded-mail-proxy.mjs'
import { validateMailRelay } from './lark-mail-relay-routes.mjs'
import { neverWriteEnvsFor } from './lark-egress-policy.mjs'
import { validateTestAccess } from './lark-env-login.mjs'
import { withPtcEnvs } from './lark-env-sites.mjs'
import { larkGatewaySecretPath } from './lark-paths.mjs'

// 环境 → 站点地址 / 能真写的环境以 PTC browser-sites.json 为准，运行配置只补 PTC 没有的（lib/lark-env-sites withPtcEnvs）
export const loadConfig = (configPath, label = 'config') => {
  const absolute = resolve(configPath)
  if (!existsSync(absolute)) throw new Error(`Missing ${label}: ${absolute}`)
  return withPtcEnvs(JSON.parse(readFileSync(absolute, 'utf8')))
}

// 与 gateway 约定的本地 API 共享密钥（**必填**）：gateway 缺此值直接拒绝启动，所有写请求必须带
// x-lark-gateway-secret。「只绑 127.0.0.1」不构成边界——本机任一进程都能 POST 触发改代码 / commit / prune。
export const gatewaySecret = process.env.LARK_GATEWAY_SECRET || ''
// 写请求要带的鉴权头（无密钥时为空对象），供 worker/poller 客户端复用。
// 进程环境里没有时读密钥文件（scripts/lark-bot 的 SECRET_FILE 同一份，同 lib/lark-session-wait gatewaySecretOf）：
// 会话直接 node scripts/lark-claim.mjs 起，环境里没有 LARK_GATEWAY_SECRET，release 读任务回 401（aven 12-06 PR-02374）。
// 只管发出去的头；网关校验 / 启动必填仍只认环境变量。
let fileSecret
const outgoingSecret = () => {
  if (gatewaySecret) return gatewaySecret
  if (fileSecret === undefined) {
    try {
      fileSecret = readFileSync(larkGatewaySecretPath, 'utf8').trim()
    } catch {
      fileSecret = ''
    }
  }
  return fileSecret
}
export const secretHeaders = () => {
  const secret = outgoingSecret()
  return secret ? { 'x-lark-gateway-secret': secret } : {}
}

// 外部投进来的单没给会话时落哪（原 resolveNotifyChatId）11-21 移到去向表 lib/lark-outbound-routes.mjs enqueuedChatIdFor；
// 告警不再用这条链找收信方，只私信负责人（principalChatOf）。

// config.title 只属于 config.project 这一个项目：网关是多项目的（按群名/正文解析项目号），
// 别的项目的任务若也挂上它，卡片与 AI 上下文都会把 PR-02233 叫成 PR-01947 的项目名（2026-10-11 真机）。
// 不匹配时返回 undefined，调用方回落到项目号本身。
export const configTitleFor = (project, config) => (project && project === config?.project ? config.title : undefined)

const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string')
const nonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0

// 启动期配置结构校验（纯函数，便于直测）：返回 { errors, warnings }。
// 不引 ajv——仓库零运行时依赖，且这里要校验的是「字段齐不齐、类型对不对、bugTable 配了就得配全」
// 这类固定形状，手写守卫比拉一个 schema 引擎更轻、错误信息也更贴使用场景。
// errors 由启动方 fail-closed（缺了会让 gateway/poller 静默跑歪，晚炸不如早拒）；warnings 只提示。
// 真值口径全部对齐消费处：poller 用 appToken/tableId/statusField/assigneeField 拉取与过滤，
// writeback 用 statusField patch、doneValue 缺失时优雅跳过（故 doneValue 只告警不阻断）。
export function validateConfig(config) {
  const errors = []
  const warnings = []
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { errors: ['config 必须是对象'], warnings }
  }
  if (!nonEmptyString(config.project)) errors.push('project 必填且为非空字符串（任务路由与日志都依赖它）')
  if (config.title != null && typeof config.title !== 'string') errors.push('title 必须是字符串')
  if (config.botOpenId != null && typeof config.botOpenId !== 'string') errors.push('botOpenId 必须是字符串')
  else if (!config.botOpenId) warnings.push('未配 botOpenId：@机器人 无法判定为直呼，写任务会退化为只读意图分类（见 lark-message）')
  if (config.botAppId != null && typeof config.botAppId !== 'string') errors.push('botAppId 必须是字符串（应用 id，cli_ 开头）')
  else if (!config.botAppId) warnings.push('未配 botAppId：开盖补拉回来的 @机器人 消息（mention id 是 cli_ 应用 id）认不出是在叫 bot')
  // 自愈消息（排空重启自检红等）只私信这一个人；没配就只写日志。ou_ 开头 sendChatMessage 才会走 --user-id。
  if (config.notifyOpenId != null && !(typeof config.notifyOpenId === 'string' && config.notifyOpenId.startsWith('ou_'))) {
    errors.push('notifyOpenId 必须是负责人 open_id（ou_ 开头）：自愈消息只私信这个人')
  } else if (!config.notifyOpenId) warnings.push('未配 notifyOpenId：自愈消息（排空重启自检红等）不私信，只写日志')
  if (config.allowedChatIds != null && config.allowedChatIds !== 'auto' && !isStringArray(config.allowedChatIds)) {
    errors.push('allowedChatIds 必须是 "auto" 或字符串数组')
  }
  for (const key of ['allowedOpenIds', 'taskMentionOpenIds', 'internalNames']) {
    if (config[key] != null && !isStringArray(config[key])) errors.push(`${key} 必须是字符串数组`)
  }
  // 对话层（11-01）的可选键：形状不对就拒绝启动，缺省都有默认值。
  if (config.joinGreeting != null && config.joinGreeting !== false && !nonEmptyString(config.joinGreeting)) errors.push('joinGreeting 必须是 false 或一句非空字符串（进群打招呼）')
  if (config.personaPath != null && !nonEmptyString(config.personaPath)) errors.push('personaPath 必须是非空字符串')
  if (config.docIdentity != null && !['bot', 'user'].includes(config.docIdentity)) errors.push('docIdentity 必须是 bot / user（建 Lark 文档用哪个身份）')
  if (config.holidays != null && (!Array.isArray(config.holidays) || config.holidays.some((day) => !/^\d{4}-\d{2}-\d{2}$/.test(String(day))))) errors.push('holidays 必须是 YYYY-MM-DD 的数组')
  if (config.digest != null && (typeof config.digest !== 'object' || Array.isArray(config.digest))) errors.push('digest 必须是对象 { at: "HH:MM", until: "HH:MM", everyMinutes, days, enabled }')
  else if (['at', 'until'].some((key) => config.digest?.[key] != null && !/^\d{2}:\d{2}$/.test(String(config.digest[key])))) errors.push('digest.at / digest.until 必须是 HH:MM')
  // acme 日报（11-02，lib/lark-daily-schedule.mjs）：{ enabled（默认 true）, at（默认 19:00）, days（默认 [1..5]，0 = 周日）}。
  const daily = config.dailyReport
  if (daily != null && (typeof daily !== 'object' || Array.isArray(daily))) errors.push('dailyReport 必须是对象 { enabled, at: "HH:MM", days: [1, 2, 3, 4, 5] }')
  else if (daily != null) {
    if (daily.enabled != null && typeof daily.enabled !== 'boolean') errors.push('dailyReport.enabled 必须是 true / false')
    if (daily.at != null && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(daily.at))) errors.push('dailyReport.at 必须是 HH:MM（00:00–23:59）')
    if (daily.commits != null && typeof daily.commits !== 'boolean') errors.push('dailyReport.commits 必须是 true / false（带不带 acme-web 今天的提交）')
    if (daily.days != null && !(Array.isArray(daily.days) && daily.days.length > 0 && daily.days.every((day) => Number.isInteger(day) && day >= 0 && day <= 6))) errors.push('dailyReport.days 必须是 0–6 的整数数组（0 = 周日），不能为空')
  }
  // 线上 bug 群前端值班（aven 12-04，lib/lark-duty-roster）：{ chatId, baseToken, tableId, viewId?, column?, selfEmails?, enabled? }，不配就不开。
  const duty = config.duty
  if (duty != null && (typeof duty !== 'object' || Array.isArray(duty))) errors.push('duty 必须是对象 { chatId, baseToken, tableId, viewId?, column?, selfEmails?, enabled? }')
  else if (duty != null) {
    if (!String(duty.chatId || '').startsWith('oc_')) errors.push('duty.chatId 必须是值班群的 chat_id（oc_ 开头）')
    for (const key of ['baseToken', 'tableId']) if (!nonEmptyString(duty[key])) errors.push(`duty.${key} 必填（排班表）`)
    if (duty.selfEmails != null && !isStringArray(duty.selfEmails)) errors.push('duty.selfEmails 必须是字符串数组（他本人的提交邮箱）')
    if (duty.enabled != null && typeof duty.enabled !== 'boolean') errors.push('duty.enabled 必须是 true / false')
  }
  // 本地消息镜像保留天数（11-21，lib/lark-msg-mirror；gateway 按文件 mtime 清），默认 15。
  if (config.msgMirrorRetentionDays != null && !(Number.isFinite(config.msgMirrorRetentionDays) && config.msgMirrorRetentionDays > 0)) errors.push('msgMirrorRetentionDays 必须是正数（天）')
  // 死群自动退出（11-02 起，12-08 改口径，lib/lark-chat-retention.mjs）：{ enabled（默认 true）, idleDays（30 天没人说话）, at（09:35）, keep: [chat_id] }。
  const retention = config.chatRetention
  if (retention != null && (typeof retention !== 'object' || Array.isArray(retention))) errors.push('chatRetention 必须是对象 { enabled, idleDays, at: "HH:MM", keep: [chat_id] }')
  else if (retention != null) {
    if (retention.enabled != null && typeof retention.enabled !== 'boolean') errors.push('chatRetention.enabled 必须是 true / false')
    if (retention.idleDays != null && !(Number.isFinite(retention.idleDays) && retention.idleDays > 0)) errors.push('chatRetention.idleDays 必须是正数')
    if (retention.at != null && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(retention.at))) errors.push('chatRetention.at 必须是 HH:MM（00:00–23:59）')
    if (retention.keep != null && !isStringArray(retention.keep)) errors.push('chatRetention.keep 必须是 chat_id 字符串数组（这些群永远不自动退）')
  }
  // 审批邮件转群（11-02，lib/lark-mail-relay*.mjs）：{ enabled, routes: [...], cliConfigDir?, stateFile? }，规则在 validateMailRelay。
  errors.push(...validateMailRelay(config.mailRelay))
  // 审批群转发邮件 Aven.bot 代跑（lib/lark-forwarded-mail-proxy.mjs）：{ enabled, chatId, forwarderOpenIds, minSamples?, pollMs?, since? }
  errors.push(...validateForwardedProxy(config.forwardedMail))
  if (config.intake != null && (typeof config.intake !== 'object' || Array.isArray(config.intake))) errors.push('intake 必须是对象 { quietGapMs, maxWaitMs, fastLaneMs }')
  // envSites：PTC browser-sites.json 没登记的环境（online 这类）的站点地址；登记了的以 PTC 为准（lib/lark-env-sites）
  if (config.envSites != null && (typeof config.envSites !== 'object' || Array.isArray(config.envSites))) errors.push('envSites 必须是对象 { online, … }（PTC 已登记的 dev / test / pre 不用配）')
  // 出网核对（lib/lark-egress-policy）：egress.loginCodeTypes = 发验证码接口里表示「登录」的 type 值（scene=login 这类不用配）。
  if (config.egress?.loginCodeTypes != null && !isStringArray(config.egress.loginCodeTypes)) errors.push('egress.loginCodeTypes 必须是字符串数组（发验证码接口里表示登录的 type 值，如 ["3"]）')
  // egress.readPostPaths = 环境主机上用 POST 的读接口路径正则（后台 menus / list / detail 这类），每条要能编成正则。
  if (config.egress?.readPostPaths != null) {
    if (!isStringArray(config.egress.readPostPaths)) errors.push('egress.readPostPaths 必须是字符串数组（只读 POST 接口的路径正则，如 ["^/fe-coadmin-api/menus$"]）')
    else for (const source of config.egress.readPostPaths) { try { new RegExp(source) } catch { errors.push(`egress.readPostPaths 里 ${source} 不是合法正则`) } }
  }
  // egress.testWriteEnvs = 放开业务写 POST 的联调环境（aven 11-11「dev/test 要测充分，不拦截」；11-14 起后台主机也放、只留 write-guard 那几项）：只认 envSites 里有的，预发 / 生产名字不许配。
  // 缺省取 PTC 的 _envRealWrites，运行配置写了只能收窄（lib/lark-env-sites withPtcEnvs，校验看的是合并后的）。
  if (config.egress?.testWriteEnvs != null) {
    if (!isStringArray(config.egress.testWriteEnvs)) errors.push('egress.testWriteEnvs 必须是字符串数组（放开业务写的联调环境，如 ["dev", "test"]）')
    else for (const env of config.egress.testWriteEnvs) {
      if (neverWriteEnvsFor(config.egress.testWriteEnvs).includes(env.toLowerCase())) errors.push(`egress.testWriteEnvs 不能配 ${env}：生产永远只读（预发类只有独立预发库才能点名放开）`)
      else if (!config.envSites?.[env]) errors.push(`egress.testWriteEnvs 的 ${env} 不在 envSites 里`)
    }
  }
  // 测试号登录 / 造测试数据（lib/lark-env-login）：testAccounts.<环境> 与 testData.envs。
  errors.push(...validateTestAccess(config))
  // 人员名录（lib/lark-people-directory，aven 11-26 四份并一份）：{ 名字: { openId?, role?, projects?: { 需求号: 角色 }, aliases?: [], internal? } }
  if (config.people != null) {
    const isPlain = (value) => value != null && typeof value === 'object' && !Array.isArray(value)
    const bad = !isPlain(config.people) ? ['people'] : Object.entries(config.people).filter(([, p]) => !isPlain(p)
      || (p.openId != null && !String(p.openId).startsWith('ou_'))
      || (p.role != null && !nonEmptyString(p.role))
      || (p.projects != null && (!isPlain(p.projects) || !Object.values(p.projects).every(nonEmptyString)))
      || (p.aliases != null && !isStringArray(p.aliases))
      || (p.internal != null && typeof p.internal !== 'boolean')).map(([name]) => name)
    if (bad.length) errors.push(`people 每项必须是 { openId?: "ou_…", role?, projects?: { 需求号: 角色 }, aliases?: [], internal?: true }（不对的：${bad.slice(0, 5).join('、')}）`)
  }
  const legacy = ['ownerMap', 'memberRoles', 'projectOwners', 'projectProducts', 'internalNames'].filter((key) => config[key] != null)
  if (legacy.length) warnings.push(`${legacy.join(' / ')} 已并进 people（lib/lark-people-directory），不再读，请迁移后删掉`)
  // 宿主隔离（S1）：claude 会话只在模型 / 强度钉在本配置里时才切断个人设置（--setting-sources project），
  // 否则继续继承 ~/.claude/settings.json——换台机器（Mac mini）模型 / 强度 / 输出样式就跟着变。
  if (config.claudeSettingSources != null && !nonEmptyString(config.claudeSettingSources)) {
    errors.push('claudeSettingSources 必须是非空字符串（逗号分隔的 user / project / local）')
  } else if ((config.aiExecutor || 'claude') === 'claude' && config.claudeSettingSources == null
    && !((config.claudeModel || config.model) && (config.claudeEffort || config.reasoningEffort))) {
    warnings.push('未钉 claudeModel / claudeEffort：bot 的 claude 会话仍继承本机个人设置（模型 / 强度 / 输出样式 / 个人 skills），换机器行为会变；钉上后自动只读业务仓项目设置')
  }
  // 负责人私信会话试运行（lib/lark-principal-session，aven 12-10）：缺省关；关掉 = 私信全部照旧走前台
  const ps = config.principalSession
  if (ps != null && (typeof ps !== 'object' || Array.isArray(ps) || (ps.enabled != null && typeof ps.enabled !== 'boolean'))) errors.push('principalSession 必须是 { enabled: true / false }')
  if (config.bugTable != null) {
    const bug = config.bugTable
    if (typeof bug !== 'object' || Array.isArray(bug)) {
      errors.push('bugTable 必须是对象')
    } else {
      // 配了 bugTable 就要配全轮询/回写依赖的字段——缺任一都会让 poller 静默拉不到或回写打到空字段。
      for (const field of ['appToken', 'tableId', 'statusField', 'assigneeField']) {
        if (!nonEmptyString(bug[field])) errors.push(`bugTable.${field} 必填（poller 拉取/过滤与状态回写依赖它，缺失会静默失败）`)
      }
      if (!nonEmptyString(bug.doneValue)) warnings.push('bugTable.doneValue 未配：完成后无法回写「已处理」状态，任务会停在 done_pending_writeback')
      // 两档调度（aven 2026-11-01 B2）：watch 配了就得是对象；开了但没配通知会话 = 只对账、发现新 bug 慢
      if (bug.watch != null && (typeof bug.watch !== 'object' || Array.isArray(bug.watch))) errors.push('bugTable.watch 必须是对象')
      else if (bug.watch?.enabled === true && !(typeof bug.watch.notifyChatId === 'string' && bug.watch.notifyChatId.startsWith('oc_'))) {
        warnings.push('bugTable.watch.notifyChatId 未配（「你有一个新的Bug」私聊会话 oc_ id）：只能靠对账发现新 bug')
      }
    }
  }
  return { errors, warnings }
}

// 启动方统一入口：校验不过则打印每条 error 并 process.exit(1)（fail-closed），warnings 仅告警。
export function assertConfigOrExit(config, label = 'config') {
  const { errors, warnings } = validateConfig(config)
  for (const warning of warnings) console.warn(`[${label}] ⚠ ${warning}`)
  if (errors.length) {
    console.error(`[${label}] ✖ 配置校验未通过，拒绝启动：\n${errors.map((error) => `  - ${error}`).join('\n')}`)
    process.exit(1)
  }
}
