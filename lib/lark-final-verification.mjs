/**
 * Lark 轻量终检：不接入 docs_tdd v3.3 状态机，只对 Worker 即将提交的最终工作树生成可复核回执。
 * AI 的 checks 仍作为分析说明保留，但不再是唯一证据；这里的命令由 Worker 直接执行并绑定 HEAD + diffHash。
 *
 * 应用内自测两项（aven 11-27：发版前的自测由 worker 用代码验，不听模型自己说「单测过了、类型没问题」）：
 * - app-tests：这次改动相关的单测要全绿。挑哪些测试只在 PTC 共用库（清单 ptc-change-checks testsForChange，和 PTC check.mjs 同一份，aven 12-09）：
 *   改到的测试文件，加直接引用了改动源文件的测试（原来只认同目录同名的，PR-02679 过期单测漏跑）；按 apps/<应用>/ 分组跑。
 *   红了按用例比：失败的那几个文件拿到基线 worktree（改之前的代码）复跑，基线上同样失败的用例才算改动前就红，
 *   不算这次改动的（全是这种记没验出，12-09 D4：存量红不交回去改、不进结论的「还红」）；测试文件本身改了的不比基线，照算。
 * - app-typecheck：不能有新增的类型报错。业务仓自己带着一百多条历史类型报错，看「零报错」永远过不了，
 *   所以只看新增：在需求分支的 worktree（baselineCwd，代码是改之前的）跑同一条 tsc 当基线，改后比基线多出来的才算；
 *   拿不到基线就只看落在这次改动文件里的报错。
 * 依赖没装、tsc 超时 / 起不来这类工具问题记 not-run，不算失败——不能因为工具没跑成把修复拦住，但回执里写明没验。
 * 同理，缺依赖带出来的报错（引不到某个包、包没有类型声明）不算新增：那是环境没装全，不是这次改动带来的。
 * 这两项跑得久（tsc 一趟十几秒），用异步子进程跑，不卡 worker 的事件循环；所以 runFinalVerification 是 async 的。
 *
 * 另有几道只记的（runChangeNotes，判法同在 PTC 共用库 / 命令行）：服务端组件误引 hook、TanStack 路由树、legacy 语法、web-next 自带的两道检查。
 *
 * 红了怎么办只看检查表（lib/lark-check-policy）：提交前提三道没过才让终检 ok=false；确定、只看这次改动的那几道（runDefinitionChecks 跑的）
 * 红了交回执行器改一轮（lib/lark-verify-fix），还红照常提交、红在哪进结论。
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { checkNotesOf, commandOutcomeOf, isBlocking, withEnforce } from './lark-check-policy.mjs'
import { P2C_RSC_HOOKS_TOOL } from './lark-paths.mjs'
import { MAX_BUFFER, tail, normalizeFiles, loadChangeChecks, defaultExec, safeExec, runAppChecks, needsFix } from './lark-final-app-checks.mjs'
// 拆到 lib/lark-final-app-checks.mjs 的（体量预算），原名在这里再导出，调用方不用改。
export { APP_CHECKS_TIMEOUT_MS, groupChangedFilesByApp, selectAppTests, parseTscErrors, tscErrorKey, isMissingDependencyError, findNewTscErrors, runAppChecks, needsFix } from './lark-final-app-checks.mjs'

const BIOME_FILE_RE = /\.(?:cjs|css|js|jsx|json|mjs|ts|tsx)$/i

// git 关 quotepath：中文路径默认会被输出成 \345\257… 八进制转义，拿去 diff --check / 指纹会对不上文件。
const run = (command, args, cwd, timeout = undefined) => spawnSync(command, command === 'git' ? ['-c', 'core.quotepath=off', ...args] : args, { cwd, encoding: 'utf8', maxBuffer: MAX_BUFFER, timeout })

// 有没有跑出结论、拦不拦的前提（status / ok）只问 lib/lark-check-policy commandOutcomeOf：起不来 / 超时被杀 / 被信号停记「没跑成」，不当没过。
const commandReceipt = ({ id, command, args, result, startedAt, completedAt }) => {
  const outcome = commandOutcomeOf({ id, status: result.status, signal: result.signal, error: result.error })
  return {
    id,
    command: [command, ...args].join(' '),
    status: outcome.status,
    ok: outcome.ok,
    ...(outcome.cause ? { reason: `${id} 没跑出结果：${outcome.cause}` } : {}),
    exitCode: Number.isInteger(result.status) ? result.status : null,
    signal: result.signal || null,
    startedAt,
    completedAt,
    stdout: tail(result.stdout),
    stderr: tail(result.stderr || result.error?.message),
  }
}

// 命令根本没跑出结果（找不到可执行文件、读不到指纹）：同样按 commandOutcomeOf 判——提交前提记没过，其余记没跑成。
const noResultReceipt = ({ id, command, reason, now }) => {
  const at = now().toISOString()
  return { ...commandReceipt({ id, command, args: [], result: { status: null, error: { message: reason } }, startedAt: at, completedAt: at }), reason }
}

export const selectBiomeFiles = ({ cwd, changedFiles } = {}) =>
  normalizeFiles(changedFiles).filter((file) => BIOME_FILE_RE.test(file) && existsSync(join(cwd, file)))

const runCheck = ({ id, command, args, cwd, now, timeout }) => {
  const startedAt = now().toISOString()
  const result = run(command, args, cwd, timeout)
  return commandReceipt({ id, command, args, result, startedAt, completedAt: now().toISOString() })
}

// 改动文件的 biome：业务仓提交钩子（Husky + lint-staged）对改过的文件整份跑 biome check，文件里原来就有的 error 也会拦住提交，
// 所以这里不比基线（与 app-typecheck 不同）。只输出 error（--diagnostic-level=error）：warning 不拦提交，混在前面会把真正拦住的那条挤出
// 失败摘要（12-09 TR-02342：摘要截到一条原有的 warning，拦住的 noNamespace 没出现）。终检和续改（lib/lark-verify-fix）共用这一份。
export const runBiomeCheck = ({ cwd, changedFiles, now = () => new Date() } = {}) => {
  const biomeFiles = selectBiomeFiles({ cwd, changedFiles })
  if (!biomeFiles.length) {
    const at = now().toISOString()
    return { id: 'biome', command: 'biome check', status: 'not-required', ok: true, reason: '本次无 Biome 支持且仍存在的改动文件', startedAt: at, completedAt: at, stdout: '', stderr: '' }
  }
  const biome = join(cwd, 'node_modules', '.bin', 'biome')
  return existsSync(biome)
    ? runCheck({ id: 'biome', command: biome, args: ['check', '--diagnostic-level=error', '--files-ignore-unknown=true', '--no-errors-on-unmatched', ...biomeFiles], cwd, now })
    : noResultReceipt({ id: 'biome', command: `${biome} check`, reason: `找不到可执行文件 ${biome}`, now })
}

// 本机配置 finalChecks：{ typecheck: [cmd, ...args], tests: [cmd, ...args], timeoutMs }。命令以 node_modules/ 开头的用
// worktree 自己的二进制。不合法的配置当没配。纯函数。
export const normalizeFinalChecks = (raw) => {
  if (!raw || typeof raw !== 'object') return null
  const argv = (value) => (Array.isArray(value) && value.length && value.every((item) => typeof item === 'string' && item.trim()) ? value.map(String) : null)
  const typecheck = argv(raw.typecheck)
  const tests = argv(raw.tests)
  if (!typecheck && !tests) return null
  return { typecheck, tests, timeoutMs: Number(raw.timeoutMs) > 0 ? Number(raw.timeoutMs) : 10 * 60_000 }
}

const runConfiguredCheck = ({ id, argv, extraArgs = [], cwd, now, timeoutMs }) => {
  const [command, ...args] = argv
  const bin = command.startsWith('node_modules/') ? join(cwd, command) : command
  if (command.startsWith('node_modules/') && !existsSync(bin)) return noResultReceipt({ id, command: bin, reason: `找不到可执行文件 ${bin}`, now })
  return runCheck({ id, command: bin, args: [...args, ...extraArgs], cwd, now, timeout: timeoutMs })
}

// 指纹读取自身先登记 intent-to-add，确保终检后新出现的未跟踪文件也进入提交前比较。
// 这是 Worker 终检与真正 commit 之间的乐观锁；任一 git 命令失败都不能退化成空指纹通过。
export const captureWorkingTreeFingerprint = ({ cwd } = {}) => {
  const intent = run('git', ['add', '-A', '-N'], cwd)
  if (intent.status !== 0) {
    return {
      ok: false,
      headSha: '',
      diffHash: '',
      error: tail(intent.stderr || intent.error?.message || 'git add -A -N 失败'),
    }
  }

  const head = run('git', ['rev-parse', 'HEAD'], cwd)
  const diff = run('git', ['diff', '--binary', 'HEAD'], cwd)
  if (head.status !== 0 || diff.status !== 0) {
    return {
      ok: false,
      headSha: head.status === 0 ? head.stdout.trim() : '',
      diffHash: '',
      error: tail(head.stderr || diff.stderr || head.error?.message || diff.error?.message || '无法读取最终工作树指纹'),
    }
  }

  const headSha = head.stdout.trim()
  return {
    ok: true,
    headSha,
    diffHash: createHash('sha256').update(headSha).update('\0').update(diff.stdout).digest('hex'),
    error: '',
  }
}

export const inspectWorkingTreeFingerprint = ({ cwd, expectedHeadSha, expectedDiffHash } = {}) => {
  const current = captureWorkingTreeFingerprint({ cwd })
  const problems = []
  if (!current.ok) problems.push(`无法读取提交前工作树指纹：${current.error}`)
  if (current.ok && expectedHeadSha && current.headSha !== expectedHeadSha) {
    problems.push(`终检后 HEAD 从 ${expectedHeadSha.slice(0, 12)} 变为 ${current.headSha.slice(0, 12)}`)
  }
  if (current.ok && expectedDiffHash && current.diffHash !== expectedDiffHash) {
    problems.push(`终检后工作树内容从 ${expectedDiffHash.slice(0, 12)} 漂移为 ${current.diffHash.slice(0, 12)}`)
  }
  return {
    ...current,
    ok: current.ok && problems.length === 0,
    expectedHeadSha: expectedHeadSha || '',
    expectedDiffHash: expectedDiffHash || '',
    problems,
  }
}

export const formatWorkerVerificationLine = (receipt) => {
  if (!receipt?.checks?.length) return 'Worker 终检未生成回执'
  const checks = receipt.checks.map((check) => {
    if (check.status === 'not-required') return `${check.id} not-required`
    if (check.status === 'not-run') return `${check.id} not-run`
    // 没过但不拦的（lib/lark-check-policy：交回去改过还红的、只记的）：标出来，不算失败
    return `${check.id} ${check.ok ? '✓' : check.enforce === 'block' ? '✗' : '⚠ 没拦'}`
  })
  return `${checks.join(' · ')} · diff ${receipt.fingerprint?.diffHash?.slice(0, 12) || '(unknown)'}`
}

/**
 * 确定、只看这次改动的那几道（检查表 basis definition：git diff --check、biome、本机 finalChecks 配的 typecheck / tests、应用内单测），
 * 加上同一趟顺手跑的应用内类型检查（只记）。终检（runFinalVerification）和交回去改之后的复跑（lib/lark-verify-fix）都只调它，同一把尺子。
 * 返回 Promise<{ ok, checks }>：checks 已标 enforce；ok = 没有要交回去改的红（needsFix）。
 */
export const runDefinitionChecks = async ({ cwd, changedFiles, now = () => new Date(), finalChecks = null, baselineCwd = null, exec = undefined, prepareDeps = undefined } = {}) => {
  const files = normalizeFiles(changedFiles)
  const configured = normalizeFinalChecks(finalChecks)
  const checks = []
  // .md 不做空白检查：原样落档的文档合法地带有行尾空格 / 混合换行，不该让它拦住代码提交。
  const diffCheckFiles = files.filter((file) => !/\.(?:md|markdown)$/i.test(file))
  checks.push(diffCheckFiles.length
    ? runCheck({ id: 'git-diff-check', command: 'git', args: ['diff', '--check', 'HEAD', '--', ...diffCheckFiles], cwd, now })
    : { id: 'git-diff-check', command: 'git diff --check', status: 'not-required', ok: true, reason: '本次只改了 markdown', startedAt: now().toISOString(), completedAt: now().toISOString(), stdout: '', stderr: '' })

  checks.push(runBiomeCheck({ cwd, changedFiles: files, now }))

  // 独立终检（本机配置 finalChecks，livesite 教训 #8「改了 schema 类型错也判完成」）：改了 .ts/.tsx 就跑类型检查，
  // 改到的 *.test.* 文件用配置的命令跑；非零退出算 ✗；超时 / 起不来记没跑成（commandOutcomeOf）。AI 自报的 checks 不算数。
  if (configured?.typecheck && files.some((file) => /\.(?:ts|tsx|mts|cts)$/.test(file))) {
    checks.push(runConfiguredCheck({ id: 'typecheck', argv: configured.typecheck, cwd, now, timeoutMs: configured.timeoutMs }))
  }
  const testFiles = files.filter((file) => /\.test\.(?:ts|tsx|mts|js|mjs)$/.test(file) && existsSync(join(cwd, file)))
  if (configured?.tests && testFiles.length) {
    checks.push(runConfiguredCheck({ id: 'tests', argv: configured.tests, extraArgs: testFiles, cwd, now, timeoutMs: configured.timeoutMs }))
  }

  // 内置的应用内自测（不用配置）：改动相关的单测 + 没有新增类型报错。
  checks.push(...(await runAppChecks({ cwd, changedFiles: files, baselineCwd, now, exec, ...(prepareDeps ? { prepareDeps } : {}) })).checks)
  const judged = checks.map((check) => withEnforce(check))
  return { ok: !judged.some(needsFix), checks: judged }
}

// ───── 只记的几道：判法和 PTC check.mjs 同一份（共用库 / 命令行），bot 只管什么时候跑、记成什么 ─────
// 基线都是 HEAD（终检看的就是相对 HEAD 的改动）；拦不拦看检查表（lib/lark-check-policy，这几道都是只记）。

const RSC_HOOKS_TIMEOUT_MS = 60_000
const WEB_NEXT_LINT_TIMEOUT_MS = 2 * 60_000
const firstLine = (value) => String(value || '').trim().split('\n').find(Boolean)?.slice(0, 200) || ''
const noteReceipt = ({ id, command, status, reason, stdout = '', startedAt, now }) => ({
  id, command, status, ok: status !== 'failed', reason, startedAt, completedAt: now().toISOString(), stdout: tail(stdout), stderr: '',
})

// 服务端组件误引 hook（PTC rsc-hooks-check.mjs，清单 rsc-hooks-check）：改了 apps/<应用>/src 下的代码才跑。
// 退出码 0 过；非 0 且输出里有「rsc-hooks: FAIL」是真红；别的非 0（脚本自己出错）记没跑成。
const rscHooksNote = async ({ cwd, files, lib, exec, now }) => {
  if (!files.some((file) => /^apps\/[^/]+\/src\//.test(file) && lib.isCodeFile(file))) return null
  const startedAt = now().toISOString()
  const args = [P2C_RSC_HOOKS_TOOL, '--base', 'HEAD']
  const result = await safeExec(exec, { command: process.execPath, args, cwd, timeout: RSC_HOOKS_TIMEOUT_MS })
  const stdout = String(result.stdout || '')
  const red = /rsc-hooks: FAIL/.test(stdout)
  const status = result.status === 0 ? 'passed' : red ? 'failed' : 'not-run'
  const reason = status === 'not-run'
    ? `rsc-hooks 没跑出结果：${firstLine(result.stderr || result.error?.message) || `退出码 ${result.status ?? '无'}`}`
    : firstLine(stdout.split('\n').filter((line) => line.startsWith('rsc-hooks:')).at(-1))
  return noteReceipt({ id: 'rsc-hooks', command: `node ${args.join(' ')}`, status, reason, stdout: red ? stdout : '', startedAt, now })
}

// TanStack 路由树没跟着 routes 更新（共用库 routeChangesOf / staleRoutesOf）：这次没动路由文件不记。
const routeTreeNote = ({ cwd, files, lib, now }) => {
  if (!files.some(lib.isRouteFile)) return null
  const startedAt = now().toISOString()
  const diff = run('git', ['diff', '--name-status', '--find-renames', 'HEAD'], cwd)
  if (diff.status !== 0) return null
  const changes = lib.routeChangesOf({ nameStatus: diff.stdout })
  if (!changes.length) return null
  const stale = lib.staleRoutesOf({ changes, readTree: (tree) => (existsSync(join(cwd, tree)) ? readFileSync(join(cwd, tree), 'utf8') : null) })
  return noteReceipt({ id: 'route-tree', command: 'routeTree.gen.ts 对 routes 增删', status: stale.length ? 'failed' : 'passed', reason: stale.length ? `路由树没跟着 routes 更新：${lib.formatStaleRoutes(stale)}` : `${changes.length} 处路由增删都在路由树里`, startedAt, now })
}

// legacy 后台 JS / .vue 的语法和构建链不支持的 ?. / ??（共用库 legacySyntaxErrors）：没改 legacy 不记。
const legacySyntaxNote = ({ cwd, files, lib, now }) => {
  const legacy = lib.legacySourcesOf(files).filter((file) => existsSync(join(cwd, file)))
  if (!legacy.length) return null
  const startedAt = now().toISOString()
  const errors = lib.legacySyntaxErrors({
    files: legacy,
    readFile: (file) => readFileSync(join(cwd, file), 'utf8'),
    changedLinesOf: (file) => lib.changedLineNumbers(run('git', ['diff', '-U0', 'HEAD', '--', file], cwd).stdout),
  })
  return noteReceipt({ id: 'legacy-syntax', command: 'node --check + ?. / ?? 构建链检查', status: errors.length ? 'failed' : 'passed', reason: errors.length ? `legacy 语法 ${errors.length} 处：${firstLine(errors[0])}` : `${legacy.length} 个 legacy 文件语法没问题`, stdout: errors.join('\n'), startedAt, now })
}

// web-next 自带的 check-test-layout / check-pkgs-boundaries（共用库 webNextLintVerdict）：只算落在这次改动文件上的违规；没改 web-next 的 src 不记。
const webNextLintNotes = async ({ cwd, files, lib, exec, now }) => {
  const changed = lib.webNextChangedOf(files)
  if (!changed.length) return []
  const appDir = join(cwd, lib.WEB_NEXT_APP)
  const names = lib.WEB_NEXT_LINT_SCRIPTS.filter((name) => existsSync(join(appDir, lib.webNextLintScriptOf(name))))
  return Promise.all(names.map(async (name) => {
    const startedAt = now().toISOString()
    const args = [lib.webNextLintScriptOf(name)]
    const result = await safeExec(exec, { command: process.execPath, args, cwd: appDir, timeout: WEB_NEXT_LINT_TIMEOUT_MS })
    const command = `cd ${lib.WEB_NEXT_APP} && node ${args.join(' ')}`
    // 起不来 / 超时 / 被信号停：没跑出结论
    if (!Number.isInteger(result.status)) return noteReceipt({ id: name, command, status: 'not-run', reason: `[${name}] 没跑成：${firstLine(result.error?.message || result.signal) || '没有退出码'}`, startedAt, now })
    const verdict = lib.webNextLintVerdict({ result, changed })
    const status = verdict.state === 'not-run' ? 'not-run' : verdict.state === 'violations' ? 'failed' : 'passed'
    const text = lib.formatWebNextLint(name, verdict)
    return noteReceipt({ id: name, command, status, reason: firstLine(text), stdout: status === 'failed' ? text : '', startedAt, now })
  }))
}

/**
 * 只记的几道（检查表里都是 note）：服务端组件误引 hook、路由树、legacy 语法、web-next 两道自带检查。只回这次用得上的回执（用不上的不列）。
 * 在终检里、确定的那几道之后跑（web-next 两道要用 runAppChecks 装好的应用依赖）。共用库加载不了就都不跑（不报，应用内自测那两条已经记了没跑成）。
 */
export const runChangeNotes = async ({ cwd, changedFiles, now = () => new Date(), exec = defaultExec } = {}) => {
  const files = normalizeFiles(changedFiles)
  const { lib } = await loadChangeChecks()
  if (!lib || !files.length) return []
  const sync = [routeTreeNote({ cwd, files, lib, now }), legacySyntaxNote({ cwd, files, lib, now })]
  const [rsc, lint] = await Promise.all([rscHooksNote({ cwd, files, lib, exec, now }), webNextLintNotes({ cwd, files, lib, exec, now })])
  return [rsc, ...sync, ...lint].filter(Boolean).map((check) => withEnforce(check))
}

// 异步（调用方要 await）：git / biome 这些短命令仍是同步跑，应用内自测两项走异步子进程。
// baselineCwd：需求分支的 worktree（代码是改之前的），给 app-typecheck 当基线（那边应用依赖和这边装得不一样就不用，见 typecheckApp）；exec 只给单测注入。
export const runFinalVerification = async ({ cwd, changedFiles, now = () => new Date(), finalChecks = null, baselineCwd = null, exec = undefined } = {}) => {
  const files = normalizeFiles(changedFiles)
  const checks = []

  // 把未跟踪文件登记为 intent-to-add，让下面的 diff/check/fingerprint 都覆盖最终内容；不暂存文件内容。
  // 该命令失败时无法证明未跟踪文件已纳入终检，必须立即 fail-closed。
  const intentToAdd = runCheck({ id: 'intent-to-add', command: 'git', args: ['add', '-A', '-N'], cwd, now })
  checks.push(intentToAdd)
  if (!intentToAdd.ok) {
    return {
      assuranceMode: 'lark-lightweight',
      deliveryAuthority: false,
      scope: 'final-working-tree',
      status: 'failed',
      ok: false,
      generatedAt: now().toISOString(),
      fingerprint: { headSha: '', diffHash: '', changedFiles: files },
      checks: checks.map((check) => withEnforce(check)),
    }
  }

  checks.push(...(await runDefinitionChecks({ cwd, changedFiles: files, now, finalChecks, baselineCwd, exec })).checks)
  checks.push(...(await runChangeNotes({ cwd, changedFiles: files, now, ...(exec ? { exec } : {}) })))

  const fingerprint = captureWorkingTreeFingerprint({ cwd })
  if (!fingerprint.ok) {
    checks.push(
      noResultReceipt({
        id: 'fingerprint',
        command: 'git add -A -N && git rev-parse HEAD && git diff --binary HEAD',
        reason: fingerprint.error,
        now,
      }),
    )
  }

  const { headSha, diffHash } = fingerprint
  // 拦不拦按检查表（lib/lark-check-policy）：没过、且有拦截权的（提交前提）才让终检失败；没过但不拦的进 notes，结论里带一句。
  const judged = checks.map((check) => withEnforce(check))
  const ok = !judged.some(isBlocking)
  return {
    assuranceMode: 'lark-lightweight',
    deliveryAuthority: false,
    scope: 'final-working-tree',
    status: ok ? 'passed' : 'failed',
    ok,
    generatedAt: now().toISOString(),
    fingerprint: { headSha, diffHash, changedFiles: files },
    checks: judged,
    notes: checkNotesOf(judged),
  }
}
