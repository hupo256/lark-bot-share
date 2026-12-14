#!/usr/bin/env node
/**
 * 负责人私信会话试运行：每天看的数（docs/plan/plan-principal-session-2026-12-10.md 步骤 4）。只读。口径和字段在 lib/lark-principal-session-metrics.mjs。
 *   node scripts/lark-principal-session-report.mjs [--days 7] [--json] [--runtime <运行目录>]        新路按天 + 合计，并排老路
 *   --scope dm|group|twin：看哪个场景（缺省 dm = aven 私信；群里 / 分身没有冻结的老路可并排，只出新路自己的数）
 *   node scripts/lark-principal-session-report.mjs --old [--from 2026-11-26] [--to 2026-12-09] [--freeze <文件>]   只看老路，从原始账现算
 * 老路的发件簿和执行器审计只留约 7 天，试运行到第 5 天就算不出来了：12-10 已冻成 BASELINE_PATH（只有数字，没有聊天内容），并排时用它。
 * 从 worktree 跑要带 --runtime 指到运行目录的 runtime。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { auditCalls } from '../lib/lark-audit-cost.mjs'
import { larkBotRoot, larkRuntimeDir } from '../lib/lark-paths.mjs'
import { byDay, correctionsOn, dayOf, oldRoadItems, renderCompare, renderSummary, sessionItemOf, summarizeItems } from '../lib/lark-principal-session-metrics.mjs'

export const BASELINE_PATH = join(larkBotRoot, 'docs', 'plan', 'plan-principal-session-2026-12-10.baseline.json')

const args = process.argv.slice(2)
const value = (name, fallback = null) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
const scope = value('--scope', 'dm')
const runtime = resolve(value('--runtime', larkRuntimeDir))

const jsonl = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
  try {
    return [JSON.parse(line)]
  } catch {
    return []
  }
}) : [])

// 发件簿：撤回记号行（{ recalls }）并回原条目，和 lib/lark-outbox readEntries 同口径。
const outboxOf = (dir) => {
  const rows = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.jsonl')).flatMap((name) => jsonl(join(dir, name))) : []
  const recalled = new Map(rows.filter((row) => row.recalls).map((row) => [row.recalls, row.at]))
  return rows.filter((row) => !row.recalls).map((row) => (recalled.has(row.messageId) ? { ...row, recalled: recalled.get(row.messageId) } : row))
}

// 他和 bot 的私信在镜像里分两个目录（会话 id / 他的 open_id），会话 id 从前台账里取。
const loadSources = () => {
  const fronts = jsonl(join(runtime, 'lark-front-shadow.jsonl'))
  const dmChats = new Set(fronts.filter((row) => row.fromPrincipal && row.trigger === 'dm').map((row) => row.chatId))
  const mirror = [...dmChats].flatMap((chat) => {
    const dir = join(runtime, 'lark-msg-mirror', chat)
    return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.jsonl')).flatMap((name) => jsonl(join(dir, name))) : []
  })
  const calls = auditCalls(join(runtime, 'lark-audits'))
  return {
    fronts,
    outbox: outboxOf(join(runtime, 'lark-outbox')),
    latency: jsonl(join(runtime, 'lark-latency.jsonl')),
    replies: mirror.filter((row) => row.st === 'app' && row.reply_to).map((row) => ({ at: row.ct, replyTo: row.reply_to })),
    calls,
    callsFromMs: Math.min(...calls.map((call) => call.at).filter((at) => at > 0)),
    corrections: jsonl(join(runtime, 'lark-corrections.jsonl')),
    amended: jsonl(join(runtime, 'lark-twin-shadow.jsonl')).filter((row) => row.kind === 'amended'),
  }
}

const inDays = (from, to) => (at) => {
  const day = dayOf(at)
  return Boolean(day) && (!from || day >= from) && (!to || day <= to)
}
const total = ({ items, sources, within }) => summarizeItems(items, correctionsOn({ ...sources, items, within }))

const oldRoad = (sources) => {
  const from = value('--from', '2026-11-26')
  const to = value('--to', '2026-12-09')
  const within = inDays(from, to)
  const items = oldRoadItems(sources).filter((item) => within(item.at))
  return { from, to, takenAt: new Date().toISOString(), total: total({ items, sources, within }), days: byDay(items, sources) }
}

const main = () => {
  const sources = loadSources()
  if (args.includes('--old')) {
    const old = oldRoad(sources)
    if (value('--freeze')) writeFileSync(resolve(value('--freeze')), `${JSON.stringify(old, null, 2)}\n`)
    if (args.includes('--json')) return console.log(JSON.stringify(old, null, 2))
    return console.log([...renderSummary(`老路 ${old.from} ~ ${old.to}`, old.total), '', ...old.days.flatMap((day) => renderSummary(day.day, day))].join('\n'))
  }
  const from = dayOf(Date.now() - (Number(value('--days', 7)) - 1) * 24 * 3_600_000)
  const within = inDays(from, null)
  const items = jsonl(join(runtime, 'lark-principal-session-runs.jsonl')).map(sessionItemOf).filter((item) => item && item.scope === scope && within(item.at))
  const session = { from, total: total({ items, sources, within }), days: byDay(items, sources) }
  const old = scope === 'dm' && existsSync(BASELINE_PATH) ? JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) : null
  if (args.includes('--json')) return console.log(JSON.stringify({ session, old }, null, 2))
  if (!items.length) console.log(`${from} 起还没有会话跑过（${join(runtime, 'lark-principal-session-runs.jsonl')} 没有记录）`)
  console.log([
    ...session.days.flatMap((day) => [...renderSummary(day.day, day), '']),
    ...(old ? [`合计，老路 = ${old.from} ~ ${old.to}（${old.takenAt.slice(0, 10)} 冻结）`, ...renderCompare({ session: session.total, old: old.total })] : renderSummary('合计', session.total)),
  ].join('\n'))
}

main()
