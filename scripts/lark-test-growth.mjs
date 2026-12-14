#!/usr/bin/env node
/**
 * 测试增长手看入口（aven 12-02 plan-test-strategy §4.2 第 6 条，只报不拦）。账和口径在 lib/lark-test-growth.mjs。
 * 单独一个脚本、不并进 scripts/lark-metrics.mjs：那个看的是线上 bot 的运行指标（时延 / 发版端到端），这个看的是本仓测试的体量，
 * 读的账、口径、看的人都不一样。
 * 用法：node scripts/lark-test-growth.mjs [--week] [--json]
 *   不带参数：最近 5 次全量（时间 / 来源 / HEAD / 测试数 / 墙钟 / 最慢 3 个文件）+ 本周那一行；
 *   --week：本周那一行 + 各模块净增明细 + 被 ≥3 个测试文件直接断言的函数前 20 个；
 *   --json：上面的数原样出 JSON。
 * 读的是本工作区的 runtime/lark-test-runs.jsonl（运行目录里那本主要是排空重启自检记的）。
 */
import { larkTestRunsPath } from '../lib/lark-paths.mjs'
import { multiAssertedFunctions, readTestRuns, readTestSources, renderWeeklyLine, weeklyGrowth } from '../lib/lark-test-growth.mjs'

const args = process.argv.slice(2)
const runs = readTestRuns()
const growth = weeklyGrowth({ runs, now: Date.now() })
const week = args.includes('--week')
const asserted = multiAssertedFunctions({ sources: readTestSources(), limit: week ? 20 : 5 })
const recent = runs.slice(-5)

if (args.includes('--json')) {
  console.log(JSON.stringify({ ledger: larkTestRunsPath, growth, asserted, ...(week ? {} : { recent }) }, null, 2))
  process.exit(0)
}
if (!growth) {
  console.log(`账上还没有全绿的全量记录（${larkTestRunsPath}）：跑一次 node scripts/test-all.mjs，或等下次排空重启自检`)
  process.exit(0)
}
const secs = (ms) => (ms > 0 ? `${(ms / 1000).toFixed(1)} 秒` : '--')
if (!week) {
  for (const row of recent) {
    const slowest = (row.slowest || []).map((item) => `${item.file} ${secs(item.ms)}`).join('、')
    console.log(`${row.at}  ${row.source}  ${String(row.head || '--').slice(0, 8)}  ${row.tests} 个${row.fail ? `（红 ${row.fail}）` : ''} / ${row.files} 文件  墙钟 ${secs(row.wallMs)}  最慢：${slowest || '--'}`)
  }
  console.log('')
}
console.log(renderWeeklyLine({ growth, asserted }))
if (week) {
  const modules = new Set([...Object.keys(growth.current.modules || {}), ...Object.keys(growth.baseline.modules || {})])
  const deltas = [...modules].map((name) => ({ name, now: growth.current.modules?.[name] || 0, delta: (growth.current.modules?.[name] || 0) - (growth.baseline.modules?.[name] || 0) }))
    .filter((item) => item.delta !== 0).sort((a, b) => b.delta - a.delta)
  console.log(`\n各模块净增（模块 = 测试文件名去掉 lark- 后的第一段）：${deltas.length ? '' : '没有变化'}`)
  for (const item of deltas) console.log(`  ${item.name}  ${item.delta > 0 ? '+' : ''}${item.delta}（现 ${item.now}）`)
  console.log(`\n被 ≥3 个测试文件直接断言的 lib 函数（${asserted.count} 个，前 ${asserted.top.length}）：`)
  for (const item of asserted.top) console.log(`  ${item.fn}  ${item.files} 个文件`)
}
