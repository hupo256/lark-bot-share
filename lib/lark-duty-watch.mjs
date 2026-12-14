/**
 * 线上 bug 群前端值班：窗口里群里人发的话收进分身观察账（aven 12-04，排班 / 窗口见 lib/lark-duty-roster）。
 * 这个群是外部群：应用进不去、没有推送，只能用他的身份按群搜（和外部群追问同一个搜索，lib/lark-twin-followup searchChatsSince）。
 * 不另开轮询：挂在 @aven 搜索那一轮里（lib/lark-twin-watch），节奏、限流退档同一份用户身份额度。
 * 收进来的每条记成观察账的一行（kind=asked，带 duty: { day, role }），之后判断 / 代答 / 草稿 / 建单都走分身原来那条路：
 *   判断那步按 duty 换一套值班规则（lib/lark-twin-prompts：只有 Web 前端的归他，别的 silent），判成去查 / 去改的送进入口建单，
 *   回话在外部群发不了、出口改投他私信让他复制过去（lib/lark-group-exit）。
 * 这里只按结构挑：人发的（不是机器人）、不是他本人、没撤回、在窗口里；是不是前端问题一律交给判断，不加词表。
 * 断点 runtime/lark-duty-state.json：{ roster: 排班结论缓存, cursors: { [值班日]: ISO } }，按值班日记游标，窗口刚开时从 10:00 补拉。
 */
import { existsSync, readFileSync } from 'node:fs'

import { writeJsonAtomic } from './lark-fs.mjs'
import { larkDutyStatePath } from './lark-paths.mjs'
import { resolveDuty } from './lark-duty-roster.mjs'
import { searchChatsSince } from './lark-twin-search.mjs'

// 搜索索引有延迟、时间只到分钟：每轮从游标往前多搜 10 分钟，按消息 id 去重（同 @aven 搜索）。
export const DUTY_OVERLAP_MS = 10 * 60_000
// 窗口刚开 / bot 晚起时要补拉 10:00 以来的：群里一天连回复几十到上百条，最多翻 6 页（300 条）。
export const DUTY_PAGE_LIMIT = 6
export const DUTY_ROLE = 'web'

export const readDutyState = (path = larkDutyStatePath) => {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) || {} : {}
  } catch {
    return {}
  }
}

// 一条按群搜回来的 → 观察账的一行；不该记的返回 null。字段和 @aven 搜索那份一致（lib/lark-twin-watch observationFromSearch），多一个 duty。
export const dutyObservation = ({ message, principal, window, foundAt = null, timeOf, role = DUTY_ROLE }) => {
  const sender = message?.sender || {}
  const atMs = timeOf(message?.create_time)
  if (!principal || !message?.message_id || !message.chat_id || !atMs || message.deleted) return null
  if (!['group', 'topic'].includes(message.chat_type) || (sender.sender_type && sender.sender_type !== 'user') || !sender.id || sender.id === principal) return null
  // 搜索的时间只到分钟：窗口头尾各放一分钟。
  if (atMs < window.startMs - 60_000 || atMs >= window.endMs) return null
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
    mentions: (message.mentions || []).filter((mention) => mention?.id).map((mention) => ({ id: mention.id, name: mention.name || null })),
    text: text.length > 1500 ? `${text.slice(0, 1500)}…` : text,
    chatName: message.chat_name || null,
    senderName: sender.name || null,
    link: message.message_app_link || null,
    source: 'search',
    duty: { day: window.day, role },
  }
}

/**
 * 一轮：不在班什么都不调（每天 10:05 读一次排班表定下来，结论在断点里，lib/lark-duty-roster）；在班就按群搜这个群从游标（第一次是 10:00）起人发的话。
 * 返回 { ok, open, records, reason?, limited? }：records 是新记的几行（调用方按消息 id 去重、落账，和 @aven 搜索那份合用一个 seen）。
 * deps：resolveDuty / search / readState / save（测试替身）。
 */
export const collectDutyMessages = async ({ config, now = Date.now(), timeOf, statePath = larkDutyStatePath, deps = {} }) => {
  const state = (deps.readState || readDutyState)(statePath)
  const duty = await (deps.resolveDuty || resolveDuty)({ config, now, cache: state.roster || null })
  const save = (patch) => (deps.save || writeJsonAtomic)(statePath, { ...(deps.readState || readDutyState)(statePath), ...patch })
  if (duty.cache && duty.cache !== state.roster) save({ roster: duty.cache })
  if (duty.reason) console.warn(`[lark-gateway] 前端值班：读排班表没成（${duty.reason}）${duty.cache?.decided ? '' : '，5 分钟后再试'}`)
  if (!duty.open) return { ok: true, open: false, records: [] }
  const { window, settings } = duty
  const cursorMs = Date.parse(state.cursors?.[window.day] || '') || null
  const startMs = Math.max(window.startMs - 60_000, cursorMs ? cursorMs - DUTY_OVERLAP_MS : window.startMs - 60_000)
  const found = await (deps.search || searchChatsSince)({ chatIds: [settings.chatId], startMs, pageLimit: DUTY_PAGE_LIMIT })
  if (!found.ok) return { ok: false, open: true, records: [], limited: found.limited, reason: found.reason }
  const foundAt = Date.now()
  const records = found.messages.map((message) => dutyObservation({ message, principal: config.notifyOpenId, window, foundAt, timeOf, role: settings.role || DUTY_ROLE })).filter(Boolean)
  // 游标只留最近几个值班日（一天一个键）。
  const cursors = Object.fromEntries(Object.entries({ ...(deps.readState || readDutyState)(statePath).cursors, [window.day]: new Date(now).toISOString() }).sort(([a], [b]) => (a < b ? 1 : -1)).slice(0, 7))
  save({ cursors })
  return { ok: true, open: true, window, records }
}
