#!/usr/bin/env node
/**
 * 核一次部署（docs/plan/plan-retest-fast-2026-11-26.md 第 4 步：版本 + 产物，只读）——不建任务、不发消息、不跑冒烟（冒烟要浏览器，由部署复测那一轮跑）：
 * 直接调 worker 用的同一个 lib/lark-deploy-check.mjs runDeployCheck，打印每个应用开的哪一页、站点版本、取了哪些特征、搜没搜到。
 *
 *   node scripts/lark-deploy-check.mjs --env <dev|test|pre> --merge <这次合进环境的合并提交> [--json]
 *     改动 = <合并提交>^1..<合并提交>（和部署复测同一口径）；环境地址以 PTC browser-sites.json 为准、运行配置 runtime/lark-bot.local.json 的 envSites 只补（lib/lark-env-sites；LARK_RUNTIME_DIR 可指别处）。
 */
import { readFileSync } from 'node:fs'

import { deployCheckLine } from '../lib/lark-deploy-artifact.mjs'
import { realCheckGit, runDeployCheck } from '../lib/lark-deploy-check.mjs'
import { withPtcEnvs } from '../lib/lark-env-sites.mjs'
import { larkLocalConfigPath } from '../lib/lark-paths.mjs'

const args = process.argv.slice(2)
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null)
const env = opt('--env')
const merge = opt('--merge')
if (!env || !merge) {
  console.error('用法：node scripts/lark-deploy-check.mjs --env <dev|test|pre> --merge <合并提交> [--json]')
  process.exit(2)
}
let localConfig = {}
try {
  localConfig = withPtcEnvs(JSON.parse(readFileSync(larkLocalConfigPath, 'utf8')))
} catch {
  console.error(`读不到 ${larkLocalConfigPath}（要它的 envSites）`)
  process.exit(2)
}
const git = realCheckGit()
const deployCommit = git.resolve(merge)
if (!deployCommit) {
  console.error(`本地认不出提交 ${merge}`)
  process.exit(1)
}
const deployFiles = git.changedFiles(`${deployCommit}^1`, deployCommit) || []
const check = await runDeployCheck({ env, deployCommit, deployFiles, localConfig, deps: { git } })
if (args.includes('--json')) {
  console.log(JSON.stringify(check, null, 2))
  process.exit(check.stop ? 3 : 0)
}
console.log(`部署提交 ${deployCommit.slice(0, 10)}，改了 ${deployFiles.length} 个文件`)
for (const app of check.apps) {
  console.log(`\n[${app.app}] ${app.verdict}  页面 ${app.page}${app.swapped ? '（原地址不是新站，换了 exp-group）' : ''}  站点版本 ${app.version?.live || '?'}（含这次：${app.version?.ok ?? '判不了'}）`)
  if (app.download?.files) console.log(`  下了 ${app.download.files} 个 JS、${Math.round(app.download.bytes / 1024)} KB、${(app.download.ms / 1000).toFixed(1)} 秒${app.download.truncated ? '（到上限没下完）' : ''}`)
  for (const file of app.files || []) {
    console.log(`  ${file.status.padEnd(12)} ${file.path}`)
    for (const c of file.checks) console.log(`      ${c.at.padEnd(12)} ${c.feature.kind} ${String(c.feature.value).slice(0, 60)}`)
  }
  console.log(`  → ${app.note}`)
}
console.log(`\n${deployCheckLine(check)}；共 ${check.requests} 个请求`)
process.exit(check.stop ? 3 : 0)
