#!/usr/bin/env node
/**
 * 前台影子对比（11-21 快准省第 4 步）：11-21 ~ 11-24 frontDesk.mode=shadow 时 worker 对每条要分类的真实消息新旧各跑一遍，
 * 旧的照常落地发消息，新的只记进 runtime/lark-front-shadow.jsonl。11-24 前台切正式后影子双跑删了，同一个文件改记前台每一趟（只有 new 一边，
 * lib/lark-front-desk frontRecordOf）：新记录不进一致率 / 并排 / 盲评，只进前台那一侧的耗时、花费；老的影子记录照旧能出对比。这里读它出对比：
 *   · 一致率：动作（落地规则算出来的：开工 / 自答 / 追问 / 记下了 / 贴表情 / 管单 / 指令 …）、control、command、deliverable、expects、decision；
 *   · 不一致的逐条列出（原话开头、两边的值、两边的 reading.wants）；
 *   · 耗时（分类那一趟）、花费分布；第一句回话：旧的取 runtime/lark-latency.jsonl 的 ackMs，新的按「消息发出 → 开始分类」+ 前台那一趟估；
 *   · 新旧回话并排：旧的取发件簿里这单真发出去的那句（收到 / 记下了 / 自答 / 追问，已按说话方式改写过），没有就用分类器原句；
 *     --blind <文件> 另存一份乱序成 A / B 的盲评表（给 aven 打分），答案（哪个是前台）写到 <文件>.key.json。
 *   node scripts/lark-front-shadow-report.mjs [--file runtime/lark-front-shadow.jsonl] [--days 1] [--blind /tmp/front-blind.md] [--json]
 * 只读，不发消息、不调模型。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { responseText } from '../lib/lark-emoji.mjs'
import { judgeContextOf } from '../lib/lark-judge-context.mjs'
import { FRONT_SHADOW_PATH } from '../lib/lark-front-desk.mjs'
import { larkRuntimeDir } from '../lib/lark-paths.mjs'

const argv = process.argv.slice(2)
const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d)
const file = opt('--file', FRONT_SHADOW_PATH)
const since = new Date(Date.now() - Number(opt('--days', '7')) * 86_400_000).toISOString()
const readJsonl = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)] } catch { return [] } }) : [])

// 同一单同一代只取最后一条（worker 重领重跑会写两遍）。
const rows = [...new Map(readJsonl(file).filter((r) => r.at >= since).map((r) => [`${r.id}-e${r.epoch}`, r])).values()]
if (!rows.length) {
  console.log(`没有影子记录（${file}，近 ${opt('--days', '7')} 天）。frontDesk.mode=shadow 时 worker 每分类一条就记一行。`)
  process.exit(0)
}

// 旧链路真发出去的那句：发件簿里这单的收到 / 记下了 / 自答 / 追问 / 回话，取最早一条。
const FIRST_PHASES = new Set(['ack', 'noted', 'self_answer', 'ask_back', 'notice', 'round_answer'])
const ids = new Set(rows.map((r) => r.id))
const outboxDir = join(larkRuntimeDir, 'lark-outbox')
const sentFirst = new Map()
if (existsSync(outboxDir)) {
  for (const name of readdirSync(outboxDir).filter((f) => f.endsWith('.jsonl'))) {
    for (const entry of readJsonl(join(outboxDir, name))) {
      if (!ids.has(entry.taskId) || entry.gated || !FIRST_PHASES.has(entry.phase)) continue
      const prev = sentFirst.get(entry.taskId)
      if (!prev || entry.at < prev.at) sentFirst.set(entry.taskId, entry)
    }
  }
}
const ackMsOf = new Map(readJsonl(join(larkRuntimeDir, 'lark-latency.jsonl')).filter((r) => ids.has(r.id) && Number.isFinite(r.ackMs)).map((r) => [r.id, r.ackMs]))

// 本条原话：入口拼的任务原文以「【本条 @】」开头（lib/lark-ingest），取它到第一个空行；没有就取第一行。
const ownLine = (text) => { const t = String(text || ''); const at = t.indexOf('【本条 @】'); return (at >= 0 ? t.slice(at + 6) : t).split('\n\n')[0].replace(/\s+/g, ' ').trim() }
const commandText = (c) => (c ? [c.kind, c.env, c.when, c.projectId].filter(Boolean).join('/') : null)
const FIELDS = {
  action: (side) => side?.action ?? null,
  decision: (side) => side?.decision ?? null,
  control: (side) => side?.control ?? null,
  command: (side) => commandText(side?.command),
  deliverable: (side) => side?.deliverable ?? null,
  expects: (side) => side?.expects ?? null,
}
const both = rows.filter((r) => r.old && !r.old.error && r.new && !r.new.error)
const agreement = Object.fromEntries(Object.entries(FIELDS).map(([field, get]) => {
  const same = both.filter((r) => get(r.old) === get(r.new)).length
  return [field, { same, n: both.length, rate: both.length ? +(same / both.length).toFixed(3) : null }]
}))
const mismatches = both.map((r) => ({ r, diff: Object.entries(FIELDS).filter(([, get]) => get(r.old) !== get(r.new)).map(([field, get]) => `${field}: ${get(r.old)} → ${get(r.new)}`) })).filter((x) => x.diff.length)

const dist = (values) => {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return null
  const at = (p) => v[Math.min(v.length - 1, Math.floor(p * (v.length - 1) + 0.5))]
  return { n: v.length, median: at(0.5), p90: at(0.9), max: v.at(-1), sum: v.reduce((a, b) => a + b, 0) }
}
const queueMs = (r) => { const a = Date.parse(r.messageCreatedAt || r.createdAt || ''); const b = Date.parse(r.startedAt || ''); return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : null }
const timing = {
  oldClassifyMs: dist(rows.map((r) => r.old?.ms)),
  newFrontMs: dist(rows.map((r) => r.new?.ms)),
  oldUsd: dist(rows.map((r) => r.old?.usd)),
  newUsd: dist(rows.map((r) => r.new?.usd)),
  oldFirstReplyMs: dist(rows.map((r) => ackMsOf.get(r.id))),
  newFirstReplyMsEstimate: dist(rows.map((r) => (Number.isFinite(queueMs(r)) && Number.isFinite(r.new?.ms) ? queueMs(r) + r.new.ms : null))),
  newRetried: rows.filter((r) => r.new?.calls > 1).length,
  // 按需读（11-23）：前台每条读了几次（lookups）、读了的 / 没读的各自耗时、读超限不带工具重跑的条数。老记录没有 lookups 字段不算。
  lookups: (() => {
    const withField = rows.filter((r) => Array.isArray(r.new?.lookups))
    const counts = {}
    for (const r of withField) counts[r.new.lookups.length] = (counts[r.new.lookups.length] || 0) + 1
    const forWhat = {}
    for (const r of withField) for (const item of r.new.lookups) forWhat[item.for] = (forWhat[item.for] || 0) + 1
    return { n: withField.length, counts, forWhat, times: dist(withField.map((r) => r.new.lookups.length)), msRead: dist(withField.filter((r) => r.new.lookups.length).map((r) => r.new.ms)), msNoRead: dist(withField.filter((r) => !r.new.lookups.length).map((r) => r.new.ms)), overrun: withField.filter((r) => r.new.readOverrun).length }
  })(),
  newErrors: rows.filter((r) => r.new?.error).length,
  oldErrors: rows.filter((r) => r.old?.error).length,
}
// 每边的回应：写了话就是那句；没写话、贴了表情也是回应（lib/lark-emoji responseText，11-23 起影子记录每边带 emoji；更早的记录只有
// 动作是 react 的看得出贴了）。旧 = 线上真发的那句优先，没有再看分类器的话 / 表情。
const pairs = rows.map((r) => {
  const oldSent = sentFirst.get(r.id)?.text || null
  const oldDraft = r.old?.reply || null
  const newReply = r.new?.reply || null
  return {
    id: r.id, at: r.at, who: r.operatorName || (r.fromPrincipal ? 'aven' : '?'), text: r.text, oldSent, oldDraft, newReply, oldAction: r.old?.action, newAction: r.new?.action,
    oldResponse: responseText({ text: oldSent || oldDraft, emoji: r.old?.emoji, reacted: r.old?.action === 'react' }),
    newResponse: responseText({ text: newReply, emoji: r.new?.emoji, reacted: r.new?.action === 'react' }),
    hasWords: Boolean(oldSent || oldDraft || newReply),
  }
})

if (opt('--blind', null)) {
  const path = opt('--blind', null)
  const key = []
  const lines = ['# 前台回话盲评（每条给 A / B 各打 1-5：像不像 aven 本人回的；再写哪版说错了 / 编了）', '', '> 回应不一定是字：没写话、只在对方那条消息上贴了表情的，照实写成「（不回字，贴了表情…）」，也算一种回应，照样打分。', '']
  // 两边都有回应（字或表情）、且至少一边写了字的才进表：两边贴同一个表情没什么可比的。
  pairs.filter((p) => p.oldResponse && p.newResponse && p.hasWords).forEach((p, i) => {
    const frontIsA = (p.id.charCodeAt(p.id.length - 1) + i) % 2 === 0
    const old = p.oldResponse
    key.push({ n: i + 1, id: p.id, front: frontIsA ? 'A' : 'B' })
    lines.push(`## ${i + 1}. ${p.who}`, '', '```', judgeContextOf(p.text, { max: 2000 }), '```', '', `- A：${frontIsA ? p.newResponse : old}`, `- B：${frontIsA ? old : p.newResponse}`, '- 打分：A _ / B _　备注：', '')
  })
  writeFileSync(path, lines.join('\n'), { mode: 0o600 })
  writeFileSync(`${path}.key.json`, JSON.stringify(key, null, 1), { mode: 0o600 })
}

if (argv.includes('--json')) {
  console.log(JSON.stringify({ n: rows.length, compared: both.length, agreement, timing, mismatches: mismatches.map(({ r, diff }) => ({ id: r.id, text: ownLine(r.text), diff })), pairs }, null, 1))
} else {
  const s = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)}s` : '-')
  const usd = (v) => (Number.isFinite(v) ? `$${v.toFixed(4)}` : '-')
  console.log(`影子记录 ${rows.length} 条（两边都跑成 ${both.length} 条），近 ${opt('--days', '7')} 天`)
  console.log('一致率：' + Object.entries(agreement).map(([f, a]) => `${f} ${a.same}/${a.n}`).join('　'))
  console.log(`分类那一趟：旧 中位 ${s(timing.oldClassifyMs?.median)} / p90 ${s(timing.oldClassifyMs?.p90)}　前台 中位 ${s(timing.newFrontMs?.median)} / p90 ${s(timing.newFrontMs?.p90)}（打回重写 ${timing.newRetried} 条，前台出错 ${timing.newErrors} 条）`)
  const lk = timing.lookups
  if (lk.n) console.log(`按需读（${lk.n} 条有记录）：${Object.entries(lk.counts).sort((a, b) => a[0] - b[0]).map(([n, c]) => `${n} 次 ${c} 条`).join('、')}（中位 ${lk.times?.median ?? '-'} 次）；为了答：${Object.entries(lk.forWhat).map(([k, c]) => `${k} ${c}`).join('、') || '-'}；耗时中位 没读的 ${s(lk.msNoRead?.median)}、读了的 ${s(lk.msRead?.median)}（p90 ${s(lk.msRead?.p90)}）；读超限重跑 ${lk.overrun} 条`)
  console.log(`花费：旧 中位 ${usd(timing.oldUsd?.median)}、合计 ${usd(timing.oldUsd?.sum)}　前台 中位 ${usd(timing.newUsd?.median)}、合计 ${usd(timing.newUsd?.sum)}`)
  console.log(`第一句回话：旧（实测 ackMs）中位 ${s(timing.oldFirstReplyMs?.median)} / p90 ${s(timing.oldFirstReplyMs?.p90)}　前台（估）中位 ${s(timing.newFirstReplyMsEstimate?.median)} / p90 ${s(timing.newFirstReplyMsEstimate?.p90)}`)
  if (mismatches.length) console.log('\n不一致：')
  for (const { r, diff } of mismatches) console.log(`✗ ${r.id}「${ownLine(r.text).slice(0, 80)}」\n    ${diff.join('；')}\n    旧 wants=${r.old.reading?.wants || '-'}｜新 wants=${r.new.reading?.wants || '-'}`)
  console.log('\n回话并排（旧 = 线上真发的 / 分类器原句；新 = 前台写的）：')
  for (const p of pairs) console.log(`· ${p.id} ${p.who}「${ownLine(p.text).slice(0, 80)}」\n    旧（${p.oldAction}）：${p.oldResponse || '（不回）'}\n    新（${p.newAction}）：${p.newResponse || '（不回）'}`)
}
