#!/usr/bin/env node
/**
 * 数字分身观察账回填（aven 11-16，lib/lark-twin-ledger）：观察账是 11-16 才开始记的，这里把 bot 所在各群近 N 天的消息按网关同一口径补进去，
 * 当天就能出分身的基线（`node scripts/lark-metrics.mjs --live --days N` 的「分身」一行），不用干等几天。
 *   node scripts/lark-twin-backfill.mjs [--days 14] [--dry-run]
 * 只读（bot 身份列群消息），只往 runtime/lark-twin-observations.jsonl 追加；已在账里的消息跳过，可以重复跑。--dry-run 只数不写。
 * 列消息的返回带发送人名字（长连接事件不带），顺手补进人员画像 runtime/people.json（--dry-run 不补）。
 * 口径差一点：历史里「回复了 bot 的回执但没 @bot」分不出来（要查任务库的回执索引，早清了），这类按没叫 bot 记。
 */
import { readFileSync } from 'node:fs'

import { listBotChats, listChatMessages } from '../lib/lark-cli.mjs'
import { normalizeMessage, resolveMessageTrigger } from '../lib/lark-message.mjs'
import { larkLocalConfigPath, larkTwinObservationsPath } from '../lib/lark-paths.mjs'
import { noteMentionNames } from '../lib/lark-people-directory.mjs'
import { noteTwinObservation, readTwinObservations, twinObservationOf } from '../lib/lark-twin-ledger.mjs'
import { chatListMessageToEvent, flattenThreadReplies, isPollableMessage } from '../lib/lark-wake-catchup.mjs'

const argv = process.argv.slice(2)
const option = (name, fallback) => {
  const at = argv.indexOf(name)
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback
}
const days = Number(option('--days', '14'))
const dryRun = argv.includes('--dry-run')
const MAX_PAGES = 40
const PACE_MS = 300

if (!Number.isFinite(days) || days <= 0) {
  console.error('--days 要是正数')
  process.exit(2)
}
const config = JSON.parse(readFileSync(larkLocalConfigPath, 'utf8'))
if (!config.notifyOpenId) {
  console.error(`运行配置 ${larkLocalConfigPath} 没有 notifyOpenId，分不出谁是负责人`)
  process.exit(2)
}
const chats = await listBotChats()
if (!chats) {
  console.error('群列表没拉到（lark-cli im +chat-list 失败），没回填')
  process.exit(1)
}

const startIso = new Date(Date.now() - days * 86_400_000).toISOString()
const known = new Set(readTwinObservations({ path: larkTwinObservationsPath }).map((record) => record.messageId))
const totals = { chats: 0, messages: 0, asked: 0, said: 0, skipped: 0, names: 0 }
const failed = []

for (const [chatId, chatName] of chats) {
  totals.chats += 1
  let pageToken = null
  const perChat = { asked: 0, said: 0 }
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await listChatMessages({ chatId, start: startIso, pageToken })
    if (!result.ok) {
      failed.push(`${chatName || chatId}：${result.reason}`)
      break
    }
    for (const message of result.messages.flatMap((item) => [item, ...flattenThreadReplies(item)])) {
      if (!isPollableMessage(message)) continue
      totals.messages += 1
      const msg = normalizeMessage(chatListMessageToEvent(message, { chatId, chatType: 'group' }))
      if (!msg) continue
      const sender = message.sender?.id && message.sender?.name ? [{ id: message.sender.id, name: message.sender.name }] : []
      if (!dryRun) totals.names += noteMentionNames({ mentions: [...(msg.mentions || []), ...sender], skip: [config.botOpenId] })
      const toBot = Boolean(resolveMessageTrigger({ msg, config }) === 'direct')
      const record = twinObservationOf({ msg, config, toBot })
      if (!record) continue
      if (known.has(record.messageId)) {
        totals.skipped += 1
        continue
      }
      known.add(record.messageId)
      if (!dryRun) noteTwinObservation({ msg, config, toBot, path: larkTwinObservationsPath, foundAt: null })
      totals[record.kind] += 1
      perChat[record.kind] += 1
    }
    if (!result.hasMore || !result.pageToken) break
    pageToken = result.pageToken
    await new Promise((resolve) => setTimeout(resolve, PACE_MS))
  }
  if (perChat.asked || perChat.said) console.log(`  ${chatName || chatId}：别人 @ 负责人 ${perChat.asked} 条，负责人自己说 ${perChat.said} 句`)
  await new Promise((resolve) => setTimeout(resolve, PACE_MS))
}

console.log(`${dryRun ? '（只数不写）' : ''}近 ${days} 天，${totals.chats} 个群、${totals.messages} 条真人消息：${dryRun ? '该记' : '新记'}别人 @ 负责人 ${totals.asked} 条、负责人自己说 ${totals.said} 句；重复的（已在账里，或同一条在话题里又列了一遍）跳过 ${totals.skipped} 条${dryRun ? '' : `；人员画像补 / 改名字 ${totals.names} 个`}`)
if (failed.length) {
  console.error(`有 ${failed.length} 个群没拉全：\n${failed.map((line) => `  ${line}`).join('\n')}`)
  process.exit(1)
}
