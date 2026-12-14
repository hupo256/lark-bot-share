#!/usr/bin/env node
// 撤回出口发出去的消息（aven 11-30）：node scripts/lark-recall.mjs <om_...> [<om_...>…] [--chat <oc_...>]
// bug 表评论（12-01 收进出口）按发件簿里记的 reply_id（纯数字）撤：node scripts/lark-recall.mjs <reply_id>。
// 只撤发件簿里记着的（7 天内）；分身发的用负责人账号撤、bot 发的用 bot 撤（lib/lark-group-exit recallSent）。退出码：全撤成 0，有失败 1。
import { recallSent } from '../lib/lark-group-exit.mjs'

const argv = process.argv.slice(2)
const chatAt = argv.indexOf('--chat')
const chatId = chatAt >= 0 ? argv[chatAt + 1] : null
const ids = argv.filter((arg, i) => (arg.startsWith('om_') || /^\d{6,}$/.test(arg)) && (chatAt < 0 || i !== chatAt + 1))
if (!ids.length) {
  console.error('usage: lark-recall.mjs <om_... | bug 评论 reply_id> […] [--chat <oc_...>]')
  process.exit(2)
}
let failed = 0
for (const messageId of ids) {
  const res = await recallSent({ messageId, chatId })
  if (!res.ok) failed += 1
  console.log(res.ok ? `✓ 撤回 ${messageId}（${res.as === 'user' ? '负责人账号' : 'bot'}${res.repeated ? '，之前已撤' : ''}）` : `✗ ${messageId}：${res.reason}`)
}
process.exit(failed ? 1 : 0)
