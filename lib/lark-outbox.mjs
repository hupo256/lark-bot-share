/**
 * 发件簿：bot 往群里说过的每句话。webhook 卡片没有 message_id，不记下来 bot 就不知道自己对谁、就哪个主题、在哪个阶段
 * 说过什么——阶段 4 的锚定（「重跑一次」接的是 bot 上一张卡）与阶段 5 的出口闸（同主题同阶段不重复发）都靠它。
 * 落盘 runtime/lark-outbox/<chatId>.jsonl，一行一条；保留 7 天，每个进程首次写入时清理一次。
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { groupPhasePolicy } from './lark-group-phases.mjs'
import { recordMirrorOwn } from './lark-msg-mirror.mjs'
import { carriesTwinTag } from './lark-outbound-routes.mjs'
import { larkRuntimeDir } from './lark-paths.mjs'

export const outboxDir = join(larkRuntimeDir, 'lark-outbox')
// 默认目录在调用时解析：LARK_OUTBOX_DIR 可覆盖（测试指到临时目录）；node --test 子进程里没指定就不落盘，
// 免得 delivery / group-reply / daily-report 的单测把假群的记录写进真实 runtime。
const resolveDir = (dir) => {
  if (dir) return dir
  if (process.env.LARK_OUTBOX_DIR) return process.env.LARK_OUTBOX_DIR
  if (process.env.NODE_TEST_CONTEXT) return null
  return outboxDir
}
const KEEP_MS = 7 * 24 * 60 * 60_000
// 从他账号发的（as=user）留久一点（aven 12-02）：分身降级按每格最近 10 条算、不按天（lib/lark-twin-tally），一类话十天半月才几条、放假也不能把账清掉。
// 一周约 50 条，留 90 天也不大；按时间读的调用方都带 sinceMs，多留的不影响它们。
export const TWIN_SENT_KEEP_MS = 90 * 24 * 60 * 60_000
// 每个目录每 6 小时清一次（原来每进程只清一次：常驻几周的 gateway 期间文件只增不减，每条消息都要整文件读）。
const PRUNE_EVERY_MS = 6 * 60 * 60_000
const prunedAt = new Map()

export const hashText = (text) => createHash('sha1').update(String(text || '').trim()).digest('hex').slice(0, 12)

const fileFor = (dir, chatId) => join(dir, `${String(chatId).replace(/[^\w.-]/g, '_')}.jsonl`)

// 撤回记号行（recordRecall 追加的 { recalls: <message_id> }）读时并回原条目：原条目带上 recalled（撤回时刻），记号行本身不出现——
// 读发件簿的各处（日报、对分、认自己发的）照旧看到那条，出口闸（shouldSend）跳过撤回了的，撤回后重发不被「已发过」挡住。
const readEntries = (file) => {
  if (!existsSync(file)) return []
  const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)] } catch { return [] }
  })
  const recalled = new Map(rows.filter((row) => row.recalls).map((row) => [row.recalls, row.at]))
  return rows.filter((row) => !row.recalls).map((row) => (row.messageId && recalled.has(row.messageId) ? { ...row, recalled: recalled.get(row.messageId) } : row))
}

// 清理 keepMs 之前的条目（整文件重写）；每个进程每个目录只做一次，避免每条消息都扫盘。
export const pruneOutbox = ({ dir = outboxDir, now = Date.now(), keepMs = KEEP_MS, keepUserMs = TWIN_SENT_KEEP_MS } = {}) => {
  if (!existsSync(dir)) return 0
  let removed = 0
  for (const name of readdirSync(dir).filter((item) => item.endsWith('.jsonl'))) {
    const file = join(dir, name)
    const entries = readEntries(file)
    const kept = entries.filter((entry) => now - Date.parse(entry.at || '') < (entry.as === 'user' ? Math.max(keepMs, keepUserMs) : keepMs))
    if (kept.length !== entries.length) {
      writeFileSync(file, kept.map((entry) => JSON.stringify(entry)).join('\n') + (kept.length ? '\n' : ''))
      removed += entries.length - kept.length
    }
  }
  return removed
}

// 记一条群发：phase = ack / noted / done / fallback / blocked_ask / summary / daily_report；to = 对着谁说（open_id），
// mentions = 还 @ 了谁；text 存前 2000 字；hash 供去重。只在真的发出去（ok）之后调用。
// anchor = 回的是哪条消息（reply_origin 的锚点；直发的没有）。
// key = 这次发送的幂等键（per_key_24h 的阶段按它去重；别的阶段记不记都行）。
// about = 这条说的是我们发出去的哪几条（message_id；私信负责人的「发了。」/ 撤回回话这类转述才有）：他引用这条说撤回时按它找到那几条（lib/lark-recall-command）。
// comment = bug 表评论的评论 id（lib/lark-group-exit sendBugComment：messageId 记的是 reply_id，撤回要「评论 id + reply_id」）；
// mirror = false：不是 IM 消息（bug 表评论），不写进消息镜像。
export const recordOutbox = ({ chatId, taskId = null, topic = null, phase, to = null, mentions = [], text, fullText = null, gated = null, messageId = null, anchor = null, key = null, as = null, about = null, comment = null, mirror = true, dir: dirOverride = null, now = Date.now() }) => {
  const dir = resolveDir(dirOverride)
  if (!chatId || !phase || !dir) return null
  if (now - (prunedAt.get(dir) || 0) >= PRUNE_EVERY_MS) {
    prunedAt.set(dir, now)
    try { pruneOutbox({ dir, now }) } catch { /* 清理失败不影响记账 */ }
  }
  mkdirSync(dir, { recursive: true })
  const entry = {
    at: new Date(now).toISOString(),
    chatId,
    taskId,
    topic,
    phase,
    to,
    mentions: mentions.filter(Boolean),
    // 不截断（原来存前 2000 字）：别人复制 bot 的话来回复时要按原文找（lark-quote-lookup）。
    text: String(text || ''),
    ...(fullText ? { fullText: String(fullText) } : {}),
    hash: hashText(text),
    ...(gated ? { gated: String(gated).slice(0, 120) } : {}),
    // lark-bot 以 bot 身份发得到 message_id（livesite 的 webhook 没有）：记下来供反查「bot 那句话是哪条消息」。
    ...(messageId ? { messageId: String(messageId) } : {}),
    ...(anchor ? { anchor: String(anchor) } : {}),
    ...(key ? { key: String(key) } : {}),
    // as = 'user'：分身用负责人的账号发的（lib/lark-group-exit，aven 11-28）；不写就是 bot 身份。日报「以你的名义发了什么」、对分认来源都看它。
    ...(as ? { as: String(as) } : {}),
    ...(Array.isArray(about) && about.filter(Boolean).length ? { about: about.filter(Boolean).map(String) } : {}),
    ...(comment ? { comment: String(comment) } : {}),
  }
  appendFileSync(fileFor(dir, chatId), `${JSON.stringify(entry)}\n`)
  // 真发出去了（有 message_id、没被出口闸拦下）：同步写进本地消息镜像，和别人的消息一条时间线（lib/lark-msg-mirror，11-21）。
  if (messageId && !gated && mirror) recordMirrorOwn({ chatId, messageId: String(messageId), text: entry.text, anchor: anchor ? String(anchor) : null, at: now })
  return entry
}

// 撤回了一条我们发的消息（lib/lark-group-exit recallSent，aven 11-30）：追加一行记号，不改原行（发件簿只追加）。
export const recordRecall = ({ chatId, messageId, as = null, dir: dirOverride = null, now = Date.now() }) => {
  const dir = resolveDir(dirOverride)
  if (!chatId || !messageId || !dir) return null
  mkdirSync(dir, { recursive: true })
  const row = { at: new Date(now).toISOString(), chatId, recalls: String(messageId), ...(as ? { as: String(as) } : {}) }
  appendFileSync(fileFor(dir, chatId), `${JSON.stringify(row)}\n`)
  return row
}

// 发进群 / 私聊的时刻一律按本机本地时区（aven 2026-10-20 review）：原来 ISO 串 slice(11, 16) 是 UTC，
// 群里看到「接着 01:48 那条」实际是本地 09:48。接受 ISO 串或毫秒数；解析不了给 --:--。
const pad2 = (n) => String(n).padStart(2, '0')
export const localHHMM = (value = Date.now()) => {
  const ms = typeof value === 'number' ? value : Date.parse(value || '')
  if (!Number.isFinite(ms)) return '--:--'
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

// 出口闸（阶段 5 → 10-21 P5 收窄成传输层去重）：发之前查发件簿，拦下的返回 { send: false, reason }，调用方记一条 gated 入账，不发群。
// 「该不该回、回几次」由回复义务（lib/lark-reply-obligation.mjs）管，这里只防同一句话重复发出去：
//   · dedupe=content_24h 的阶段（结论：done / daily_report / blocked_ask / summary）：同内容（hash）dedupeMs（24h）内不重发；
//   · dedupe=per_person_2min 的阶段（固定话术：ack / noted / daily_report_request）：同阶段 + 同对象 + 同主题 windowMs（2 分钟）内只发一次
//    （一个人连发两行 = 两条任务，「收到」只回一次；ackInGroup 把拦下的也算回过）；
//   · dedupe=per_message_24h 的阶段（对某条消息的回复：self_answer / ask_back）：同阶段 + 同消息（taskId）dedupeMs（24h）内只回一次，不看内容
//    （11-03 R11：两条不同任务的自答文本相同——固定能力答复——第二条原来被 content_24h 拦下，提问人只收到固定「收到」；没 taskId 不拦）；
//   · dedupe=content_per_anchor_24h 的阶段（控制通道回话 notice）：同内容 + 同一条消息（anchor）dedupeMs 内不重发；回另一条消息照发。
//    旧条目没记 anchor 的按同一条算（宁可少发一句，不重复）；本次没有 anchor 退回按内容。
//   · dedupe=per_key_24h 的阶段（私信负责人、文件 / 图片）：同阶段 + 同一个幂等键（key）dedupeMs 内只发一次，不看内容；没带键的不拦。
// 原来结论阶段还有「同主题同阶段 2 分钟 1 条」——那是语义去重，已由回复义务接管。
// 哪些阶段按什么去重只看出口规则表（lib/lark-group-phases.mjs）的 dedupe 列；出口已经查过表的直接传 dedupe（私信负责人那段的 kind 与会话消息的 phase 有重名）。
const isContentDedupe = (phase) => groupPhasePolicy(phase)?.dedupe === 'content_24h'
export const shouldSend = ({ chatId, taskId = null, topic = null, phase, to = null, text, anchor = null, key = null, dedupe = groupPhasePolicy(phase)?.dedupe, nowMs = Date.now(), windowMs = 120_000, dedupeMs = 24 * 60 * 60_000, dir = null }) => {
  const conclusive = dedupe === 'content_24h'
  const perMessage = dedupe === 'per_message_24h'
  const perAnchor = dedupe === 'content_per_anchor_24h'
  const perKey = dedupe === 'per_key_24h'
  const entries = listOutbox({ chatId, sinceMs: nowMs - (conclusive || perMessage || perAnchor || perKey ? dedupeMs : windowMs), dir }).filter((entry) => !entry.gated && !entry.recalled)
  if (perKey) {
    const dup = key ? entries.find((entry) => entry.phase === phase && entry.key === String(key)) : null
    return dup ? { send: false, reason: `这一条 ${localHHMM(dup.at)} 已发过（${phase}，同一个幂等键）`, entry: dup } : { send: true }
  }
  if (perAnchor) {
    const hash = hashText(text)
    const dup = entries.find((entry) => entry.phase === phase && entry.hash === hash && (!anchor || !entry.anchor || entry.anchor === anchor))
    return dup ? { send: false, reason: `同内容 ${localHHMM(dup.at)} 已对这条消息发过（${dup.phase}）` } : { send: true }
  }
  if (conclusive) {
    const hash = hashText(text)
    const dup = entries.find((entry) => isContentDedupe(entry.phase) && entry.hash === hash)
    return dup ? { send: false, reason: `同内容 ${localHHMM(dup.at)} 已发过（${dup.phase}）` } : { send: true }
  }
  if (perMessage) {
    const dup = taskId ? entries.find((entry) => entry.phase === phase && entry.taskId === taskId) : null
    return dup ? { send: false, reason: `这条消息 ${localHHMM(dup.at)} 已回过（${phase}）` } : { send: true }
  }
  const same = entries.find((entry) => nowMs - Date.parse(entry.at || '') < windowMs && entry.phase === phase && (entry.to || null) === (to || null) && (entry.topic || null) === (topic || null))
  return same ? { send: false, reason: `2 分钟内已对同一人${topic ? `就主题 ${topic} ` : ''}发过 ${phase}（${localHHMM(same.at)}）` } : { send: true }
}

export const listOutbox = ({ chatId, sinceMs = 0, dir: dirOverride = null } = {}) => {
  const dir = resolveDir(dirOverride)
  return dir ? readEntries(fileFor(dir, chatId)).filter((entry) => Date.parse(entry.at || '') >= sinceMs) : []
}

// 跨所有会话读（日报「分身今天以你的名义发了什么」，lib/lark-twin-daily，aven 11-28）：目录下一个会话一个文件，全读出来按时间筛，旧 → 新。
// as 传 'user' 只要分身用负责人账号发的那些。纯读；发件簿只留 7 天（他账号发的留 TWIN_SENT_KEEP_MS），再早的读不到。
export const listOutboxAll = ({ sinceMs = 0, untilMs = Infinity, as = null, dir: dirOverride = null } = {}) => {
  const dir = resolveDir(dirOverride)
  if (!dir || !existsSync(dir)) return []
  const at = (entry) => Date.parse(entry.at || '')
  return readdirSync(dir).filter((name) => name.endsWith('.jsonl')).flatMap((name) => readEntries(join(dir, name)))
    .filter((entry) => at(entry) >= sinceMs && at(entry) < untilMs && (!as || entry.as === as))
    .sort((a, b) => at(a) - at(b))
}

// 这条消息是不是我们自己发出去的（发件簿里记着它的 message_id）：入口据此把 bot 自己的话挡在外面，不管当时用的是哪个身份
//（aven 11-21：分身走到用他的账号发之后，「他账号发的」≠「他本人说的」——权限只认他本人，bot 替他说的话不能变成给 bot 自己的指令）。
// 只看这个会话最近 7 天（发件簿本来就按会话存、定期清）。
export const SENT_LOOKBACK_MS = 7 * 24 * 60 * 60_000
export const isOwnSentMessage = ({ chatId, messageId, now = Date.now(), dir = null } = {}) =>
  Boolean(chatId && messageId) && listOutbox({ chatId, sinceMs: now - SENT_LOOKBACK_MS, dir }).some((entry) => entry.messageId === messageId)

// 这条是不是分身用负责人账号发出去的（不是他本人说的）——只在这里判（11-29 复查收口：原来出口、入口、催办、代答、私聊观察账各写一份，
// 有的只看发件簿、有的只看标记、有的两样都要，上下文里分身说过的话还被当成他本人说的）。只看结构：发送人是负责人（principal：config.notifyOpenId），
// 且发件簿里记着这条（文件 / 截图带不了标记，只能靠它）或结尾带分身标记（发件簿还没来得及记上、推送先到的那一瞬，去向表 carriesTwinTag）。
// isOwn 可注入（一批消息先把发件簿读成一个集合再判，见 ownSentLookup）。
export const isTwinSent = ({ chatId, messageId, senderId, text = '', principal = null, now = Date.now(), isOwn = isOwnSentMessage }) =>
  Boolean(principal) && senderId === principal && (isOwn({ chatId, messageId, now }) || carriesTwinTag(text))
// 一个会话的发件簿读一次、按 message_id 查（判一批上下文行时用，不必每行读一遍文件）。
export const ownSentLookup = ({ chatId, now = Date.now(), dir = null } = {}) => {
  let ids = null
  return ({ messageId }) => {
    ids ||= new Set(chatId ? listOutbox({ chatId, sinceMs: now - SENT_LOOKBACK_MS, dir }).map((entry) => entry.messageId).filter(Boolean) : [])
    return Boolean(messageId) && ids.has(messageId)
  }
}
