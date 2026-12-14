/**
 * 群里没 @ 他的追问（aven 12-01：Molly 12:48 @ 他问字段在哪，12:52 同一个人接着问「这是个button不？」没 @，分身没看到）。
 * 外部群应用进不去、没有推送，原来只靠 30 秒一轮的「@aven」搜索（lib/lark-twin-watch searchAtMe，接口上就按 @ 过滤），没 @ 的追问搜不回来。
 * 不另开轮询：挂在 @ 搜索那一轮里，调用方限频（2 分钟一次，lib/lark-twin-watch TWIN_THREAD_SCAN_MS），只搜 24 小时内有人真 @ 过他（或分身说过话）的外部群；
 * 挑出来的只按结构认追问——同一个人接着说的、回的是那条、在那条的话题里——记成观察账的一行（kind=asked，带 followUpOf），往下开包 / 判 / 代答同 @ 那条，
 * 判的时候先读上下文认清在跟谁说。别人互聊的不算，不加词表。外部群是哪几个：听群那步记在旁观断点 listen[chatId].status === 'external'（lib/lark-twin-listen）。
 * @ 之后 15 分钟内由资料包收（全群的话都收）；这里管包关了以后的（aven 12-10：过了 15 分钟对方没 @ 接着补充，原来要等下次 @ 才看得到）。
 *
 * 回在分身那条下面（aven 12-08）：分身用他账号发出去的话，之后 24 小时内有人回它、或在它回的那条下面接着说，没 @ 他——
 * 资料包只开到最后一次 @ 之后 15 分钟，过了原来谁都不接。同样只按结构认（twinThreadHit）：
 * 回的是分身发的那条，或话题根 / 回复串的根是分身发的那条、或分身回的那条（发件簿里的 anchor）；在分身发之后；不是他本人 / 机器人。
 * 认出来记成 asked（followUpOf = 分身那条，via = twin_thread），往下开包 / 判 / 代答同上。内部群靠推送（lib/lark-ingest observeForTwin 调 followUpOfPush，没 @ 他的追问也是），
 * 外部群靠这里按群搜（collectExternalFollowUps 带 twinSent，调用方限频）。
 */
import { listOutbox } from './lark-outbox.mjs'
import { readTwinObservations } from './lark-twin-ledger.mjs'
import { listOpenPacks } from './lark-twin-pack.mjs'
import { searchChatsSince } from './lark-twin-search.mjs'

export { searchChatsSince }

// aven 12-10：24 小时，和回在分身那条下面的同一个窗口（12-04 定的 15 分钟只是资料包收全群话的窗口）；从真 @ 他的那条算，追问不续。
export const FOLLOW_UP_WINDOW_MS = 24 * 3_600_000

const askAtMs = (record) => Date.parse(record?.at || '')

export const TWIN_THREAD_WINDOW_MS = 24 * 3_600_000

// 发件簿里分身用他账号发出去、还在 24 小时内的话 → { chatId → [{ messageId, anchor, atMs }] }。onlyChats 给了就只留这几个群。纯函数。
export const twinThreadsOf = ({ entries = [], now = Date.now(), windowMs = TWIN_THREAD_WINDOW_MS, onlyChats = null }) => {
  const byChat = new Map()
  for (const entry of entries) {
    const atMs = Date.parse(entry?.at || '')
    if (entry?.as !== 'user' || !entry.messageId || entry.gated || !entry.chatId || !Number.isFinite(atMs) || now - atMs > windowMs) continue
    if (onlyChats && !onlyChats(entry.chatId)) continue
    byChat.set(entry.chatId, [...(byChat.get(entry.chatId) || []), { messageId: entry.messageId, anchor: entry.anchor || null, atMs }])
  }
  return byChat
}

// 这条是不是回在分身那条下面（只看结构）：返回接的那条分身发的话 { messageId, … } 或 null。内部群、外部群共用这一份。
export const twinThreadHit = ({ replyTo = null, rootId = null, atMs, threads = [], windowMs = TWIN_THREAD_WINDOW_MS }) => threads
  .filter((thread) => atMs > thread.atMs && atMs - thread.atMs <= windowMs && (replyTo === thread.messageId || rootId === thread.messageId || (thread.anchor && rootId === thread.anchor)))
  .sort((a, b) => b.atMs - a.atMs)[0] || null

// 还在窗口里的 @：{ chatId → [那几条 asked] }。只认真 @ 了他的：值班收的（lib/lark-duty-watch）、资料包补记的没点名他，不当锚点。纯函数。
export const openAsks = ({ observations = [], onlyChats = () => true, principal, now = Date.now(), windowMs = FOLLOW_UP_WINDOW_MS }) => {
  const byChat = new Map()
  for (const record of observations) {
    // 追问自己不当锚点（aven 12-04 AI API Key 群：每条追问续一次 30 分钟，窗口一路滑到一个多小时后，别人互聊也被接上）：窗口只从真 @ 他的那条算起。
    if (record?.kind !== 'asked' || record.followUpOf || !(record.mentions || []).some((mention) => mention?.id === principal) || record.source === 'p2p' || !record.chatId || !onlyChats(record.chatId)) continue
    const at = askAtMs(record)
    if (!Number.isFinite(at) || now - at > windowMs || at > now + 60_000) continue
    byChat.set(record.chatId, [...(byChat.get(record.chatId) || []), record])
  }
  return byChat
}

// 这条是不是接着那条 @ 的追问，只看结构：同一个群、不早于那条、在窗口里，且（同一个人 / 回的是那条 / 在那条的话题里）。返回接的那条 asked 或 null。
// 这句点名的是别人（@ 了人、没 @ 他）：在跟那个人说，不算——同一个人说的、那条话题里的都一样（aven 12-10 回测：线上 bug 群超过 15 分钟的 8 条里 7 条是这种）。
export const followedAsk = ({ message, asks = [], atMs, windowMs = FOLLOW_UP_WINDOW_MS }) => {
  const replyTo = message?.reply_to || message?.parent_id || null
  const thread = message?.thread_id || null
  if ((message?.mentions || []).some((mention) => mention?.id)) return null
  const linked = asks.filter((ask) => {
    const at = askAtMs(ask)
    if (ask.messageId === message.message_id || !(atMs >= at) || atMs - at > windowMs) return false
    return message.sender?.id === ask.sender || replyTo === ask.messageId || (thread && (thread === ask.thread || message.root_id === ask.messageId))
  })
  return linked.sort((a, b) => askAtMs(b) - askAtMs(a))[0] || null
}

// 一条按群搜回来的 → 观察账的一行；不是追问 / 不该记的返回 null。toRecord 是 @ 搜索那份的记法（lib/lark-twin-watch observationFromSearch 的字段），这里只放开「要点名他」那一条。
export const followUpFromSearch = ({ message, asksByChat, threadsByChat = new Map(), principal, foundAt = null, timeOf }) => {
  const sender = message?.sender || {}
  const atMs = timeOf(message?.create_time)
  if (!principal || !message?.message_id || !message.chat_id || !atMs || message.deleted) return null
  if (!['group', 'topic'].includes(message.chat_type) || (sender.sender_type && sender.sender_type !== 'user') || !sender.id || sender.id === principal) return null
  const ask = followedAsk({ message, asks: asksByChat.get(message.chat_id) || [], atMs })
  const twin = ask ? null : twinThreadHit({ replyTo: message.reply_to || message.parent_id || null, rootId: message.root_id || null, atMs, threads: threadsByChat.get(message.chat_id) || [] })
  if (!ask && !twin) return null
  const text = String(message.content || '').trim()
  return {
    at: new Date(atMs).toISOString(),
    ...(foundAt ? { foundAt: new Date(foundAt).toISOString() } : {}),
    kind: 'asked',
    chatId: message.chat_id,
    messageId: message.message_id,
    sender: sender.id,
    replyTo: message.reply_to || message.parent_id || null,
    thread: message.thread_id || null,
    ...(message.root_id ? { root: message.root_id } : {}),
    mentions: (message.mentions || []).filter((mention) => mention?.id).map((mention) => ({ id: mention.id, name: mention.name || null })),
    text: text.length > 1500 ? `${text.slice(0, 1500)}…` : text,
    chatName: message.chat_name || null,
    senderName: sender.name || null,
    link: message.message_app_link || null,
    source: 'search',
    followUpOf: ask ? ask.messageId : twin.messageId,
    ...(twin ? { via: 'twin_thread' } : {}),
  }
}

/**
 * 按群搜一次：没有还在窗口里的外部群 @、也没有要看的分身那条，就什么都不调。返回新记的几行（调用方负责去重、落账）。
 * twinSent：发件簿里分身发的话；skipChats：不用搜的群（有开着的包，包自己收）；sinceMs：从哪搜起（上次搜到哪，往前留重叠）。
 * deps：search（按群搜）。
 */
export const collectExternalFollowUps = async ({ observations, listen, principal, now = Date.now(), timeOf, twinSent = [], skipChats = new Set(), sinceMs = null, deps = {} }) => {
  const external = (chatId) => listen?.[chatId]?.status === 'external' && !skipChats.has(chatId)
  const asksByChat = openAsks({ observations, onlyChats: external, principal, now })
  const threadsByChat = twinThreadsOf({ entries: twinSent, now, onlyChats: external })
  if (!asksByChat.size && !threadsByChat.size) return { ok: true, records: [], searched: false }
  const earliest = Math.min(...[...asksByChat.values()].flat().map(askAtMs), ...[...threadsByChat.values()].flat().map((thread) => thread.atMs))
  // 搜索结果的时间只到分钟、索引有延迟：往前多搜一分钟，按消息 id 去重。
  const found = await (deps.search || searchChatsSince)({ chatIds: [...new Set([...asksByChat.keys(), ...threadsByChat.keys()])], startMs: Math.max(earliest, Number(sinceMs) || 0) - 60_000 })
  if (!found.ok) return { ok: false, records: [], searched: true, limited: found.limited, reason: found.reason }
  const foundAt = Date.now()
  const records = found.messages.map((message) => followUpFromSearch({ message, asksByChat, threadsByChat, principal, foundAt, timeOf })).filter(Boolean)
  return { ok: true, records, searched: true }
}

/**
 * 内部群（bot 在群里，靠推送）的同一件事（aven 12-08 回在分身那条下面的；12-10 @ 过他的人接着说的）：判法和外部群同一份（twinThreadHit / followedAsk）。
 * 只看别人说的、没叫 bot、没点名他的；后一种只在没有开着的包时看（包自己收），刚关的包里读过的（重推）不算，排除名单里的群不看。
 * 返回 { messageId, via? }（写进观察账的 followUpOf / via）或 null；读不到当不是。deps：outbox / observations / packs。
 */
export const followUpOfPush = ({ msg, config, toBot, now = Date.now(), deps = {} }) => {
  const principal = config?.notifyOpenId
  if (toBot || !principal || msg.senderOpenId === principal || msg.senderType === 'bot') return null
  if ((msg.mentions || []).some((mention) => mention?.id === principal)) return null
  const atMs = msg.createTimeMs || now
  try {
    if (msg.replyToDirect || msg.rootId) {
      const entries = (deps.outbox || listOutbox)({ chatId: msg.chatId, sinceMs: now - TWIN_THREAD_WINDOW_MS })
      const twin = twinThreadHit({ replyTo: msg.replyToDirect || null, rootId: msg.rootId || null, atMs, threads: twinThreadsOf({ entries, now }).get(msg.chatId) || [] })
      if (twin) return { messageId: twin.messageId, via: 'twin_thread' }
    }
    if ((config.twin?.listenExclude || []).includes(msg.chatId)) return null
    const packs = (deps.packs || listOpenPacks)({ chatId: msg.chatId, now: now - 3_600_000 })
    if (packs.some((pack) => pack.closesAt > now || (pack.messages || []).some((message) => message.id === msg.messageId))) return null
    const asks = openAsks({ observations: (deps.observations || readTwinObservations)({ sinceMs: now - FOLLOW_UP_WINDOW_MS }), principal, now, onlyChats: (chatId) => chatId === msg.chatId }).get(msg.chatId) || []
    const message = { message_id: msg.messageId, sender: { id: msg.senderOpenId }, reply_to: msg.replyToDirect, thread_id: msg.threadRootId, root_id: msg.rootId, mentions: msg.mentions }
    const ask = followedAsk({ message, asks, atMs })
    return ask && { messageId: ask.messageId }
  } catch {
    return null
  }
}
