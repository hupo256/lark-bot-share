/**
 * 测试分层（aven 12-02 拍板，docs/plan/plan-test-strategy-2026-12-02.md §4.3）：守卫 / 单元 / 集成，按测试文件的源码结构自动判，不手维护清单。
 *
 * 三层（文件级：scripts/test-all.mjs 按文件起进程，一个文件混了几类就按最重的那类算，集成 > 守卫 > 单元）：
 *   · 集成 integration：起真子进程 / 真 git / bash / 真 HTTP 监听。信号（测试文件本身或它 import 的 __tests__/support/ 帮手里出现）：
 *       引 child_process（spawn / execFile / spawnSync 真 git、node、bash）；写可执行桩（chmodSync 0o7xx / { mode: 0o7xx }，被测代码去 spawn 它）；
 *       .listen( / createServer(（真监听端口）；['-e', …]（经 lib 的执行器真起 node -e）。
 *   · 守卫 guard：把仓库源码当文本读来扫描（出口 / 授权表 / 状态集合 / import 链 / 测试卫生…）。信号只看测试文件本身：
 *       列 lib / scripts / tools / packages 目录（readdirSync / sourcesIn / walk）、readFileSync(new URL('../…'))、
 *       由 import.meta.url 或 larkBotRoot 定出的仓库根去列目录 / 读源码（路径是变量、源码目录、.mjs）/ join 到源码目录；读 schemas / docs / fixtures 里的数据不算。
 *   · 单元 unit：其余。
 * 判不到的漏网：被测 lib 函数内部自己起 git / 子进程、测试里看不出来的，算单元（静态判，不跑测试）；要归集成就让测试显式起子进程或用 support 帮手。
 *
 * 用处：test-all 总结行按层报数量 / 耗时并记进测试增长账（lib/lark-test-growth tiers）；排空重启自检那行账也带上；
 * test-affected 每次都另带全部守卫（isGuardTest）；--fast 边改边跑时，间接依赖带进来的集成层文件不跑（selectFast）。全量（test-all / 自检）和 --base 一律不跳任何一层。
 */
import { readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

export const TIERS = ['guard', 'unit', 'integration']
export const TIER_LABELS = { guard: '守卫', unit: '单元', integration: '集成' }
const WEIGHT = { unit: 0, guard: 1, integration: 2 }

const INTEGRATION_SIGNALS = [
  ['child_process', /['"`](?:node:)?child_process['"`]/],
  ['可执行桩', /chmodSync\([^\n)]*0o?7[0-7]{2}|mode:\s*0o7[0-7]{2}/],
  ['真监听', /\.listen\(|createServer\(/],
  ['node -e', /\[\s*['"]-e['"]\s*,/],
]

const SOURCE_DIRS = '(?:lib|scripts|tools|packages)'
const GUARD_SIGNALS = [
  ['列源码目录', new RegExp(`(?:readdirSync|sourcesIn|walk)\\(\\s*(?:join\\(\\s*[\\w.]+\\s*,\\s*)?['"\`]${SOURCE_DIRS}['"\`/]`)],
  // 只算源码（lib / scripts / tools / packages 下、根上的 lark-*.mjs、拼出来的路径），读 schemas / docs 里的数据不算
  // 扫源码的活在 lib 里做的（测试自己看不出来）
  ['体量预算', /\boverBudgetFiles\(\{ root/],
  ['读仓库源码', /readFileSync\(\s*new URL\(\s*[`'"]\.\.\/(?:(?:lib|scripts|tools|packages)\/|lark-[\w-]+\.mjs|\$\{)/],
]

// 去掉整行注释（// / * / /* 开头），文件头说明里提到的 child_process 之类不算信号。纯函数。
const stripLineComments = (source) => String(source || '').split('\n').filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line)).join('\n')

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// 由测试自己的位置定出的仓库根 / 测试目录变量名（const root = … import.meta.url …；import { larkBotRoot }）。纯函数。
const anchoredNames = (code) => {
  const names = new Set([...code.matchAll(/(?:const|let)\s+(\w+)\s*=\s*[^\n]*import\.meta\.url/g)].map((match) => match[1]))
  if (/\blarkBotRoot\b/.test(code)) names.add('larkBotRoot')
  return [...names]
}

const anchoredReads = (code) => anchoredNames(code).some((name) => {
  const n = escapeRe(name)
  return [
    // 列仓库根 / 测试目录（fixtures 是测试数据，不算）
    String.raw`readdirSync\(\s*(?:join\(\s*)?${n}\b(?!\s*,\s*['"\`](?:__tests__\/)?fixtures)`,
    // 读仓库里的源码：路径是变量（codeOf(file) 这类）、源码目录下、或 .mjs 文件；schemas / docs 里的数据不算
    String.raw`readFileSync\(\s*join\(\s*${n}\s*,\s*(?:[A-Za-z_$][\w$.]*\s*[,)]|['"\`]${SOURCE_DIRS}\b|['"\`][^'"\`]*\.mjs['"\`])`,
    // 拼到源码目录（const libDir = join(root, 'lib')）
    String.raw`join\(\s*${n}\s*,\s*['"\`]${SOURCE_DIRS}['"\`/]`,
  ].some((pattern) => new RegExp(pattern).test(code))
})

// 这个测试里有没有「扫全仓源码」的守卫（只看测试文件自己；混在集成层文件里的也算）→ 命中的信号。纯函数。
const guardSignalsOf = (own) => [...GUARD_SIGNALS.filter(([, re]) => re.test(own)).map(([name]) => name), ...(anchoredReads(own) ? ['按仓库根读源码'] : [])]
// 守卫不 import 被它扫的文件，按 import 反查永远挑不到：test-affected 每次都带上它们（12-02 ~ 12-10 自检红过的 15 版里 10 版是它们红的，合并前都没跑到）。
export const isGuardTest = (source) => guardSignalsOf(stripLineComments(source)).length > 0

// 一个测试文件 → { tier, signals }。source：测试文件源码；helpers：它 import 的 support 帮手源码（集成信号也看帮手）。纯函数。
export const classifyTestSource = ({ source, helpers = [] }) => {
  const own = stripLineComments(source)
  const all = [own, ...helpers.map(stripLineComments)].join('\n')
  const integration = INTEGRATION_SIGNALS.filter(([, re]) => re.test(all)).map(([name]) => name)
  const guard = guardSignalsOf(own)
  if (integration.length) return { tier: 'integration', signals: integration }
  if (guard.length) return { tier: 'guard', signals: guard }
  return { tier: 'unit', signals: [] }
}

// 两层里取更重的。纯函数。
export const heavierTier = (a, b) => (WEIGHT[b] > WEIGHT[a] ? b : a)

// 测试文件直接 import 的 __tests__/support/ 帮手（相对仓库根的路径，帮手再 import 的帮手也算）。read(file) → 源码。
export const supportHelpersOf = ({ file, read }) => {
  const seen = new Set()
  const queue = [file]
  while (queue.length) {
    const current = queue.shift()
    let source = ''
    try {
      source = read(current)
    } catch {
      continue
    }
    for (const [, spec] of source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"`](\.{1,2}\/[^'"`]+)['"`]/g)) {
      const target = join(dirname(current), spec)
      if (target.startsWith('__tests__/support/') && !seen.has(target)) {
        seen.add(target)
        queue.push(target)
      }
    }
  }
  return [...seen]
}

// 按仓库读一个测试文件的层。file：相对仓库根（__tests__/x.test.mjs）。读不了算单元。
export const tierOfTestFile = ({ file, read }) => {
  try {
    return classifyTestSource({ source: read(file), helpers: supportHelpersOf({ file, read }).map((helper) => read(helper)) })
  } catch {
    return { tier: 'unit', signals: [] }
  }
}

export const repoReader = (root) => (file) => readFileSync(join(root, file), 'utf8')

// 测试文件名（basename 或 __tests__/ 开头）→ 层，整份一次读。读不了的文件算单元。
export const tierMapOf = ({ root, names }) => {
  const read = repoReader(root)
  return Object.fromEntries(names.map((name) => {
    const file = name.includes('/') ? relative(root, resolve(root, name)) : `__tests__/${name}`
    return [name, tierOfTestFile({ file, read }).tier]
  }))
}

// 逐文件结果 → 各层 { files, tests, ms }。files：[{ name, tests, ms }]；tierOf(name) → 层。纯函数。
export const summarizeTiers = ({ files, tierOf }) => {
  const out = Object.fromEntries(TIERS.map((tier) => [tier, { files: 0, tests: 0, ms: 0 }]))
  for (const file of files) {
    const bucket = out[tierOf(file.name)] || out.unit
    bucket.files += 1
    bucket.tests += file.tests || 0
    bucket.ms += Math.round(file.ms || 0)
  }
  return out
}

// 总结行里的一段：守卫 x 个文件 / n 个测试 / s 秒；…。ms 是这层各文件耗时之和（并发下不等于墙钟）。纯函数。
export const renderTiersLine = (tiers) => `分层（各文件耗时之和）：${TIERS.map((tier) => {
  const item = tiers?.[tier] || { files: 0, tests: 0, ms: 0 }
  return `${TIER_LABELS[tier]} ${item.files} 个文件 / ${item.tests} 个测试 / ${(item.ms / 1000).toFixed(1)} 秒`
}).join('；')}`

// test-affected --fast 的挑法：按 import 挑出来的相关测试里，集成层的只在「改动直接碰到它 import 的文件」（测试文件或它的 support 帮手
// 直接 import 的、或改的就是测试 / 帮手本身）时才留，间接依赖带进来的跳过；守卫、单元照留。
// tests：已挑出的测试；changed：改动文件（相对仓库根）；directImportsOf(test) → 测试及其帮手直接 import 的文件（含帮手本身）；tierOf(test) → 层。纯函数。
export const selectFast = ({ tests, changed, directImportsOf, tierOf }) => {
  const touched = new Set(changed)
  const keep = []
  const skipped = []
  for (const test of tests) {
    const direct = tierOf(test) !== 'integration' || touched.has(test) || directImportsOf(test).some((file) => touched.has(file))
    ;(direct ? keep : skipped).push(test)
  }
  return { keep, skipped }
}
