/**
 * PTC 单开工前的 worktree（aven 11-30；哪些单算 PTC 单见 lib/lark-work-context isPtcTask）：建 / 复用 PTC 那份 ~/github/<需求号>。
 * 只用 PTC 自己的脚本：§0 preflight.mjs 定模式、§4 worktree.mjs 建分支和装依赖，这里不另写一套 git 流程；执行器怎么做全在 SKILL.md。
 *   · 已有 ~/github/<需求号>：
 *       有未提交改动、而且认得出是 bot 自己上一趟 PTC 单留下的半成品（下面「认半成品」）→ 续做，执行器提示里告诉它接着做；
 *       有未提交改动、这一轮接的是盯这个需求的会话没交接留下的单、会话就在这个 worktree 里做（下面「接着会话做」）→ 原地接着做；
 *       有未提交改动（或 git 状态读不了）、认不出是谁的 → 不碰、不开工，停下说明（可能是 aven 的会话在做）。这是唯一的「两边同开」处理，不加别的闸；
 *       干净、在 feature/<需求号>（或 12-08 前预检 10 时开的 feature/<需求号>-p2c）→ 复用，执行器按 PTC「续做」接着做；
 *       干净、在别的分支 → 不是 PTC 开的现场，退回原路（在已有 worktree 里按普通改码单做）。
 *   · 没有：preflight.mjs 退出码 0 / 10 / 20（别的退出码 = 预检自己没跑通，不算 PTC 单，退回原路：按普通改码单在 feature/<需求号> 上做，同 prepareProjectWorktree）；
 *     worktree.mjs 建 feature/<需求号>：远端已有同名分支时它自己按 judgment.md §3 定（最近提交是我们的就接着做，别人的退出 3）；
 *     退出 3 = 停下问 aven，不另开 -p2c、不退回 online（aven 12-08，K11）。预检和建分支在主仓管理锁里
 *     （带 --skip-install，和别的任务的 git worktree 管理不交叠），锁外再跑一次 worktree.mjs 装依赖（复用已建的那份，只装依赖）。
 * 11-28 那版（任务壳 / 分段 / 状态文件 / 驾驶位 / 预算 / 道表）整套回退过（1e039440），这里不再造。
 *
 * 认半成品（aven 11-30：PTC 单撞上任务总预算 150 分钟，改动留在 ~/github/<ID> 没提交，下次重试却当成「你的会话在做」停下）：
 *   · 记 / 指纹 / 对不对得上 / 上一代认领 / 为什么停：12-01 C3 起和普通改码单共用 lib/lark-resume-context（这里的旧名照旧导出）。
 *   · 认：下一趟开工时工作区不干净，就找这个需求号审计里最近一次半成品记录（同一个 worktree），是 PTC 单记的、分支还是 PTC 开的那条、
 *     分支 HEAD 指纹都对得上（或 HEAD 只是前进了、工作区改动指纹没变：并行 bug 单合回需求分支，见 resume-context「advanced」）= 自上一趟结束后没人动过工作区，
 *     是 bot 自己的半成品 → 续做；任何一样对不上（有人改过、切过分支、记录是别的类单留下的）或审计已过留存期（7 天）→ 认不出，按原规矩不碰、私信。
 *   · 指纹认不出时再看本单上一代（12-01，findPriorClaim / isPriorEpochClaim）：重启只给 3 秒收尾、崩溃走不到收尾，都记不上 ptcLeftover；
 *     本单被 worker 自己交还（不是人发起的新一轮）、上一代审计里开工时的分支 / HEAD 和现在一样 → 也算自己的半成品，不核内容。
 *   · 认出来后能续就续原会话（priorSessionOf：上一趟审计日志里的 claude 会话 id，存档还在才续），见 docs/plan/plan-ptc-resume-2026-12-01.md。
 *   · 干净现场也续（aven 12-01）：§1–§3.5 还没改代码就被打断，工作区是干净的，原来只按「续做」开新会话、上下文全丢（排空打断最常落在这段）；
 *     本单上一代审计里开工时的分支 / HEAD 和现在一样、会话存档还在，就续原会话。干净现场没有内容要核，不要求是 worker 自己回的队。
 *   · 为什么停、停下之后人又说了什么（ptcStopOf，aven 12-01 PR-02838 卡死）：续会话时提示里要分清「被打断」和「停下等人、人回了话」，
 *     后者把人新补的话交给会话（续上的会话看不到任务正文），见下面「上一趟为什么停」。
 *
 * 接着会话做（aven 12-09 R2 补 PTC 这一半）：会话接管失效没交接，交给它的单由 bot 接着做（lib/lark-session-claim-orphans）。开工前
 * lib/lark-runner-steps routeDirtyWorktree 已认出这一轮是不是接着会话做、会话的工作目录是不是这个 worktree（workContext.sessionTakeover.sameCwd，
 * lib/lark-resume-context sessionTakeoverAt，只认一处）。是 → 未提交改动是会话的半成品：分支是 PTC 开的按 PTC 续做，不是就按普通改码单在这个 worktree 里做；
 * 都带 sessionTakeover.inPlace（提示里「接着会话做」一段，收尾和本轮改的一起提交）。原来只有普通改码单接得上，PTC 单撞上会话的未提交改动就停下私信。
 */

import { existsSync, readFileSync } from 'node:fs'

import { claudeSessionFileOf } from './lark-claude-sessions.mjs'
import { P2C_PREFLIGHT_TOOL, P2C_WORKTREE_TOOL, consumerRoot } from './lark-paths.mjs'
import { LEFTOVER_FILES_MAX, STOP_KINDS, findLeftover, findPriorClaim, isAncestorAt, isPriorEpochClaim as isPriorEpochClaimAt, isWorkerRequeue, lastSessionIdOf, leftoverFingerprintOf, leftoverMatchOf, newWordsOf, resumeContextOf, resumedFromWaitOf } from './lark-resume-context.mjs'
import { spawnResult } from './lark-spawn-async.mjs'
import { TASK_KINDS } from './lark-task-kind.mjs'
import { tempWorktreeContextFor } from './lark-work-context.mjs'
import { gitAt, withRepoAdmin, worktreeState } from './lark-worker-git.mjs'

// 认半成品 / 续原会话 / 为什么停的共用件在 lib/lark-resume-context（12-01 C3），这里的旧名照旧导出（单测、别的调用方不变）。
export { STOP_KINDS, findPriorClaim, isWorkerRequeue, lastSessionIdOf, leftoverFingerprintOf, newWordsOf, resumedFromWaitOf }

// preflight.mjs 的退出码（PTC SKILL §0）：0 干净 | 10 远端有在途分支 | 20 已合入 online（复核补缺）
export const PREFLIGHT_EXIT = Object.freeze({ clean: 0, inFlight: 10, merged: 20 })
// worktree.mjs 拒绝建（路径不在时 = 远端已有同名分支）
const WORKTREE_REFUSED = 3
const MIN = 60_000
const TIMEOUT = Object.freeze({ preflight: 3 * MIN, create: 5 * MIN, install: 20 * MIN })

/** 认作 PTC 开的分支：feature/<ID>；feature/<ID>-p2c 是 12-08 前预检 10 开的，只为续做旧现场还认，不再新开。纯函数。 */
export const ptcBranchesOf = (id) => [`feature/${id}`, `feature/${id}-p2c`]

/** worktree 有未提交改动时停下的说明（同预取读不到那种停法：{ summary, blockers, nextStep }）。纯函数。 */
export const ptcHeldOf = ({ id, cwd, state }) => ({
  summary: `${cwd} 有未提交的改动${state === 'error' ? '（git 状态读不了）' : ''}，可能是你的会话正在做 ${id}；这单按 PTC 要在这个 worktree 里做，我没碰它、没开工。`,
  blockers: [`${cwd} 不干净（git status ${state === 'error' ? '读不了' : '有未提交改动'}）`],
  nextStep: '那边提交或撤掉改动后回复本单，我接着按 PTC 做。',
})

// ——— 认半成品（PTC 那一类）———

/** 这个需求号审计里最近一次记在这个 worktree 上的半成品（不论哪类单记的：最近那笔才代表现场，是不是 PTC 的由 isOwnLeftover 判）；没有返回 null。dir 可注入（单测）。 */
export const findPtcLeftover = findLeftover

/** 现场和记下的那笔对得上（同一条分支、指纹一样，或 HEAD 只是前进了、工作区指纹没变），记录是 PTC 单留下的、分支还是 PTC 开的那条才算 bot 自己的半成品。纯函数（isAncestor 注入）。 */
export const isOwnLeftover = ({ id, leftover, current, isAncestor }) => Boolean(leftover) && (leftover.kind || TASK_KINDS.ptc) === TASK_KINDS.ptc
  && Boolean(leftoverMatchOf({ leftover, current, isAncestor })) && ptcBranchesOf(id).includes(current.branch)

// ——— 续原会话（docs/plan/plan-ptc-resume-2026-12-01.md §2.1）———
// 上一趟的 claude 会话存档还在就 --resume 它接着做：读过的 PRD、清单、定下的方案、做到哪一批都在会话里，不用新会话从 diff 倒推。
// 会话 id 从上一趟的审计日志取（init 事件），不另存状态，老进程跑出来的日志一样能用。12-01 探针：停在子 agent / 前台命令中间被 SIGTERM 的会话续得上。
// 会话存档路径只在 lib/lark-claude-sessions 一份（清理也按它定位），这里转出去给原来的调用方。
export { claudeSessionFileOf }

/** 上一趟能续的会话 id：审计日志读得到、取得到 id、存档还在才给；否则 null（开新会话，照 SKILL「续做」读盘）。readFile / exists 可注入（单测）。 */
export const priorSessionOf = ({ auditJson, cwd, readFile = readFileSync, exists = existsSync, home }) => {
  if (!auditJson) return null
  let text
  try {
    text = readFile(auditJson.replace(/\.json$/, '.log'), 'utf8')
  } catch {
    return null
  }
  const sessionId = lastSessionIdOf(text)
  return sessionId && exists(claudeSessionFileOf({ cwd, sessionId, home })) ? sessionId : null
}

/** 上一代是本单、worker 自己回的队、分支和 HEAD 都没变，分支还是 PTC 开的那条 → 自己的半成品。纯函数。 */
export const isPriorEpochClaim = ({ id, ...rest }) => isPriorEpochClaimAt({ ...rest, branches: ptcBranchesOf(id) })

/** 上一趟为什么停、停下后人又说了什么（PTC 续原会话：带停下后新补的话），见 lib/lark-resume-context resumeContextOf。 */
export const ptcStopOf = (args) => resumeContextOf({ ...args, session: true })

// 日志里那半句：为什么停、带没带人新补的话
const stopLog = (stop) => `${{ waiting: '上一代停下等人、人回了话', budget: '上一代跑满任务总预算', failed: '上一代失败收场', interrupted: '上一代被打断' }[stop?.kind] || '上一代停了'}${stop?.words ? '，带上停下后新补的话' : ''}`

const outputTail = (res, max = 600) => String(res?.stdout || '').trim().slice(-max)
const errorTail = (res) => String(res?.stderr || res?.stdout || res?.error?.message || '').trim().slice(-300)

const REAL_DEPS = {
  exists: existsSync,
  state: worktreeState,
  branchOf: (cwd) => String(gitAt(cwd, ['branch', '--show-current']).stdout || '').trim(),
  findLeftover: findPtcLeftover,
  isAncestor: isAncestorAt,
  priorSession: priorSessionOf,
  findClaim: findPriorClaim,
  stopOf: ptcStopOf,
  fingerprint: leftoverFingerprintOf,
  // 异步子进程（aven 11-25：不卡 worker 的事件循环）；PTC 脚本自己读 ~/github/<ID>、~/.prd-cache
  run: (script, args, timeout) => spawnResult(process.execPath, [script, ...args], { timeout, maxBuffer: 8 * 1024 * 1024 }),
  lock: withRepoAdmin,
  log: (line) => console.log(line),
}

// ——— 有需求号的单在哪做（judgment.md §3 核心 2–3，aven 12-08）：都调 PTC 的 worktree.mjs 建 feature/<需求号>，bot 不另写 git 流程 ———
const repoArgs = () => ['--repo', consumerRoot]

/** 建 feature/<需求号>（--skip-install，调用方在锁里调）：{ branch } 或 { refused }（退出 3：远端同名分支最近提交不是我们的 / 路径不是 worktree / 分支不符）；别的失败抛错。 */
const createFeature = async ({ id, d }) => {
  const branch = `feature/${id}`
  const created = await d.run(P2C_WORKTREE_TOOL, [id, ...repoArgs(), '--branch', branch, '--skip-install'], TIMEOUT.create)
  if (created.status === WORKTREE_REFUSED) return { refused: created }
  if (created.status !== 0) throw new Error(`建 worktree（worktree.mjs --branch ${branch}）没成（退出码 ${created.status}）：${errorTail(created)}`)
  return { branch }
}

// 锁外再跑一次 worktree.mjs 装依赖（复用已建的那份，只装依赖）
const installDeps = async ({ id, cwd, branch, d }) => {
  const installed = await d.run(P2C_WORKTREE_TOOL, [id, ...repoArgs(), '--branch', branch], TIMEOUT.install)
  if (installed.status !== 0) throw new Error(`${cwd} 依赖没装好（worktree.mjs 退出码 ${installed.status}）：${errorTail(installed)}`)
}

/** worktree.mjs 拒绝建 feature/<需求号> 时停下的说明（同 ptcHeldOf 的停法）。纯函数。 */
export const featureRefusedOf = ({ id, cwd, res }) => ({
  summary: `${id} 要在 feature/${id} 上做，${cwd} 建不了：${outputTail(res, 300) || errorTail(res)}。按判断标准 §3 不在别人的分支上叠、不另开分支、也不从 online 拉临时分支，我没开工。`,
  blockers: [`worktree.mjs 拒绝建 feature/${id}（退出码 3）`],
  nextStep: `你定在哪个分支做（或那个分支的人确认可以接着做）后回复本单，我接着做。`,
})

/**
 * 有需求号、本地还没 ~/github/<需求号> 的改码单（lib/lark-work-context needsWorktree）：开工前用共用工具建 feature/<需求号> 再做。
 * 返回 { workContext, held }：held 非空 = 工具拒绝（停下问 aven）；并行修的 bug 单建好后换成基于它的隔离 worktree（task-runner 接着取基线）。建不了别的原因抛错。
 */
export const prepareProjectWorktree = async ({ task, workContext, deps = {} }) => {
  const d = { ...REAL_DEPS, ...deps }
  const id = workContext.projectId
  const cwd = workContext.cwd
  const { needsWorktree: _needs, parallelBugPending, ...plain } = workContext
  if (!d.exists(cwd)) {
    const made = await d.lock(() => createFeature({ id, d }))
    if (made.refused) return { workContext: plain, held: featureRefusedOf({ id, cwd, res: made.refused }) }
    if (!d.exists(cwd)) throw new Error(`worktree.mjs 说建好了，但 ${cwd} 不在（只建在 ~/github/<需求号>，和 bot 的业务仓目录对不上）`)
    await installDeps({ id, cwd, branch: made.branch, d })
    d.log(`[lark-worker] ${task.id} ${cwd} 已建（${made.branch}，judgment.md §3）`)
  }
  return { workContext: parallelBugPending ? { ...tempWorktreeContextFor(task, { sourceWorktree: cwd }), parallelBug: true } : plain, held: null }
}

/**
 * 返回 { workContext, held }：held 非空 = 停在开工前（不干净 / worktree.mjs 拒绝）；预检没跑通时按普通改码单在 feature/<需求号> 上做（prepareProjectWorktree，不带 ptc）；workContext.ptc = { branch, resumed, preflight: { code, output } | null, leftover?, resumeSessionId? }，
 * leftover = 认出来的上一趟半成品 { taskId, epoch, at, files, fileCount, reason }（只在续做半成品时有）；resumeSessionId = 上一趟能续的 claude 会话（priorSessionOf，续不上不带）；
 * stop = 上一趟为什么停、停下后人又说了什么（ptcStopOf，认出了上一趟才有）；
 * 退回原路时 workContext 不带 ptc。准备失败（建不了 / 依赖装不上）抛错，调用方按准备失败报。
 */
export const preparePtcWorktree = async ({ task, workContext, deps = {} }) => {
  const d = { ...REAL_DEPS, ...deps }
  const id = workContext.projectId
  const cwd = workContext.cwd
  if (d.exists(cwd)) {
    const state = d.state(cwd)
    if (state === 'dirty') {
      const leftover = d.findLeftover({ id, cwd })
      const current = leftover ? d.fingerprint({ cwd }) : null
      if (isOwnLeftover({ id, leftover, current, isAncestor: (ancestor, head) => d.isAncestor({ cwd, ancestor, head }) })) {
        const advanced = current.headSha !== leftover.headSha // HEAD 只是前进了（并行 bug 单合回），工作区指纹没变
        const { taskId, epoch, at, files, fileCount, reason } = leftover
        const resumeSessionId = d.priorSession({ auditJson: leftover.auditJson, cwd })
        const stop = d.stopOf({ id, task, prior: leftover })
        d.log(`[lark-worker] ${task.id} ${cwd} 的未提交改动是 bot 上一趟（${taskId} e${epoch}）留下的半成品（${advanced ? `工作区指纹对得上，HEAD 从 ${leftover.headSha.slice(0, 12)} 前进到 ${current.headSha.slice(0, 12)}` : '指纹对得上'}），接着做（${stopLog(stop)}）：${resumeSessionId ? `续原会话 ${resumeSessionId}` : '原会话续不上（日志 / 存档不在），开新会话按「续做」读盘'}`)
        return { workContext: { ...workContext, ptc: { branch: current.branch, resumed: true, preflight: null, leftover: { taskId, epoch, at, files, fileCount, reason, ...(advanced ? { via: 'advanced' } : {}) }, stop, ...(resumeSessionId ? { resumeSessionId } : {}) } }, held: null }
      }
      const claim = d.findClaim({ id, task, cwd })
      const now = claim ? (current || d.fingerprint({ cwd })) : null
      if (isPriorEpochClaim({ id, task, claim, current: now })) {
        const resumeSessionId = d.priorSession({ auditJson: claim.auditJson, cwd })
        const stop = d.stopOf({ id, task, prior: claim })
        d.log(`[lark-worker] ${task.id} ${cwd} 的未提交改动是本单上一代（e${claim.epoch}）被 worker 交还时留下的（分支、HEAD 没变），接着做（${stopLog(stop)}）：${resumeSessionId ? `续原会话 ${resumeSessionId}` : '原会话续不上，开新会话按「续做」读盘'}`)
        const half = { taskId: claim.taskId, epoch: claim.epoch, at: claim.at, files: now.files.slice(0, LEFTOVER_FILES_MAX), fileCount: now.files.length, reason: claim.reason, via: 'claim' }
        return { workContext: { ...workContext, ptc: { branch: now.branch, resumed: true, preflight: null, leftover: half, stop, ...(resumeSessionId ? { resumeSessionId } : {}) } }, held: null }
      }
      const takeover = workContext.sessionTakeover
      if (takeover?.sameCwd) {
        const branch = d.branchOf(cwd)
        const ptcBranch = ptcBranchesOf(id).includes(branch)
        d.log(`[lark-worker] ${task.id} ${cwd} 的未提交改动是会话 ${takeover.session} 没交接留下的（${takeover.fileCount} 个文件），在原 worktree 接着做（${ptcBranch ? `${branch}，按 PTC 续做` : `${branch || '(detached)'} 不是 PTC 开的分支，按普通改码单做`}）`)
        const inPlace = { ...takeover, inPlace: true }
        if (!ptcBranch) {
          const { ptc: _ptc, ...plain } = workContext
          return { workContext: { ...plain, sessionTakeover: inPlace }, held: null }
        }
        return { workContext: { ...workContext, sessionTakeover: inPlace, ptc: { branch, resumed: true, preflight: null } }, held: null }
      }
      if (leftover) d.log(`[lark-worker] ${task.id} ${cwd} 有上一趟的半成品记录，但现场对不上（有人改过 / 提交过 / 切过分支）：不碰`)
    }
    if (state !== 'clean') return { workContext, held: ptcHeldOf({ id, cwd, state }) }
    const branch = d.branchOf(cwd)
    if (!ptcBranchesOf(id).includes(branch)) {
      const { ptc: _ptc, ...plain } = workContext
      d.log(`[lark-worker] ${task.id} ${cwd} 在 ${branch || '(detached)'} 上，不是 PTC 开的分支：按普通改码单在这个 worktree 里做`)
      return { workContext: plain, held: null }
    }
    // 干净现场被打断也续原会话（aven 12-01）：本单上一代审计里开工时的分支 / HEAD 和现在一样、会话存档还在 → 续；否则照旧开新会话按「续做」读盘
    const claim = d.findClaim({ id, task, cwd })
    const now = claim ? d.fingerprint({ cwd }) : null
    const same = Boolean(now?.ok) && now.branch === claim.branch && now.headSha === claim.headSha
    const resumeSessionId = same ? d.priorSession({ auditJson: claim.auditJson, cwd }) : null
    if (!resumeSessionId) return { workContext: { ...workContext, ptc: { branch, resumed: true, preflight: null } }, held: null }
    const stop = d.stopOf({ id, task, prior: claim })
    d.log(`[lark-worker] ${task.id} ${cwd} 干净、在 ${branch} 上，本单上一代（e${claim.epoch}）停时还没改代码（${stopLog(stop)}）：续原会话 ${resumeSessionId}`)
    return { workContext: { ...workContext, ptc: { branch, resumed: true, preflight: null, stop, resumeSessionId } }, held: null }
  }
  const { preflight, branch, unchecked, refused } = await d.lock(async () => {
    const checked = await d.run(P2C_PREFLIGHT_TOOL, [id, ...repoArgs()], TIMEOUT.preflight)
    if (!Object.values(PREFLIGHT_EXIT).includes(checked.status)) return { unchecked: checked } // 预检没跑通：不算 PTC 单（isPtcTask 的「预检能跑通」），下面退回原路
    const made = await createFeature({ id, d })
    return made.refused ? { refused: made.refused } : { preflight: checked, branch: made.branch }
  })
  if (unchecked) {
    d.log(`[lark-worker] ⚠ ${task.id} PTC 预检（preflight.mjs）没跑通（退出码 ${unchecked.status}）：${errorTail(unchecked)}；不按 PTC 做，按普通改码单在 feature/${id} 上做`)
    const { ptc: _ptc, ...plain } = workContext
    return prepareProjectWorktree({ task, workContext: { ...plain, needsWorktree: true }, deps })
  }
  if (refused) return { workContext, held: featureRefusedOf({ id, cwd, res: refused }) }
  if (!d.exists(cwd)) throw new Error(`worktree.mjs 说建好了，但 ${cwd} 不在（PTC 只建在 ~/github/<需求号>，和 bot 的业务仓目录对不上）`)
  await installDeps({ id, cwd, branch, d })
  d.log(`[lark-worker] ${task.id} PTC worktree ${cwd} 已建（${branch}，预检退出码 ${preflight.status}）`)
  return { workContext: { ...workContext, ptc: { branch, resumed: false, preflight: { code: preflight.status, output: outputTail(preflight) } } }, held: null }
}
