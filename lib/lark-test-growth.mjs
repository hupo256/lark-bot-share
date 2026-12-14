/**
 * 测试增长记账与周报（aven 12-02 拍板，docs/plan/plan-test-strategy-2026-12-02.md §4.2 第 6 条）：只报不拦，不加任何计数闸。
 *
 * 记账：跑全量的入口有两个、不是同一个——scripts/test-all.mjs（每个文件单独起 node --test、逐个计时，合并前 / 自修验收跑）和
 * 排空重启自检 lib/lark-drain-restart runSelfTests（一个 node --test 跑全部文件，worker 在运行目录里跑，每次上线前一次）。
 * 两边都只调这里的 recordTestRun 写同一本账 runtime/lark-test-runs.jsonl（路径 lib/lark-paths larkTestRunsPath），一次全量一行：
 *   { at, head, source: 'test-all' | 'self-check', tests, fail, files, wallMs, slowest: [{ file, ms }]×3, modules: { <模块>: 测试数 },
 *     tiers: { guard | unit | integration: { files, tests, ms } } }
 * tiers 是分层统计（lib/lark-test-tiers 按测试源码结构判，aven 12-02 plan §4.3），只记账、报数；12-02 之前的老行没有这个字段。
 * 运行目录里的账主要来自自检（会话 / 自修在各自 worktree 跑 test-all，记进那个 worktree 的 runtime/，不混进来）。
 * 自检那边逐文件的数来自附加报告器 lib/lark-test-reporter.mjs，ms 是顶层用例耗时之和（不含 import），test-all 记的才是逐文件墙钟。
 * node --test 里（NODE_TEST_CONTEXT）一律不记：测试不许写线上账（运行态目录在测试里本来也落临时目录，这里再挡一层）。
 *
 * 周报：日报私发那份每周带一行（最新一条带分层的，后面加集成层文件数 / 测试数）（每周第一份日报，平常是周一那份；lib/lark-daily-report），超过一周净增 100 另私信负责人一次（kind=test_growth）。
 * 口径：
 *   · 本周净增 = 最新一条全绿记录的测试数 − 7 天前（含）最近一条全绿记录的；账不满 7 天时对比最早一条，注明「账只有 N 天」、不私信；
 *   · 模块 = 测试文件名去掉 .test.mjs、去掉开头的 lark-，取第一段（lark-drain-restart → drain，lark-self-fix-run → self）；
 *   · 多文件断言的函数 = __tests__/*.test.mjs 里 `import { f } from '../lib/x.mjs'` 进来、并在该文件里直接调用 f( 的，按「lib 文件#函数」数有几个测试文件；
 *     ≥ 3 个文件的算一个（静态扫，不跑测试；成员调用 obj.f( 不算）。
 */
import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { larkBotRoot, larkTestRunsPath } from './lark-paths.mjs'
import { summarizeTiers, tierMapOf } from './lark-test-tiers.mjs'

export const TEST_GROWTH_ALERT_NET = 100
export const MULTI_ASSERT_MIN_FILES = 3
const DAY_MS = 24 * 60 * 60_000
const WEEK_MS = 7 * DAY_MS

// ── 记账 ────────────────────────────────────────────────

// 测试文件 → 模块（见文件头口径）。纯函数。
export const moduleOfTestFile = (name) => String(name).replace(/\.test\.mjs$/, '').replace(/^lark-/, '').split('-')[0] || String(name)

// 一次全量 → 账上一行。files：[{ name, tests, fail, ms }]；tiers：summarizeTiers 的结果（可不给，不给就不带这个字段）。纯函数。
export const buildRunEntry = ({ at, head = null, source, files, wallMs = null, tiers = null }) => {
  const modules = {}
  for (const file of files) modules[moduleOfTestFile(file.name)] = (modules[moduleOfTestFile(file.name)] || 0) + (file.tests || 0)
  return {
    at,
    head,
    source,
    tests: files.reduce((sum, file) => sum + (file.tests || 0), 0),
    fail: files.reduce((sum, file) => sum + (file.fail || 0), 0),
    files: files.length,
    wallMs,
    slowest: [...files].sort((a, b) => (b.ms || 0) - (a.ms || 0)).slice(0, 3).map((file) => ({ file: file.name, ms: Math.round(file.ms || 0) })),
    modules,
    ...(tiers ? { tiers } : {}),
  }
}

// 追加一行；node --test 里不记（env 可注入，单测用）。写不了不抛：记账不能挡测试 / 自检。
export const recordTestRun = ({ entry, path = larkTestRunsPath, env = process.env }) => {
  if (env.NODE_TEST_CONTEXT) return { recorded: false, reason: 'node --test 里不记线上账' }
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify(entry)}\n`)
    return { recorded: true }
  } catch (error) {
    return { recorded: false, reason: String(error?.message || error).slice(0, 160) }
  }
}

export const readTestRuns = (path = larkTestRunsPath) => {
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  return text.split('\n').flatMap((line) => {
    try {
      const row = line.trim() ? JSON.parse(line) : null
      return row && typeof row === 'object' ? [row] : []
    } catch {
      return []
    }
  })
}

// 附加报告器（lib/lark-test-reporter）写出的那行 → [{ name, tests, fail, ms }]；读不出来 → []。纯函数。
export const parseReporterOutput = (text) => {
  const last = String(text || '').trim().split('\n').filter(Boolean).at(-1)
  try {
    const files = JSON.parse(last || '{}').files || {}
    return Object.entries(files).map(([name, item]) => ({ name, tests: item.tests || 0, fail: item.fail || 0, ms: item.ms || 0 }))
  } catch {
    return []
  }
}

// 自检那份逐文件的数 → 分层统计；ms 是报告器的顶层用例耗时之和（同 files 的口径）。判不了（读不到测试源码）不带。
const tiersOfFiles = ({ root, files }) => {
  if (!existsSync(join(root, '__tests__'))) return null
  try {
    const tierOf = tierMapOf({ root, names: files.map((file) => file.name) })
    return summarizeTiers({ files, tierOf: (name) => tierOf[name] })
  } catch {
    return null
  }
}

const gitHead = (root) => new Promise((resolve) => {
  execFile('git', ['-C', root, 'rev-parse', 'HEAD'], { timeout: 5000 }, (error, stdout) => resolve(error ? null : String(stdout).trim() || null))
})

// 排空重启自检跑完后记一笔（lib/lark-drain-restart runSelfTests 调）：读报告器那份、删掉临时文件、超时 / 一个数都没有就不记；
// 跑的过程中机器睡过，墙钟不可信，记 null。
export const recordSelfTestRun = async ({ root, run, reportFile, wallMs, env = process.env, path = larkTestRunsPath }) => {
  let text = ''
  try {
    text = readFileSync(reportFile, 'utf8')
  } catch {}
  try {
    rmSync(reportFile, { force: true })
  } catch {}
  const files = parseReporterOutput(text)
  if (env.NODE_TEST_CONTEXT || run.timedOut || !files.length) return { recorded: false }
  const entry = buildRunEntry({ at: new Date().toISOString(), head: await gitHead(root), source: 'self-check', files, wallMs: run.sleptMs > 0 ? null : wallMs, tiers: tiersOfFiles({ root, files }) })
  return recordTestRun({ entry, path, env })
}

// ── 多文件断言的函数（静态扫） ────────────────────────────────

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const NAMED_IMPORT = /import\s*\{([^}]*)\}\s*from\s*['"]\.\.\/lib\/([^'"]+)['"]\s*;?/g

// sources：{ <测试文件名>: 源码 }。返回 { count, top: [{ fn: 'lark-x.mjs#f', files }]（按文件数降序前 limit 个）}。纯函数。
export const multiAssertedFunctions = ({ sources, minFiles = MULTI_ASSERT_MIN_FILES, limit = 5 }) => {
  const byFn = new Map()
  for (const [file, source] of Object.entries(sources)) {
    const text = String(source || '')
    const body = text.replace(NAMED_IMPORT, '')
    for (const match of text.matchAll(NAMED_IMPORT)) {
      for (const spec of match[1].split(',').map((item) => item.trim()).filter(Boolean)) {
        const [imported, local = imported] = spec.split(/\s+as\s+/).map((item) => item.trim())
        if (!/^[\w$]+$/.test(local) || !new RegExp(`(^|[^\\w$.])${escapeRe(local)}\\s*\\(`).test(body)) continue
        const key = `${match[2]}#${imported}`
        if (!byFn.has(key)) byFn.set(key, new Set())
        byFn.get(key).add(file)
      }
    }
  }
  const hits = [...byFn].filter(([, files]) => files.size >= minFiles).map(([fn, files]) => ({ fn, files: files.size }))
    .sort((a, b) => b.files - a.files || a.fn.localeCompare(b.fn))
  return { count: hits.length, top: hits.slice(0, limit) }
}

export const readTestSources = (dir = join(larkBotRoot, '__tests__')) =>
  Object.fromEntries(readdirSync(dir).filter((name) => name.endsWith('.test.mjs')).map((name) => [name, readFileSync(join(dir, name), 'utf8')]))

// ── 周增长 ────────────────────────────────────────────────

// 本周增长（见文件头口径）。没有全绿记录 → null。纯函数。
export const weeklyGrowth = ({ runs, now }) => {
  const green = runs.filter((row) => Number.isFinite(Date.parse(row.at)) && row.tests > 0 && !row.fail).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  if (!green.length) return null
  const current = green.at(-1)
  const before = green.filter((row) => Date.parse(row.at) <= now - WEEK_MS)
  const baseline = before.at(-1) || green[0]
  const modules = new Set([...Object.keys(current.modules || {}), ...Object.keys(baseline.modules || {})])
  const topModules = [...modules].map((name) => ({ name, delta: (current.modules?.[name] || 0) - (baseline.modules?.[name] || 0) }))
    .filter((item) => item.delta > 0).sort((a, b) => b.delta - a.delta || a.name.localeCompare(b.name)).slice(0, 3)
  // 墙钟优先拿最近一条 test-all 的（逐文件并发、和 18 秒预算同一口径），近 7 天没有就用最新一条的
  const wallRow = [...green].reverse().find((row) => row.source === 'test-all' && row.wallMs > 0 && Date.parse(row.at) > now - WEEK_MS) || current
  return {
    net: current.tests - baseline.tests,
    current,
    baseline,
    partialDays: before.length ? null : Math.max(0, Math.floor((Date.parse(current.at) - Date.parse(baseline.at)) / DAY_MS)),
    topModules,
    wall: wallRow.wallMs > 0 ? { ms: wallRow.wallMs, source: wallRow.source } : null,
  }
}

// 那天所在的周：周一的日期 YYYY-MM-DD（本地时区）。纯函数。
export const weekKeyOf = (date) => {
  const [y, m, d] = date.split('-').map(Number)
  const day = new Date(y, m - 1, d)
  day.setDate(day.getDate() - ((day.getDay() + 6) % 7))
  return day.toLocaleDateString('sv-SE')
}

// 这周要不要私信：账满一周、净增超线、这周还没私信过。纯函数。
export const growthAlertDue = ({ growth, week, state = {}, threshold = TEST_GROWTH_ALERT_NET }) =>
  Boolean(growth && growth.partialDays == null && growth.net > threshold && state?.alertedWeek !== week)

const signed = (n) => (n > 0 ? `+${n}` : String(n))
const secs = (ms) => (ms / 1000).toFixed(1)
const modulesText = (growth) => (growth.topModules.length ? growth.topModules.map((item) => `${item.name} ${signed(item.delta)}`).join('、') : '没有')

export const renderWeeklyLine = ({ growth, asserted }) => {
  const { current, baseline } = growth
  const since = growth.partialDays == null ? `对比 ${baseline.at.slice(5, 10)}` : `账只有 ${growth.partialDays} 天，对比最早一条 ${baseline.at.slice(5, 10)}`
  const wall = growth.wall ? `、墙钟 ${secs(growth.wall.ms)} 秒（${growth.wall.source}）` : ''
  const fns = asserted ? `；被 ≥${MULTI_ASSERT_MIN_FILES} 个测试文件直接断言的 lib 函数 ${asserted.count} 个${asserted.top.length ? `（${asserted.top.map((item) => `${item.fn} ${item.files}`).join('、')}）` : ''}` : ''
  const integration = current.tiers?.integration
  const tierText = integration ? `，其中集成层 ${integration.files} 个文件 / ${integration.tests} 个测试` : ''
  return `测试增长：本周净增 ${signed(growth.net)}（${baseline.tests} → ${current.tests}，${since}），现 ${current.tests} 个 / ${current.files} 个文件${tierText}${wall}；净增最多：${modulesText(growth)}${fns}`
}

export const renderAlertText = ({ growth }) =>
  `测试一周净增 ${growth.net} 个（${growth.baseline.tests} → ${growth.current.tests}），超过 ${TEST_GROWTH_ALERT_NET}。净增最多：${modulesText(growth)}。` +
  `按 plan-test-strategy §4.2 的写法看：是不是新开了 it / 文件而没改旧测试、同一条规则在别处又断言了一遍。` +
  `细看：node scripts/lark-test-growth.mjs --week`

// 日报用：这周第一份日报带一行；超线另给私信原文。不该带 / 没有账 → null。state：日报记账里的 testGrowth（{ reportedWeek, alertedWeek }）。
export const weeklyTestGrowth = ({ date, now, state = {}, readRuns = readTestRuns, readSources = readTestSources }) => {
  const week = weekKeyOf(date)
  if (state?.reportedWeek === week) return null
  const growth = weeklyGrowth({ runs: readRuns(), now })
  if (!growth) return null
  let asserted = null
  try {
    asserted = multiAssertedFunctions({ sources: readSources() })
  } catch {}
  return { week, lines: [renderWeeklyLine({ growth, asserted })], alertText: growthAlertDue({ growth, week, state }) ? renderAlertText({ growth }) : null }
}
