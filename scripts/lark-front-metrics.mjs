#!/usr/bin/env node
/**
 * 线上真指标（前台 aven 11-26 lib/lark-front-metrics；执行器 aven 12-07 lib/lark-executor-metrics），对固定上限（lib/lark-metric-caps，aven 12-09）：
 *   node scripts/lark-front-metrics.mjs [--days 7]                       近 N 天前台耗时 / 输入 token / 花费，对上限和目标线
 *   node scripts/lark-front-metrics.mjs --executor [--days 7]            近 N 天执行器会话首轮输入 token / 耗时 / 花费，对上限
 *   … --reset-window [<ISO 时间>]                                         修了让旧记录失真的问题（如多一轮重交）后重开窗口：在逐题账（__tests__/fixtures/replay-ledger.json）
 *                                                                        的 windows 记 since（默认现在，填修复上线那刻），之后只看 since 起的记录、不到 10 趟先不比；上限不动
 * 没有「把这次写成基线」：上限是固定数，要动只能负责人在运行配置 metricCaps / metricTargets 里改。体检每小时自动看同一份（超上限 warn 私信一次）。
 * 退出码：超上限 2，其余 0。
 */
import { existsSync, readFileSync } from 'node:fs'

import { EXECUTOR_METRICS_DAYS, executorMetricsCheck, readExecutorRuns } from '../lib/lark-executor-metrics.mjs'
import { FRONT_METRICS_DAYS, frontMetricsCheck, frontRunsOf, readFrontRecords, summarizeFrontRuns } from '../lib/lark-front-metrics.mjs'
import { larkLocalConfigPath } from '../lib/lark-paths.mjs'
import { REPLAY_LEDGER_PATH, liveWindowStart, readReplayLedger, writeReplayLedger } from '../lib/lark-replay-ledger.mjs'

const args = process.argv.slice(2)
const executor = args.includes('--executor')
const kind = executor ? 'executor' : 'front'
const days = Number(args.includes('--days') ? args[args.indexOf('--days') + 1] : executor ? EXECUTOR_METRICS_DAYS : FRONT_METRICS_DAYS)
const localConfig = (() => {
  try {
    return existsSync(larkLocalConfigPath) ? JSON.parse(readFileSync(larkLocalConfigPath, 'utf8')) : {}
  } catch {
    return {}
  }
})()
const ledger = readReplayLedger()
if (args.includes('--reset-window')) {
  const at = args[args.indexOf('--reset-window') + 1]
  const since = at && !at.startsWith('--') ? new Date(at) : new Date()
  if (!Number.isFinite(since.getTime()) || since.getTime() > Date.now()) {
    console.log(`--reset-window 的时间不对：${at}`)
    process.exit(1)
  }
  ledger.windows = { ...ledger.windows, [kind]: { since: since.toISOString() } }
  writeReplayLedger(ledger)
  console.log(`窗口已重开：${kind} 只看 ${since.toISOString()} 起的记录（${REPLAY_LEDGER_PATH}）`)
}
const now = Date.now()
const since = liveWindowStart({ kind, ledger, now, days })
const runs = executor ? readExecutorRuns({ days, since }) : frontRunsOf(readFrontRecords(), { days, since })
console.log(JSON.stringify(summarizeFrontRuns(runs)))
const check = (executor ? executorMetricsCheck : frontMetricsCheck)({ runs, localConfig, days, since, now })
if (check) console.log(`${check.level}：${check.text}${check.action ? `\n  → ${check.action}` : ''}`)
process.exit(check?.level === 'warn' ? 2 : 0)
