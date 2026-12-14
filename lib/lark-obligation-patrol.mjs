/**
 * 回复义务巡检（从 lib/lark-delivery.mjs 拆出，12-07 体量预算；网关挂起巡检时顺带跑，lark-gateway）：
 * 答应了没结论（deliverOverdueObligations）、群里 @ 了半小时一句没回（deliverUnansweredAddressed），都只私信负责人一次，不发群。
 * 私信走 lib/lark-delivery 的 principalNote（同一个出口、同一套幂等键）。
 */
import { labelOf, principalNote } from './lark-delivery.mjs'
import { principalAnsweredSince } from './lark-group-exit.mjs'
import { CONCLUDING_PHASES, PROMISING_PHASES } from './lark-group-phases.mjs'
import { sayOverdue, sayUnanswered } from './lark-human-text.mjs'
import { isOnBehalfTask, isOwnDmTask, isTwinDmTask } from './lark-outbound-routes.mjs'
import { listOutbox } from './lark-outbox.mjs'
import { listOverdueObligations, listUnansweredAddressed, markAnsweredFromOutbox, markOverdueChecked, obligationChatIds, obligationSinceMs, settleAddressed } from './lark-reply-obligation.mjs'
import { isControlActiveStatus, isInFlight, isParked, isSucceeded } from './lark-task-status.mjs'
import { askObligationHow } from './lark-wait-reply.mjs'

// 承诺巡检（网关挂起巡检时顺带跑）：许诺了却迟迟没结论的（执行器崩了 / 任务丢了）、欠着的（那一轮没给出结论）到点核一次，私信负责人一次，不发群。
// 提醒前先查：发件簿里其实已经发过下文（不经出口记账的旧条目）就补记 answered；任务已了结（done / 结单 / 已答）说明他知道，也不提醒；
// 挂起等他 / 等材料的（疑似 / 追问 / blocked / waiting）和他私信发起的也不提醒（11-02 复核）。核过不提醒的只记「核过」，真提醒了才记「提醒过」
//（lark-reply-obligation markOverdueChecked）——线上指标「回了收到没给结论」只数后者。
// 欠着的另外两条：任务又在跑了（重跑 / 续跑）等它跑完，这轮不核、不标记；没做成停在 failed、或标了完成却没发出结论的照样提醒——
// 当时只私信过他一次，之后没人接着做就一直欠着群里那个人。只有他自己结了单（superseded）的不提。
// 「这条答没答」只比 id、不读正文（两个巡检同一口径）：结论是它自己的任务发的、就回在它下面的（anchor——并进别的单续跑后结论照样回到这条，
// 任务 id 却是那张单的），或接手它的那张单发的（那张单的 answerFor 记着它，lib/lark-task-merge）。aven 11-28 盘近 7 天指标：只比任务 id，
// 11-26 14:11 Perry 那条结论就回在它下面也被记成「回了收到没给结论」，11-23 14:16 Daphne 那条父单在同话题答了还私信了他「@了 bot 没回」。
// 会话手发的话（session_say，aven 在会话里接手、回在这条下面）也算有下文（aven 12-07 PR-02653：会话回了 Glenn 精度改好了，账上还记欠 Glenn 一句）。
const answeringIdsOf = (tasks, messageId) => tasks.filter((task) => (task.answerFor || []).includes(messageId)).map((task) => task.id)
export const deliverOverdueObligations = async ({ config = {}, store, now = Date.now(), deps = {} }) => {
  const tasks = store.list()
  const chatIds = [...new Set(tasks.map((task) => task.chatId).filter(Boolean))]
  let count = 0
  for (const item of listOverdueObligations({ chatIds, now })) {
    const taskIds = new Set([item.id, ...(item.taskIds || []), ...answeringIdsOf(tasks, item.id)])
    const answered = listOutbox({ chatId: item.chatId, sinceMs: obligationSinceMs(item) }).findLast((entry) => !entry.gated && ((CONCLUDING_PHASES.includes(entry.phase) && (entry.anchor === item.id || taskIds.has(entry.taskId))) || (entry.phase === 'session_say' && entry.anchor === item.id)))
    if (answered) {
      markAnsweredFromOutbox({ chatId: item.chatId, id: item.id, entry: answered, now })
      continue
    }
    const taskId = item.taskIds?.at(-1) || item.id
    const task = store.get(taskId) || { id: taskId, chatId: item.chatId }
    const owed = item.state === 'owed'
    if (owed && isInFlight(task.status)) continue
    // 11-02 复核：疑似 / 追问 / 停下来等材料的任务是在等负责人或群里的人，不是「没跑完」——疑似和追问只回了「收到」就挂起
    //（waiting_confirmation 是活跃状态、也没人记 owed），4h 后这里误报「群里答应过…还没结论」；他自己私信发起的也不提醒
    //（私信里没有「群里答应过」这回事，他本来就在等结论）。和已了结的一样标记一次就不再查，口径对齐 lark-daily-digest collectDigest。
    const settled = owed ? task.status === 'superseded' : task.status && !isControlActiveStatus(task.status)
    // 他自己私信发起的不提醒；别人私聊他、分身代答的照提醒（对方在等，11-28 批 2 合并时补）。
    if (settled || isParked(task.status) || task.suspected || task.askBack || isOwnDmTask(task)) {
      markOverdueChecked({ chatId: item.chatId, id: item.id, now })
      continue
    }
    const sent = await principalNote({ config, store, task, text: sayOverdue({ task, chatLabel: labelOf(task, config, deps), ackText: item.ackText }), kind: 'overdue', deps })
    if (sent.ok) {
      markOverdueChecked({ chatId: item.chatId, id: item.id, reminded: true, now })
      count += 1
    }
  }
  return count
}

// 不变量巡检（b4 波 6 E3）：群里直接 @bot、30 分钟仍 open 的消息（lark-reply-obligation noteAddressed）——
//   · 发件簿里有对这条消息的回话（anchor / 任务 id 是它），或它并进的单对同一个提问人回过话、出过结论（那张单的 answerFor 记着它）→ 记 replied；
//   · 它自己的单私信负责人说过（开始那句不算）→ 记 informed（疑似 / 没做成 / 判不处理这些他已经知道）；
//   · 它自己的单 / 并进的单还在排队或在跑 → 下一轮再看；
//   · 它并进了别的单、自己那句「收到」是被出口闸拦掉的（同一个人 2 分钟内刚收到过一句，发件簿里记着被拦的那条）→ 记 carried，不私信：
//     下文跟那张单走——它出结论时这条一并结，它没做成 / 挂起 / 扣下各有各的私信（11-23 Daphne、11-25 Perry「已补」两条都为这个多私信了他一次）；
//     那张单已经做完 / 不用改却没一句到这位提问人的不算（aven 11-28 方案进度表记的缺口），往下走私信；
//   · 都没有 → 私信负责人一次（群里不补话，守 aven 10-21 口径），记 notified。
// 收口了、不会再另发私信的：落成功终态、分类器答完、被结掉。
const settledQuiet = (status) => isSucceeded(status) || status === 'answered' || status === 'superseded'
const REACHES_ASKER = new Set([...CONCLUDING_PHASES, ...PROMISING_PHASES, 'notice', 'reminder'])
// 「30 分钟一句没回」私信开头怎么说这条是怎么来的：别人私聊他、分身接的 →「私聊你」；群里点名他、分身接的 →「群里点名你」；其余是找 bot 的。只看任务结构。
const unansweredLeadOf = (task) => (isTwinDmTask(task) ? '私聊你' : isOnBehalfTask(task) ? '群里点名你' : '群里 @我')
export const deliverUnansweredAddressed = async ({ config = {}, store, now = Date.now(), deps = {} }) => {
  const tasks = store.list()
  // 会话从义务账本自己收（不按任务库：记 @ 在建单之前，建单失败的那条没有任务，lib/lark-reply-obligation listUnansweredAddressed）。
  const chatIds = obligationChatIds().filter((id) => String(id || '').startsWith('oc_'))
  let count = 0
  for (const item of listUnansweredAddressed({ chatIds, now })) {
    const sinceMs = Date.parse(item.addressedAt)
    const related = tasks.filter((task) => task.id === item.id || (task.linkedMessageIds || []).includes(item.id) || (task.mergedFrom || []).includes(item.id))
    const relatedIds = new Set(related.map((task) => task.id))
    const answeringIds = new Set(answeringIdsOf(tasks, item.id))
    const outbox = listOutbox({ chatId: item.chatId, sinceMs })
    const sent = outbox.filter((entry) => !entry.gated)
    const replied = sent.some((entry) => entry.anchor === item.id || entry.taskId === item.id ||
      (answeringIds.has(entry.taskId) && CONCLUDING_PHASES.includes(entry.phase)) ||
      (relatedIds.has(entry.taskId) && REACHES_ASKER.has(entry.phase) && Boolean(item.asker) && (entry.to === item.asker || (entry.mentions || []).includes(item.asker))))
    const own = related.find((task) => task.id === item.id)
    const informed = Boolean(own) && Boolean(config.notifyOpenId) && listOutbox({ chatId: config.notifyOpenId, sinceMs }).some((entry) => !entry.gated && entry.taskId === item.id && entry.phase !== 'start')
    const how = replied ? 'replied' : informed ? 'informed' : askObligationHow({ related, answered: sent.some((entry) => relatedIds.has(entry.taskId)), inFlight: related.some((task) => isInFlight(task.status)) })
    // 回我们的问（ask_reply）的那条：读成还在讨论的不算欠、有结论且那张单回过话的算接住（lib/lark-wait-reply askObligationHow，aven 12-02）。
    if (how) { settleAddressed({ chatId: item.chatId, id: item.id, how, now }); continue }
    if (related.some((task) => isInFlight(task.status))) continue
    // 跟着那张单走只在它停在「另有私信给负责人」的状态（没做成 / 挂起 / 扣下）时成立；那张单做完了、却没有一句到这位提问人，就没人再管这条——照常私信。
    const host = related.find((task) => task.id !== item.id && (task.mergedFrom || []).includes(item.id))
    if (host && !settledQuiet(host.status) && outbox.some((entry) => entry.gated && entry.anchor === item.id && PROMISING_PHASES.includes(entry.phase))) {
      settleAddressed({ chatId: item.chatId, id: item.id, how: 'carried', now })
      continue
    }
    const task = own || related.at(-1) || { id: item.id, chatId: item.chatId }
    // 他本人已经在这一串里回了（不经 bot / 分身，发件簿里没有）：算回了，不私信（核法同发出前核，lib/lark-group-exit principalAnsweredSince）
    const himself = await (deps.principalAnsweredSince || principalAnsweredSince)({ task: { ...task, id: item.id, messageId: item.id, chatId: item.chatId }, config, sinceMs, deps }).catch(() => false)
    if (himself) {
      settleAddressed({ chatId: item.chatId, id: item.id, how: 'replied', now })
      continue
    }
    const note = await principalNote({ config, store, task: { ...task, id: item.id, chatId: item.chatId }, text: sayUnanswered({ where: labelOf(task, config, deps), text: item.text, into: own ? null : related.at(-1) || null, taskId: related.length ? task.id : null, minutes: Math.round((now - sinceMs) / 60_000), lead: unansweredLeadOf(task) }), kind: 'unanswered', deps })
    if (note.ok) {
      settleAddressed({ chatId: item.chatId, id: item.id, how: 'notified', now })
      count += 1
    }
  }
  return count
}
