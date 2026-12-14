/**
 * 按时提醒（aven 11-24 PR-02374：Lena 在话题里 @bot「北京时间下午6点再提醒我一次」，bot 回「定时提醒 bot 这边做不了」）。
 * 谁要都行：分类器读出 remind { at, who, text }（lib/lark-ai-result），这里落盘排上，gateway 每分钟盘一次，到点在原消息的话题里
 * @ 被提醒的人说 text。落盘在 runtime/lark-reminders.json，重启不丢；到点前被提醒的人已经在这一串里回过话就不再提醒。
 * 只排 7 天内、至少 1 分钟以后的；排不上的由调用方换一句如实的回话（不答应了却不提醒）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeJsonAtomic } from './lark-fs.mjs'
import { sendReply } from './lark-group-exit.mjs'
import { mirrorDir, readMirrorChat } from './lark-msg-mirror.mjs'
import { larkRuntimeDir } from './lark-paths.mjs'
import { mentionOf, resolvePerson } from './lark-people.mjs'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
export const REMIND_MIN_LEAD_MS = MINUTE
export const REMIND_MAX_LEAD_MS = 7 * DAY
// 过点超过这么久还没发出去（停机错过 / 发送一直失败）就放弃、留记录。
const GIVE_UP_AFTER_MS = 2 * 60 * MINUTE
// 发过 / 放弃的留 3 天备查。
const KEEP_DONE_MS = 3 * DAY
// 固定句（lark-outbound §6 说发群没有固定话术）：留着是因为前台写的那句已经答应了提醒、排程却没排上（过点 / 超 7 天），原句发出去就是许了做不到的事；
// 落地这一刻没有模型可再问，只能换成如实的一句。
export const REMIND_UNPLANNED_REPLY = '这个时间我排不上，换个 7 天内的时间跟我说下呢'

export const remindersPath = () => join(process.env.LARK_RUNTIME_DIR || larkRuntimeDir, 'lark-reminders.json')
export const loadReminders = ({ path = remindersPath() } = {}) => {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).reminders || [] : []
  } catch {
    return []
  }
}
const saveReminders = (reminders, { path = remindersPath() } = {}) => writeJsonAtomic(path, { reminders })

// 纯函数：这个时间能不能排（毫秒时间戳，不能排返回 null）。
export const plannableAt = ({ at, now }) => {
  const ms = Date.parse(String(at || ''))
  if (!Number.isFinite(ms)) return null
  return ms - now >= REMIND_MIN_LEAD_MS && ms - now <= REMIND_MAX_LEAD_MS ? ms : null
}

// 提醒回到哪条消息下：本条 @bot 的那条（它在话题里就回话题）。只存发消息要用的结构字段，不依赖任务库里那条还在不在。
const anchorOf = (task) => ({
  id: task.id,
  source: task.source || 'lark',
  chatId: task.chatId,
  chatType: task.chatType || 'group',
  operator: task.operator || null,
  messageId: task.messageId || task.id,
  replyTarget: task.replyTarget || (task.messageId ? { messageId: task.messageId, inThread: true } : null),
  threadRootId: task.threadRootId || null,
  project: task.project || null,
  topic: task.topic || null,
})

export const scheduleReminder = async ({ config = {}, task, remind, now = Date.now(), path = remindersPath(), deps = {} }) => {
  const atMs = plannableAt({ at: remind?.at, now })
  if (!atMs) return { ok: false, reason: `时间排不上：${remind?.at || '空'}` }
  if (!task?.chatId) return { ok: false, reason: '没有会话' }
  const person = remind.who ? await (deps.resolvePerson || resolvePerson)(remind.who, { task, config }) : null
  const openId = person?.openId || (remind.who ? null : task.operator)
  const reminders = loadReminders({ path }).filter((item) => item.id !== task.id)
  const entry = {
    id: task.id,
    at: new Date(atMs).toISOString(),
    setAt: new Date(now).toISOString(),
    openId: openId || null,
    who: openId ? null : remind.who || null,
    text: String(remind.text || '').trim().slice(0, 200),
    anchor: anchorOf(task),
    status: 'pending',
  }
  saveReminders([...reminders, entry], { path })
  return { ok: true, at: entry.at, openId: entry.openId }
}

// 被提醒的人在排上之后、到点之前，已经在这一串（同一话题 / 回的这条消息）里说过话：不用再提醒了。
export const answeredSince = ({ rows = [], reminder }) => {
  const { anchor, openId } = reminder
  if (!openId) return false
  const since = Date.parse(reminder.setAt)
  const threadId = String(anchor.threadRootId || '').startsWith('omt_') ? anchor.threadRootId : null
  return rows.some((row) => row.sid === openId && row.ct > since && (threadId ? row.thread_id === threadId : row.root_id === anchor.messageId || row.reply_to === anchor.messageId))
}

export const fireDueReminders = async ({ config = {}, store = null, now = Date.now(), path = remindersPath(), deps = {} }) => {
  const reminders = loadReminders({ path })
  if (!reminders.length) return []
  const fired = []
  let changed = false
  for (const reminder of reminders) {
    if (reminder.status !== 'pending' || Date.parse(reminder.at) > now) continue
    changed = true
    // 停机 / 合盖错过太久的不补发（「6 点了」晚上十点才到没意义），留记录。
    if (now - Date.parse(reminder.at) > GIVE_UP_AFTER_MS) {
      reminder.status = 'missed'
      reminder.doneAt = new Date(now).toISOString()
      console.warn(`[lark-gateway] 按时提醒 ${reminder.id}：已过点超 2 小时（${reminder.at}），不补发`)
      continue
    }
    const dir = deps.mirrorDir === undefined ? mirrorDir() : deps.mirrorDir
    const rows = dir ? (deps.readMirrorChat || readMirrorChat)({ chatId: reminder.anchor.chatId, beforeMs: now + 1, dir, keepDays: 8 }) : []
    if (answeredSince({ rows, reminder })) {
      reminder.status = 'skipped_answered'
      reminder.doneAt = new Date(now).toISOString()
      console.log(`[lark-gateway] 按时提醒 ${reminder.id}：对方到点前已在这一串回过话，不再提醒`)
      continue
    }
    const mention = reminder.openId ? mentionOf(reminder.openId, { task: reminder.anchor, config, allowPrincipal: true }) : null
    const text = mention || !reminder.who ? reminder.text : `@${reminder.who} ${reminder.text}`
    const sent = await (deps.sendReply || sendReply)({
      config, store, task: reminder.anchor, phase: 'timed_reminder', text, mentions: mention ? [mention] : [],
      idempotencyKey: `tr-${reminder.id}`.slice(0, 50), voiced: true,
    })
    if (sent?.ok) {
      reminder.status = 'sent'
      reminder.doneAt = new Date(now).toISOString()
      reminder.messageId = sent.messageId || null
      fired.push(reminder.id)
    } else if (sent?.gated) {
      // 出口拦下（去向表不让发 / 同键发过）：重试也一样，收口。
      reminder.status = 'failed'
      reminder.doneAt = new Date(now).toISOString()
      reminder.reason = sent?.reason || 'gated'
    }
    console.log(`[lark-gateway] 按时提醒 ${reminder.id}：${sent?.ok ? 'ok' : sent?.reason || 'skipped'}`)
  }
  // 发送要等网络，期间入口可能又排了新的：存盘前重读，只把这一轮改过状态的盖回去，别丢掉新排的。
  const keyOf = (item) => `${item.id}@${item.setAt}`
  const touched = new Map(reminders.filter((item) => item.status !== 'pending').map((item) => [keyOf(item), item]))
  const latest = changed ? loadReminders({ path }).map((item) => touched.get(keyOf(item)) || item) : reminders
  const kept = latest.filter((item) => item.status === 'pending' || now - Date.parse(item.doneAt || item.at) <= KEEP_DONE_MS)
  if (changed || kept.length !== latest.length) saveReminders(kept, { path })
  return fired
}
