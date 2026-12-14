#!/usr/bin/env node
/**
 * 资料包离线重放（aven 12-04，docs/plan/plan-twin-pack-2026-12-04.md 第四节第 2、3 条）：拿一段真实群聊，按 30 秒一轮把消息一批批喂进包，
 * 每批续一次会话分析，打印每次的决定、命中缓存的比例、费用。只读：不写观察账 / 旁观账、不发消息、不贴表情；包写在临时目录。
 *
 * 用法：LARK_RUNTIME_DIR=~/github/lark-bot/runtime node scripts/lark-twin-pack-replay.mjs --chat <oc_…> --anchor <om_…> [--ask <om_…>] [--internal]
 *   anchor = 开包那条 @ aven 的消息（要在观察账里，取它的时间和正文）。窗口 = anchor 之后 15 分钟。
 *   --ask = 之前 @ aven 的那条（在观察账里）：anchor 是它之后没 @ 的追问（lib/lark-twin-followup），anchor 现搜，不用在观察账里。
 * 群消息用 aven 的身份按群搜（同线上外部群那一路），before 用线上同一份上下文规则（lib/lark-twin-context）。
 */
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadConfig } from '../lib/lark-config.mjs'
import { larkLocalConfigPath } from '../lib/lark-paths.mjs'
import { callClaudeSession } from '../lib/lark-claude-json.mjs'
import { readPersona } from '../lib/lark-classify-prompt.mjs'
import { fetchJudgeContext, judgeMaterialOf } from '../lib/lark-twin-context.mjs'
import { readTwinObservations } from '../lib/lark-twin-ledger.mjs'
import { anchorMessageOf } from '../lib/lark-twin-pack-feed.mjs'
import { appendMessages, deltaOf, idOfRef, markAnalyzed, openPack, packMessageFromLine, packMessageFromSearch, refOf, renderPack, seedBefore, PACK_WINDOW_MS } from '../lib/lark-twin-pack.mjs'
import { buildPackDeltaPrompt, buildPackFirstPrompt, buildPackRebuildPrompt, buildPackSystemPrompt, runPackTurn } from '../lib/lark-twin-pack-judge.mjs'
import { followUpFromSearch } from '../lib/lark-twin-followup.mjs'
import { packOpenedText } from '../lib/lark-twin-pack-run.mjs'
import { searchChatsSince, searchTimeMs } from '../lib/lark-twin-search.mjs'

const arg = (name, fallback = null) => {
  const at = process.argv.indexOf(`--${name}`)
  return at > 0 ? process.argv[at + 1] : fallback
}
const chatId = arg('chat')
const anchorId = arg('anchor')
if (!chatId || !anchorId) {
  console.error('用法：--chat <oc_…> --anchor <om_…>')
  process.exit(1)
}
const config = loadConfig(larkLocalConfigPath)
const principal = config.notifyOpenId
const observations = readTwinObservations()
const ask = observations.find((row) => row.messageId === arg('ask'))
const followUpRecord = async () => {
  const hits = await searchChatsSince({ chatIds: [chatId], startMs: Date.parse(ask.at) - 60_000, pageLimit: 20 })
  const message = hits.messages.find((item) => item.message_id === anchorId)
  return message && followUpFromSearch({ message, asksByChat: new Map([[chatId, [ask]]]), principal, timeOf: searchTimeMs })
}
const record = ask ? await followUpRecord() : observations.find((row) => row.messageId === anchorId)
if (!record) {
  console.error(ask ? `${anchorId} 不算 ${ask.messageId} 的追问（或没搜到）` : `观察账里没有 ${anchorId}`)
  process.exit(1)
}
const anchorMs = Date.parse(record.at)
const dir = mkdtempSync(join(tmpdir(), 'pack-replay-'))
const cwd = join(dir, 'claude')
mkdirSync(cwd, { recursive: true })

// 1. 开包 + before（线上同一份上下文规则）。
let { pack } = openPack({ dir, chatId, chatName: record.chatName, external: !process.argv.includes('--internal'), source: 'search', anchor: anchorMessageOf(record, { principal }), now: anchorMs })
const ctx = await fetchJudgeContext({ record, config })
const { before, streamKind } = judgeMaterialOf({ ctx, record, principal })
const inStream = streamKind === 'thread' && record.thread ? record.thread : 'main'
pack = seedBefore(pack, before.map((line) => packMessageFromLine(line, { principal, inStream })).filter(Boolean))

// 2. 窗口里的消息（按群搜，和线上一样），按分钟分批模拟 30 秒一轮。
const found = await searchChatsSince({ chatIds: [chatId], startMs: anchorMs - 60_000, pageLimit: 4, senderType: null })
if (!found.ok) throw new Error(`搜不到：${found.reason}`)
const window = found.messages.map((message) => packMessageFromSearch(message, { principal, fetchedAt: Date.now(), botIds: [config.botOpenId].filter(Boolean) }))
  .filter((message) => message && message.atMs >= anchorMs - 60_000 && message.atMs <= anchorMs + PACK_WINDOW_MS)
  .sort((a, b) => a.atMs - b.atMs)
const batches = [...Map.groupBy(window, (message) => message.atMs).values()]
console.log(`包：before ${before.length} 条，窗口 ${window.length} 条，分 ${batches.length} 批`)

const model = config.twin?.judgeModel || config.claudeModel || null
const effort = config.twin?.judgeEffort || 'high'
let totals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, usd: 0 }
for (const batch of [[], ...batches]) {
  pack = appendMessages(pack, batch, { now: (batch[0]?.atMs || anchorMs) + 30_000 }).pack
  const delta = deltaOf(pack)
  if (pack.analysis.turns && !delta.messages.length) continue
  const refs = new Set(pack.messages.filter((message) => message.part !== 'before').map((message) => refOf(pack, message.id)))
  const beforePart = pack.messages.filter((message) => message.part === 'before')
  const windowPart = pack.messages.filter((message) => message.part !== 'before')
  const closesAtText = new Date(pack.closesAt).toTimeString().slice(0, 5)
  const first = { chatName: pack.chatName || chatId, external: pack.external, beforeText: renderPack(beforePart, { pack }), packText: renderPack(windowPart, { pack }), actionsText: '', closesAtText, openedText: packOpenedText(pack, [...observations, record]) }
  const prompts = {
    system: buildPackSystemPrompt({ persona: readPersona() }),
    first: buildPackFirstPrompt(first),
    rebuild: buildPackRebuildPrompt({ ...first, stateJson: JSON.stringify(pack.analysis.state || {}) }),
    delta: buildPackDeltaPrompt({ deltaText: renderPack(delta.messages, { pack }), recalledText: '', actionsText: '', closesAtText }),
  }
  const started = Date.now()
  const out = await runPackTurn({ analysis: pack.analysis, model, effort, cwd, prompts, refs, call: callClaudeSession })
  pack = markAnalyzed({ ...pack, analysis: out.analysis }, delta.messages.map((message) => message.id), out.analysis.usage.length)
  const usage = out.analysis.usage.at(-1)
  for (const key of Object.keys(totals)) totals[key] += Number(usage?.[key]) || 0
  const lines = delta.messages.map((message) => `    + ${refOf(pack, message.id)} ${message.sender?.name}: ${String(message.text).slice(0, 40)}`).join('\n')
  const decisions = out.verdict.decisions.map((d) => `    → ${d.target}（${pack.messages.find((m) => m.id === idOfRef(pack, d.target))?.text?.slice(0, 30)}）${d.action}${d.emoji ? ` ${d.emoji}` : ''}${d.draft ? `「${d.draft}」` : ''}：${d.reason}`).join('\n')
  const ratio = usage ? Math.round((usage.cacheRead / Math.max(1, usage.input + usage.cacheRead + usage.cacheWrite)) * 100) : 0
  console.log(`\n第 ${out.analysis.usage.length} 次（${out.kind}，${Date.now() - started}ms，缓存命中 ${ratio}%，$${(usage?.usd || 0).toFixed(4)}）\n${lines || '    （开包）'}\n${decisions || '    → 不用出面'}\n    进度：${out.verdict.state?.note || ''}`)
}
const ratio = Math.round((totals.cacheRead / Math.max(1, totals.input + totals.cacheRead + totals.cacheWrite)) * 100)
console.log(`\n合计：${pack.analysis.usage.length} 次，$${totals.usd.toFixed(4)}，缓存命中 ${ratio}%（读 ${totals.cacheRead} / 写 ${totals.cacheWrite} / 新 ${totals.input} / 出 ${totals.output}）`)
if (process.argv.includes('--dump')) console.log(`\n全包：\n${renderPack(pack.messages, { pack })}`)
