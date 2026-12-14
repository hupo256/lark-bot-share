/**
 * 默认上下文读哪些（aven 11-23，docs/plan/plan-context-2026-11-23.md 2.1；A2）——只看结构，不读人话，纯函数。
 *
 *   · 它引用的那条：只有对方真点了「回复」某条才算。在话题里直接说话（Lark 只带 root_id，replyTo 落在话题第一条上）不算引用：
 *     话题第一条不单拎、不强调，和别的消息同等对待，落在窗口里才出现（话题聊到后面常和第一句没关系甚至相反）。
 *   · 它所在的那一串：在话题里 = 这个话题；不在 = 群主消息流。取最近 STREAM_RECENT 条，加上我们（bot 自己）在这一串里最后一次说话
 *    （含那句）之后的全部——保证不漏回应我们的那几句；合起来超过 STREAM_CAP 条只留最新的，omitted 记没带的条数。
 *   · 话题不满 STREAM_RECENT 条：从群主消息流里补满——本条之前几小时内的 + 话题开头之前几小时内的（我们群里回人一律开话题回，
 *     新话题只有一两条，前因在群里；话题刚开时群里也常接着说）。
 */

import { toEpochMs } from './lark-message.mjs'

export const STREAM_RECENT = 20
export const STREAM_CAP = 60

// 话题里直接发言（没点「回复」某条）：Lark 只带 root_id，replyTo 落在话题首条上——那是话题的开头，不是本条引用的。
// 补拉回来的话题回复 reply_to 补成了根（lark-wake-catchup），等于根也算。没 rootId 分不清时按「引用了」处理。
export const repliesOnlyThreadRoot = (msg) => Boolean(msg?.threadId && msg?.replyTo && (!msg.replyToDirect || (msg.rootId && msg.replyToDirect === msg.rootId)))

// 本条真引用的那条（点了「回复」的）；没有 = null。
export const quotedIdOf = (msg) => (msg?.replyTo && !repliesOnlyThreadRoot(msg) ? msg.replyTo : null)

// 挑出来的一条是不是我们自己说的（lib/lark-chat-context 两个挑选函数都标 ownBot）。
// own：调用方另认的「我们」（分身旁观：aven 本人说的也算，lib/lark-twin-context；bot 自己读时没有这一项，行为不变）。
export const isOwnItem = (item) => item?.ownBot === true || item?.own === true
// 分身用负责人账号说的那几行（isTwin：调用方按 lib/lark-outbox isTwinSent 判）标出来：发送人后注明、origin=twin——
// 给模型看的上下文里不当成他本人说的（11-29 复查：原来分身说过的话在上下文里就是「aven：…」，模型拿它当他本人的意思和凭据）。纯函数。
export const TWIN_SAID_NOTE = '（aven 的分身用他的账号代发，不是他本人说的）'
export const markTwinLines = (items = [], isTwin = () => false) => items.map((item) => (item && !item.ownBot && item.origin !== 'twin' && isTwin(item) ? { ...item, sender: `${item.sender || 'aven'}${TWIN_SAID_NOTE}`, origin: 'twin' } : item))
// 按发送人把另认的「我们」标上 own（ownSenderIds 空就原样返回）。纯函数。
export const markOwnSenders = (items = [], ownSenderIds = []) => (ownSenderIds.length ? items.map((item) => (item?.senderOpenId && ownSenderIds.includes(item.senderOpenId) ? { ...item, own: true } : item)) : items)
export const itemAt = (item) => (Number.isFinite(item?.at) ? item.at : toEpochMs(item?.createTime) || null)

// 一串消息（旧 → 新）里默认带哪些：最近 recent 条 + 我们最后一次说话起的全部；超过 cap 只留最新 cap 条。
// wantOwn：本机知道我们在这一串里说过话，但翻到的候选里没有那句（比翻到的还早）——候选全算「那句之后的」，omitted 是下限（atLeast）。
export const selectStream = (items = [], { recent = STREAM_RECENT, cap = STREAM_CAP, wantOwn = false } = {}) => {
  const lastOwn = items.findLastIndex(isOwnItem)
  const beyond = wantOwn && lastOwn < 0 && items.length > recent
  const start = beyond ? 0 : Math.max(0, Math.min(items.length - recent, lastOwn >= 0 ? lastOwn : items.length))
  const picked = items.slice(start)
  const omitted = Math.max(0, picked.length - cap)
  return { items: omitted ? picked.slice(-cap) : picked, omitted, ...(beyond && omitted ? { atLeast: true } : {}) }
}

// 名单往回翻够了没有：够 recent 条，并且（这一串里我们说过话的话）已经翻到我们最后那句；或者已经超过 cap。
// wantOwn：本机知道我们在这一串里说过话（lib/lark-context-local lastOwnAt）。不知道就不为了找它多翻。
export const streamEnough = (picked = [], { wantOwn = false, recent = STREAM_RECENT, cap = STREAM_CAP } = {}) =>
  picked.length > cap || (picked.length >= recent && (!wantOwn || picked.some(isOwnItem)))

// 话题不满 recent 条时，从群主消息流里补几条（aven 11-23 定的范围）：本条之前 windowMs 内说的，加上话题开头之前 windowMs 内说的，
// 取最新的 need 条。前一半是和话题同时在群里说的（话题刚开时常有人在群里接着说），后一半是话题的前因。windowMs = 11-02 的
// 「只取近几小时」（配 0 = 不按时间截，本条之前的都算）。没有时间的条目不按时间删。按 messageId 去重，旧 → 新。
export const fillFromGroup = (items = [], { beforeMs, rootAt = null, windowMs = 0, need }) => {
  if (!(need > 0)) return []
  const within = (at, end) => Number.isFinite(end) && at < end && at >= end - windowMs
  const seen = new Set()
  return (items || [])
    .filter((item) => item && !seen.has(item.messageId) && seen.add(item.messageId))
    .filter((item) => { const at = itemAt(item); return !at || !(windowMs > 0) || within(at, beforeMs) || within(at, rootAt) })
    .sort((a, b) => (itemAt(a) || 0) - (itemAt(b) || 0))
    .slice(-need)
}

// 这一串的块头备注：超出上限写明没带多少；从群里补的写明是话题开头之前的。
export const omittedNote = ({ omitted = 0, atLeast = false } = {}) => (omitted > 0 ? `（只带了最近 ${STREAM_CAP} 条，更早还有${atLeast ? '至少' : ''} ${omitted} 条没带）` : '')
export const FILL_NOTE = '（话题里消息少，补上群里说的：这几条不在话题里）'
