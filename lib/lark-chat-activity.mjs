/**
 * 群活跃记账（aven 11-02 起）：每个群最后一次有人 @bot / 回复 bot、或 bot 在群里回任务的时刻，最后一次直接 @负责人的时刻，
 * 以及每天巡检从本地消息镜像抄来的「最后有消息那天」。自动退群（lib/lark-chat-retention.mjs）每天按它判群死没死（12-08 口径）。
 *
 * 文件 runtime/lark-chat-activity-state.json（名字以 -state.json 结尾：每条消息都在变，不能算进源码版本哈希）：
 *   { startedAt, quietSince?, lastRunDate?, chatCount?, scopeNotifiedFor?, chats: { [chatId]: { lastActiveAt?, lastMessageDay?, keep?, listen?, lastPrincipalMentionAt? } } }
 * quietSince：12-08 新口径第一次跑的时刻，什么都没记过的群从这里起算；chatCount：上次巡检时 bot 在多少个群（体检看量用）。
 * listen = { since, by }：听群（aven 11-23，lib/lark-twin-listen）——我们把应用拉进去只听不说的群，拉的时候记这一笔；
 * lastPrincipalMentionAt：群里最后一次有人直接 @负责人（@所有人不算）的时刻。
 * gateway 和 worker 都会写（worker 也走群消息出口），所以每次都现读现写、不在内存缓存；写失败只打日志，绝不抛给调用方。
 * node --test 里没指定 LARK_RUNTIME_DIR 就不落盘（不往真运行态写假群 id）。
 */

import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { larkRuntimeDir } from './lark-paths.mjs'
import { writeFileAtomic } from './lark-fs.mjs'

export const CHAT_ACTIVITY_FILE = 'lark-chat-activity-state.json'

const defaultPath = () => (process.env.NODE_TEST_CONTEXT && !process.env.LARK_RUNTIME_DIR ? null : join(larkRuntimeDir, CHAT_ACTIVITY_FILE))

const normalize = (state) => ({ ...state, chats: state?.chats && typeof state.chats === 'object' && !Array.isArray(state.chats) ? state.chats : {} })

// 文件读写（可注入：单测用内存版）。没有 / 读坏了 / 不落盘都当空表（时钟重新起算，只会退得更晚）；写是先写 .tmp 再改名。
export const fileActivityIo = (path = defaultPath()) => ({
  read: () => {
    try {
      return normalize(JSON.parse(readFileSync(path, 'utf8')))
    } catch {
      return normalize({})
    }
  },
  write: (state) => {
    if (!path) return
    mkdirSync(dirname(path), { recursive: true })
    writeFileAtomic(path, JSON.stringify(state, null, 2))
  },
})

// 现读 → 改 → 写。mutate 返回 false 表示没改、不写。
export const updateActivity = (mutate, io = fileActivityIo()) => {
  const state = io.read()
  if (mutate(state) === false) return state
  io.write(state)
  return state
}

// 时钟从功能第一次跑时开始（不回填历史）。
export const ensureStarted = (state, now) => {
  if (!state.startedAt) state.startedAt = new Date(now).toISOString()
  return state
}

// 群里有人直接 @负责人（@所有人不算，调用方按观察账的口径给）：记一笔。绝不抛错。
export const recordPrincipalMention = ({ chatId, chatType, now = Date.now(), io } = {}) => {
  if (chatType === 'p2p' || !String(chatId || '').startsWith('oc_')) return false
  try {
    updateActivity((state) => {
      ensureStarted(state, now)
      state.chats[chatId] = { ...state.chats[chatId], lastPrincipalMentionAt: new Date(now).toISOString() }
    }, io || fileActivityIo())
    return true
  } catch (error) {
    console.warn(`[lark-gateway] 群里 @负责人 记账失败（${chatId}）：${String(error?.message || error).slice(0, 120)}`)
    return false
  }
}

// 听群的那一笔：拉应用进群之前记（进群事件到的时候要已经认得出），没拉进去就撤。by = auto（自动拉的）/ manual（手动拉的）。
export const markListenChat = ({ chatId, by = 'auto', now = Date.now(), io } = {}) => {
  if (!String(chatId || '').startsWith('oc_')) return false
  updateActivity((state) => {
    ensureStarted(state, now)
    state.chats[chatId] = { ...state.chats[chatId], listen: { since: new Date(now).toISOString(), by } }
  }, io || fileActivityIo())
  return true
}
export const unmarkListenChat = ({ chatId, io } = {}) => {
  updateActivity((state) => {
    if (!state.chats[chatId]?.listen) return false
    const { listen: _listen, ...entry } = state.chats[chatId]
    if (Object.keys(entry).length) state.chats[chatId] = entry
    else delete state.chats[chatId]
    return true
  }, io || fileActivityIo())
  return true
}
// 现在标着听群的群 id（读不到当没有）。
export const listenChatIds = (io = fileActivityIo()) => {
  try {
    return new Set(Object.entries(io.read().chats).filter(([, entry]) => entry?.listen).map(([chatId]) => chatId))
  } catch {
    return new Set()
  }
}

// 群里有人找 bot / bot 在群里回了任务：记一笔活跃。只记群（oc_ 且不是私聊）；绝不抛错。
export const recordChatActivity = ({ chatId, chatType, now = Date.now(), io } = {}) => {
  if (chatType === 'p2p' || !String(chatId || '').startsWith('oc_')) return false
  try {
    updateActivity((state) => {
      ensureStarted(state, now)
      state.chats[chatId] = { ...state.chats[chatId], lastActiveAt: new Date(now).toISOString() }
    }, io || fileActivityIo())
    return true
  } catch (error) {
    console.warn(`[lark-gateway] 群活跃记账失败（${chatId}）：${String(error?.message || error).slice(0, 120)}`)
    return false
  }
}

// 体检第 14 项（aven 12-08）：bot 留在多少个群、昨天推送了多少条。听群越拉越多时，量大到这里就提醒回头看退群口径 / 排除名单。
export const CHAT_LOAD_LIMITS = Object.freeze({ chats: 150, messagesPerDay: 20_000 })
export const chatLoadCheck = ({ chatCount = null, messagesYesterday = null, limits = CHAT_LOAD_LIMITS } = {}) => {
  if (!Number.isFinite(chatCount) && !Number.isFinite(messagesYesterday)) return null
  const parts = [Number.isFinite(chatCount) && `bot 在 ${chatCount} 个群`, Number.isFinite(messagesYesterday) && `昨天收了 ${messagesYesterday} 条群消息`].filter(Boolean).join('，')
  const over = (Number.isFinite(chatCount) && chatCount > limits.chats) || (Number.isFinite(messagesYesterday) && messagesYesterday > limits.messagesPerDay)
  return over
    ? { id: 'chat-load', level: 'warn', text: `${parts}，超过 ${limits.chats} 个群 / 每天 ${limits.messagesPerDay} 条的线`, action: '私信 bot「退群列表」看哪些群快到点；量大的群考虑加进 twin.listenExclude 或 chatRetention 调短 idleDays' }
    : { id: 'chat-load', level: 'ok', text: parts }
}
