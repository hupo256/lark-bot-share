/**
 * 回放闸（aven 12-09 去棘轮，docs/plan/plan-no-ratchet-2026-12-09.md；取代 11-26 起「和基线比、--update-baseline 把这次记成新基线」那套——
 * 12 天刷了 6 次、没有一次往下，11-30 把两道挂着的题记进基线藏了 8 天）。仓库里不再存会被刷新的总数：
 *   · 准：逐题记账（lib/lark-replay-ledger），只看翻转——上次过、题没改、这次挂的题，本次再跑两遍、父提交跑两遍：
 *       本次两遍都挂、父提交至少过一遍 = 这次改动弄坏的（拦）；本次有一遍过 = 波动（不拦、照记过）；父提交也两遍都挂 = 不是这次改的（记欠账、不拦）；
 *       父提交没跑起来 = 判不了（拦，手看）。新题、改过的题不算翻转，不影响任何数。
 *   · 挂着的题记欠账（从哪天起挂、错在哪些字段），每次跑都列、带天数；体检对超 7 天的点名（replayDebtCheck）：要么修、要么删题。
 *   · 快 / 省：固定上限（lib/lark-metric-caps）——前台每条输入 token 中位、一趟花费、一趟用时，超了拦；离线不按耗时拦（并发影响太大）。
 * 纯函数；跑题在 scripts/lark-replay-cases.mjs，读写账在 lib/lark-replay-ledger，串起来在 scripts/lark-replay-intake.mjs。
 */
import { capsOf, checkAgainstCaps } from './lark-metric-caps.mjs'
import { caseHashOf } from './lark-replay-ledger.mjs'

export const FLIP_RECHECKS = 2
export const DEBT_WARN_DAYS = 7


const median = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null
}
const percentile = (values, p) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1) + 0.5))] : null
}

// 一趟的输入 token：没缓存的 + 写缓存的 + 读缓存的。前台记录里是按调用分开的数组（读超限重跑会有两次调用），加起来。都没有返回 null。
export const promptTokensOf = (usage) => {
  if (!usage) return null
  if (Array.isArray(usage)) {
    const each = usage.map(promptTokensOf).filter(Number.isFinite)
    return each.length ? each.reduce((a, b) => a + b, 0) : null
  }
  const parts = [usage.input, usage.cacheWrite, usage.cacheRead].filter(Number.isFinite)
  return parts.length ? parts.reduce((a, b) => a + b, 0) : null
}

// rows：回放逐条结果（ok / ms / usd / tokens）。执行失败的条目算不通过、不进耗时和 token 统计。
export const summarizeReplay = (rows = []) => {
  const ran = rows.filter((row) => Number.isFinite(row.ms))
  const passed = rows.filter((row) => row.ok).length
  return {
    total: rows.length,
    passed,
    passRate: rows.length ? passed / rows.length : null,
    msMedian: median(ran.map((row) => row.ms)),
    msP90: percentile(ran.map((row) => row.ms), 0.9),
    promptTokensMedian: median(ran.map((row) => row.tokens)),
    usdMedian: median(ran.map((row) => row.usd)),
  }
}

// 账的键：题库文件名 + 前台 / 分类器（--set 只跑一组时只更新那几题，键不变）。
export const ledgerKeyOf = ({ fixtureName, front = false }) => `${fixtureName}:${front ? 'front' : 'classifier'}`

// 翻转的题：上次过、题面和期望没改（哈希相同）、这次挂了。
export const flipsOf = ({ cases = [], rows = [], prior = {} }) => {
  const byId = new Map(cases.map((item) => [item.id, item]))
  return rows.filter((row) => !row.ok && prior[row.id]?.ok === true && byId.has(row.id) && prior[row.id].hash === caseHashOf(byId.get(row.id))).map((row) => row.id)
}

// 翻转那题的结论：current = 本次再跑的几遍过没过，parent = 父提交跑的几遍（null = 没跑起来）。
export const judgeFlip = ({ current = [], parent = null }) => {
  if (current.some(Boolean)) return 'flaky'
  if (!Array.isArray(parent) || !parent.length) return 'unknown'
  return parent.some(Boolean) ? 'regression' : 'parent-fails'
}
export const FLIP_BLOCKS = Object.freeze({ regression: true, unknown: true, flaky: false, 'parent-fails': false })

/**
 * 这次跑完后的账（某个键下的那一份）：每题 { hash, ok, at, commit }，挂着的加 failSince（同一题接着挂就沿用）/ why（错在哪些字段）。
 * 判成波动的翻转题照记过。full = 跑的是整份题库：题库里删掉的题从账上一起删；只跑一组时别的题原样留。
 */
export const nextLedgerCases = ({ cases = [], rows = [], prior = {}, flipVerdicts = {}, now = Date.now(), commit = null, full = true }) => {
  const at = new Date(now).toISOString()
  const byId = new Map(cases.map((item) => [item.id, item]))
  const out = full ? {} : { ...prior }
  for (const row of rows) {
    const item = byId.get(row.id)
    if (!item) continue
    const hash = caseHashOf(item)
    const prev = prior[row.id]
    if (row.ok || flipVerdicts[row.id] === 'flaky') {
      out[row.id] = { hash, ok: true, at, commit }
      continue
    }
    const failSince = prev && prev.hash === hash && prev.ok === false && prev.failSince ? prev.failSince : at
    out[row.id] = { hash, ok: false, at, commit, failSince, why: (row.mismatches || []).join('；').slice(0, 200) }
  }
  return out
}

const dayMs = 86_400_000
// 欠账：账上挂着的题，按挂了多少天从多到少。
export const debtOf = ({ ledger, now = Date.now() }) => Object.entries(ledger?.cases || {})
  .flatMap(([key, entries]) => Object.entries(entries || {}).filter(([, entry]) => entry?.ok === false)
    .map(([id, entry]) => ({ key, id, days: Math.max(0, Math.floor((now - (Date.parse(entry.failSince || entry.at || '') || now)) / dayMs)), why: entry.why || '' })))
  .sort((a, b) => b.days - a.days)

// 体检那一行（lib/lark-doctor）：没欠账不出现（null）；有超 warnDays 天的 warn 点名；都不到 info。
export const replayDebtCheck = ({ ledger, now = Date.now(), warnDays = DEBT_WARN_DAYS }) => {
  const debt = debtOf({ ledger, now })
  if (!debt.length) return null
  const list = (items) => items.map((item) => `${item.id}（${item.days} 天）`).join('、')
  const old = debt.filter((item) => item.days > warnDays)
  if (old.length) {
    return {
      id: 'replay-debt',
      level: 'warn',
      text: `回放题库有 ${old.length} 道题挂了超过 ${warnDays} 天：${list(old)}`,
      action: '要么修（改提示让它过），要么它守的规则已经不在了就删题；node scripts/lark-replay-intake.mjs --live --front --show 看错在哪',
    }
  }
  return { id: 'replay-debt', level: 'info', text: `回放题库挂着 ${debt.length} 道题（都不到 ${warnDays} 天）：${list(debt)}` }
}

// 一趟回放对固定上限：前台的比每条输入 token 中位；都比一趟花费（主跑那趟，不含翻转复核）和一趟用时。
export const replayCapsCheck = ({ rows = [], wallMs = null, front = false, localConfig = {} }) => {
  const live = rows.filter((row) => row.mode === 'live')
  const usd = live.map((row) => row.usd).filter(Number.isFinite)
  const current = {
    usdPerRun: usd.length ? usd.reduce((a, b) => a + b, 0) : null,
    msPerRun: wallMs,
    ...(front ? { promptTokensMedian: summarizeReplay(live).promptTokensMedian } : {}),
  }
  const caps = { ...(front ? capsOf('front', localConfig) : {}), ...capsOf('replay', localConfig) }
  return checkAgainstCaps({ current, caps })
}
