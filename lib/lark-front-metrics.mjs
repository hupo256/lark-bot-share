/**
 * 前台线上真指标（aven 11-26：规则多了怕变慢 / 变贵，就看线上这两样，不看字数）：读前台每趟的记录（runtime/lark-front-shadow.jsonl，
 * lib/lark-front-desk frontRecordOf），取近 N 天正常跑完的，算耗时中位 / P90、每趟输入 token 中位、花费中位，
 * 对固定上限 / 目标线（lib/lark-metric-caps，aven 12-09 去棘轮：不再跟会被刷新的基线比）：
 *   · 输入 token 中位超上限 → warn，先清理（合并重复的、删掉带出处已过期的规则），再提速；
 *   · 耗时没到目标线 → info，先拆成接口 / 查资料 / token 三段，是 token 涨了才去清提示。
 * 体检每小时看一次（lib/lark-doctor），warn 私信一次（同一条 24 小时只报一次）。耗时只算前台那一趟，排队 / 合盖迟到不算。
 */

import { readFileSync } from 'node:fs'

import { capsOf, checkAgainstCaps, targetsOf } from './lark-metric-caps.mjs'
import { larkFrontShadowPath } from './lark-paths.mjs'
import { promptTokensOf, summarizeReplay } from './lark-replay-gate.mjs'

export const FRONT_METRICS_DAYS = 7
export const FRONT_METRICS_MIN_RUNS = 10
// 窗口起点在 lib/lark-replay-ledger liveWindowStart：近 N 天和重开窗口的 since（--reset-window 写进逐题账的 windows，
// aven 12-08：修了让旧记录失真的问题后只看这之后的）取晚的；只挪起点、上限不动，起点之后不到 minRuns 趟就先不比。

// 记录 → 指标行：只要正常跑完的（有耗时，不是 error）。
export const frontRunsOf = (records = [], { now = Date.now(), days = FRONT_METRICS_DAYS, since = now - days * 86_400_000 } = {}) => records
  .filter((record) => record?.new && record.new.action !== 'error' && !record.new.via && Number.isFinite(record.new.ms) && Date.parse(record.at || '') >= since)
  .map((record) => ({ ok: true, ms: record.new.ms, usd: Number.isFinite(record.new.usd) ? record.new.usd : null, tokens: promptTokensOf(record.new.usage) }))

export const readFrontRecords = ({ path = larkFrontShadowPath } = {}) => {
  try {
    return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
  } catch {
    return []
  }
}

// 近 N 天的汇总（没有通过率这一项）。
export const summarizeFrontRuns = (runs) => {
  const { total, msMedian, msP90, promptTokensMedian, usdMedian } = summarizeReplay(runs)
  return { runs: total, msMedian, msP90, promptTokensMedian, usdMedian }
}

// 体检那一行：{ id, level, text, action }；没记录返回 null（这项不出现）。前台和执行器（lib/lark-executor-metrics）共用这一份比法，
// 只是名字、记录来源、上限和「超了先看哪」不同。since = 窗口起点（重开过窗口时文字里写明）。
export const liveMetricsCheck = ({ id, label, runs, caps = {}, targets = {}, days, minRuns, since = null, unit = '趟', tokenLabel = `每${unit}输入 token 中位`, overAction, missedAction = '', now = Date.now() }) => {
  if (!runs?.length) return null
  const summary = summarizeFrontRuns(runs)
  const sec = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)}s` : '-')
  const restarted = Number.isFinite(since) && since > now - days * 86_400_000
  const span = restarted ? `自 ${new Date(since).toISOString().slice(5, 16).replace('T', ' ')}（UTC，重开窗口）起` : `近 ${days} 天`
  const head = `${label}${span} ${summary.runs} ${unit}：耗时中位 ${sec(summary.msMedian)}、P90 ${sec(summary.msP90)}，${tokenLabel} ${summary.promptTokensMedian ?? '-'}`
  if (summary.runs < minRuns) return { id, level: 'ok', text: `${head}（不到 ${minRuns} ${unit}，先不比）` }
  const { ok, over, missed } = checkAgainstCaps({ current: summary, caps, targets })
  const say = (items, word) => items.map((item) => `${item.label}超${word}`).join('、')
  if (!ok) return { id, level: 'warn', text: `${head}；${say(over, '上限')}${missed.length ? `，${say(missed, '目标线')}` : ''}`, action: overAction }
  if (missed.length) return { id, level: 'info', text: `${head}；${say(missed, '目标线')}`, action: missedAction }
  return { id, level: 'ok', text: `${head}，在上限内` }
}

export const frontMetricsCheck = ({ runs, localConfig = {}, days = FRONT_METRICS_DAYS, minRuns = FRONT_METRICS_MIN_RUNS, since = null, now = Date.now() }) => liveMetricsCheck({
  id: 'front-metrics',
  label: '前台',
  runs,
  caps: capsOf('front', localConfig),
  targets: targetsOf('front', localConfig),
  days,
  minRuns,
  since,
  now,
  overAction: '输入 token 超上限：先清理再提速——看最近哪次提交动了前台提示 / 数据块（git log lib/lark-front-desk* lib/lark-classify-prompt.mjs），合并重复的、删掉带出处已过期的规则；不要把规则压短到看不懂。上限只能负责人在运行配置 metricCaps 里改',
  missedAction: '耗时没到目标线：先把前台那一趟拆成接口 / 查资料 / 输入 token 三段，是 token 涨了才去清提示，接口慢不赖提示',
})
