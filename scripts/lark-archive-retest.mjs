#!/usr/bin/env node
/**
 * 按用例账复测一次（docs/plan/plan-fast-accurate-cheap-2026-11-21.md 3.3），不经网关、不建任务、不发任何飞书消息：
 * 直接调 worker 用的同一个编排（lib/lark-archive-retest-run.mjs runArchiveRetest），打印挑了哪些用例、为什么、跑的结果和各段用时。
 *
 *   node scripts/lark-archive-retest.mjs <需求号> --env <dev|test> [--merge <合并提交>] [--as-of <ISO 时间>] [--plan-only] [--json]
 *     --merge：模拟「这次合并部署后的复测」（等同部署复测任务的 deployRetest.mergeSha）；不给就按 origin/<环境> 当部署提交（同群里的实测单）。
 *     --plan-only：只出计划（git diff + 挑用例），不登录、不跑 spec。
 *     --as-of <ISO 时间>：按那个时刻的用例账出计划（at 晚于它的用例行不读），用来原样重放某一轮复测量提速
 *       （跑过一轮后结论已记到这次部署的提交上，同一条命令再跑就什么都不挑了）。结果照常由 selftest 记进账。
 * 跑 spec 是真跑（dev / test 业务写放开）；结果由 selftest 自己记进用例账。配置读 runtime/lark-bot.local.json（LARK_RUNTIME_DIR 可指别处）。
 */
import { readFileSync } from 'node:fs'

import { withPtcEnvs } from '../lib/lark-env-sites.mjs'
import { P2C_ARCHIVE_LIB, importShared, larkLocalConfigPath } from '../lib/lark-paths.mjs'
import { needsModel, retestReportItems, retestSummaryLine } from '../lib/lark-archive-retest.mjs'
import { runArchiveRetest } from '../lib/lark-archive-retest-run.mjs'

const args = process.argv.slice(2)
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null)
const projectId = args[0] && !args[0].startsWith('--') ? args[0] : null
const env = opt('--env')
if (!projectId || !env) {
  console.error('用法：node scripts/lark-archive-retest.mjs <需求号> --env <dev|test> [--merge <合并提交>] [--as-of <ISO 时间>] [--plan-only] [--json]')
  process.exit(2)
}
let localConfig = {}
try {
  localConfig = withPtcEnvs(JSON.parse(readFileSync(larkLocalConfigPath, 'utf8')))
} catch {
  console.warn(`⚠ 读不到 ${larkLocalConfigPath}：不登录 C 端 / 后台（selftest 会把要登录的 spec 记 not-covered）`)
}
const mergeSha = opt('--merge')
const task = mergeSha
  ? { id: 'sim-retest', project: projectId, deployRetest: { env, mergeSha }, contract: { deliverable: 'verification' }, envTargets: [env] }
  : { id: 'sim-verify', project: projectId, contract: { deliverable: 'verification' }, envTargets: [env] }
// --plan-only 也照样核部署（只读 GET），但不往 browser-specs 里写冒烟 spec、不跑 spec、冒烟不下结论
const planOnly = args.includes('--plan-only')
const deps = {}
const asOf = opt('--as-of')
if (asOf) {
  const asOfMs = Date.parse(asOf)
  if (!Number.isFinite(asOfMs)) {
    console.error(`--as-of ${asOf} 不是能认的时间`)
    process.exit(2)
  }
  const lib = await importShared(P2C_ARCHIVE_LIB)
  // 只在出计划时用旧账；selftest 入账走它自己的那份，不受影响
  deps.lib = { ...lib, readArchive: (args) => {
    const books = lib.readArchive(args)
    return { ...books, cases: (books.cases || []).filter((entry) => !(Date.parse(entry.at) > asOfMs)) }
  } }
}
const result = await runArchiveRetest({ task, projectId, localConfig, planOnly, deps })
if (!result) {
  console.error('这单不走用例账复测（环境不是 dev / test、没建用例账，或共用库读不到）')
  process.exit(1)
}
if (args.includes('--json')) {
  const { view: _view, ...rest } = result
  console.log(JSON.stringify(rest, null, 2))
  process.exit(0)
}
const short = (sha) => String(sha || '').slice(0, 10) || '?'
console.log(`部署提交 ${short(result.deployCommit)}（${mergeSha ? `合并 ${mergeSha}` : `origin/${env}`}）`)
console.log(`\n要跑的 spec（${result.plan.specs.length}）：${result.plan.specs.join('、') || '无'}`)
for (const row of result.plan.run) console.log(`  ▶ ${row.key} ${row.title}｜${row.spec}｜${row.reason === 'changed' ? `上次结论在 ${short(row.base)}，之后改了` : '这个环境还没结论，这次部署改了'} ${row.matched.slice(0, 3).join('、')}${row.matched.length > 3 ? ` 等 ${row.matched.length} 个` : ''}`)
console.log(`\n沿用上次结论（${result.carry.length}）：${result.carry.map((c) => `${c.key}@${short(c.result?.commit)}${c.result?.ok ? '✅' : '❌'}`).join(' ') || '无'}`)
const unknownBy = result.unknown.reduce((acc, u) => ({ ...acc, [u.reason]: [...(acc[u.reason] || []), u.key] }), {})
console.log(`判不了（${result.unknown.length}）：${Object.entries(unknownBy).map(([reason, keys]) => `${reason} ${keys.length}${reason === 'no-files' ? '' : `（${keys.join('、')}）`}`).join('；') || '无'}`)
if (result.uncovered.length) console.log(`这次改了、没有用例覆盖的文件：${result.uncovered.join('、')}`)
const sec = (ms) => (ms == null ? '—' : `${Math.round(ms / 1000)}s`)
if (result.order?.length) console.log(`\n开跑顺序（上次耗时长的先跑，没有历史的最前）：${result.order.map((row) => `${row.spec}(${row.lastMs == null ? '无历史' : sec(row.lastMs)})`).join(' → ')}`)
if (!planOnly) {
  console.log('\n结果：')
  for (const run of result.specRuns) console.log(`  ${run.status === 'passed' ? '✅' : run.status === 'failed' ? '❌' : '⚠️'} ${run.name} ${run.status}${run.ms ? ` ${sec(run.ms)}` : ''}${run.retriedAlone ? '（单跑确认）' : ''}${run.note ? `：${run.note}` : ''}${run.failedSteps?.length ? `\n      ${run.failedSteps.slice(0, 3).join('\n      ')}` : ''}`)
  console.log('\n结论条目（代码能下的）：')
  for (const item of retestReportItems(result).filter((i) => i.mark !== 'na')) console.log(`  [${item.mark}] ${item.name}${item.note ? `：${item.note}` : ''}`)
  console.log(`红的交给模型：${result.red.map((r) => r.key).join('、') || '无'}；${needsModel({ task, result }) ? '这单还要开模型' : '这单不用开模型，直接交结论'}`)
}
for (const app of result.deployCheck?.apps || []) console.log(`部署核对 ${app.app}（${app.page}）：${app.note}`)
console.log(`\n${retestSummaryLine(result)}`)
const t = result.timings
const phases = t.pool != null ? `（其中并发轮 ${(t.pool / 1000).toFixed(1)}s、单跑确认 ${((t.retry || 0) / 1000).toFixed(1)}s${t.relogin != null ? `、登录态失效重登补跑 ${(t.relogin / 1000).toFixed(1)}s` : ''}）` : ''
// 登录在 selftest 里（PTC lib/session-store），算在「跑 spec」里
console.log(`用时：计划 ${(t.plan / 1000).toFixed(1)}s${t.deployCheck != null ? `、核部署 ${(t.deployCheck / 1000).toFixed(1)}s` : ''}、跑 spec ${(t.selftest / 1000).toFixed(1)}s${phases}，合计 ${(result.ms / 1000).toFixed(1)}s`)
