/**
 * 「见过的消息」账本（aven 11-19）：建过任务的消息 id，一行一条，留 7 天。
 *
 * 为什么：摄入去重原来只看任务库（store.has）。任务跑完 24h 就清，之后飞书迟到重推、开盖 / 重启补拉再把同一条消息送来，
 * 任务库里已经没有它，会被当新消息再建一单、再回一遍。账本比任务活得久，摄入先查它（lib/lark-ingest ingestLarkEvent）。
 * 只记建了任务的：没建任务的消息（没叫 bot、被白名单挡掉、瞬时失败丢掉的）不记，重推 / 补拉时照旧再走一遍。
 *
 * 文件 runtime/lark-seen-messages.jsonl（路径取自 lib/lark-paths）：{ id, at }。只有 gateway 写（摄入在 gateway），
 * 所以首次用到时读进内存、之后追加；每 6 小时把过期的清一次（整文件重写）。读写失败只打日志，绝不抛给摄入。
 * node --test 里没注入路径（参数 / LARK_SEEN_MESSAGES_PATH）就整个关掉：不落盘、也不在内存里记（同一进程里各测试的消息 id 会撞）。
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { larkSeenMessagesPath } from './lark-paths.mjs'
import { writeFileAtomic } from './lark-fs.mjs'

export const SEEN_KEEP_MS = 7 * 24 * 60 * 60_000
const COMPACT_EVERY_MS = 6 * 60 * 60_000

const resolvePath = (path) => {
  if (path) return path
  if (process.env.LARK_SEEN_MESSAGES_PATH) return process.env.LARK_SEEN_MESSAGES_PATH
  if (process.env.NODE_TEST_CONTEXT) return null
  return larkSeenMessagesPath
}

const warn = (what, error) => console.warn(`[lark-gateway] 「见过的消息」账本${what}失败（忽略）：${String(error?.message || error).slice(0, 160)}`)

/** 建一本账。path 不给按上面的口径定（测试里不给就是关的）；now 可注入。返回 { has(id), note(id) }。 */
export const createSeenLedger = ({ path: pathOverride = null, now = Date.now, keepMs = SEEN_KEEP_MS } = {}) => {
  let seen = null // id → 记下的时刻（毫秒）；首次用到才读盘
  let compactedAt = 0
  const live = (at) => now() - at < keepMs
  const compact = (path) => {
    for (const [id, at] of seen) if (!live(at)) seen.delete(id)
    compactedAt = now()
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileAtomic(path, [...seen].map(([id, at]) => `${JSON.stringify({ id, at: new Date(at).toISOString() })}\n`).join(''))
    } catch (error) {
      warn('清理', error)
    }
  }
  const load = (path) => {
    if (seen) return seen
    seen = new Map()
    let total = 0
    try {
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!line) continue
        total += 1
        try {
          const entry = JSON.parse(line)
          const at = Date.parse(entry.at)
          if (entry.id && Number.isFinite(at) && live(at)) seen.set(String(entry.id), at)
        } catch { /* 坏行跳过 */ }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') warn('读取', error)
    }
    // 启动时有过期 / 坏行就顺手重写一遍；之后按 COMPACT_EVERY_MS
    if (total !== seen.size) compact(path)
    else compactedAt = now()
    return seen
  }
  return {
    has(id) {
      const path = resolvePath(pathOverride)
      if (!path || !id) return false
      const at = load(path).get(String(id))
      return at != null && live(at)
    },
    note(id) {
      const path = resolvePath(pathOverride)
      if (!path || !id || this.has(id)) return false
      const at = now()
      seen.set(String(id), at)
      if (at - compactedAt >= COMPACT_EVERY_MS) return compact(path), true
      try {
        mkdirSync(dirname(path), { recursive: true })
        appendFileSync(path, `${JSON.stringify({ id: String(id), at: new Date(at).toISOString() })}\n`, { mode: 0o600 })
      } catch (error) {
        warn('写入', error)
      }
      return true
    },
  }
}

// gateway 进程里的那一本
export const seenMessages = createSeenLedger()
