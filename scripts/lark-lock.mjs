#!/usr/bin/env node
// worktree 写锁，人工会话这头（aven 12-04 PR-02838，lib/lark-worktree-lock）：bot 的单和会话别同时改一个 worktree。
//
//   node scripts/lark-lock.mjs status  [--worktree <dir>]                     谁拿着（没锁 / 拿着 / 已失效；别人拿着退出码 1）
//   node scripts/lark-lock.mjs acquire [--worktree <dir>] [--ttl <分钟>] [--note "<在干嘛>"] [--force] [--session <id>]
//   node scripts/lark-lock.mjs touch   [--worktree <dir>] [--ttl <分钟>] [--session <id>]  续心跳（只续自己拿着的；不给 --ttl 沿用原时长）
//   node scripts/lark-lock.mjs release [--worktree <dir>] [--force] [--session <id>]
//
// worktree 缺省：当前目录往上找到的 git worktree 根。持有者 = 这个会话（--session > LARK_SESSION_ID > CLAUDE_CODE_SESSION_ID，
// pid 记 CLAUDE_PID——会话关了锁自动失效）；认不出会话就用 pid-<当前 shell 父进程>。会话锁默认 60 分钟没续就失效（--ttl 改）。
// 拿着锁时 bot 要改这个 worktree 的单不领、排着，并私信 aven；放锁后下一轮就领。bot 正拿着时 acquire 失败，等它跑完再拿（别 --force 顶 bot）。
// 退出码：0 成了 / 没锁；1 别人拿着；2 参数错或不是 git worktree。
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { sessionOfEnv } from '../lib/lark-session-inbox.mjs'
import { SESSION_LOCK_TTL_MS, acquireLock, describeLock, lockPathOf, lockStatus, readLock, releaseLock, sameHolder, worktreeRootOf } from '../lib/lark-worktree-lock.mjs'

const USAGE = 'usage: lark-lock.mjs status|acquire|touch|release [--worktree <dir>] [--ttl <分钟>] [--note "<在干嘛>"] [--force] [--session <id>]'
const COMMANDS = ['status', 'acquire', 'touch', 'release']
const VALUE_FLAGS = ['--worktree', '--ttl', '--note', '--session']

// 参数（纯函数）→ { command, worktree, ttl, note, session, force } 或 { error }。
export const parseLockArgs = (argv = []) => {
  const [command, ...rest] = argv
  if (!COMMANDS.includes(command)) return { error: `第一个参数要是 ${COMMANDS.join(' / ')}` }
  const out = { command, force: false }
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg === '--force') out.force = true
    else if (VALUE_FLAGS.includes(arg)) {
      const value = rest[i + 1]
      if (value === undefined || value.startsWith('--')) return { error: `${arg} 后面要跟值` }
      out[arg.slice(2)] = value
      i += 1
    } else return { error: `不认识的参数：${arg}` }
  }
  if (out.ttl !== undefined && !(Number(out.ttl) > 0)) return { error: '--ttl 要是正的分钟数' }
  return out
}

// 会话持有者（纯函数）：认得出会话用会话 id + CLAUDE_PID；认不出用 pid-<ppid>（没有 pid，只靠心跳过期）。
export const sessionHolderOf = ({ env = process.env, flag, note, ppid = process.ppid }) => {
  const session = sessionOfEnv({ env, flag })
  return { holder: 'session', id: session?.id || `pid-${ppid}`, ...(session?.pid ? { pid: session.pid } : {}), ...(note ? { note } : {}) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseLockArgs(process.argv.slice(2))
  if (args.error) {
    console.error(`${args.error}\n${USAGE}`)
    process.exit(2)
  }
  const worktree = args.worktree ? resolve(args.worktree) : worktreeRootOf(process.cwd())
  if (!worktree || !lockPathOf(worktree)) {
    console.error(`✗ ${args.worktree || process.cwd()} 不在 git worktree 里（读不到 gitdir），没有锁可管`)
    process.exit(2)
  }
  const holder = sessionHolderOf({ flag: args.session, note: args.note })
  const current = readLock(lockPathOf(worktree))
  const status = lockStatus({ lock: current })
  const mine = sameHolder(current, holder)
  if (args.command === 'status') {
    console.log(`${worktree}：${status === 'free' ? '没锁' : `${status === 'stale' ? '已失效（下一个拿的会顶掉）' : mine ? '你拿着' : '锁着'}——${describeLock(current)}`}`)
    process.exit(status === 'held' && !mine ? 1 : 0)
  }
  if (args.command === 'touch' && !(mine && status === 'held')) {
    console.error(`✗ 你没拿着 ${worktree} 的锁（${status === 'free' ? '没锁' : describeLock(current)}）；要拿用 acquire`)
    process.exit(1)
  }
  // 续心跳不给 --ttl 就沿用原来的时长
  const ttlMs = args.ttl ? Number(args.ttl) * 60_000 : mine && Number(current?.ttlMs) > 0 ? Number(current.ttlMs) : SESSION_LOCK_TTL_MS
  if (!holder.note && mine && current.note) holder.note = current.note
  if (args.command === 'release') {
    const out = releaseLock({ worktree, holder, force: args.force })
    if (!out.ok) {
      console.error(`✗ 没放：${describeLock(out.held)}。不是你的锁；确认要放加 --force`)
      process.exit(1)
    }
    console.log(`✓ ${worktree} ${out.released ? '已放锁' : '本来就没锁'}`)
    process.exit(0)
  }
  const out = acquireLock({ worktree, holder, ttlMs, force: args.force })
  if (!out.ok) {
    console.error(`✗ 没拿到：${describeLock(out.held)}。${out.held?.holder === 'bot' ? 'bot 在改，等它跑完（node scripts/lark-lock.mjs status 看）再拿' : '等对方放锁，或确认后加 --force'}`)
    process.exit(1)
  }
  if (out.took) console.error(`（顶掉了：${describeLock(out.took.lock)}）`)
  console.log(`✓ ${worktree} 锁在你手上（${holder.id}），${Math.round(ttlMs / 60_000)} 分钟没续就失效；改完 node ${fileURLToPath(import.meta.url)} release`)
}
