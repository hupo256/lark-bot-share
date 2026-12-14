/**
 * 出口发话前核一次这一串（从 lib/lark-group-exit 拆出，aven 12-02：那个文件超过 600 行体量线）：
 * 读的那一刻之后这一串里有没有新消息、负责人本人回没回；代答的外场单用他的身份现拉。只读、不发消息。
 * 出口（lib/lark-group-exit）原名转出这里的导出，调用方不用改。principalRun / twinOutside 跟着搬过来（出口也用，从这里引）。
 */
import { runLarkCli } from './lark-cli.mjs'
import { freshInStream } from './lark-context-local.mjs'
import { mirrorDir, readMirrorChat } from './lark-msg-mirror.mjs'
import { isOnBehalfTask, isTwinDmTask } from './lark-outbound-routes.mjs'
import { isOwnSentMessage, isTwinSent, listOutbox } from './lark-outbox.mjs'

// 用负责人的身份跑 lark-cli（出口从他的账号发 / 撤、这里现拉会话都用它）。
export const principalRun = (args, options = {}) => runLarkCli(args, { ...options, identity: 'user' })
// 代答单在不在 bot 读不到的会话里（别人私聊他 / bot 不在的群）。
const twinDm = isTwinDmTask
export const twinOutside = (task) => isOnBehalfTask(task) && (task?.twinOutside === true || twinDm(task))

// ── 发出前核一次这一串（aven 11-23「不等」，docs/plan/plan-context-2026-11-23.md 第 4 节）─────────────────────────────
// 任务的上下文是读的那一刻拍的；从读到发（分类十来秒、执行器几分钟）这一串里可能有人又说了话，或者负责人本人已经回了。
// 这里是唯一判这件事的地方：出口发话前自己核（sendReply），入口收到分类结果、还没落地前也问它（lib/lark-routes-intake，有新消息就这轮作废重判），
// worker 交结果前也问它（lib/lark-late-messages，续原会话重判）。最多重判 FRESH_REJUDGE_MAX 次，之后照发。
export const FRESH_REJUDGE_MAX = 2
const DAY_MS = 24 * 3600_000
// 读到哪了：重判时带上过的最新一条（task.freshSeenUntil）、并进补料那条时读过的（task.contextReadAt，lib/lark-task-merge）取晚的，都没有就是这条消息发出的时刻。
// 不拿「这一轮开跑」（roundStartedAt）当读到哪了（aven 12-07 PR-02418）：人工重跑、分类失败后重读回队都记新一轮，那一轮用的却还是收单时拍的上下文——
// oakley 12-05 22:15 的 @ 额度不够挂到 12-06 22:25 才跑，中间 18:14 话题里已经回过一遍，从开跑算起看不见，22:30 又把同样的话问了一遍。
export const seenUntilOf = (task) => Math.max(Number(task?.freshSeenUntil) || 0, Date.parse(task?.contextReadAt || '') || 0) || Date.parse(task?.messageCreatedAt || task?.createdAt || '') || 0
// 用他账号发、发件簿里记着是哪张单发的：message_id → taskId（会话手发的 session_say 记 null）；发件簿里没有的返回 undefined。
const sentTaskLookup = ({ chatId, sinceMs }) => {
  let byId = null
  return (messageId) => {
    byId ||= new Map(listOutbox({ chatId, sinceMs }).filter((entry) => entry.messageId).map((entry) => [entry.messageId, entry.taskId ?? null]))
    return byId.has(messageId) ? byId.get(messageId) : undefined
  }
}
// 别处用他账号发的那条在这一串里记成谁说的：不是负责人本人（不算他回了），也不是 bot（照样算新消息）。
const TWIN_ELSEWHERE = 'twin:elsewhere'
// 返回 { fresh, principalAnswered, newestAt }（lib/lark-context-local freshInStream）。镜像没开 / 没有会话 / 不知道从哪算起：当没有新消息。
// rows：调用方现拉的这个会话的消息（镜像行同形，旧 → 新）——给了就用它、不读镜像（代答的外场单没有镜像，sendReply 用负责人的身份拉了传进来）。
export const preSendCheck = ({ task, config = {}, sinceMs = seenUntilOf(task), isTask = () => false, dir = mirrorDir(), now = Date.now(), isOwn = isOwnSentMessage, taskOfSent = null, rows: given = null }) => {
  const none = { fresh: [], principalAnswered: false, newestAt: null }
  if ((!dir && !given) || !task?.chatId || !(sinceMs > 0)) return none
  try {
    // 分身用负责人账号发出去的（lib/lark-outbox isTwinSent）不是他本人说的，不算「他已经回了」。
    // 这张单自己（和并进它的）发的是这一趟说过的话，剔掉：不然分身自己的第一句会被当成新消息，后面的结论发不出去。
    // 别处用他账号在这一串说的（会话手发的 lark-say、别的单）是新说的话，照样算（aven 12-07 PR-02418：定时任务 18:14 已经在话题里回了对接结果、
    // 问了 oakley 两点，这张单 22:30 看不见又问一遍）；记成分身说的，不算他本人回了。
    const ownIds = new Set([task.id, task.messageId, ...(task.mergedFrom || []), ...(task.linkedMessageIds || [])].filter(Boolean))
    const taskOf = taskOfSent || sentTaskLookup({ chatId: task.chatId, sinceMs })
    const rows = (given || readMirrorChat({ chatId: task.chatId, beforeMs: now + 1, dir, keepDays: Math.min(15, Math.ceil((now - sinceMs) / DAY_MS) + 1) }))
      .flatMap((row) => {
        if (!isTwinSent({ chatId: task.chatId, messageId: row.id, senderId: row.sid, text: row.content, principal: config.notifyOpenId, now, isOwn })) return [row]
        return ownIds.has(taskOf(row.id)) ? [] : [{ ...row, sid: TWIN_ELSEWHERE }]
      })
    // 代答的私聊单：整个私聊当一串（他不引用、直接打字回的也算他回了）。
    return freshInStream({ rows, task, sinceMs, botIds: [config.botOpenId, config.botAppId].filter(Boolean), principal: config.notifyOpenId || null, isTask, wholeChat: twinDm(task) })
  } catch (error) {
    console.warn(`[lark-gateway] 发出前核这一串失败（照发）：${String(error?.message || error).slice(0, 120)}`)
    return none
  }
}

// 代答的外场单发出前现拉这一串「读到的那一刻之后」的消息（负责人的身份、只读），转成镜像行同形喂给 preSendCheck。
// 列消息、取原消息用 lib/lark-twin-context 的 listChatSince / fetchAskMessage（原始接口，毫秒时间、严格晚于 sinceMs；取不到会抛）。
// 用到才加载：lark-twin-context → lark-twin-dm → 本文件是一圈，出口又是 worker / 轮询进程都要加载的，不在加载时拖上它。
// 话题里的回复不在会话的主消息流列表里，所以：
//   · 任务在话题里（threadId）：只列这个话题（这一串就是它）；
//   · 不在话题里：列主消息流；再取一次任务那条原消息（anchorId），它下面后来被开了话题（负责人回人常开话题回）就把那个话题也列上。
// 取不到 / 列不到一律抛，调用方按「核不了、不发」处理，不当成没人说话。
export const chatRowOf = (message) => ({ id: message?.id || null, sid: message?.senderId || null, st: message?.senderType || 'user', ct: Number(message?.atMs) || 0, type: message?.msgType || 'text', content: message?.text ?? '', reply_to: message?.replyTo || null, root_id: message?.rootId || null, thread_id: message?.threadId || null, src: 'list' })
const threadIdOf = (task) => (String(task?.threadRootId || '').startsWith('omt_') ? task.threadRootId : null)
export const fetchChatRows = async ({ chatId, sinceMs, threadId = null, anchorId = null, run = principalRun, list = null, fetchAsk = null }) => {
  const twinContext = list && fetchAsk ? null : await import('./lark-twin-context.mjs')
  const listSince = list || twinContext.listChatSince
  if (threadId) return (await listSince({ chatId, sinceMs, threadId, run })).map(chatRowOf)
  const [main, anchor] = await Promise.all([listSince({ chatId, sinceMs, run }), anchorId ? (fetchAsk || twinContext.fetchAskMessage)({ messageId: anchorId, run }) : null])
  if (anchorId && !anchor?.ok) throw new Error('任务那条原消息取不到，核不了它下面有没有开话题')
  const opened = anchor?.item?.thread_id ? await listSince({ chatId, sinceMs, threadId: anchor.item.thread_id, run }) : []
  const inMain = new Set(main.map((message) => message.id))
  return [...main, ...opened.filter((message) => !inMain.has(message.id))].sort((a, b) => a.atMs - b.atMs).map(chatRowOf)
}
// 负责人本人从 sinceMs 起有没有在这一串里回过（巡检用，和发出前核同一套：外场单现拉、其余读镜像）→ true / false / null（外场核不了）。
// aven 12-01：Molly 在外部群点名他，他 13:07 自己回了，13:08 出口已认出「负责人已经在这一串里回了」，13:43「30 分钟没回」巡检只看 bot 发件簿、照样私信他。
export const principalAnsweredSince = async ({ task, config = {}, sinceMs, deps = {} }) => {
  const at = { ...task, freshSeenUntil: sinceMs }
  const rows = twinOutside(at) ? await outsideRowsFor({ task: at, config, deps }) : undefined
  if (rows === null) return null
  return (deps.preSendCheck || preSendCheck)({ task: at, config, sinceMs, ...(rows ? { rows } : {}) }).principalAnswered
}

// 他私信里交代、按他的话回到别人那条消息下的那句（lib/lark-principal-channel 建的指示单：回复目标是别人那条，单子 id 是他的私信）：
// 「读到的那一刻」是他交代的时刻，可他在交代之前可能已经自己回过对方了——那句再发就是重复（有过一次：
// 他自己先回了对方，再私信 bot 说办好了，分身又回了一句同样的）。
// 这种单他回没回要从被回的那条（replyTargetAt）算起、按被回的那条认这一串；不是这种单返回 null。只看结构（谁交代的、回复目标、时刻）。
export const relayAnswerCheckOf = (task) => {
  const target = task?.replyTarget?.messageId
  const sinceMs = Date.parse(task?.replyTargetAt || '')
  if (!task?.fromPrincipal || !target || target === task.messageId || !(sinceMs > 0)) return null
  return { task: { ...task, messageId: target, freshSeenUntil: sinceMs - 1 }, sinceMs: sinceMs - 1 }
}

export const outsideRowsFor = async ({ task, config, deps }) => {
  const sinceMs = seenUntilOf(task)
  if (!task?.chatId || !(sinceMs > 0)) return null
  try {
    const rows = await (deps.fetchChatRows || fetchChatRows)({ chatId: task.chatId, sinceMs, threadId: threadIdOf(task), anchorId: task.messageId || null, task, config, run: deps.principalRun || principalRun })
    return Array.isArray(rows) ? rows : null
  } catch (error) {
    console.warn(`[lark-gateway] ${task.id || ''} 发出前核不了这个会话（不发）：${String(error?.message || error).slice(0, 120)}`)
    return null
  }
}

// 要回的那条被撤回时，按序换着回的同一串里的别的消息（lib/lark-cli replyMarkdown 只在撤回时用；都回不了才直发群）：
// 这轮答的并入消息（answerFor，新的在前）→ 任务自己那条（messageId）→ 它回复的那条（replyToDirect，话题里一般是话题根）。只看结构，去掉本来要回的那条。
// aven 11-25 PR-02679：Perry 撤回了被回的那条重发，两条回复都回落直发进了群主聊天，没回进话题。
export const replyAnchorsOf = (task, anchorId) => [...new Set([...(task?.answerFor || [])].reverse().concat([task?.messageId, task?.replyToDirect]))]
  .filter((id) => typeof id === 'string' && id.startsWith('om_') && id !== anchorId)
