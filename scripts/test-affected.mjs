#!/usr/bin/env node
/**
 * 只跑和改动相关的测试（aven 2026-10-23：每次改动都跑全量没必要）。
 *
 * 分三层：改的过程中跑这个（几秒）；合并前跑一次全量（`node scripts/test-all.mjs`，带运行时间预算）；
 * bot 重启前自动全量（排空重启的测试闸，已有）。
 *
 * 怎么挑：改动文件 = 工作区相对 base 的改动（默认 HEAD，含未暂存 / 未跟踪）；沿 import 关系反查，
 * 直接或间接引用了被改模块的测试文件都跑；改的测试文件本身也跑；schema / json / md 这类非代码文件，
 * 找内容里提到它文件名的测试。
 *
 * 用法：node scripts/test-affected.mjs [--base <ref>] [--fast] [--list] [文件…]
 * 扫全仓源码的守卫（体量、gateway 纯度、测试卫生、出口 / 授权表…）不 import 被扫的文件，上面这套挑不到，改了代码就一律带上
 *（12-10，lib/lark-test-tiers isGuardTest；约 20 个文件、合起来 2 秒左右）：原来合并前漏跑、到排空自检才红，新代码一直上不去。
 *   --list  只列出会跑哪些测试，不跑（每个后面标层：守卫 / 单元 / 集成，lib/lark-test-tiers 按源码结构判）
 *   --fast  边改边跑的快档（aven 12-02 plan-test-strategy §4.3）：挑出来的集成层测试（真 git / 子进程 / 沙盒 / 真监听），
 *           只在改动直接碰到它 import 的文件（测试本身、它直接 import 的 lib、它用的 __tests__/support 帮手及帮手直接 import 的）时才跑，
 *           只是间接依赖带进来的跳过并点名；守卫、单元照跑。带 --base（合并前）时忽略 --fast、一律不跳；全量 / 排空自检不受影响。
 *   文件…    不看 git，直接按给的文件挑
 *
 * 与 PTC 共用的原件（~/.ai-rules，清单 shared/manifest.json）改了要跑哪些：
 *   node scripts/test-affected.mjs --shared [共用项 id…] [--list] [--json]
 *   共用项 id → lib/lark-paths.mjs 里按这个 id 取路径的常量 → 引用了这些常量的模块 → 沿 import 关系反查到的测试。
 *   不给 id = 本仓用到的全部共用项；--json（配 --list）输出 { ids: { <id>: { consts, modules } }, tests }，给 ai-rules 的
 *   scripts/shared-check.mjs 用。要对着别处的 ai-rules（它的 worktree）跑，设 LARK_BOT_AI_RULES_ROOT。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { TIER_LABELS, isGuardTest, selectFast, supportHelpersOf, tierOfTestFile } from '../lib/lark-test-tiers.mjs'
import { withDirectGit } from '../lib/lark-direct-git.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CODE_DIRS = ['lib', 'lib/vendor', 'packages/mail-relay', 'packages/mail-relay/scorers', 'packages/mail-relay/bin', 'scripts', 'tools', 'tools/login-modules', 'tools/egress-guard', 'runtime', '__tests__', '__tests__/fixtures/golden']
const TEST_DIR = '__tests__'

const listCode = () => CODE_DIRS.flatMap((dir) => {
  const abs = join(root, dir)
  return existsSync(abs) ? readdirSync(abs).filter((name) => /\.m?js$/.test(name)).map((name) => join(dir, name)) : []
}).concat(['lark-gateway.mjs', 'lark-worker.mjs', 'lark-bugtable-poller.mjs'].filter((file) => existsSync(join(root, file))))

// 一个文件 import 了哪些本仓文件（相对路径，含动态 import 的字面量）。纯函数。
export const importsOf = (file, source) => {
  const specs = [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"`](\.{1,2}\/[^'"`]+)['"`]/g)].map((m) => m[1])
  return specs.map((spec) => relative(root, resolve(root, dirname(file), spec)))
}

// 反查：被改的文件 → 直接或间接引用它的所有文件。纯函数（graph: file → imports）。
export const dependentsOf = (changed, graph) => {
  const reverse = new Map()
  for (const [file, deps] of graph) for (const dep of deps) reverse.set(dep, [...(reverse.get(dep) || []), file])
  const seen = new Set(changed)
  const queue = [...changed]
  while (queue.length) {
    for (const parent of reverse.get(queue.shift()) || []) {
      if (!seen.has(parent)) {
        seen.add(parent)
        queue.push(parent)
      }
    }
  }
  return seen
}

// fast（--fast，且没带 --base）：集成层只留改动直接碰到的（lib/lark-test-tiers selectFast），返回 { tests, skipped }；不带 fast 只返回测试列表（老接口）。
export const pickTests = ({ changed, files, read, fast = false }) => {
  const graph = new Map(files.map((file) => [file, importsOf(file, read(file))]))
  const tests = files.filter((file) => file.startsWith(`${TEST_DIR}/`) && file.endsWith('.test.mjs'))
  const code = changed.filter((file) => /\.m?js$/.test(file))
  const others = changed.filter((file) => !/\.m?js$/.test(file))
  const hit = dependentsOf(code, graph)
  const byName = others.length ? tests.filter((test) => others.some((file) => read(test).includes(basename(file)))) : []
  const picked = [...new Set([...tests.filter((test) => hit.has(test)), ...byName])].sort()
  if (!fast) return picked
  // 测试「直接 import 的」= 测试本身 import 的 + 它用的 support 帮手（帮手算测试的一部分）及帮手 import 的
  const directImportsOf = (test) => {
    const helpers = supportHelpersOf({ file: test, read })
    return [...helpers, ...[test, ...helpers].flatMap((file) => graph.get(file) || importsOf(file, read(file)))]
  }
  const { keep, skipped } = selectFast({ tests: picked, changed, directImportsOf, tierOf: (test) => tierOfTestFile({ file: test, read }).tier })
  return { tests: keep, skipped }
}

// 挑好的相关测试 + 没挑到的守卫（改了代码才带；只给命令行用，变异 / 删测证明按 import 挑的那份不加）。返回 { tests, added }。纯函数。
export const withGuards = ({ tests, changed, files, read }) => {
  if (!changed.some((file) => /\.m?js$/.test(file))) return { tests, added: [] }
  const added = files.filter((file) => file.startsWith(`${TEST_DIR}/`) && file.endsWith('.test.mjs') && !tests.includes(file) && isGuardTest(read(file)))
  return { tests: [...tests, ...added].sort(), added }
}

// 共用项 id → 取它路径的常量名（lib/lark-paths.mjs 里 `export const X = sharedConst('<id>'…)` 这一行）。纯函数。
const PATHS_FILE = 'lib/lark-paths.mjs'
export const sharedConstsOf = (pathsSource) => {
  const byId = new Map()
  for (const [, name, id] of pathsSource.matchAll(/^export const (\w+) = sharedConst\('([\w-]+)'/gm)) byId.set(id, [...(byId.get(id) || []), name])
  return byId
}

// 共用项 → 引用了对应路径常量的模块（不含 lark-paths 自己）。ids 为空 = 本仓用到的全部共用项；本仓没用到的 id 给空表。纯函数。
export const sharedUsers = ({ ids = [], files, read }) => {
  const byId = sharedConstsOf(read(PATHS_FILE))
  const others = files.filter((file) => file !== PATHS_FILE).map((file) => [file, read(file)])
  return Object.fromEntries((ids.length ? ids : [...byId.keys()]).map((id) => {
    const consts = byId.get(id) || []
    const used = consts.map((name) => new RegExp(`\\b${name}\\b`))
    return [id, { consts, modules: others.filter(([, source]) => used.some((re) => re.test(source))).map(([file]) => file).sort() }]
  }))
}

const gitChanged = (base) => {
  const run = (args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean)
  return [...new Set([...run(['diff', '--name-only', base]), ...run(['ls-files', '--others', '--exclude-standard'])])]
}

const runTests = (tests) => {
  const result = spawnSync(process.execPath, ['--test', ...tests], { cwd: root, stdio: 'inherit', env: withDirectGit() })
  process.exitCode = result.status ?? 1
}

const mainShared = (args) => {
  const files = listCode()
  const read = (file) => readFileSync(join(root, file), 'utf8')
  const ids = sharedUsers({ ids: args.filter((arg) => !arg.startsWith('--')), files, read })
  const modules = [...new Set(Object.values(ids).flatMap((entry) => entry.modules))]
  const tests = pickTests({ changed: modules, files, read })
  if (args.includes('--json')) return console.log(JSON.stringify({ ids, tests }))
  const unused = Object.keys(ids).filter((id) => !ids[id].consts.length)
  console.log(`共用项 ${Object.keys(ids).length} 个 → 引用它们的模块 ${modules.length} 个 → 相关测试 ${tests.length} / ${files.filter((file) => file.endsWith('.test.mjs')).length} 个文件${unused.length ? `（本仓没有按 id 取路径的：${unused.join('、')}）` : ''}`)
  if (!tests.length || args.includes('--list')) return void tests.forEach((test) => console.log(`  ${test}`))
  runTests(tests)
}

// 命令行参数 → 挑法。合并前（--base）一律不跳：--fast 只给边改边跑用，和 --base 一起给时忽略（fastIgnored）。纯函数。
export const parseArgs = (args) => {
  const baseIndex = args.indexOf('--base')
  const wantFast = args.includes('--fast')
  return {
    base: baseIndex >= 0 ? args[baseIndex + 1] : 'HEAD',
    listOnly: args.includes('--list'),
    fast: wantFast && baseIndex < 0,
    fastIgnored: wantFast && baseIndex >= 0,
    explicit: args.filter((arg, index) => !arg.startsWith('--') && args[index - 1] !== '--base'),
  }
}

const main = () => {
  const args = process.argv.slice(2)
  if (args.includes('--shared')) return mainShared(args.filter((arg) => arg !== '--shared'))
  const { base, listOnly, fast, fastIgnored, explicit } = parseArgs(args)
  const changed = (explicit.length ? explicit : gitChanged(base)).map((file) => relative(root, resolve(root, file)))
  if (!changed.length) return console.log('没有改动，不用跑')
  // worktree 开得早：别人后合进 base 的守卫 / 改动这里没有，这边全绿合进去照样可能红（12-02 a20e8545），提醒先合进来
  const behind = base === 'HEAD' || explicit.length ? 0 : Number(spawnSync('git', ['-C', root, 'rev-list', '--count', `HEAD..${base}`], { encoding: 'utf8' }).stdout) || 0
  if (behind) console.log(`⚠ 本分支落后 ${base} ${behind} 个提交：先 git merge ${base} 再跑，这次的结果不算数`)
  const files = listCode()
  const read = (file) => readFileSync(join(root, file), 'utf8')
  const picked = pickTests({ changed, files, read, fast })
  const { tests, added } = withGuards({ tests: fast ? picked.tests : picked, changed, files, read })
  const skipped = fast ? picked.skipped.filter((test) => !added.includes(test)) : []
  const fastNote = fastIgnored ? '（带了 --base，忽略 --fast，一律不跳）' : skipped.length ? `（--fast：跳过间接依赖带进来的集成层 ${skipped.length} 个：${skipped.map((test) => basename(test)).join('、')}）` : ''
  console.log(`改动 ${changed.length} 个文件 → 相关测试 ${tests.length} / ${files.filter((file) => file.endsWith('.test.mjs')).length} 个文件${added.length ? `（含按 import 挑不到、每次必跑的守卫 ${added.length} 个）` : ''}${fastNote}`)
  if (!tests.length || listOnly) return void tests.forEach((test) => console.log(`  ${test}${listOnly ? `  ${TIER_LABELS[tierOfTestFile({ file: test, read }).tier]}` : ''}`))
  runTests(tests)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
