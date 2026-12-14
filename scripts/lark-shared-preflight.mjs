#!/usr/bin/env node
/**
 * 重启前预检（plan-hardening 5.3 ③）：`lark-bot restart` / `start` 在动 launchd 之前先跑它，排空重启的自检也先跑它。
 *
 * 查的是「新进程起不起得来」里和共用件有关的那部分：共用清单（~/.ai-rules/shared/manifest.json）读得到，bot 用到的共用件都定位得到，
 * 进程内加载的共用逻辑库（清单里 kind=lib、bot 在用的）都能 import、清单列的导出名都在。gateway / worker 一启动就 import 这些库，
 * 缺一个就起不来；不过就别重启，让旧进程继续跑。只读、不联网，一两百毫秒。
 *
 *   node scripts/lark-shared-preflight.mjs      退出码 0 过；1 不过（逐项打印）
 * 跳过：`lark-bot restart --force`（脚本那边不调本命令）。完整的共用件检查是 `node ~/.ai-rules/scripts/shared-check.mjs`。
 */

import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { p2cScriptsDir, readSharedManifest, sharedPathIn, sharedPathProblems } from '../lib/lark-paths.mjs'
import { checkSharedLibs } from '../lib/lark-shared-version.mjs'

export const runPreflight = async ({ manifest = readSharedManifest(), pathProblems = sharedPathProblems(), importLib } = {}) => {
  const libs = await checkSharedLibs({ manifest, importLib, resolvePath: (id) => sharedPathIn(manifest, id, { ptcScriptsDir: p2cScriptsDir }) })
  const problems = [...new Set([...pathProblems, ...libs.problems])]
  return { ok: problems.length === 0, problems, libs: libs.checked, manifestFile: manifest.file }
}

const main = async () => {
  // 被检查的库顶层要是调了 process.exit，不能让它带着 0 把预检结束掉。
  const realExit = process.exit
  process.exit = (code) => {
    throw new Error(`加载时调了 process.exit(${code ?? ''})`)
  }
  let result
  try {
    result = await runPreflight()
  } finally {
    process.exit = realExit
  }
  if (result.ok) {
    console.log(`共用件预检通过（清单 ${result.manifestFile}，进程内加载的逻辑库 ${result.libs} 个）`)
    return 0
  }
  console.error(`✖ 共用件预检没过（${result.problems.length} 项），新进程会起不来，先不重启：`)
  for (const problem of result.problems) console.error(`  - ${problem}`)
  console.error('修好 ~/.ai-rules 里的共用件（node ~/.ai-rules/scripts/shared-check.mjs 看全量检查）再重启；确认要硬来：lark-bot restart --force')
  return 1
}

// 直接运行时才执行（被测试 import 时不跑）。两边都取真实路径再比：经软链进来（macOS 的 /var → /private/var、
// LARK_BOT_ROOT 指的是个软链）时不能因为路径写法不同就什么都不查、带着 0 退出。
const invokedDirectly = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}
if (invokedDirectly()) process.exitCode = await main()
