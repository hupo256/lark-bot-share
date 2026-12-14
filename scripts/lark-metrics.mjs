#!/usr/bin/env node
/**
 * 审计度量（S6，见 lib/lark-audit-metrics.mjs）：
 *   node scripts/lark-metrics.mjs [--dir <审计根目录>] [--days N] [--json]
 * 默认读本仓 runtime/lark-audits（所有项目子目录），按 .log 修改时间取最近 N 天（默认 30）。只读，不写任何文件。
 *   node scripts/lark-metrics.mjs --latency [--days N] [--json]
 * 端到端时延（lib/lark-latency，读 runtime/lark-latency.jsonl）：发出 → 回「收到」/ 分类 / 领取 / 执行 / 交付 / 建文档 各段中位与慢的 1/10。
 *   node scripts/lark-metrics.mjs --live [--days N] [--runtime <目录>] [--json]
 * 线上指标（lib/lark-live-scorecard，批 1.1，19:00 日报末尾同一份口径）：准 / 快 / 省 / 反馈，默认近 1 天。
 *   node scripts/lark-metrics.mjs --twin-latency [--days N] [--file <观察账>] [--json]
 * 分身的发现延迟（aven 11-23，lib/lark-twin-ledger summarizeDiscovery）：按来源（私聊轮询 / 群 @aven 搜索 / 推送）出 foundAt − 消息发出 的中位 / p90，默认近 7 天；
 * 另出「发现 → 判完」（lib/lark-twin-shadow-state summarizeJudgeLag，到了就判之后的判断事件带发现时刻）。
 *   node scripts/lark-metrics.mjs --context [--days N] [--json]
 * 读上下文（aven 11-23，lib/lark-context-metrics，日报「读上下文」那段同一份口径）：材料备好中位 / p90、三路全走本机的比例、补了几条 / 回落接口几次、
 * 前台按需读的次数分布、第一句回话、分身发现延迟和发现 → 判完。默认近 1 天。
 *   node scripts/lark-metrics.mjs --ship-e2e [--days N] [--all-envs] [--raw] [--json]
 * 发版端到端（aven 11-26，lib/lark-ship-e2e）：改完 → 发起 → 合进 → 部署完 → 开测 → 领到 → 核完各段的中位 / p90 和逐次列表，默认近 7 天、只算 dev / test
 *（--all-envs 带上 pre）。账（runtime/lark-ship-e2e.jsonl）里没有的从部署等待登记 + 时延账 + 审计现算；登记里没记改完时刻的查业务仓 git（只读）。
 *   node scripts/lark-metrics.mjs --twin-daily [--days N] [--check] [--json]
 * 分身以你的名义发了什么（aven 11-28，lib/lark-twin-daily，19:00 日报那一节同一份渲染）：逐条清单 + 纠正 / 又接话 / 草稿放行。不带 --days 看今天，
 * 带了看近 N 天。只读：默认只算已经记下的撤回 / 改过；--check 用负责人身份现查一遍消息（只读接口），查到的只算进这次输出、不写账（记账由日报做）。
 * 各段扣掉合盖睡眠（lib/lark-sleep-intervals：pmset -g log + 体检留的缓存，这里只读不写），不扣的也列出来；--raw 不扣。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { formatAuditMetrics, parseAuditLog, summarizeAuditMetrics } from '../lib/lark-audit-metrics.mjs'
import { consumerRoot, larkAuditsRoot, larkDeployWatchDir, larkLatencyPath, larkLocalConfigPath, larkShipE2ePath, larkSleepIntervalsPath, larkTwinObservationsPath } from '../lib/lark-paths.mjs'
import { loadSleepIntervals } from '../lib/lark-sleep-intervals.mjs'
import { formatLatency, readLatency, summarizeLatency } from '../lib/lark-latency.mjs'
import { buildScorecard, collectLiveFacts, renderScorecard } from '../lib/lark-live-scorecard.mjs'
import { readTwinObservations, renderDiscovery, summarizeDiscovery } from '../lib/lark-twin-ledger.mjs'
import { readShadowEvents, summarizeJudgeLag } from '../lib/lark-twin-shadow-state.mjs'
import { collectTwinDaily, renderTwinDaily } from '../lib/lark-twin-daily.mjs'
import { collectContextFacts, renderContextMetrics, summarizeContextMetrics } from '../lib/lark-context-metrics.mjs'
import { collectShipE2e, formatShipE2e, summarizeShipE2e } from '../lib/lark-ship-e2e.mjs'

const argv = process.argv.slice(2)
const option = (name, fallback) => {
  const at = argv.indexOf(name)
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback
}
const root = option('--dir', larkAuditsRoot)
const days = Number(option('--days', '30'))
const since = Date.now() - days * 86_400_000
if (argv.includes('--live')) {
  const liveDays = Number(option('--days', '1'))
  const range = { fromMs: Date.now() - liveDays * 86_400_000, toMs: Date.now() + 1 }
  const card = buildScorecard({ range, ...collectLiveFacts({ runtimeDir: option('--runtime', null), sinceMs: range.fromMs }) })
  console.log(argv.includes('--json') ? JSON.stringify(card, null, 2) : renderScorecard(card, { title: `线上指标（近 ${liveDays} 天）` }).join('\n'))
  process.exit(0)
}
if (argv.includes('--context')) {
  const contextDays = Number(option('--days', '1'))
  const range = { fromMs: Date.now() - contextDays * 86_400_000, toMs: Date.now() + 1 }
  const summary = summarizeContextMetrics({ ...(await collectContextFacts({ sinceMs: range.fromMs })), range })
  const lines = renderContextMetrics(summary, { title: `读上下文（近 ${contextDays} 天）` })
  console.log(argv.includes('--json') ? JSON.stringify(summary, null, 2) : lines.length ? lines.join('\n') : `读上下文（近 ${contextDays} 天）：没有数据`)
  process.exit(0)
}
if (argv.includes('--twin-latency')) {
  const twinDays = Number(option('--days', '7'))
  const range = { fromMs: Date.now() - twinDays * 86_400_000, toMs: Date.now() + 1 }
  const summary = summarizeDiscovery({ observations: readTwinObservations({ path: option('--file', larkTwinObservationsPath) }), range })
  // 发现 → 判完（到了就判，目标 ≤ 1 分钟）：判断事件带发现时刻的才算（11-23 之后判的）。
  const judgeLag = summarizeJudgeLag({ events: readShadowEvents({ path: option('--shadow', null), sinceMs: range.fromMs }), range })
  const secs = (value) => (value < 120_000 ? `${Math.round(value / 1000)} 秒` : `${Math.round(value / 60_000)} 分钟`)
  const lagLines = Object.entries(judgeLag).map(([source, row]) => `${source === 'p2p' ? '私聊' : '群里 @'}：${row.n} 条，中位 ${secs(row.p50Ms)}、p90 ${secs(row.p90Ms)}、最慢 ${secs(row.maxMs)}`)
  console.log(argv.includes('--json') ? JSON.stringify({ discovery: summary, judgeLag }, null, 2) : [`分身发现延迟（近 ${twinDays} 天，消息发出 → 第一次看到）`, ...renderDiscovery(summary), '发现 → 判完（目标 ≤ 1 分钟）', ...(lagLines.length ? lagLines : ['还没有带发现时刻的判断'])].join('\n'))
  process.exit(0)
}
if (argv.includes('--twin-daily')) {
  const twinDays = argv.includes('--days') ? Number(option('--days', '1')) : null
  const midnight = new Date().setHours(0, 0, 0, 0)
  const range = twinDays ? { fromMs: Date.now() - twinDays * 86_400_000, toMs: Date.now() + 1 } : { fromMs: midnight, toMs: midnight + 86_400_000 }
  let config = {}
  try {
    config = JSON.parse(readFileSync(larkLocalConfigPath, 'utf8'))
  } catch {
    // 读不到运行配置：名字查不到的显示 --
  }
  const title = twinDays ? `分身近 ${twinDays} 天以你的名义发了什么` : '分身今天以你的名义发了什么'
  const daily = await collectTwinDaily({ range, config, check: argv.includes('--check'), record: false })
  const lines = renderTwinDaily({ ...daily, title, withDate: Boolean(twinDays), recallNote: daily.recall && !daily.recall.ok ? `撤回 / 改过这次没核成（${daily.recall.reason}）` : null })
  console.log(argv.includes('--json') ? JSON.stringify({ ...daily, amendedByMessage: Object.fromEntries(daily.amendedByMessage) }, null, 2) : lines.length ? lines.join('\n') : `${title}：没有代发，也没有草稿`)
  process.exit(0)
}
if (argv.includes('--ship-e2e')) {
  const shipDays = Number(option('--days', '7'))
  const envs = argv.includes('--all-envs') ? null : ['dev', 'test']
  // 改完：这次带进环境的提交（登记 commits，「短号 标题」）里最晚的提交时间，业务仓只读查一次
  const commitTimeOf = (watch) => {
    const shas = (watch.commits || []).map((line) => String(line).split(' ')[0]).filter((sha) => /^[0-9a-f]{6,40}$/.test(sha))
    if (!shas.length) return null
    const out = spawnSync('git', ['-C', consumerRoot, 'show', '-s', '--format=%cI', ...shas], { encoding: 'utf8', timeout: 10_000 })
    const times = String(out.stdout || '').split('\n').map((line) => Date.parse(line)).filter(Number.isFinite)
    return times.length ? new Date(Math.max(...times)).toISOString() : null
  }
  const sleep = argv.includes('--raw') ? null : await loadSleepIntervals({ path: larkSleepIntervalsPath, persist: false })
  const records = collectShipE2e({ e2ePath: larkShipE2ePath, watchDir: larkDeployWatchDir, latency: readLatency({ path: larkLatencyPath }), auditsRoot: larkAuditsRoot, sinceMs: Date.now() - shipDays * 86_400_000, commitTimeOf, sleep })
  console.log(argv.includes('--json') ? JSON.stringify({ summary: summarizeShipE2e(records, { envs }), records }, null, 2) : formatShipE2e({ records, title: `发版端到端（近 ${shipDays} 天）`, envs }))
  process.exit(0)
}
if (argv.includes('--latency')) {
  const summary = summarizeLatency(readLatency({ path: option('--file', larkLatencyPath), sinceMs: since }))
  console.log(argv.includes('--json') ? JSON.stringify(summary, null, 2) : formatLatency(summary))
  process.exit(0)
}
if (!existsSync(root)) {
  console.error(`审计目录不存在：${root}`)
  process.exit(1)
}
const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}
const entries = []
for (const project of readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())) {
  const dir = join(root, project.name)
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.log'))) {
    const path = join(dir, name)
    if (statSync(path).mtimeMs < since) continue
    entries.push({ audit: readJson(path.replace(/\.log$/, '.json')), sessions: parseAuditLog(readFileSync(path, 'utf8')) })
  }
}
const metrics = summarizeAuditMetrics(entries)
console.log(argv.includes('--json') ? JSON.stringify(metrics, null, 2) : `${root}（近 ${days} 天）\n${formatAuditMetrics(metrics)}`)
