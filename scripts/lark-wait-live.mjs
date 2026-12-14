#!/usr/bin/env node
/**
 * 等一个提交上线：合进运行分支后跑它，等到排空重启把这个提交带上线（runtime/lark-deployed-head.json 的 HEAD 包含它）为止。
 * 会话合完代码要「核实上线」时用它，不再在命令行里现拼 shell 循环（aven 12-01：现拼的那个日期比较在 zsh 里写错，一直报语法错误）。
 *
 *   node scripts/lark-wait-live.mjs [<提交，默认 HEAD>] [--timeout-min 40] [--interval-sec 15]
 *
 * 只看本次开始之后 worker.log 里的排空重启记录：
 *   退出码 0 已上线（打印上线的 HEAD 和最近几行排空重启记录）；
 *          2 自检红到按红处理 / 发起重启都没生效（这一版不会自己上线了，要修或手动 lark-bot restart）；
 *          3 等超时（还在等合并窗口 / 在飞任务，或运行目录不干净）；1 参数错 / 提交不存在。
 * 自检红第一次、自检超时只算过程（排空重启会自己重试），不退出。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { larkBotRoot, larkDeployedHeadPath } from '../lib/lark-paths.mjs'

const WORKER_LOG = join(homedir(), 'Library', 'Logs', 'acme-lark', 'worker.log')
const DRAIN_TAG = '排空重启：'

// worker.log 行首时刻「12-01 13:42:03.659」→ 毫秒（年份取 now 的；跨年时 12 月的行算去年）。认不出返回 null。纯函数。
export const logLineAt = (line, now = Date.now()) => {
  const match = /^(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?/.exec(String(line))
  if (!match) return null
  const [, mm, dd, h, m, s, ms = '0'] = match
  const year = new Date(now).getFullYear()
  const at = new Date(year, Number(mm) - 1, Number(dd), Number(h), Number(m), Number(s), Number(ms.padEnd(3, '0'))).getTime()
  return at - now > 86_400_000 ? new Date(year - 1, Number(mm) - 1, Number(dd), Number(h), Number(m), Number(s)).getTime() : at
}

// 一行排空重启记录算不算「这一版不会自己上线了」：自检红到不重启（不是「先照常干活、几分钟后重跑」那次）、发起重启都没生效。纯函数。
export const isFinalFailure = (line) => {
  const text = String(line)
  if (!text.includes(DRAIN_TAG)) return false
  return /排空重启：自检红，不重启/.test(text) || /这一版不再重发/.test(text)
}

// 本次开始之后的排空重启记录。纯函数。
export const drainLinesSince = ({ text = '', sinceMs, now = Date.now() }) =>
  String(text).split('\n').filter((line) => line.includes(DRAIN_TAG) && (logLineAt(line, now) ?? -Infinity) >= sinceMs)

const parseArgs = (argv) => {
  const out = { commit: 'HEAD', timeoutMin: 40, intervalSec: 15 }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--timeout-min') out.timeoutMin = Number(argv[++i])
    else if (arg === '--interval-sec') out.intervalSec = Number(argv[++i])
    else if (arg.startsWith('--')) return { error: `不认识的参数 ${arg}` }
    else out.commit = arg
  }
  if (!(out.timeoutMin > 0) || !(out.intervalSec > 0)) return { error: '--timeout-min / --interval-sec 要是正数' }
  return out
}

const git = (args) => execFileSync('git', ['-C', larkBotRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
const isAncestor = (commit, head) => {
  try {
    execFileSync('git', ['-C', larkBotRoot, 'merge-base', '--is-ancestor', commit, head], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
const deployedHead = () => {
  try {
    return JSON.parse(readFileSync(larkDeployedHeadPath, 'utf8'))?.head || null
  } catch {
    return null
  }
}
const readLog = () => (existsSync(WORKER_LOG) ? readFileSync(WORKER_LOG, 'utf8') : '')
const tail = (lines, n = 4) => lines.slice(-n).join('\n')

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2))
  if (args.error) {
    console.error(`✖ ${args.error}\n用法：node scripts/lark-wait-live.mjs [<提交>] [--timeout-min 40] [--interval-sec 15]`)
    process.exit(1)
  }
  let commit
  try {
    commit = git(['rev-parse', '--verify', `${args.commit}^{commit}`])
  } catch {
    console.error(`✖ 提交 ${args.commit} 不存在`)
    process.exit(1)
  }
  const startedAt = Date.now() - 1000
  const deadline = startedAt + args.timeoutMin * 60_000
  console.error(`等 ${commit.slice(0, 8)} 上线（最多 ${args.timeoutMin} 分钟）…`)
  for (;;) {
    const head = deployedHead()
    if (head && isAncestor(commit, head)) {
      console.log(`✔ 已上线：线上 HEAD ${head.slice(0, 8)} 包含 ${commit.slice(0, 8)}`)
      const recent = drainLinesSince({ text: readLog(), sinceMs: startedAt })
      if (recent.length) console.log(tail(recent))
      process.exit(0)
    }
    const lines = drainLinesSince({ text: readLog(), sinceMs: startedAt })
    const failure = lines.findLast(isFinalFailure)
    if (failure) {
      console.log(`✖ 这一版不会自己上线：\n${failure}`)
      process.exit(2)
    }
    if (Date.now() >= deadline) {
      console.log(`… 等了 ${args.timeoutMin} 分钟还没上线（线上 HEAD ${String(head || '?').slice(0, 8)}）${lines.length ? `，最近的排空重启记录：\n${tail(lines)}` : '，这段时间 worker.log 没有排空重启记录'}`)
      process.exit(3)
    }
    await new Promise((resolve) => setTimeout(resolve, args.intervalSec * 1000))
  }
}
