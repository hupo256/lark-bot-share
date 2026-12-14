/**
 * 负责人指令落地（解读字段 command；docs/plan/plan-next-2026-11-20.md 第 2 步，11-21）。
 *
 * 分类器读出负责人这句是在下指令（lib/lark-classify-prompt），lib/lark-intake-resolve commandOf 再核身份；发版 / 发 pre 邮件在那里原地变成
 * 运维单，其余的在这里按 kind 交给原有的处理——和整句固定命令（ingest 在分类前认的「暂停日报」「PR-xxxx 跑用例 <链接>」「纠错：…」
 *「确认扩大范围」）调的是同一个函数，两条路只差「谁认出来的」：
 *   daily_pause / daily_resume  lib/lark-daily-schedule setDailyPause（回在他这条消息下）
 *   daily_send                  lib/lark-daily-schedule queueDailyTask（日报任务顶替这条消息，群里要的回群）
 *   qa_run / qa_rerun           lib/lark-qa-run runQaDirective（回执私信）
 *   correct                     lib/lark-principal-channel handlePrincipalCorrection（回执私信）
 *   approve_scope               并进在等确认扩大范围的那张单续跑（lib/lark-task-merge 按 command 记批准）
 *   follow                      跟到 XX 为止（lib/lark-follow-command：只认负责人私信，在等单改回 chase、记下 until，回执私信）
 *   recall                      撤回 bot / 分身发出去的消息（lib/lark-recall-command：只认负责人私信，撤哪条按结构定，回执私信）
 * 不是负责人指令、但同样按解读字段落地的一样：qaCases（QA 交来本需求的测试用例文档，aven 12-07）→ applyQaCasesIntake，交 lib/lark-qa-run 照用例跑。
 * 原先这几样由各模块在分类前用句内正则猜（DAILY_PAUSE_RE / DAILY_RESUME_RE、RUN_RE / RERUN_RE、DEICTIC_WRONG_RE、
 * SCOPE_APPROVAL_RE / SCOPE_APPROVAL_VETO_RE），带别的话的句子也被拦下来当指令。
 */

import { listQaRuns, runQaDirective } from './lark-qa-run.mjs'
import { replyKeyFor, sendReply } from './lark-group-exit.mjs'
import { extractLarkDocUrls } from './lark-doc-url.mjs'
import { queueDailyTask, setDailyPause } from './lark-daily-schedule.mjs'
import { correctionParts } from './lark-feedback-log.mjs'
import { anchorHead, handlePrincipalCorrection } from './lark-principal-channel.mjs'
import { matchProjectId } from './lark-project-id.mjs'
import { applyRecallCommand } from './lark-recall-command.mjs'
import { applyFollowCommand } from './lark-follow-command.mjs'
import { applyBugStatusCommand } from './lark-bug-status-command.mjs'
import { isParked } from './lark-task-status.mjs'


// 本条原话整段（不止首行）：【本条 @】/【xx 私聊指示】之后到下一个【…】块之前；没有标记就是开头到第一个【…】块。标记是对话包自己拼的（结构）。
export const ownBlockOf = (text) => {
  const value = String(text || '')
  const at = value.search(/【(?:本条 @|[^】]{0,12}私聊指示)】/)
  const from = at >= 0 ? value.slice(at).replace(/^【[^】]*】/, '') : value
  return from.split(/\n\n【/)[0].trim()
}

// 各处理原本吃 ingest 的 msg：从分类过的任务还原出这条消息。私聊指示的「消息」是他那条私信（群 / 发送人是被指示的群消息的）；
// 他引用的那条记在 privateOrigin.replyToDirect，照样还原（纠错台账按它记 replyTo、归到那条话，原来这里写死 null 丢了）。
export const commandMsgOf = (task) => {
  const text = ownBlockOf(task?.text)
  if (task?.privateOrigin) {
    return { messageId: task.id, chatId: task.privateOrigin.chatId, chatType: 'p2p', senderOpenId: task.privateOrigin.senderOpenId, text, replyToDirect: task.privateOrigin.replyToDirect || null, replyTo: null, threadRootId: null, threadId: null, attachments: [] }
  }
  const inThread = Boolean(task?.replyTarget?.inThread)
  return {
    messageId: task?.messageId || task?.id, chatId: task?.chatId, chatType: task?.chatType || null, senderOpenId: task?.operator, text,
    replyToDirect: task?.replyToDirect || null, replyTo: task?.threadRootId || null, threadRootId: task?.threadRootId || null,
    threadId: inThread ? task?.threadRootId || task?.messageId || 'thread' : null, attachments: [],
  }
}

// 用例实跑的需求号：解读里的 > 原话里的标识符 > 这个群绑定的项目号。
const qaProjectIdOf = ({ command, task }) => command?.projectId || matchProjectId(ownBlockOf(task?.text)) || task?.project || null

// qa_rerun 只重跑「QA 用例实跑」（lib/lark-qa-run）跑完那轮里没过的：这个需求没跑完过、也没在跑，就没有可重跑的，指令落地只会私信一句
//「还没跑过用例」然后把本条丢掉。这种不当指令——去掉 command，本条照分类器读出的 decision 当普通任务走（aven 11-27 PR-02679：话题里
// 前一轮用例是普通任务跑的，「同步更新一下」被读成 qa_rerun，群里一句没回）。在 store.resolveIntake 之前调。runs 可注入（测试用）。
// qa_run 同理（aven 11-27 PR-02679）：这句是接着某张单说的（「继续任务 <id> 做」/ 回那句报错私信），那张单上次 qa_run 就没落成
//（applyPrincipalCommand 记的 qaRunFailed：没找到 / 读不到用例文档、没拆出用例），这句又没带新的用例文档链接——原样再走一遍只会再报一次错
//（他回「继续任务…做」又读成 qa_run，私聊指示连话题里的链接都带不上，报「没找到用例文档」）。同样去掉 command 当普通任务走。store 不给就不查这一条。
export const withoutDeadQaRerun = ({ task, classification, runs = null, store = null }) => {
  const command = classification?.command
  if (command?.kind !== 'qa_rerun' && command?.kind !== 'qa_run') return classification
  const projectId = qaProjectIdOf({ command, task })
  if (!projectId) return classification
  const dropped = (reason) => ({ ...classification, command: null, commandDropped: { kind: command.kind, projectId, reason } })
  if (command.kind === 'qa_run') {
    const anchorId = task?.privateOrigin?.anchorId || classification.continues || task?.intake?.anchorTaskId || null
    const failed = anchorId && anchorId !== task.id ? store?.get?.(anchorId)?.qaRunFailed : null
    return failed?.projectId === projectId && !extractLarkDocUrls(ownBlockOf(task?.text)).length ? dropped('qa_run_failed') : classification
  }
  const all = runs || listQaRuns()
  if (all.some((run) => run.projectId === projectId)) return classification
  return dropped('no_qa_run')
}

// 这句说的是哪张单：私聊指示的锚点 > 分类器接着的 continues > 控制通道 / 话题锚到的。
const targetOf = ({ task, store }) => {
  const cls = task?.intake?.classification || null
  const id = task?.privateOrigin?.anchorId || cls?.continues || task?.intake?.anchorTaskId || null
  return id && id !== task.id ? store.get(id) || null : null
}

// 同意扩大范围：那张单在等（挂起且带待批准请求）就把本条并进去续跑，批准由 lib/lark-task-merge 按 command 记上；不在等只回一句。
const approveScope = async ({ config, store, task, say, deliverTo, log }) => {
  const target = targetOf({ task, store })
  const reply = async (text) => {
    if (task.privateOrigin) {
      await say.flush({ config, store, task, reply: null, send: false, reason: 'command:approve_scope' })
      await say.principal({ config, store, text, taskId: target?.id || null, kind: 'ack' })
    } else {
      await say.flush({ config, store, task, reply: text, send: true, reason: 'command:approve_scope' })
    }
  }
  if (!target || !isParked(target.status) || !target.scopeRequest) {
    await reply(target ? `「${anchorHead(target, 40) || target.id}」现在没在等确认扩大范围，这句先没动。` : '没对上在等确认扩大范围的那张单，这句先没动；回那张越界卡说「确认扩大范围」就行。')
    log(`同意扩大范围：${target ? `${target.id}（${target.status}）没在等` : '没对上那张单'}`)
    return { command: 'approve_scope' }
  }
  const merged = store.mergeIntoTask({ fromId: task.id, intoId: target.id })
  if (!merged) {
    await reply(`「${anchorHead(target, 40) || target.id}」刚才状态变了，这次没续上，再回一次「确认扩大范围」。`)
    return { command: 'approve_scope' }
  }
  const approval = (merged.into.scopeApprovals || []).at(-1)
  await reply(`好，确认可以改${approval?.paths?.length ? ` ${approval.paths.join('、')}` : ''}，接着做「${anchorHead(merged.into, 40) || merged.into.id}」。`)
  await deliverTo(merged.into)
  await say.start({ config, store, task: merged.into })
  log(`同意扩大范围：并进 ${target.id}（${merged.mode}）续跑`)
  return { command: 'approve_scope', mergedInto: target.id, mode: merged.mode }
}

// say：lark-routes-intake 的出口集合（flush / principal / start）；deps 可注入各处理（测试用）。返回给路由结果的附加字段。
export const applyPrincipalCommand = async ({ config, store, task, command, say, deliverTo = async () => {}, log = () => {}, deps = {} }) => {
  if (command.kind === 'approve_scope') return approveScope({ config, store, task, say, deliverTo, log })
  await say.flush({ config, store, task, reply: null, send: false, reason: `command:${command.kind}` })
  if (command.kind === 'recall') return (deps.applyRecallCommand || applyRecallCommand)({ config, store, task, log })
  if (command.kind === 'follow') return (deps.applyFollowCommand || applyFollowCommand)({ config, store, task, command, log })
  if (command.kind === 'bug_status') return (deps.applyBugStatusCommand || applyBugStatusCommand)({ config, store, task, command, target: targetOf({ task, store }), say, log })
  const msg = commandMsgOf(task)
  const nextEpoch = (task.epoch || 0) + 1
  if (command.kind === 'daily_pause' || command.kind === 'daily_resume') {
    const chat = { chatId: msg.chatId, chatType: msg.chatType, messageId: msg.messageId, inThread: Boolean(msg.threadId), operator: msg.senderOpenId }
    await (deps.setDailyPause || setDailyPause)({ paused: command.kind === 'daily_pause', config, store, chat, by: msg.senderOpenId })
    log(`负责人${command.kind === 'daily_pause' ? '暂停' : '恢复'}日报`)
    return { command: command.kind }
  }
  if (command.kind === 'daily_send') {
    const daily = (deps.queueDailyTask || queueDailyTask)({ config, store, mode: 'manual', msg, epoch: nextEpoch })
    log(`负责人要日报，排队 ${daily.id}`)
    return { command: command.kind, dailyTaskId: daily.id }
  }
  if (command.kind === 'qa_run' || command.kind === 'qa_rerun') {
    const projectId = qaProjectIdOf({ command, task })
    if (!projectId) {
      await say.principal({ config, store, text: '没认出是哪个需求的用例，这句先没动：发「PR-xxxx 跑用例 <用例文档链接>」。', taskId: task.id, kind: 'qa_run' })
      return { command: command.kind }
    }
    const directive = command.kind === 'qa_run' ? { mode: 'run', projectId, docUrl: extractLarkDocUrls(msg.text)[0] || null } : { mode: 'rerun', projectId }
    // 这句指令落在哪张单上：私聊指示落在它针对的那张，其余就是本条。回执私信带它的 id（他回那句能锚回这张单）；
    // 没落成记在它上面（qaRunFailed），接着它说的下一句不再原样走一遍（withoutDeadQaRerun）。
    const home = (task.privateOrigin?.anchorId && store.get?.(task.privateOrigin.anchorId)) || task
    const ran = await (deps.runQaDirective || runQaDirective)({ directive, msg, config, store, taskId: home.id })
    if (ran?.ok === false) store.upsert?.(Object.assign(home, { qaRunFailed: { projectId, at: new Date().toISOString() } }))
    log(`QA 用例实跑（${directive.mode} ${projectId}）${ran?.ok === false ? '：没落成' : ''}`)
    return { command: command.kind, projectId }
  }
  if (command.kind === 'correct') {
    const own = (task.attachments || []).filter((item) => !item?.origin)
    const out = await (deps.handlePrincipalCorrection || handlePrincipalCorrection)({ msg, parsed: correctionParts(msg.text), severity: command.severity || null, config, store, hintTask: targetOf({ task, store }), attachments: own, epoch: nextEpoch })
    log(`负责人纠错：${out?.target ? `${out.target.id}，${out.action}` : '没对上任务'}`)
    return { command: command.kind }
  }
  log(`不认识的指令 ${command.kind}，没动`)
  return { command: command.kind }
}

// QA 交来本需求的测试用例文档（解读字段 qaCases，lib/lark-intake-resolve qaCasesOf 已核权限，aven 12-07 PR-02653）：
//   1. 先回 QA 一句（前台按 aven 口吻写好的那句：会全量跑一遍、结果稍后同步；没写就贴个 OK）——这是许诺，回在他那条下面；
//   2. 交 lib/lark-qa-run 开一轮，带上原消息（origin）：跑完结果回到这条下面给 QA、web 的 bug 开修复单、修好提交后发 test（lib/lark-grants qa_fix_ship_test，aven 12-07 授权）、部署好回 QA。
// 没落成（没找到 / 读不到用例文档、没拆出用例）由 runQaDirective 私信负责人，记 qaRunFailed（同负责人指令那条路）。
export const qaOriginOf = (task) => ({
  taskId: task.id,
  chatId: task.chatId || null,
  chatType: task.chatType || null,
  chatName: task.chatName || null,
  messageId: task.messageId || task.id,
  replyTarget: task.replyTarget || (task.messageId ? { messageId: task.messageId, inThread: false } : null),
  threadRootId: task.threadRootId || null,
  asker: task.operator || null,
  askerName: task.operatorName || null,
  project: task.project || null,
  projectTitle: task.projectTitle || null,
  ...(task.onBehalf ? { onBehalf: task.onBehalf, twinVenue: task.twinVenue || null, twinLane: task.twinLane || null } : {}),
})

// reply：前台 / 分类器写好的那句（handback 扣下的已是 null，routes 传进来）。
export const applyQaCasesIntake = async ({ config, store, task, qaCases, reply = null, say, log = () => {}, deps = {} }) => {
  const cls = task.intake?.classification || null
  await say.flush({ config, store, task, reply: null, send: false, reason: 'qa_cases' })
  const acked = reply
    ? await (deps.sendReply || sendReply)({ config, store, task, phase: 'qa_cases_ack', text: reply, voiced: cls?.voiced === true, idempotencyKey: replyKeyFor(task, 'qack') })
    : await say.ackReact({ store, task })
  const msg = commandMsgOf(task)
  const directive = { mode: 'run', projectId: qaCases.projectId, docUrl: qaCases.docUrl || extractLarkDocUrls(msg.text)[0] || null, origin: qaOriginOf(task) }
  const ran = await (deps.runQaDirective || runQaDirective)({ directive, msg, config, store, taskId: task.id })
  if (ran?.ok === false) store.upsert?.(Object.assign(task, { qaRunFailed: { projectId: qaCases.projectId, at: new Date().toISOString() } }))
  log(`QA 交来用例文档（${qaCases.projectId}）：回 QA ${acked?.ok ? (reply ? '一句' : '贴表情') : `没回上（${acked?.reason || '-'}）`}，开跑${ran?.ok === false ? '没落成' : ''}`)
  return { qaCases: qaCases.projectId, acked: Boolean(acked?.ok), started: ran?.ok !== false }
}
