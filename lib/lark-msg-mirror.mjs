/**
 * 本地消息镜像（感知层，aven 11-21 快准省第 1 步）：长连接收到的每条消息（bot 所在的所有会话，含不 @ bot 的）按会话落本地，
 * 取上下文（引用 / 话题 / 最近群聊）先读这里，镜像有缺口才调接口。只存、只读，不做任何判断。
 *
 * 存放：runtime/lark-msg-mirror/<chatId>/<YYYY-MM-DD>.jsonl（会话在前、日期在后；日期按消息自己的 create_time、本机时区，一行一条，只追加）。
 * 会话在前（aven 11-21 定：清理让道于读）：读只打开这个会话自己的目录。
 *   · 读：按 id 找正文时，知道消息时间（接口列出来的都带）就只开那一天的文件；不知道就从今天往前逐天开，找到就停，最多 16 次；
 *     「最近 N 条」从今天往前逐天读，够了就停（readMirrorChat）。
 *   · 清理：lib/lark-retention createMirrorSweeper，文件名日期早于「今天 − 15 天」删整个文件、会话目录删空了连目录删（config.msgMirrorRetentionDays 可调）；
 *     挂在 gateway 附件清扫的定时器上，每 4 小时最多一次、只在网关空闲时、异步逐个会话目录做，有新事件进来就停、下次接着扫。
 *   · 退群：dropMirrorChat 删整个会话目录（lib/lark-chat-retention）。
 *   · 撤回：长连接（lark-cli event consume）没有撤回事件；取上下文时接口核实到「已撤回」的，markMirrorRecalled 把那行正文抹掉，只留 id 和标记。
 *   · 编辑过的消息按现有口径不处理（11-04：编辑过的一律不管）。
 *   · runtime/ 下的子目录不算源码（lib/lark-runtime-version isSourcePath），也在 .gitignore 里：写镜像不会触发排空重启。
 * bot 自己发的：长连接收不到自己的消息，发件簿记一条发送成功时同步写进镜像（recordMirrorOwn），和别人的消息是一条时间线；
 *   负责人在会话里用 bot 身份手发的不经过发件簿（11-21 量过：近 5 天约一半 bot 消息是这样发的），取上下文时发现缺了就回落接口补上。
 *
 * 镜像只管「正文」，不管「有哪些消息」：取上下文时先用进程内列消息（lib/lark-openapi，带发送人名字、撤回、话题归属，约 0.5 秒）拿到
 * 这段时间实际有哪些消息，再按 id 到镜像 / 发件簿找正文；找不到的那几条（镜像上线前、网关停过 / 合盖、bot 刚进群、负责人在会话里
 * 用 bot 身份手发的）单独补一次（lib/lark-msg-mirror-fill，补回来写进镜像），补不回来那一路才回落 lark-cli。所以镜像缺了什么都不会让上下文少一条。
 * 网关重启 / 合盖那段由后台补（lib/lark-msg-mirror-backfill）；名单接口超时才只凭本机读（lib/lark-context-local，要覆盖记录点头）。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { writeFileAtomic } from './lark-fs.mjs'
import { join } from 'node:path'

import { createHash } from 'node:crypto'

import { toEpochMs } from './lark-message.mjs'
import { chatPatchKey, dropCoveragePatches, noteMirrorGap, noteMirrorPatch, threadPatchKey } from './lark-msg-mirror-coverage.mjs'
import { larkMsgMirrorDir } from './lark-paths.mjs'
import { atTagsToNames } from './lark-human-text.mjs'

export const MIRROR_KEEP_DAYS = 15
const DAY_MS = 24 * 3600_000

// LARK_MSG_MIRROR_DIR 可覆盖；node --test 子进程里没指定就不开（单测不写真实 runtime，要测就显式传 dir）。
export const mirrorDir = (dir = null) => {
  if (dir) return dir
  if (process.env.LARK_MSG_MIRROR_DIR) return process.env.LARK_MSG_MIRROR_DIR
  if (process.env.NODE_TEST_CONTEXT) return null
  return larkMsgMirrorDir
}
const safeName = (id) => String(id).replace(/[^\w.-]/g, '_')
const pad2 = (n) => String(n).padStart(2, '0')
export const localDayKey = (ms) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}
const chatDir = (dir, chatId) => join(dir, safeName(chatId))
const fileOf = (dir, dayKey, chatId) => join(chatDir(dir, chatId), `${dayKey}.jsonl`)
const mentionId = (m) => (typeof m?.id === 'string' ? m.id : m?.id?.open_id || null)
const mentionsOf = (list) => (Array.isArray(list) ? list : []).map((m) => ({ id: mentionId(m), key: m?.key || null, name: m?.name || null }))

// 长连接事件 → 镜像行。lark-cli 拍平的事件（content 已是渲染好的文本）和官方嵌套信封都认；缺 id / 会话 / 时间的不存。纯函数。
export const mirrorRecordOfEvent = (raw, { now = Date.now() } = {}) => {
  if (!raw || typeof raw !== 'object') return null
  const nested = raw.event || raw.data?.event
  const message = nested?.message || raw
  const id = message.message_id || raw.message_id
  const chat = message.chat_id || raw.chat_id
  const ct = toEpochMs(message.create_time ?? raw.create_time)
  if (!id || !chat || !ct) return null
  return {
    id,
    chat,
    chatType: message.chat_type || raw.chat_type || null,
    type: message.message_type || raw.message_type || null,
    content: typeof (message.content ?? raw.content) === 'string' ? (message.content ?? raw.content) : JSON.stringify(message.content ?? raw.content ?? ''),
    ct,
    sid: nested?.sender?.sender_id?.open_id || raw.sender_id || raw.sender?.id || raw.sender?.sender_id?.open_id || null,
    st: nested?.sender?.sender_type || raw.sender_type || raw.sender?.sender_type || null,
    ...(raw.sender?.name ? { sname: raw.sender.name } : {}),
    mentions: mentionsOf(message.mentions || raw.mentions),
    reply_to: message.parent_id || message.reply_to || raw.reply_to || raw.parent_id || null,
    root_id: message.root_id || raw.root_id || null,
    thread_id: message.thread_id || raw.thread_id || null,
    src: 'event',
    at: now,
  }
}

// lark-cli 列消息 / 话题 / mget 的一条 → 镜像行（create_time 是「YYYY-MM-DD HH:mm」，只到分钟）。已撤回的只留标记。纯函数。
// tpos = lark-cli 给的 thread_message_position：-1 是话题首条（在群主消息流里），≥ 0 是话题里的回复，不在话题里的消息没有这个字段
//（11-23 实测；lark-cli 列出来的话题回复不带 root_id / parent_id，只能靠它分。message_position 不能用：话题群里回复的也 ≥ 0）。
// 接口名单超时、只凭本机读的时候用它分主消息流和话题回复（lib/lark-context-local）。
export const mirrorRecordOfListed = (m, { chatId = null, now = Date.now() } = {}) => {
  const id = m?.message_id
  const chat = m?.chat_id || chatId
  const ct = toEpochMs(m?.create_time)
  if (!id || !chat || !ct) return null
  if (m.deleted) return { id, chat, ct, recalled: true, src: 'list', at: now }
  return {
    id,
    chat,
    type: m.msg_type || null,
    content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
    ct,
    sid: m.sender?.id || null,
    st: m.sender?.sender_type || null,
    ...(m.sender?.name ? { sname: m.sender.name } : {}),
    mentions: mentionsOf(m.mentions),
    reply_to: m.parent_id || m.reply_to || null,
    root_id: m.root_id || null,
    thread_id: m.thread_id || null,
    ...(Number.isFinite(Number.parseInt(m.thread_message_position, 10)) ? { tpos: Number.parseInt(m.thread_message_position, 10) } : {}),
    src: 'list',
    at: now,
  }
}

// ── 写 ──────────────────────────────────────────────────────────────────

// 写入按 message_id 去重（同一条、同样的内容 / 状态只写一次：飞书重推、补拉、回落接口都会再送来）；内容变了（编辑后接口拉回来的）、
// 撤回了照写，读的时候取最新那条。进程内记最近 WRITE_SEEN_MAX 个，换进程后重复的那一行由读时去重兜住。
const WRITE_SEEN_MAX = 50_000
// 收到过多少条长连接消息（清理「有新事件进来就停下」用）。
const events = { count: 0 }
export const mirrorEventCount = () => events.count
const written = new Map()
const fingerprint = (record) => `${record.chat}|${record.id}|${record.recalled ? 'recalled' : createHash('sha1').update(String(record.content ?? '')).digest('hex').slice(0, 16)}`
// force：同样的内容也再写一行（缺哪条补哪条时用：让这条的记录时刻更新，编辑后内容没变的不会每次都被当成旧的再补）。
const appendRecord = (dir, record, { force = false } = {}) => {
  const key = `${dir}|${fingerprint(record)}`
  if (written.has(key) && !force) return false
  const file = fileOf(dir, localDayKey(record.ct), record.chat)
  const line = `${JSON.stringify(record)}\n`
  mkdirSync(chatDir(dir, record.chat), { recursive: true })
  try {
    appendFileSync(file, line, { mode: 0o600 })
  } catch (error) {
    // 清理刚好把这个空会话目录删了（异步删和这里的建目录撞上）：再建一次再写
    if (error?.code !== 'ENOENT') throw error
    mkdirSync(chatDir(dir, record.chat), { recursive: true })
    appendFileSync(file, line, { mode: 0o600 })
  }
  events.count += record.src === 'event' ? 1 : 0
  written.set(key, true)
  if (written.size > WRITE_SEEN_MAX) written.delete(written.keys().next().value)
  return true
}

// 长连接收到一条就记一条（重推的同一条按 id 去重）。写失败只打日志，绝不挡摄入。
export const recordMirrorEvent = (raw, { dir = mirrorDir(), now = Date.now(), log = console.warn } = {}) => {
  if (!dir) return null
  const record = mirrorRecordOfEvent(raw, { now })
  if (!record) return null
  try {
    appendRecord(dir, record)
    return record
  } catch (error) {
    log(`[lark-gateway] 消息镜像写失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
    return null
  }
}

// 接口拉回来的消息（回落取上下文 / 开盖补拉）补进镜像：话题回复展开在 thread_replies 里的一起记。
export const recordMirrorListed = (messages = [], { chatId = null, dir = mirrorDir(), now = Date.now(), log = console.warn, force = false } = {}) => {
  if (!dir) return 0
  const flat = (messages || []).flatMap((m) => [m, ...(Array.isArray(m?.thread_replies) ? m.thread_replies.map((reply) => ({ ...reply, chat_id: reply.chat_id || m.chat_id, thread_id: reply.thread_id || m.thread_id || null })) : [])])
  let count = 0
  try {
    for (const m of flat) {
      const record = mirrorRecordOfListed(m, { chatId: m?.chat_id || chatId, now })
      if (!record) continue
      appendRecord(dir, record, { force })
      count += 1
    }
  } catch (error) {
    log(`[lark-gateway] 消息镜像补记失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
  }
  return count
}

// ── 读 ──────────────────────────────────────────────────────────────────

const readLines = (file) => {
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line)] } catch { return [] }
    })
  } catch {
    return []
  }
}
// 同一条记了几次（换进程后的重推 / 补拉 / 编辑后重拉）：撤回标记最强；否则取最后写的那条（最新状态），时间用长连接那条的（到毫秒，
// 接口列出来的只到分钟）。读出按 create_time 排序。
const dedupe = (records) => {
  const best = new Map()
  for (const record of records) {
    const prev = best.get(record.id)
    if (!prev) {
      best.set(record.id, record)
      continue
    }
    if (prev.recalled) continue
    const latest = record.recalled || (record.at ?? 0) >= (prev.at ?? 0) ? record : prev
    const exactCt = prev.src === 'event' ? prev.ct : record.src === 'event' ? record.ct : latest.ct
    best.set(record.id, { ...latest, ct: exactCt })
  }
  return [...best.values()].sort((a, b) => a.ct - b.ct)
}
// 一个会话从 beforeMs 往前的镜像行：从那天起逐天往前开 <日期>/<chatId>.jsonl（没有就跳过），够 limit 条就停，最多开 keepDays + 1 天。
// 去重、按时间正序（含撤回标记行）。
export const readMirrorChat = ({ chatId, beforeMs = Date.now(), limit = Infinity, dir = mirrorDir(), keepDays = MIRROR_KEEP_DAYS } = {}) => {
  if (!dir || !chatId) return []
  let rows = []
  for (let back = 0; back <= keepDays && rows.length < limit; back += 1) {
    const day = dedupe(readLines(fileOf(dir, localDayKey(beforeMs - back * DAY_MS), chatId))).filter((record) => record.ct < beforeMs)
    rows = dedupe([...day, ...rows])
  }
  return rows.slice(-limit)
}

// 按 id 取正文的查找器：知道消息时间就只读那一天的文件（列消息给的时间到毫秒，镜像按同一个本地日期分文件），按天缓存。
// 不知道时间的按保留期从新到旧翻。返回 (id, ct?) => 镜像行 | null。
export const mirrorLookup = ({ chatId, dir = mirrorDir(), now = Date.now(), keepDays = MIRROR_KEEP_DAYS } = {}) => {
  const days = new Map()
  const day = (key) => {
    if (!days.has(key)) days.set(key, new Map(dedupe(readLines(fileOf(dir, key, chatId))).map((record) => [record.id, record])))
    return days.get(key)
  }
  return (id, ct = null) => {
    if (!dir || !chatId || !id) return null
    if (ct) return day(localDayKey(ct)).get(id) || null
    for (let back = 0; back <= keepDays; back += 1) {
      const hit = day(localDayKey(now - back * DAY_MS)).get(id)
      if (hit) return hit
    }
    return null
  }
}

// 接口核实到已撤回：把那天文件里这条的正文抹掉，只留 id、时间和「已撤回」（整文件原子重写，只在撤回时发生）。
export const markMirrorRecalled = ({ chatId, messageId, ct = null, dir = mirrorDir(), now = Date.now(), keepDays = MIRROR_KEEP_DAYS } = {}) => {
  if (!dir || !chatId || !messageId) return false
  const days = ct ? [localDayKey(ct)] : Array.from({ length: keepDays + 1 }, (_, back) => localDayKey(now - back * DAY_MS))
  for (const key of days) {
    const file = fileOf(dir, key, chatId)
    const lines = readLines(file)
    if (!lines.some((record) => record.id === messageId)) continue
    const kept = lines.map((record) => (record.id === messageId ? { id: record.id, chat: record.chat, ct: record.ct, recalled: true, src: record.src, at: now } : record))
    try {
      writeFileAtomic(file, kept.map((record) => JSON.stringify(record)).join('\n') + '\n')
      return true
    } catch {
      return false
    }
  }
  return false
}

// bot 自己发出去的（lib/lark-outbox recordOutbox 发送成功那一处调）：和别人的消息记在同一条时间线里。长连接收不到自己的消息，只能在这里记。
// 回复的锚点在镜像里的话题归属顺手带上（群里回复一律开话题回，lib/lark-group-exit）；在不在话题、是哪个话题，取上下文时以接口列出来的为准。
// 锚点所在话题的首条（11-23 修：原来锚点是接口拉回来的话题回复时——那种行不带 root_id——把锚点自己记成了首条）：
//   · 锚点带 root_id（长连接来的回复）→ 就是它；
//   · 锚点自己是首条，或不在话题里（群里回它 = 在它下面开话题）→ 锚点；
//   · 锚点是接口拉回来的话题回复（tpos ≥ 0；11-23 之前记的没有 tpos，也按可能是回复算）→ 从镜像里同话题的别的行认
//    （标着首条的那条 / 长连接来的回复带的 root_id），认不出填 null，不猜。
const ownRootOf = ({ anchor, anchored, chatId, dir, at }) => {
  if (!anchor) return null
  if (anchored?.root_id) return anchored.root_id
  const maybeReply = anchored?.thread_id && anchored.src === 'list' && anchored.tpos !== -1
  if (!maybeReply) return anchor
  const siblings = readMirrorChat({ chatId, beforeMs: at + 1, dir }).filter((row) => row.thread_id === anchored.thread_id)
  return siblings.find((row) => row.tpos === -1)?.id || siblings.find((row) => row.src === 'event' && row.root_id)?.root_id || null
}
export const recordMirrorOwn = ({ chatId, messageId, text, anchor = null, at = Date.now(), dir = mirrorDir(), log = console.warn } = {}) => {
  if (!dir || !chatId || !messageId) return null
  const anchored = anchor ? mirrorLookup({ chatId, dir, now: at })(anchor) : null
  const record = {
    id: messageId,
    chat: chatId,
    type: 'post',
    content: atTagsToNames(text).trim(),
    ct: at,
    sid: null,
    st: 'app',
    mentions: [],
    reply_to: anchor,
    root_id: ownRootOf({ anchor, anchored, chatId, dir, at }),
    thread_id: anchored?.thread_id || null,
    src: 'own',
    at,
  }
  try {
    appendRecord(dir, record)
    return record
  } catch (error) {
    log(`[lark-gateway] 消息镜像记自己发的失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
    return null
  }
}

// 这个会话最后一天有消息是哪天（YYYY-MM-DD，本机时区；按文件名，不读内容）。没有 / 读不到 = null。退群判「群死没死」用（lib/lark-chat-retention）。
export const mirrorLatestDay = ({ chatId, dir = mirrorDir() } = {}) => {
  if (!dir || !chatId) return null
  try {
    const days = readdirSync(chatDir(dir, chatId)).map((name) => name.match(/^(\d{4}-\d{2}-\d{2})\.jsonl$/)?.[1]).filter(Boolean)
    return days.length ? days.sort().at(-1) : null
  } catch {
    return null
  }
}

// 某一天所有会话一共记了多少行（一行一条，按 id 去重前的条数，体检看推送量用）。读不到的会话跳过；镜像关着 = null。
export const mirrorDayLineCount = ({ dayKey, dir = mirrorDir() } = {}) => {
  if (!dir || !dayKey) return null
  let chats
  try {
    chats = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return null
  }
  let lines = 0
  for (const chat of chats) {
    try {
      const text = readFileSync(join(dir, chat, `${dayKey}.jsonl`), 'utf8')
      for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) lines += 1
    } catch {}
  }
  return lines
}

// bot 退群：删整个会话目录、覆盖记录里它的 patch（再进群从头记）。
export const dropMirrorChat = ({ chatId, dir = mirrorDir(), now = Date.now() } = {}) => {
  if (!dir || !chatId) return false
  dropCoveragePatches({ dir, chatId, now })
  const path = chatDir(dir, chatId)
  const existed = existsSync(path)
  rmSync(path, { recursive: true, force: true })
  return existed
}

// 开盖 / 重启补拉的钩子（lib/lark-wake-catchup deps）：onListed 列到的消息补进镜像。话题（chatType=thread）的 chatId 是 omt_ 话题 id，
// hostChatId 是它所在的群。
// onGap：发现睡过 / 合过盖，这段记成收不到；onPulled：一个会话 / 话题补完，记一段 patch（话题按首条记）。
export const mirrorCatchupHooks = ({ dir = mirrorDir(), now = Date.now } = {}) => (!dir ? {} : {
  onGap: ({ from, to }) => noteMirrorGap({ dir, from, to, now: now() }),
  onListed: ({ chatId, chatType, hostChatId, messages }) => recordMirrorListed(messages, { chatId: chatType === 'thread' ? hostChatId : chatId, dir, now: now() }),
  onPulled: ({ chatId, chatType, hostChatId, rootId, from, to }) => (chatType === 'thread'
    ? rootId && noteMirrorPatch({ dir, key: threadPatchKey(hostChatId, rootId), from, to, now: now() })
    : noteMirrorPatch({ dir, key: chatPatchKey(chatId), from, to, now: now() })),
})
