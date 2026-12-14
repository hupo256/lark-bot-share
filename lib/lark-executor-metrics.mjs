/**
 * 执行器线上真指标（aven 12-07：执行器提示词按字数钉上限，上限 = 当时实测最大 + 几十字，每加一句规则就超、只能把规则压到看不懂——
 * 和前台 11-26 之前一样是代理指标。现在字数只当防误拼的粗线（__tests__/lark-prompt-budget.test.mjs），规则多了有没有变重 / 变慢看这里）。
 *
 * 读审计日志（runtime/lark-audits/<需求>/*.log，claude stream-json），一次 init → result 算一个会话：
 *   tokens = 会话第一轮的输入 token（没缓存 + 写缓存 + 读缓存）= 系统层 + user + 工具定义的体量，规则变重最直接的信号，不随这单干了多少轮变；
 *   ms / usd = 整个会话的耗时和花费（快 / 省）。
 * 取近 N 天、正常结束（is_error=false）的会话，对固定上限（lib/lark-metric-caps，aven 12-09 去棘轮：首轮输入 token 中位 ≤ 80k，超了 warn、先清理再提速）；
 * 耗时不设线（改码单和答疑单差一倍多，中位跟着这周来的单子走，只观察）。比法与前台同一份（lib/lark-front-metrics liveMetricsCheck）。体检每小时看一次（lib/lark-doctor）。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { liveMetricsCheck } from './lark-front-metrics.mjs'
import { capsOf } from './lark-metric-caps.mjs'
import { larkAuditsRoot } from './lark-paths.mjs'
import { promptTokensOf } from './lark-replay-gate.mjs'

export const EXECUTOR_METRICS_DAYS = 7
export const EXECUTOR_METRICS_MIN_RUNS = 10

const parse = (line) => {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

// 一份审计日志 → 会话指标行 [{ ok, ms, usd, tokens }]。日志里绝大多数是 stream_event，只 JSON.parse 三种行（按前缀 / 子串先筛），体检每小时扫得动。
export const executorRunsOfLog = (text) => {
  const runs = []
  let current = null
  for (const line of String(text || '').split('\n')) {
    if (line.startsWith('{"type":"system","subtype":"init"')) {
      current = { tokens: null }
    } else if (current && current.tokens === null && line.startsWith('{"type":"assistant"')) {
      const usage = parse(line)?.message?.usage
      if (usage) current.tokens = promptTokensOf({ input: usage.input_tokens, cacheWrite: usage.cache_creation_input_tokens, cacheRead: usage.cache_read_input_tokens })
    } else if (current && line.startsWith('{') && line.includes('"type":"result"')) {
      const event = parse(line)
      if (event?.type !== 'result') continue
      if (!event.is_error && Number.isFinite(event.duration_ms)) {
        runs.push({ ok: true, ms: event.duration_ms, usd: Number.isFinite(event.total_cost_usd) ? event.total_cost_usd : null, tokens: current.tokens })
      }
      current = null
    }
  }
  return runs
}

// 近 N 天（按日志修改时间）的全部会话。读不到的目录 / 文件跳过。
// since：窗口起点（默认近 N 天；重开过窗口时由调用方按 lark-replay-ledger liveWindowStart 传进来），按日志文件的修改时间筛。
export const readExecutorRuns = ({ root = larkAuditsRoot, now = Date.now(), days = EXECUTOR_METRICS_DAYS, since = now - days * 86_400_000 } = {}) => {
  const list = (dir) => {
    try {
      return readdirSync(dir)
    } catch {
      return []
    }
  }
  return list(root).flatMap((project) => list(join(root, project))
    .filter((name) => name.endsWith('.log'))
    .flatMap((name) => {
      const path = join(root, project, name)
      try {
        if (statSync(path).mtimeMs < since) return []
        return executorRunsOfLog(readFileSync(path, 'utf8'))
      } catch {
        return []
      }
    }))
}

export const executorMetricsCheck = ({ runs, localConfig = {}, days = EXECUTOR_METRICS_DAYS, minRuns = EXECUTOR_METRICS_MIN_RUNS, since = null, now = Date.now() }) => liveMetricsCheck({
  id: 'executor-metrics',
  label: '执行器',
  unit: '个会话',
  tokenLabel: '首轮输入 token 中位',
  runs,
  caps: capsOf('executor', localConfig),
  days,
  minRuns,
  since,
  now,
  overAction: '首轮 token 超上限：先清理再提速——看最近哪次提交动了执行器提示（git log lib/lark-worker-prompts.mjs lib/lark-worker-modes.mjs lib/lark-api-doc-shape.mjs，和 ~/.ai-rules 的路由规则），合并重复的、删掉带出处已过期的规则；不要把规则压短到看不懂。上限只能负责人在运行配置 metricCaps 里改',
})
