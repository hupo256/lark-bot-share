#!/usr/bin/env node
/**
 * 审批邮件转发的独立入口（11-05 P1 拆分；P3 在 Mac mini 上由 launchd 跑它，见 docs/plan/plan-mail-relay-standalone-2026-11-05.md）。
 * 不依赖 lark-bot：只读自己的配置，相对路径（stateFile / cliConfigDir）按配置文件所在目录解析。
 *   node bin/mail-relay.mjs check   --config <json>
 *   node bin/mail-relay.mjs forward --config <json> --message-id <id> [--route <id>] [--dry-run] [--force]
 *   node bin/mail-relay.mjs run     --config <json>
 *   node bin/mail-relay.mjs compare --config <json> --against <另一份台账.json> [--since <ISO>] [--until <ISO>]
 *   node bin/mail-relay.mjs grant   --config <json>
 *     补授权（11-26）：按现在要的用户权限（relayUserScopes：开了 bugLookup 多一项 base:record:read）重新走一次设备码授权，链接私信 notifyOpenId，点了同意落盘新令牌；之后 kickstart 让常驻进程读新令牌。
 *     加了新的用户权限（如 base:record:read）后跑一次，已有令牌续期不会多出权限。
 *     本配置的台账（影子跑的）和另一份（线上 lark-bot 的 runtime/lark-mail-relay-state.json）逐封对；全一致退 0，有差异退 3。
 * 配置：{ mailRelay: {...} } 或直接就是 mailRelay 对象；可带顶层 notifyOpenId（告警收件人缺省值，mailRelay.alert.openId 优先）。
 * 字段见 routes.mjs 头注释（routes / mode / pollMs / alert / cliConfigDir / stateFile）。
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import { comparisonClean, compareLedgers, renderComparison } from '../compare.mjs'
import { createRelayCli, createRelayTenantToken, createRelayUserToken, fileRelayIo, relayStandaloneRun, MAIL_RELAY_STANDALONE_STATE_FILE, startMailRelay } from '../engine.mjs'
import { fetchMail, forwardMail } from '../forward.mjs'
import { sendMarkdown } from '../lark.mjs'
import { matchRoute, normalizeRoutes, validateMailRelay } from '../routes.mjs'

const [command, ...argv] = process.argv.slice(2)
const option = (name) => {
  const at = argv.indexOf(name)
  return at >= 0 ? argv[at + 1] : undefined
}
const usage = () => {
  console.error('用法：node bin/mail-relay.mjs check|forward|run|compare|grant --config <json> [--message-id <id> --route <id> --dry-run --force] [--against <台账> --since <ISO> --until <ISO>]')
  process.exit(2)
}

const configOption = option('--config')
if (!configOption || !['check', 'forward', 'run', 'compare', 'grant'].includes(command)) usage()
const configPath = resolve(configOption)
const baseDir = dirname(configPath)
const loaded = JSON.parse(readFileSync(configPath, 'utf8'))
const relay = loaded.mailRelay || loaded
const errors = validateMailRelay(relay)
if (errors.length) {
  console.error(`mailRelay 配置有误（${configPath}）：\n- ${errors.join('\n- ')}`)
  process.exit(1)
}
const routes = normalizeRoutes(relay)

if (command === 'check') {
  console.log(`mailRelay ${relay.enabled ? '已开' : '没开'}，${routes.length} 条启用路由（${configPath}）`)
  for (const route of routes) console.log(`- ${route.id}（${route.label}）→ ${route.chatId}，评分器 ${route.scorer || '无'}`)
} else if (command === 'forward') {
  const messageId = option('--message-id')
  if (!messageId) usage()
  // 配了自管令牌就读同一份令牌文件（只读、不续期：续期只归常驻进程）。
  const { run: cliRun } = createRelayCli({ cliConfigDir: relay.cliConfigDir, baseDir })
  const manager = createRelayUserToken({ relay, baseDir })
  const run = relayStandaloneRun({ run: cliRun, tenant: createRelayTenantToken({ relay, baseDir }), userToken: manager })
  let route = routes.find((item) => item.id === option('--route'))
  if (!route) {
    const read = await fetchMail({ messageId, run })
    route = read.ok ? matchRoute(routes, read.mail) : null
    if (!route) {
      console.error(read.ok ? `没有路由命中：${read.mail.subject}（用 --route 指定）` : `读信失败：${read.reason}`)
      process.exit(1)
    }
  }
  const outcome = await forwardMail({ messageId, route, run, dryRun: argv.includes('--dry-run'), force: argv.includes('--force') })
  if (outcome.markdown) console.log(outcome.markdown)
  console.log(JSON.stringify({ ...outcome, markdown: undefined, result: outcome.result ? { score: outcome.result.score, tier: outcome.result.tier } : undefined }))
  process.exit(outcome.ok ? 0 : 1)
} else if (command === 'grant') {
  const manager = createRelayUserToken({ relay, baseDir })
  if (!manager) {
    console.error('没配 mailRelay.userToken（或读不到 App Secret / appId），grant 只给自管令牌用')
    process.exit(1)
  }
  const started = await manager.startLogin()
  if (!started) {
    console.error('拿授权链接没成')
    process.exit(1)
  }
  console.log(`授权链接：${started.url}`)
  const to = relay.alert?.openId || loaded.notifyOpenId
  if (to) {
    const { run: cliRun } = createRelayCli({ cliConfigDir: relay.cliConfigDir, baseDir })
    const run = relayStandaloneRun({ run: cliRun, tenant: createRelayTenantToken({ relay, baseDir }) })
    const sent = await sendMarkdown({ chatId: to, markdown: `审批邮件助手要补一项权限（读 bug 统计表，邮件里的 bug 号回到对话上用），点这个链接同意一下：\n${started.url}`, logPrefix: 'grant', run })
    console.log(sent.ok ? '已私信授权链接' : `私信没发出去：${sent.reason}`)
  }
  const ok = await manager.waitLogin(started)
  console.log(ok ? '已授权，新令牌已落盘：kickstart 常驻进程让它读新令牌' : '没授权成（过期 / 拒绝 / 授权人不对）')
  process.exit(ok ? 0 : 1)
} else if (command === 'compare') {
  const against = option('--against')
  if (!against) usage()
  const left = fileRelayIo(resolve(baseDir, relay.stateFile || MAIL_RELAY_STANDALONE_STATE_FILE)).read()
  const right = fileRelayIo(resolve(against)).read()
  const comparison = compareLedgers({ left, right, since: option('--since') || null, until: option('--until') || null })
  console.log(renderComparison({ comparison, leftName: relay.shadow ? '本机影子' : '本机', rightName: '对照台账' }))
  process.exit(comparisonClean(comparison) ? 0 : 3)
} else {
  if (!relay.enabled) {
    console.error('mailRelay.enabled 不是 true，不启动')
    process.exit(1)
  }
  const relayRun = startMailRelay({ relay, baseDir, notifyOpenId: loaded.notifyOpenId || null })
  // 引擎的定时器都 unref 了（内置在网关里时不能拦着网关退出）；独立运行时没别的东西撑着事件循环，
  // 不留一个 ref 的计时器，进程拉完第一轮就 exit 0，launchd 每 10 秒拉起一次（11-06 Mac mini 首次部署发现）。
  const keepAlive = setInterval(() => {}, 60 * 60_000)
  const shutdown = () => {
    clearInterval(keepAlive)
    relayRun.stop()
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}
