/**
 * worker 领任务分池（aven 12-01「查一下分类排队，拆开看耗时」）：原来所有任务共用 3 个并发槽，分类要和改码 / PTC / 复测 / 旁观抢。
 * 11-24 起排队超过 30 秒的 12 条里，3 条是槽被占满：12-01 11:25 PTC 单 + 旁观任务（对分一趟 5 分钟）+ 第一条分类占满，
 * 第二条分类等第一条做完、第三条等旁观跑完才开始（前后排了 3 分钟）。现在分几个池，各自计数：
 *   · intake     前置分类（received + intake.required，只读、不进 worktree）：单独 INTAKE_CONCURRENCY 条，不占通用槽；
 *   · session    会话（分类阶段里跑的那一趟）：单独 PRINCIPAL_SESSION_CONCURRENCY 条；
 *   · judge      分身判断（commandType twin、twinMode judge / 老任务没写的）：单独 1 条，不占通用槽、不给分类让路——
 *                12-02 起代答一律先判，判断在主路上（aven 12-02「能并行的尽可能并行」）；
 *   · background 分身对分（twinMode grade）：单独 1 条，不占通用槽；有分类在跑或在排队时不领它（让路，分类先）；
 *   · general    其余（改码 / PTC / 复测 / 答疑 / 运维…）：照旧 defaultConcurrency 条。
 * 同一个调度道（lib/lark-requirement cwdLaneKeyOf）同一时间只一条在飞照旧——分类的道按会话分（同会话前后两条照旧一条一条分类）。
 * 纯函数；调度循环在 lark-worker.mjs。
 */
import { TWIN_COMMAND_TYPE } from './lark-twin-shadow-state.mjs'

// 分类 4 条并行（aven 12-02：2 条时分身单建好到开读 p75 111 秒、p90 半小时；分类是模型调用，等的是网络）。
export const INTAKE_CONCURRENCY = Math.max(1, Number(process.env.LARK_WORKER_INTAKE_CONCURRENCY || 4))
export const JUDGE_CONCURRENCY = 1
export const BACKGROUND_CONCURRENCY = 1
// 会话（私信、群里 @bot、分身代接，aven 12-10 试运行）：一条从几秒到几分钟，单独 5 条，不占分类的槽。
export const PRINCIPAL_SESSION_CONCURRENCY = 5
export const POOLS = Object.freeze(['intake', 'session', 'judge', 'background', 'general'])

export const isIntakeTask = (task) => task?.status === 'received' && Boolean(task?.intake?.required)
// principalSession：这条由会话接（lib/lark-principal-session-mode sessionLaneOf，调用方算好）。
export const poolOf = (task, { principalSession = false } = {}) => {
  if (isIntakeTask(task)) return principalSession ? 'session' : 'intake'
  if (task?.commandType === TWIN_COMMAND_TYPE) return ['grade', 'owed'].includes(task.twinMode) ? 'background' : 'judge'
  return 'general'
}

export const poolCaps = ({ general }) => ({ intake: INTAKE_CONCURRENCY, session: PRINCIPAL_SESSION_CONCURRENCY, judge: JUDGE_CONCURRENCY, background: BACKGROUND_CONCURRENCY, general })

// 各池在飞几条。entries：调度器 inFlight 的值（{ pool }；没写池的——并行修 bug 合回的占位——算通用）。
export const poolCounts = (entries = []) => {
  const counts = { intake: 0, session: 0, judge: 0, background: 0, general: 0 }
  for (const entry of entries) counts[POOLS.includes(entry?.pool) ? entry.pool : 'general'] += 1
  return counts
}

// 还能不能再领一条（任何一个池有空就继续挑）。
export const anyRoom = ({ counts, caps }) => POOLS.some((pool) => counts[pool] < caps[pool])

// 这一条现在能不能领：它那个池有空；对分（background）另要求没有分类在跑、也没有分类在排队（intakeWaiting：候选里还有没领的分类）。
export const poolAllows = ({ task, counts, caps, intakeWaiting = false, principalSession = false }) => {
  const pool = poolOf(task, { principalSession })
  if (counts[pool] >= caps[pool]) return false
  if (pool === 'background' && (counts.intake > 0 || intakeWaiting)) return false
  return true
}
