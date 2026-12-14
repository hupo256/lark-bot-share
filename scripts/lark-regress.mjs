#!/usr/bin/env node
// 上线后变没变重的全表（lib/lark-regress-watch，体检第 10 项同一套口径）：近 N 小时 vs 之前 M 天，各指标中位、样本数、涨幅。只读。
// 跑一单 / 发版端到端扣掉合盖睡眠（lib/lark-sleep-intervals，pmset + 体检留的缓存，这里不写缓存）；--raw 不扣。
//   node scripts/lark-regress.mjs [--hours 48] [--days 7] [--raw] [--json]
import { join } from 'node:path'

import { larkBotRoot, larkDeployWatchDir, larkRuntimeDir, larkShipE2ePath, larkSleepIntervalsPath } from '../lib/lark-paths.mjs'
import { loadSleepIntervals } from '../lib/lark-sleep-intervals.mjs'
import { REGRESS_BASELINE_DAYS, REGRESS_RECENT_HOURS, compareRegressWindows, deployedCommitsSince, formatMetricValue, readRegressSamples, regressCheckOf } from '../lib/lark-regress-watch.mjs'

const argv = process.argv.slice(2)
const numArg = (name, fallback) => {
  const index = argv.indexOf(name)
  const value = index >= 0 ? Number(argv[index + 1]) : NaN
  return Number.isFinite(value) && value > 0 ? value : fallback
}
const recentHours = numArg('--hours', REGRESS_RECENT_HOURS)
const baselineDays = numArg('--days', REGRESS_BASELINE_DAYS)
const now = Date.now()
const sleep = argv.includes('--raw') ? null : await loadSleepIntervals({ path: larkSleepIntervalsPath, persist: false })
const samples = readRegressSamples({ latencyPath: join(larkRuntimeDir, 'lark-latency.jsonl'), auditsRoot: join(larkRuntimeDir, 'lark-audits'), shipE2ePath: larkShipE2ePath, deployWatchDir: larkDeployWatchDir, now, recentHours, baselineDays, sleep })
const rows = compareRegressWindows({ samples, now, recentHours })
const commits = deployedCommitsSince({ root: larkBotRoot, headFile: join(larkRuntimeDir, 'lark-deployed-head.json'), sinceMs: now - recentHours * 3_600_000 })
const check = regressCheckOf({ samples, commits, now, recentHours, baselineDays })

if (argv.includes('--json')) {
  console.log(JSON.stringify({ recentHours, baselineDays, rows, commits, check }, null, 2))
} else {
  console.log(`近 ${recentHours} 小时 vs 之前 ${baselineDays} 天（中位；样本不够的不判，✗ = 变差）`)
  for (const row of rows) {
    const change = Number.isFinite(row.change) ? `${row.change >= 0 ? '+' : ''}${Math.round(row.change * 100)}%` : '-'
    const mark = row.regressed ? '✗' : row.enough ? '·' : ' '
    console.log(`${mark} ${row.label.padEnd(14)} ${formatMetricValue(row.unit, row.baseline).padStart(10)} → ${formatMetricValue(row.unit, row.recent).padStart(10)}  ${change.padStart(6)}  （n ${row.nBaseline} / ${row.nRecent}）`)
  }
  console.log(`\n${check ? check.text : '没有样本'}`)
  if (check?.ship) console.log(check.ship.text)
  if (commits.length) console.log(`\n这段时间上线的提交：\n${commits.map((line) => `  ${line}`).join('\n')}`)
}
