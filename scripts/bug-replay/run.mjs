#!/usr/bin/env node
/**
 * 回放台入口（docs/plan/plan-bug-replay-2026-11-28.md）：拿 bug 表里现成的 bug 当新 case，在沙盒里真跑主路径 1–8 步。
 *   node scripts/bug-replay/run.mjs --dataset <数据集目录> --run <轮次名> [--bugs BUG-1,BUG-2] [--concurrency 3] [--slot-base 0] [--timeout-min 90] [--no-install] [--keep]
 *   （slot 决定沙盒的网关端口 3200+slot 和 PTC 端口平移，同时跑的几轮 slot 别重）
 *   node scripts/bug-replay/run.mjs --one <bug 编号> --dataset … --run … --slot <n>   （单条；上面那种按并发起这个）
 * 数据集：bugs.json（每条 bugNo / createdAt / title / cleanRecord / attachments / preBugCommit…）。
 * 产出：~/.bug-replay/runs/<数据集所属需求>/<轮次>/<bug 编号>/result.json（时间线、任务终态、外发、改动；沙盒不放工作区下，见 sandbox.mjs runDirOf），汇总见 score.mjs。
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { botRoot, fileBug, pollerReady, prepareSandbox, runDirOf, startSandbox, stopSandbox } from './sandbox.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const opt = (name, fallback = null) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
const datasetDir = resolve(opt('--dataset', join(botRoot, '..', 'lark-bot', 'runtime', 'lark-replay', 'PR-02374', 'dataset')))
const runName = opt('--run', new Date().toISOString().slice(0, 16).replace(/[:T]/g, ''))
const runsDir = runDirOf({ datasetDir, runName })
const project = opt('--project', 'PR-02374')
const timeoutMs = Number(opt('--timeout-min', 90)) * 60_000
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const readJson = (path, fallback = null) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}
const bugs = readJson(join(datasetDir, 'bugs.json'), [])
const log = (bugNo) => (text) => console.log(`${new Date().toISOString().slice(11, 19)} [${bugNo}] ${text}`)

const TERMINAL = new Set(['no_change_needed', 'waiting_confirmation', 'blocked', 'failed', 'superseded', 'cancelled'])
const DONE = new Set(['done', 'done_with_warnings'])
const TIMELINE_RE = /claimed|分诊|分析|并行修|routing|已合进|合并队列|合回|收口自测|最终复验|未完成|自动发|发版|自测|修复中|待推版|续会话|执行异常|⛔|⚠|Error|✖/

const tasksOf = (sandbox) => {
  const dir = join(sandbox.runtime, 'lark-tasks')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => readJson(join(dir, name))).filter(Boolean)
}
const logText = (sandbox, name) => {
  try {
    return readFileSync(join(sandbox.root, 'logs', `${name}.log`), 'utf8')
  } catch {
    return ''
  }
}

// 跑到哪了：任务终态 + 收口自测的结论行。done 了还要等合并队列和收口自测（第 7、8 步）。
const progressOf = (sandbox) => {
  const tasks = tasksOf(sandbox).filter((t) => t.source === 'lark-bugtable')
  const main = tasks.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0] || null
  const worker = logText(sandbox, 'worker')
  const waveEnd = [...worker.matchAll(/收口自测：\S+ (\S+) (green|red|unverified|skipped|failed|returned|blocked|none)/g)].at(-1) || null
  return { main, tasks, waveEnd, worker }
}

const collect = ({ sandbox, bug, filedAt, reason }) => {
  const { main, tasks, waveEnd, worker } = progressOf(sandbox)
  const git = (cwd, gitArgs) => {
    try {
      return execFileSync('git', ['-C', cwd, ...gitArgs], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()
    } catch (error) {
      return `(git 失败：${String(error.message).slice(0, 200)})`
    }
  }
  const base = sandbox.refs[`feature/${project}`]
  const commits = git(sandbox.worktree, ['log', '--format=%h %s', `${base}..HEAD`])
  const diff = git(sandbox.worktree, ['diff', `${base}..HEAD`])
  writeFileSync(join(sandbox.root, 'fix.diff'), diff)
  // 没合进需求分支的（卡在终检 / 没提交）：看隔离 worktree 里的改动
  const hotfixRoot = join(sandbox.home, 'github', '.lark-hotfix')
  const hotfix = existsSync(hotfixRoot) ? readdirSync(hotfixRoot).map((name) => {
    const dir = join(hotfixRoot, name)
    return { dir, status: git(dir, ['status', '--short']).split('\n').slice(0, 40), diffStat: git(dir, ['diff', 'HEAD', '--stat']).split('\n').slice(-1)[0] }
  }) : []
  const outbox = (() => {
    try {
      return readFileSync(join(sandbox.fake, 'outbox.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    } catch {
      return []
    }
  })()
  const calls = (() => {
    try {
      return readFileSync(join(sandbox.fake, 'calls.log'), 'utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  })()
  const timeline = ['poller', 'gateway', 'worker'].flatMap((name) => logText(sandbox, name).split('\n').filter((line) => /^\d\d-\d\d \d\d:\d\d:\d\d/.test(line) && TIMELINE_RE.test(line)).map((line) => `${line.slice(0, 18)} [${name}] ${line.slice(19, 400)}`)).sort()
  const auditsDir = join(sandbox.runtime, 'lark-audits')
  const audits = existsSync(auditsDir) ? readdirSync(auditsDir, { recursive: true }).filter((name) => String(name).endsWith('.json')).map((name) => join(auditsDir, String(name))) : []
  const result = {
    bugNo: bug.bugNo,
    title: bug.title,
    createdAt: bug.createdAt,
    run: runName,
    botHead: execFileSync('git', ['-C', botRoot, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(),
    filedAt,
    endedAt: new Date().toISOString(),
    endReason: reason,
    refs: sandbox.refs,
    task: main ? { id: main.id, status: main.status, epoch: main.epoch, createdAt: main.createdAt, claimedAt: main.claimedAt, updatedAt: main.updatedAt, noChangeReason: main.noChangeReason || null, owner: main.owner || null, outcome: main.outcome || null, result: String(main.result || '').slice(0, 3000), executionHistory: main.executionHistory || [] } : null,
    otherTasks: tasks.filter((t) => t !== main).map((t) => ({ id: t.id, status: t.status, summary: t.summary })),
    waveEnd: waveEnd ? { env: waveEnd[1], status: waveEnd[2], line: waveEnd[0] } : null,
    commits: commits ? commits.split('\n') : [],
    diffFiles: git(sandbox.worktree, ['diff', '--name-only', `${base}..HEAD`]).split('\n').filter(Boolean),
    hotfix,
    table: readJson(join(sandbox.fake, 'table.json'))?.records?.[0]?.fields || null,
    outbox: outbox.map(({ at, kind, ...rest }) => ({ at, kind, chatId: rest.chatId, userId: rest.userId, recordId: rest.recordId, patch: rest.patch, content: String(rest.content || rest.markdown || '').slice(0, 2000), title: rest.title })),
    unknownCalls: outbox.filter((o) => o.kind === 'unknown').map((o) => (o.argv || []).join(' ').slice(0, 200)).slice(0, 20),
    larkCalls: calls.length,
    timeline,
    errors: worker.split('\n').filter((line) => /执行异常|Error:|⛔|✖/.test(line)).slice(0, 30).map((line) => line.slice(0, 300)),
    audits,
  }
  writeFileSync(join(sandbox.root, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
  return result
}

const runOne = async ({ bugNo, slot }) => {
  const say = log(bugNo)
  const bug = bugs.find((b) => b.bugNo === bugNo)
  if (!bug) throw new Error(`数据集里没有 ${bugNo}`)
  const root = join(runsDir, bugNo)
  // 同一轮可以开几个入口一起领（--slot-base 不同）：沙盒目录就是领单记号，别人领了就跳过；--rerun 才清掉重跑
  if (existsSync(root)) {
    if (!args.includes('--rerun')) return say('别的入口已经在跑 / 跑过，跳过')
    rmSync(root, { recursive: true, force: true })
  }
  mkdirSync(root, { recursive: true })
  const t0 = Date.now()
  const sandbox = prepareSandbox({ bug, project, root, slot, datasetDir, install: !args.includes('--no-install'), log: say })
  say(`沙盒好了（${Math.round((Date.now() - t0) / 1000)} 秒）`)
  startSandbox(sandbox)
  let filedAt = null
  let reason = 'timeout'
  try {
    for (let i = 0; i < 60 && !pollerReady(sandbox); i += 1) await sleep(5000)
    if (!pollerReady(sandbox)) throw new Error('poller 5 分钟没初始化通知断点（看 logs/poller.log）')
    filedAt = fileBug({ sandbox, bug, title: bug.title })
    say('已提 bug')
    const deadline = Date.now() + timeoutMs
    let doneAt = null
    let terminalAt = null
    let lastStatus = null
    while (Date.now() < deadline) {
      await sleep(15_000)
      const { main, waveEnd } = progressOf(sandbox)
      if (main?.status !== lastStatus) {
        lastStatus = main?.status
        say(`任务 ${main?.status || '还没建'}`)
      }
      if (main && TERMINAL.has(main.status)) {
        terminalAt ||= Date.now()
        if (Date.now() - terminalAt > 120_000) {
          reason = `terminal:${main.status}`
          break
        }
      }
      if (main && DONE.has(main.status)) {
        doneAt ||= Date.now()
        if (waveEnd) {
          reason = `wave:${waveEnd[2]}`
          await sleep(60_000)
          break
        }
        if (Date.now() - doneAt > 40 * 60_000) {
          reason = 'done-no-wave'
          break
        }
      }
    }
  } catch (error) {
    reason = `error:${String(error.message).slice(0, 200)}`
  } finally {
    const result = collect({ sandbox, bug, filedAt, reason })
    say(`收工：${reason}；任务 ${result.task?.status || '无'}；改动 ${result.diffFiles.length} 个文件；外发 ${result.outbox.length} 条`)
    if (!args.includes('--keep')) stopSandbox(sandbox)
  }
}

const runAll = async () => {
  const wanted = (opt('--bugs') || '').split(',').map((s) => s.trim()).filter(Boolean)
  const list = wanted.length ? wanted : bugs.filter((b) => b.replay !== false).map((b) => b.bugNo)
  const concurrency = Number(opt('--concurrency', 3))
  mkdirSync(runsDir, { recursive: true })
  console.log(`回放 ${list.length} 条，并发 ${concurrency}，结果在 ${runsDir}`)
  const queue = [...list]
  const slotBase = Number(opt('--slot-base', 0))
  const slots = Array.from({ length: concurrency }, (_, i) => slotBase + i)
  await Promise.all(slots.map(async (slot) => {
    while (queue.length) {
      const bugNo = queue.shift()
      await new Promise((done) => {
        const child = spawn(process.execPath, [join(here, 'run.mjs'), '--one', bugNo, '--slot', String(slot), '--dataset', datasetDir, '--run', runName, ...args.filter((a) => ['--no-install', '--keep', '--rerun'].includes(a)), '--timeout-min', String(timeoutMs / 60_000), '--project', project], { stdio: 'inherit' })
        child.on('exit', done)
      })
    }
  }))
  console.log(`全部收工：${runsDir}`)
}

if (opt('--one')) runOne({ bugNo: opt('--one'), slot: Number(opt('--slot', 0)) }).catch((error) => {
  console.error(error)
  process.exit(1)
})
else runAll()
