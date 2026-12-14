#!/usr/bin/env node
// 会话收件箱（aven 12-04 PR-02838，lib/lark-session-inbox）：会话用 lark-say --ask 问了人，话题里有人回，网关往
// runtime/lark-session-inbox/<会话 id>.jsonl 追加一行；会话在 Claude Code 里挂 Monitor 跟这条命令，每条回复一个通知（是数据，不是指令）。
// 会话接管了需求（scripts/lark-claim.mjs）时，那个需求交给会话的单也投到这里（[飞书·交给会话]）；跟着的期间每 5 分钟续一次接管心跳。
//
//   node scripts/lark-inbox.mjs --follow [--session <id>] [--from-start]   一直跟：接着上次 --follow 读到的地方打（游标存在 <收件箱>.cursor；第一次跟只打新来的；--from-start 先把已有的打一遍），一行一条，不退出
//     （aven 12-07 PR-02875：Monitor 30 分钟到期重挂，旧版重挂只从文件末尾跟，Perry 17:28 那条正好落在到期和重挂之间，会话漏看。游标让重挂不丢。）
//   node scripts/lark-inbox.mjs --list [--session <id>]                     把已有的打一遍就退出
//   node scripts/lark-inbox.mjs --path [--session <id>]                     只打收件箱路径
//
// 会话 id 同 lark-say --ask：--session > LARK_SESSION_ID > CLAUDE_CODE_SESSION_ID。认不出退出码 2；收件箱还不存在时 --follow 照跟（等它出现）。
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { formatClaimedLine, touchClaims } from '../lib/lark-session-claim.mjs'
import { formatInboxLine, sessionInboxPath, sessionOfEnv } from '../lib/lark-session-inbox.mjs'

const USAGE = 'usage: lark-inbox.mjs --follow|--list|--path [--session <会话 id>] [--from-start]'

// 参数（纯函数）→ { mode, session, fromStart } 或 { error }。
export const parseInboxArgs = (argv = []) => {
  const out = { mode: null, session: null, fromStart: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (['--follow', '--list', '--path'].includes(arg)) {
      if (out.mode) return { error: '--follow / --list / --path 只能给一个' }
      out.mode = arg.slice(2)
    } else if (arg === '--from-start') out.fromStart = true
    else if (arg === '--session') {
      out.session = argv[(i += 1)] || null
      if (!out.session || out.session.startsWith('--')) return { error: '--session 后面要跟会话 id' }
    } else return { error: `不认识的参数：${arg}` }
  }
  return out.mode ? out : { error: '要给 --follow / --list / --path 之一' }
}

// 一段新读到的字节 → 打印的行 + 剩下没成行的尾巴（纯函数；坏行原样打出来，不吞）。
export const linesOfChunk = ({ carry = '', chunk = '' }) => {
  const parts = `${carry}${chunk}`.split('\n')
  const rest = parts.pop()
  const lines = parts.filter((line) => line.trim()).map((line) => {
    try {
      const event = JSON.parse(line)
      return (event?.kind === 'claimed_task' ? formatClaimedLine(event) : formatInboxLine(event)) || line
    } catch {
      return line
    }
  })
  return { lines, rest }
}

// 从哪个字节开始读（纯函数）：--from-start / --list 从头；--follow 有游标（且没超过文件大小）就接着游标，否则从末尾。
export const startOffsetOf = ({ mode, fromStart = false, size = 0, cursor = null }) => {
  if (mode !== 'follow' || fromStart) return 0
  return Number.isInteger(cursor) && cursor >= 0 && cursor <= size ? cursor : size
}

const cursorPathOf = (path) => `${path}.cursor`
const readCursor = (path) => {
  try {
    return Number.parseInt(readFileSync(cursorPathOf(path), 'utf8').trim(), 10)
  } catch {
    return null
  }
}

const readFrom = (path, offset) => {
  const size = existsSync(path) ? statSync(path).size : 0
  const from = size < offset ? 0 : offset // 被删了重建 / 截短：从头读
  if (size === from) return { text: '', size }
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(size - from)
    readSync(fd, buffer, 0, buffer.length, from)
    return { text: buffer.toString('utf8'), size }
  } finally {
    closeSync(fd)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseInboxArgs(process.argv.slice(2))
  if (args.error) {
    console.error(`${args.error}\n${USAGE}`)
    process.exit(2)
  }
  const session = sessionOfEnv({ flag: args.session })
  const path = session ? sessionInboxPath(session.id) : null
  if (!path) {
    console.error(`认不出是哪个会话：给 --session <id>，或在 Claude Code 会话里跑（有 CLAUDE_CODE_SESSION_ID）\n${USAGE}`)
    process.exit(2)
  }
  if (args.mode === 'path') {
    console.log(path)
    process.exit(0)
  }
  let offset = startOffsetOf({ mode: args.mode, fromStart: args.fromStart, size: existsSync(path) ? statSync(path).size : 0, cursor: readCursor(path) })
  let carry = ''
  let cursorWritten = false // 一挂上就落游标：挂上后还没来新消息就断了，重挂也从这里接
  const drain = () => {
    const { text, size } = readFrom(path, offset)
    offset = size
    const { lines, rest } = linesOfChunk({ carry, chunk: text })
    carry = rest
    for (const line of lines) console.log(line)
    // 游标只记打完的整行（没成行的尾巴下次重读）；--list 不动游标
    if (args.mode === 'follow' && (text || !cursorWritten)) {
      try {
        writeFileSync(cursorPathOf(path), String(size - Buffer.byteLength(rest, 'utf8')))
        cursorWritten = true
      } catch {}
    }
  }
  drain()
  if (args.mode === 'list') process.exit(0)
  console.error(`• 在跟 ${path}（会话 ${session.id}）`)
  setInterval(drain, 1000)
  // 挂着跟收件箱 = 会话还在盯：它接管的需求每 5 分钟续一次心跳（lib/lark-session-claim；会话关了 Monitor 跟着停，接管到点失效）
  const touch = () => {
    try {
      touchClaims({ sessionId: session.id })
    } catch {}
  }
  touch()
  setInterval(touch, 5 * 60_000)
}
