/**
 * bot 修好并验过的 bug：收口绿了私信「可以发了」（aven 12-01：bot 自动发版统一关掉——原来这里是 bug 修好自动发 test 的常设授权，
 * aven 11-27 定、11-29 起记进发版登记簿由执行器发；现在 test / pre 一样，不发，私信他、他说「发 <环境> <需求号>」才发，lib/lark-ship-ready）。
 *   收口自测（lib/lark-wave）在需求分支当前提交上绿了、够格（lib/lark-wave-gate shipEligibility qualityOk：整轮没跑成、一条都没验到、在修都不够；
 *   没验全 / 红在后台接口上的不说可以发，照实私信没验到哪几条）→
 *   这一波里有「bot 已修完合进分支、修复还没进 <环境>」的 bug 单 → 私信：哪个需求、哪个环境、哪几个 bug、自测结果、口令。
 *   改 bug 阶段只说 test / pre（dev 是和后端联调阶段用的，不在 bug 流程里，aven 11-27）。
 * 同需求同环境只留一条：新提交绿了说新的、撤旧的（lib/lark-ship-ready noteShipReady）；新那条按 origin/<环境>..提交 列全这次能带上的 bug。
 * bug 表「待推版 → 已推版」照旧在真正部署、核对过之后改（lib/lark-bug-retest-mark），和这里无关。
 * 涉及后端的单部署核对通过后负责RD 去掉前端、端口去掉前端在 lib/lark-bug-reassign planFrontDone（经 lib/lark-bug-retest-mark）。
 */

import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

import { readBugMetaFromText } from './lark-bugtable-parse.mjs'
import { gateEnvOf } from './lark-bug-selftest-gate.mjs'
import { worktreesDir } from './lark-paths.mjs'
import { shipCheckedOf, shipEligibility } from './lark-wave-gate.mjs'
import { noteShipReady, shipReadyText } from './lark-ship-ready.mjs'
import { finalStatusOf, isDone } from './lark-task-status.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'

// 说「可以发了」的环境（bug 流程只到 test / pre）
export const READY_ENVS = ['test', 'pre']
// 不够说可以发、但还要照实私信没验到哪几条的结论（结论名是共用 selftest-result 的 VERDICTS；够不够格只问 canSayReadyToShip）
const UNVERIFIED_SAY = new Set(['degraded', 'not-ours'])

/** 纯函数：这一波（需求 × 环境）里修好了的 bug 单（可以说可以发了的候选）→ [{ id, recordId, bugNo }]（还没看修复进没进环境）。 */
export const autoShipCandidatesOf = ({ tasks = [], project, env }) => tasks.filter((task) => {
  // 修好了 = 收口后落在 done / done_with_warnings（lib/lark-task-status finalStatusOf：回写挂起算修好，回执没送达按真正的结论）
  if (!isBugTableTask(task) || task.project !== project || !isDone(finalStatusOf(task))) return false
  return gateEnvOf(readBugMetaFromText(task.text).env) === env
}).map((task) => ({ id: task.id, recordId: task.recordId || task.id, bugNo: readBugMetaFromText(task.text).bugNo || task.recordId || task.id }))

const unverifiedOf = (state) => (state.notVerified?.length ? `（${state.notVerified.length} 个浏览器检查因环境问题没验到）` : '')

/**
 * 收口跑完之后调（lib/lark-wave createWaveRunner afterWave）：这一波有修好没发的 bug 就私信「可以发了」，不发。
 * deps：{ listTasks, refresh({ project, env })?, unshipped({ project, env, head, recordId, bugNo }) → bool, notify(text, { kind, key }), config, listSent?, recall? }。
 * 返回 null（没得说）或 { status: 'notified', bugs }。
 */
export const autoShipAfterWave = async ({ state, deps }) => {
  if (!state?.branch || !state.commit || !READY_ENVS.includes(state.env)) return null
  const elig = shipEligibility({ state, env: state.env, origin: 'bot' })
  // 不够格说可以发的（共用 canSayReadyToShip）：没验全、红的都在后台接口上，照实说没验到哪几条；一条都没验到（全没跑成）、整轮没跑成、没绿不说
  const unverified = !elig.qualityOk && !state.degraded && UNVERIFIED_SAY.has(elig.verdict)
  if (!elig.qualityOk && !unverified) return null
  // 先拉一下环境分支：已经发出去的，再看就是「已经发过」
  deps.refresh?.({ project: state.project, env: state.env })
  const tasks = await deps.listTasks().catch(() => [])
  const bugs = autoShipCandidatesOf({ tasks, project: state.project, env: state.env })
    .filter((bug) => deps.unshipped({ project: state.project, env: state.env, head: state.commit, recordId: bug.recordId, bugNo: bug.bugNo }))
  if (!bugs.length) return null
  // 不说「发版前自测绿了」：这一轮可能一条浏览器检查都没有（BUG-8482 11-27 就是空跑绿），自测结果按这一轮实际验到的说（shipCheckedOf）
  const text = shipReadyText({ project: state.project, env: state.env, branch: state.branch, head: state.commit, what: `${bugs.map((bug) => bug.bugNo).join('、')} 修好了${unverifiedOf(state)}`, checked: shipCheckedOf(state), ready: elig.qualityOk })
  await noteShipReady({ project: state.project, env: state.env, head: state.commit, text, deps })
  return { status: 'notified', bugs }
}

const gitOut = (cwd, args, timeout = 60_000) => {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout })
  return res.status === 0 ? String(res.stdout || '').trim() : null
}

/** worker 用的真实依赖。 */
export const autoShipDeps = ({ listTasks, notify, localConfig }) => ({
  listTasks,
  notify,
  config: localConfig,
  // 修复提交（bot 的带 [记录 id]，人手修的写 BUG 编号）还在 origin/<环境> 之后 = 没发
  unshipped: ({ project, env, head, recordId, bugNo }) => Boolean(gitOut(join(worktreesDir, project), ['log', '--format=%h', '-i', '--fixed-strings', `--grep=[${recordId}]`, ...(bugNo ? [`--grep=${bugNo}`] : []), `origin/${env}..${head}`])),
  // 连不上就用本地记的（最多等 20 秒，不卡主循环）
  refresh: ({ project, env }) => gitOut(join(worktreesDir, project), ['fetch', '-q', 'origin', env], 20_000),
})
