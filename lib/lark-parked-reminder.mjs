/**
 * 挂起任务催办：waiting_confirmation / blocked 的改码任务在等人补材料，机器人这边不会再动它。
 * 只发一次回执 = 一旦那条消息被群里的其它讨论刷下去，任务就静静躺到没人记得。
 *
 * 11-01 对话层口径（plan §1.8）：只催改码类、群里发起的任务——第 1 轮（4h）群里说一句人话，第 2 轮（8h）私信负责人一次，之后不催。
 * 第 1 轮催谁（11-19）：这单在等的人（task.waits，lib/lark-people）；没有在等的人才是提单人。发到哪看去向表（reminderTargetFor）。
 * 会话手发的对接文档 / 联调阻塞登记的「在等别人」单（lib/lark-session-wait，aven 11-28 批 3）走同一套：每盘先核他回了没有、回了就结掉（settleSessionWait）。
 * 提醒过了就不催的（aven 12-08，follow=remind：环境报错 / 等后端部署 / 联调卡在后端，lib/lark-session-wait followOf）：不进下面的轮次，
 * 交给 lib/lark-wait-watch 到点自己去环境上验一次；3 个工作日没验成静默结掉，不私信。
 * 按事项认的在等单（lib/lark-subject-waits，aven 12-09 E3）：到期不私信负责人，静默结掉（settled = expired），日报列一行；
 * 每盘到期收口之前先看一眼它们等的 bug 在表里修好了没有（lib/lark-bug-record-watch watchSubjectBugs，修好了发 bug_status 事件、等到了的单结掉）。
 * 同一处再看一眼等的文案 key 进没进语言包（lib/lark-i18n-landed watchSubjectI18n，从没齐变齐了发 i18n_landed 事件）。
 * 永不催：代答 / 实测 / 运维 / 只记一笔（契约非 change）、疑似 / 追问（parkedRemindedRound=99）；私信发起的、负责人私聊指示不催由去向表 reminderTargetFor 定（11-21 收过去）。
 * 11-01 真机：问一句「能不能发邮件」被当新需求挂起，4h 一轮催了三轮；运维「没新内容」落 blocked 也被催——催办对象错了。
 *
 * 到期的跟进从负责人的账号催（aven 11-28 分身批 3，docs/plan/plan-twin-week-2026-11-28.md）：
 *   · 催之前每一轮都核一次（waitAnswered）：在等的人在要他东西的那句之后、在同一串里说过话——
 *     不再催他，记在任务上（parkedRemindSkipped，按「人 + 要他东西的那条消息」记，下一轮、私信负责人那一轮都不再算他）；在等的人都回了就整单不催。
 *     负责人本人在这一串里又说过话（多半是他自己催了一句）、在等的人还没回：不算回了，从他那句起重新计时（remindClockAt，第 1 轮重新从 4 小时算，
 *     aven 11-28：「你催过之后重新计时」——他催过不代表对方回了，原来按「他接手了」结掉 / 不催）。
 *     「同一串」只看结构，和发出前核对同一个判法（lib/lark-context-local freshInStream）：要他东西的那条在话题里 = 这个话题；
 *     不在话题里 = 回这条的，以及他接着在群主消息流里说的。只读本机镜像，bot 不在的群镜像里没有（挂起催办只针对 bot 发起的群任务，bot 都在群里）。
 *   · 用谁的账号：运行配置 twin.chase === true 时第 1 轮群里那句给要发的那份任务带上 onBehalf: 'principal'，身份由去向表
 *     senderIdentityOf 定、结尾标记和「分身停了改投私信」由出口管，这里不另判身份。核不了的（镜像里找不到要他东西的那条、
 *     只有老单的 lastAskTo、催的是提单人）照旧 bot 身份：从他的账号催一个可能已经回了的人很难看。
 */

import { freshInStream, localThreadOf, streamOf } from './lark-context-local.mjs'
import { sendPrincipalNote, sendReply } from './lark-group-exit.mjs'
import { composeChase } from './lark-chase-say.mjs'
import { askBlockersOf } from './lark-blocked-ask.mjs'
import { chatLabel, headline, sayAskMissed, sayChaseUnwritten, sayReminderPrincipal, sayReminderQuote } from './lark-human-text.mjs'
import { mirrorDir, readMirrorChat } from './lark-msg-mirror.mjs'
import { isQuietHour } from './lark-env-down-ask.mjs'
import { dayAt, nextWorkStartAt, nextWorkdayAt, workMsBetween } from './lark-work-hours.mjs'
import { SENT_LOOKBACK_MS, isOwnSentMessage, isTwinSent, listOutbox } from './lark-outbox.mjs'
import { isSessionWaitTask, reminderTargetFor } from './lark-outbound-routes.mjs'
import { mentionOf, waitsOf } from './lark-people.mjs'
import { RELEASED_LANE, laneOf, readLaneState, rehearsing, taskVenueOf } from './lark-twin-lanes.mjs'
import { listenChatIds } from './lark-chat-activity.mjs'
import { principalIds } from './lark-grants.mjs'
import { deliverableOf, isParked } from './lark-task-status.mjs'
import { AWAIT_DUE_MIN, followOf } from './lark-session-wait.mjs'
import { REMIND_EXPIRE_WORKDAYS, addWorkdays, runWaitWatch } from './lark-wait-watch.mjs'
import { isPromiseWait, isWorkAfter } from './lark-twin-owes.mjs'
import { watchSubjectBugs } from './lark-bug-record-watch.mjs'
import { watchSubjectI18n } from './lark-i18n-landed.mjs'

// 从他的账号催这一句落哪条道（场所按这张单算，lib/lark-twin-lanes laneOf）。返回 { lane, venue }。
// 场所在演练的不从他的账号催：出口会把这句改投他私信，被等的人反倒没人催——照旧 bot 身份催（和没开 twin.chase 一样）。
// 要他回话的那条是不是分身用负责人账号发的（发件簿 as='user'）：是就由分身接着催——谁发的问、谁去催，和「改错由原发送方改」一个口径
//（aven 12-01：分身发的对接档，4 小时后却是 bot 在话题里催）。只看结构：发件簿里这条的身份；读不到按不是。
export const askedByTwin = ({ chatId, messageId, now = Date.now(), list = listOutbox }) => {
  if (!chatId || !messageId) return false
  try {
    return list({ chatId, sinceMs: now - SENT_LOOKBACK_MS }).some((entry) => entry.messageId === messageId && entry.as === 'user' && !entry.recalled)
  } catch {
    return false
  }
}

export const chaseLaneOf = ({ task, sender, config = {}, state = readLaneState(), listening = () => listenChatIds().has(task?.chatId) }) => {
  const venue = taskVenueOf({ task, dm: false, listening })
  // aven 12-09 撤了只出草稿名单：催上级也从他账号催（问进度不是承诺 / 拍板）。
  const lane = laneOf({ action: 'chase', venue, chatId: task?.chatId || null, sender, config, state })
  return { lane: lane === 'auto' && rehearsing(config, venue) ? 'draft' : lane, venue }
}

// 催的那句写不成（模型关着 / 超时 / 重试完仍是套话，lib/lark-chase-say）：不发、不问他，这一轮不计、下一轮扫描再试
//（aven 12-07 晚「要自动化、智能化…不要老是停下来问我」）；同一单累计 CHASE_UNWRITTEN_MAX 次写不成才私信他一次——说明是模型 / 通道的问题、
// 不用他定措辞——这一轮也不再试（轮次照计，按原节奏走下一轮），不无限重试刷模型。
export const CHASE_UNWRITTEN_MAX = 3
const chaseUnwritten = async ({ task, store, config, round, prevRound, reason, where, deps }) => {
  task.chaseUnwritten = (task.chaseUnwritten || 0) + 1
  const giveUp = task.chaseUnwritten >= CHASE_UNWRITTEN_MAX
  if (!giveUp) task.parkedRemindedRound = prevRound
  const notify = giveUp && !task.chaseUnwrittenNoted
  if (notify) task.chaseUnwrittenNoted = true
  store.upsert(task)
  console.log(`[lark-gateway] 挂起催办 ${task.id}（第 ${round} 轮）：${reason}，${giveUp ? '这一轮不再试' : '先不发、下一轮扫描再试'}（累计 ${task.chaseUnwritten} 次写不成）`)
  if (notify) await (deps.sendPrincipalNote || sendPrincipalNote)({ config, store, text: sayChaseUnwritten({ task, chatLabel: where, times: task.chaseUnwritten, reason }), taskId: task.id, kind: 'reminder', idempotencyKey: `${task.id}-chasefail`.slice(0, 50) })
}

// 在等的人回了话、入口读它要的时间（前台一趟约 10–60 秒，排队另算）：这段之内会话登记的在等单不按「他回了」结掉。
export const WAIT_REPLY_GRACE_MS = 15 * 60_000
const NEVER_NAG_DELIVERABLES = new Set(['answer', 'verification', 'ops', 'record'])
const DAY_MS = 24 * 3600_000
// 每轮催办间隔（默认 4h）与最多催办轮次（默认 2 轮：群里一次、负责人一次）。
export const defaultRemindAfterMs = Number(process.env.LARK_PARKED_REMIND_MS || 4 * 60 * 60 * 1000)
export const defaultRemindRounds = Number(process.env.LARK_PARKED_REMIND_ROUNDS || 2)

// 不该催的任务（纯函数）：只看这单是什么、等的是谁；发到哪 / 哪类会话不催看去向表 reminderTargetFor。
// 交付物按 lib/lark-task-status deliverableOf（没契约的只读查询单当答疑、不催，12-01 B11 和交付同一口径）。
export const isNeverNagged = (task) => Boolean(
  !task ||
  NEVER_NAG_DELIVERABLES.has(deliverableOf(task)) ||
  task.commandType === 'ops' ||
  task.suspected ||
  task.askBack ||
  (task.parkedRemindedRound || 0) >= 99,
)

// 催办从哪一刻起算：挂起的时刻；负责人本人在这一串里催过（remindClockAt）就从他最后那句起。
export const clockOf = (task) => Math.max(new Date(task.parkedAt || task.updatedAt || 0).getTime(), Date.parse(task.remindClockAt || '') || 0)
// 从起算时刻过了多久：会话登记的问按工作小时算（judgment.md §5.4「4 个工作小时没答…8 个工作小时私信 aven」，时间点只在 lib/lark-work-hours，aven 12-09），
// 别的挂起单照旧按墙上时间。
export const elapsedOf = (task, from, now) => (isSessionWaitTask(task) ? workMsBetween(from, now) : now - from)

// 纯函数：这条挂起任务当前该发第几轮催办；0 表示还不到点 / 本轮已催过 / 已催满。
// 时间锚点用 parkedAt 而非 updatedAt——催办本身要 upsert 记录轮次，会刷新 updatedAt，
// 用它当锚点会让挂起时长永远归零、催办一次后再也不触发。
export const parkedReminderRound = ({
  task,
  now,
  afterMs = defaultRemindAfterMs,
  rounds = defaultRemindRounds,
}) => {
  if (!isParked(task.status)) return 0
  const parkedAt = clockOf(task)
  if (!Number.isFinite(parkedAt) || parkedAt <= 0) return 0
  const round = Math.floor(elapsedOf(task, parkedAt, now) / afterMs)
  if (round < 1 || round > rounds) return 0
  if ((task.parkedRemindedRound || 0) >= round) return 0
  return round
}

// 纯函数：在等的这个人（wait：{ openId, messageId = 要他东西的那条 }）在那条之后、同一串里说过话没有。rows = 这个会话的镜像行（时间正序，
// 分身用负责人账号发的已剔掉）。返回 { checked, by, messageId, at }：checked=false 是镜像里找不到那条、核不了；
// by = 'waited'（他回了）/ 'principal'（负责人本人在这一串里接过话）/ null（都没有）。
// pick：只认他的这一条（入口判「本条是不是在回这张在等单」，lib/lark-wait-reply）；不给就是他在那之后的第一条。
// progress：入口读成「还在处理」的那几条（task.waitReplies，aven 11-30 PR-02679 Perry 回「启服务」）——不算回了；他最后一句这种话的时刻给 progressAt（从那句起重新计时）。
export const waitAnswered = ({ rows = [], task = {}, wait, botIds = [], principal = null, pick = null, progress = [] }) => {
  const ask = wait?.messageId ? rows.find((row) => row.id === wait.messageId) : null
  if (!ask) return { checked: false, by: null, messageId: null, at: null }
  // 群里回人一律开话题回（lib/lark-group-exit）：要他东西的那条自己带话题 id，或它回的那条消息下开出的话题，或任务本来就在的话题。
  const root = ask.root_id || ask.reply_to || ask.id
  const threadRootId = ask.thread_id || localThreadOf({ rows, msg: { replyTo: root } })?.threadId || (String(task.threadRootId || '').startsWith('omt_') ? task.threadRootId : null)
  // 拉回来的行时间只到分钟：同一分钟里的回复也要算（sinceMs 往前一毫秒），它回的那条不算。
  const stream = { id: ask.id, messageId: root, threadRootId, operator: wait.openId, chatType: task.chatType || 'group', freshIds: [ask.reply_to].filter(Boolean) }
  const { fresh, principalAnswered } = freshInStream({ rows, task: stream, sinceMs: ask.ct - 1, botIds, principal })
  const theirs = fresh.find((item) => item.senderOpenId === wait.openId && (!pick || item.messageId === pick) && !progress.includes(item.messageId))
  // 读成「还在处理 / 还在讨论」的那几条谁说的都算（aven 12-02：问开出的话题里几个人在讨论，不只被 @ 的那个）。
  const progressAt = Math.max(0, ...fresh.filter((item) => progress.includes(item.messageId)).map((item) => Number(item.at) || 0))
  // 负责人那句取最后一条：他前后催过两次，计时从后一次起。
  const answered = theirs || (principalAnswered ? fresh.findLast((item) => item.byPrincipal && item.replied) : null)
  return { checked: true, by: theirs ? 'waited' : answered ? 'principal' : null, messageId: answered?.messageId || null, at: answered?.at || null, progressAt }
}

// 这个会话的镜像行（读一次给这单的每个在等的人用）：分身用负责人账号发出去的（lib/lark-outbox isTwinSent）不是他本人说的，剔掉——同发出前核对。
export const mirrorRowsOf = ({ task, config, now, dir = mirrorDir(), isOwn = isOwnSentMessage }) => {
  if (!dir || !task?.chatId) return []
  const since = new Date(task.parkedAt || task.updatedAt || now).getTime()
  const keepDays = Math.min(15, Math.ceil(Math.max(0, now - since) / DAY_MS) + 1)
  // 要他东西的那几条本身留着：会话登记的问（task.messageId）和这单群里 @ 他要东西的那条（task.waits 的 messageId）。12-01 起群里的话都从分身账号发，
  // 剔掉它「他回没回」就核不了（12-02 先补了会话的问；aven 12-06 周复盘补记 12-01 PR-02875：改码单 14:15 问 Lena、她 14:27 在同一话题里说过话，
  // 要她东西的那条被当分身发的剔掉，核不了照催，18:23 又催了她一遍）。
  const asks = new Set([...(isSessionWaitTask(task) ? [task.messageId] : []), ...waitsOf(task).map((wait) => wait.messageId)].filter(Boolean))
  return readMirrorChat({ chatId: task.chatId, beforeMs: now + 1, dir, keepDays })
    .filter((row) => asks.has(row.id) || !isTwinSent({ chatId: task.chatId, messageId: row.id, senderId: row.sid, text: row.content, principal: config.notifyOpenId, now, isOwn }))
}

/**
 * 问开出的范围（aven 12-02 PR-02374：oakley 在话题里答了 bot 的问，入口不认、催办核到「回了」就静默结掉，第二天才有人回他）。
 * 一个问 = 我们发出的那条 + 它开出的范围，只看结构：那条所在的话题；镜像里没有话题号的（老单）= 直接引用它的回复。
 * 问一律发在话题里（lib/lark-session-wait 登记时核），主楼里不引用它的回答不算。@ 谁只决定没人答时催谁，范围里谁说的都算在这个问下面。
 */
// 同一话题先问过、并进来的旧问（lib/lark-session-wait carryAskState）：范围从最早那个旧问算起（sessionWait.scopeSince），旧问那几条本身不算（askIds）。
export const askScopeOf = ({ task, rows = [] }) => {
  const ask = rows.find((row) => row.id === task?.messageId) || null
  const askedAt = Number.isFinite(ask?.ct) ? ask.ct : Date.parse(task?.parkedAt || '') || 0
  const since = Date.parse(task?.sessionWait?.scopeSince || '')
  return {
    messageId: task?.messageId || null,
    threadId: ask?.thread_id || task?.sessionWait?.threadId || null,
    askedAt: Number.isFinite(since) && since < askedAt ? since : askedAt,
    askIds: [task?.messageId, ...(task?.sessionWait?.mergedAsks || [])].filter(Boolean),
  }
}
// 一条消息（{ threadId, replyTo, rootId }）落不落在这个问的范围里。
export const inAskScope = ({ scope, threadId = null, replyTo = null, rootId = null }) => Boolean(scope?.messageId) &&
  (Boolean(scope.threadId && threadId === scope.threadId) || replyTo === scope.messageId || rootId === scope.messageId)
// 拉回来的行时间只到分钟：问之后同一分钟里的话也要算。
const SCOPE_SLACK_MS = 60_000
// 范围里人说的话（时间正序，rows 已剔掉分身发的）：我们自己发的（bot / 发件簿）、问本身、撤回只剩标记的、系统消息不算。
export const askScopeRows = ({ task, rows = [], botIds = [] }) => {
  const scope = askScopeOf({ task, rows })
  return rows.filter((row) => !scope.askIds.includes(row.id) && row.ct >= scope.askedAt - SCOPE_SLACK_MS && row.type !== 'system' &&
    row.src !== 'own' && row.st !== 'app' && !botIds.includes(row.sid) && streamOf(row) !== 'gone' &&
    inAskScope({ scope, threadId: row.thread_id, replyTo: row.reply_to, rootId: row.root_id }))
}

// 有结论之后多久没人再在范围里说话就结掉这个问（aven 12-02 定 24 小时）。这是问的生存期，不是等待窗口：期间的每条话照样当场读。
export const ASK_QUIET_CLOSE_MS = 24 * 3_600_000
// 兜底只往回看这么久：任务库 24 小时清一次，再早的读没读过核不了。
const MISSED_LOOKBACK_MS = 6 * 3_600_000

/**
 * 这条是不是冲着我们来的（负责人 / 分身 / bot），只看结构（aven 12-04「不要老问这些很不 AI 的问题」）：问开出的话题里没 @ 人的话是接着我们的问说的，算；
 * @ 了负责人或 bot 的算；只 @ 了别人的是别人之间在说（PR-02838 话题里 Perry「@Lena 验收吗」、Lena「@Perry 我验收过了」），不算。
 * 话题里的回复 reply_to 一律是话题根（就是我们的问），分不出「回的是谁」，所以不拿 reply_to 判。
 */
export const addressedToUs = ({ row, ourIds = [] }) => {
  const mentioned = (Array.isArray(row?.mentions) ? row.mentions : []).map((m) => m?.id).filter(Boolean)
  return !mentioned.length || mentioned.some((id) => ourIds.includes(id))
}

// 范围里冲着我们来的话、入口却一直没读到（入口漏了：断网丢事件、网关当时在重启…）：没建过单、没并进别的单、在等单上也没记过读法，
// 而且过了入口读一条的时间（WAIT_REPLY_GRACE_MS）。负责人自己说的不算（他看得见）；别人之间的对话（addressedToUs）不算，只记日志。
// 问已经结了（不在挂起：会话关成不用了 / 别处做完 / 被取代 / 过期）的一律不报（aven 12-04：sw- 单 15:24 关了，16:19 还把 Perry 和 Lena 互相 @ 的两句私信上报）。
// 返回 [{ messageId, sid, at, text, waited }]（waited：是不是在等的那个人说的），已私信过的不再列。
export const missedAskReplies = ({ task, rows = [], store, config = {}, now = Date.now() }) => {
  if (!isSessionWaitTask(task) || !isParked(task.status)) return []
  const principals = principalIds(config)
  const botIds = [config.botOpenId, config.botAppId].filter(Boolean)
  const waited = new Set(waitsOf(task).map((wait) => wait.openId))
  const read = new Set([...Object.keys(task.waitReplies || {}), ...(task.sessionWait?.missedNotified || [])])
  const tasks = store?.list?.() || []
  const merged = new Set(tasks.flatMap((item) => [...(item.linkedMessageIds || []), ...(item.mergedFrom || []), ...(item.freshIds || [])]))
  const unread = askScopeRows({ task, rows, botIds })
    .filter((row) => !principals.includes(row.sid) && !read.has(row.id) && !merged.has(row.id) && !store?.has?.(row.id) &&
      now - row.ct >= WAIT_REPLY_GRACE_MS && now - row.ct <= MISSED_LOOKBACK_MS)
  const others = unread.filter((row) => !addressedToUs({ row, ourIds: [...principals, ...botIds] }))
  if (others.length) console.log(`[lark-gateway] 问 ${task.id}：范围里 ${others.length} 条是别人之间在说（只 @ 了别人），不报：${others.map((row) => row.id).join('、')}`)
  return unread.filter((row) => !others.includes(row))
    .map((row) => ({ messageId: row.id, sid: row.sid, at: row.ct, text: String(row.content || '').replace(/\s+/g, ' ').trim().slice(0, 120), waited: waited.has(row.sid) }))
}

// 入口读过的他的回话（lib/lark-wait-reply noteWaitReply）：{ <消息 id>: done / progress / other }。
const progressIdsOf = (task) => Object.entries(task?.waitReplies || {}).filter(([, verdict]) => verdict === 'progress').map(([id]) => id)
const skipKey = (openId, askId) => `${openId}|${askId || ''}`
// 这一轮还欠着的在等的人：去掉之前核到已回的（parkedRemindSkipped）和这一轮核到已回的。
// 返回 { owed, skipped（本轮新记的）, unchecked（核不了的人的 openId）, restartAt（负责人在这一串里最后说话的时刻 ms，没有为 0）}。
export const owedWaits = ({ task, rows = [], config = {}, round, now = Date.now() }) => {
  const before = new Set((task.parkedRemindSkipped || []).map((skip) => skipKey(skip.openId, skip.askId)))
  const owed = []
  const skipped = []
  const unchecked = new Set()
  let restartAt = 0
  for (const wait of waitsOf(task)) {
    if (before.has(skipKey(wait.openId, wait.messageId))) continue
    const seen = waitAnswered({ rows, task, wait, botIds: [config.botOpenId, config.botAppId].filter(Boolean), principal: config.notifyOpenId || null, progress: progressIdsOf(task) })
    if (seen.by === 'principal') restartAt = Math.max(restartAt, (seen.at ? new Date(seen.at).getTime() : 0) || 0)
    if (seen.by !== 'waited' && seen.progressAt) restartAt = Math.max(restartAt, seen.progressAt)
    if (seen.by === 'waited') skipped.push({ openId: wait.openId, askId: wait.messageId || null, by: seen.by, messageId: seen.messageId, at: seen.at ? new Date(seen.at).toISOString() : null, round, notedAt: new Date(now).toISOString() })
    else {
      owed.push(wait)
      if (!seen.checked) unchecked.add(wait.openId)
    }
  }
  return { owed, skipped, unchecked, restartAt }
}

// 群里那一轮在下班时段到期（aven 12-07 PR-02875：18:12 问 Perry，22:24 起了一句从他账号 @ Perry 的催）：先不催，把起算时刻挪到
// 「下一次上班时这一轮正好到期」（下一个工作日 09:30），轮次不记——上班后那一盘照常先核他回了没有、再按上下文写；结单期限跟着起算时刻一起顺延。
// 下班不回群 / 不 @ 人同 lib/lark-env-down-ask isQuietHour（时间点只在 lib/lark-work-hours）。私信负责人那一轮不受影响。
export const deferToWorkHours = ({ task, round, now, afterMs = defaultRemindAfterMs }) => {
  const at = nextWorkStartAt(now) - round * afterMs
  if (at <= clockOf(task)) return false
  task.remindClockAt = new Date(at).toISOString()
  task.parkedQuietDeferred = (task.parkedQuietDeferred || 0) + 1
  return true
}

// 负责人在这一串里催过 / 范围里有人读成还在处理 / 对方报了日子，比现在的起算时刻还晚：从那一刻起重新计时，轮次清零（重来一遍：4 小时群里、8 小时私信）。返回 true = 重新计时了，这一盘不催。
const restartClock = ({ task, restartAt }) => {
  if (!restartAt || restartAt <= clockOf(task)) return false
  task.remindClockAt = new Date(restartAt).toISOString()
  task.parkedRemindedRound = 0
  task.parkedRestarts = (task.parkedRestarts || 0) + 1
  console.log(`[lark-gateway] 挂起催办 ${task.id}：在等的人还没交，从 ${task.remindClockAt} 起重新计时（有人又说过话或对方报了日子，第 ${task.parkedRestarts} 次）`)
  return true
}

// 会话登记的「在等别人」单（lib/lark-session-wait）就是一个问：每一盘都核一次（只读本机镜像），返回 true = 这一盘不再催它。
//   · 有结论了（入口读成 done，记在 sessionWait.answeredAt，lib/lark-wait-reply noteWaitReply）：不再催；问开出的范围里安静满 24 小时结掉。
//   · 还没结论：在等的人说过话的不在群里催他（parkedRemindSkipped）；范围里有人读成「还在处理 / 还在讨论」、或负责人在这一串里催过，
//     从那句起重新计时；催满轮次再过一个间隔（默认 12 小时）结掉。「他回了」不等于有结论（aven 12-02 PR-02374：原来核到他回了就静默结掉，
//     答复没人接，第二天才有人回他）——答复由入口当场读（lib/lark-ingest 的 ask_reply 触发），这里不凭「说过话」结单。
// 同一件事换了个话题又问了一遍、他在新的那个里答了（aven 12-07 PR-02653：09:12 话题 A 问 oakley「bill-list 的 productId 支持多值」，
// 10:30 会话在话题 B 又问同一件事、10:58 他在 B 里答了；A 只按同话题合并、没被结掉，13:12 照催「还等你回」，碰上退回草稿道成了一条过时的草稿私信）。
// 判据只看结构：同群、同项目、比这张晚登记的问，答它的人正是这张在等的人 → 这张过时了。返回那张新问，没有为 null。
export const answeredInNewerAsk = ({ task, store }) => {
  const waited = new Set(waitsOf(task).map((wait) => wait.openId).filter(Boolean))
  const since = Date.parse(task.sessionWait?.registeredAt || task.createdAt || '')
  if (!waited.size || !task.project || !Number.isFinite(since)) return null
  return (store?.list?.() || []).find((other) => other.id !== task.id && isSessionWaitTask(other) && other.chatId === task.chatId && other.project === task.project &&
    Date.parse(other.sessionWait?.registeredAt || '') > since && waited.has(other.sessionWait?.answeredBy)) || null
}

// ── 等对方给（follow=expire）：到期私信负责人一次、结掉，不在群里追（judgment.md §5.3 / §5.4，aven 12-09 PR-02418：oakley 说了
// 「有接口文档了我同步你」，会话还登记成要追的对接，bot 第二天又在群里 @ 他「给个时间呗」）。──
// 到期时刻只在这里定（纯函数）。返回 { at, promise }（promise = 他许下文的那句镜像行；登记时就是 expire 的为 null），不是「等」返回 null。
//   · 登记就是 expire 的（work_after / await）：sessionWait.expireAt；他后来报了日子（eta）且更晚，以报的为准；
//   · 要追的问（chase）：被等的人在问的范围里接了话、没给（入口读成 progress）= 他许了下文，转成等——报了日子到那天 18:00
//     （报的时刻更晚就到那时），没报到他那句之后下一个工作日 18:00。没 @ 谁的问，范围里谁接的都算。
//     问之前就许了的（登记时记进来的 sessionWait.priorPromise，lib/lark-session-wait priorPromiseOf）：从问那一刻起算下一个工作日 18:00，不按那句算（那句可能是前几天的，一登记就到期）。
//     负责人明说「跟到 XX 为止」（until）的照追，不转。不另存字段：从话题里那句现算，已挂着的单上线即按新规则走。
export const awaitDueOf = ({ task, rows = [], config = {} }) => {
  if (!isSessionWaitTask(task) || !isParked(task.status) || task.sessionWait?.until) return null
  const follow = followOf(task)
  const eta = Date.parse(task.sessionWait?.eta || '')
  const etaDue = Number.isFinite(eta) ? Math.max(eta, dayAt(eta, AWAIT_DUE_MIN)) : 0
  if (follow === 'expire') {
    const at = Date.parse(task.sessionWait?.expireAt || '')
    return Number.isFinite(at) ? { at: Math.max(at, etaDue), promise: null } : null
  }
  if (follow !== 'chase') return null
  const waited = new Set(waitsOf(task).map((wait) => wait.openId))
  const promise = askScopeRows({ task, rows, botIds: [config.botOpenId, config.botAppId].filter(Boolean) })
    .filter((row) => task.waitReplies?.[row.id] === 'progress' && (!waited.size || waited.has(row.sid))).at(-1)
  if (!promise) return null
  return { at: etaDue || nextWorkdayAt(Math.max(promise.ct, Date.parse(task.parkedAt || '') || 0), AWAIT_DUE_MIN), promise }
}

const oneLine = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
const awaitExpiredText = ({ task, promise, config = {} }) => {
  const where = chatLabel(task, { chatNames: config.chatNames || {} })
  const item = oneLine(task.sessionWait?.item || task.summary, 80)
  const names = waitsOf(task).map((wait) => wait.name).filter(Boolean)
  const who = (promise && (waitsOf(task).find((wait) => wait.openId === promise.sid)?.name || mentionOf(promise.sid, { task, config })?.name || promise.sname)) || names.join('、') || '对方'
  return promise
    ? `${item}：${who} 在话题里说「${oneLine(promise.content, 80)}」，到现在还没给（${where}）。群里我没再追，要你自己跟一下。`
    : `${item}：在等 ${who} 给，到现在还没来（${where}）。群里我没再追，要你自己跟一下。`
}

/** 到期（挂起催办那一盘调）：没到点什么都不做；到点私信负责人一次、结掉。不在群里催。返回 true = 这一盘处理过它。 */
export const expireAwait = async ({ task, store, config = {}, now = Date.now(), due, deps = {} }) => {
  if (!isParked(task.status)) return false
  if (!due || now < due.at) return true
  // 许给对方下文的（work_after / 按事项认的，aven 12-09 E3，带不带事项键一样）：到期不私信 aven，静默结掉，
  // 日报列一行「许了 X、还在等 Y、等了几天」（lib/lark-daily-report）；期间对方来追问照 sessionWait.log 照实答（认单那一处）。
  if (isPromiseWait(task)) {
    task.sessionWait = { ...task.sessionWait, settled: 'expired', settledAt: new Date(now).toISOString() }
    store.upsert(task)
    store.supersede({ id: task.id, note: '许给对方的进展到期还没等到，不私信 aven，日报列一行，结掉。' })
    console.log(`[lark-gateway] 在等 ${task.id}（许了下文）：到期没等到，静默结掉（日报列一行）`)
    return true
  }
  const text = awaitExpiredText({ task, promise: due.promise, config })
  const sent = await (deps.sendPrincipalNote || sendPrincipalNote)({ config, store, text, taskId: task.id, kind: 'await_expired', idempotencyKey: `${task.id}-exp`.slice(0, 50) })
  task.sessionWait = { ...task.sessionWait, settled: 'expired', settledAt: new Date(now).toISOString() }
  store.upsert(task)
  store.supersede({ id: task.id, note: '对方许的东西到期还没给，私信 aven 一次，结掉（群里不追）。' })
  console.log(`[lark-gateway] 在等 ${task.id}：到期没等到，私信 aven${sent?.ok ? '' : '（没发出去）'}、结掉`)
  return true
}

// 结掉不说话（去向表 session_wait 那几格都不发），落 superseded（每小时清理带走、不可重开）。
export const settleSessionWait = ({ task, store, config = {}, now = Date.now(), rows = [], afterMs = defaultRemindAfterMs, rounds = defaultRemindRounds }) => {
  if (!isSessionWaitTask(task) || !isParked(task.status)) return false
  const close = (by, note) => {
    task.sessionWait = { ...(task.sessionWait || {}), settled: by, settledAt: new Date(now).toISOString() }
    store.supersede({ id: task.id, note })
    console.log(`[lark-gateway] 会话登记的在等 ${task.id}：${note}`)
    return true
  }
  // 问那条撤回了（aven 12-07 PR-02374：18:54 那条问撤回重发，旧的那张一直挂着照催）：结掉。
  if (streamOf(rows.find((row) => row.id === task.messageId)) === 'gone') return close('recalled', '问那条撤回了，结掉。')
  const newer = answeredInNewerAsk({ task, store })
  if (newer) return close('answered_elsewhere', `同一件事后来又问了一遍（${newer.id}），他在那边答了，这张过时了，结掉。`)
  const scoped = askScopeRows({ task, rows, botIds: [config.botOpenId, config.botAppId].filter(Boolean) })
  const answeredAt = Date.parse(task.sessionWait?.answeredAt || '')
  const remind = followOf(task) === 'remind'
  // 提醒过的单、后端说了好（done）：先交给到点验（lib/lark-wait-watch，done 就是现在），验过才算收尾；不在这里等安静 24 小时。
  const toVerify = remind && task.sessionWait?.watch !== false && !task.sessionWait?.watchedAt && task.sessionWait?.kind !== 'env_down'
  if (Number.isFinite(answeredAt) && toVerify) return false
  if (Number.isFinite(answeredAt)) {
    const lastAt = Math.max(answeredAt, ...scoped.map((row) => row.ct))
    return now - lastAt >= ASK_QUIET_CLOSE_MS ? close('answered', '问有结论了、话题安静满 24 小时，结掉。') : true
  }
  const { owed, skipped, restartAt: waitedRestart } = owedWaits({ task, rows, config, round: task.parkedRemindedRound || 0, now })
  if (skipped.length) task.parkedRemindSkipped = [...(task.parkedRemindSkipped || []), ...skipped]
  // 范围里谁读成了「还在处理 / 还在讨论」都从那句起重新计时（没 @ 人的问没有在等的人，靠这一条）。
  const parkedAt = clockOf(task)
  // 提醒过的单不重新计时（后端接住了就交给到点验，不是「还没回完」接着催）：3 个工作日没验成 / 没人接就静默结掉，不私信。
  if (remind) {
    if (skipped.length) store.upsert(task)
    return Number.isFinite(parkedAt) && now >= addWorkdays(parkedAt, REMIND_EXPIRE_WORKDAYS) ? close('expired_quiet', `提醒过了，${REMIND_EXPIRE_WORKDAYS} 个工作日没验成、也没人接，静默结掉（不私信，日报列一行）。`) : false
  }
  // 等对方给的（他许了下文 / 登记就是 expire）：不重新计时、不按催满结，到期由 expireAwait 私信负责人一次（remindParkedTasks 接着调）。
  if (awaitDueOf({ task, rows, config })) {
    if (skipped.length) store.upsert(task)
    return false
  }
  const progressAt = Math.max(0, ...scoped.filter((row) => task.waitReplies?.[row.id] === 'progress').map((row) => row.ct))
  // 要催的问，对方报了日子（waitEta，「周四给」「明天」）：从那个时刻起算，之前不催、到点没交才按 4 小时 / 8 小时接着催（aven 12-08 PR-02418 oakley）。
  const etaAt = Date.parse(task.sessionWait?.eta || '') || 0
  if (restartClock({ task, restartAt: Math.max(waitedRestart, progressAt, etaAt) })) {
    store.upsert(task)
    return false
  }
  if (Number.isFinite(parkedAt) && elapsedOf(task, parkedAt, now) >= (rounds + 1) * afterMs) {
    return close('expired', owed.length ? `催满 ${rounds} 轮还没回，负责人已私信过，结掉。` : '一直没有结论，负责人已私信过，结掉。')
  }
  if (skipped.length) store.upsert(task)
  return false
}

// 兜底：范围里有人说了、入口没读到（missedAskReplies）——私信负责人一次（同一条只说一次），不在群里补话，也不凭这个结单。
const notifyMissedAskReplies = async ({ task, rows, store, config, now, deps }) => {
  const missed = missedAskReplies({ task, rows, store, config, now })
  if (!missed.length) return
  const names = Object.fromEntries(missed.map((item) => [item.sid, mentionOf(item.sid, { task, config })?.name || '']))
  const text = sayAskMissed({ task, chatLabel: chatLabel(task, { chatNames: deps.chatNames }), missed: missed.map((item) => ({ ...item, name: names[item.sid] || '' })) })
  const receipt = await (deps.sendPrincipalNote || sendPrincipalNote)({ config, store, text, taskId: task.id, kind: 'ask_missed', idempotencyKey: `${task.id}-miss-${missed[0].messageId}`.slice(0, 50) })
  console.log(`[lark-gateway] 问 ${task.id}：范围里 ${missed.length} 条话入口没读到，私信负责人：${receipt?.ok ? 'ok' : receipt?.reason || 'skipped'}`)
  if (!receipt?.ok) return
  task.sessionWait = { ...(task.sessionWait || {}), missedNotified: [...(task.sessionWait?.missedNotified || []), ...missed.map((item) => item.messageId)].slice(-50) }
  store.upsert(task)
}

// 被等的人在问的范围里说过的话（最近 3 条，给到点验的实测单读局面）。
const heardOf = ({ task, rows = [], config = {} }) => {
  const waited = new Set(waitsOf(task).map((wait) => wait.openId))
  return askScopeRows({ task, rows, botIds: [config.botOpenId, config.botAppId].filter(Boolean) })
    .filter((row) => !waited.size || waited.has(row.sid)).slice(-3).map((row) => String(row.content || '').replace(/\s+/g, ' ').trim().slice(0, 80)).filter(Boolean)
}

export const remindParkedTasks = async ({ config, store, now = Date.now(), deps = {} }) => {
  // 到期收口之前：按事项认的在等单等的 bug 在表里修好了的、等的文案 key 进了语言包的先等到（读失败只记日志，不挡催办）。
  await (deps.watchSubjectBugs || watchSubjectBugs)({ config, store, now }).catch((error) => console.warn(`[lark-gateway] 在等单的 bug 状态没看成（忽略）：${String(error?.message || error).slice(0, 160)}`))
  await (deps.watchSubjectI18n || watchSubjectI18n)({ config, store, now }).catch((error) => console.warn(`[lark-gateway] 在等单的文案 key 没看成（忽略）：${String(error?.message || error).slice(0, 160)}`))
  for (const task of store.list()) {
    if (isNeverNagged(task)) continue
    // 等着接着做的（lib/lark-twin-owes work_after）：不催、不验，到期静默结掉（日报列一行）；没到点什么都不做。
    if (isWorkAfter(task)) {
      await (deps.expireAwait || expireAwait)({ task, store, config, now, due: awaitDueOf({ task, config }), deps })
      continue
    }
    const sessionAsk = isSessionWaitTask(task)
    const askRows = sessionAsk ? (deps.mirrorRows || mirrorRowsOf)({ task, config, now }) : null
    if (sessionAsk) await notifyMissedAskReplies({ task, rows: askRows, store, config, now, deps })
    if (sessionAsk && settleSessionWait({ task, store, config, now, rows: askRows })) continue
    // 等对方给（他许了下文 / 登记就是 await）：不在群里追，到期私信负责人一次（judgment.md §5.4）。
    const due = sessionAsk ? awaitDueOf({ task, rows: askRows, config }) : null
    if (due) {
      await (deps.expireAwait || expireAwait)({ task, store, config, now, due, deps })
      continue
    }
    if (sessionAsk && followOf(task) === 'remind') {
      await (deps.watchWait || runWaitWatch)({ task, store, config, now, heard: heardOf({ task, rows: askRows, config }), deps: deps.watchDeps || {} })
      continue
    }
    const round = parkedReminderRound({ task, now })
    // 催到哪看去向表（lib/lark-outbound-routes reminderTargetFor）：许在原会话要材料的第 1 轮在原会话催、之后私信负责人；
    // bug 表的单群里静默（aven 11-13），每轮都私信负责人；这一格不催的跳过。
    // 没 @ 谁的问（aven 12-02）：群里没有人可催，第 1 轮就私信负责人，之后不再说。
    const openAsk = sessionAsk && !waitsOf(task).length
    // 停下来卡的全是内部的事（问负责人本人 / 点名他 / 我方工具故障，askBlockersOf 一条不剩）、群里也没在等谁：不在群里催提单人，只私信负责人——
    // 原来没在等的人就拿第一条原始阻塞 @ 提单人（aven 12-08 复盘 12-07 PR-02875：「上一轮已问 aven 在哪个分支接着做」被写成催 Perry 的草稿）。
    const outsideBlockers = askBlockersOf({ blockers: task.outcome?.blockers || [], owner: task.outcome?.owner || task.owner || null, config })
    const internalOnly = !sessionAsk && !waitsOf(task).length && (task.outcome?.blockers || []).length > 0 && !outsideBlockers.length
    const target = !round ? 'none' : openAsk || internalOnly ? 'principal' : reminderTargetFor(task, round)
    if (target === 'none') continue
    // 会话登记的问按工作小时算，到期本就落在上班；扫描碰巧在下班（19:30 前到期、19:30 后才扫到）就跳过这一盘，上班后那一盘照常发，起算时刻不动。
    if (target === 'origin' && sessionAsk && (deps.isQuietHour || isQuietHour)(now)) continue
    if (target === 'origin' && (deps.isQuietHour || isQuietHour)(now) && deferToWorkHours({ task, round, now })) {
      store.upsert(task)
      console.log(`[lark-gateway] 挂起催办 ${task.id}（第 ${round} 轮）：下班时段不在群里催，顺延到 ${task.remindClockAt} 起算（下一次上班到期）`)
      continue
    }
    // 每轮都私信负责人的那种（bug 表单，群里静默）：私信只发一次——第 1 轮说过了，第 2 轮同一句再发是重复（11-28 盘催办：四条私信两两相同）。
    if (target === 'principal' && round > 1 && (openAsk || internalOnly || reminderTargetFor(task, 1) === 'principal')) {
      task.parkedRemindedRound = round
      store.upsert(task)
      continue
    }
    // 先核在等的人回了没有（每一轮都核，私信负责人那一轮也是：人都回了还说「没人补材料」是假话）。
    const waits = waitsOf(task)
    const waitRows = waits.length ? askRows || (deps.mirrorRows || mirrorRowsOf)({ task, config, now }) : askRows
    const { owed, skipped, unchecked, restartAt } = waits.length ? owedWaits({ task, rows: waitRows, config, round, now }) : { owed: [], skipped: [], unchecked: new Set(), restartAt: 0 }
    if (skipped.length) task.parkedRemindSkipped = [...(task.parkedRemindSkipped || []), ...skipped]
    if (owed.length && restartClock({ task, restartAt })) {
      store.upsert(task)
      continue
    }
    // 先记轮次再发：发送失败也不会在下一轮定时器里重复轰炸（幂等键同样带轮次兜底）。催的那句写不成时退回（chaseUnwritten）。
    const prevRound = task.parkedRemindedRound
    task.parkedRemindedRound = round
    store.upsert(task)
    for (const skip of skipped) console.log(`[lark-gateway] 挂起催办 ${task.id}（第 ${round} 轮）不催 ${skip.openId}：他已经在这一串里回了（${skip.messageId || '?'}）`)
    // 问（会话登记的在等单）还没结论：群里那一轮只 @ 还没说话的在等的人，没有就不在群里说（没 @ 人的问没有人可催）；
    // 私信负责人那一轮照发——在等的人说过话但没给结论也要让他知道（aven 12-02）。
    if ((waits.length || sessionAsk) && !owed.length && !(sessionAsk && target === 'principal')) {
      console.log(`[lark-gateway] 挂起催办 ${task.id}（第 ${round} 轮）：在等的人都已经回了，群里不催`)
      continue
    }
    // 重新计时过的轮次号会重来：幂等键带上第几次重新计时，不然重来那一轮被当成重复拦下。
    const key = `${`${task.id}-e${task.epoch || 0}-rm${round}`.slice(0, 50)}${task.parkedRestarts ? `r${task.parkedRestarts}` : ''}`
    const where = chatLabel(task, { chatNames: deps.chatNames })
    // 催谁问 lib/lark-people：这单还欠着的在等的人（task.waits：上一轮群里 @ 了谁、等他做什么），回在 @ 他的那条消息下；没有在等的人才催提单人。
    // aven 11-19：等别人的事原来催的是当初提单的人，被等的那个人没人提醒。
    const chased = owed.map((wait) => ({ wait, mention: mentionOf(wait.openId, { task, config, name: wait.name || '' }) })).filter((item) => item.mention)
    const waiting = chased.map((item) => item.mention)
    const asker = mentionOf(task.operator, { task, config, allowPrincipal: true, name: '' })
    const mentions = waiting.length ? waiting : asker ? [asker] : []
    const askedIn = chased.find((item) => item.wait.messageId)?.wait.messageId || null
    // 从负责人账号催只给核过的（要 @ 的在等的人都在镜像里找到了要他东西的那条），且这一格按道表是自动道（chaseLaneOf：场所开着、没在演练、
    // 11-29 复查：原来只看 twin.chase 开没开）。身份本身由去向表按 onBehalf + 单上的道定。
    const twinAsked = chased.length > 0 && askedIn ? (deps.askedByTwin || askedByTwin)({ chatId: task.chatId, messageId: askedIn, now }) : false
    const lane = twinAsked ? { lane: RELEASED_LANE, venue: null }
      : config?.twin?.chase === true && chased.length > 0 && chased.every((item) => !unchecked.has(item.wait.openId)) ? (deps.chaseLaneOf || chaseLaneOf)({ task, sender: chased[0].wait.openId, config }) : null
    const asPrincipal = twinAsked || lane?.lane === 'auto'
    const remindIn = waiting.length ? { ...task, operator: waiting[0].openId, ...(askedIn ? { replyTarget: { messageId: askedIn, inThread: true } } : {}), ...(asPrincipal ? { onBehalf: 'principal', twinLane: lane.lane, ...(lane.venue ? { twinVenue: lane.venue } : {}) } : {}) } : task
    // 提醒他欠的那件：只催一个人时用要他做的那件（wait.item），否则用挂起时的第一条阻塞。
    const blocker = (chased.length === 1 && chased[0].wait.item) || outsideBlockers[0] || chased[0]?.wait.item || null
    // 会话登记的在等：等的是对方回话，不是补材料让 bot 接着做（「补上回我一句就继续」是假话）。
    const replyOnly = isSessionWaitTask(task)
    // 群里那句按上下文现写（lib/lark-chase-say，aven 12-07 清模板腔）；写不成 / 还是套话就扣成草稿私信他（hold），不退回模板发群。
    // contextRows：给模型看被催的人在群里别处说过什么（不剔分身发的，前一句多半是 aven 说的），读到他已经回应过就不催（chase.skip，aven 12-07）。
    const contextRows = target === 'origin' && chased.length ? (deps.contextRows || readMirrorChat)({ chatId: task.chatId, beforeMs: now + 1, keepDays: 1 }) : null
    const chase = target === 'origin' ? await (deps.composeChase || composeChase)({ config, task: remindIn, names: waiting.length ? waiting.map((m) => m.name).filter(Boolean) : [task.operatorName].filter(Boolean), people: chased.map((item) => item.wait.openId), blocker, replyOnly, round, rows: waitRows || [], contextRows, askedIn: askedIn || task.messageId || null, headline: headline(task), deps: deps.chaseDeps || {} }) : null
    if (chase && !chase.ok) {
      await chaseUnwritten({ task, store, config, round, prevRound, reason: chase.reason, where, deps })
      continue
    }
    // 模型读上下文判断被催的人已经回应过（在别的话题里说了「明天」这类）：这回不催，记成他回了（之后的轮次也不在群里催他，同 waitAnswered 核到回了）。
    if (chase?.skip) {
      const at = new Date(now).toISOString()
      task.parkedRemindSkipped = [...(task.parkedRemindSkipped || []), ...chased.map((item) => ({ openId: item.wait.openId, askId: item.wait.messageId || null, by: 'context', reason: chase.skip, round, notedAt: at }))]
      store.upsert(task)
      console.log(`[lark-gateway] 挂起催办 ${task.id}（第 ${round} 轮）不催：${chase.skip}`)
      continue
    }
    const receipt = target === 'origin'
      ? await (deps.sendReply || sendReply)({ config, store, task: remindIn, phase: 'reminder', text: chase.text, voiced: true, mentions, idempotencyKey: key })
      : await (deps.sendPrincipalNote || sendPrincipalNote)({ config, store, text: sayReminderPrincipal({ task, chatLabel: where, groupChased: reminderTargetFor(task, 1) === 'origin' && !openAsk && !internalOnly, replyOnly, discussed: sessionAsk && askScopeRows({ task, rows: askRows, botIds: [config.botOpenId, config.botAppId].filter(Boolean) }).length > 0 }), quote: sayReminderQuote({ task, waits: owed.length ? owed : waits }), taskId: task.id, kind: 'reminder', idempotencyKey: key })
    console.log(`[lark-gateway] 挂起催办 ${task.id}（第 ${round} 轮，${target === 'origin' ? `${waiting.length ? '群里对在等的人' : '群里对提单人'}${asPrincipal ? '，负责人账号' : ''}` : '私信负责人'}）：${receipt?.ok ? 'ok' : receipt?.reason || 'skipped'}`)
  }
}
