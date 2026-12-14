/**
 * 发版前自测（收口）跑一次（docs/plan/plan-retest-fast-2026-11-26.md 第 3 步；跑哪些按 docs/plan/plan-bug-flow-2026-11-27.md，aven 11-27 定）。
 * 在要发的提交「合进最新 origin/<环境>」之后的那份代码上（lib/lark-wave-merge，有冲突才退回需求分支），本地连目标环境跑「这批改动的凭据」：
 *   = 还没发到这个环境的 bug 的复现 spec（关联文件在 origin/<环境> 和要发的代码之间还有差别；约定名 bug-<编号> + 用例账里这条 bug 登记的 spec）
 *   + 上次发这个环境之后新写的 spec（lib/lark-wave-store newSpecsOf：改码单这轮新写的用例）。
 *   历史用例不跑、不拦发版，改过的也一样（11-26 一天 338 次用例、红 132 次、真问题约 6 次；一次动了共用 helper，21 个历史用例全进了发版闸）。
 * 跑一次，红的重跑一次；还红的交给 lib/lark-wave-red：看结构就能认的环境问题记没验到、不拦，其余按没过带证据退回修复
 *（aven 11-27 删了开模型分三类、自动改用例那一套），不再对照线上自动判「回归」。
 * 适用于所有需求、dev / test / pre、谁改的都一样；online 不跑自动化。
 * 两个入口：发版时（lib/lark-wave-gate waitForWave，lark-ship 唯一入口）在要发的提交上跑；worker 后台每分钟看一眼，需求 worktree 有新提交就先跑（createWaveRunner）。
 * 能复用就复用：之前几轮按「内容 + spec」验过的（关联文件内容一样、spec 文件也没改、最近一次是绿，lib/lark-wave-store verifiedSpecsAt）不跑第二遍。
 *
 *   结果按提交存（lib/lark-wave-store）：runtime/lark-wave/<需求>-<环境>/<提交>.json，另写 <需求>-<环境>.json 当最近一轮。
 *     { version, project, env, branch, commit（验的那份代码）, head（需求分支提交）, onto, mergeNote, status, round（当轮用例）, specs（这次真跑的）,
 *       specHashes, results（spec → passed / failed / not-run，含复用的）, reused, failed（拦着的）, fixing, stuck, notVerified, postDeploy,
 *       notPassed（没验过的每条：{ status, cause, why }，selftest 汇总里那条的结论）, detail, startedAt, finishedAt, pid }
 *     status：running / green（可以发；没验到的记 notVerified）/ fixing（跑两次还红、已带证据退回修复，等新提交）/ stuck（退回 2 轮还红或退不出去，已私信）
 *       / returned（PTC 会话发的版：跑两次还红，带证据交回会话改，不开 bot 任务；再发时重跑）。
 *   没跑成（环境原因：登录态没有、dev server、服务没出结果 / 汇总里没有这条的结论、服务不支持这个环境；按 selftest 汇总每条的 cause 认）先原样重跑一次，还不行只降级那几个，
 *   不拦，私信说明为什么（服务不支持的不私信，体检里报）。
 *   合进 origin/<环境> 之后构建不过（selftest 汇总的 buildErrors）不算没跑成：不重跑，报错在这次改的文件里就拦、开修复单（lib/lark-wave-build，11-27 PR-02679）。
 * 纯函数在前；外部调用走 deps（可注入）。
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { RETRY_NOT_COVERED_CAUSES, runSpecsOnCommit, bugCaseSpecsOf, bugGateModeOf, gateEnvOf, isBugCase } from './lark-bug-selftest-gate.mjs'
import { readBugMetaFromText } from './lark-bugtable-parse.mjs'
import { readFailedRequests } from './lark-archive-retest-run.mjs'
import { P2C_ARCHIVE_LIB, P2C_DEV_TOOL, consumerRoot, importShared, larkDeployWatchDir, p2cScriptsDir, prdCacheRoot, worktreesDir } from './lark-paths.mjs'
import { isShippableId } from './lark-project-id.mjs'
import { WAVE_DIR, lastShipAtOf, markWaveSettled, newSpecsOf, listWaves, readShippedSpecs, readSkipped, readWave, readWaveRerun, specFilesOf, verifiedSpecsAt, waveFileOf, writeWave } from './lark-wave-store.mjs'
import { mergedCommitOf } from './lark-wave-merge.mjs'
import { bugNoOfSpec, clearFixed, handleRed, notOursOf, notRunWhyOf, settledFixesOf, stuckNote } from './lark-wave-red.mjs'
import { BUILD_CHECK_ID, BUILD_ROW, buildErrorLine, failedShipEnvsOf, handleBuildBreak } from './lark-wave-build.mjs'
import { listWatches } from './lark-deploy-watch.mjs'
import { postShipVerifyOf } from './lark-retest-scope.mjs'
import { enforceOf } from './lark-check-policy.mjs'
import { appendLedgerRows, demotedChecks, failureFieldsOf } from './lark-check-ledger.mjs'
import { isInFlight } from './lark-task-status.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'

export { WAVE_DIR, readWave, waveFileOf, writeWave }
// 挑 spec 的口径一改就加一：旧口径写下的状态当没跑过（11-25：旧代码沿用红结论判了绿，新代码上线后要能自己重跑）
// 5：11-26 在「合进最新 origin/<环境>」之后的代码上验，按文件内容认。6：11-26 只跑当轮用例、记 spec 哈希、不再对照线上判回归（当时红了分三类，11-27 删了；挑 spec 的口径没变，不加版本）
// 7：11-27 当轮用例只剩这批改动的凭据（未发 bug 的复现 spec + 新写的 spec），改过的历史用例不进
// 8：11-27 晚 合并后构建不过不再当环境问题放行（lib/lark-wave-build）；旧口径下「devserver 没跑成」放行的那几轮要重跑
export const WAVE_PLAN_VERSION = 8
// 发之前要验的环境（online 不跑自动化）
export const WAVE_ENVS = ['dev', 'test', 'pre']
export const FINAL_STATUSES = ['green', 'fixing', 'stuck']
const RECENT_MS = 3 * 24 * 3600_000

/**
 * 后台先跑的候选：最近 3 天有任务的需求 × 它要发的环境。环境只从结构取：bug 单的「环境」字段、部署复测单的 deployRetest.env（发过哪个环境）。
 * busy：这个需求还有在修 / 在排队的任务（部署复测单不改代码，不算）——worktree 还在变，先不跑。纯函数。
 */
export const waveCandidatesOf = ({ tasks = [], now = Date.now() }) => {
  const byKey = new Map()
  const busy = new Set()
  for (const task of tasks) {
    if (!isShippableId(task?.project)) continue
    if (isInFlight(task.status) && !task.deployRetest) busy.add(task.project)
    if (now - Date.parse(task.updatedAt || task.createdAt || 0) > RECENT_MS) continue
    const env = task.deployRetest ? gateEnvOf(task.deployRetest.env) : isBugTableTask(task) ? gateEnvOf(readBugMetaFromText(task.text).env) : null
    if (env) byKey.set(`${task.project}-${env}`, { project: task.project, env })
  }
  return [...byKey.values()].map((c) => ({ ...c, busy: busy.has(c.project) }))
}

/**
 * 这个提交还要不要跑：没在修 / 排队的单，且这个需求分支提交没跑过（或上次跑到一半进程没了）。state：这个需求提交最近一轮（readWave({ head })）；
 * isAlive 可注入。纯函数。环境分支后来又进了提交不追着重跑：发版时按最新的环境重合一次，没变的 spec 按内容复用。
 */
// rerunAt：后端说环境好了、要在同一个提交上再跑一次（lib/lark-wave-store requestWaveRerun）的时刻，比这一轮结束晚才算。
export const waveDue = ({ busy, state, head, isAlive, rerunAt = null }) => {
  if (busy || !head) return false
  if (!state || (state.head || state.commit) !== head || state.version !== WAVE_PLAN_VERSION) return true
  if (rerunAt && FINAL_STATUSES.includes(state.status) && Date.parse(rerunAt) > (Date.parse(state.finishedAt || '') || 0)) return true
  return state.status === 'running' && !isAlive(state.pid)
}

// 用例账里一条用例登记了哪些 spec（名字）：bug 用例连约定名 bug-<编号>；登记的是路径或文件名，统一成 spec 名
const caseSpecsOf = (item) => bugCaseSpecsOf({ key: isBugCase(item) ? item.key : null, specs: [item?.spec, ...(item?.specs || [])].filter(Boolean) })
// 一个 spec 关联的文件：用例账里登记了这个 spec 的用例的
const filesOfSpec = (view) => (spec) => [...new Set((view?.cases || []).filter((item) => caseSpecsOf(item).includes(spec)).flatMap((item) => item.files || []))]
/** spec → 它是哪条 bug 的复现用例（用例账里登记它的那条 BUG-xxx）；不是 bug 用例返回 null。纯函数。 */
export const bugNoOfCaseSpec = (view) => (spec) => (view?.cases || []).find((item) => isBugCase(item) && caseSpecsOf(item).includes(spec))?.key || null

/**
 * 这一波要跑的 spec：这批改动的凭据（未发的 bug 的复现用例 + 上次发这个环境之后新写的 spec），减去已经验过的。纯函数。
 * 「未发」按代码算（11-25 回放）：这单关联的文件在 origin/<环境> 和要验的代码之间还有差别。
 * git：{ filesDiffer(files) → bool, changed(from, to, files) → 内容不一样的文件[] | null }；specExists(name)；waves：这个需求环境之前几轮；
 * newSpecs：上次发这个环境之后新写的 spec（lib/lark-wave-store newSpecsOf）；specHashOf(spec)：spec 文件现在的哈希（复用只认同一份 spec 跑出来的）。
 * forceFiles：解冲突的文件（发版合并有冲突、在解完的提交上验时给）：关联到它们的当轮用例 / bug 用例记进 forced，必须真跑。
 * 返回 { bugs, round（当轮用例）, specs（要跑的）, reused: { spec: 提交 }, forced }。
 */
export const wavePlanOf = ({ view, env, head, git, specExists, waves = [], forceFiles = null, newSpecs = [], specHashOf = null }) => {
  void env
  const unshipped = (view?.cases || []).filter((item) => isBugCase(item) && (item.files || []).length && git.filesDiffer(item.files))
  const bugSpecs = unshipped.flatMap(caseSpecsOf).filter((name) => specExists(name))
  const filesOf = filesOfSpec(view)
  const forcedFiles = forcedSpecsOf({ view, round: [...bugSpecs, ...newSpecs], forceFiles, filesOf, specExists })
  const forced = [...forcedFiles.keys()]
  const round = [...new Set([...bugSpecs, ...newSpecs.filter((spec) => specExists(spec)), ...forced])]
  const verified = verifiedSpecsAt({ waves, target: head, specs: round.filter((spec) => !forcedFiles.has(spec)), filesOf, git, specHashOf })
  // 冲突文件关联的：只认之前在解完冲突的提交上把它当冲突用例真跑过的那几轮（同一个解完的提交上次停下后再发），连冲突文件一起按内容比
  for (const spec of forced) {
    const hit = verifiedSpecsAt({ waves: waves.filter((wave) => (wave?.forced || []).includes(spec)), target: head, specs: [spec], filesOf: () => [...new Set([...filesOf(spec), ...forcedFiles.get(spec)])], git, specHashOf }).get(spec)
    if (hit) verified.set(spec, hit)
  }
  return {
    bugs: unshipped.map((item) => item.key),
    round,
    specs: round.filter((spec) => !verified.has(spec)),
    reused: Object.fromEntries([...verified].map(([spec, hit]) => [spec, hit.commit])),
    forced,
  }
}

/**
 * 解冲突的文件关联到哪些 spec（发版合并有冲突、在解完的提交上验，aven 11-26：冲突解法本身是风险点）。纯函数。
 * 当轮用例按自己的关联文件；bug 用例按自己的关联文件、发没发都算（解冲突时整段取了环境那边，修复就被丢了）。返回 Map spec → 碰到的冲突文件。
 */
export const forcedSpecsOf = ({ view, round = [], forceFiles, filesOf, specExists }) => {
  const out = new Map()
  if (!forceFiles?.length) return out
  const touched = (files) => files.filter((file) => forceFiles.includes(file))
  for (const spec of round) if (touched(filesOf(spec)).length) out.set(spec, touched(filesOf(spec)))
  for (const item of (view?.cases || []).filter(isBugCase)) {
    const hit = touched(item.files || [])
    if (!hit.length) continue
    for (const spec of caseSpecsOf(item).filter((name) => specExists(name))) out.set(spec, [...new Set([...(out.get(spec) || []), ...hit])])
  }
  return out
}

// 「bug-8450（原因）」→「bug-8450」
export const specNameOf = (entry) => String(entry || '').split(/[（(]/)[0].trim()

// ---------- 没跑成：先自救，再按原因降级，降级不能变常态（aven 11-26）----------
// 没跑的原因只读 selftest 汇总里每条 spec 自己的结论（specRuns 的 status / cause，共用清单 selftest 的 contract），不匹配说明文字
//（PTC v1.14 L1，aven 11-28；原来这里靠一条正则在「spec（原因）」的文字里认静态 / 设施，认一种说法补一个词）：
//   · 静态的——跳过 / 手动（status = skipped / manual：只在别的环境跑、只适合已部署站点……）、部署版本不含 / 这个模式不支持
//     （cause = deploy-mismatch / unsupported）——本来就留到部署后，不算没跑成；
//   · 代码构建不过（cause = build，selftest 汇总另有 buildErrors，aven 11-27）是确定性的：不重跑、不算降级，由 lib/lark-wave-build 办；
//   · 设施原因——登录拿不到、dev server 起不来、其它（cause = login / devserver / other），或者这条 spec 在汇总里根本没有结论
//     （自测服务半路没了 / 没出汇总）——先原样重跑一次，还不行才降级。
const runsByName = (verdict) => new Map((verdict?.specRuns || []).map((run) => [run.name, run]))
const settledOf = (verdict) => new Set([...(verdict?.passed || []), ...(verdict?.failed || []).map(specNameOf)])
// 一条没跑成的 spec 的设施原因；不是设施原因（静态 / 构建 / 已经有结论）返回 null
const infraCauseOf = (run) => {
  if (!run) return 'service'
  if (run.status !== 'not-covered') return null
  const cause = run.cause || 'other'
  return RETRY_NOT_COVERED_CAUSES.includes(cause) ? cause : null
}
export const infraNotRunOf = (verdict, specs = []) => {
  if (verdict?.kind === 'env-down' || verdict?.kind === 'unsupported') return []
  if (verdict?.noResult) return [...specs]
  const runs = runsByName(verdict)
  const settled = settledOf(verdict)
  return specs.filter((spec) => !settled.has(spec) && infraCauseOf(runs.get(spec) || null))
}
// 降级原因归类（私信、升级、体检按它说怎么修）：specs = 没跑成的那几个，按它们各自的 cause 取最要紧的一个。纯函数。
const DEGRADE_ORDER = ['login', 'devserver', 'service', 'other']
export const degradeReasonOf = (verdict, specs = []) => {
  if (verdict?.kind === 'env-down') return 'env-down'
  if (verdict?.kind === 'unsupported') return 'unsupported'
  if (verdict?.noResult) return 'service'
  const runs = runsByName(verdict)
  const causes = new Set(specs.map((spec) => infraCauseOf(runs.get(spec) || null)).filter(Boolean))
  return DEGRADE_ORDER.find((cause) => causes.has(cause)) || 'other'
}
export const DEGRADE_HINTS = Object.freeze({
  login: '本地自测登录不上：后台看 ~/.config/prd-to-commit/sessions/<环境>-admin.json 与 accounts.json；pre 的 C 端过不了极验要人登一次（import-session.mjs --c-session pre）',
  devserver: `本地 dev server 起不来：node ${P2C_DEV_TOOL} status 看端口 / 依赖，必要时 reap 后再跑`,
  service: '自测服务没出结果（崩了或超时）：看 worker.log「收口自测」那几行和 /var/folders 下的 selftest 输出',
  'env-down': '环境关键接口 5xx：后端的事，环境恢复前前端没法验',
  unsupported: `本地自测服务还不支持这个环境 / 需求号（${join(p2cScriptsDir, 'lib', 'selftest-service.mjs')} 的 SERVICE_ENVS，dev 要在那边加），这几个本地验不了（dev / test 发出去只核部署、不补验，pre 部署后补验）`,
  other: '看 worker.log「收口自测」那几行',
})
// 私信里说给人听的原因（DEGRADE_HINTS 是给修的人看的怎么修）
export const DEGRADE_WHY = Object.freeze({
  login: (env) => `本地登录不上 ${env}`,
  devserver: () => '本地页面起不来',
  service: () => '本地自测服务没给结果（崩了或超时）',
  'env-down': (env) => `${env} 环境的接口在报 5xx`,
  other: () => '原因没认出来',
})
/**
 * 「有几条没跑起来」的私信（aven 11-27：原来那句「收口自测有 2 个没跑成（test，devserver）…不拦发版，这几个没验到」看不懂、话没说完）。
 * 先说这是发之前的检查、发没发，再说为什么、接下来怎么办。streak ≥ DEGRADE_ESCALATE_AT 时说要修。纯函数。
 */
export const degradeNote = ({ project, env, specs = [], reason, streak = 1 }) => {
  // 认出了原因（登录 / 页面 / 服务 / 环境 5xx）才说「不是代码的问题」；没认出来不替它下结论
  const known = Boolean(DEGRADE_WHY[reason]) && reason !== 'other'
  const why = `${(DEGRADE_WHY[reason] || DEGRADE_WHY.other)(env)}${known ? '，不是代码的问题' : ''}`
  const later = postShipVerifyOf(env, specs.length)
  if (streak >= DEGRADE_ESCALATE_AT) return [
    `${project} 发 ${env} 前的自测连续 ${streak} 次没跑起来，原因一样：${why}。不拦发版，但这样发之前等于没验，要修：`,
    `- ${DEGRADE_HINTS[reason] || DEGRADE_HINTS.other}`,
    `- 这次没验的：${specs.join('、')}（${later}）`,
  ].join('\n')
  return `${project} 发 ${env} 前的自测有 ${specs.length} 条没跑起来（${why}）：${specs.join('、')}。不拦发版，要发照常说，${later}。`
}
export const DEGRADE_ESCALATE_AT = 2
// 重跑结果并回第一趟：重跑的那几个以重跑为准。纯函数。
export const mergeRetry = ({ first, again, retried }) => {
  const drop = (list = []) => list.filter((entry) => !retried.includes(specNameOf(entry)))
  const failed = [...drop(first.failed), ...(again?.failed || [])]
  const passed = [...drop(first.passed), ...(again?.passed || [])]
  const notCovered = [...drop(first.notCovered), ...(again?.noResult || !again ? retried.map((spec) => `${spec}（not-covered：重跑自测服务也没给结果）`) : again.notCovered || [])]
  const specRuns = [...(first.specRuns || []).filter((run) => !retried.includes(run.name)), ...(again?.specRuns || [])]
  const kind = failed.length ? 'failed' : notCovered.length ? (again?.kind === 'env-down' ? 'env-down' : 'not-covered') : 'passed'
  return { ...first, ok: kind === 'passed', kind, failed, passed, notCovered, specRuns, noResult: false, detail: `${first.detail}；没跑成的 ${retried.length} 个重跑一次：${again?.detail || '没给结果'}` }
}

// 一轮里每个 spec 的结果：复用的算 passed；这次真跑的按最后一次（红的重跑一次绿了算 passed，aven 11-26：跑一次、红的重跑一次）。纯函数。
export const waveResultsOf = ({ specs = [], verdict = null, reused = {}, passedLater = [] }) => {
  const passed = new Set([...(verdict?.passed || []), ...passedLater])
  const failed = new Set((verdict?.failed || []).map(specNameOf))
  return {
    ...Object.fromEntries(Object.keys(reused).map((spec) => [spec, 'passed'])),
    ...Object.fromEntries(specs.map((spec) => [spec, passed.has(spec) ? 'passed' : failed.has(spec) ? 'failed' : 'not-run'])),
  }
}

const git = (cwd, args) => {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}
const isAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const gitFiles = (cwd, args) => {
  const out = git(cwd, args)
  return out === null ? null : out.split('\n').filter(Boolean)
}
// 需求 worktree（bot 和 PTC 会话共用 ~/github/<需求号>）；没有就用业务主仓（提交对象是同一份）
const waveCwdOf = (project) => {
  const worktree = join(worktreesDir, project)
  return existsSync(worktree) ? worktree : consumerRoot
}
const gitRun = (cwd) => (args, env = null) => {
  const out = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env, timeout: 2 * 60_000 })
  return { code: out.status, out: out.stdout || '' }
}

/**
 * 要验的那份代码（lib/lark-wave-merge）：先拉最新的 origin/<环境>，再把需求分支提交合进去（只在对象库里合，不检出）。
 * fetch = false：调用方刚拉过。返回 { commit, head, onto, note }。
 */
export const waveTargetOf = ({ project, env, head, fetch = true }) => {
  const cwd = waveCwdOf(project)
  if (fetch) git(cwd, ['fetch', '-q', 'origin', env])
  return mergedCommitOf({ run: gitRun(cwd), head, ontoRef: `origin/${env}` })
}
// 解冲突的文件验没验到，一句话（写进 detail）：没有关联用例的也说出来——解法本身没验到，不能当验过
const listFiles = (files) => `${files.slice(0, 5).join('、')}${files.length > 5 ? ` 等 ${files.length} 个` : ''}`
export const forcedNote = ({ forceFiles, forced = [] }) => {
  if (!forceFiles) return ''
  if (!forceFiles.length) return '；在解完冲突的提交上验（认不出解了哪些文件）'
  return forced.length
    ? `；在解完冲突的提交上验，冲突文件（${listFiles(forceFiles)}）关联的 ${forced.length} 个真跑、不复用`
    : `；在解完冲突的提交上验，冲突文件（${listFiles(forceFiles)}）没有关联的当轮用例，解法本身没验到`
}
// 验的是哪份代码，一句话（写进 detail / 发版回复）
export const targetNote = ({ env, target }) => (target.note ? target.note : target.commit !== target.head ? `在 ${target.head.slice(0, 8)} 合进 ${env}（${String(target.onto).slice(0, 8)}）之后的代码上验` : '')
const pick = (map, keys) => Object.fromEntries(keys.filter((key) => map[key]).map((key) => [key, map[key]]))

/**
 * 说了「不等了」已经发出去的提交，这一轮没过（退回修复了 / 修不好）的 bug：留「待处理」、不标待推版（aven 11-26）。
 * deps.holdBugs({ project, env, bugs, note })（lib/lark-wave-deps：bug 表写入只走 writeBugRecord）。
 */
export const holdSkippedBugs = async ({ state, deps }) => {
  const bugs = [...new Set([...(state?.fixing || []), ...(state?.stuck || [])].map((row) => row?.bugNo).concat((state?.failed || []).map(bugNoOfSpec)).filter(Boolean))]
  if (!bugs.length || !deps.holdBugs) return []
  await deps.holdBugs({ project: state.project, env: state.env, bugs, note: `发版前自测没过（${state.env}，${String(state.head || state.commit).slice(0, 8)}）：复现用例跑了两次都红，这次说了不等直接发了，这单不算修好，留待处理` })
  return bugs
}

/**
 * 在一个需求分支提交上跑一波（commit 不给 = 需求 worktree 当前 HEAD）：验的是它合进最新 origin/<环境> 的结果（target，不给就当场合；
 * 有冲突就验它自己）。返回写下的状态；跑不了（找不到提交 / 共用库读不到）返回 null。
 * forceFiles：解冲突的文件（lark-ship 在解完的提交上验时给，target 就是那个提交）：关联到它们的 spec 必须在这个提交上真跑（wavePlanOf）。
 * returnReds：PTC 会话发的版（命令行 lark-ship）——跑两次还红的不开 bot 任务，带证据交回会话当场改（status = returned，下次再发重跑）。
 * deps：{ runNode?, readFailedRequests?, lib?, notify(text, { kind, key })?, redDepsOf({ project, env })?, holdBugs?, dir?, listWaves?, targetOf?, specFiles?, lastShipAt?,
 *         changedFilesOf?, reshipEnvsOf?, demotedChecks?, appendLedger? }（后四个给构建检查用，lib/lark-wave-build）。
 */
export const runWave = async ({ project, env, commit = null, branch = null, target = null, forceFiles = null, via = null, returnReds = false, localConfig = {}, deps = {} }) => {
  const dir = deps.dir || WAVE_DIR
  const cwd = waveCwdOf(project)
  const own = cwd !== consumerRoot
  const branchHead = commit || (own ? git(cwd, ['rev-parse', 'HEAD']) : null)
  if (!branchHead) return null
  const branchName = branch || (own ? git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) : null)
  const lib = deps.lib || (await importShared(P2C_ARCHIVE_LIB).catch(() => null))
  if (!lib?.archiveView) return null
  const merged = target || (deps.targetOf || waveTargetOf)({ project, env, head: branchHead })
  const head = merged.commit
  const where = targetNote({ env, target: merged })
  const view = lib.archiveView(lib.readArchive({ cacheRoot: prdCacheRoot, id: project }))
  const specsDir = join(prdCacheRoot, project, 'browser-specs')
  const files = (deps.specFiles || specFilesOf)({ specsDir })
  const newSpecs = newSpecsOf({ ...files, shipped: readShippedSpecs({ project, env, dir }), lastShipAt: (deps.lastShipAt || lastShipAtOf)({ project, env }) })
  const bugNoOf = bugNoOfCaseSpec(view)
  const plan = wavePlanOf({
    view, env, head, specExists: (name) => Boolean(files.hashes[name]) || existsSync(join(specsDir, `${name}.mjs`)),
    waves: (deps.listWaves || listWaves)({ project, env, dir }),
    forceFiles, newSpecs, specHashOf: (spec) => files.hashes[spec] || null,
    git: {
      filesDiffer: (list) => Boolean(git(cwd, ['diff', '--name-only', `origin/${env}`, head, '--', ...list])),
      // 按内容比（git diff 比 blob），不要求祖先关系：之前几轮验的可能是别的合并结果
      changed: (from, to, list) => gitFiles(cwd, ['diff', '--name-only', from, to, '--', ...list]),
    },
  })
  const reused = plan.reused
  const reusedNote = `${Object.keys(reused).length ? `；${Object.keys(reused).length} 个已验过（之前几轮、spec 和代码都没变），没跑第二遍` : ''}${where ? `；${where}` : ''}${forcedNote({ forceFiles, forced: plan.forced })}`
  // 解完冲突的提交：记下冲突文件和必须真跑的 spec（下次同一份解法再发时，只有这种轮能给冲突用例作复用的凭据）
  const conflictFields = forceFiles ? { conflictFiles: forceFiles, forced: plan.forced || [] } : {}
  const base = {
    version: WAVE_PLAN_VERSION, project, env, branch: branchName, commit: head, head: branchHead, onto: merged.onto || null, mergeNote: merged.note || null, ...conflictFields,
    // 谁跑的：worker 后台跑的（runner）跑完之后的事归 worker 办；发版时当场跑的（lark-ship）由那次发版自己接着办
    ...(via ? { via } : {}),
    round: plan.round, specs: plan.specs, bugs: plan.bugs, reused, specHashes: pick(files.hashes, plan.round), startedAt: new Date().toISOString(), pid: process.pid,
  }
  if (!plan.specs.length) {
    const state = { ...base, status: 'green', results: waveResultsOf({ reused }), failed: [], fixing: [], stuck: [], notVerified: [], postDeploy: [], deferred: [], detail: `${plan.round.length ? '这批改动的用例都验过了' : '这批没有要验的用例（没有未发的 bug、没有新写的 spec）'}${reusedNote}`, finishedAt: base.startedAt }
    writeWave({ state, dir })
    return state
  }
  const previous = readWave({ project, env, dir })
  writeWave({ state: { ...base, status: 'running' }, dir })
  const run = (list) => runSpecsOnCommit({ d: deps, projectId: project, env, commit: head, specs: list, repo: cwd, localConfig })
  let verdict = await run(plan.specs)
  // 没跑成先自救一次：设施原因没跑的那几个原样再跑（会话文件带锁续期、dev server 会重起；5xx 在 runSpecsOnCommit 里已再探）
  const retry = infraNotRunOf(verdict, plan.specs)
  if (retry.length) {
    console.log(`[lark-worker] 收口自测：${project} ${env} 有 ${retry.length} 个没跑成（${degradeReasonOf(verdict, retry)}），原样重跑一次`)
    verdict = mergeRetry({ first: verdict, again: await run(retry).catch(() => null), retried: retry })
  }
  // 合进 origin/<环境> 之后构建不过（selftest 汇总的 buildErrors）：报错在这次改的文件里就拦、退回修复，否则只记（lib/lark-wave-build）
  const buildErrors = verdict.buildErrors || []
  // 这次要发的改动：需求分支相对环境分支（合并基点起）改过的文件
  const changedFilesOf = deps.changedFilesOf || (() => gitFiles(cwd, ['diff', '--name-only', `${merged.onto || `origin/${env}`}...${branchHead}`]) || [])
  const changedFiles = buildErrors.length ? changedFilesOf({ project, env, head: branchHead, onto: merged.onto }) : []
  const demoted = buildErrors.length ? (deps.demotedChecks || demotedChecks)() : []
  const buildEnforce = enforceOf(BUILD_CHECK_ID, { demoted })
  // 这份代码已经弄坏了哪些环境（已经合进这个环境分支 / 别的环境上次发它 Jenkins 挂了）：修好自动重发（lib/lark-wave-build）
  const contains = (sha, ref) => spawnSync('git', ['-C', cwd, 'merge-base', '--is-ancestor', sha, ref]).status === 0
  const reshipEnvsOf = deps.reshipEnvsOf || (() => [...new Set([
    ...(contains(branchHead, `origin/${env}`) ? [env] : []),
    ...failedShipEnvsOf({ watches: listWatches({ dir: larkDeployWatchDir }), project, head: branchHead, contains }),
  ])].filter((name) => WAVE_ENVS.includes(name)))
  const reshipEnvs = buildErrors.length ? reshipEnvsOf({ project, env, head: branchHead }) : []
  const build = await handleBuildBreak({ project, env, target: merged, buildErrors, changedFiles, enforce: buildEnforce, returnToCaller: returnReds, reshipEnvs, branch: branchName, deps: { ...(deps.redDepsOf?.({ project, env }) || {}), notify: deps.notify, now: deps.now }, dir })
  // 构建这一项进检查账（真跑起来了才记：构建不过，或者有用例跑出了结果）
  if (buildErrors.length || (verdict.passed || []).length || (verdict.failed || []).length) {
    // 单测把 dir 指到临时目录、不碰真账；真跑（dir 用默认的 WAVE_DIR）记进 runtime 的检查账，记不上不影响收口
    const appendLedger = deps.appendLedger || (deps.dir ? null : (rows) => {
      try {
        appendLedgerRows(rows)
      } catch {}
    })
    appendLedger?.([{ at: new Date().toISOString(), taskId: `wave-${project}-${env}`, epoch: 0, id: BUILD_CHECK_ID, status: buildErrors.length ? 'failed' : 'passed', enforce: buildEnforce, blocked: build.blocking, diffHash: `${branchHead}@${merged.onto || env}`, ...failureFieldsOf({ status: buildErrors.length ? 'failed' : 'passed', reason: buildErrors.length ? buildErrorLine(buildErrors[0]) : '', evidence: buildErrors[0]?.log || null }) }])
    if (!buildErrors.length) clearFixed({ project, env, dir, passed: [BUILD_ROW] })
  }
  // 红的重跑一次：绿了就算过；还红的交给 lib/lark-wave-red（环境问题记没验到，其余带证据退回修复）
  const runs = new Map((verdict.specRuns || []).map((row) => [row.name, row]))
  const firstRed = [...new Set((verdict.failed || []).map(specNameOf))]
  let stillRed = []
  let passedLater = []
  const notRunAgain = []
  if (firstRed.length) {
    const again = await run(firstRed).catch(() => null)
    for (const row of again?.specRuns || []) runs.set(row.name, row)
    const redAgain = new Set((again?.failed || []).map(specNameOf))
    passedLater = firstRed.filter((spec) => (again?.passed || []).includes(spec))
    stillRed = again ? firstRed.filter((spec) => redAgain.has(spec)) : firstRed
    if (again) for (const spec of firstRed.filter((s) => !redAgain.has(s) && !passedLater.includes(s))) notRunAgain.push({ spec, bugNo: bugNoOf(spec) || bugNoOfSpec(spec), reason: '红了以后重跑没跑成（环境原因），没验到' })
  }
  const redDeps = deps.redDepsOf?.({ project, env }) || noRedDeps
  const red = stillRed.length
    ? await handleRed({ project, env, target: merged, reds: stillRed, bugNoOf, runOf: (spec) => runs.get(spec) || null, failedRequestsOf: (row) => (deps.readFailedRequests || readFailedRequests)(row.outDir), specsDir, deps: { ...redDeps, notify: deps.notify, now: deps.now, returnToCaller: returnReds }, dir })
    : { env: [], fixing: [], stuck: [], returned: [] }
  const results = waveResultsOf({ specs: plan.specs, verdict, reused, passedLater })
  clearFixed({ project, env, dir, passed: Object.keys(results).filter((spec) => results[spec] === 'passed') })
  const enforce = bugGateModeOf(localConfig) === 'enforce'
  // 还是没跑成的（环境原因）：只降级这几个——跑绿的照算本地已验；记原因和连续次数，连续两次同一原因升级私信 + 进体检（降级不能变常态）
  const allNotRun = verdict.kind === 'env-down' || verdict.kind === 'unsupported'
  const stillNotRun = (allNotRun ? plan.specs.filter((spec) => !(verdict.passed || []).includes(spec)) : infraNotRunOf(verdict, plan.specs)).filter((spec) => !firstRed.includes(spec))
  const reason = stillNotRun.length ? degradeReasonOf(verdict, stillNotRun) : null
  const streak = reason ? (previous?.degradedReason === reason ? (previous.degradedStreak || 1) + 1 : 1) : 0
  const degradedFields = reason ? { degraded: true, degradedReason: reason, degradedStreak: streak, degradedSpecs: stillNotRun } : {}
  const fixing = [...build.fixing, ...red.fixing]
  const stuck = [...build.stuck, ...red.stuck]
  const returned = [...build.returned, ...(red.returned || [])]
  const blocking = [...fixing, ...stuck, ...returned]
  const postDeploy = plan.round.filter((spec) => results[spec] !== 'passed')
  // 这次真跑、却没验过的每一条各自为什么（selftest 汇总里那条的 status / cause / 说明原样记下）：发版回复按它说「没验到哪几条、为什么」，
  // 不把没验到的算进「通过」（lib/lark-wave-gate waveCoverageOf；PTC v1.14 L1：空跑、降级不叫绿）
  const notPassed = Object.fromEntries(plan.specs.filter((spec) => results[spec] !== 'passed').map((spec) => {
    const row = runs.get(spec) || null
    return [spec, { status: row?.status || null, cause: row?.cause || null, why: notRunWhyOf(row) }]
  }))
  const status = stuck.length ? 'stuck' : fixing.length ? 'fixing' : returned.length ? 'returned' : 'green'
  const buildFields = buildErrors.length ? { buildBroken: { blocking: build.blocking, errors: buildErrors, ours: build.ours.length } } : {}
  const summary = [
    buildErrors.length ? `合进 ${env} 后构建不过${build.blocking ? '（报错在这次改的文件里，拦）' : '（不拦）'}：${buildErrors.map(buildErrorLine).join('；')}` : '',
    passedLater.length ? `${passedLater.length} 个第一次红、重跑绿了` : '',
    red.fixing.length ? `跑两次还红、已退回修复：${red.fixing.map((row) => row.bugNo || row.spec).join('、')}` : '',
    red.stuck.length ? `修不好、已私信：${red.stuck.map((row) => row.bugNo || row.spec).join('、')}` : '',
    returned.length ? `跑两次还红、交回发版的会话改：${returned.map((row) => row.bugNo || row.spec).join('、')}` : '',
    [...red.env, ...notRunAgain].length ? `没验到（环境问题）：${[...red.env, ...notRunAgain].map((row) => row.spec).join('、')}` : '',
    reason ? `${stillNotRun.length} 个没跑成（${reason}）` : '',
  ].filter(Boolean).join('；')
  const state = {
    ...base, status, results, failed: blocking.map((row) => row.spec), fixing, stuck, ...(returned.length ? { returned } : {}), notVerified: [...red.env, ...notRunAgain],
    postDeploy, deferred: postDeploy, notPassed, ...degradedFields, ...buildFields, detail: `${verdict.detail}${summary ? `；${summary}` : ''}${reusedNote}`, finishedAt: new Date().toISOString(),
  }
  writeWave({ state, dir })
  // 环境接口报错：回项目群 @ 后端、登记在等，后端说好了在同一个提交上再跑一轮（lib/lark-env-down-post raiseWaveEnvDown，aven 11-30）
  if (verdict.kind === 'env-down' && verdict.envDown) await Promise.resolve(deps.raiseEnvDown?.({ project, env, envDown: verdict.envDown, head: branchHead })).catch((error) => console.warn(`[lark-wave] ${project} ${env} 环境报错回群没成：${String(error?.message || error).slice(0, 160)}`))
  // 服务还不支持这个环境（如 dev）：不私信，体检里报
  if (reason && reason !== 'unsupported' && (streak >= DEGRADE_ESCALATE_AT || enforce)) {
    await deps.notify?.(degradeNote({ project, env, specs: stillNotRun, reason, streak }), { kind: 'wave_result' })
  }
  // 说了不等已经发出去的提交：没过的 bug 留待处理
  if (blocking.length && readSkipped({ project, env, dir })[branchHead]) await holdSkippedBugs({ state, deps })
  return state
}

// 没接修复通道（单测 / 老调用方）：还红的退不出去 → 停下私信
const noRedDeps = { dispatchCodeFix: async () => ({ ok: false, reason: '没接修复通道' }) }

/**
 * 「在修」的那轮里，哪些退回去的用例文件自己被改过了（现在的哈希和那轮记的不一样）。纯函数。
 * 三分类删掉之后（11-27）没有「改用例当场重跑」了：退回去的任务判断是用例写得不对、只改了用例时，需求分支没有新提交，
 * 不重跑就会一直停在「在修」、任务结束后被当成修不好。
 */
export const editedSpecsOf = ({ state, hashes = {} }) => (state?.fixing || []).map((row) => row.spec)
  .filter((spec) => state.specHashes?.[spec] && hashes[spec] && hashes[spec] !== state.specHashes[spec])

// 跑完之后的事多久没办完就不再办（攒着等构建最多几十分钟；过了一天的旧轮不翻出来发）
const AFTER_WAVE_TTL_MS = 24 * 3600_000

/**
 * 这一轮跑完之后的事还要不要办（纯函数）：worker 后台跑的、已出结论、是这个提交的、还没记办完、一天之内的。
 * 跑完到办完之间 worker 重启了，或者 afterWave 返回 held（先攒着），下一分钟靠它接上。
 */
export const afterWaveDue = ({ state, head, now = Date.now() }) => Boolean(
  state && state.via === 'runner' && FINAL_STATUSES.includes(state.status) && !state.afterDone
  && (state.head || state.commit) === head && now - (Date.parse(state.finishedAt || '') || 0) < AFTER_WAVE_TTL_MS)

/**
 * worker 用的收口跑调度：每分钟 tick 一次，一次只跑一波（需求 worktree 有新提交就先跑，发的时候直接用结果）。
 * 「在修」的那轮（跑两次还红、带证据退回修复了的）：退回去修的任务都结束了、需求分支还没新提交，就算修不好，改 stuck 并私信。
 * afterWave(state)：跑完之后的事（在等的那次发版、bot 修好的 bug / 改码单——12-01 起都只私信「可以发了」）。按状态对账、不靠「跑完那一下」触发：
 *   办完了在那一轮的记录上记 afterDone；返回 'held'（有构建在跑先攒着）不记，下一分钟再办；这个提交的收口已经跑完、
 *   记录上还没记办完的，每分钟补办一次（afterWaveDue）——worker 在跑完到办完之间重启也不丢。办的过程占着这一波，不会重入。
 * deps：{ listTasks, localConfig, notify, redDepsOf, holdBugs, afterWave?, now? }。返回 { tick, busy, inFlightCount, current }。
 */
export const createWaveRunner = (deps) => {
  let current = null
  const dir = deps.dir || WAVE_DIR
  // 办跑完之后的事；出错也记办完（不每分钟重试一个会抛的动作），只有攒着的留到下一分钟
  const settle = async (state) => {
    if (!deps.afterWave) return
    let out = null
    try {
      out = await deps.afterWave(state)
    } catch (error) {
      console.warn(`[lark-worker] 收口自测跑完之后的事出错（${state.project} ${state.env}）：${String(error?.message || error).slice(0, 200)}`)
    }
    if (out !== 'held') markWaveSettled({ project: state.project, env: state.env, commit: state.commit, dir })
  }
  const tick = async () => {
    if (current || bugGateModeOf(deps.localConfig) === 'off') return
    let tasks = []
    try {
      tasks = await deps.listTasks()
    } catch {
      return
    }
    const now = (deps.now || Date.now)()
    for (const c of waveCandidatesOf({ tasks, now })) {
      const head = git(join(worktreesDir, c.project), ['rev-parse', 'HEAD'])
      const state = head ? readWave({ ...c, head, dir }) : null
      const settled = settledFixesOf({ state, tasks, head })
      // 退回去的修复只改了用例（用例在 ~/.prd-cache，不在需求分支上，没有新提交）：用例文件变了就在同一个提交上重跑，不当成修不好
      const specsEdited = settled.length ? editedSpecsOf({ state, hashes: (deps.specFiles || specFilesOf)({ specsDir: join(prdCacheRoot, c.project, 'browser-specs') }).hashes }) : []
      if (settled.length && !specsEdited.length) await markSettledFixes({ state, settled, tasks, deps, dir })
      if (!specsEdited.length && !waveDue({ busy: c.busy, state, head, isAlive, rerunAt: readWaveRerun({ ...c, dir })?.at || null })) {
        // 这个需求又有单在修（busy）就不补办：新提交的收口跑完会自己来
        if (!c.busy && afterWaveDue({ state, head, now })) {
          current = { ...c, commit: head }
          try {
            await settle(state)
          } finally {
            current = null
          }
        }
        continue
      }
      current = { ...c, commit: head }
      console.log(`[lark-worker] 收口自测：${c.project} ${c.env} 在 ${String(head).slice(0, 8)} 上跑`)
      runWave({ project: c.project, env: c.env, commit: head, via: 'runner', localConfig: deps.localConfig, deps })
        .then(async (done) => {
          if (!done) return
          console.log(`[lark-worker] 收口自测：${c.project} ${c.env} ${done.status}（${done.detail || ''}）`)
          // 跑完之后（在等修好再发的那次发版、bot 修好的 bug：私信可以发了）：占着这一波，办完才放开下一波
          await settle(done)
        })
        .catch((error) => console.warn(`[lark-worker] 收口自测出错（${c.project} ${c.env}）：${String(error?.message || error).slice(0, 200)}`))
        .finally(() => {
          current = null
        })
      return
    }
  }
  return { tick, busy: () => Boolean(current), inFlightCount: () => (current ? 1 : 0), current: () => current }
}

// 退回去修的任务都结束了、分支没新提交：结论是不用改前端代码的（要后台处理，lib/lark-wave-red notOursOf）记没验到、不拦；
// 其余这一轮改 stuck，每条私信一次（说了不等已发出去的，bug 留待处理）。全是前者 → 这一轮改 green，跑完之后的事（可以发了私信、在等的发版）重新办
export const markSettledFixes = async ({ state, settled, tasks = [], deps, dir = WAVE_DIR }) => {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const notOurs = settled.map((row) => ({ row, reason: notOursOf(byId.get(row.taskId)) })).filter((hit) => hit.reason)
  const rest = settled.filter((row) => !notOurs.some((hit) => hit.row === row))
  const notVerified = [...(state.notVerified || []), ...notOurs.map(({ row, reason }) => ({ spec: row.spec, bugNo: row.bugNo, reason, notOurs: true }))]
  const side = notOurs.length ? `；${notOurs.map((hit) => hit.row.bugNo || hit.row.spec).join('、')} 修复单结论是要后台处理、不用改前端代码，不拦` : ''
  if (!rest.length) {
    const base = { ...state }
    delete base.afterDone // 跑完之后的事按 green 重新办（可以发了私信 / 在等的发版）
    writeWave({ state: { ...base, status: 'green', fixing: [], failed: [], notVerified, detail: `${state.detail}${side}`, finishedAt: new Date().toISOString() }, dir })
    return
  }
  await markStuck({ state: { ...state, notVerified, detail: `${state.detail}${side}` }, settled: rest, deps, dir })
}

const markStuck = async ({ state, settled, deps, dir = WAVE_DIR }) => {
  const stuck = settled.map((row) => ({ ...row, rounds: row.round }))
  const next = { ...state, status: 'stuck', fixing: [], stuck: [...(state.stuck || []), ...stuck], detail: `${state.detail}；退回去修的任务结束了，需求分支没有新提交` }
  writeWave({ state: next, dir })
  for (const row of settled) {
    const ev = { spec: row.spec, bugNo: row.bugNo, failedSteps: row.step ? [row.step] : [], outDir: row.outDir || null }
    await deps.notify?.(stuckNote({ project: state.project, env: state.env, ev, rounds: row.round, why: `退回去修的任务（${row.taskId}）结束了，需求分支没有新提交` }), { kind: 'wave_stuck', key: `wave-stuck-${state.project}-${state.env}-${row.spec}-${String(state.head).slice(0, 8)}`, ask: { question: 'ship_go', params: { project: state.project, env: state.env, commit: state.head, topic: row.spec } } })
  }
  if (readSkipped({ project: state.project, env: state.env })[state.head]) await holdSkippedBugs({ state: next, deps })
}

