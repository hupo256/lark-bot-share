/**
 * 机器睡着的区间（aven 11-26：合盖睡眠被算进了发版端到端「跑复测」等段、跑一单的耗时，p90 被拉长）。
 * 来源是 macOS 的 `pmset -g log`（lib/lark-power readPmsetLog，只读）：「Sleep」那一行入睡，之后第一条「Wake」/「DarkWake」/「Start」醒来。
 * Power Nap 半醒（DarkWake，十几秒）算醒着——那十几秒进程确实在跑；之后的「DarkWake to FullWake」不另起区间。
 * pmset 只留一周左右，体检要比 9 天（近 48 小时 + 之前 7 天），所以 worker 体检每次取完并进 runtime/lark-sleep-intervals.json（留 30 天），
 * 下次合并着用；脚本只读不写。
 * 覆盖范围（coveredFrom ～ coveredTo）之外的时段不知道睡没睡：sleptMsBetween 返回 null，调用方按原始时长算（不猜成 0）。
 * 纯函数在前；loadSleepIntervals 读写一个缓存文件、起子进程的部分注入（默认 lark-power）。
 */
import { existsSync, readFileSync } from 'node:fs'

import { writeFileAtomic } from './lark-fs.mjs'
import { readPmsetLog } from './lark-power.mjs'

export const SLEEP_KEEP_DAYS = 30
// 体检每小时一次；同一小时里脚本 / 体检重复要，10 分钟内的不重采（pmset 一次 3 秒）。
export const SLEEP_REFRESH_MS = 10 * 60_000

// `2026-11-20 09:11:00 +0400 Sleep               \tEntering Sleep state …`：类型列补空格到定宽再跟一个 tab（「Wake Requests」不会误中）。
const EVENT_LINE = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ([+-]\d\d)(\d\d) (Sleep|Wake|DarkWake|Start) *\t/
const STAMP_LINE = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ([+-]\d\d)(\d\d) /
const stampOf = (m) => Date.parse(`${m[1]}T${m[2]}${m[3]}:${m[4]}`)

/** pmset -g log 全文 → { coveredFrom, coveredTo, intervals: [[入睡, 醒来]…] }（毫秒）。fetchedAt = 取日志的时刻（取的时候醒着，覆盖到这一刻）。纯函数。 */
export const parsePmsetSleepLog = (text, { fetchedAt }) => {
  const intervals = []
  let coveredFrom = null
  let asleepSince = null
  for (const line of String(text || '').split('\n')) {
    const stamp = STAMP_LINE.exec(line)
    if (!stamp) continue
    if (coveredFrom == null) coveredFrom = stampOf(stamp)
    const event = EVENT_LINE.exec(line)
    if (!event) continue
    const at = stampOf(event)
    if (event[5] === 'Sleep') {
      if (asleepSince == null) asleepSince = at
    } else if (asleepSince != null) {
      if (at > asleepSince) intervals.push([asleepSince, at])
      asleepSince = null
    }
  }
  return coveredFrom == null ? null : { coveredFrom, coveredTo: fetchedAt, intervals }
}

/**
 * 旧的（缓存文件）并上新的（刚取的 pmset）：新日志开头之前的沿用旧的，之后以新的为准；两段覆盖接不上（缓存太旧）只留新的。
 * 只留 keepDays 天。纯函数。
 */
export const mergeSleepIntervals = (prev, next, { now, keepDays = SLEEP_KEEP_DAYS } = {}) => {
  const base = next || prev
  if (!base) return null
  const joined = prev && next && prev.coveredTo >= next.coveredFrom && prev.coveredFrom < next.coveredFrom
  const intervals = joined ? [...prev.intervals.filter(([from]) => from < next.coveredFrom), ...next.intervals] : [...base.intervals]
  const cut = now - keepDays * 86_400_000
  return {
    coveredFrom: Math.max(joined ? prev.coveredFrom : base.coveredFrom, cut),
    coveredTo: base.coveredTo,
    intervals: intervals.filter(([, to]) => to > cut).sort((a, b) => a[0] - b[0]),
  }
}

/** [from, to] 这段里睡了多少毫秒；段不在覆盖范围里（或没有睡眠数据）返回 null，to ≤ from 返回 0。纯函数。 */
export const sleptMsBetween = (sleep, from, to) => {
  if (!sleep || !Number.isFinite(from) || !Number.isFinite(to)) return null
  if (to <= from) return 0
  if (from < sleep.coveredFrom || to > sleep.coveredTo) return null
  let total = 0
  for (const [a, b] of sleep.intervals) {
    if (a >= to) break
    const overlap = Math.min(b, to) - Math.max(a, from)
    if (overlap > 0) total += overlap
  }
  return total
}

// 原始时长扣掉睡着的（不知道睡没睡就原样）；不会扣成负数。纯函数。
export const awakeMs = (rawMs, sleptMs) => (Number.isFinite(rawMs) ? Math.max(0, rawMs - (Number.isFinite(sleptMs) ? sleptMs : 0)) : null)

const readCache = (path) => {
  try {
    const value = path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
    return Number.isFinite(value?.coveredFrom) && Number.isFinite(value?.coveredTo) && Array.isArray(value?.intervals) ? value : null
  } catch {
    return null
  }
}

/**
 * 取睡眠区间：缓存文件 10 分钟内取过就直接用；否则现取 pmset 并进缓存（persist=false 时不写，脚本用）。
 * 取不到（非 macOS / pmset 失败）返回缓存里的（可能 null）。永不抛。
 */
export const loadSleepIntervals = async ({ path = null, persist = true, now = Date.now, readLog = readPmsetLog, refreshMs = SLEEP_REFRESH_MS, log = console.warn } = {}) => {
  const cached = readCache(path)
  const at = now()
  if (cached && at - (cached.fetchedAt || 0) < refreshMs) return cached
  let text = null
  try {
    text = await readLog()
  } catch {
    text = null
  }
  const fresh = text ? parsePmsetSleepLog(text, { fetchedAt: at }) : null
  if (!fresh) return cached
  const merged = { ...mergeSleepIntervals(cached, fresh, { now: at }), fetchedAt: at }
  if (persist && path) {
    try {
      writeFileAtomic(path, `${JSON.stringify(merged)}\n`)
    } catch (error) {
      log(`[lark-worker] 睡眠区间缓存写失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
    }
  }
  return merged
}
