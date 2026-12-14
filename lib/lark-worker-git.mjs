/**
 * Lark Worker 的 git / worktree 操作层：临时 worktree 生命周期（建/按需准备依赖/收尾提交）、
 * 命中已有 worktree 的 WIP 隔离与收尾提交、只读快照。全部围绕主仓 repoRoot 与传入的 cwd 工作。
 */

import { BASE_BRANCH, BASE_REF, BASE_REMOTE } from './lark-git-committed.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { bugNoOfTask } from './lark-bug-record.mjs'
import { partitionScopedPaths } from './lark-commit-policy.mjs'
import { roundAskOf } from './lark-round-ask.mjs'
import { repoRoot } from './lark-worker-env.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'
import { killGroup } from './lark-process-group.mjs'

// 基线 origin/online 定义在 lib/lark-git-committed（gateway 也要用），这里转出去给 worker 这边原来的 import 用
export { BASE_REF }

// fetch 重试的退避（aven 11-25：原来是 Atomics.wait 同步睡眠，退避期间整个 worker 停摆；改成 await 定时器）
const FETCH_RETRY_DELAY_MS = 1500
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 主仓根可注入：这一层会 `worktree remove --force` / `branch -D`，是整个 bot 里唯一能删掉人类
// 未看过的改动的代码，必须能在临时仓库里跑**真实 git**单测。生产路径不调用 setRepoRoot，沿用 env 解析值。
let activeRepoRoot = repoRoot
export const setRepoRoot = (root) => {
  activeRepoRoot = root || repoRoot
}

// core.quotepath=off：中文路径默认会被 git 输出成 \345\257… 八进制转义，范围核对 / 改动清单会把它当成另一个文件。
export const git = (args) => spawnSync('git', ['-C', activeRepoRoot, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8' })
export const gitAt = (cwd, args) => spawnSync('git', ['-C', cwd, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8' })

// 异步版（aven 11-25）：返回与 spawnSync 同形的 { status, signal, stdout, stderr, error? }，gitTail 等照常复用。
// 跑得久的 git（rebase / cherry-pick / merge / worktree add·remove / commit，会触发仓库钩子，实测一次 45 秒）用它，
// 不卡 worker 的事件循环（11-25 bug 合回时同步 cherry-pick 把同时在跑的前台计时器推迟成「45 秒没跑完」）。
// 毫秒级的读（rev-parse、diff --name-only 这类）仍可用同步版。stdin 给 /dev/null，和 spawnSync 不传 input 一样读到即 EOF。
// timeoutMs（可选，aven 11-28）：到点停掉，按 spawnSync 的样子报超时（status null、error.code ETIMEDOUT，同 lib/lark-spawn-async）。
// 只给会跑仓库钩子的那几步用（提交）：钩子是 sh → pnpm → lint-staged → biome 一串孙进程，只杀 git 时孙进程还攥着输出管道，close 永远等不到。
// 所以带超时的这种让 git 自成一个进程组（detached），到点给整组 SIGTERM（git 收到会删掉自己的 index.lock），再等 KILL_GRACE_MS 不走的整组 SIGKILL，
// 并且到点就交结果、不等管道关。
const KILL_GRACE_MS = 5_000
export const gitAtAsync = (cwd, args, { timeoutMs = 0 } = {}) => new Promise((resolve) => {
  const out = []
  const err = []
  let settled = false
  let timer = null
  const settle = (res) => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), ...res })
  }
  let child
  try {
    child = spawn('git', ['-C', cwd, '-c', 'core.quotepath=off', ...args], { stdio: ['ignore', 'pipe', 'pipe'], detached: timeoutMs > 0 })
  } catch (error) {
    settle({ status: null, signal: null, error })
    return
  }
  child.stdout.on('data', (chunk) => out.push(chunk))
  child.stderr.on('data', (chunk) => err.push(chunk))
  child.on('error', (error) => settle({ status: null, signal: null, error }))
  child.on('close', (status, signal) => settle({ status, signal }))
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      killGroup(child, 'SIGTERM')
      const error = Object.assign(new Error(`git ${args[0] || ''} 超过 ${Math.round(timeoutMs / 1000)} 秒没跑完，已停掉`), { code: 'ETIMEDOUT' })
      const hard = setTimeout(() => killGroup(child, 'SIGKILL'), KILL_GRACE_MS)
      hard.unref?.()
      // 等 git 自己退（SIGTERM 下它会清掉锁）最多一个宽限期；孙进程攥着管道时 close 不来，到宽限期照样交结果
      const done = () => {
        clearTimeout(hard)
        killGroup(child, 'SIGKILL')
        settle({ status: null, signal: 'SIGTERM', error })
      }
      if (child.exitCode !== null || child.signalCode !== null) return done()
      child.once('exit', done)
      setTimeout(done, KILL_GRACE_MS).unref?.()
    }, timeoutMs)
  }
})
const gitAsync = (args) => gitAtAsync(activeRepoRoot, args)

// 主仓级的 worktree 管理（fetch / worktree add·remove·prune / branch -D）在本进程里一次一个（aven 11-25）：
// 原来全是同步 git，天然不会两单交叠；改异步后两单的准备 / 收尾可能同时动主仓的 worktree 登记和 ref 锁，这里排队保持原来的先后。
// 只包主仓那几步；worktree 里的提交（跑业务仓钩子、最慢的那步）不占它，各 worktree 之间由调度器的目录道串行。不可嵌套调用。
// bug 合回（lib/lark-bug-parallel rebaseWithAi、lib/lark-bug-selftest-gate fixOnHotfix）重新检出隔离分支时的 worktree remove / prune / add 也进这把锁（aven 11-25），
// 只包这几步，那边的 rebase / 模型解冲突 / 自测都在锁外，一单不会长时间占着。
// 锁的顺序（防死锁）：目录锁（调度器的目录道 / holdCwd，含 `<worktree>#queue`）在外、这把在内，只能「先目录锁后这把」；
// 锁里只有 git，不 await holdCwd、不跑模型 / 测试，也不再进这把锁，所以拿着它的一方不会再等任何别的锁，等它的一方迟早轮到。
let repoAdminTail = Promise.resolve()
export const withRepoAdmin = (fn) => {
  const run = repoAdminTail.then(fn)
  repoAdminTail = run.catch(() => {})
  return run
}

const canonicalPath = (path) => {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path || '')
  }
}

// 实际 git 身份校验：调度层给出的 cwd 不足以证明 AI 正在正确分支工作。任务开工时记录 branch + HEAD，
// 终检和提交前再次校验，既防串 worktree/切错分支，也防 AI 绕过 Worker 自行 commit。
export const inspectWorktreeIdentity = ({ cwd, expectedBranch, expectedHeadSha } = {}) => {
  const rootResult = gitAt(cwd, ['rev-parse', '--show-toplevel'])
  const branchResult = gitAt(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const headResult = gitAt(cwd, ['rev-parse', 'HEAD'])
  const root = rootResult.status === 0 ? rootResult.stdout.trim() : ''
  const branch = branchResult.status === 0 ? branchResult.stdout.trim() : ''
  const headSha = headResult.status === 0 ? headResult.stdout.trim() : ''
  const problems = []

  if (!root) problems.push(`无法读取 ${cwd || '(missing)'} 的 git root`)
  else if (canonicalPath(root) !== canonicalPath(cwd)) problems.push(`git root ${root} 与任务 cwd ${cwd || '(missing)'} 不一致`)
  if (!branch) problems.push('当前处于 detached HEAD 或无法读取分支')
  if (expectedBranch && branch !== expectedBranch) problems.push(`预期分支 ${expectedBranch}，实际为 ${branch || '(unknown)'}`)
  if (expectedHeadSha && headSha !== expectedHeadSha) {
    problems.push(`任务执行期间 HEAD 从 ${expectedHeadSha.slice(0, 12)} 变为 ${(headSha || '(unknown)').slice(0, 12)}；提交链不再由 Worker 独占`)
  }

  return { ok: problems.length === 0, root, branch, headSha, problems }
}

// spawnSync 结果的错误摘要（stderr 优先、无则 stdout），截断到人可读长度——多处日志/报错复用。
// 首尾各留一半：lint-staged / 钩子的真实报错在末尾，只截开头只剩开场白（aven 2026-10-20 review）。
export const gitTail = (res, max = 200) => {
  const text = (res.stderr || res.stdout || '').trim()
  if (text.length <= max) return text
  const half = Math.floor((max - 1) / 2)
  return `${text.slice(0, half)}…${text.slice(-half)}`
}
// 工作区状态三态：'clean' | 'dirty' | 'error'。**必须把 git 异常与 clean 区分开**——
// 曾经这里 git 失败返回 false（视作无改动），会让 finalizeTempWorktree 走「干净可删」分支
// remove --force + branch -D，把无法确认的改动连同分支一起灭失。不可读时一律按「可能有改动」处理。
export const worktreeState = (cwd) => {
  const res = gitAt(cwd, ['status', '--porcelain'])
  if (res.status !== 0) return 'error'
  return res.stdout.trim() ? 'dirty' : 'clean'
}
// 提交的超时（aven 11-28）：提交会跑业务仓的 pre-commit 钩子，平常 50 秒左右（11-25 实测）；钩子挂住时这一单原来会一直卡着
//（分身回放沙盒里 lint-staged 沿父目录找 node_modules/.bin 撞上自指软链，挂了 13 分钟手动杀掉）。5 分钟没跑完就停掉、按提交失败收口，
// 和发版那边的 git（lib/lark-ship-run gitIn）同一个上限。单测可调。
export const COMMIT_TIMEOUT_MS = 5 * 60_000
let commitTimeoutMs = COMMIT_TIMEOUT_MS
export const setCommitTimeoutMs = (ms) => {
  commitTimeoutMs = ms || COMMIT_TIMEOUT_MS
}
const isTimeout = (res) => res?.error?.code === 'ETIMEDOUT'
// 提交失败的原因：超时单独说清是挂住了被停掉（不是钩子报错），其余照旧带 git 输出的头尾。纯函数。
export const commitFailureReason = ({ result, target, timeoutMs = commitTimeoutMs }) => (isTimeout(result)
  ? `git commit 到 ${target} 超时：${Math.round(timeoutMs / 60_000) || 1} 分钟没跑完（多半是业务仓提交钩子挂住了），已停掉，改动留在工作区没提交${gitTail(result, 80) ? `；停掉前的输出：${gitTail(result, 80)}` : ''}`
  : `git commit 到 ${target} 失败：${gitTail(result, 120)}`)
// 只暂存并提交点名的路径，正常运行 hook（`commit -- <pathspec>` 不受索引里其它条目影响，含 enforceCodeQuality 留下的 intent-to-add）。
// 不再有「没给路径就 git add -A」（acme-local Git Flow：只 add 自己改的文件，12-09 统一审查）：没给路径直接失败、说清原因。
// 返回 spawnSync 同形结果，失败处理留给调用方。异步：commit 会跑业务仓的 pre-commit 钩子（11-25 实测 50 秒），不卡 worker；超过 commitTimeoutMs 停掉、报超时。
export const NO_COMMIT_PATHS = '没有点名要提交的文件（只提交本次改动的路径，不 git add -A）'
const commitAll = async (cwd, message, paths) => {
  if (paths?.length) {
    // 本任务删掉的文件：收尾前量改动跑过 `add -A -N`，删除已登记进索引，这个路径在磁盘和索引里都没有了，再 `add -A -- <它>` 会报
    // pathspec did not match（11-26 PR-02374 一单删了个文件，模型做完却被判提交失败）。只暂存还在磁盘上的；没了的补登记删除
    //（rm --cached --ignore-unmatch：索引里已经没有也不报错）。提交照样带全部路径（commit -- <路径> 认 HEAD 里有的）。
    const present = paths.filter((path) => existsSync(join(cwd, path)))
    const gone = paths.filter((path) => !present.includes(path))
    const added = present.length ? await gitAtAsync(cwd, ['add', '-A', '--', ...present]) : { status: 0 }
    if (added.status !== 0) return added
    const removed = gone.length ? await gitAtAsync(cwd, ['rm', '-q', '--cached', '--ignore-unmatch', '--', ...gone]) : { status: 0 }
    if (removed.status !== 0) return removed
    return gitAtAsync(cwd, ['commit', '-m', message, '--', ...paths], { timeoutMs: commitTimeoutMs })
  }
  return { status: 1, signal: null, stdout: '', stderr: NO_COMMIT_PATHS }
}
// 收尾时工作区里仍有改动的路径清单。先 `add -A -N`（仅登记意图、不改内容、不暂存）再 name-only diff，
// 口径与 lark-task-runner 量 actualChangedFiles 时完全一致，两边才能按路径直接比对。
export const dirtyPathsFor = (cwd) => {
  gitAt(cwd, ['add', '-A', '-N'])
  const res = gitAt(cwd, ['diff', '--name-only', 'HEAD'])
  if (res.status !== 0) return null
  return (res.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean)
}
// 两类 worktree 共用的「三态检查 → 有改动则提交」核心；调用方保留各自的日志与清理策略。
const commitWorktreeChanges = async ({ cwd, message, target, successReason, commitDirty = true, dirtyReason, paths }) => {
  const state = worktreeState(cwd)
  if (state === 'error') {
    return { state, ok: false, committed: false, reason: `读不到 ${cwd} 的 git 状态，无法确认改动是否已落盘` }
  }
  if (state === 'clean') return { state, ok: true, committed: false, reason: '工作区无改动' }
  if (!commitDirty) return { state, ok: false, committed: false, reason: dirtyReason }

  const result = await commitAll(cwd, message, paths)
  if (result.status !== 0) {
    return {
      state,
      result,
      ok: false,
      committed: false,
      reason: commitFailureReason({ result, target }),
    }
  }
  return { state, result, ok: true, committed: true, reason: successReason }
}
// 收尾提交信息（acme-local.md「Git Flow」，PTC §9 / chat / bot 同一种写法，12-09 统一审查）：
//   标题 `<type>: <需求号> [BUG-<n>] <一句>`——type 见 commitTypeOf；需求号没有就省；bug 表的单带 BUG 编号（共用 bug-claims 库按提交信息 grep 它认谁修过）。
//   机器 trailer 只进正文：`lark-task: <id>`（`git log --grep '^lark-task: <id>'` 把一次群内反馈对到提交上）、bug 表任务再带 `bug: BUG-xxxx`
//  （aven 11-01 B3，领同一单前按编号查重，lib/lark-bug-dedupe.mjs）。编号只从 lib/lark-bug-record bugNoOfTask 取（12-01 C9）。
//   质量告警放在 trailer 前面（trailer 要是最后一段，git 才认得出，lib/lark-commit-tag 读 %(trailers) 认任务 id）。
// 12-09 之前的标题是 `lark task|lark hotfix: <摘要> [<id>]`，读提交的地方新旧两种都认（lib/lark-commit-tag）。
const bugTrailerOf = (task) => (isBugTableTask(task) ? bugNoOfTask(task) : '')
// 提交标题说本轮做的事：本轮是别人一句话续起来的（task.roundAsk），用那句话的解读（wants，没有就原话），
// 不用开单时的 summary（11-27 PR-02679：Perry 续说「持仓改 3s」，提交 3a54c3461d 标题仍是第一轮的「10s 改成 6s」）。
export const commitSubjectOf = (task, fallback = 'fix') => {
  const ask = roundAskOf(task)
  const said = ask ? String(ask.reading?.wants || ask.text || '').trim() : ''
  return said || task?.summary || fallback
}
// type（团队在 origin/online 上的写法 feat / fix / chore）：任务明确给了就用（task.commitType）；bug 表的单、缺陷单、修复类命令、
// 不挂需求的临时修（hotfix：基线是 origin/online）用 fix；其余 feat。只按结构判，不读人话。
const COMMIT_TYPES = new Set(['feat', 'fix', 'chore'])
export const commitTypeOf = (task, { hotfix = false } = {}) => {
  if (COMMIT_TYPES.has(task?.commitType)) return task.commitType
  if (hotfix || isBugTableTask(task) || task?.contract?.defect === true || task?.commandType === 'fix') return 'fix'
  return 'feat'
}
const projectOfTask = (task) => (typeof task?.project === 'string' && task.project.trim() && !task.project.startsWith('_') ? task.project.trim() : '')

export const commitMessage = (type, summary, task) => {
  const bugNo = bugTrailerOf(task)
  const project = projectOfTask(task)
  const lead = [project, bugNo].filter(Boolean).filter((part) => !String(summary).startsWith(part)).join(' ')
  const trailers = `lark-task: ${task.id}${bugNo ? `\nbug: ${bugNo}` : ''}`
  return `${type}: ${lead ? `${lead} ` : ''}${String(summary).slice(0, 60)}\n\n${task.qualityNote ? `⚠ ${task.qualityNote}\n\n` : ''}${trailers}`
}

// 无 worktree 的任务用「一次性临时 worktree」而非切主仓分支：
//   · 不碰主仓（主仓脏/在别的分支都不受影响），天然无并发/顺序碰撞
//   · 普通任务基于 origin/online；项目 worktree 有 WIP 时基于该 worktree 分支当时的 HEAD
//   · 干完自动本地提交到 hotfix 分支、删掉临时目录（分支保留待 review）
//   · 无常驻 worktree 蔓延（用完即删）
// 分支相对其创建基线是否已有提交。git 失败按「有提交」处理（宁可保守保留，不可误删）。
const branchHasCommits = (branch, baseRef = BASE_REF) => {
  const ahead = git(['rev-list', '--count', `${baseRef}..${branch}`])
  return !(ahead.status === 0 && ahead.stdout.trim() === '0')
}

const branchContainsBase = (branch, baseRef) =>
  git(['merge-base', '--is-ancestor', baseRef, branch]).status === 0

// 残留现场是否值得保留：上次失败/阻塞时 finalizeTempWorktree 会**故意**留下带半成品的 worktree。
// 有未提交改动 / git 状态不可读 / 分支已有提交，三者任一都说明里面有人类还没看过的东西。
const tempWorktreeWorthKeeping = ({ path, branch, baseRef }) => {
  // 不是有效 worktree（残留空壳目录）→ 无 git 数据可保，交由调用方按原逻辑重建。
  if (gitAt(path, ['rev-parse', '--is-inside-work-tree']).status !== 0) return null
  const state = worktreeState(path)
  if (state === 'dirty') return '有未提交改动'
  if (state === 'error') return 'git 状态不可读'
  if (branchHasCommits(branch, baseRef)) return '分支已有提交'
  return null
}

const ensureBaseRef = async (baseRef, retryDelayMs) => {
  if (baseRef === BASE_REF) await fetchOnlineWithRetry(retryDelayMs)
  const resolved = git(['rev-parse', '--verify', `${baseRef}^{commit}`])
  if (resolved.status !== 0) throw new Error(`临时 worktree 基线 ${baseRef} 不存在：${gitTail(resolved, 160)}`)
  return resolved.stdout.trim()
}

// 分支独有提交（不在新基线里的）是否全是本任务 bot 自己收尾提交的（带 `lark-task: <id>` trailer）。
// 是 ⇒ 同一任务的上一轮成果，只是基线（online）往前走了，可安全 rebase 到新基线续跑；
// 混有人类 / 别的任务的提交 ⇒ 不碰，交人工。git 读不出来按「不是」处理。
const ownTaskCommitsOnly = ({ branch, baseSha, taskId }) => {
  if (!taskId) return false
  const log = git(['log', '--format=%x00%B', `${baseSha}..${branch}`])
  if (log.status !== 0) return false
  const bodies = log.stdout.split('\0').map((s) => s.trim()).filter(Boolean)
  const trailer = new RegExp(`^lark-task: ${taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm')
  return bodies.length > 0 && bodies.every((body) => trailer.test(body))
}

// 把只含本任务提交的旧基线分支 rebase 到新基线：在目标路径建 worktree 后原地 rebase。
// 冲突就 abort、拆掉 worktree（分支原样保留），抛错交人工。
const rebaseOwnBranch = async ({ path, branch, baseSha }) => {
  const add = await gitAsync(['worktree', 'add', path, branch])
  if (add.status !== 0) throw new Error(`git worktree add 失败：${gitTail(add, 160)}`)
  const rebase = await gitAtAsync(path, ['-c', 'core.hooksPath=/dev/null', 'rebase', baseSha])
  if (rebase.status === 0) {
    console.log(`[lark-worker] 临时分支 ${branch} 只有本任务上一轮的提交，已自动 rebase 到新基线 ${baseSha.slice(0, 12)}`)
    return
  }
  await gitAtAsync(path, ['rebase', '--abort'])
  await gitAsync(['worktree', 'remove', '--force', path])
  throw new Error(`临时分支 ${branch} 是本任务上一轮的成果，但自动 rebase 到新基线 ${baseSha.slice(0, 12)} 有冲突（分支已原样保留）；请人工解决冲突后重试：${gitTail(rebase, 160)}`)
}

// 保留的现场（有未提交改动）落在旧基线上、需求分支又往前走了：把现场搬到新基线上接着做，不停下等人
//（aven 11-24 PR-02374 BUG-8434：上一轮半成品留在旧需求 HEAD 上，需求分支合进了别的 bug 修复，重跑直接失败等人工）。
// 只在分支没有独有提交、或独有提交全是本任务自己的时候搬：未提交改动导出成 patch（先在 worktree 旁边留一份）→ 工作区收干净 →
// 没有提交就把分支挪到新基线、有本任务的提交就 rebase → 3-way 应用回改动。任何一步不成：分支和改动恢复原样，抛错交人工。
const carryKeptWorkToBase = async ({ path, branch, baseSha, taskId }) => {
  const hasOwn = branchHasCommits(branch, baseSha)
  if (hasOwn && !ownTaskCommitsOnly({ branch, baseSha, taskId })) return false
  const origHead = gitAt(path, ['rev-parse', 'HEAD']).stdout.trim()
  gitAt(path, ['add', '-A', '-N'])
  const diff = await gitAtAsync(path, ['diff', 'HEAD', '--binary'])
  if (!origHead || diff.status !== 0) return false
  const patchPath = `${path}.wip-${Date.now()}.patch`
  if (diff.stdout) writeFileSync(patchPath, diff.stdout)
  const restore = async () => {
    await gitAtAsync(path, ['rebase', '--abort'])
    await gitAtAsync(path, ['reset', '-q', '--hard', origHead])
    if (diff.stdout) await gitAtAsync(path, ['apply', '--3way', patchPath])
  }
  await gitAtAsync(path, ['reset', '-q', '--hard', 'HEAD'])
  const moved = await (hasOwn ? gitAtAsync(path, ['-c', 'core.hooksPath=/dev/null', 'rebase', baseSha]) : gitAtAsync(path, ['reset', '-q', '--hard', baseSha]))
  if (moved.status !== 0) {
    await restore()
    throw new Error(`临时分支 ${branch} 的现场搬到新基线 ${baseSha.slice(0, 12)} 时冲突（分支和改动已恢复原样，备份 ${patchPath}）；请人工解决后重试：${gitTail(moved, 160)}`)
  }
  if (diff.stdout) {
    const applied = await gitAtAsync(path, ['apply', '--3way', patchPath])
    if (applied.status !== 0) {
      await restore()
      throw new Error(`临时分支 ${branch} 的未提交改动应用到新基线 ${baseSha.slice(0, 12)} 时冲突（分支和改动已恢复原样，备份 ${patchPath}）；请人工解决后重试：${gitTail(applied, 160)}`)
    }
    rmSync(patchPath, { force: true })
  }
  console.log(`[lark-worker] 临时 worktree ${path} 的现场已从 ${origHead.slice(0, 12)} 搬到新基线 ${baseSha.slice(0, 12)}，接着做`)
  return true
}

// 异步（aven 11-25）：fetch / worktree add·remove / rebase 都不卡 worker；整段占主仓管理锁（withRepoAdmin），和别的任务的准备 / 收尾不交叠。
// fetchRetryDelayMs 只给单测缩短退避用。
export const prepareTempWorktree = (options) => withRepoAdmin(() => prepareTempWorktreeNow(options))
const prepareTempWorktreeNow = async ({ path, branch, baseRef = BASE_REF, taskId = null, fetchRetryDelayMs = FETCH_RETRY_DELAY_MS }) => {
  const baseSha = await ensureBaseRef(baseRef, fetchRetryDelayMs)
  if (existsSync(path)) {
    // retry / resume 复用同一 task.id ⇒ 解析出同一 path + branch。若在此无条件
    // `worktree remove --force` + `worktree add -B`，会把上次失败刻意保留的半成品连同分支上
    // 已有的提交一起重置灭失——正好摧毁「失败保留现场」这条保证。故先判残留是否有价值：
    // 有价值就原地复用（AI 在上次现场继续，补料续跑本就该如此），无价值才重建。
    const keepReason = tempWorktreeWorthKeeping({ path, branch, baseRef })
    if (keepReason) {
      if (!branchContainsBase(branch, baseSha) && !(await carryKeptWorkToBase({ path, branch, baseSha, taskId }))) {
        throw new Error(`临时分支 ${branch} 不包含本次项目基线 ${baseSha.slice(0, 12)}，且现场${keepReason}；为避免丢改动已保留现场，请人工 rebase/cherry-pick 后重试`)
      }
      console.log(`[lark-worker] 复用上次保留的临时 worktree ${path}（${keepReason}），不重建以免丢改动`)
      removeLegacyNodeModulesLinks(path)
      return
    }
    await gitAsync(['worktree', 'remove', '--force', path]) // 干净且无提交的残留，可安全清理
    // 残留是个「空壳目录」（不是注册过的 worktree）时上面这条必然失败、目录还在，
    // 随后 `worktree add` 会以 already exists 报错——任务就此永久卡死，retry 也修不好。
    // 此处已确认无 git 数据可保（tempWorktreeWorthKeeping 返回 null），直接删目录解锁。
    if (existsSync(path)) {
      console.warn(`[lark-worker] ⚠ ${path} 是无 git 数据的残留目录（非有效 worktree），直接删除后重建`)
      await rm(path, { recursive: true, force: true })
    }
  }
  await gitAsync(['worktree', 'prune'])
  mkdirSync(dirname(path), { recursive: true })
  // QA 验退会复用同一 record_id / hotfix 分支。上一轮成功后临时目录已删、分支仍保留；
  // 此时必须从现有分支 tip 继续，不能把上一轮提交重置回创建基线。
  let branchExists = git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0
  if (branchExists && !branchContainsBase(branch, baseSha)) {
    if (branchHasCommits(branch, baseSha)) {
      // 同一任务续跑（补料 / 后端答复后再做）时 online 早已前进——上一轮自己的提交不该卡住自己（11-10 PR-02263）。
      if (ownTaskCommitsOnly({ branch, baseSha, taskId })) {
        await rebaseOwnBranch({ path, branch, baseSha })
        removeLegacyNodeModulesLinks(path)
        return
      }
      throw new Error(`临时分支 ${branch} 已有提交但不包含本次项目基线 ${baseSha.slice(0, 12)}；为避免把旧基线提交混入当前需求，请人工 rebase/cherry-pick 后重试`)
    }
    // 仅落后于新基线、没有任何独有提交的空分支可安全重建；常见于进程中断后留下的旧 online 空分支。
    const removed = git(['branch', '-D', branch])
    if (removed.status !== 0) throw new Error(`重建过期空分支 ${branch} 失败：${gitTail(removed, 160)}`)
    branchExists = false
  }
  const add = branchExists
    ? await gitAsync(['worktree', 'add', path, branch])
    : await gitAsync(['worktree', 'add', '-b', branch, path, baseSha])
  if (add.status !== 0) throw new Error(`git worktree add 失败：${gitTail(add, 160)}`)
  removeLegacyNodeModulesLinks(path)
}

// 只迁移旧 bot 曾创建、且仍精确指向主仓的依赖软链；不碰独立安装或其它来源的依赖。
const nodeModulesDirsRel = (worktreePath) => {
  const rels = new Set([''])
  for (const group of ['apps', 'packages']) {
    for (const root of [activeRepoRoot, worktreePath]) {
      const groupAbs = join(root, group)
      if (!existsSync(groupAbs)) continue
      for (const entry of readdirSync(groupAbs, { withFileTypes: true })) {
        if (entry.isDirectory()) rels.add(join(group, entry.name))
      }
    }
  }
  return rels
}

const removeLegacyNodeModulesLinks = (worktreePath) => {
  for (const rel of nodeModulesDirsRel(worktreePath)) {
    const target = join(activeRepoRoot, rel, 'node_modules')
    const linkPath = join(worktreePath, rel, 'node_modules')
    let isLink = false
    try {
      isLink = lstatSync(linkPath).isSymbolicLink()
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (isLink &&
      resolve(dirname(linkPath), readlinkSync(linkPath)) === target) {
      unlinkSync(linkPath)
      console.log(`[lark-worker] 已移除旧 bot 的跨 worktree 依赖软链：${rel || '根'}`)
    }
  }
}

// git fetch origin online 带退避重试；网络抖动是常见 SPOF。若重试仍失败但本地已有
// origin/online 引用，容忍用（可能陈旧的）本地引用继续（hotfix 分支留待人工 review 时会 rebase），
// 只有本地连引用都没有才真失败。
const fetchOnlineWithRetry = async (retryDelayMs = FETCH_RETRY_DELAY_MS) => {
  const retries = 3
  let last
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    last = await gitAsync(['fetch', BASE_REMOTE, BASE_BRANCH])
    if (last.status === 0) return
    if (attempt < retries) await delay(attempt * retryDelayMs)
  }
  if (git(['rev-parse', '--verify', '--quiet', BASE_REF]).status === 0) {
    console.warn(`[lark-worker] ⚠ git fetch ${BASE_REMOTE} ${BASE_BRANCH} 失败，改用本地已有 ${BASE_REF}（可能陈旧）：${gitTail(last, 160)}`)
    return
  }
  throw new Error(`git fetch ${BASE_REMOTE} ${BASE_BRANCH} 失败且本地无 ${BASE_REF} 引用：${gitTail(last, 160)}`)
}

// 收尾：有改动就本地提交到分支（不 push/不合并，留待人工 review），然后删临时目录；
// 没改动则连空分支一起删，免留垃圾。只有 done 才提交；失败/阻塞若有半成品则保留现场。
// 返回 { ok, committed, reason }：ok=false 表示「改动没能落到分支上」，调用方据此把任务降级、
// 不能对群里谎报已完成（见 lark-task-runner 里 done 卡与提交的顺序说明）。
// commitPrefix：业务仓的 commit-msg 钩子要固定 type 时（livesite-react 的 scripts/verify-commit-msg.mjs）由运行配置 commitPrefix 指定；缺省按 commitTypeOf（基线是 origin/online 的算 hotfix → fix）。
// 只提交收尾时量到的改动路径（dirtyPathsFor），不 git add -A：临时 worktree 里的改动都来自这次执行，量到什么提交什么。
// 异步（aven 11-25）：提交跑钩子、删 worktree 都不卡 worker（11-25 日志收尾一次 50 秒）。删 worktree / 空分支占主仓管理锁，提交不占。
export const finalizeTempWorktree = async ({ path, branch, baseRef = BASE_REF, task, allowCommit, commitPrefix = null }) => {
  if (!existsSync(path)) return { ok: true, committed: false, reason: 'worktree 已不存在' }
  const outcome = await commitWorktreeChanges({
    cwd: path,
    message: commitMessage(commitPrefix || commitTypeOf(task, { hotfix: baseRef === BASE_REF }), commitSubjectOf(task), task),
    paths: allowCommit ? dirtyPathsFor(path) || [] : undefined,
    target: branch,
    successReason: `已提交到本地分支 ${branch}`,
    commitDirty: allowCommit,
    dirtyReason: '任务未完成，半成品未提交（现场已保留）',
  })
  // git 状态不可读：无法证明工作区干净，一律保留现场、不做任何删除（宁可留垃圾也不丢改动）。
  if (outcome.state === 'error') {
    console.error(`[lark-worker] ⚠ 读不到 ${path} 的 git 状态，无法确认有无未提交改动；保留临时 worktree 与分支 ${branch}，不做清理`)
    return { ok: outcome.ok, committed: outcome.committed, reason: outcome.reason }
  }
  if (outcome.state === 'dirty') {
    if (!allowCommit) {
      console.error(`[lark-worker] ⚠ ${task.id} 未完成，不自动提交半成品；保留临时 worktree ${path} 待人工检查`)
      return { ok: outcome.ok, committed: outcome.committed, reason: outcome.reason }
    }
    if (!outcome.ok) {
      // 提交失败：绝不 --force 删除（会连未提交改动一起灭失）。保留 worktree 待人工处理。
      console.error(`[lark-worker] ⚠ 提交到 ${branch} 失败，保留临时 worktree ${path} 以免丢改动：${gitTail(outcome.result)}`)
      return { ok: outcome.ok, committed: outcome.committed, reason: outcome.reason }
    }
    await withRepoAdmin(() => gitAsync(['worktree', 'remove', '--force', path]))
    console.log(`[lark-worker] 改动已提交到本地分支 ${branch}（未 push），临时 worktree 已删`)
    return { ok: outcome.ok, committed: outcome.committed, reason: outcome.reason }
  }
  // 工作区干净：只有分支相对创建基线确无新提交时才删空分支，
  // 否则 AI 可能已自行 commit（改动在提交里、工作区当然干净），删分支会丢。
  const noCommits = !branchHasCommits(branch, baseRef)
  await withRepoAdmin(async () => {
    await gitAsync(['worktree', 'remove', '--force', path])
    if (noCommits) git(['branch', '-D', branch])
  })
  if (noCommits) {
    console.log(`[lark-worker] 无改动，删除临时 worktree + 空分支 ${branch}`)
    return { ok: true, committed: false, reason: '工作区无改动' }
  }
  console.log(`[lark-worker] ${branch} 工作区干净但已有提交，保留分支待 review`)
  return { ok: true, committed: true, reason: `${branch} 已有提交（AI 自行提交），保留分支待 review` }
}

// 命中已有 worktree（非临时）：任务成功后把改动提交到该 worktree 当前所在分支，
// 让连续任务各自成独立 commit、不在工作区累加混作一团。只在有改动时提交；失败保留改动在工作区、不删。
//
// **定向提交（COMMIT_MODES.scoped，口径见 lark-commit-policy.mjs）**：路由层只在**任务开始前**查过一次
// 「这个 worktree 是否干净」，而 AI 可以跑 30 分钟。这期间人在同一 worktree 里新写的 WIP，会被
// `git add -A` 一起扫进 bot 的提交——正是 collaboration-and-notifications §4 要防的高风险动作。
// 故这里只提交 `taskPaths`（AI 跑完后实测的本任务改动清单）∩ 收尾时仍有改动的路径；收尾时才出现的
// 路径进 `unexpected`，既不提交也不静默——写进 reason 由完成卡告知人工确认。
// 返回 { ok, committed, reason, unexpected }（ok=false 表示改动没能落到分支上，调用方据此降级任务）。
// 异步（aven 11-25）：定向提交跑业务仓钩子，不卡 worker；只在人的 worktree 里提交，不动主仓 worktree 登记，不占主仓管理锁。
export const finalizeExistingWorktree = async ({ cwd, task, taskPaths }) => {
  const worktreePaths = dirtyPathsFor(cwd)
  if (worktreePaths === null) {
    console.error(`[lark-worker] ⚠ 读不到 ${cwd} 的改动清单，跳过收尾提交（改动仍留工作区，需人工确认）`)
    return { ok: false, committed: false, reason: `读不到 ${cwd} 的改动清单，无法确认本任务改动是否已落盘` }
  }
  const { commit: scoped, unexpected } = partitionScopedPaths({ taskPaths, worktreePaths })
  if (unexpected.length) {
    console.warn(`[lark-worker] ⚠ ${cwd} 收尾时出现 ${unexpected.length} 个本任务之外的改动（任务执行期间产生的 WIP），不予提交：${unexpected.slice(0, 8).join('、')}`)
  }
  const unexpectedNote = unexpected.length
    ? `；另有 ${unexpected.length} 个本任务之外的改动未提交（任务执行期间产生，需你确认）：${unexpected.slice(0, 5).join('、')}`
    : ''
  if (!worktreePaths.length) {
    console.log(`[lark-worker] ${cwd} 无改动，未提交`)
    return { ok: true, committed: false, reason: '工作区无改动', unexpected }
  }
  // 工作区脏但本任务的改动一个都不在了：实测清单在收尾前被回退/挪走，不能按「已完成」处理。
  // 这个判断排在提交之前：一个都不在了就不该提交（commitAll 没路径也会拒，这里先给出更准的原因）。
  if (!scoped.length) {
    console.error(`[lark-worker] ⚠ ${cwd} 里本任务的改动已不存在（实测清单 ${(taskPaths || []).length} 项均无改动），不提交`)
    return { ok: false, committed: false, reason: `本任务改动在收尾前已消失，未提交任何内容${unexpectedNote}`, unexpected }
  }
  const outcome = await commitWorktreeChanges({
    cwd,
    message: commitMessage(commitTypeOf(task), commitSubjectOf(task, task.text || 'fix'), task),
    target: `${cwd} 当前分支`,
    successReason: '',
    paths: scoped,
  })
  if (outcome.state === 'error') {
    console.error(`[lark-worker] ⚠ 读不到 ${cwd} 的 git 状态，跳过收尾提交（改动仍留工作区，需人工确认）`)
    return { ok: outcome.ok, committed: outcome.committed, reason: outcome.reason, unexpected }
  }
  if (outcome.state === 'clean') {
    console.log(`[lark-worker] ${cwd} 无改动，未提交`)
    return { ok: outcome.ok, committed: outcome.committed, reason: outcome.reason, unexpected }
  }
  if (!outcome.ok) {
    console.error(`[lark-worker] ⚠ 提交到 ${cwd} 当前分支失败（改动仍留工作区）：${gitTail(outcome.result)}`)
    return { ok: outcome.ok, committed: outcome.committed, reason: outcome.reason, unexpected }
  }
  const branch = gitAt(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim()
  console.log(`[lark-worker] 本任务 ${scoped.length} 个文件已提交到 ${cwd} 当前分支 ${branch}（未 push）`)
  return { ok: true, committed: true, reason: `已提交到分支 ${branch}（${scoped.length} 个文件）${unexpectedNote}`, unexpected }
}

export const snapshotWorktree = (cwd) => {
  const status = gitAt(cwd, ['status', '--porcelain=v1', '--untracked-files=all'])
  if (status.status !== 0) throw new Error(`读取 git status 失败：${gitTail(status)}`)
  const diff = gitAt(cwd, ['diff', '--binary', 'HEAD'])
  if (diff.status !== 0) throw new Error(`读取 git diff 失败：${gitTail(diff)}`)
  return { status: status.stdout, diff: diff.stdout }
}

// 依赖安装的锁文件漂移（2026-10-24 试跑：AI 为跑 biome / tsc 执行 `pnpm install --frozen-lockfile`，pnpm 12 仍往
// pnpm-lock.yaml 的 packageManagerDependencies 写了 @pnpm/exe，范围契约把它当「改了禁区文件」拦下整条任务）。
// 判据：没有任何 package.json 改动、却有锁文件改动 = 安装噪音，不是需求改动。纯函数。
const LOCKFILE_RE = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/
const MANIFEST_RE = /(?:^|\/)package\.json$/
export const lockfileDriftToRevert = (changedFiles = []) => {
  const files = changedFiles.map((file) => String(file).trim()).filter(Boolean)
  if (files.some((file) => MANIFEST_RE.test(file))) return []
  return files.filter((file) => LOCKFILE_RE.test(file))
}

// 只给 bot 自己的临时 worktree 用（那里的一切改动都来自本次执行）；人的现有 worktree 里锁文件可能是人的 WIP，调用方不得调用。
export const revertLockfileDrift = (cwd) => {
  const changed = (gitAt(cwd, ['diff', '--name-only', 'HEAD']).stdout || '').split('\n')
  const toRevert = lockfileDriftToRevert(changed)
  if (!toRevert.length) return []
  const result = gitAt(cwd, ['checkout', 'HEAD', '--', ...toRevert])
  return result.status === 0 ? toRevert : []
}
