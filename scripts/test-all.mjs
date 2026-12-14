#!/usr/bin/env node
/**
 * 合并前跑一次全量（aven 2026-10-23）：全部测试 + 运行时间预算。改的过程中用 scripts/test-affected.mjs 只跑相关的。
 * 时间预算只在这里卡（合并前），不放进 bot 重启前的测试闸：机器忙时会变慢，不能因此让 bot 起不来。
 *
 * 测试多不多不按个数管（aven 11-16 撤了 it( 计数棘轮），按量出来的耗时管——这才是「测试越堆越慢」本身：
 *   · 每个测试文件单独起一个 node --test、逐个计时，并发 = CPU 数，上次最慢的先开跑（没记录按文件大小；并发下总时长由最慢的文件决定，它越早开越好）；
 *   · 两道预算：全量墙钟 ≤ --budget-ms（默认 18 秒）、单文件 ≤ --file-budget-ms（默认 12 秒）；超了点名最慢的几个文件；
 *   · 每次都打印最慢的 3 个文件，慢是怎么来的一眼看得见，不用等超线；
 *   · 每次往 runtime/lark-test-runs.jsonl 记一行（测试数 / 墙钟 / 最慢 3 个 / 各模块数 / 各层，lib/lark-test-growth），日报每周报一行增长，只报不拦。
 *   · 按层报（aven 12-02，lib/lark-test-tiers 按源码结构自动判守卫 / 单元 / 集成）：总结后多一行各层的文件数、测试数、耗时（各文件耗时之和）。
 *     只是报数：全量照旧每个文件都跑、慢的先开，绝不跳任何一层。
 * 用法：node scripts/test-all.mjs [--budget-ms 18000] [--file-budget-ms 10000] [--no-budget-gate]
 * 临时目录残留（12-02）：每个测试文件的子进程用自己的 TMPDIR（本次的总目录 lbt-* 下按文件分一格），跑完哪个文件的格里还有东西就点名
 * （测试建了临时目录没删——改用 __tests__/support/tmp-dir.mjs 的 tmpDir），然后整个总目录删掉。只提示、不改退出码；
 * 判定只看本次子进程建的，别的工作区 / 进程同时在用系统临时目录不受影响。
 * 退出码：0 全过；1 有失败；3 全过但超了时间预算。--no-budget-gate：超预算照样点名，但退出 0——给自修验收、发布到 Mac mini 这类
 * 「只看对不对」的闸用（aven 11-24：sf-20261123-mailchainupops 757 个全过，只因后台限速单文件 95 秒超 12 秒被整单作废）。
 */
import { spawn, spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildRunEntry, recordTestRun } from '../lib/lark-test-growth.mjs'
import { renderTiersLine, summarizeTiers, tierMapOf } from '../lib/lark-test-tiers.mjs'
import { createTestTmp, entriesOf, LEAK_HINT, prefixSummary } from '../lib/lark-test-tmp.mjs'
import { withDirectGit } from '../lib/lark-direct-git.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const childEnv = withDirectGit()
const args = process.argv.slice(2)
const numArg = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && Number(args[index + 1]) > 0 ? Number(args[index + 1]) : fallback
}
// 10-23 热跑 11.3–11.4 秒、冷启动一次 15.0 秒；预算按冷启动留余量，抖一下不该算超。
// 单文件 12 秒：11-16 逐文件实测最慢 lark-self-fix 8–9 秒（它就是全量墙钟的关键路径）、其余 ≤ 5.8 秒；留出机器忙时的抖动，单个文件超过它全量也守不住。
const budgetMs = numArg('--budget-ms', 18_000)
const fileBudgetMs = numArg('--file-budget-ms', 12_000)
const budgetGate = !args.includes('--no-budget-gate')

const testsDir = resolve(root, '__tests__')
// 慢的先跑：按上一次实测的逐文件耗时排（存在系统临时目录，只是排序提示，读不到 / 坏了就当没有）；没记过的文件（新文件、第一次跑）
// 排最前、彼此按文件大小。12-02 改：原来只按文件大小，拆小的真 git 文件（lark-worker-git-timeout 2.5 秒、只有 4 KB）排到最后才开，
// 别的都跑完了还在等它一个，白白多 1–2 秒。
const timingsFile = join(tmpdir(), 'lark-bot-test-all-timings.json')
const readTimings = () => {
  try {
    const parsed = JSON.parse(readFileSync(timingsFile, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}
const lastMs = readTimings()
const files = readdirSync(testsDir).filter((name) => name.endsWith('.test.mjs'))
  .map((name) => ({ name, size: statSync(resolve(testsDir, name)).size, ms: Number(lastMs[name]) > 0 ? Number(lastMs[name]) : Infinity }))
  .sort((a, b) => (b.ms - a.ms) || (b.size - a.size))
  .map(({ name }) => name)

// 本次的临时总目录（lib/lark-test-tmp，和排空自检同一套）：每个测试文件一格当 TMPDIR
const testTmp = createTestTmp()
process.on('exit', testTmp.remove)
process.on('SIGINT', () => process.exit(130))
const slotOf = (name) => name.replace(/\.test\.mjs$/, '')

const runFile = (name) => new Promise((done) => {
  const started = Date.now()
  const child = spawn(process.execPath, ['--test', `__tests__/${name}`], { cwd: root, env: { ...childEnv, TMPDIR: testTmp.slot(slotOf(name)) } })
  let out = ''
  child.stdout.on('data', (chunk) => { out += chunk })
  child.stderr.on('data', (chunk) => { out += chunk })
  child.on('close', (code) => {
    const pick = (key) => Number((out.match(new RegExp(`^ℹ ${key} (\\d+)`, 'm')) || [])[1] || 0)
    done({ name, ms: Date.now() - started, code, tests: pick('tests'), pass: pick('pass'), fail: pick('fail'), out })
  })
})

const started = Date.now()
const results = []
const queue = [...files]
const worker = async () => {
  for (let name = queue.shift(); name; name = queue.shift()) results.push(await runFile(name))
}
await Promise.all(Array.from({ length: Math.min(availableParallelism(), files.length) }, worker))
const elapsed = Date.now() - started
// 记下这次的逐文件耗时给下次排序（先写临时文件再改名，几个工作区同时跑也不会读到半截；写不了就算了）
try {
  const tmp = `${timingsFile}.${process.pid}`
  writeFileSync(tmp, JSON.stringify(Object.fromEntries(results.map((item) => [item.name, item.ms]))))
  renameSync(tmp, timingsFile)
} catch {}
// 各文件属于哪层（lib/lark-test-tiers，按源码结构判；只用来报数和记账，不影响上面跑了哪些）
const tierOf = tierMapOf({ root, names: files })
const tiers = summarizeTiers({ files: results, tierOf: (name) => tierOf[name] })
// 测试增长记账（lib/lark-test-growth，aven 12-02，只报不拦）：记进本工作区的 runtime/lark-test-runs.jsonl；node --test 里不记。
recordTestRun({
  entry: buildRunEntry({
    at: new Date().toISOString(),
    head: String(spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout || '').trim() || null,
    source: 'test-all',
    files: results.map(({ name, tests, fail, ms, code }) => ({ name, tests, fail: fail || (code !== 0 ? 1 : 0), ms })),
    wallMs: elapsed,
    tiers,
  }),
})

const sum = (key) => results.reduce((total, item) => total + item[key], 0)
const slowest = [...results].sort((a, b) => b.ms - a.ms)
const secs = (ms) => (ms / 1000).toFixed(1)
const top = (list) => list.map((item) => `${item.name} ${secs(item.ms)} 秒`).join('、')
const failed = results.filter((item) => item.code !== 0)
// 各文件的临时格里还剩什么：按文件点名，带前缀和个数；然后整个总目录删掉
const leftovers = results.map(({ name }) => ({ name, entries: entriesOf(join(testTmp.root, slotOf(name))) })).filter((item) => item.entries.length)
const leakCount = leftovers.reduce((total, item) => total + item.entries.length, 0)
const leakLine = leakCount
  ? `临时目录残留 ${leakCount} 个（${LEAK_HINT}；已随本次总目录删掉，但直接 node --test 时会留在系统临时目录）：${leftovers.map((item) => `${item.name}（${prefixSummary(item.entries)}）`).join('、')}`
  : null
testTmp.remove()

const summary = `测试 ${sum('tests')} 个（${files.length} 个文件）：通过 ${sum('pass')}，失败 ${sum('fail')}；全量用时 ${secs(elapsed)} 秒（预算 ${budgetMs / 1000} 秒）；最慢：${top(slowest.slice(0, 3))}\n${renderTiersLine(tiers)}`

if (failed.length) {
  // 只摘失败的：✖ 开头的用例 / 套件，和紧跟的断言说明（通过的用例名里带 Error 字样的不要）；按文件分组，知道是哪个文件挂的。
  for (const item of failed) {
    console.log(`── ${item.name}（退出码 ${item.code}）`)
    console.log(item.out.split('\n').filter((line) => /^\s*✖|AssertionError|ERR_[A-Z_]+|▶ .* ◀/.test(line)).slice(0, 40).join('\n') || item.out.slice(-2000))
  }
  console.log(summary)
  if (leakLine) console.log(leakLine)
  process.exit(1)
}
console.log(summary)
if (leakLine) console.log(leakLine)
const overFiles = slowest.filter((item) => item.ms > fileBudgetMs)
if (elapsed > budgetMs || overFiles.length) {
  const reasons = [
    elapsed > budgetMs ? `全量 ${secs(elapsed)} 秒超过预算 ${budgetMs / 1000} 秒（最慢：${top(slowest.slice(0, 5))}）` : null,
    overFiles.length ? `单文件超过 ${fileBudgetMs / 1000} 秒：${top(overFiles)}` : null,
  ].filter(Boolean)
  console.log(`超过运行时间预算：${reasons.join('；')}。先看点名的文件：能并发的改并发、能用纯函数测的别起真子进程、拆成两个文件也能并行；确实要放宽就改这里的预算并写明原因`)
  if (budgetGate) process.exit(3)
}
