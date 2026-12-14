/**
 * 本地消息镜像的覆盖记录（aven 11-21）：镜像只有在「长连接一直在线」的时段里才可能是全的。任何一次读，要用的时间窗只要和不在线的时段
 * 有重叠、或早于镜像启用的时刻，这一段就回接口取（取回来的补进镜像，并记一段 patch），不拿不完整的本地数据当完整的用。
 *
 * 记在 <镜像目录>/coverage-state.json（根目录下的文件，清扫只删日期目录，不碰它）；gateway 是唯一写入方：
 *   · online：长连接在线区间 [连上, 断开]，lib/lark-consumer 从 lark-cli 的 ready / connected / disconnected 输出和子进程退出得知；
 *     还开着的区间 to = null（读的时候当「到现在」）。网关重启：上一个进程没关上的区间按「上次活着」（lib/lark-wake-catchup，每分钟写）关上；
 *   · gaps：进程活着但收不到的时段——合盖 / 睡眠（开盖补拉发现睡过时记，长连接自己要醒了才报断开，不能靠它）；
 *   · patches：接口拉过、已补进镜像的时段，按会话 chat:<会话>（群里的主消息）/ 按话题 thread:<会话>:<首条>（话题里的回复）记。
 * 一段 [from, to] 算覆盖 = 落在 online 里且不落在 gaps 里，或被这一路的 patch 盖住。纯函数 uncoveredSpans 可直测。
 */

import { mkdirSync, readFileSync } from 'node:fs'
import { writeFileAtomic } from './lark-fs.mjs'
import { join } from 'node:path'

const COVERAGE_FILE = 'coverage-state.json'
// 区间留多久：镜像保留 15 天，回看最多 16 天的文件。
const KEEP_MS = 16 * 24 * 3600_000

export const chatPatchKey = (chatId) => `chat:${chatId}`
export const threadPatchKey = (chatId, rootId) => `thread:${chatId}:${rootId}`

const mergeSpans = (spans) => {
  const sorted = spans.filter(([a, b]) => b > a).map(([a, b]) => [a, b]).sort((x, y) => x[0] - y[0])
  const out = []
  for (const [a, b] of sorted) {
    const last = out.at(-1)
    if (last && a <= last[1]) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}
const subtract = (spans, [a, b]) => spans.flatMap(([x, y]) => (b <= x || a >= y ? [[x, y]] : [...(a > x ? [[x, a]] : []), ...(b < y ? [[b, y]] : [])]))

// [from, to] 里镜像没覆盖的部分：不在任何在线区间里的、落在 gap 里的，再减去 patch 盖住的。没开着的区间 to = null 按 now 算。纯函数。
export const uncoveredSpans = ({ from, to, online = [], gaps = [], patches = [], now = Date.now() }) => {
  if (!(to > from)) return []
  let rest = [[from, to]]
  for (const [a, b] of online) rest = subtract(rest, [a, b ?? now])
  for (const [a, b] of gaps) rest.push([Math.max(a, from), Math.min(b, to)])
  rest = mergeSpans(rest)
  for (const span of patches) rest = subtract(rest, span)
  return rest
}

const empty = () => ({ enabledAt: null, online: [], gaps: [], patches: {} })
const cache = new Map()
const pathOf = (dir) => join(dir, COVERAGE_FILE)
export const readCoverage = ({ dir } = {}) => {
  if (!dir) return empty()
  if (cache.has(dir)) return cache.get(dir)
  let state = empty()
  try {
    const parsed = JSON.parse(readFileSync(pathOf(dir), 'utf8'))
    if (parsed && typeof parsed === 'object') state = { ...empty(), ...parsed }
  } catch {
    // 没有 / 读坏：空账 = 全部没覆盖，读一律回接口
  }
  cache.set(dir, state)
  return state
}
// 早于 KEEP_MS 结束的区间剪掉。纯函数。
export const pruneCoverage = (state, { now = Date.now(), keepMs = KEEP_MS } = {}) => {
  const cutoff = now - keepMs
  const keep = (spans) => (spans || []).filter(([, b]) => b == null || b >= cutoff)
  return {
    enabledAt: state.enabledAt ?? null,
    online: keep(state.online),
    gaps: keep(state.gaps),
    patches: Object.fromEntries(Object.entries(state.patches || {}).map(([key, spans]) => [key, mergeSpans(keep(spans))]).filter(([, spans]) => spans.length)),
  }
}
const write = (dir, state, now) => {
  const next = pruneCoverage(state, { now })
  cache.set(dir, next)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileAtomic(pathOf(dir), JSON.stringify(next))
  } catch {
    // 写不进去：内存里照样用
  }
  return next
}

// 长连接连上：开一个在线区间（已经开着就不动）；第一次连上记镜像启用时刻。
export const noteLinkUp = ({ dir, now = Date.now() } = {}) => {
  if (!dir) return false
  const state = readCoverage({ dir })
  if (state.online.some(([, b]) => b == null)) return false
  write(dir, { ...state, enabledAt: state.enabledAt ?? now, online: [...state.online, [now, null]] }, now)
  return true
}
// 长连接断开（掉线 / 子进程退出 / 网关停）：关上开着的区间。
export const noteLinkDown = ({ dir, now = Date.now() } = {}) => {
  if (!dir) return false
  const state = readCoverage({ dir })
  if (!state.online.some(([, b]) => b == null)) return false
  write(dir, { ...state, online: state.online.map(([a, b]) => [a, b ?? Math.max(a, now)]) }, now)
  return true
}
// 网关启动：上一个进程没关上的区间按它最后活着的时刻关（不知道就关在区间起点 = 这段一律不算）。
export const closeStaleOnline = ({ dir, lastAliveAt = null, now = Date.now() } = {}) => {
  if (!dir) return false
  const state = readCoverage({ dir })
  if (!state.online.some(([, b]) => b == null)) return false
  write(dir, { ...state, online: state.online.map(([a, b]) => [a, b ?? Math.max(a, Math.min(lastAliveAt ?? a, now))]) }, now)
  return true
}
// 进程活着但收不到的时段（合盖 / 睡眠）。
export const noteMirrorGap = ({ dir, from, to, now = Date.now() } = {}) => {
  if (!dir || !(to > from)) return false
  const state = readCoverage({ dir })
  write(dir, { ...state, gaps: mergeSpans([...state.gaps, [from, to]]) }, now)
  return true
}
// 接口拉过、补进镜像的时段。
export const noteMirrorPatch = ({ dir, key, from, to, now = Date.now() } = {}) => {
  if (!dir || !key || !(to > from)) return false
  const state = readCoverage({ dir })
  write(dir, { ...state, patches: { ...state.patches, [key]: mergeSpans([...(state.patches[key] || []), [from, to]]) } }, now)
  return true
}
// bot 退群：这个会话的 patch 一起去掉（再进群从头记）。
export const dropCoveragePatches = ({ dir, chatId, now = Date.now() } = {}) => {
  if (!dir || !chatId) return false
  const state = readCoverage({ dir })
  const patches = Object.fromEntries(Object.entries(state.patches).filter(([key]) => key !== chatPatchKey(chatId) && !key.startsWith(`thread:${chatId}:`)))
  write(dir, { ...state, patches }, now)
  return true
}
// 这一路（key 的 patch）能不能整段用镜像回答 [from, to]。
export const isMirrorCovered = ({ dir, key, from, to, now = Date.now() } = {}) => {
  if (!dir) return false
  const state = readCoverage({ dir })
  return uncoveredSpans({ from, to, online: state.online, gaps: state.gaps, patches: state.patches[key] || [], now }).length === 0
}

// 单测：清掉进程内缓存。
export const resetCoverageCacheForTest = () => cache.clear()
