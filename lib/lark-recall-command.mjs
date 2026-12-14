/**
 * 负责人私信说撤回（aven 11-30「私信说撤就撤」）：撤不撤由模型读一次（解读字段 command.kind=recall，lib/lark-classify-prompt），
 * 撤哪几条这里只凭结构定，不读他的原话；真撤交出口 recallSent（只撤发件簿里记着的、用当初发它的身份撤，撤回记号记进发件簿）。
 *   · 权限：授权表 recall_sent（只负责人、只私信）。群里 @bot 说的不撤，私信他一句。
 *   · 他引用了某条（私信里的 replyToDirect；私聊指示记在 privateOrigin.replyToDirect）：
 *       那条本身就是发进群 / 话题 / 别人私聊的 → 撤它；
 *       是私信他的（回执 / 转述 / 分身草稿 / 「发了。」）→ 映射到它说的那次发送：条目上记的 about（说的是哪几条）> 分身草稿私信放行出去的那条
 *      （旁观事件 drafted.noteId（12-06 前叫 messageId）→ released.messageId）> 条目的 taskId（那张单最近一次发出去的）；映射不到回他认不出、不撤；
 *       发件簿里没有的（他自己的话、别人的消息）→ 认不出、不撤。
 *   · 没引用：他这句之前 24 小时内最近的一次发送。
 *   「一次发送」= 同一张单（taskId；幂等键里带代次的还要同代次）在最近那条之前 60 秒内发的几条，比如对接档的文件 + 话题里 @ 后端那句；没 taskId 的就那一条。
 *   只算真发出去的（有 message_id、没被出口闸拦下）、发进群 / 话题 / 别人私聊的，以及 bug 表评论（aven 12-01「私信说撤也要能撤表评论」）；私信他本人的不算。
 *   bug 表评论（BUG_COMMENT_PHASES）和 IM 消息同一套挑法；发件簿里 message_id 记的是 reply_id、comment 记评论 id，
 *   记录下新发的评论和评论楼里的回话都按「评论 id + reply_id」撤（recallSent → drive +delete-reply，bot 身份）；没记全 id 的不撤、不猜。
 *   评论删除没有飞书 24 小时撤回时限，挑「最近一次」仍只看 24 小时内的。
 * 回他一句（出口 sendPrincipalNote，kind=recall）：撤了：<前 30 字 / [文件] 名>；没撤成的带原因（超 24 小时、飞书报错原文）。
 */

import { recallSent, sendPrincipalNote } from './lark-group-exit.mjs'
import { canTrigger } from './lark-grants.mjs'
import { BUG_COMMENT_PHASES, isOwnDmTask, principalChatOf } from './lark-outbound-routes.mjs'
import { SENT_LOOKBACK_MS, listOutboxAll } from './lark-outbox.mjs'
import { readShadowEvents, reduceShadow, stateOfNote } from './lark-twin-shadow-state.mjs'
import { atTagsToNames } from './lark-human-text.mjs'

export const RECALL_WINDOW_MS = 24 * 60 * 60_000
export const SEND_BURST_MS = 60_000
const PREVIEW_MAX = 30

const at = (entry) => Date.parse(entry?.at || '')

// 幂等键里的代次（出口 replyKeyFor：`<taskId>-e<代次>-<短码>`）；不是这个形状的（私信、文件键…）返回 null，不拿它分组。
export const epochOfEntry = (entry) => {
  const head = entry?.taskId ? `${entry.taskId}-e` : null
  const key = String(entry?.key || '')
  if (!head || !key.startsWith(head)) return null
  const match = /^(\d+)-/.exec(key.slice(head.length))
  return match ? Number(match[1]) : null
}

// 真发出去、发给别人的：有 message_id、没被闸拦下、不在他私信里（principalChats：他的 open_id 与他和 bot 的私信会话）。
// bug 表评论（BUG_COMMENT_PHASES，12-01 收进出口）也算：message_id 是 reply_id，没记到 reply_id 的自然不算（不猜）。
export const isOutwardSend = (entry, principalChats = new Set()) => Boolean(entry?.messageId) && !entry.gated && !principalChats.has(entry.chatId)
// 飞书 IM 消息 24 小时后撤不回；bug 表评论（删回复）没有这个时限。
const pastRecallLimit = (entry, now) => !BUG_COMMENT_PHASES.has(entry?.phase) && now - at(entry) > RECALL_WINDOW_MS

// latest 所在的那一次发送（旧 → 新）。sent 只含发给别人的条目。
export const sendBurstOf = ({ latest, sent = [] }) => {
  if (!latest?.taskId) return latest ? [latest] : []
  const epoch = epochOfEntry(latest)
  return sent.filter((entry) => {
    if (entry.taskId !== latest.taskId) return false
    const other = epochOfEntry(entry)
    if (epoch !== null && other !== null && other !== epoch) return false
    const gap = at(latest) - at(entry)
    return gap >= 0 && gap <= SEND_BURST_MS
  }).sort((a, b) => at(a) - at(b))
}

const latestOf = (list) => list.reduce((best, entry) => (!best || at(entry) >= at(best) ? entry : best), null)

// 撤哪几条（纯函数）：entries = 发件簿 7 天内全部条目；quotedId = 他引用的那条；untilMs = 他这句发出的时刻（之后才发的不算）；
// twinStates = 分身旁观事件 reduceShadow 的结果。返回 { targets, via, reason }：reason 有值就是不撤（none_recent / unmapped / draft_unsent）。
export const pickRecallTargets = ({ entries = [], quotedId = null, principalChats = new Set(), untilMs = Date.now(), twinStates = new Map() }) => {
  const sent = entries.filter((entry) => isOutwardSend(entry, principalChats))
  const before = sent.filter((entry) => at(entry) <= untilMs)
  const burst = (latest) => sendBurstOf({ latest, sent: before })
  if (!quotedId) {
    // 撤过的先不算「最近一次」：连说两次撤，第二次撤的是再往前那次；窗口里只剩撤过的才回「之前已经撤了」。
    const inWindow = before.filter((entry) => untilMs - at(entry) <= RECALL_WINDOW_MS)
    const latest = latestOf(inWindow.filter((entry) => !entry.recalled)) || latestOf(inWindow)
    return latest ? { targets: burst(latest), via: 'latest', reason: null } : { targets: [], via: 'latest', reason: 'none_recent' }
  }
  const quoted = entries.find((entry) => entry.messageId === quotedId) || null
  if (quoted && isOutwardSend(quoted, principalChats)) return { targets: [quoted], via: 'quoted', reason: null }
  const found = (targets, via, reason = 'unmapped') => (targets.length ? { targets, via, reason: null } : { targets: [], via, reason })
  if (quoted?.about?.length) return found(quoted.about.map((id) => sent.find((entry) => entry.messageId === id)).filter(Boolean), 'about')
  const draft = stateOfNote(twinStates, quotedId)
  if (draft) return found(draft.released?.messageId ? sent.filter((entry) => entry.messageId === draft.released.messageId) : [], 'twin_draft', draft.released ? 'unmapped' : 'draft_unsent')
  if (quoted?.taskId) {
    const latest = latestOf(before.filter((entry) => entry.taskId === quoted.taskId))
    return found(latest ? burst(latest) : [], 'task')
  }
  return { targets: [], via: quoted ? 'quoted' : 'unknown', reason: 'unmapped' }
}

// 回话里那条的样子：文件 / 图片记的就是「[文件] 名」，原样；文字去掉 @ 标签的壳、压空白，取前 30 字。
export const previewOf = (entry) => {
  const text = atTagsToNames(entry?.text).replace(/\s+/g, ' ').trim()
  if (/^\[(?:文件|图片)\]/.test(text)) return text.slice(0, 80)
  if (!text) return '（空）'
  return text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX)}…` : text
}

const NO_TARGET_TEXT = {
  none_recent: '24 小时内没有发到群里、别人那边或 bug 表评论里的话，没什么可撤。',
  unmapped: '认不出你引用的那条对应哪次发送，没撤。',
  draft_unsent: '那条草稿没发出去过，没什么可撤。',
}
export const RECALL_DM_ONLY_TEXT = '撤回只认私信里说的，群里那句没动。'

// results：每条 { entry, ok, repeated, reason }。
export const recallNoteText = ({ reason = null, results = [] }) => {
  if (reason) return NO_TARGET_TEXT[reason] || NO_TARGET_TEXT.unmapped
  const list = (rows) => rows.map((row) => previewOf(row.entry)).join('；')
  const done = results.filter((row) => row.ok && !row.repeated)
  const before = results.filter((row) => row.ok && row.repeated)
  const failed = results.filter((row) => !row.ok)
  return [
    done.length ? `撤了：${list(done)}` : '',
    before.length ? `之前已经撤了：${list(before)}` : '',
    ...failed.map((row) => `没撤成：${previewOf(row.entry)}（${String(row.reason || '撤回失败').replace(/\s+/g, ' ').slice(0, 80)}）`),
  ].filter(Boolean).join('\n')
}

// 落地（lib/lark-intake-commands applyPrincipalCommand 调）。deps 可注入（测试）：listOutboxAll / readShadowEvents / recallSent / sendPrincipalNote。
export const applyRecallCommand = async ({ config = {}, store, task, now = Date.now(), log = () => {}, deps = {} }) => {
  const origin = task?.privateOrigin || null
  // 他和 bot 的私信：私聊指示（privateOrigin）或他自己私信 bot 发起的单；别的会话形态（群、分身代答的私聊）都不算私信。
  const inDm = Boolean(origin) || isOwnDmTask(task)
  const sender = origin?.senderOpenId || task?.operator || null
  const note = (text, about = []) => (deps.sendPrincipalNote || sendPrincipalNote)({ config, store, text, kind: 'recall', idempotencyKey: `${task.id}-rcl`.slice(0, 50), ...(about.length ? { about } : {}) })
  if (!canTrigger({ action: 'recall_sent', config, sender, chatType: inDm ? 'p2p' : task?.chatType || 'group' })) {
    if (task?.fromPrincipal === true) await note(RECALL_DM_ONLY_TEXT)
    log(`撤回：不是负责人私信里说的，没撤`)
    return { command: 'recall', recalled: [], refused: true }
  }
  const principalChats = new Set([principalChatOf(config), origin?.chatId, inDm && !origin ? task.chatId : null].filter(Boolean))
  const untilMs = Date.parse(task.messageCreatedAt || task.createdAt || '') || now
  const picked = pickRecallTargets({
    entries: (deps.listOutboxAll || listOutboxAll)({ sinceMs: now - SENT_LOOKBACK_MS }),
    quotedId: origin ? origin.replyToDirect || null : task.replyToDirect || null,
    principalChats,
    untilMs,
    twinStates: reduceShadow((deps.readShadowEvents || readShadowEvents)()),
  })
  if (picked.reason) {
    await note(recallNoteText({ reason: picked.reason }))
    log(`撤回：没撤（${picked.via} / ${picked.reason}）`)
    return { command: 'recall', recalled: [], reason: picked.reason }
  }
  const results = []
  for (const entry of picked.targets) {
    if (entry.recalled) results.push({ entry, ok: true, repeated: true })
    else if (pastRecallLimit(entry, now)) results.push({ entry, ok: false, reason: '超过 24 小时，飞书撤不回' })
    else results.push({ entry, ...(await (deps.recallSent || recallSent)({ messageId: entry.messageId, chatId: entry.chatId, now })) })
  }
  await note(recallNoteText({ results }), picked.targets.map((entry) => entry.messageId))
  const recalled = results.filter((row) => row.ok && !row.repeated).map((row) => row.entry.messageId)
  log(`撤回（${picked.via}）：撤了 ${recalled.length} 条${results.length > recalled.length ? `，${results.length - recalled.length} 条没撤 / 已撤过` : ''}：${picked.targets.map((entry) => entry.messageId).join('、')}`)
  return { command: 'recall', recalled }
}
