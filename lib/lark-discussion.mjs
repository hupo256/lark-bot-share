/**
 * 一段讨论（aven 12-08，docs/plan/plan-discussion-unit-2026-12-08.md）：资料包（模型会话）照旧 15 分钟一换，讨论的进度另存在这里——
 * 包每读完一次把模型记的 state 存到这段讨论上，下次有人在这段讨论里找 aven（@ 他 / 回分身那条）开新包时带进去，接得上前面欠着什么。
 *
 *   · 哪些消息属于同一段讨论只看结构：消息 id、话题 id、根消息、回的那条、追问接的那条（refs）；记录里攒着这段讨论见过的这些 id，
 *     新来的 refs 跟哪条记录有交集就是哪段。不认字。
 *   · 结不结看事（settleStep）：模型最近一次读完，没有在等 aven 的（topics.aven = asked / waiting_him、openToAven）、也没有分身欠的下文（owed），
 *     且之后安静满 2 小时 → 结；不管怎么读，安静满 24 小时也结，结的时候还欠着下文的私信负责人一次。结了之后又有人在里面找他，照样找回这条、带上进度。
 *     2 小时 = 分身日报「他又接话了」的窗口（lib/lark-twin-daily 信号 b）；24 小时 = 问有结论后安静多久结（lib/lark-parked-reminder）。
 *   · 文件：<目录>/<chatId>.json（{ 讨论 id → 记录 }），原子写；结了满 7 天的删掉。
 * 只读写本机文件，不调 lark-cli、不调模型；发私信由调用方（lib/lark-twin-watch）经出口发。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { writeJsonAtomic } from './lark-fs.mjs'
import { larkDiscussionsDir } from './lark-paths.mjs'

export const SETTLE_QUIET_MS = 2 * 3_600_000
export const SETTLE_MAX_QUIET_MS = 24 * 3_600_000
export const DISCUSSION_KEEP_MS = 7 * 24 * 3_600_000
const MAX_REFS = 300

const fileOf = (dir, chatId) => join(dir, `${chatId}.json`)
const readChat = ({ dir, chatId }) => {
  try {
    const value = existsSync(fileOf(dir, chatId)) ? JSON.parse(readFileSync(fileOf(dir, chatId), 'utf8')) : null
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}
const writeChat = ({ dir, chatId, records }) => {
  mkdirSync(dir, { recursive: true })
  writeJsonAtomic(fileOf(dir, chatId), records)
}
const cleanRefs = (refs = []) => [...new Set(refs.filter((ref) => typeof ref === 'string' && ref.trim()))]

// 包里一条消息 / 观察账一行 → 能把它挂到讨论上的那几个 id（只看结构）。
export const refsOfPackMessage = (message) => cleanRefs([message?.id, message?.rootId, message?.replyTo, message?.in && message.in !== 'main' ? message.in : null])
export const refsOfObservation = (record) => cleanRefs([record?.messageId, record?.replyTo, record?.thread, record?.root, record?.followUpOf])

// refs 落在哪段讨论（记录攒的 id 有交集）；多段都沾上取最近有动静的。纯函数。
export const findDiscussionIn = (records = {}, refs = []) => {
  const wanted = new Set(cleanRefs(refs))
  if (!wanted.size) return null
  return Object.values(records).filter((record) => (record.refs || []).some((ref) => wanted.has(ref)))
    .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))[0] || null
}

export const findDiscussion = ({ chatId, refs = [], dir = larkDiscussionsDir }) => (chatId ? findDiscussionIn(readChat({ dir, chatId }), refs) : null)

// 模型的 state（资料包输出，lib/lark-twin-pack-judge parsePackVerdict）→ 存进讨论的那份。openToAven 是包里的编号（m12），换了包就对不上：
// 调用方先换成「谁：说了什么」的文字传进来（openTexts）。
export const discussionStateOf = ({ state = {}, openTexts = [] }) => ({
  topics: Array.isArray(state.topics) ? state.topics : [],
  waitingAven: openTexts.filter(Boolean).slice(0, 10),
  owed: Array.isArray(state.owed) ? state.owed : [],
  note: state.note || '',
})

/** 存一次进度：refs 沾上的那段讨论（没有就新开一段），并进 refs、写 state、记最近动静；结了的重新打开。返回写进去的记录。 */
export const saveDiscussionState = ({ chatId, chatName = null, refs = [], state, activityAt, now = Date.now(), dir = larkDiscussionsDir }) => {
  if (!chatId) return null
  const records = readChat({ dir, chatId })
  const found = findDiscussionIn(records, refs)
  const id = found?.id || `ds_${cleanRefs(refs)[0] || now}`
  const prior = records[id] || { id, chatId, openedAt: now, refs: [] }
  const record = {
    ...prior,
    chatName: chatName || prior.chatName || null,
    refs: cleanRefs([...(prior.refs || []), ...refs]).slice(-MAX_REFS),
    state,
    stateAt: now,
    lastActivityAt: Math.max(prior.lastActivityAt || 0, Number(activityAt) || 0, 0) || now,
    status: 'open',
    settledAt: null,
    owedNotified: null,
  }
  records[id] = record
  writeChat({ dir, chatId, records })
  return record
}

const hasOpenWork = (state = {}) => (state.topics || []).some((topic) => ['asked', 'waiting_him'].includes(topic?.aven)) || (state.waitingAven || []).length > 0 || (state.owed || []).length > 0

/**
 * 该结的（纯函数）：返回 [{ id, reason: 'done' | 'quiet', owed: [...] }]。只看开着的。
 * done = 模型读下来没人在等他、没欠下文，且安静满 2 小时；quiet = 安静满 24 小时（还欠着的带 owed，调用方私信一次）。
 */
export const settleStep = ({ records = {}, now = Date.now(), quietMs = SETTLE_QUIET_MS, maxQuietMs = SETTLE_MAX_QUIET_MS }) => Object.values(records)
  .filter((record) => record?.status === 'open')
  .map((record) => {
    const quiet = now - (record.lastActivityAt || record.stateAt || 0)
    if (quiet >= maxQuietMs) return { id: record.id, reason: 'quiet', owed: record.state?.owed || [] }
    if (quiet >= quietMs && !hasOpenWork(record.state)) return { id: record.id, reason: 'done', owed: [] }
    return null
  })
  .filter(Boolean)

/**
 * 每个群过一遍：该结的结掉、结了满 7 天的删掉；返回要私信负责人的欠账 [{ chatId, chatName, id, refs, owed, about }]。
 * 写之前同一个文件现读一次，只改那几条的状态（读到写之间 worker 存了新进度的，stateAt 变了就不动它）。
 */
export const settleDiscussions = ({ now = Date.now(), dir = larkDiscussionsDir } = {}) => {
  if (!existsSync(dir)) return []
  const owedOut = []
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.json'))) {
    const chatId = name.slice(0, -5)
    const before = readChat({ dir, chatId })
    const steps = settleStep({ records: before, now })
    const expired = Object.values(before).filter((record) => record.status === 'settled' && now - (record.settledAt || 0) >= DISCUSSION_KEEP_MS).map((record) => record.id)
    if (!steps.length && !expired.length) continue
    const records = readChat({ dir, chatId })
    for (const step of steps) {
      const record = records[step.id]
      if (!record || record.stateAt !== before[step.id]?.stateAt) continue
      const owe = step.owed.length && !record.owedNotified
      records[step.id] = { ...record, status: 'settled', settledAt: now, settledHow: step.reason, ...(owe ? { owedNotified: now } : {}) }
      if (owe) owedOut.push({ chatId, chatName: record.chatName || null, id: record.id, refs: (record.refs || []).slice(-12), owed: step.owed, about: (record.state?.topics || []).map((topic) => topic.about).filter(Boolean)[0] || record.state?.note || '' })
    }
    for (const id of expired) delete records[id]
    writeChat({ dir, chatId, records })
  }
  return owedOut
}

// 给模型看的上一段进度（开新包的第一轮带上）。没有返回空串。
export const renderPriorDiscussion = (record) => {
  const state = record?.state
  if (!state) return ''
  const lines = []
  for (const topic of state.topics || []) if (topic?.about) lines.push(`- ${topic.about}${topic.between?.length ? `（${topic.between.join('、')}）` : ''}：${{ none: '跟 aven 无关', asked: '有人找他', waiting_him: '在等他', done: '已经回过 / 做过' }[topic.aven] || topic.aven}`)
  if ((state.waitingAven || []).length) lines.push(`- 那时还在等 aven 回应的：${state.waitingAven.join('；')}`)
  if ((state.owed || []).length) lines.push(`- 分身许过、还没给的下文：${state.owed.join('；')}`)
  if (state.note) lines.push(`- 备注：${state.note}`)
  return lines.join('\n')
}
