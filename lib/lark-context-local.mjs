/**
 * 只凭本机镜像拼上下文（aven 11-23，docs/plan/plan-context-2026-11-23.md A1 第 5 项）：接口名单 1.5 秒没回来时的兜底，
 * 比回落 lark-cli 快，但不如名单准——看不到撤回 / 编辑，「有哪些消息」只能信镜像。所以两道闸都过才用，过不了返回 null（调用方回落 lark-cli）：
 *   · 要用的那段时间镜像是全的：长连接一直在线，或被接口补过 / 核实过（lib/lark-msg-mirror-coverage，调用方传 covered）；
 *   · 每条都认得清：是群主消息流里的还是话题里的回复、真人发送人叫什么。认不清的一条都不猜。
 * 纯函数：吃镜像行（lib/lark-msg-mirror readMirrorChat，按时间正序），吐和进程内接口 + 镜像拼出来的同一形状，交给同一套
 * pickThreadContext / pickRecentContext。
 *
 * 一条镜像行在哪条流里（只看结构）：
 *   · lark-cli 列出来的（src=list）在话题里的带 tpos：-1 话题首条（主消息流），≥ 0 话题回复；不在话题里 = 主消息流；
 *     在话题里却没有 tpos 的老记录（11-23 之前记的）= 认不清；
 *   · 长连接来的（src=event）：带 thread_id 又带 root_id = 话题回复，否则主消息流（话题首条的事件发生在话题建起来之前）；
 *   · 我们自己发的（src=own）：群里回某条消息一律开话题回（lib/lark-group-exit），所以群里带 reply_to 的 = 话题回复；私聊和直发的 = 主消息流。
 */

import { parseFetchedMessage, pickRecentContext, pickThreadContext } from './lark-chat-context.mjs'
import { STREAM_CAP, STREAM_RECENT, itemAt, selectStream, streamEnough } from './lark-context-stream.mjs'
import { principalAnswered as answeredByPrincipal } from './lark-principal-answered.mjs'

export const LOCAL_THREAD_MAX = 150
export const LOCAL_RECENT_MAX = 200

// 'main' | 'reply' | null（认不清）。只留了撤回标记的行返回 'gone'（不进上下文，也不挡别人）。
export const streamOf = (record, { chatType = 'group' } = {}) => {
  if (!record) return null
  if (record.recalled && record.content == null) return 'gone'
  if (Number.isFinite(record.tpos)) return record.tpos >= 0 ? 'reply' : 'main'
  if (record.src === 'event') return record.thread_id && record.root_id ? 'reply' : 'main'
  if (record.src === 'own') return record.reply_to && chatType !== 'p2p' ? 'reply' : 'main'
  return record.thread_id ? null : 'main'
}

// 发送人名字：这个会话的镜像里同一个人带过名字的那条（接口拉回来的行带 sname）。
export const namesOf = (rows = []) => {
  const names = new Map()
  for (const row of rows) if (row?.sid && row.sname) names.set(row.sid, row.sname)
  return names
}

// 镜像行 → 列消息同形。真人发送人没名字 = null（不猜）。我们自己发的 sender.id 用 botId（挑选时按它认「bot，我们自己」）。
export const localShape = (record, { names = new Map(), botId = '' } = {}) => {
  const own = record.src === 'own'
  const id = own ? botId : record.sid || ''
  const senderType = record.st || (own ? 'app' : '')
  const name = record.sname || names.get(id) || ''
  if (senderType === 'user' && !name) return null
  return {
    message_id: record.id,
    msg_type: record.type || 'text',
    content: record.recalled ? '' : record.content ?? '',
    create_time: String(record.ct || ''),
    deleted: Boolean(record.recalled),
    sender: { id, name, sender_type: senderType },
    mentions: record.mentions || [],
    thread_id: record.thread_id || null,
    root_id: record.root_id || null,
    parent_id: record.reply_to || null,
  }
}

// 被引用的那条：镜像里有就用（单条不看覆盖记录）。没有 / 发送人认不出 = null。
export const localRef = ({ rows = [], msg, names = namesOf(rows), botId = '' }) => {
  const record = rows.find((row) => row.id === msg.replyTo)
  const shaped = record && streamOf(record) !== 'gone' ? localShape(record, { names, botId }) : null
  if (!shaped) return null
  return { ...parseFetchedMessage(shaped.msg_type, shaped.content), sender: shaped.sender.name || '', senderOpenId: shaped.sender.id || '', createTime: shaped.create_time }
}

// 本条所在的话题（话题 id、首条 id）；认不出 = null。
export const localThreadOf = ({ rows = [], msg }) => {
  const anchor = rows.find((row) => row.id === msg.replyTo) || null
  const threadId = msg.threadId || anchor?.thread_id || rows.find((row) => row.root_id === msg.replyTo && row.thread_id)?.thread_id || null
  if (!threadId) return null
  const members = rows.filter((row) => row.thread_id === threadId)
  const anchorIsRoot = anchor && anchor.thread_id === threadId && streamOf(anchor) === 'main'
  // 首条：本条自己带的 > 接口拉回来、标着话题首条的那条 > 长连接来的回复带的 root_id（我们自己发的那条的 root_id 是按锚点猜的，不算数）。
  const rootId = (msg.threadId ? msg.rootId : null)
    || members.find((row) => row.tpos === -1)?.id
    || members.find((row) => row.src === 'event' && row.root_id)?.root_id
    || (anchorIsRoot || (!msg.threadId && anchor && !anchor.thread_id) ? msg.replyTo : null)
  return rootId ? { threadId, rootId } : null
}

// 话题里的消息（旧 → 新，最多最新 max 条里挑）。covered(rootId, from) 由调用方按覆盖记录答。
// 返回 { items, rootAt, exhausted }：rootAt = 话题第一条的时刻，exhausted = 整个话题都在这里了（不满 20 条要拿群里的补，调用方据此判）。
export const localThread = ({ rows = [], msg, covered, excludeIds = [], botOpenIds = [], limit = LOCAL_THREAD_MAX, max = LOCAL_THREAD_MAX, names = namesOf(rows), botId = '' }) => {
  const thread = localThreadOf({ rows, msg })
  if (!thread) return null
  // 我们自己在话题里回的：记录上的话题归属是发送那一刻从镜像里查的，可能只有 reply_to / root_id——回的是这个话题里的哪条就算这个话题的。
  const inThread = new Set(rows.filter((row) => row.thread_id === thread.threadId || row.id === thread.rootId).map((row) => row.id))
  const members = rows.filter((row) => streamOf(row) !== 'gone' && (inThread.has(row.id) || (row.src === 'own' && (row.root_id === thread.rootId || inThread.has(row.reply_to)))))
  const root = members.find((row) => row.id === thread.rootId)
  const taken = members.slice(-max)
  const exhausted = members.length <= max
  const from = exhausted ? root?.ct : taken[0].ct
  if (!Number.isFinite(from) || !covered(thread.rootId, from)) return null
  const shaped = taken.map((row) => localShape(row, { names, botId }))
  if (shaped.some((item) => !item)) return null
  return { items: pickThreadContext(shaped, { excludeIds, botOpenIds, limit }), rootAt: root?.ct ?? null, exhausted }
}

// 群主消息流里 beforeMs 之前的消息：从那往前数，遇到认不清的一条就停。翻够了（lib/lark-context-stream streamEnough：够 recent 条、
// 该带到我们最后那句的带到了）只要用到的那段镜像是全的；没翻够要整个回看窗口是全的。返回挑出来的候选（旧 → 新，调用方再按默认规则截）。
export const localRecent = ({ rows = [], msg, beforeMs = msg?.createTimeMs, covered, windowFrom, excludeIds = [], botOpenIds = [], recent = STREAM_RECENT, cap = STREAM_CAP, wantOwn = false, max = LOCAL_RECENT_MAX, names = namesOf(rows), botId = '' }) => {
  const usable = []
  let complete = true
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]
    if (!(row.ct < beforeMs)) continue
    if (row.ct < windowFrom) break
    const stream = streamOf(row, { chatType: msg?.chatType })
    if (stream === 'gone' || stream === 'reply') continue
    const shaped = stream === 'main' ? localShape(row, { names, botId }) : null
    if (!shaped || usable.length >= max) {
      complete = false
      break
    }
    usable.push(shaped)
  }
  const picked = pickRecentContext(usable.reverse(), { beforeMs, excludeIds, botOpenIds, limit: max })
  const from = streamEnough(picked, { wantOwn, recent, cap }) ? itemAt(selectStream(picked, { recent, cap }).items[0]) : complete ? windowFrom : null
  if (!Number.isFinite(from) || !covered(from)) return null
  return picked
}

// 我们（bot 自己）在这一串里最后一次说话的时刻（lib/lark-context-stream：默认上下文要带到那句为止）。只凭本机镜像，给「名单要不要
// 往回多翻」当提示用：不知道（null）就不多翻。thread = { threadId, rootId? } 看话题，不给看群主消息流。我们自己 = 发件簿写进来的（src=own）
// 或接口拉回来、发送人是本应用的。
// ownSenderIds：另认的「我们」（分身旁观：aven 本人；bot 自己读时不传）。
export const lastOwnAt = ({ rows = [], msg, thread = null, botIds = [], ownSenderIds = [] }) => {
  const own = (row) => row.src === 'own' || (row.st === 'app' && botIds.includes(row.sid)) || (Boolean(row.sid) && ownSenderIds.includes(row.sid))
  const before = (row) => !msg?.createTimeMs || row.ct < msg.createTimeMs
  if (!thread) return rows.findLast((row) => own(row) && before(row) && streamOf(row, { chatType: msg?.chatType }) === 'main')?.ct ?? null
  const inThread = new Set(rows.filter((row) => row.thread_id === thread.threadId || (thread.rootId && row.id === thread.rootId)).map((row) => row.id))
  return rows.findLast((row) => own(row) && before(row) && (inThread.has(row.id) || inThread.has(row.reply_to) || (thread.rootId && row.root_id === thread.rootId)))?.ct ?? null
}

// 许过下文（回过「收到 / 理好发你」、贴过 OK）的单，交结果前已经带着这几条核过结论的（lib/lark-late-messages → task.lateSeen，只认这一代）：
// 负责人本人说的那句算没算回、还要不要说，执行器那一次已经判了，这里不再当成「他回过了」把许下的结果扣掉。
const promisedSeenIds = (task) => (task.ackedInGroup && task.lateSeen?.epoch === (task.epoch || 0) ? task.lateSeen.ids || [] : [])

// 这一串里 sinceMs 之后别人说的话（aven 11-23「不等」：发出前核一次、读到一半来了新的，都问这里；只凭本机镜像，只看结构）。
// 「这一串」：任务在话题里（threadRootId 是话题 id）= 这个话题；不在话题里 = 回这条消息的（回在它下面开的话题也算）、
// 以及同一个人接着在群主消息流 / 私聊里说的（群主消息流里别人说的不算：那多半是别的事）。
// 不算数的：我们自己发的、这条任务自己那条和已经并进它的（skipIds）、已经另起了任务的（isTask：那条有它自己的一趟）、只剩撤回标记的。
// 返回 { fresh: [{ messageId, sender, senderOpenId, at, text, byPrincipal }], principalAnswered, newestAt }。
// principalAnswered：负责人本人回过这条了（任务不是他自己发的）。怎么算回过只有一处：K1（lib/lark-principal-answered，judgment.md §1，aven 12-08）——
// 他本人在这一串里接着说过话就算，含群主消息流里他之后说的（12-09 起和分身判的同一口径；原来这里只认回在这条下面 / 这个话题里的，比 K1 严）。
// 我们自己发的（bot、分身用他账号发的，调用方已把后者记成别人）不算他回了：不然自己先回的那句「收到」会把后面的结论扣下。
// wholeChat：整个会话当一串（分身代答的私聊单，aven 11-28：两个人的私聊里没有「别的事」，他不引用、直接打字也是回了）——
// sinceMs 之后会话里的每一条都算这一串的；谁是「我们自己发的」（他账号上分身发的那些）由调用方先从 rows 里剔掉。
export const freshInStream = ({ rows = [], task = {}, sinceMs, botIds = [], principal = null, isTask = () => false, textMax = 500, wholeChat = false }) => {
  const anchorId = task.messageId || task.id
  const threadId = !wholeChat && String(task.threadRootId || '').startsWith('omt_') ? task.threadRootId : null
  const skip = new Set([task.id, task.messageId, ...(task.linkedMessageIds || []), ...(task.mergedFrom || []), ...(task.freshIds || []), ...promisedSeenIds(task)].filter(Boolean))
  const ours = (row) => row.src === 'own' || (row.st === 'app' && botIds.includes(row.sid))
  const under = (row) => wholeChat || (threadId ? row.thread_id === threadId : row.root_id === anchorId || row.reply_to === anchorId)
  const sameSpeaker = (row) => !threadId && row.sid && row.sid === task.operator && streamOf(row, { chatType: task.chatType || 'group' }) === 'main'
  const fresh = []
  for (const row of rows) {
    if (!(row.ct > sinceMs) || skip.has(row.id) || ours(row) || streamOf(row) === 'gone' || row.type === 'system') continue
    if (!(under(row) || sameSpeaker(row)) || isTask(row.id)) continue
    const text = String(row.content || '').replace(/\s+/g, ' ').trim().slice(0, textMax)
    fresh.push({ messageId: row.id, sender: row.sname || '', senderOpenId: row.sid || '', at: row.ct, text, byPrincipal: Boolean(principal) && row.sid === principal, replied: under(row) })
  }
  const after = rows.filter((row) => row.ct > sinceMs && !skip.has(row.id) && !ours(row) && streamOf(row) !== 'gone' && row.type !== 'system' && !isTask(row.id))
    .map((row) => ({ id: row.id, senderId: row.sid || null, replyTo: row.reply_to || null, rootId: row.root_id || null, threadId: row.thread_id || null }))
  const principalAnswered = Boolean(principal) && task.operator !== principal && answeredByPrincipal({ rows: after, askId: anchorId, asker: task.operator || null, principal, inThread: threadId, p2p: wholeChat, onBehalf: () => false })
  return { fresh, principalAnswered, newestAt: fresh.length ? Math.max(...fresh.map((item) => item.at)) : null }
}
