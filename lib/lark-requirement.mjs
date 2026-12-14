/**
 * 需求车道（aven 11-19）：同一个需求的活，谁先谁后只在这里定。纯逻辑，gateway（任务库领取）和 worker 都引。
 *
 * 为什么：原来没有「需求」这个对象——PR-02374 的活是一堆互不相干的任务，先后靠各处按事故形状补的检查：
 * worker 按 worktree 目录串行（运维单在主仓根、没有本地 worktree 的项目一单一个临时目录，都串不到一起）、
 * 发版单领取前另查一遍「前面有没有没跑完的改码单」（11-17 PR-01723 发版先于改码后补的，`--once` 那条领取路不过它，
 * 「done 但还欠一轮重跑」「回执没送达」不算没跑完，前面那单被清掉就当没有）。
 *
 * 现在一条规则：**同一个需求里，会动共享状态的任务一次只跑一个，按创建时间先来先跑。**
 *   · 哪个需求：requirementKeyOf（项目号；发版单没绑项目时用原话里的项目号 / 分支名里的项目号）。没有项目号的不排队。
 *   · 会动共享状态：isMutating（改码单、还在前置分类不知道改不改的、发版单）。只读答疑 / 实测不排队，照旧并行。
 *   · 还占着道：!isSettled（没跑完、欠一轮重跑、结论回执还没送达）。凡是问「前面那单完了没有」的都用它。
 *   · 能不能领：laneBlocker——任务库的两条领取路（claimById / claimNext）都过它，worker 只是拿它提前跳过、记日志。
 *   · 前面那单做没做成：laneOutcomeBefore（「改好后 发 X」据它决定发不发，lib/lark-ops-run）。
 * 明说接在哪一单后面的（随改码单建的发版单 shipAfter、回复某单的卡下的发版 quotedTaskId）按 id 找那一单，不按项目号猜。
 */

import { isReadOnlyTask } from './lark-message.mjs'
import { OPS_COMMAND_TYPE, shipActionOf } from './lark-ops-task.mjs'
import { isProjectId, matchProjectId } from './lark-project-id.mjs'
import { finalStatusOf, isInFlight, isNoWork, isSettled } from './lark-task-status.mjs'
import { expectsCodeChange } from './lark-work-policy.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'

const projectKey = (raw) => {
  const value = String(raw || '').trim().toUpperCase()
  return isProjectId(value) ? value : null
}

/** 任务属于哪个需求：项目号；没有返回 null（不进车道）。 */
export const requirementKeyOf = (task) => {
  const own = projectKey(task?.project)
  if (own) return own
  // 私信下的发版单不绑项目：原话点名的项目号 / 分支名里的项目号就是它的需求
  const ship = shipActionOf(task)
  return ship ? matchProjectId(`${ship.projectId || ''} ${ship.branch || ''}`) : null
}

// 没成单的（分类判不用处理 / 分类器已答完 / 分类失败）、并进别的单或被人结掉的：自己没有活，不在车道上（lib/lark-task-status isNoWork）
// 还在前置分类（received 等分类、running 正在分类）：领它只跑几秒只读分类，不占道；但分完可能是改码单，后来的要等它
const inIntake = (task) => Boolean(task?.intake?.required)

/**
 * bug 表改码单并行修（aven 11-23「livesite-bot 处理 bug list 就很好…可以并行处理 bug，你参考一下」，livesite bugpoll：一个 bug 一个分支，
 * 最多 3 个并行）：bug 表来的、有项目号的改码单各在自己的隔离 worktree 里修（lib/lark-work-context），修完 cherry-pick 回需求分支
 *（lib/lark-bug-parallel）。它们之间不互相排队；发版单 / 别的改码单照旧等它们收口（它们仍算 isMutating）。
 * 关：LARK_BUG_PARALLEL=0（gateway 与 worker 同一个环境变量）。合回冲突重跑过一次仍冲突的（serialOnly）走老路：就在需求 worktree 里串行修。
 */
export const bugParallelEnabled = (env = process.env) => env.LARK_BUG_PARALLEL !== '0'
export const isParallelBugTask = (task, env = process.env) =>
  bugParallelEnabled(env) && isBugTableTask(task) && Boolean(projectKey(task.project)) && !task.serialOnly

/** 会动这个需求共享状态（代码 / 环境分支）的任务：改码单、还在前置分类的、发版单。只读答疑 / 实测 / 发 pre 邮件不算。 */
export const isMutating = (task) => {
  if (!task || isNoWork(task.status)) return false
  if (task.commandType === OPS_COMMAND_TYPE) return Boolean(shipActionOf(task))
  if (inIntake(task)) return true
  // 改 bot 自己的（botSelf）只开一张自修工单，不碰业务仓
  if (task.contract && typeof task.contract.expectsCode === 'boolean') return task.contract.expectsCode && !task.contract.botSelf
  // 没有契约的（bug 表 / 老任务）按任务性质判，与 worker 的口径同一个函数
  return expectsCodeChange({ task, readOnly: isReadOnlyTask(task) })
}

// 「前面那单完了没有」isSettled、收口后落在哪 finalStatusOf 的定义在 lib/lark-task-status（状态判断唯一来源），车道照旧从这里转出。
export { finalStatusOf, isSettled }

const olderThan = (other, task) => String(other.createdAt || '') < String(task.createdAt || '')
// 正在执行（不是在分类）：不管谁先建的，同一个需求里它跑着别的就不能开
const holdsNow = (task) => task.status === 'running' && !inIntake(task)
// 明说接在哪一单后面：随改码单建的发版单（shipAfter），或回复某单的卡说的发版（quotedTaskId）
const followsIdOf = (task) => task?.shipAfter || (shipActionOf(task) ? task.quotedTaskId : null) || null

/**
 * 车道规则：这条任务现在能不能领去执行。返回挡着它的那条任务，能领返回 null。纯函数。
 * 挡着的 = 同需求、会动共享状态、还占着道，并且（正在执行，或比它先建）；明说接着的那一单没收口也挡（不看项目号）。
 * 只读任务、领去做前置分类的、没有项目号的不受限。
 */
export const laneBlocker = ({ task, tasks }) => {
  if (!task || inIntake(task) || !isMutating(task)) return null
  const others = [...(tasks || [])].filter((other) => other && other.id !== task.id)
  const followsId = followsIdOf(task)
  const followed = followsId ? others.find((other) => other.id === followsId) || null : null
  const blocks = (other) => !isSettled(other) && (holdsNow(other) || olderThan(other, task))
  if (followed && blocks(followed)) return followed
  // 并行修的 bug 单在自己的隔离 worktree 里改、合回时再等需求 worktree 空出来（lib/lark-bug-parallel），不在车道上排队。
  if (isParallelBugTask(task)) return null
  // 自己没绑项目的（私信里回复某单的卡说发版）跟着那一单的需求走
  const key = requirementKeyOf(task) || requirementKeyOf(followed)
  if (!key) return null
  return others
    .filter((other) => blocks(other) && requirementKeyOf(other) === key && isMutating(other))
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))[0] || null
}

/**
 * 发版单在等前台构建槽位时（lib/lark-frontend-slot，aven 11-28）被谁接替：同需求、同环境、比它晚建、还没收口的发版单，
 * 而且它一走就能领（除了正在等的这单，车道上没有别的挡着它：明说接着的改码单还没做完的不算——让给它，这单的提交可能就发不出去了）。
 * 原话点了分支、和这单不是同一条分支的也不算（让了就丢了这条分支的改动）。返回那张单或 null。纯函数。
 */
export const newerShipOf = ({ task, tasks, env, branch = null }) => {
  const key = requirementKeyOf(task)
  if (!task || !key) return null
  const rest = [...(tasks || [])].filter((other) => other && other.id !== task.id)
  return rest
    .filter((other) => {
      const ship = shipActionOf(other)
      if (!ship || ship.env !== env || isSettled(other) || !olderThan(task, other)) return false
      if (branch && ship.branch && ship.branch !== branch) return false
      return (requirementKeyOf(other) || requirementKeyOf(rest.find((one) => one.id === followsIdOf(other)))) === key
    })
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
    .find((other) => laneBlocker({ task: other, tasks: rest }) === null) || null
}

/**
 * 这条任务前面那一单（它的活要接在后面的那单）做没做成。纯函数。返回：
 *   { state: 'none' }                              前面没有改码单
 *   { state: 'missing', id }                       明说接着的那一单已经不在任务库里（被清掉了），没法确认
 *   { state: 'done' | 'no_change' | 'not_done', task, status, linked }   status = 收口后的状态；linked = 是按 id 找到的（不是按项目号取最近一单）
 *   no_change：收口在 no_change_needed（查下来不用改：已经做过 / 不归前端），没有新改动，不是没做成（aven 12-04 PR-02374）
 * 前面那单 = 明说接着的那一单（shipAfter / quotedTaskId）；没有就取同需求里比它先建的最近一张改码单。
 */
export const laneOutcomeBefore = ({ task, tasks }) => {
  const others = [...(tasks || [])].filter((other) => other && other.id !== task?.id)
  const followsId = followsIdOf(task)
  const named = followsId ? others.find((other) => other.id === followsId) || null : null
  if (followsId && !named) return { state: 'missing', id: followsId }
  const key = named ? null : requirementKeyOf(task)
  const before = named || (key ? others
    .filter((other) => olderThan(other, task) && requirementKeyOf(other) === key && isMutating(other) && !shipActionOf(other) && !inIntake(other))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] : null)
  if (!before) return { state: 'none' }
  const status = finalStatusOf(before)
  const state = !isSettled(before) ? 'not_done' : status === 'done' ? 'done' : status === 'no_change_needed' ? 'no_change' : 'not_done'
  return { state, task: before, status, linked: Boolean(named) }
}

// ── 部署复测换代（aven 11-26 提速：PR-02374 11-23 两次发 test 只隔 4 分钟，第二次的复测排在第一次后面干等 35 分钟）──
// 环境分支只往前走：同一需求后一次合进同一环境的合并提交包含前一次的改动，前一次复测的结论对环境上现在的版本已经没意义。
// 所以同需求、同环境来了一张新的部署复测（网关建，task.deployRetest），还没收口的旧复测由它取代：旧的结掉（superseded + epoch++，
// 跑着的由 worker 的协作式取消在下一个检查点停下、迟到回写 409），旧的范围（提交 / bug）并进新的一起测（lib/lark-retest-supersede）。
// 只认结构：deployRetest 的 env、需求（项目号；没有项目号按分支）、合并提交；改码 / 发版的车道规则不受影响。

// 还能被取代的复测：没跑完的。跑完了（含回执没送达的）结论已出，不动。
export const isReplaceableRetest = (task) => Boolean(task?.deployRetest?.env) && isInFlight(task.status)

// 复测道：同需求 + 同环境
const retestLaneOf = (task) => {
  const retest = task?.deployRetest
  if (!retest?.env) return null
  const key = requirementKeyOf(task) || (retest.branch ? `branch:${retest.branch}` : null)
  return key ? `${key}@${retest.env}` : null
}

/** 新部署复测 task 可能取代的旧复测：同需求、同环境、还没收口、不是它自己。纯函数；取不取代再看 retestSupersedes。 */
export const replaceableRetestsFor = ({ task, tasks }) => {
  const lane = retestLaneOf(task)
  if (!lane) return []
  return [...(tasks || [])].filter((other) => other && other.id !== task.id && isReplaceableRetest(other) && retestLaneOf(other) === lane)
}

// 先后：两单都记了合并时间（mergedAt，合进环境那一刻）按它；有一单没记（这条规则上线前建的）两单都按建单时间，不混着比
const mergedLater = (older, newer) => {
  const [a, b] = [older?.deployRetest?.mergedAt, newer?.deployRetest?.mergedAt]
  return a && b ? String(a) < String(b) : String(older?.createdAt || '') < String(newer?.createdAt || '')
}

/**
 * 新复测 newer 取代不取代旧复测 older。contains = 新的合并提交包含旧的吗（git merge-base --is-ancestor 判）：
 * true 取代；false 不取代（判得出不包含，各测各的）；null（判不了：提交不在本地 / git 失败）按合并时间先后，新的晚才取代。纯函数。
 */
export const retestSupersedes = ({ older, newer, contains = null }) => {
  if (contains === true) return true
  if (contains === false) return false
  return mergedLater(older, newer)
}

/**
 * worker 调度用的目录道（lark-worker inFlight 的 key；并行修 bug 合回前 holdCwd 占的是需求 worktree 本身）：
 * 部署后复测是只读的（不改码、不提交，结果文件和 spec 都在 worktree 外），单走一条「<目录>#retest」道——
 * 不再占着需求 worktree 把改完的 bug 合回卡住（aven 11-25：BUG-8453 11:37 改完，等 PR-02374 test 复测跑完才合回，多等 35 分钟）；
 * 复测之间仍按这条道串行。
 * 前置分类（received + intake.required）只读、不进 worktree，单走「<目录>#intake」道：原来和改码单同占需求 worktree，
 * 改码单跑多久，同需求里新来的 @bot 就多久不分类、不贴回执（aven 11-25 PR-02679：Perry 16:58 的 @、aven 17:01 的「发 dev」
 * 都等到前一单跑完 / 重启后才贴 OK）。分类之间仍按这条道串行。
 * 只读答疑（契约 deliverable=answer）单走「<目录>#answer」道：只读代码 / 文档、不改不提交，原来和改码单同占需求 worktree，
 * 改码单跑多久，同需求里别人问的一句就多久没人答（aven 11-26 PR-02374：Felix 17:02 问「哪个字段代表活动结束后统一发放」，
 * 排在 17:00 开跑的改码单后面，贴了个 OK 就没了下文）。答疑之间仍按这条道串行。其余任务照旧以目录为道。
 */
export const cwdLaneKeyOf = ({ task, workContext }) => {
  // 分类按会话分道（aven 12-01）：同会话前后两条照旧一条一条分类，不同会话并行（原来同目录一次只分类一条，排在前一条后面）。
  // 由会话接的（workContext.sessionLane，lark-worker 领取时标，lib/lark-principal-session-mode sessionLaneOf）一条能跑几分钟：私信各走各的道、群里按话题；
  // 两条续到同一段会话由会话那边分叉（lib/lark-principal-session-store markSessionBusy）。
  if (task?.status === 'received' && task?.intake?.required) return `${workContext?.cwd}#intake#${workContext?.sessionLane || task.chatId || task.id}`
  if (task?.deployRetest && workContext?.readOnly) return `${workContext.cwd}#retest`
  if (task?.contract?.deliverable === 'answer' && workContext?.readOnly) return `${workContext.cwd}#answer`
  return workContext?.cwd
}

// ── 发版车道（bot 自己发起的发版不进任务库：修好接着发 / bug 自动发 test / 自动发 dev / PTC 会话命令行，lib/lark-ship-registry 记在发版登记簿）──
// 任务库里的发版单由上面的 laneBlocker 排；不进任务库的发版在这里排，同一条规则：同一个需求一次只发一次、先来先发（A1：两次发版同时
// ensureMr 同一条 MR、共用解冲突的临时目录 lark-merge-<分支>-<环境>，一边的 worktree remove --force 把另一边解到一半的现场删掉）。

/** 发版属于哪条车道：项目号（显式给的 > 分支名里的）；都没有按分支。纯函数。 */
export const shipLaneKeyOf = ({ project = null, branch = null } = {}) => projectKey(project) || matchProjectId(String(branch || '')) || (branch ? `branch:${branch}` : null)

/**
 * 不进任务库的这次发版（ship：登记簿里的一条 { id, key, createdAt, taskId? }）现在能不能开始。返回挡着它的那条（登记或任务），能开始返回 null。纯函数。
 *   ships：登记簿里还活着的（进程还在：在发 running / 在排 waiting）；同车道在发的一律挡，在排的比它先来的挡（先来先发）。
 *   tasks：任务库（只有 worker 里有）；同需求、会动共享状态、正在执行的任务挡（改码单正在提交、任务库里的发版单正在发）——
 *          它自己就是任务库里那张发版单的（ship.taskId）不再看任务库：任务库领取时 laneBlocker 已经排过。
 */
export const shipLaneBlocker = ({ ship, ships = [], tasks = [] }) => {
  if (!ship?.key) return null
  const mine = ships.filter((other) => other && other.id !== ship.id && other.key === ship.key)
  const holding = mine.find((other) => other.state === 'running')
  if (holding) return holding
  const before = mine.filter((other) => other.state === 'waiting' && String(other.createdAt || '') < String(ship.createdAt || '')).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0]
  if (before) return before
  if (ship.taskId) return null
  return (tasks || []).find((task) => task && holdsNow(task) && isMutating(task) && shipLaneKeyOf({ project: requirementKeyOf(task) }) === ship.key) || null
}
