#!/usr/bin/env node
/**
 * 「发 / 部署 dev / test」的命令行入口（aven 11-13）：与 bot 私信「部署 dev / test」走同一套代码（lib/lark-ship-run → lib/lark-ship），
 * 给 Claude Code 里的 prd-to-commit 用——用户在对话里说「发 dev / test」，对话按当前在做的功能分支调本脚本。
 *
 *   node ~/github/lark-bot/scripts/lark-ship.mjs <dev|test|pre> --branch <功能分支> [--json]
 *   node ~/github/lark-bot/scripts/lark-ship.mjs <dev|test|pre> --project <PR-xxxx> [--json]
 *   node ~/github/lark-bot/scripts/lark-ship.mjs pre-mail [--project <PR-xxxx>] [--json]   # 负责人确认后把 pre 邮件草稿发给 OPS
 *   node ~/github/lark-bot/scripts/lark-ship.mjs <online|ol> (--branch <功能分支> | --project <PR-xxxx>) [--dry-run] [--json]   # 发 OL：建 MR 送审
 * online（aven 12-04，lib/lark-ship-online）：推分支（不强推）→ 建 / 复用 feature→online 的 MR（标题需求名、描述改动要点、Labels 按改动）→
 * 发到 Web组 @Marlow review & mr（有冲突加一句交他解）。不合、不等 Jenkins、不登记部署等待、不复测，也不等发版前自测。
 * --dry-run：不推、不建 MR、不发群，只打印要建的 MR 和要发的那句（冲突用本地 git merge-tree 试合）。
 * pre（aven 11-13）：合进 pre 后要人去 Jenkins 点构建；构建卡出来网关按模板「PRE环境 nfback」存草稿私信预览，确认后用 pre-mail 发。
 *
 * 做的事：推分支（不强推）→ 按改动打 Labels 建 / 复用 MR → 能合就合；有冲突在 <分支>-to-<环境> 上解（只解冲突，拿不准就停）
 * → 登记部署等待：网关盯「建置通知」群，Jenkins 部署完自动开复测任务，结果私信负责人（config.notifyOpenId）。
 * 推送 / 合并是对外动作：只在用户当次明确说「发 / 部署 dev / test」时调用，每说一次调一次。
 * 发之前等发版前自测（lib/lark-wave-gate）：在修 / 修不好 / 跑不起来 / 等满时限都不发（退出码 2，原因在输出里）；--no-wait 只在用户当次说了「不等了」时加。
 * 发 pre 被发环境前检查（共用 ship-gate）拦下时，输出里写了回哪句话放行：「发 pre 带占位」对应 --allow-placeholders（联调前的东西），
 *「发 pre 不复查」对应 --allow-unchecked（发前收口：没做累计冷读 / 台账没定去向，v1.14）；两类都拦就两个都带。只在用户当次明说了才加。
 * 发 dev 带 web / web-next 时先等前台构建槽位（lib/lark-frontend-slot）：dev / test 前台流水线在跑的 ≥ 2 个就每分钟看一次、进度打在终端上，
 * 最多等 45 分钟、到点照常合；--no-slot-wait 不等（只在用户当次明说了时加）。test / pre 不等。
 * --auto（原 dev 常驻授权，aven 11-28）：aven 12-01 撤了（会话那边 ai-rules 54dd63c 同步改了 AGENT.md / PTC SKILL / ship.md；bot 这边自动发版也全关）。
 *   带 --auto 一律不发，直接拒（退出码 2，blocked），提示要用户当次说「发 dev」；参数还认，免得旧调用报「认不出参数」。
 * 11-29：每次发版都进发版登记簿（lib/lark-ship-registry）——同一需求一次只发一次（worker 在发同需求的，这里等它发完，进度打在终端上）。
 * 退出码：0 done，2 blocked（要人看），1 failed / 参数错。
 */
import { mkdirSync } from 'node:fs'

import { listWatches, writeWatch } from '../lib/lark-deploy-watch.mjs'
import { larkDeployWatchDir, larkLocalConfigPath, larkShipCliDir } from '../lib/lark-paths.mjs'
import { sendPreMail } from '../lib/lark-pre-release.mjs'
import { sendPreMailDraft } from '../lib/lark-pre-release-io.mjs'
import { runShip, runShipOnlineTask } from '../lib/lark-ship-run.mjs'
import { SHIP_ENVS } from '../lib/lark-ship.mjs'
import { loadWorkerLocalConfig } from '../lib/lark-worker-run.mjs'

const USAGE = '用法：node scripts/lark-ship.mjs <dev|test|pre|online|ol> (--branch <功能分支> | --project <PR-xxxx>) [--allow-placeholders] [--allow-unchecked] [--no-wait] [--no-slot-wait] [--dry-run（只 online）] [--json]（--auto 已撤：dev 常驻授权 aven 12-01 收回，带了直接拒）；node scripts/lark-ship.mjs pre-mail [--project <PR-xxxx>] [--json]'

export const parseShipCli = (argv) => {
  const args = [...argv]
  const env = String(args.shift() || '').toLowerCase()
  if (env === 'pre-mail') {
    const out = { preMail: true, json: false, projectId: null }
    while (args.length) {
      const flag = args.shift()
      if (flag === '--json') out.json = true
      else if (flag === '--project') out.projectId = String(args.shift() || '').toUpperCase() || null
      else return { error: `认不出参数 ${flag}。${USAGE}` }
    }
    return out
  }
  // 发 OL（aven 12-04）：只认分支 / 需求号、--dry-run、--json；发 dev / test / pre 那几个开关对它没有意义，带了按参数错
  if (env === 'online' || env === 'ol') {
    const out = { online: true, env: 'online', json: false, dryRun: false }
    while (args.length) {
      const flag = args.shift()
      if (flag === '--json') out.json = true
      else if (flag === '--dry-run') out.dryRun = true
      else if (flag === '--branch') out.branch = args.shift()
      else if (flag === '--project') out.projectId = String(args.shift() || '').toUpperCase()
      else return { error: `认不出参数 ${flag}。${USAGE}` }
    }
    if (!out.branch && !out.projectId) return { error: `要指定 --branch 或 --project。${USAGE}` }
    return out
  }
  if (!SHIP_ENVS.includes(env)) return { error: `环境只能是 ${SHIP_ENVS.join(' / ')} / online。${USAGE}` }
  const out = { env, json: false }
  while (args.length) {
    const flag = args.shift()
    if (flag === '--json') out.json = true
    else if (flag === '--branch') out.branch = args.shift()
    else if (flag === '--project') out.projectId = String(args.shift() || '').toUpperCase()
    // 发环境前检查（共用 ship-gate）在 pre 拦下时，用户回了「发 pre 带占位」才加（与私信里那句同义）
    else if (flag === '--allow-placeholders') out.allowPlaceholders = true
    // 发前收口两项（没做累计冷读 / 台账 open 行没定去向，v1.14）在 pre 拦下时，用户回了「发 pre 不复查」才加（与私信里那句同义）
    else if (flag === '--allow-unchecked') out.allowUnchecked = true
    // 「不等了，直接发」：不等发版前自测（aven 11-26：跳过只能明说——只在负责人当次说了「不等了」时加，调用方不能自己替他决定；
    // 这一轮之后查出代码没改对的 bug 留「待处理」、不标待推版，没验的改动下次照算当轮用例）
    else if (flag === '--no-wait') out.noWait = true
    // 发 dev 带 web / web-next 时不等前台构建槽位（lib/lark-frontend-slot，aven 11-28）：只在用户当次明说了「不等构建 / 直接合」时加
    else if (flag === '--no-slot-wait') out.noSlotWait = true
    // 原 dev 常驻授权的自动发（aven 11-28），12-01 撤了：还认这个参数，main 里直接拒（AUTO_REVOKED_TEXT）
    else if (flag === '--auto') out.auto = true
    else return { error: `认不出参数 ${flag}。${USAGE}` }
  }
  if (!out.branch && !out.projectId) return { error: `要指定 --branch 或 --project（命令行没有「回复哪张卡」可推断）。${USAGE}` }
  return out
}

// 带 --auto 时回的话（aven 12-01 撤了 dev 常驻授权）
export const AUTO_REVOKED_TEXT = 'dev 常驻授权已撤（aven 12-01），要用户当次说发：用户说了「发 dev」后去掉 --auto 再调。这次没发。'

const main = async () => {
  const parsed = parseShipCli(process.argv.slice(2))
  if (parsed.error) {
    console.error(parsed.error)
    process.exit(1)
  }
  const localConfig = loadWorkerLocalConfig(larkLocalConfigPath)
  if (parsed.preMail) {
    const out = await sendPreMail({ projectId: parsed.projectId, deps: { listWatches: () => listWatches({ dir: larkDeployWatchDir }), sendDraft: (draftId) => sendPreMailDraft({ draftId }), writeWatch: (entry) => writeWatch({ dir: larkDeployWatchDir, entry }), now: Date.now } })
    console.log(parsed.json ? JSON.stringify(out, null, 2) : `[${out.status}] ${out.text}`)
    process.exit(out.status === 'done' ? 0 : out.status === 'blocked' ? 2 : 1)
  }
  if (parsed.online) {
    const action = { action: 'shipOnline', ...(parsed.branch ? { branch: parsed.branch } : {}), ...(parsed.projectId ? { projectId: parsed.projectId } : {}) }
    const task = { id: `cli-ship-online-${Date.now()}`, shipOrigin: 'session', text: `发 OL ${parsed.branch || parsed.projectId}`, chatId: null, messageId: null, operator: localConfig.notifyOpenId || null, quotedBranch: null }
    const result = await runShipOnlineTask({ task, action, localConfig, auditDir: larkShipCliDir, dryRun: parsed.dryRun })
    console.log(parsed.json ? JSON.stringify(result, null, 2) : `[${result.status}] ${result.text}`)
    process.exit(result.status === 'done' ? 0 : result.status === 'blocked' ? 2 : 1)
  }
  const action = { action: 'ship', env: parsed.env, ...(parsed.branch ? { branch: parsed.branch } : {}), ...(parsed.projectId ? { projectId: parsed.projectId } : {}) }
  const target = parsed.branch || parsed.projectId
  // --auto：dev 常驻授权已撤（aven 12-01），不管运行配置怎么写都不发，退出码 2
  if (parsed.auto) {
    console.log(parsed.json ? JSON.stringify({ status: 'blocked', text: AUTO_REVOKED_TEXT }, null, 2) : `[blocked] ${AUTO_REVOKED_TEXT}`)
    process.exit(2)
  }
  // 没有原消息：部署等待 / 复测 / 结果都回落到私信负责人（lib/lark-deploy-watch buildRetestTask、send 的 notifyOpenId 回落）。
  // 来源明写 session（谁发的谁修：自测没过交回会话），不靠任务号前缀
  const task = { id: `cli-ship-${parsed.env}-${Date.now()}`, shipOrigin: 'session', text: `部署 ${parsed.env} ${target}${parsed.allowPlaceholders ? ' 带占位' : ''}${parsed.allowUnchecked ? ' 不复查' : ''}${parsed.noWait ? ' 不等了' : ''}`, chatId: null, messageId: null, operator: localConfig.notifyOpenId || null, quotedBranch: null, ...(parsed.noSlotWait ? { slotWait: false } : {}) }
  const auditDir = larkShipCliDir
  mkdirSync(auditDir, { recursive: true })
  const result = await runShip({ task, action, localConfig, auditDir })
  if (parsed.json) console.log(JSON.stringify(result, null, 2))
  else console.log(`[${result.status}] ${result.text}`)
  process.exit(result.status === 'done' ? 0 : result.status === 'blocked' ? 2 : 1)
}

if (import.meta.url === `file://${process.argv[1]}`) await main()
