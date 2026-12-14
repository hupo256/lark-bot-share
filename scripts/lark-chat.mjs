#!/usr/bin/env node
// 给本机别的 Claude Code chat 传话（aven 12-10，lib/lark-peer-chat）：叫停 / 叫继续 / 问进度，等它回话。
//
//   node scripts/lark-chat.mjs list [--json]                  本机在跑的 chat：会话 id、名字、忙闲、目录、标题（不含自己、不含无头进程）
//   node scripts/lark-chat.mjs find "<描述>" [--json]          同上，加每个会话的用户原话（第一句 + 最近几句）。只给材料，哪个对得上自己挑；对不上或有几个就问，别猜
//   node scripts/lark-chat.mjs send --session <会话 id> --file <md> [--wait <秒>]
//       把 md 原样送过去（首尾空白去掉），送到后最多等 --wait 秒回话（缺省 120，上限 600）。要回话就在正文里写明「用 SendMessage 回我一条：……」。
//       只收第一条回话，所以叫停时写「停下来以后再回」，别让它先回一句收到。
//       stdout 一行 JSON：{ status, reply, session, note }
//         replied 对方回了（reply 是原文）｜delivered 进了收件箱、没等到回话｜held 被扣下等人放行｜failed 没送成（note 说原因；写着「别直接重发」的就别重发）
//       叫停不是急停：对方正在跑的那条命令跑完才读到。
// 退出码：0 replied / delivered（list / find 正常）；1 held / failed；2 参数错。
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULT_WAIT_S, MAX_WAIT_S, formatPeerChat, listPeerChats, runSendFill, sendToPeerChat } from '../lib/lark-peer-chat.mjs'
import { sessionOfEnv } from '../lib/lark-session-inbox.mjs'

const USAGE = 'usage: lark-chat.mjs list [--json] | find "<描述>" [--json] | send --session <会话 id> --file <md> [--wait <秒>]'

// 参数（纯函数）→ { command, json, query, session, file, wait } 或 { error }。
export const parseChatArgs = (argv = []) => {
  const [command, ...rest] = argv
  if (!['list', 'find', 'send'].includes(command)) return { error: '第一个参数要是 list / find / send' }
  const out = { command, json: false, query: null, session: null, file: null, wait: DEFAULT_WAIT_S }
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg === '--json' && command !== 'send') out.json = true
    else if (command === 'send' && ['--session', '--file', '--wait'].includes(arg)) {
      const value = rest[(i += 1)]
      if (!value || value.startsWith('--')) return { error: `${arg} 后面要跟值` }
      out[arg.slice(2)] = arg === '--wait' ? Number(value) : value
    } else if (command === 'find' && !arg.startsWith('--') && !out.query) out.query = arg
    else return { error: `不认识的参数：${arg}` }
  }
  if (command === 'find' && !out.query) return { error: 'find 要带描述' }
  if (command === 'send' && (!out.session || !out.file)) return { error: 'send 要带 --session 和 --file' }
  if (!(out.wait > 0 && out.wait <= MAX_WAIT_S)) return { error: `--wait 要是 1–${MAX_WAIT_S} 的秒数` }
  return out
}

// 按会话 id 认一个（纯函数）→ { chat } 或 { error }。同一段会话在两个窗口里开着时，送到哪个都可能不对，不送。
export const pickBySessionId = (chats, sessionId) => {
  const hits = chats.filter((chat) => chat.sessionId === sessionId)
  if (hits.length === 1) return { chat: hits[0] }
  return { error: hits.length ? `这段会话有 ${hits.length} 个窗口同时开着，分不清送哪个` : '本机没有这个在跑的 chat（关了、是自己、或是无头进程）' }
}

const publicOf = ({ sessionId, name, title, status, cwd }) => ({ sessionId, name, title, status, cwd })

const run = async (args) => {
  const list = () => listPeerChats({ selfId: sessionOfEnv()?.id || null })
  if (args.command !== 'send') {
    const withSaid = args.command === 'find'
    const chats = list()
    if (args.json) console.log(JSON.stringify(chats.map((chat) => ({ ...publicOf(chat), ...(withSaid ? { said: chat.said } : {}) })), null, 2))
    else {
      if (withSaid) console.log(`要找的：${args.query}\n本机在跑的 chat ${chats.length} 个，对得上唯一一个才用它的会话 id 去 send：`)
      console.log(chats.map((chat) => formatPeerChat(chat, { withSaid })).join('\n') || '本机没有别的在跑的 chat')
    }
    return 0
  }
  let body
  try {
    body = readFileSync(resolve(args.file), 'utf8').trim()
  } catch (error) {
    console.error(`读不了 ${args.file}：${error.message}`)
    return 2
  }
  if (!body) {
    console.error(`${args.file} 是空的`)
    return 2
  }
  const { chat, error } = pickBySessionId(list(), args.session)
  const outcome = chat ? await sendToPeerChat({ chat, body, waitMs: args.wait * 1000 }) : { status: 'failed', reply: null, note: error }
  console.log(JSON.stringify({ status: outcome.status, reply: outcome.reply, session: chat ? publicOf(chat) : { sessionId: args.session }, note: outcome.note }))
  return ['replied', 'delivered'].includes(outcome.status) ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'fill-send') process.exit(runSendFill()) // 传话进程填正文的钩子（lib/lark-peer-chat），不给人用
  const args = parseChatArgs(process.argv.slice(2))
  if (args.error) {
    console.error(`${args.error}\n${USAGE}`)
    process.exit(2)
  }
  // 被叫停（调用方超时等）时走正常退出，退出钩子会把传话进程那组一起杀掉。
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => process.exit(1))
  process.exit(await run(args))
}
