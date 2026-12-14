/**
 * 读上下文的指标（aven 11-23，docs/plan/plan-context-2026-11-23.md 第 7 节 / A6）：日报私信那份一段「读上下文」、`node scripts/lark-metrics.mjs --context`。
 * 只从现有的账里算，不新开记账：
 *   · 时延账 runtime/lark-latency.jsonl（lib/lark-latency；建任务那一行 stage=ingest 优先，覆盖所有建了任务的消息）：ingestParts 里的 contextMs、三路各走哪（refSrc / threadSrc / recentSrc）、补了几条
 *     （*Filled）、起 lark-cli 补了几条（filledViaCli）、名单超时（*ListTimeout）；ackMs = 第一句回话；
 *   · 前台影子记录 runtime/lark-front-shadow.jsonl：前台每条读了几次（new.lookups）；
 *   · 分身观察账 / 旁观账：发现延迟（lib/lark-twin-ledger summarizeDiscovery）、发现 → 判完（lib/lark-twin-shadow-state summarizeJudgeLag）。
 * 只给数，不加评语；没有数据的项不出。纯函数（读文件的在调用方）。
 */

import { renderDiscovery, summarizeDiscovery } from './lark-twin-ledger.mjs'
import { summarizeJudgeLag } from './lark-twin-shadow-state.mjs'

const PATHS = ['ref', 'thread', 'recent']
const inRange = (record, range) => {
  const at = Date.parse(record?.at || '')
  return Number.isFinite(at) && (!range || (at >= range.fromMs && at < range.toMs))
}
const quantile = (values, p) => {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b)
  return v.length ? v[Math.min(v.length - 1, Math.floor(p * (v.length - 1) + 0.5))] : null
}

// latency：时延账的行；shadow：前台影子记录；observations / shadowEvents：分身的两本账。返回各项（没数据的是 null）。
export const summarizeContextMetrics = ({ latency = [], shadow = [], observations = [], shadowEvents = [], range = null }) => {
  // 同一单只取一行：建任务那一行（stage=ingest，11-24 起网关建任务就写，只贴表情 / 不用处理的单也有）优先，没有再用交付那一行带的（老记录）
  const byTask = new Map()
  const ordered = [...latency.filter((record) => record?.stage === 'ingest'), ...latency.filter((record) => record?.stage !== 'ingest')]
  for (const record of ordered) if (inRange(record, range) && record.ingestParts && Number.isFinite(record.ingestParts.contextMs) && !byTask.has(record.id)) byTask.set(record.id, record.ingestParts)
  const parts = [...byTask.values()]
  const used = (p, name) => p[`${name}Src`] && p[`${name}Src`] !== 'none'
  const context = parts.length ? {
    n: parts.length,
    p50Ms: quantile(parts.map((p) => p.contextMs), 0.5),
    p90Ms: quantile(parts.map((p) => p.contextMs), 0.9),
    allLocal: parts.filter((p) => PATHS.every((name) => !used(p, name) || p[`${name}Src`] !== 'api')).length,
    filled: parts.reduce((sum, p) => sum + PATHS.reduce((s, name) => s + (p[`${name}Filled`] || 0), 0), 0),
    filledViaCli: parts.reduce((sum, p) => sum + (p.filledViaCli || 0), 0),
    viaApi: parts.reduce((sum, p) => sum + PATHS.filter((name) => p[`${name}Src`] === 'api').length, 0),
    listTimeouts: parts.reduce((sum, p) => sum + PATHS.filter((name) => p[`${name}ListTimeout`]).length, 0),
  } : null
  // 前台按需读：老记录没有 lookups 字段不算
  const reads = shadow.filter((record) => inRange(record, range) && Array.isArray(record.new?.lookups)).map((record) => record.new.lookups.length)
  const counts = {}
  for (const n of reads) counts[n] = (counts[n] || 0) + 1
  const lookups = reads.length ? { n: reads.length, counts, p50: quantile(reads, 0.5) } : null
  // 第一句回话：同一单取首轮
  const acks = new Map()
  for (const record of latency) if (inRange(record, range) && Number.isFinite(record.ackMs) && !acks.has(record.id)) acks.set(record.id, record.ackMs)
  const firstReply = acks.size ? { n: acks.size, p50Ms: quantile([...acks.values()], 0.5), p90Ms: quantile([...acks.values()], 0.9) } : null
  const discovery = summarizeDiscovery({ observations, range })
  const judgeLag = summarizeJudgeLag({ events: shadowEvents, range })
  return { context, lookups, firstReply, discovery: Object.keys(discovery).length ? discovery : null, judgeLag: Object.keys(judgeLag).length ? judgeLag : null }
}

const sec = (ms) => (ms === null ? '--' : ms < 10_000 ? `${(ms / 1000).toFixed(1)} 秒` : ms < 120_000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 60_000)} 分钟`)
const pct = (a, b) => `${Math.round((a / b) * 100)}%`
const LAG_SOURCE = { p2p: '私聊', group: '群里 @aven' }

// 日报那段 / 命令行同一份文字。一项都没有返回 []（日报不出这段）。
export const renderContextMetrics = (summary, { title = '读上下文' } = {}) => {
  const { context, lookups, firstReply, discovery, judgeLag } = summary || {}
  const lines = []
  if (context) {
    lines.push(`- 材料备好：${context.n} 条，中位 ${sec(context.p50Ms)}、p90 ${sec(context.p90Ms)}`)
    const extras = [
      `补正文 ${context.filled} 条${context.filledViaCli ? `（其中起 lark-cli ${context.filledViaCli} 条）` : ''}`,
      `回落接口 ${context.viaApi} 路`,
      ...(context.listTimeouts ? [`名单超时 ${context.listTimeouts} 路`] : []),
    ]
    lines.push(`- 三路全走本机：${context.allLocal}/${context.n}（${pct(context.allLocal, context.n)}）；${extras.join('，')}`)
  }
  if (lookups) lines.push(`- 前台按需读：${Object.entries(lookups.counts).sort((a, b) => a[0] - b[0]).map(([n, c]) => `${n} 次 ${c} 条`).join('、')}（中位 ${lookups.p50} 次）`)
  if (firstReply) lines.push(`- 第一句回话：${firstReply.n} 条，中位 ${sec(firstReply.p50Ms)}、p90 ${sec(firstReply.p90Ms)}`)
  if (discovery) lines.push(`- 分身发现：${renderDiscovery(discovery).join('；')}`)
  if (judgeLag) lines.push(`- 分身发现 → 判完：${Object.entries(judgeLag).map(([source, row]) => `${LAG_SOURCE[source] || source} ${row.n} 条，中位 ${sec(row.p50Ms)}、p90 ${sec(row.p90Ms)}`).join('；')}`)
  return lines.length ? [`${title}：`, ...lines] : []
}

// 读账（日报 / 命令行用）：四本账都按 at 取 range 起点之后的。路径可注入（单测）。
export const collectContextFacts = async ({ sinceMs, paths = {} }) => {
  const { readJsonl } = await import('./lark-feedback-log.mjs')
  const { larkFrontShadowPath, larkLatencyPath, larkTwinObservationsPath, larkTwinShadowPath } = await import('./lark-paths.mjs')
  const read = (path) => (path ? readJsonl(path, sinceMs) : [])
  return {
    latency: read(paths.latency ?? larkLatencyPath),
    shadow: read(paths.shadow ?? larkFrontShadowPath),
    observations: read(paths.observations ?? larkTwinObservationsPath),
    shadowEvents: read(paths.shadowEvents ?? larkTwinShadowPath),
  }
}
