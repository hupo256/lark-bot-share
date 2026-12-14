/**
 * 分身群消息「资料包」（aven 12-04，docs/plan/plan-twin-pack-2026-12-04.md 第一节 / 2.0 / 2.1）：
 * 有人在群里 @ aven 后 15 分钟内，群里所有人的消息收进一个包；增量追加、增量分析。这里只放纯逻辑和包文件读写：
 * 三路来源（外部群搜索 / 内部群推送 / 开包时的上文行）归一成包里的一条消息、开包并包、追加去重、撤回、增量、给模型看的排版。分身做过的事不在包里另存，从旁观账现读（lib/lark-twin-pack-run packActionsText）。
 * 不调 lark-cli、不调模型；什么时候取、什么时候分析由调用方定（lib/lark-twin-watch / lib/lark-ingest / lib/lark-twin-pack-judge）。
 *
 * 口径：只存接口原样给的，不推测；名字认不出写「?」，没时间 / 没 id 的不收。改过的消息只留最新正文、不算新消息（11-04 口径，
 * 搜索的 updated 不可靠：带话题回复的根也是 true，所以不看它）；撤回的不删行，只抹正文、标 recalled。
 * 包文件：<dir>/<chatId>/<packId>.json，原子写；关包 7 天后清理（prunePacks）。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { writeJsonAtomic } from './lark-fs.mjs'
import { extractInlineFileAttachments, extractInlineImageAttachments, toEpochMs } from './lark-message.mjs'
import { isTwinSent as defaultIsTwinSent } from './lark-outbox.mjs'
import { larkTwinPacksDir } from './lark-paths.mjs'
import { sortPackMessages } from './lark-twin-pack-order.mjs'
import { searchTimeMs } from './lark-twin-search.mjs'

export { idOfRef, packLine, refOf, renderPack } from './lark-twin-pack-render.mjs'

export const PACK_WINDOW_MS = 15 * 60_000
export const PACK_KEEP_MS = 7 * 24 * 60 * 60_000
export const PACK_TEXT_MAX = 4000

// ── 三路来源 → 包里的一条消息 ─────────────────────────────────────────────

const MINUTE_TIME_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/

const IMAGE_PLACEHOLDER_RE = /\[Image:\s*img_[\w-]+\]|!\[Image\]\(img_[\w-]+\)/gi
const FILE_TAG_RE = /<file\s+key="file_[^"]+"(?:\s+name="[^"]*")?\s*\/?>/gi
// 正文里能认出 key 的图片 / 文件占位挪进 attachments，认不出的原样留在正文里（不编 key）。
const splitAttachments = (raw) => {
  const text = String(raw || '')
  const attachments = [
    ...extractInlineImageAttachments(text).map((item) => ({ kind: 'image', key: item.imageKey, name: null })),
    ...extractInlineFileAttachments(text).map((item) => ({ kind: 'file', key: item.fileKey, name: item.fileName || null })),
  ]
  return { text: text.replace(IMAGE_PLACEHOLDER_RE, ' ').replace(FILE_TAG_RE, ' ').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim(), attachments }
}
const clipText = (text) => (text.length > PACK_TEXT_MAX ? { text: text.slice(0, PACK_TEXT_MAX), truncated: true } : { text, truncated: false })
const mentionsOf = (mentions, principal) => (mentions || []).filter((mention) => mention?.id).map((mention) => ({ id: mention.id, name: mention.name || '?', aven: Boolean(principal) && mention.id === principal }))
const BOT_TYPES = new Set(['app', 'bot'])
const roleOf = ({ senderId, senderType, chatId, messageId, text, principal, botIds = [], isTwinSent, now }) => {
  if (BOT_TYPES.has(senderType)) return botIds.includes(senderId) ? 'bot' : 'otherBot'
  if (principal && senderId === principal) return isTwinSent({ chatId, messageId, senderId, text, principal, now }) ? 'twin' : 'aven'
  return 'member'
}
const positionOf = (value) => {
  const n = Number(value)
  return value != null && value !== '' && Number.isInteger(n) && n >= 0 ? n : null
}

const baseMessage = ({ id, atMs, atPrecision, inStream, pos = null, threadPos = null, rootOf = null, rootId = null, sender, mentions, replyTo, rawText, attachments = null, recalled = false, from, fetchedAt = null, part = 'window' }) => {
  const split = attachments ? { text: String(rawText || '').trim(), attachments } : splitAttachments(rawText)
  const body = recalled ? { text: '', truncated: false } : clipText(split.text)
  return {
    id, atMs, atPrecision, in: inStream, pos, threadPos, rootOf, rootId, sender, mentions, replyTo: replyTo || null,
    ...body, attachments: recalled ? [] : split.attachments, state: recalled ? 'recalled' : 'normal', from, fetchedAt, part, analyzedTurn: null,
  }
}

// 外部群：aven 身份 im +messages-search 的一条。话题回复的 message_position 是 "-3" 这类（不在主流里，pos 记 null），
// 话题根 thread_message_position = -1：根留在主流里、rootOf 记它开的话题。deleted → 撤回。
export const packMessageFromSearch = (msg, { principal, isTwinSent = defaultIsTwinSent, fetchedAt = null, botIds = [] } = {}) => {
  if (!msg?.message_id) return null
  const raw = String(msg.create_time ?? '')
  const atMs = /^\d{10,13}$/.test(raw) ? toEpochMs(raw) : searchTimeMs(raw)
  if (!atMs) return null
  const threadId = msg.thread_id || null
  const isRoot = Boolean(threadId) && Number(msg.thread_message_position) === -1
  const inThread = Boolean(threadId) && !isRoot
  const sender = msg.sender || {}
  const text = String(msg.content || '')
  return baseMessage({
    id: msg.message_id,
    atMs,
    atPrecision: MINUTE_TIME_RE.test(raw) ? 'minute' : 'ms',
    inStream: inThread ? threadId : 'main',
    pos: inThread ? null : positionOf(msg.message_position),
    threadPos: inThread ? positionOf(msg.thread_message_position) : null,
    rootOf: isRoot ? threadId : null,
    sender: { id: sender.id || null, name: sender.name || '?', role: roleOf({ senderId: sender.id, senderType: sender.sender_type, chatId: msg.chat_id, messageId: msg.message_id, text, principal, botIds, isTwinSent, now: fetchedAt ?? Date.now() }) },
    mentions: mentionsOf(msg.mentions, principal),
    replyTo: msg.reply_to || msg.parent_id || null,
    rawText: text,
    recalled: msg.deleted === true,
    from: 'search',
    fetchedAt,
  })
}

// 内部群：推送经 lib/lark-message normalizeMessage 归一后的那条。推送不带发送人名字，按传进来的人员名录查，查不到写「?」。
export const packMessageFromPush = (msg, { principal, people = {}, isTwinSent = defaultIsTwinSent, fetchedAt = null, botIds = [] } = {}) => {
  if (!msg?.messageId || !msg.createTimeMs) return null
  const senderId = msg.senderOpenId && msg.senderOpenId !== 'unknown' ? msg.senderOpenId : null
  const attachments = (msg.attachments || []).map((item) => (item?.type === 'file'
    ? { kind: 'file', key: item.fileKey || null, name: item.fileName || null }
    : { kind: 'image', key: item?.imageKey || null, name: null })).filter((item) => item.key)
  return baseMessage({
    id: msg.messageId,
    atMs: msg.createTimeMs,
    atPrecision: 'ms',
    inStream: msg.threadId || 'main',
    rootId: msg.threadId ? msg.rootId || null : null,
    sender: { id: senderId, name: (senderId && people?.[senderId]?.name) || '?', role: roleOf({ senderId, senderType: msg.senderType, chatId: msg.chatId, messageId: msg.messageId, text: msg.text, principal, botIds, isTwinSent, now: fetchedAt ?? Date.now() }) },
    mentions: mentionsOf(msg.mentions, principal),
    replyTo: msg.replyToDirect || null,
    rawText: msg.text,
    attachments,
    from: 'push',
    fetchedAt,
  })
}

// 开包时的上文：lib/lark-twin-context judgeMaterialOf 的 before 行 { id, at, who, senderId, text }。
// who 已由 whoOf 标好：负责人账号发的、who 不是「aven」的就是分身代发；senderId 'own-bot' 是我们的机器人。
// 正文已是排过版的（图片成了「[图]」，没有 key），不拆附件。inStream：这批行属于哪一串（话题里开的包传话题 id）。
export const packMessageFromLine = (line, { principal, inStream = 'main' } = {}) => {
  const atText = String(line?.at || '')
  const atMs = atText ? Date.parse(atText) : NaN
  if (!line?.id || !Number.isFinite(atMs)) return null
  const who = String(line.who || '?')
  const role = line.senderId === 'own-bot' ? 'bot' : principal && line.senderId === principal ? (who === 'aven' ? 'aven' : 'twin') : 'member'
  const name = role === 'member' ? who : role === 'bot' ? who.replace(/（[^）]*）$/, '') || '?' : 'aven'
  return baseMessage({
    id: line.id,
    atMs,
    atPrecision: MINUTE_TIME_RE.test(atText) ? 'minute' : 'ms',
    inStream,
    sender: { id: role === 'bot' ? null : line.senderId || null, name, role },
    mentions: [],
    replyTo: null,
    rawText: line.text,
    attachments: [],
    from: 'before',
    part: 'before',
  })
}

// ── 包文件 ────────────────────────────────────────────────────────────

const packPath = ({ dir, chatId, packId }) => join(dir, chatId, `${packId}.json`)
const readJson = (path) => {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return value && typeof value === 'object' && value.packId ? value : null
  } catch {
    return null
  }
}
const chatDirs = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) : [])
const packsOfChat = ({ dir, chatId }) => {
  const chatDir = join(dir, chatId)
  return existsSync(chatDir) ? readdirSync(chatDir).filter((name) => name.endsWith('.json')).map((name) => ({ path: join(chatDir, name), pack: readJson(join(chatDir, name)) })).filter((item) => item.pack) : []
}

export const readPack = ({ dir = larkTwinPacksDir, chatId, packId }) => (chatId && packId ? readJson(packPath({ dir, chatId, packId })) : null)
export const writePack = (pack, { dir = larkTwinPacksDir } = {}) => {
  mkdirSync(join(dir, pack.chatId), { recursive: true })
  writeJsonAtomic(packPath({ dir, chatId: pack.chatId, packId: pack.packId }), pack)
  return pack
}
// chatId 给了只看那个群（推送每条都问，不扫全部群目录）。
export const listOpenPacks = ({ dir = larkTwinPacksDir, now = Date.now(), chatId = null } = {}) =>
  (chatId ? [chatId] : chatDirs(dir)).flatMap((chatId) => packsOfChat({ dir, chatId }).map((item) => item.pack)).filter((pack) => pack.closesAt > now)
// 关包满 keepMs 的删掉，空了的群目录一并删；返回删掉的 packId。
export const prunePacks = ({ dir = larkTwinPacksDir, now = Date.now(), keepMs = PACK_KEEP_MS } = {}) => {
  const removed = []
  for (const chatId of chatDirs(dir)) {
    for (const { path, pack } of packsOfChat({ dir, chatId })) {
      if (pack.closesAt + keepMs > now) continue
      rmSync(path, { force: true })
      removed.push(pack.packId)
    }
    const chatDir = join(dir, chatId)
    if (!readdirSync(chatDir).length) rmSync(chatDir, { recursive: true, force: true })
  }
  return removed
}

// ── 开包 / 并包 / 追加 ────────────────────────────────────────────────

const shortCode = (id) => String(id || '').replace(/^o[a-z]{1,2}_/, '').slice(-8)
const clone = (value) => structuredClone(value)
const nextRefNumber = (messages) => 1 + messages.reduce((max, m) => Math.max(max, Number(String(m.ref || '').slice(1)) || 0), 0)
// 新收进来的消息按收进顺序编号（m1、m2…），排序不改编号：续会话时模型上一轮说的 m12 下一轮还是同一条。
const withRefs = (existing, incoming) => {
  let next = nextRefNumber(existing)
  return incoming.map((m) => ({ ...m, ref: `m${next++}` }))
}
// 话题回复带了根 id（推送的 root_id）、根已在包里：把根标成这个话题的根（搜索结果直接给 rootOf）。
const linkRoots = (messages) => {
  for (const m of messages) {
    if (m.in === 'main' || !m.rootId) continue
    const root = messages.find((item) => item.id === m.rootId)
    if (root && !root.rootOf) root.rootOf = m.in
  }
  return messages
}

// 有人 @ aven：这个群里有包且这条落在它的范围里（开包前 15 分钟到关包之间）就并进去、关包顺延；否则新开一个。不写盘，调用方 writePack。
export const openPack = ({ dir = larkTwinPacksDir, chatId, chatName = null, external = false, source, anchor, now = Date.now() }) => {
  const atMs = anchor?.atMs ?? now
  const existing = packsOfChat({ dir, chatId }).map((item) => item.pack)
    .filter((pack) => atMs <= pack.closesAt && atMs >= pack.openedAt - PACK_WINDOW_MS)
    .sort((a, b) => b.openedAt - a.openedAt)[0]
  if (existing) {
    const extended = { ...clone(existing), closesAt: Math.max(existing.closesAt, atMs + PACK_WINDOW_MS) }
    if (!extended.anchors.includes(anchor.id)) extended.anchors.push(anchor.id)
    return { pack: appendMessages(extended, [anchor], { now }).pack, created: false }
  }
  const pack = {
    packId: `pk_${shortCode(chatId)}_${shortCode(anchor.id)}`,
    chatId, chatName, external: Boolean(external), source,
    openedAt: atMs,
    closesAt: atMs + PACK_WINDOW_MS,
    anchors: [anchor.id],
    cursor: { atMs },
    messages: withRefs([], [{ ...clone(anchor), part: 'window', analyzedTurn: null }]),
    analysis: { sessionId: null, model: null, turns: 0, state: null, rebuilds: 0, usage: [] },
  }
  return { pack, created: true }
}

// 开包那一刻的上文（标 before），只种一次：包里已有 before 的不再补；和包里已有的同 id 不重收。
export const seedBefore = (pack, messages = []) => {
  if (pack.messages.some((m) => m.part === 'before')) return pack
  const have = new Set(pack.messages.map((m) => m.id))
  const fresh = []
  for (const m of messages) {
    if (!m?.id || !Number.isFinite(m.atMs) || have.has(m.id)) continue
    have.add(m.id)
    fresh.push({ ...clone(m), part: 'before', analyzedTurn: null })
  }
  if (!fresh.length) return pack
  const next = clone(pack)
  next.messages = sortPackMessages(linkRoots([...next.messages, ...withRefs(next.messages, sortPackMessages(fresh))]))
  return next
}

const COARSE_FROM = new Set(['ledger', 'before'])
const structureDiffers = (old, m) => old.in !== m.in || old.pos !== m.pos || old.threadPos !== m.threadPos || (m.rootOf && old.rootOf !== m.rootOf) || (m.atPrecision === 'ms' && old.atPrecision !== 'ms')

// 追加一批（推送 / 每轮搜索）：同 id 只一行；已有的这回标了撤回 → 抹正文、记进 recalled；已有的正文变了只换最新正文（不算新消息）；
// 关包之后的不收。纯函数：返回新包；三样都空时原样返回同一个包（调用方据此不写盘、不分析；只有 edited 的要写盘、不用分析）。
// now：调用方统一传，眼下不参与判断（关包看 closesAt）。
export const appendMessages = (pack, messages = [], { now = Date.now() } = {}) => {
  const next = clone(pack)
  const byId = new Map(next.messages.map((m) => [m.id, m]))
  const fresh = []
  const recalled = []
  const edited = []
  const restructured = []
  for (const m of messages) {
    if (!m?.id || !Number.isFinite(m.atMs)) continue
    const old = byId.get(m.id)
    if (old) {
      if (old.state === 'recalled') continue
      if (m.state === 'recalled') {
        Object.assign(old, { state: 'recalled', text: '', truncated: false, attachments: [] })
        // 分析过的才要单独告诉模型「这条撤回了」；还没分析的会以撤回的样子出现在增量里。
        if (old.analyzedTurn !== null) old.recallSeen = false
        recalled.push(m.id)
      } else if (m.text !== old.text || m.attachments.length !== old.attachments.length) {
        Object.assign(old, { text: m.text, truncated: m.truncated, attachments: clone(m.attachments) })
        edited.push(m.id)
      }
      // 先收进来的是粗的（观察账 / 上下文行：没有群内位置、话题可能不准），接口原样给的同一条到了：结构以接口的为准。正文不动（上面已比过）。
      if (COARSE_FROM.has(old.from) && !COARSE_FROM.has(m.from) && structureDiffers(old, m)) {
        Object.assign(old, { in: m.in, pos: m.pos, threadPos: m.threadPos, rootOf: m.rootOf || old.rootOf || null, rootId: m.rootId || old.rootId || null, from: m.from, ...(m.atPrecision === 'ms' ? { atMs: m.atMs, atPrecision: 'ms' } : {}), ...(old.sender?.name === '?' && m.sender?.name !== '?' ? { sender: clone(m.sender) } : {}) })
        restructured.push(m.id)
      }
      continue
    }
    if (m.atMs > next.closesAt) continue
    const row = { ...clone(m), part: 'window', analyzedTurn: null }
    byId.set(m.id, row)
    fresh.push(row)
  }
  if (!fresh.length && !recalled.length && !edited.length && !restructured.length) return { pack, added: [], recalled: [], edited: [] }
  next.messages = sortPackMessages(linkRoots([...next.messages, ...withRefs(next.messages, fresh)]))
  next.cursor = { ...next.cursor, atMs: Math.max(next.cursor?.atMs || 0, ...fresh.map((m) => m.atMs)) }
  return { pack: next, added: fresh.map((m) => m.id), recalled, edited }
}

// ── 增量分析的进度 ────────────────────────────────────────────────────

export const deltaOf = (pack) => ({
  messages: pack.messages.filter((m) => m.part === 'window' && m.analyzedTurn === null),
  recalled: pack.messages.filter((m) => m.recallSeen === false).map((m) => m.id),
})
export const markAnalyzed = (pack, ids = [], turn) => {
  const wanted = new Set(ids)
  const next = clone(pack)
  for (const m of next.messages) {
    if (!wanted.has(m.id)) continue
    if (m.analyzedTurn === null) m.analyzedTurn = turn
    if (m.recallSeen === false) m.recallSeen = true
  }
  return next
}
