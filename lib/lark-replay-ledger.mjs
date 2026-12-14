/**
 * 回放的逐题账（aven 12-09，docs/plan/plan-no-ratchet-2026-12-09.md）：取代 replay-baselines.json 里会被刷新的总数。
 * 文件 __tests__/fixtures/replay-ledger.json（随提交进仓库）：
 *   · cases：{ "<题库文件>:<front|classifier>": { "<题 id>": { hash, ok, at, commit, failSince?, why? } } }
 *       hash = 题面 + 期望的哈希（题改了就当新题，不算翻转）；ok = 最近一次过没过；failSince / why = 挂着的欠账（从哪天起挂、错在哪些字段）。
 *   · windows：{ front|executor: { since } }：线上指标重开窗口的起点（修了让旧记录失真的问题后只看这之后的；不是基线，上限不动）。
 * 读写在这里；怎么判翻转 / 欠账在 lib/lark-replay-gate。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { larkBotRoot } from './lark-paths.mjs'

export const REPLAY_LEDGER_PATH = join(larkBotRoot, '__tests__', 'fixtures', 'replay-ledger.json')

export const readReplayLedger = ({ path = REPLAY_LEDGER_PATH } = {}) => {
  try {
    const parsed = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
    return { cases: parsed.cases || {}, windows: parsed.windows || {} }
  } catch {
    return { cases: {}, windows: {} }
  }
}

export const writeReplayLedger = (ledger, { path = REPLAY_LEDGER_PATH } = {}) => writeFileSync(path, `${JSON.stringify({ cases: ledger.cases || {}, windows: ledger.windows || {} }, null, 1)}\n`)

// 线上指标窗口起点：近 N 天和重开窗口的 since 取晚的。
export const liveWindowStart = ({ kind, ledger, now = Date.now(), days }) => Math.max(now - days * 86_400_000, Date.parse(ledger?.windows?.[kind]?.since || '') || 0)

// 一道题的哈希：除了 note / source 这些说明，题面和期望都算（键排序后再算，字段顺序不影响）。
const stable = (value) => (Array.isArray(value) ? value.map(stable) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])])) : value)
export const caseHashOf = (item = {}) => {
  const { note, source, set, ...rest } = item
  return createHash('sha256').update(JSON.stringify(stable(rest))).digest('hex').slice(0, 12)
}
