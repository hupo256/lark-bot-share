/**
 * 停机那段后台补（aven 11-23，docs/plan/plan-context-2026-11-23.md A1 第 4 项）：网关重启的十几秒、合盖 / 掉线那段长连接收不到消息，
 * 镜像里就缺这几条正文。以前等到有人 @ 了、取上下文发现缺才补（那一下就慢）；现在长连接一连上就在后台把缺的补齐，下一条消息来时已经在本机。
 *
 * 补什么由覆盖记录定（lib/lark-msg-mirror-coverage），不靠谁传「断了多久」：近 LOOKBACK 里某个会话 / 话题还有没覆盖的时段，就把这段
 *（最早的没覆盖起点 → 现在）用进程内接口列一遍名单，缺正文的那几条补一次（lib/lark-msg-mirror-fill），补全了记一段 patch。幂等：补过的不会再补。
 *   · 会话：镜像里近 7 天有文件的群 / 私聊会话（oc_）；一个会话最多翻 CHAT_PAGES 页，没翻完只记到最老那条。
 *   · 话题：镜像里近 24 小时有动静的话题，最近的在前、最多 MAX_THREADS 个（列话题不能按时间筛，一个话题一次调用；更冷的话题真被 @ 到时
 *     取上下文那一下「缺哪条补哪条」兜住）。会话名单里新冒出来的话题首条也算。
 * 不挡启动、不挡收消息：长连接连上后等 SETTLE_MS 再跑，同时最多 CONCURRENCY 个请求（进程内接口另有总闸 10），全程异步；
 * 接口失败按 RETRY_DELAYS_MS 重试几次，只记日志。只读接口 + 写本机镜像，不建任务、不发消息（漏掉的 @ 由 lib/lark-wake-catchup 送进 ingest）。
 */

import { readdirSync } from 'node:fs'

import { toEpochMs } from './lark-message.mjs'
import { localDayKey, mirrorLookup, readMirrorChat } from './lark-msg-mirror.mjs'
import { chatPatchKey, noteMirrorPatch, readCoverage, threadPatchKey, uncoveredSpans } from './lark-msg-mirror-coverage.mjs'
import { FILL_MAX_IDS, fillMirrorBodies, freshMirrorRecord, needsMirrorBody } from './lark-msg-mirror-fill.mjs'
import { openApi as defaultOpenApi } from './lark-openapi.mjs'

export const BACKFILL = Object.freeze({
  lookbackMs: 24 * 3600_000,
  chatActiveMs: 7 * 24 * 3600_000,
  threadActiveMs: 24 * 3600_000,
  maxThreads: 40,
  chatPages: 4,
  threadPages: 2,
  concurrency: 3,
  settleMs: 5_000,
  retryDelaysMs: [60_000, 5 * 60_000, 15 * 60_000],
})
const DAY_MS = 24 * 3600_000

// 镜像目录里近 chatActiveMs 有文件的会话（只要 oc_：bot 按 open_id 直发的那几个目录不是能列消息的会话）。
export const activeMirrorChats = ({ dir, now = Date.now(), activeMs = BACKFILL.chatActiveMs, readdir = readdirSync } = {}) => {
  if (!dir) return []
  const oldest = `${localDayKey(now - activeMs)}.jsonl`
  const list = (path) => { try { return readdir(path) } catch { return [] } }
  return list(dir).filter((name) => name.startsWith('oc_') && list(`${dir}/${name}`).some((file) => file.endsWith('.jsonl') && file >= oldest))
}

// 一条话题里的镜像行能不能说出首条是谁：接口拉回来、标着话题首条的那条（tpos = -1）；长连接来的回复带 root_id。
// 我们自己发的不算数（它的 root_id 是发送那一刻按锚点猜的，锚点是接口拉回来的回复时会猜成那条回复）。
export const threadRootHint = (row) => (row?.src === 'own' ? null : row?.tpos === -1 ? row.id : row?.src === 'event' ? row.root_id || null : null)

// 一个会话镜像里近 activeMs 有动静的话题：[{ threadId, rootId | null, lastAt }]，最近的在前。纯函数（吃镜像行）。
export const activeThreadsOf = (rows = [], { now = Date.now(), activeMs = BACKFILL.threadActiveMs } = {}) => {
  const threads = new Map()
  for (const row of rows) {
    if (!row?.thread_id) continue
    const entry = threads.get(row.thread_id) || { threadId: row.thread_id, rootId: null, lastAt: 0 }
    entry.lastAt = Math.max(entry.lastAt, row.ct || 0)
    entry.rootId ||= threadRootHint(row)
    threads.set(row.thread_id, entry)
  }
  return [...threads.values()].filter((entry) => now - entry.lastAt <= activeMs).sort((a, b) => b.lastAt - a.lastAt)
}

// 这一路近 lookbackMs 里还没覆盖的包络 [最早的没覆盖起点, 现在]；都覆盖了 = null。纯函数。
export const backfillWindow = ({ state, key, now = Date.now(), lookbackMs = BACKFILL.lookbackMs }) => {
  const spans = uncoveredSpans({ from: now - lookbackMs, to: now, online: state.online, gaps: state.gaps, patches: state.patches?.[key] || [], now })
  return spans.length ? [spans[0][0], now] : null
}

const pool = async (jobs, size) => {
  const queue = [...jobs]
  const results = []
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
    while (queue.length) {
      results.push(await queue.shift()())
      await new Promise((resolve) => setImmediate(resolve)) // 让收消息先走
    }
  }))
  return results
}
const PERMISSION_RE = /code=(?:230002|230006|230013|230027|99991672)\b/

/**
 * 跑一轮。返回 { chats, threads, listed, filled, patched, failed, skipped }。deps 都可注入（单测不起真接口）。
 */
export const runMirrorBackfill = async ({ dir, api = defaultOpenApi, now = Date.now(), limits = BACKFILL, fill = fillMirrorBodies, log = console.log, roots = new Map() } = {}) => {
  const stats = { chats: 0, threads: 0, listed: 0, filled: 0, patched: 0, failed: 0, skipped: 0 }
  if (!dir || !api?.enabled?.()) return stats
  const state = readCoverage({ dir })
  const failures = []
  // 缺正文的补齐（每批 FILL_MAX_IDS 条，一批一个 lark-cli）；有补不回来的返回 false。
  const fillAll = async ({ chatId, items }) => {
    const fresh = freshMirrorRecord(mirrorLookup({ chatId, dir, now }))
    const missing = items.filter((item) => needsMirrorBody(item) && !fresh(item))
    for (let index = 0; index < missing.length; index += FILL_MAX_IDS) {
      const batch = missing.slice(index, index + FILL_MAX_IDS)
      const got = await fill({ items: batch, chatId, dir, now })
      stats.filled += got.size
      if (batch.some((item) => !got.has(item.message_id))) return false
    }
    return true
  }
  const fail = (what, reason) => {
    if (PERMISSION_RE.test(String(reason || ''))) return void (stats.skipped += 1) // bot 不在 / 没权限：重试也不会好
    stats.failed += 1
    failures.push(`${what}：${String(reason || '?').slice(0, 80)}`)
  }

  const chatIds = activeMirrorChats({ dir, now, activeMs: limits.chatActiveMs })
  const threadTargets = new Map() // threadId → { chatId, threadId, rootId }
  for (const chatId of chatIds) {
    const rows = readMirrorChat({ chatId, beforeMs: now + 1, dir, keepDays: Math.ceil(limits.threadActiveMs / DAY_MS) })
    for (const thread of activeThreadsOf(rows, { now, activeMs: limits.threadActiveMs })) threadTargets.set(thread.threadId, { chatId, ...thread })
  }

  const chatJob = (chatId) => async () => {
    const key = chatPatchKey(chatId)
    const window = backfillWindow({ state, key, now, lookbackMs: limits.lookbackMs })
    if (!window) return
    stats.chats += 1
    const [from, to] = window
    const items = []
    let pageToken = null
    let complete = false
    for (let page = 0; page < limits.chatPages; page += 1) {
      const got = await api.listMessages({ container: 'chat', containerId: chatId, startMs: from, endMs: to, pageToken })
      if (!got.ok) return fail(`会话 ${chatId}`, got.reason)
      items.push(...got.items)
      if (!got.hasMore || !got.pageToken) { complete = true; break }
      pageToken = got.pageToken
    }
    stats.listed += items.length
    // 这段时间里新冒出来的话题首条：它的回复不在会话名单里，另按话题补。
    for (const item of items) if (item.thread_id && !threadTargets.has(item.thread_id)) threadTargets.set(item.thread_id, { chatId, threadId: item.thread_id, rootId: item.root_id || item.message_id, lastAt: toEpochMs(item.create_time) || now })
    if (!(await fillAll({ chatId, items }))) return fail(`会话 ${chatId}`, '有正文没补回来')
    const patchFrom = complete ? from : toEpochMs(items.at(-1)?.create_time)
    if (Number.isFinite(patchFrom) && noteMirrorPatch({ dir, key, from: patchFrom, to, now })) stats.patched += 1
  }
  // roots：话题 id → 首条 id，列过一次就记着（调度器跨轮留着）。镜像里接口拉回来的话题回复不带 root_id，只凭镜像常常认不出首条，
  // 认不出就按「这个话题没补过」算窗口，同一个进程里每轮都会白列一遍。
  const threadJob = ({ chatId, threadId, rootId: seenRoot }) => async () => {
    const knownRoot = seenRoot || roots.get(threadId) || null
    const window = backfillWindow({ state, key: knownRoot ? threadPatchKey(chatId, knownRoot) : '', now, lookbackMs: limits.lookbackMs })
    if (!window) return
    stats.threads += 1
    const [from, to] = window
    const items = []
    let pageToken = null
    let reached = false // 列到比 from 更早的 / 列到头了
    let exhausted = false // 列到头了：最老那条就是首条
    for (let page = 0; page < limits.threadPages; page += 1) {
      const got = await api.listMessages({ container: 'thread', containerId: threadId, pageToken })
      if (!got.ok) return fail(`话题 ${threadId}`, got.reason)
      items.push(...got.items)
      const oldest = toEpochMs(got.items.at(-1)?.create_time)
      exhausted = !got.hasMore || !got.pageToken
      if (exhausted || (oldest && oldest < from)) { reached = true; break }
      pageToken = got.pageToken
    }
    const inWindow = items.filter((item) => (toEpochMs(item.create_time) || 0) >= from)
    stats.listed += inWindow.length
    if (!(await fillAll({ chatId, items: inWindow }))) return fail(`话题 ${threadId}`, '有正文没补回来')
    const rootId = knownRoot || items.find((item) => item.root_id)?.root_id || (exhausted ? items.at(-1)?.message_id : null) || null
    if (rootId) roots.set(threadId, rootId)
    const patchFrom = reached ? from : toEpochMs(items.at(-1)?.create_time)
    if (rootId && Number.isFinite(patchFrom) && noteMirrorPatch({ dir, key: threadPatchKey(chatId, rootId), from: patchFrom, to, now })) stats.patched += 1
  }

  await pool(chatIds.map(chatJob), limits.concurrency)
  const threads = [...threadTargets.values()].sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0)).slice(0, limits.maxThreads)
  await pool(threads.map(threadJob), limits.concurrency)
  if (failures.length) log(`[lark-gateway] 镜像补缺：${stats.failed} 路没补上（稍后重试）：${failures.slice(0, 3).join('；')}`)
  return stats
}

/**
 * 调度：schedule() 之后等一会儿跑一轮；跑的时候又被叫到就接着再跑一轮；有没补上的按 retryDelaysMs 重试，补上了重试次数清零。
 * 定时器都 unref，不拖住进程退出。
 */
export const createMirrorBackfill = ({ dir, run = runMirrorBackfill, limits = BACKFILL, log = console.log, setTimer = setTimeout, clearTimer = clearTimeout, ...deps } = {}) => {
  const roots = new Map()
  let timer = null
  let running = false
  let again = false
  let attempt = 0
  const arm = (delayMs) => {
    if (timer) clearTimer(timer)
    timer = setTimer(() => { timer = null; tick().catch(() => {}) }, delayMs)
    timer?.unref?.()
  }
  const tick = async () => {
    if (running) return void (again = true)
    running = true
    const started = Date.now()
    try {
      const stats = await run({ dir, limits, log, roots, ...deps })
      if (stats.chats || stats.threads) log(`[lark-gateway] 镜像补缺：查了 ${stats.chats} 个会话、${stats.threads} 个话题的没覆盖时段，名单 ${stats.listed} 条，补正文 ${stats.filled} 条，记 ${stats.patched} 段已覆盖${stats.skipped ? `，${stats.skipped} 路没权限跳过` : ''}${stats.failed ? `，${stats.failed} 路没补上` : ''}（${Date.now() - started}ms）`)
      if (stats.failed && attempt < limits.retryDelaysMs.length) arm(limits.retryDelaysMs[attempt++])
      else if (!stats.failed) attempt = 0
      return stats
    } catch (error) {
      log(`[lark-gateway] 镜像补缺出错（忽略）：${String(error?.message || error).slice(0, 160)}`)
      return null
    } finally {
      running = false
      if (again) { again = false; arm(limits.settleMs) }
    }
  }
  return {
    schedule: (delayMs = limits.settleMs) => { if (dir) { attempt = 0; arm(delayMs) } },
    tick,
    stop: () => { if (timer) clearTimer(timer); timer = null },
  }
}

// 开盖补拉发现睡过（lib/lark-wake-catchup onGap）：记完这段收不到，过一会儿也补一轮（网络刚恢复，晚一点再跑；长连接重连上时还会再叫一次）。
export const GAP_BACKFILL_DELAY_MS = 30_000
export const withBackfillOnGap = (hooks = {}, backfill, delayMs = GAP_BACKFILL_DELAY_MS) => ({
  ...hooks,
  onGap: (gap) => {
    hooks.onGap?.(gap)
    backfill?.schedule?.(delayMs)
  },
})
