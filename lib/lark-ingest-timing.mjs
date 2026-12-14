/**
 * 摄入的计时与打码（从 lark-ingest 拆出，12-10 体量预算）：建任务各段耗时、那行日志怎么写、落盘前给对话数据打码。
 */

import { larkLatencyPath } from './lark-paths.mjs'

// 建任务各段耗时（11-21 感知层先量后改）：从网关收到事件起每段一个数，记到任务的 ingestTiming 上、打一行日志，时延账（lib/lark-latency）带着。
// eventLagMs = 飞书发出 → 网关收到（长连接本身）；其余是网关里各段。
export const stageClock = (msg) => {
  const start = Date.now()
  let last = start
  const parts = { eventLagMs: msg.createTimeMs ? Math.max(0, start - msg.createTimeMs) : null }
  return {
    lap: (name) => {
      const at = Date.now()
      parts[name] = (parts[name] || 0) + (at - last)
      last = at
    },
    done: (extra = {}) => ({ ...parts, ...extra, gatewayMs: Date.now() - start }),
  }
}

// 建任务那一行写到哪：LARK_LATENCY_PATH 可覆盖；单测进程里没指定就不写（不碰真实运行态）。
export const ingestLatencyPath = () => process.env.LARK_LATENCY_PATH || (process.env.NODE_TEST_CONTEXT ? null : larkLatencyPath)

// 落盘前给对话数据里的文字打码（代答私聊用）：字符串都过一遍；id、时刻、状态这些结构字段原样（键名是 id / …Id / at / …At / status / phase 等）。
const STRUCT_KEY_RE = /^(?:id|at|status|phase|deliverable|sender|expect)$|(?:Id|At)$/

export const redactTexts = (value, redact, key = '') => {
  if (typeof value === 'string') return STRUCT_KEY_RE.test(key) ? value : redact(value)
  if (Array.isArray(value)) return value.map((item) => redactTexts(item, redact, key))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redactTexts(item, redact, name)]))
  return value
}

// 「网关 1.2s（成员 0 / 迟到 0 / 指令 3 / 群名 0 / 上下文 1100[引用 镜像 · 话题 接口 900 · 最近 镜像 补2条 950 · 核实 480 · 附件 3 个 600] / 其余 10），收到前 0.4s」
export const describeIngestTiming = (t = {}) => {
  const c = t.context || {}
  // 每路怎么取的（lib/lark-context-fetch）：镜像 = 名单接口 + 正文本机（补了几条就写「镜像 补2条 耗时」）；本机兜底 = 名单超时、只凭本机；接口 = 回落 lark-cli。
  const how = (p) => (p.src === 'api' ? `接口 ${p.ms}` : p.src === 'local' ? `本机兜底 ${p.ms}` : p.src === 'mirror' ? (p.filled ? `镜像 补${p.filled}条 ${p.ms}` : '镜像') : '无')
  const part = (name, label) => (c[name] ? `${label} ${how(c[name])}` : null)
  const ctx = [part('ref', '引用'), part('thread', '话题'), part('recent', '最近'), c.filledViaCli ? `起 lark-cli 补 ${c.filledViaCli} 条` : null, c.verifyMs ? `核实 ${c.verifyMs}` : null, c.downloads ? `附件 ${c.downloads} 个 ${c.downloadMs}` : null].filter(Boolean).join(' · ')
  return `网关 ${t.gatewayMs}ms（成员 ${t.membershipMs ?? '-'} / 迟到 ${t.lateCheckMs ?? '-'} / 指令 ${t.directivesMs ?? '-'} / 群名 ${t.chatNameMs ?? '-'} / 上下文 ${t.bundleMs ?? '-'}${ctx ? `[${ctx}]` : ''} / 其余 ${t.restMs ?? '-'}），收到前 ${t.eventLagMs ?? '-'}ms`
}
