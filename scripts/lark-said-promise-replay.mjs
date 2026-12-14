#!/usr/bin/env node
/**
 * aven 亲口许的下文（lib/lark-said-promise，aven 12-09 E1）离线回放：拿观察账近 N 天的 said 行跑结构预筛，报过了多少、没过的各是哪一项；
 * 加 --read <n> 再挑最多 n 条过预筛的真跑一次读法（同 worker 那一档模型，花钱；先不加跑一遍看条数）。离线分析，不进运行时。
 *
 *   LARK_RUNTIME_DIR=~/github/lark-bot/runtime node scripts/lark-said-promise-replay.mjs [--days 14] [--show 5] [--read 10] [--json]
 *
 * 读的是运行目录的观察账（runtime/lark-twin-observations.jsonl）和本地消息镜像（runtime/lark-msg-mirror）；人名一律打码。
 */
import { readFileSync } from 'node:fs'

import { i18nKeyChecker } from '../lib/lark-i18n-keys.mjs'
import { mirrorLookup } from '../lib/lark-msg-mirror.mjs'
import { larkLocalConfigPath, larkMsgMirrorDir, larkTwinObservationsPath } from '../lib/lark-paths.mjs'
import { loadPeople } from '../lib/lark-people-directory.mjs'
import { readSaidPromise } from '../lib/lark-said-promise-read.mjs'
import { buildSaidPromiseTask, prefilterSaid, saidReadingText, saidTargetIdOf, saidTargetOfMirror } from '../lib/lark-said-promise.mjs'
import { readTwinObservations } from '../lib/lark-twin-ledger.mjs'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 ? Number(args[at + 1]) : fallback
}
const days = flag('days', 14)
const show = flag('show', 5)
const readN = flag('read', 0)
const asJson = args.includes('--json')

const config = (() => {
  try {
    return JSON.parse(readFileSync(larkLocalConfigPath, 'utf8'))
  } catch {
    return {}
  }
})()
const principal = config.notifyOpenId
if (!principal) {
  console.error(`读不到负责人（${larkLocalConfigPath} 的 notifyOpenId）`)
  process.exit(1)
}

const now = Date.now()
const rows = readTwinObservations({ path: larkTwinObservationsPath, sinceMs: now - days * 86_400_000 })
const said = rows.filter((row) => row.kind === 'said' && row.source !== 'p2p' && row.sender === principal)
const isI18nKey = i18nKeyChecker({ now })
const lookups = new Map()
const lookupOf = (chatId) => (lookups.has(chatId) ? lookups.get(chatId) : lookups.set(chatId, mirrorLookup({ chatId, dir: larkMsgMirrorDir, now })).get(chatId))

// 打码：被回那条的发送人名字、两段正文里 @ 到的名字。
const names = new Set()
const people = (() => {
  try {
    return loadPeople()
  } catch {
    return {}
  }
})()
const mask = (text) => [...names].filter(Boolean).sort((a, b) => b.length - a.length)
  .reduce((out, name) => out.split(name).join('某人'), String(text || '').replace(/<at [^>]*>[^<]*<\/at>/g, '@某人'))
  .replace(/@(?!某人)[^\s@]+/g, '@某人')

const reasons = {}
const passed = []
for (const record of said) {
  const target = saidTargetIdOf(record) ? saidTargetOfMirror(lookupOf(record.chatId)(saidTargetIdOf(record))) : null
  // 回放按「当时刚记下」判：now 取这句的时刻（预筛里的「太老不读」只挡运行时补推的老消息）。
  const out = prefilterSaid({ record, target, principal, botOpenId: config.botOpenId || null, isI18nKey, now: Date.parse(record.at) + 60_000 })
  reasons[out.reason || 'pass'] = (reasons[out.reason || 'pass'] || 0) + 1
  if (!out.pass) continue
  for (const m of record.mentions || []) names.add(m.name)
  if (target.senderName) names.add(target.senderName)
  for (const entry of Object.values(people)) if (entry?.name) names.add(entry.name)
  passed.push({ record, target, candidates: out.candidates })
}

const sample = passed.slice(-show).map(({ record, target, candidates }) => ({
  at: record.at.slice(0, 16),
  target: mask(target.text).replace(/\s+/g, ' ').slice(0, 160),
  said: mask(record.text).replace(/\s+/g, ' ').slice(0, 160),
  keys: candidates.map((c) => `${c.type}:${c.key}`),
}))

const readings = []
let usd = 0
for (const { record, target, candidates } of passed.slice(-readN)) {
  const task = buildSaidPromiseTask({ config, record, target, candidates, now })
  try {
    const out = await readSaidPromise({ spec: task.saidPromise, config })
    if (out.gap) throw new Error(out.gap)
    usd += out.usd
    readings.push({ at: record.at.slice(0, 16), said: mask(record.text).replace(/\s+/g, ' ').slice(0, 100), target: mask(target.text).replace(/\s+/g, ' ').slice(0, 100), register: out.reading.register, reading: mask(saidReadingText(out.reading)), why: mask(out.reading.why || ''), usd: Number(out.usd.toFixed(4)) })
  } catch (error) {
    readings.push({ at: record.at.slice(0, 16), error: String(error?.message || error).slice(0, 200) })
  }
}

const report = { days, said: said.length, passed: passed.length, reasons, sample, ...(readN ? { readings, usd: Number(usd.toFixed(4)) } : {}) }
if (asJson) console.log(JSON.stringify(report, null, 2))
else {
  console.log(`近 ${days} 天 said ${said.length} 条，过预筛 ${passed.length} 条；没过：${Object.entries(reasons).filter(([k]) => k !== 'pass').map(([k, v]) => `${k} ${v}`).join('、')}`)
  for (const row of sample) console.log(`- ${row.at} 被回：${row.target}\n  他说：${row.said}\n  键：${row.keys.join('、')}`)
  if (readN) {
    console.log(`\n读法（${readings.length} 条，$${usd.toFixed(3)}）：`)
    for (const row of readings) console.log(row.error ? `- ${row.at} 失败：${row.error}` : `- ${row.at} ${row.register ? '【登记】' : ''}${row.reading}\n  他说：${row.said}\n  被回：${row.target}\n  理由：${row.why}`)
  }
}
