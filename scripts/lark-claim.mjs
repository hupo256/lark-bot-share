#!/usr/bin/env node
// 会话接管需求（aven 12-04 PR-02838，lib/lark-session-claim）：会话盯着一个需求时告诉 bot / 分身别再跟，做完再交回去。
//
//   node scripts/lark-claim.mjs acquire --project PR-xxxx [--note "<在干嘛>"] [--ttl <分钟>] [--force] [--session <id>]
//   node scripts/lark-claim.mjs status  [--project PR-xxxx]                        谁在盯（不给 --project 列全部）
//   node scripts/lark-claim.mjs touch   [--session <id>]                           续心跳（这个会话盯着的都续；lark-say / lark-inbox --follow 会顺手续）
//   node scripts/lark-claim.mjs release --project PR-xxxx --done "<做完了什么>" | --handback [--force] [--session <id>]
//
// 接管期间：这个需求的改码单 bot 不开工、不私信 aven，挂成「交给会话」，往会话收件箱投一行（会话挂 node scripts/lark-inbox.mjs --follow 收）；
// 群里分身只贴表情。release 时交给会话的单要有个交代：--done 按 completed_elsewhere 结掉（说明 = 做完了什么），--handback 交还 bot 续跑。
// 会话 id：--session > LARK_SESSION_ID > CLAUDE_CODE_SESSION_ID，pid 记 CLAUDE_PID（会话关了接管自动失效）。默认 90 分钟没续心跳失效。
// 退出码：0 成了；1 别的会话盯着 / 网关结单没全成；2 参数错 / 认不出会话。
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defaultGatewayUrl } from '../lib/lark-constants.mjs'
import { createGatewayClient } from '../lib/lark-gateway-client.mjs'
import { sessionOfEnv } from '../lib/lark-session-inbox.mjs'
import { acquireClaim, claimLive, heldBySession, queuedUnderClaim, readClaim, releaseClaim, touchClaims } from '../lib/lark-session-claim.mjs'
import { readdirSync, existsSync } from 'node:fs'
import { larkSessionClaimsDir } from '../lib/lark-paths.mjs'

const USAGE = 'usage: lark-claim.mjs acquire|status|touch|release --project PR-xxxx [--note "<…>"] [--ttl <分钟>] [--done "<结果>"] [--handback] [--force] [--session <id>]'
const COMMANDS = ['acquire', 'status', 'touch', 'release']
const VALUE_FLAGS = ['--project', '--note', '--ttl', '--done', '--session']

// 参数（纯函数）→ { command, project, note, ttl, done, handback, force, session } 或 { error }。
export const parseClaimArgs = (argv = []) => {
  const [command, ...rest] = argv
  if (!COMMANDS.includes(command)) return { error: `第一个参数要是 ${COMMANDS.join(' / ')}` }
  const out = { command, force: false, handback: false }
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg === '--force') out.force = true
    else if (arg === '--handback') out.handback = true
    else if (VALUE_FLAGS.includes(arg)) {
      const value = rest[i + 1]
      if (value === undefined || value.startsWith('--')) return { error: `${arg} 后面要跟值` }
      out[arg.slice(2)] = value
      i += 1
    } else return { error: `不认识的参数：${arg}` }
  }
  if ((command === 'acquire' || command === 'release') && !out.project) return { error: `${command} 要带 --project PR-xxxx` }
  if (out.ttl !== undefined && !(Number(out.ttl) > 0)) return { error: '--ttl 要是正的分钟数' }
  if (command === 'release' && out.done && out.handback) return { error: '--done 和 --handback 只能给一个' }
  if (command !== 'release' && (out.done || out.handback)) return { error: '--done / --handback 只跟 release 一起用' }
  return out
}

const hhmm = (value) => {
  const at = new Date(value || '')
  return Number.isNaN(at.getTime()) ? '?' : `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}
const describe = (claim) => (claim ? `${claim.project} 由会话 ${claim.session.id}${claim.session.pid ? `（pid ${claim.session.pid}）` : ''} 从 ${hhmm(claim.startedAt)} 盯着，心跳 ${hhmm(claim.heartbeatAt)}${claim.note ? `：${claim.note}` : ''}${claimLive({ claim }) ? '' : '（已失效）'}` : '没人盯')

/**
 * release 时交给会话的单怎么交代（纯函数）：done → 交给它的 + 接管期间排着的都结；handback → 交给它的续跑（排着的放了就能领，不用管）；
 * 都没给且有单 → 拒绝（列出来）。返回 { close: [task], resume: [task], refuse: [task] }。
 */
export const releasePlanOf = ({ tasks = [], claim, sessionId, done = null, handback = false }) => {
  const held = heldBySession({ tasks, sessionId, project: claim?.project })
  const queued = claim ? queuedUnderClaim({ tasks, claim }) : []
  if (done) return { close: [...held, ...queued.filter((task) => !held.includes(task))], resume: [], refuse: [] }
  if (handback) return { close: [], resume: held, refuse: [] }
  return { close: [], resume: [], refuse: [...held, ...queued] }
}

const run = async (args) => {
  const session = sessionOfEnv({ flag: args.session, cwd: process.cwd() })
  if (args.command === 'status') {
    const ids = args.project ? [args.project] : existsSync(larkSessionClaimsDir) ? readdirSync(larkSessionClaimsDir).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)) : []
    if (!ids.length) console.log('没有会话在盯的需求')
    for (const id of ids) console.log(describe(readClaim(id)))
    return 0
  }
  if (!session) {
    console.error('✗ 认不出是哪个会话（没有 CLAUDE_CODE_SESSION_ID / LARK_SESSION_ID，也没给 --session）')
    return 2
  }
  if (args.command === 'touch') {
    const touched = touchClaims({ sessionId: session.id })
    console.log(touched.length ? `✓ 续上：${touched.join('、')}` : '这个会话没在盯需求')
    return 0
  }
  if (args.command === 'acquire') {
    const got = acquireClaim({ project: args.project, session, note: args.note, ttlMs: args.ttl ? Number(args.ttl) * 60_000 : null, force: args.force })
    if (got.error) {
      console.error(`✗ ${got.error}`)
      return 2
    }
    if (!got.ok) {
      console.error(`✗ ${describe(got.held)}；要换成这个会话接着做加 --force`)
      return 1
    }
    console.log(`✓ ${describe(got.claim)}${got.took ? `（顶掉了 ${got.took.session.id} 的）` : ''}`)
    console.error(`• 这个需求的改码单 bot 不开工、不私信 aven，交给你；群里来话投到收件箱：node ${fileURLToPath(new URL('./lark-inbox.mjs', import.meta.url))} --follow --session ${session.id}`)
    console.error(`• 做完：node ${fileURLToPath(import.meta.url)} release --project ${got.claim.project} --done "<做完了什么>"（交还 bot 用 --handback）`)
    return 0
  }
  // release
  const claim = readClaim(args.project)
  const client = createGatewayClient(defaultGatewayUrl)
  let tasks = []
  try {
    tasks = await client.listTasks()
  } catch (error) {
    console.error(`✗ 读不到网关的任务（${String(error?.message || error).slice(0, 120)}），先没放：交给会话的单得有个交代`)
    return 1
  }
  const plan = releasePlanOf({ tasks, claim, sessionId: session.id, done: args.done || null, handback: args.handback })
  if (plan.refuse.length) {
    console.error(`✗ 还有 ${plan.refuse.length} 张单交给了会话，放之前给个交代：--done "<做完了什么>" 结掉，或 --handback 交还 bot\n${plan.refuse.map((task) => `  - ${task.id}（${task.status}）${String(task.summary || '').slice(0, 60)}`).join('\n')}`)
    return 1
  }
  const released = releaseClaim({ project: args.project, sessionId: session.id, force: args.force })
  if (released.error) {
    console.error(`✗ ${released.error}`)
    return 2
  }
  if (!released.ok) {
    console.error(`✗ ${describe(released.held)}，不是这个会话的；确认要放加 --force`)
    return 1
  }
  let failed = 0
  for (const task of plan.close) {
    const out = await client.request(`/lark/tasks/${encodeURIComponent(task.id)}/close`, { method: 'POST', body: JSON.stringify({ closureReason: 'completed_elsewhere', note: `会话做完：${args.done}`, operator: 'cli' }) }).catch((error) => ({ ok: false, error: String(error?.message || error) }))
    if (!out?.ok) failed += 1
    console.log(`${out?.ok ? '✓ 结了' : '✗ 没结上'} ${task.id} ${String(task.summary || '').slice(0, 50)}${out?.hint ? `（⚠ ${out.hint}）` : out?.ok ? '' : `：${out?.error || '-'}`}`)
  }
  for (const task of plan.resume) {
    const out = await client.request(`/lark/tasks/${encodeURIComponent(task.id)}/resume`, { method: 'POST', body: JSON.stringify({ supplementText: '会话交还：按话题原来的要求接着做，先看同分支上会话已有的提交，在它之上做剩下的', operator: 'cli' }) }).catch((error) => ({ ok: false, error: String(error?.message || error) }))
    if (!out?.ok) failed += 1
    console.log(`${out?.ok ? '✓ 交还 bot' : '✗ 没交还上'} ${task.id} ${String(task.summary || '').slice(0, 50)}${out?.ok ? '' : `：${out?.error || '-'}`}`)
  }
  console.log(`✓ 放了 ${args.project}${released.released ? '' : '（本来就没人盯）'}`)
  return failed ? 1 : 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseClaimArgs(process.argv.slice(2))
  if (args.error) {
    console.error(`${args.error}\n${USAGE}`)
    process.exit(2)
  }
  process.exit(await run(args))
}
