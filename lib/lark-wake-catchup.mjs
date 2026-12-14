/**
 * 开盖补拉群消息：机器睡着时长连接是断的；飞书事件推送失败只按 15s / 5min / 1h / 6h 重试 4 次（约 7 小时），
 * 正好落在 Power Nap 半醒窗口的概率很低，合盖一夜的 @ 基本收不到。
 * 做法：每分钟看一次「中间睡过没有 / 盖子合着没有」，记下睡前最后一次醒着的时刻；开盖后用 bot 身份把 bot 所在群
 * 从那一刻（多留 2 分钟重叠）起的消息拉一遍，送进同一条 ingest——任务幂等靠 store（已建过任务的消息直接跳过）。
 * 拉不到的会话不丢窗口（11-14，E4）：记下它没补完的起点（落在「上次活着」同一个状态文件里，重启后还在），下一次开盖 / 重启补拉带着原起点一起拉，
 * 平时每 10 分钟重试一次，补上为止；上限见 PENDING_*。应用没有读这个会话的权限（authorization 类错误）直接放弃、不重试。
 * 整轮全失败仍是下分钟重试、连续 3 次后不再每分钟刷日志——改走上面的 10 分钟重试，不再把窗口丢掉。
 * 按群列只带得出窗口内新发的主消息；主消息更早的老话题里的回复另按话题列（11-18，见 lark-catchup-threads）。
 * 本地消息镜像（11-21，lib/lark-msg-mirror）：发现睡过 onGap 记成镜像收不到的时段；补拉列到的每一页 onListed 补进镜像（含机器人消息）；
 * 一个会话 / 话题补完 onPulled 记一段已补上（钩子都可选，gateway 注入）。
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { listThreadMessages, mergeCatchupThreads, threadRepliesInWindow } from './lark-catchup-threads.mjs'
import { listBotChatIds, listChatMessages } from './lark-cli.mjs'
import { larkRuntimeDir } from './lark-paths.mjs'
import { isLidClosed, lastSystemSleepAt } from './lark-power.mjs'

const TICK_MS = 60_000
const OVERLAP_MS = 120_000
const MAX_PAGES = 10
const GIVE_UP_AFTER_FAILURES = 3
// 重启补拉只认 24h 内的「上次活着」时刻：更早的多半是停了很久，拉一天的群消息进 ingest 没意义。
const MAX_RESTART_GAP_MS = 24 * 3600_000
const RECENT_CHAT_MS = 7 * 24 * 3600_000
// 私信会话（aven 11-02：私信「test 和 pre 一样吗」被分流丢了 5 分钟）：补拉原来只补群，重启那十几秒里的私信只能等飞书重投（15s / 5min / 1h）。
// 任务库 24h 就清，所以把见过的私信会话（oc_ 会话 id）记在「上次活着」同一个状态文件里，留 30 天、最多 20 个。
export const DM_CHAT_KEEP_MS = 30 * 24 * 3600_000
export const DM_CHAT_MAX = 20
// 限流（11-03 开盖补拉：连着列 15 个会话，3 个群撞「TAT endpoint rate limited (HTTP 429)」被跳过——lark-cli 每次调用都先取一次应用令牌）：
// 会话之间隔 PACE_MS；瞬时失败（限流 / 网络）的会话按 RETRY_DELAYS_MS 再补两轮，还不行才算拉不到。
export const CATCHUP_PACE_MS = 300
export const CATCHUP_RETRY_DELAYS_MS = [5_000, 15_000]
// 重启补拉提速（aven 12-01）：原来起来后等第一个 60 秒 tick 才补、会话一个接一个拉（一次 lark-cli 约 2.5 秒），
// 重启空窗里的消息中位 84 秒才送进来。现在消息长连接一连上就补（gateway 在 onLink 'up' 调 kick）：不能比长连接早——
// 补完到连上之间来的消息两头都接不到。长连接迟迟不报连上，起来 RESTART_FIRST_TICK_MS 也补（startWakeCatchup 的 firstTickMs）。
// 同时拉 CATCHUP_CONCURRENCY 个会话（各条线自己隔 PACE_MS、错开起步；撞限流照旧走上面的重试），私信先拉、群按最近有任务排。
export const RESTART_FIRST_TICK_MS = 15_000
export const CATCHUP_CONCURRENCY = 3
// 补拉顺序：私信（找 aven 的话）→ 群 → 老话题；同类保持传入顺序（调用方已按最近排好）。纯函数。
const KIND_ORDER = { p2p: 0, group: 1, thread: 2 }
export const orderCatchupTargets = (targets = []) => targets.map((target, index) => ({ target, index })).sort((a, b) => (KIND_ORDER[a.target.chatType] ?? 1) - (KIND_ORDER[b.target.chatType] ?? 1) || a.index - b.index).map(({ target }) => target)
// 并发拉：concurrency 条线从同一个队列取，各线第 i 条起步错开 i × paceMs、两次之间隔 paceMs。
export const runPaced = async ({ items = [], concurrency = CATCHUP_CONCURRENCY, paceMs = CATCHUP_PACE_MS, pause, run }) => {
  let next = 0
  const lane = async (laneIndex) => {
    if (laneIndex > 0) await pause(laneIndex * paceMs)
    for (let first = true; next < items.length; first = false) {
      const item = items[next]
      next += 1
      if (!first) await pause(paceMs)
      await run(item)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, (_, laneIndex) => lane(laneIndex)))
}
// 没补完的窗口（11-14，E4）：原来某个会话拉不到就「跳过」、整轮连续 3 次失败就「放弃本窗口」，这段时间里的 @ 之后再也不补
//（近一周 4 轮共 11 个会话被跳过：DNS / 连接抖动 / 限流 / 超时，全是过一会儿就好的；整窗放弃在 11-03 前出现过 12 次）。
// 现在按会话记 { since 没补完的起点, chatType, failedAt 第一次没拉到的时刻, attempts 已试次数 }：
// - 下一次开盖 / 重启补拉带着原起点一起拉；没有新窗口时每 PENDING_RETRY_MS 重试一次（只拉没补完的那几个，不列全部群）；
// - 试满 PENDING_MAX_ATTEMPTS 次（约 2 小时醒着的时间）或记下超过 PENDING_KEEP_MS 还没补上（拉之前先清）就放弃并记一行日志——
//   按「记下多久」而不是「窗口多长」算：周末合盖两天半的窗口本来就会整段补，不能因为开盖那一下网络没好就丢；
// - 权限类错误（应用没有读这个会话的权限 / bot 已不在群里）重试也不会好，直接放弃。
export const PENDING_RETRY_MS = 10 * 60_000
export const PENDING_MAX_ATTEMPTS = 12
export const PENDING_KEEP_MS = 72 * 3600_000
// lark-cli 的权限类错误：type authorization（missing_scope / user_unauthorized），或飞书 im 的 230002（bot 不在群）/ 230006 / 230013 / 230027、99991672（缺 scope）。
// 只认这些明确的形态：认错了把瞬时错误当权限会丢窗口，反过来最多白试 12 次。
const PERMISSION_REASON_RE = /"type":\s*"authorization"|\bauthorization\/|missing_scope|user_unauthorized|\b(?:230002|230006|230013|230027|99991672)\b/i
export const isPermissionReason = (reason) => PERMISSION_REASON_RE.test(String(reason || ''))

// 「上次活着」时刻（-state.json 不算源码）：每分钟写一次；重启后从它起补拉——排空重启 / 手动 restart 的十来秒里
// 长连接是断的，事件总线不缓存，那一下送来的 @ 以前就丢了（11-02 真机：合代码期间发的实测请求没收到）。
const aliveStatePath = () => join(larkRuntimeDir, 'lark-gateway-alive-state.json')
const readAliveState = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) || {}
  } catch {
    return {}
  }
}
export const readLastAliveAt = ({ path = aliveStatePath() } = {}) => {
  const at = Date.parse(readAliveState(path)?.at || '')
  return Number.isFinite(at) ? at : null
}
// { [oc_ 会话 id]: 最近见到的 ISO 时刻 }；读坏当空。
export const readDmChats = ({ path = aliveStatePath() } = {}) => {
  const dmChats = readAliveState(path)?.dmChats
  return dmChats && typeof dmChats === 'object' && !Array.isArray(dmChats) ? dmChats : {}
}
// 要补拉的话题 { [omt_ 话题 id]: { chatId, at } }（见 lark-catchup-threads）；读坏当空。
export const readCatchupThreads = ({ path = aliveStatePath() } = {}) => mergeCatchupThreads({ previous: readAliveState(path)?.threads || {}, now: Number.MAX_SAFE_INTEGER, keepMs: Infinity })
// 没补完的窗口 { [oc_ 会话 id]: { since, chatType, failedAt, attempts } }；形状不对的条目丢掉，读坏当空。
export const readPendingCatchup = ({ path = aliveStatePath() } = {}) => {
  // 数组 / 字符串这类形状不对的：键不是 oc_ / omt_ 开头，下面逐条丢掉，结果就是空表。
  return Object.fromEntries(Object.entries(readAliveState(path)?.pending ?? {}).flatMap(([chatId, entry]) => {
    const since = Date.parse(entry?.since || '')
    // 话题（omt_，chatType thread）也记：hostChatId 是它所在的群，送进 ingest 时当群消息。
    const thread = chatId.startsWith('omt_') && String(entry?.hostChatId || '').startsWith('oc_')
    if (!(chatId.startsWith('oc_') || thread) || !Number.isFinite(since)) return []
    const failedAt = Date.parse(entry.failedAt || '')
    const chatType = thread ? 'thread' : entry.chatType === 'p2p' ? 'p2p' : 'group'
    return [[chatId, { since: new Date(since).toISOString(), chatType, ...(thread ? { hostChatId: entry.hostChatId } : {}), failedAt: new Date(Number.isFinite(failedAt) ? failedAt : since).toISOString(), attempts: Math.max(0, Math.floor(Number(entry.attempts) || 0)) }]]
  }))
}
// dmChats / pending / threads 不传就沿用文件里原有的（只更新时刻）。
export const writeLastAliveAt = (at, { path = aliveStatePath(), dmChats = null, pending = null, threads = null } = {}) => {
  if (!Number.isFinite(at)) return
  const keep = dmChats || readDmChats({ path })
  const keepPending = pending || readPendingCatchup({ path })
  const keepThreads = threads || readCatchupThreads({ path })
  try {
    writeFileSync(path, `${JSON.stringify({ at: new Date(at).toISOString(), ...(Object.keys(keep).length ? { dmChats: keep } : {}), ...(Object.keys(keepPending).length ? { pending: keepPending } : {}), ...(Object.keys(keepThreads).length ? { threads: keepThreads } : {}) })}\n`)
  } catch {
    // 写不进去只影响下次重启的补拉起点，不影响运行
  }
}

// 一个会话这轮没拉到：记下（或沿用更早的）起点、次数加一；权限类 / 试满 → 从表里拿掉并给出放弃原因。纯函数，返回 { pending, gaveUp }。
export const notePendingFailure = ({ pending = {}, chatId, chatType = 'group', hostChatId = null, since, reason = '', now = Date.now() }) => {
  const { [chatId]: prev, ...rest } = pending
  if (isPermissionReason(reason)) return { pending: rest, gaveUp: '应用没有读这个会话的权限，不重试' }
  const prevSince = Date.parse(prev?.since || '')
  const attempts = (prev?.attempts || 0) + 1
  if (attempts >= PENDING_MAX_ATTEMPTS) return { pending: rest, gaveUp: `试了 ${attempts} 次仍拉不到` }
  const entry = { since: new Date(Number.isFinite(prevSince) ? Math.min(prevSince, since) : since).toISOString(), chatType, ...(hostChatId ? { hostChatId } : {}), failedAt: prev?.failedAt || new Date(now).toISOString(), attempts }
  return { pending: { ...rest, [chatId]: entry }, gaveUp: null }
}
// 记下太久（超过 PENDING_KEEP_MS）还没补上的：拉之前先拿掉——网关停了很久再起来时，不把几天前的消息当新 @ 送进来。纯函数，返回 { pending, expired }。
export const expirePendingCatchup = ({ pending = {}, now = Date.now() }) => {
  const stale = ([, entry]) => now - Date.parse(entry.failedAt) > PENDING_KEEP_MS
  const entries = Object.entries(pending)
  return { pending: Object.fromEntries(entries.filter((item) => !stale(item))), expired: entries.filter(stale).map(([chatId, entry]) => ({ chatId, ...entry })) }
}

// 合并私信会话：原有的 + 任务库里的私信任务（chatType=p2p、oc_ 会话 id，按 updatedAt / createdAt），去掉 keepMs 以前的，按最近排序留 max 个。纯函数。
export const mergeDmChats = ({ previous = {}, tasks = [], now = Date.now(), keepMs = DM_CHAT_KEEP_MS, max = DM_CHAT_MAX }) => {
  const seen = new Map(Object.entries(previous || {}).map(([id, at]) => [id, Date.parse(at) || 0]))
  for (const task of tasks) {
    // 分身代答的私聊（别人和 aven 的私聊）bot 不在里面、用 bot 身份补拉不到，不收（11-28 批 2）。
    if (task?.chatType !== 'p2p' || !String(task.chatId || '').startsWith('oc_') || task.onBehalf === 'principal') continue
    const at = Date.parse(task.updatedAt || task.createdAt || '') || 0
    if (at > (seen.get(task.chatId) || 0)) seen.set(task.chatId, at)
  }
  return Object.fromEntries([...seen.entries()]
    .filter(([, at]) => at && now - at <= keepMs)
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([id, at]) => [id, new Date(at).toISOString()]))
}

// lark-cli 列消息的形态 → 与长连接事件同形（normalizeMessage 能吃的拍平顶层结构）。纯函数。
export const chatListMessageToEvent = (message, { chatId, chatType = 'group' }) => ({
  message_id: message.message_id,
  chat_id: message.chat_id || chatId,
  chat_type: chatType,
  message_type: message.msg_type,
  content: message.content,
  sender: message.sender || null,
  sender_type: message.sender?.sender_type || message.sender_type || 'unknown',
  sender_id: message.sender?.id || message.sender?.open_id || null,
  mentions: message.mentions || [],
  reply_to: message.parent_id || message.reply_to || null,
  root_id: message.root_id || null,
  thread_id: message.thread_id || null,
  create_time: message.create_time || null,
})

// 列消息会把话题回复展开在 host.thread_replies 里：拍平成独立消息，并补上 root_id / thread_id 指回 host。纯函数。
export const flattenThreadReplies = (message) => {
  const replies = Array.isArray(message?.thread_replies) ? message.thread_replies : []
  return replies.map((reply) => ({
    ...reply,
    root_id: reply.root_id || message.message_id,
    thread_id: reply.thread_id || message.thread_id || null,
    parent_id: reply.parent_id || message.message_id,
  }))
}

// 只喂真人消息：bot / app 与系统消息直接丢；已撤回的也丢。纯函数。
export const isPollableMessage = (message) => {
  if (!message || !message.message_id) return false
  if (message.deleted) return false
  const senderType = message.sender?.sender_type || message.sender_type || 'user'
  if (senderType !== 'user') return false
  return message.msg_type !== 'system'
}

// firstTickMs：起来后多久先补一轮（只在有重启窗口时）；不传就等第一个 TICK_MS（单测默认不起额外定时器）。gateway 传 RESTART_FIRST_TICK_MS。
export const startWakeCatchup = ({ config, store, ingest, deps = {}, firstTickMs = null }) => {
  const now = deps.now || Date.now
  const lidClosed = deps.isLidClosed || isLidClosed
  const sleepAt = deps.lastSystemSleepAt || lastSystemSleepAt
  const listChats = deps.listBotChatIds || listBotChatIds
  const list = deps.listChatMessages || listChatMessages
  const readAlive = deps.readLastAliveAt || readLastAliveAt
  const writeAlive = deps.writeLastAliveAt || writeLastAliveAt
  const readDm = deps.readDmChats || readDmChats
  const readPending = deps.readPendingCatchup || readPendingCatchup
  const listThread = deps.listThreadMessages || listThreadMessages
  const readThreads = deps.readCatchupThreads || readCatchupThreads
  const pause = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const hook = (name, payload) => {
    try {
      deps[name]?.(payload)
    } catch (error) {
      console.warn(`[lark-gateway] 补拉 ${name} 钩子失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
    }
  }
  let catchingUp = false // 补拉含重试可能超过一分钟：期间到点的 tick 跳过，不叠加
  // 私信会话表：启动时读文件，每轮 tick（补拉之前）并入任务库里的私信、随「上次活着」一起落盘。
  let dmChats = readDm()
  // 要补拉的老话题：同私信会话表，启动时读文件、每轮 tick 并入任务库里的话题、随「上次活着」落盘。
  let threads = readThreads()
  let lastTickAt = now()
  let windowStart = null // 睡前 / 合盖前最后一次醒着的时刻；null = 没有待补的
  let restartWindow = false // 本窗口是重启留下的（十几秒）：只补近 7 天有过任务的群，不把 bot 所在的几十个群全拉一遍
  let failures = 0
  // 没补完的窗口：启动时读文件（重启后还在）；每次补拉后更新并落盘。lastPendingTryAt = 0：重启后首轮就带着它们补。
  let pending = readPending()
  let lastPendingTryAt = 0

  // 重启补拉：上次活着的时刻在 24h 内 → 当作一个待补窗口，首轮 tick 就补（11-02 复核）。
  const lastAlive = readAlive()
  if (lastAlive && lastTickAt - lastAlive <= MAX_RESTART_GAP_MS) {
    windowStart = lastAlive
    restartWindow = true
    console.log(`[lark-gateway] 重启补拉：上次活着 ${new Date(lastAlive).toISOString()}，首轮补拉这段时间的群消息`)
  }

  // 单个群拉不到（应用没读这个群的权限 / 群已解散）只记一笔、继续别的群；全军覆没才算失败（11-02 复核：
  // 原来一个群失败整轮抛出，三次后放弃，于是有一个没权限的群就永远补不了别的群）。
  // 11-02：每次重启都把 bot 所在的约 50 个群各列一遍消息，再加上每次 lark-cli 调用都要先取一次 token，一天重启十几次就把
  // 应用的接口频率打满（HTTP 429）。重启空窗只有十几秒，只补最近有过 bot 任务的群；合盖 / 睡眠的长空窗照旧全拉。
  // 按最近有任务的先（补拉先拉最活跃的群）。
  const recentTaskChats = () => {
    const since = now() - RECENT_CHAT_MS
    const atOf = (task) => Date.parse(task.updatedAt || task.createdAt || '') || 0
    return [...new Set((store.list?.() || [])
      .filter((task) => String(task.chatId || '').startsWith('oc_') && task.chatType !== 'p2p' && atOf(task) >= since)
      .sort((a, b) => atOf(b) - atOf(a))
      .map((task) => task.chatId))]
  }
  // start = 本轮窗口起点；null = 没有新窗口，只重试没补完的会话（不列全部群）。
  const catchUp = async (start) => {
    const windowTargets = async () => {
      const all = await listChats()
      const groupIds = restartWindow ? recentTaskChats().filter((chatId) => all.includes(chatId)) : all
      // 群按群、私信按私信（chat_type 决定 ingest 走私信口径）；私信会话见 mergeDmChats。
      return [
        ...groupIds.map((chatId) => ({ chatId, chatType: 'group' })),
        ...Object.keys(dmChats).map((chatId) => ({ chatId, chatType: 'p2p' })),
        ...Object.entries(threads).map(([threadId, entry]) => ({ chatId: threadId, chatType: 'thread', hostChatId: entry.chatId })),
      ]
    }
    const fresh = expirePendingCatchup({ pending, now: now() })
    pending = fresh.pending
    for (const item of fresh.expired) console.warn(`[lark-gateway] 补拉放弃一个会话自 ${item.since} 起的窗口（记下超过 ${PENDING_KEEP_MS / 3600_000} 小时仍没补上）：${item.chatType === 'p2p' ? '私信' : '群'} ${item.chatId}`)
    const targets = start == null ? [] : await windowTargets()
    // 没补完的会话并进来（本轮名单里没有的也补：重启窗口只列近 7 天有任务的群），各自从原起点拉。
    const listed = new Set(targets.map((target) => target.chatId))
    for (const [chatId, entry] of Object.entries(pending)) if (!listed.has(chatId)) targets.push({ chatId, chatType: entry.chatType, ...(entry.hostChatId ? { hostChatId: entry.hostChatId } : {}) })
    const chatIds = targets.map((target) => target.chatId)
    const startOf = (chatId) => Math.min(start ?? Infinity, Date.parse(pending[chatId]?.since || '') || Infinity)
    let fed = 0
    const failed = []
    const fedIds = new Set() // 话题主消息在窗口里时，群列表和话题列表都会带出同一条回复：同一轮只送一次
    const feed = async (message, { chatId, chatType }) => {
      const key = `${chatId}:${message.message_id}`
      if (!isPollableMessage(message) || fedIds.has(key) || store.has(message.message_id)) return
      fedIds.add(key)
      await ingest({ raw: chatListMessageToEvent(message, { chatId, chatType }), config, store })
      fed += 1
    }
    const kindOf = (chatType) => (chatType === 'p2p' ? '私信' : chatType === 'thread' ? '话题' : '群')
    // 拉一个会话（或一个话题）的全部页；中途失败返回失败（已送进 ingest 的靠 store.has 去重，重试从头拉不会重复建任务）。
    const pullChat = async ({ chatId, chatType, hostChatId }) => {
      const sinceMs = Math.max(0, startOf(chatId) - OVERLAP_MS)
      const startIso = new Date(sinceMs).toISOString()
      let pageToken = null
      let rootId = null
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = chatType === 'thread' ? await listThread({ threadId: chatId, pageToken }) : await list({ chatId, start: startIso, pageToken })
        if (!result.ok) return { ok: false, transient: Boolean(result.transient), target: { chatId, chatType, ...(hostChatId ? { hostChatId } : {}) }, reason: `${kindOf(chatType)} ${chatId}：${result.reason || 'list failed'}` }
        hook('onListed', { chatId, chatType, hostChatId, messages: result.messages })
        if (chatType === 'thread') {
          rootId ??= result.messages[0]?.message_id || null
          for (const message of threadRepliesInWindow({ messages: result.messages, rootId, threadId: chatId, sinceMs })) await feed(message, { chatId: hostChatId, chatType: 'group' })
        } else {
          for (const message of result.messages.flatMap((item) => [item, ...flattenThreadReplies(item)])) await feed(message, { chatId, chatType })
        }
        if (!result.hasMore || !result.pageToken) break
        pageToken = result.pageToken
        if (page === MAX_PAGES - 1) return { ok: true } // 翻满了还有：中间那段没拉全，不记补完
      }
      hook('onPulled', { chatId, chatType, hostChatId, rootId, from: sinceMs, to: now() })
      return { ok: true }
    }
    let queue = orderCatchupTargets(targets)
    for (let round = 0; queue.length; round += 1) {
      const retry = []
      await runPaced({ items: queue, pause, run: async (target) => {
        const outcome = await pullChat(target)
        if (outcome.ok) return
        if (outcome.transient && round < CATCHUP_RETRY_DELAYS_MS.length) retry.push(target)
        else failed.push(outcome)
      } })
      if (retry.length) {
        console.warn(`[lark-gateway] 补拉 ${retry.length} 个会话撞限流 / 网络，${CATCHUP_RETRY_DELAYS_MS[round] / 1000} 秒后再补（第 ${round + 1} 次）`)
        await pause(CATCHUP_RETRY_DELAYS_MS[round])
      }
      queue = retry
    }
    // 记账：拉到的从「没补完」里拿掉；没拉到的记下起点（权限类 / 试满的放弃，各记一行日志）。
    const at = now()
    const failedIds = new Set(failed.map((item) => item.target.chatId))
    pending = Object.fromEntries(Object.entries(pending).filter(([chatId]) => failedIds.has(chatId) || !chatIds.includes(chatId)))
    for (const { target, reason } of failed) {
      const since = startOf(target.chatId)
      const noted = notePendingFailure({ pending, ...target, since, reason, now: at })
      pending = noted.pending
      if (noted.gaveUp) console.warn(`[lark-gateway] 补拉放弃一个会话自 ${new Date(since).toISOString()} 起的窗口（${noted.gaveUp}）：${reason.slice(0, 200)}`)
    }
    const left = failed.filter((item) => pending[item.target.chatId])
    if (start != null && failed.length && failed.length === chatIds.length) throw new Error(failed[0].reason)
    if (left.length) console.warn(`[lark-gateway] 补拉有 ${left.length} 个会话拉不到（记下起点，稍后带原起点重试）：${left.slice(0, 3).map((item) => item.reason).join('；').slice(0, 200)}`)
    return { chats: chatIds.length, fed, failedChats: failed.length }
  }

  const tick = async () => {
    const at = now()
    const [closed, sleptAt] = await Promise.all([lidClosed(), sleepAt()])
    if (windowStart == null && (closed || (sleptAt && sleptAt > lastTickAt))) {
      windowStart = lastTickAt
      hook('onGap', { from: windowStart, to: at })
    }
    lastTickAt = at
    if (!closed) {
      dmChats = mergeDmChats({ previous: dmChats, tasks: store.list?.() || [], now: at })
      threads = mergeCatchupThreads({ previous: threads, tasks: store.list?.() || [], now: at })
      writeAlive(at, { dmChats, pending, threads })
    }
    if (closed || catchingUp) return null
    // 没有新窗口：有没补完的会话、且离上次尝试满 10 分钟，才带原起点重试。
    const pendingOnly = windowStart == null
    if (pendingOnly && (!Object.keys(pending).length || at - lastPendingTryAt < PENDING_RETRY_MS)) return null
    catchingUp = true
    lastPendingTryAt = at
    try {
      const outcome = await catchUp(windowStart)
      console.log(pendingOnly
        ? `[lark-gateway] 补拉重试：${outcome.chats} 个没补完的会话带原起点重拉，补送 ${outcome.fed} 条，还剩 ${Object.keys(pending).length} 个`
        : `[lark-gateway] ${restartWindow ? '重启' : '开盖'}补拉：${outcome.chats} 个会话（其中私信 ${Object.keys(dmChats).length} 个、老话题 ${Object.keys(threads).length} 个），自 ${new Date(windowStart).toISOString()} 起补送 ${outcome.fed} 条`)
      windowStart = null
      restartWindow = false
      failures = 0
      return outcome
    } catch (error) {
      failures += 1
      if (failures >= GIVE_UP_AFTER_FAILURES) {
        // 不再每分钟整窗重拉；没拉到的会话已各自记下起点（catchUp 里记的），之后每 10 分钟带原起点重试。列群本身就抛错时没有可记的，窗口才真丢。
        const left = Object.keys(pending).length
        console.warn(`[lark-gateway] 开盖补拉连续 ${failures} 次失败，${left ? `先放下：${left} 个会话记下了起点，每 ${PENDING_RETRY_MS / 60_000} 分钟带原起点重试` : '放弃本窗口'}：${String(error?.message || error).slice(0, 160)}`)
        windowStart = null
        restartWindow = false
        failures = 0
      } else {
        console.warn(`[lark-gateway] 开盖补拉群消息失败（下分钟重试）：${String(error?.message || error).slice(0, 160)}`)
      }
      return null
    } finally {
      catchingUp = false
      writeAlive(at, { dmChats, pending, threads }) // 没补完的起点马上落盘：这之后重启也还在（时刻用本轮开始时的，那时盖子开着）
    }
  }

  const timer = (deps.setInterval || setInterval)(() => { tick().catch(() => {}) }, TICK_MS)
  timer.unref?.()
  // 重启窗口还没补：现在就补（长连接连上时 / firstTickMs 兜底）。补过了、或没有重启窗口就什么都不做；catchingUp 防和 60 秒 tick 叠加。
  // 开盖窗口照旧由 tick 发现。
  const kick = () => (restartWindow && windowStart != null ? tick().catch(() => null) : Promise.resolve(null))
  const early = restartWindow && firstTickMs != null ? (deps.setTimeout || setTimeout)(kick, firstTickMs) : null
  early?.unref?.()
  return { tick, kick, stop: () => { clearInterval(timer); if (early) clearTimeout(early) } }
}
