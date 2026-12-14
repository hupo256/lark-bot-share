#!/usr/bin/env node
/**
 * 解读抽查（docs/plan/plan-next-2026-11-20.md 第 7 步）：某天每条进来的消息，模型读出来的局面、落地动作、bot 实际说了什么，一条一段。
 * 给负责人和会话上线后抽查「是不是读懂了上下文」用；只读任务库和发件簿，不发消息、不调模型。
 *   node scripts/lark-reading-review.mjs [--date 2026-11-20] [--chat oc_xxx] [--json]
 * 任务库里已了结的单 24 小时后会清掉，所以只看得到最近一天左右的。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { listOutbox } from '../lib/lark-outbox.mjs'
import { larkRuntimeDir } from '../lib/lark-paths.mjs'
import { ownMessageText } from '../lib/lark-message.mjs'

const args = process.argv.slice(2)
const value = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
const localDate = (ms) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const date = value('--date', localDate(Date.now()))
const onlyChat = value('--chat', null)
const hhmm = (iso) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '--:--' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
const flat = (text, max = 200) => String(text || '').replace(/<at user_id="[^"]*">([^<]*)<\/at>/g, '@$1').replace(/\s+/g, ' ').trim().slice(0, max)

const dir = join(larkRuntimeDir, 'lark-tasks')
const tasks = readdirSync(dir).filter((file) => file.endsWith('.json')).flatMap((file) => {
  try {
    return [JSON.parse(readFileSync(join(dir, file), 'utf8'))]
  } catch {
    return []
  }
}).filter((task) => task?.intake && localDate(Date.parse(task.createdAt || '')) === date && (!onlyChat || task.chatId === onlyChat))
  .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))

const outboxCache = new Map()
const saidFor = (task) => {
  const chats = [task.chatId, task.privateOrigin?.chatId].filter(Boolean)
  return chats.flatMap((chatId) => {
    if (!outboxCache.has(chatId)) outboxCache.set(chatId, listOutbox({ chatId }))
    return outboxCache.get(chatId).filter((entry) => entry.taskId === task.id || entry.taskId === task.supersededBy)
  }).filter((entry) => !entry.gated).map((entry) => ({ at: entry.at, phase: entry.phase, text: flat(entry.text, 240) }))
}

const rows = tasks.map((task) => {
  const cls = task.intake?.classification || null
  return {
    id: task.id,
    at: task.createdAt,
    chat: task.chatName || task.chatId,
    who: task.operatorName || task.operator,
    said: flat(ownMessageText(task.text), 160),
    reading: cls?.reading || null,
    judged: cls ? { decision: cls.decision, deliverable: cls.deliverable ?? null, control: cls.control ?? null, command: cls.command ?? (cls.ops ? { kind: 'ship', ...cls.ops } : null), expects: cls.expects ?? null, social: cls.social === true, continues: cls.continues ?? null, needs: cls.needs ?? null, replyClaims: cls.replyClaims ?? null } : null,
    landed: { status: task.status, ...(task.supersededBy ? { into: task.supersededBy } : {}), ...(task.commandType ? { commandType: task.commandType } : {}) },
    botSaid: saidFor(task),
  }
})

if (args.includes('--json')) {
  console.log(JSON.stringify(rows, null, 2))
} else {
  console.log(`${date}：${rows.length} 条进来的消息${onlyChat ? `（${onlyChat}）` : ''}\n`)
  for (const row of rows) {
    console.log(`■ ${hhmm(row.at)} ${row.chat} · ${row.who}：${row.said}`)
    if (row.reading) console.log(`  读：对${row.reading.to} / ${row.reading.act}｜接：${row.reading.refersTo || '-'}｜等：${row.reading.wants || '-'}｜状况：${row.reading.state || '-'}`)
    if (row.judged) console.log(`  判：${JSON.stringify(row.judged)}`)
    console.log(`  落：${JSON.stringify(row.landed)}`)
    for (const entry of row.botSaid) console.log(`  说（${hhmm(entry.at)} ${entry.phase}）：${entry.text}`)
    console.log('')
  }
}
