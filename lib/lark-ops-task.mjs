/**
 * 运维指令（aven 2026-11-01 起；11-06 改成 acme 口径）：负责人本人私信 bot 下达的固定动作。
 *   · 只认负责人（notifyOpenId / allowedOpenIds）：私信，或在群里 @bot（aven 11-16：PR-01723 群里引用 Glenn「发一下 PRE」@bot「请部署 pre」，
 *     原先只认私信，掉进分类器被当改码需求、回了「我去合进 pre」却没做）。首行「运维：」显式，或原话出现「部署 / 发推 X」这类说法时推断；
 *     群里只看他这条自己的话（去掉 @），问句不算。群里来的发版：回执、结果、部署等待的后续一律只私信负责人，群里不出声。
 *   · 现在能办的只有「部署 dev / test」（lib/lark-ship.mjs）：推分支、打 Labels 合 MR、等 Jenkins、复测。
 *   · 「发 OL / online」（aven 12-04，lib/lark-ship-online.mjs）：推分支、建 feature→online 的 MR（不合）、发到 Web组 @Marlow 送审；
 *     合 MR、Jenkins 构建、发 OPS 邮件是 Marlow 的事。「部署 uat」：acme 没有 uat，固定回一句说明（manual）。
 *     11-06 前这里是 livesite 的部署信 / 发 MR（deploy_mail.py、livesite-react 开发分支），livesite 已下线，删了。
 * 本文件只放纯逻辑（gateway 也引）；执行在 lark-ops-run.mjs（只给 worker）。
 */

import { canTrigger } from './lark-grants.mjs'
import { parsePreMailAction } from './lark-pre-release.mjs'
import { parseShipAction, parseShipCommand, SHIP_ENVS } from './lark-ship.mjs'
import { deriveContract } from './lark-task-contract.mjs'

export const OPS_COMMAND_TYPE = 'ops'
// 环境 → 远端分支（acme-web 都是同名分支）：日报查各环境今天的提交按它取（lark-daily-report）。
export const envRef = (env) => `origin/${env}`


/**
 * gateway 入队时定命令类型（只在负责人私信、或负责人在群里 @bot 时成立）：
 *   · 首行「运维：」显式前缀；
 *   · 或整句就是固定命令（parseOpsAction 认得出：「发 dev PR-02374」「部署 pre」「发 pre 邮件」）。
 * 其余带着人话的发版说法不在这里猜——交分类器结合上下文读（解读字段 command：谁说的、是指令还是问进度、现在发还是改完发），
 * 落地时再核一次身份（lib/lark-intake-resolve commandOf，11-21 由 opsNowOf 扩成，发版是 command kind=ship）。
 * text：本条自己的话（去掉 @ 名字，lib/lark-message textForParse），不含被引用的消息；mentionedBot：本条 @ 了 bot。
 */
export const resolveOpsCommandType = ({ config, msg, classified, text = msg?.text, mentionedBot = false }) => {
  const allowed = canTrigger({ action: 'ops', config, sender: msg?.senderOpenId, chatType: msg?.chatType, mentionedBot })
  if (classified?.type === OPS_COMMAND_TYPE) return allowed ? classified : { type: null, source: null }
  if (classified?.type || !allowed || !parseOpsAction(text)) return classified
  return { type: OPS_COMMAND_TYPE, source: 'command' }
}

/**
 * 固定命令 → 动作：
 *   { action: 'premail', … }                      发 pre 邮件（lib/lark-pre-release.mjs）
 *   { action: 'ship', env, branch?, projectId? }  部署 / 发 dev / test / pre（lib/lark-ship.mjs）
 *   { action: 'shipOnline', branch?, projectId? } 部署 / 发 online（OL）：建 MR 送审、不合（lib/lark-ship-online.mjs）
 *   { action: 'manual', env }                     部署 / 发 uat：acme 没有，回一句说明
 * 不是固定写法返回 null。
 */
export const parseOpsAction = (text) => {
  // 「发 pre 邮件」先认：负责人确认后把草稿发给 OPS（lib/lark-pre-release.mjs）
  const preMail = parsePreMailAction(text)
  if (preMail) return preMail
  const ship = parseShipAction(text)
  if (ship) return ship
  const command = parseShipCommand(text)
  if (command?.env === 'online') return { action: 'shipOnline', ...(command.branch ? { branch: command.branch } : {}), ...(command.projectId ? { projectId: command.projectId } : {}) }
  return command && !SHIP_ENVS.includes(command.env) ? { action: 'manual', env: command.env } : null
}

/**
 * 这条任务是不是发版单（部署 dev / test / pre）：是就返回解析出的动作，不是返回 null。纯函数。
 * 发版和同需求改码单的先后（aven 11-17 PR-01723「改好后 部署 pre」：两条各自入队、并行跑，发版先跑完、改动没进 pre）不在这里管：
 * 领取时过需求车道（lib/lark-requirement laneBlocker，任务库两条领取路都过），执行时按前面那单做没做成决定发不发（lib/lark-ops-run）。
 */
export const shipActionOf = (task) => {
  const action = task?.commandType === OPS_COMMAND_TYPE ? parseOpsAction(task.text) : null
  return action?.action === 'ship' ? action : null
}

/*
 * 改码的话里顺带「改完 / 然后 发 dev」（aven 11-17 PR-02374 / PR-01723：一条消息只建了改码单，回执说「改完发 dev」，改完没发）：
 * 「是不是说了改完就发、发哪个环境」由分类器结合上下文读（解读字段 command：kind=ship、when=after_change），入队时顺带建一张发版单（companionShipTask，
 * lib/lark-routes-intake queueShipAfter），shipAfter 记着改码单的 id，之后由需求车道（lib/lark-requirement）等改码单收口、按它做没做成决定发不发。并进别的单的那句也一样，发版单跟着接手的那张单。
 */
/** 改码单 task 做完后要发 env（负责人说的，operator 是他）：返回要一起入队的发版单，否则 null。纯函数。 */
export const companionShipTask = ({ task, env, operator = task?.operator }) => {
  if (!task || task.commandType === OPS_COMMAND_TYPE || task.contract?.expectsCode !== true || !SHIP_ENVS.includes(env)) return null
  const createdAt = new Date((Date.parse(task.createdAt) || Date.now()) + 1).toISOString()
  const base = {
    id: `${task.id}-ship`,
    source: 'system',
    chatId: task.chatId,
    chatType: task.chatType,
    // 不挂原消息：结果只私信负责人（运维出口），群里那条的回执由改码单负责
    messageId: null,
    replyTarget: null,
    threadRootId: null,
    operator,
    project: task.project || null,
    projectTitle: task.projectTitle || null,
    commandType: OPS_COMMAND_TYPE,
    commandTypeSource: 'after_change',
    // 不写项目号：分支按建它的那一单定（lib/lark-ops-run），项目号会盖过它
    text: `改好后 发 ${env}`,
    summary: `改好后 发 ${env}（随 ${task.id}）`,
    // 接在哪一单后面（按 id）：车道等它收口、按它做没做成决定发不发、发它落的分支；部署等待也记它（lib/lark-ship sourceTaskId），复测按 id 找原任务
    shipAfter: task.id,
    attachments: [],
    addressedToBot: true,
    fromPrincipal: true,
    status: 'queued',
    intake: null,
    createdAt,
  }
  return { ...base, contract: deriveContract(base) }
}

/**
 * QA 用例修复单（task.qaFix，lib/lark-qa-followup）修好提交后的发 test 单（aven 12-07 PR-02653 当面授权，lib/lark-grants qa_fix_ship_test）：
 * 和随改码单建的发版单同一个形状——接在修复单后面（车道等它、发它落的分支、部署等待记它），只是发令人不是负责人：operator 留空、不记 fromPrincipal，
 * 执行时按 qa_fix_ship_test 那一行放行（只 test、只这种单，lib/lark-ops-run）。发版前自测 / 部署核对照常（同一条 lib/lark-ship 路）。纯函数。
 */
export const qaFixShipTask = ({ fixTask, runId }) => {
  const ship = fixTask?.qaFix ? companionShipTask({ task: fixTask, env: 'test', operator: null }) : null
  if (!ship) return null
  const base = { ...ship, fromPrincipal: false, commandTypeSource: 'qa_fix', summary: `QA 用例修好后 发 test（随 ${fixTask.id}）`, qaFixShip: { runId, fixTaskId: fixTask.id } }
  return { ...base, contract: deriveContract(base) }
}

/**
 * 替负责人排一张发版单（lib/lark-ask ship_go：bot 停下来问他发不发，他答「不等了」）：和他私信发「发 X <需求号> 不等了」排出来的一样——
 * 固定命令写法、发令人是他、结果私信他。纯函数。
 */
export const principalShipTask = ({ id, env, projectId, skipWait = false, config = {}, now = Date.now() }) => {
  const text = `发 ${env} ${projectId}${skipWait ? ' 不等了' : ''}`
  const base = {
    id,
    source: 'system',
    chatId: config.notifyOpenId || null,
    chatType: 'p2p',
    messageId: null,
    replyTarget: null,
    threadRootId: null,
    operator: config.notifyOpenId || null,
    project: projectId,
    projectTitle: null,
    commandType: OPS_COMMAND_TYPE,
    commandTypeSource: 'principal_ask',
    text,
    summary: text,
    attachments: [],
    addressedToBot: true,
    fromPrincipal: true,
    status: 'queued',
    intake: null,
    createdAt: new Date(now).toISOString(),
  }
  return { ...base, contract: deriveContract(base) }
}

export const OPS_HELP = [
  '我能办的运维动作（只认你：私信我，或在群里 @我；群里没写分支 / 项目号就用这个群绑定的项目号，结果都只私信你）：',
  '- 部署 / 发 dev / test [分支名或项目号]：推分支、按改动打 Labels 合 MR（有冲突先解），Jenkins 部署成功后去该环境复测、私信结果；回复某个任务的结果卡说「部署 test」就用那单的分支',
  '- 部署 / 发 pre [分支名或项目号]：同样合进 pre；你去 Jenkins 点构建后，我按模板「PRE环境 nfback」生成发 OPS 的邮件直接发出、私信你发了什么；OPS 回信后私信你并在 pre 复测',
  '- 发 OL / online [分支名或项目号]：推分支、按改动打 Labels 建 feature→online 的 MR（不合），发到 Web组 @Marlow review & mr，有冲突交他解；合 MR、Jenkins 构建、发 OPS 邮件是 Marlow 的事',
].join('\n')

// 「部署 uat」的固定回复：acme 没有 uat（online 自 12-04 走 shipOnline）。
export const manualDeployText = (env) => `acme 没有 ${env} 环境。我能办的是「部署 / 发 dev / test / pre」和「发 OL」（建 MR 送审）。`

// 机器人能力清单（代码生成、随功能增长）：分类提示把它当数据块放（lib/lark-classify-prompt），单独一份预算，不占分类规则的预算（11-06）。
export const OPS_CAPABILITIES = [
  OPS_HELP,
  '按时提醒（谁都能用，aven 11-24）：群里 @我「X 点提醒我 / 提醒 @某人 …」，到点在原话题 @ 他；只排 7 天内的，到点前他已在这一串回过话就不提醒',
].join('\n')
