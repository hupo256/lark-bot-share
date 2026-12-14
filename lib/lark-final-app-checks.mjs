/**
 * 终检里的应用内自测：改动相关的单测 + 没有新增类型报错（从 lark-final-verification 拆出，12-10 体量预算）。
 * 两项的口径（基线怎么比、什么算没验出）见 lib/lark-final-verification.mjs 文件头；终检总流程、biome、指纹也在那边。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { withEnforce } from './lark-check-policy.mjs'
import { P2C_CHANGE_CHECKS_LIB, importShared } from './lark-paths.mjs'
import { spawnResult } from './lark-spawn-async.mjs'
import { prepareAppDeps } from './lark-worktree-deps.mjs'

const OUTPUT_LIMIT = 4000
export const MAX_BUFFER = 8 * 1024 * 1024
export const tail = (value, limit = OUTPUT_LIMIT) => String(value || '').trim().slice(-limit)
export const normalizeFiles = (files) => [...new Set((files || []).map((file) => String(file).replace(/^\.\//, '').trim()).filter(Boolean))].sort()
const APP_FILE_RE = /^apps\/([^/]+)\/(.+)$/
const TS_FILE_RE = /\.(?:ts|tsx|mts|cts)$/
const TSC_ERROR_RE = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/
const TSC_TIMEOUT_MS = 3 * 60_000
const VITEST_TIMEOUT_MS = 5 * 60_000

// 应用内自测最长跑多久：单测和类型检查并行（runAppChecks），取两者里长的。PTC 单执行器超时据此给收尾留余量（lib/lark-worker-run）。
export const APP_CHECKS_TIMEOUT_MS = Math.max(TSC_TIMEOUT_MS, VITEST_TIMEOUT_MS)
const NEW_ERROR_LIMIT = 20

// 改动文件按应用分组：[{ app, files }]，files 是相对 apps/<app>/ 的路径；不在 apps/ 下的不管。纯函数。
export const groupChangedFilesByApp = (changedFiles) => {
  const groups = new Map()
  for (const file of normalizeFiles(changedFiles)) {
    const match = APP_FILE_RE.exec(file)
    if (match) groups.set(match[1], [...(groups.get(match[1]) || []), match[2]])
  }
  return [...groups].map(([app, files]) => ({ app, files }))
}

// 共用的判法库（PTC 的 lib/change-checks.mjs）。加载不了时调用方把用到它的检查记没跑成，不在这里另留一份。
export const loadChangeChecks = async () => {
  try {
    return { lib: await importShared(P2C_CHANGE_CHECKS_LIB), problem: '' }
  } catch (error) {
    return { lib: null, problem: String(error?.message || error).split('\n')[0].slice(0, 200) }
  }
}

// 这次要跑哪些单测，按应用分组：[{ app, testFiles（相对应用目录） }]。挑法只在共用库的 testsForChange（改到的测试 + 直接引用改动源文件的测试）。
// 不在 apps/<应用>/ 下的测试（packages/*）这里不跑：bot 按应用目录跑 vitest，没有根上的跑法，个数记进 outside。
export const selectAppTests = ({ cwd, changedFiles, lib }) => {
  const changed = normalizeFiles(changedFiles).filter((file) => existsSync(join(cwd, file)))
  const { tests, dropped } = lib.testsForChange({ changed, grep: lib.gitGrepIn(cwd) })
  return {
    groups: groupChangedFilesByApp(tests).map(({ app, files }) => ({ app, testFiles: files })),
    dropped,
    outside: tests.filter((file) => !APP_FILE_RE.test(file)).length,
  }
}

// 解析 tsc --pretty false 的输出，只留应用内的报错：`src/a.ts(12,5): error TS2345: message`。
// 以 ../ 开头的是应用外（packages）的，不算；多行报错的续行、不带文件的全局报错不收。纯函数。
export const parseTscErrors = (output) => {
  const errors = []
  for (const raw of String(output || '').split(/\r?\n/)) {
    const match = TSC_ERROR_RE.exec(raw.trimEnd())
    if (!match) continue
    const file = match[1].trim().replace(/^\.\//, '')
    if (file.startsWith('../')) continue
    errors.push({ file, code: match[4], message: match[5].trim(), line: raw.trim() })
  }
  return errors
}

// 一条报错归一成「文件|TS码|消息」：去掉行列号，改动把别的报错挤到别的行不会被当成新增。
// 消息按词排序再比：tsc 打印联合类型时成员顺序随类型创建顺序变（基线和改后两趟各不相同），同一条报错会印成
// 「boolean | JSX.Element | Iterable<…>」和「boolean | Iterable<…> | JSX.Element」（11-27 BUG-8482：没改的 PageSearchTable 被算成新增，
// 连续续修 2 轮后整单判失败）。只排序不丢词，真正不同的报错照样算新增。
const messageShape = (message) => String(message || '').split(/[\s|,]+/).filter(Boolean).sort().join(' ')
export const tscErrorKey = (error) => `${error.file}|${error.code}|${messageShape(error.message)}`

// 这条报错是不是「环境里缺依赖」带出来的：TS7016（包没有类型声明），或 TS2307 且引不到的是个包名。
// 相对路径 / 别名（. / # @/ ~/ 开头）引不到的 TS2307 是代码写错了，照算。纯函数。
export const isMissingDependencyError = (error) => {
  if (error?.code === 'TS7016') return true
  if (error?.code !== 'TS2307') return false
  const name = /Cannot find module '([^']+)'/.exec(error.message || '')?.[1] || ''
  return Boolean(name) && !/^(?:[./#]|@\/|~\/)/.test(name)
}

// 新增的报错。有基线：改后的多重集减基线的多重集（同一条基线里有 2 次、改后 3 次，算新增 1 条）。
// 没基线（baseline 为 null）：只看落在这次改动文件里的（changedFiles 相对应用目录）。
// 两种情况都不算缺依赖带出来的报错（见 isMissingDependencyError）。纯函数。
export const findNewTscErrors = ({ after, baseline = null, changedFiles = [] } = {}) => {
  const candidates = (after || []).filter((error) => !isMissingDependencyError(error))
  if (!baseline) {
    const changed = new Set(changedFiles)
    return candidates.filter((error) => changed.has(error.file))
  }
  const remaining = new Map()
  for (const error of baseline) remaining.set(tscErrorKey(error), (remaining.get(tscErrorKey(error)) || 0) + 1)
  return candidates.filter((error) => {
    const left = remaining.get(tscErrorKey(error)) || 0
    if (left > 0) remaining.set(tscErrorKey(error), left - 1)
    return left === 0
  })
}

// 缺省用异步子进程（spawnResult 的结果和 spawnSync 同形），不卡事件循环。
// 超时用 SIGKILL 停（aven 11-27 晚实测）：业务仓的 tsc 是原生版，不理会 SIGTERM——上限 3 分钟的类型检查在机器忙的时候跑了约 9 分钟才返回，
// 排空重启和后面排队的任务都被它拖着（PR-02679 一张改码单 16:28 → 16:37）。SIGKILL 到点就停，记「没跑成（超时）」。
export const defaultExec = ({ command, args, cwd, timeout }) => spawnResult(command, args, { cwd, timeout, maxBuffer: MAX_BUFFER, killSignal: 'SIGKILL' })

export const safeExec = async (exec, options) => {
  try {
    return (await exec(options)) || {}
  } catch (error) {
    return { error }
  }
}

// 可执行文件先找应用自己的 node_modules/.bin，再找 worktree 根的；都没有 = 依赖没装。
const findAppBin = (root, app, name) =>
  [join(root, 'apps', app, 'node_modules', '.bin', name), join(root, 'node_modules', '.bin', name)].find((file) => existsSync(file)) || ''

// 多个应用各跑各的，合成一条回执：有一个失败就失败；没失败但有没跑成的记 not-run（没验全不能显示成 ✓）。
const mergeAppResults = ({ id, results, emptyCommand, emptyReason, startedAt, now }) => {
  const status = ['failed', 'not-run', 'passed'].find((value) => results.some((item) => item.status === value)) || 'not-required'
  const failed = results.filter((item) => item.status === 'failed')
  return {
    id,
    command: results.map((item) => item.command).join(' ; ') || emptyCommand,
    status,
    ok: status !== 'failed',
    reason: results.map((item) => item.reason).join('；') || emptyReason,
    startedAt,
    completedAt: now().toISOString(),
    stdout: failed.map((item) => item.stdout).filter(Boolean).join('\n\n'),
    stderr: failed.map((item) => item.stderr).filter(Boolean).join('\n\n'),
  }
}

// --passWithNoTests：收集到的文件不在 vitest 配置的 include 里时别以退出码 1 结束、被算成单测没过。
const VITEST_ARGS = ['run', '--passWithNoTests']

// 红了的用例改动前是不是就红（12-09 起按用例比，判法是共用库 vitestFailuresOf / splitByBaseline，和 PTC check.mjs 同一份）：
// 只把失败的那几个测试文件拿到基线 worktree（改之前的代码）复跑，返回基线上失败的用例（「文件 > 用例」，相对应用目录）。
// 原来按整组退出码判，组里有一个原来就红的，新改红的也被一起算成原来就红。
// 比不了的文件（没给基线、两边应用依赖装得不一样、测试文件本身改了或基线里没有、基线跑不起来）不进基线，失败照算这次改动的——同 typecheckApp 的基线口径（274c5d48）。
const baselineFailuresOf = async ({ cwd, app, files, failedFiles, baselineCwd, exec, lib }) => {
  if (!baselineCwd || hasAppDeps(baselineCwd, app) !== hasAppDeps(cwd, app)) return new Set()
  const baseDir = join(baselineCwd, 'apps', app)
  const comparable = failedFiles.filter((file) => !files.includes(file) && existsSync(join(baseDir, file)))
  const bin = comparable.length ? findAppBin(baselineCwd, app, 'vitest') : ''
  if (!bin) return new Set()
  const result = await safeExec(exec, { command: bin, args: [...VITEST_ARGS, ...comparable], cwd: baseDir, timeout: VITEST_TIMEOUT_MS })
  if (!Number.isInteger(result.status)) return new Set()
  return lib.vitestFailuresOf(`${result.stdout || ''}\n${result.stderr || ''}`).failures
}
const FAILED_CASE_LIMIT = 3

// 一个应用的单测：testFiles 是要跑的测试（相对应用目录），files 是这个应用里改到的文件（比基线时看测试文件本身改没改）。
// 没过时：解析不出失败用例（运行器自己报错等）照算没过、不比基线；解析出来的，基线上同样失败的不算，全是这种记没验出。
const testApp = async ({ cwd, app, files, testFiles, baselineCwd, exec, lib }) => {
  const appDir = join(cwd, 'apps', app)
  const bin = findAppBin(cwd, app, 'vitest')
  const command = `cd apps/${app} && ${bin || 'vitest'} ${[...VITEST_ARGS, ...testFiles].join(' ')}`
  if (!bin) return { app, command, status: 'not-run', reason: `${app} 的依赖没装，单测没跑` }
  const result = await safeExec(exec, { command: bin, args: [...VITEST_ARGS, ...testFiles], cwd: appDir, timeout: VITEST_TIMEOUT_MS })
  const timedOut = result.error?.code === 'ETIMEDOUT'
  // vitest 起不来是工具问题，记没跑；跑起来了但超时 / 非零退出，都是「没全绿」。
  if (result.error && !timedOut) return { app, command, status: 'not-run', reason: `${app} 的 vitest 起不来（${result.error.message || result.error}），单测没跑` }
  if (result.status === 0) return { app, command, status: 'passed', reason: `${app} ${testFiles.length} 个测试文件通过` }
  const red = { app, command, status: 'failed', stdout: tail(result.stdout), stderr: tail(result.stderr || result.error?.message) }
  if (timedOut) return { ...red, reason: `${app} 单测超时` }
  const { failures, failedFiles } = lib.vitestFailuresOf(`${result.stdout || ''}\n${result.stderr || ''}`)
  if (!failures.size) return { ...red, reason: `${app} 单测没过` }
  const baseFailures = await baselineFailuresOf({ cwd, app, files, failedFiles: [...failedFiles], baselineCwd, exec, lib })
  const { fresh, preexisting } = lib.splitByBaseline({ failures, baseFailures })
  if (!fresh.length) return { app, command, status: 'not-run', reason: `${app} 单测改动前就红：${preexisting.length} 个失败用例在改之前的代码上同样没过，不算这次改动的` }
  const shown = `${fresh.slice(0, FAILED_CASE_LIMIT).join('、')}${fresh.length > FAILED_CASE_LIMIT ? ` 等 ${fresh.length} 个` : ''}`
  return { ...red, reason: `${app} 单测没过：${shown}${preexisting.length ? `（另有 ${preexisting.length} 个改动前就红，不算）` : ''}` }
}

const runAppTests = async ({ cwd, changedFiles, groups, baselineCwd, now, exec, lib }) => {
  const startedAt = now().toISOString()
  const selection = selectAppTests({ cwd, changedFiles, lib })
  const changedOf = (app) => groups.find((group) => group.app === app)?.files || []
  const results = await Promise.all(selection.groups.map(({ app, testFiles }) => testApp({ cwd, app, files: changedOf(app), testFiles, baselineCwd, exec, lib })))
  const receipt = mergeAppResults({ id: 'app-tests', results, emptyCommand: `vitest ${VITEST_ARGS.join(' ')}`, emptyReason: '这次改动没有对应的单测', startedAt, now })
  const skipped = [
    selection.dropped ? `另有 ${selection.dropped} 个引用改动文件的测试超出上限没跑` : '',
    selection.outside ? `应用外（packages）${selection.outside} 个测试没跑` : '',
  ].filter(Boolean)
  return skipped.length ? { ...receipt, reason: [receipt.reason, ...skipped].join('；') } : receipt
}

// 跑一次 tsc。退出码非 0 是常态（历史报错），不当失败；超时 / 起不来 / 非零退出却一条报错都没有，才算工具问题。
const runTsc = async ({ root, app, bin, args, exec }) => {
  const result = await safeExec(exec, { command: bin, args, cwd: join(root, 'apps', app), timeout: TSC_TIMEOUT_MS })
  if (result.error) return { problem: result.error.code === 'ETIMEDOUT' ? '超时' : `起不来（${result.error.message || result.error}）` }
  if (!Number.isInteger(result.status)) return { problem: `被信号 ${result.signal || '?'} 终止` }
  // 报错消息里偶尔带绝对路径，两个 worktree 的根不同，先抹掉再比。
  const output = `${result.stdout || ''}\n${result.stderr || ''}`.split(`${root}/`).join('')
  if (result.status !== 0 && !/error TS\d+/.test(output)) return { problem: `退出码 ${result.status}，但输出里没有类型报错` }
  return { problem: '', errors: parseTscErrors(output) }
}

// 这个应用自己的依赖装没装（pnpm 装了应用才有 apps/<应用>/node_modules；PTC 的 worktree.mjs 只装根包，aven 12-09）。
const hasAppDeps = (root, app) => existsSync(join(root, 'apps', app, 'node_modules'))

const typecheckApp = async ({ cwd, app, files, baselineCwd, exec, args }) => {
  const bin = findAppBin(cwd, app, 'tsc')
  const command = `cd apps/${app} && ${bin || 'tsc'} ${args.join(' ')}`
  if (!bin) return { app, command, status: 'not-run', reason: `${app} 的依赖没装，类型检查没跑` }
  // 改后和基线两趟一起跑，不排队。基线那边应用依赖装没装要和这边一样：一边装了一边只有根包，两趟的类型报错没法比
  // （缺依赖那边全是 JSX / 隐式 any，存量报错对不上全算成新增），按没有基线、只看改动文件。
  const comparable = baselineCwd && existsSync(join(baselineCwd, 'apps', app, 'tsconfig.json')) && hasAppDeps(baselineCwd, app) === hasAppDeps(cwd, app)
  const baselineBin = comparable ? findAppBin(baselineCwd, app, 'tsc') : ''
  const [after, before] = await Promise.all([
    runTsc({ root: cwd, app, bin, args, exec }),
    baselineBin ? runTsc({ root: baselineCwd, app, bin: baselineBin, args, exec }) : null,
  ])
  if (after.problem) return { app, command, status: 'not-run', reason: `${app} 的 tsc ${after.problem}，类型检查没跑` }
  if (!after.errors.length) return { app, command, status: 'passed', reason: `${app} 没有类型报错` }

  const baseline = before && !before.problem ? before.errors : null
  const added = findNewTscErrors({ after: after.errors, baseline, changedFiles: files })
  const missing = after.errors.filter(isMissingDependencyError).length
  const basis = `${baseline ? `基线 ${baseline.length} 条` : '没有基线，只看改动文件'}${missing ? `；另有 ${missing} 条缺依赖的报错没算` : ''}`
  if (!added.length) return { app, command, status: 'passed', reason: `${app} 没有新增类型报错（${basis}）` }
  const head = `apps/${app} 新增 ${added.length} 条类型报错${added.length > NEW_ERROR_LIMIT ? `，列前 ${NEW_ERROR_LIMIT} 条` : ''}：`
  return {
    app,
    command,
    status: 'failed',
    reason: `${app} 新增 ${added.length} 条类型报错（${basis}）`,
    stdout: [head, ...added.slice(0, NEW_ERROR_LIMIT).map((error) => error.line.slice(0, 400))].join('\n'),
  }
}

// tsc 参数和 PTC check.mjs 同一份（共用库 tscArgs）；bot 在应用目录下用应用自己的 tsc 跑 tsconfig.json。
const runAppTypecheck = async ({ cwd, groups, baselineCwd, now, exec, lib }) => {
  const startedAt = now().toISOString()
  const args = lib.tscArgs('tsconfig.json')
  const eligible = groups.filter(({ app, files }) => files.some((file) => TS_FILE_RE.test(file)) && existsSync(join(cwd, 'apps', app, 'tsconfig.json')))
  const results = await Promise.all(eligible.map(({ app, files }) => typecheckApp({ cwd, app, files, baselineCwd, exec, args })))
  return mergeAppResults({ id: 'app-typecheck', results, emptyCommand: `tsc ${args.join(' ')}`, emptyReason: '这次改动没有应用内的 TypeScript 文件', startedAt, now })
}

// 应用内自测两项，异步：单测和类型检查、各应用之间、tsc 改后和基线两趟都并行跑。
// 返回 Promise<{ ok, checks: [app-tests 回执, app-typecheck 回执] }>；not-run / not-required 算 ok。
// exec({ command, args, cwd, timeout }) 返回（或 resolve 成）spawnSync 形状的结果（status / signal / stdout / stderr / error），单测注入假的。
// 每条回执带 enforce（fix / note，lib/lark-check-policy）；ok：要交回去改的那几项（enforce fix）都没红。
// prepareDeps({ cwd, apps })：跑之前按需装这几个应用的依赖（lib/lark-worktree-deps prepareAppDeps，调 PTC 的 deps.mjs）；单测注入假的。
// 共用库加载不了：两项都记没跑成（没验，不当过也不当红）。
export const runAppChecks = async ({ cwd, changedFiles, baselineCwd = null, now = () => new Date(), exec = defaultExec, prepareDeps = prepareAppDeps } = {}) => {
  const groups = groupChangedFilesByApp(changedFiles)
  const { lib, problem } = await loadChangeChecks()
  if (!lib) {
    const at = now().toISOString()
    const checks = ['app-tests', 'app-typecheck'].map((id) => withEnforce({ id, command: '', status: 'not-run', ok: true, reason: `${id} 没跑：共用判法库加载不了（${problem}）`, startedAt: at, completedAt: at, stdout: '', stderr: '' }))
    return { ok: true, checks }
  }
  if (groups.length) await prepareDeps({ cwd, apps: groups.map((group) => group.app) })
  const checks = (await Promise.all([
    runAppTests({ cwd, changedFiles, groups, baselineCwd, now, exec, lib }),
    runAppTypecheck({ cwd, groups, baselineCwd, now, exec, lib }),
  ])).map((check) => withEnforce(check))
  return { ok: !checks.some(needsFix), checks }
}

// 红了、要交回执行器改的那条回执（enforce fix）。
export const needsFix = (check) => Boolean(check) && !check.ok && check.enforce === 'fix'
