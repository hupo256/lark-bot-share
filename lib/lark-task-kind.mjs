/**
 * 单类判定 + 按单类分叉的策略表（12-01 三大工作流审查 C2，docs/plan/review-workflows-2026-12-01.md §4）。
 * 原来 `source === 'lark-bugtable'` 散在二十来个文件、PTC 分叉（`workContext.ptc ? … : …`）散在 task-runner / worker-run / worker-prompts / runner-steps 各处，
 * 同一件事（这单要不要先分析、核不核范围、能不能插话、超时怎么算、能不能被排空打断、没做完记不记半成品、用哪段提示、worktree 怎么准备）各写各的。
 * 现在：这单是哪一类只问 taskKindOf，某一类怎么做只问 KIND_POLICY 的那一行；别处不再自己写 `if ptc` / `if bugtable`。
 *
 * 单类（都是现有结构，不新造语义；判定顺序就是优先级）：
 *   · ptc      新需求按 PTC 跑（isPtcTask，aven 11-30）。给了 workContext 时以开工后的现场为准：PTC 预检没跑通退回原路时 workContext 不再带 ptc，按下面的类算。
 *   · botSelf  改 bot 自己（契约 botSelf）：开工前出口开自修工单就结束（lib/lark-ops-run），不跑执行器。
 *   · qaRun    QA 用例实跑的并行位（task.qaRun，lib/lark-qa-cases）：只读实测。
 *   · bug      bug 表来的单（source = lark-bugtable）：先分诊、能并行修（lib/lark-triage / lib/lark-bug-parallel）。
 *   · readonly 交付的不是改码（契约 deliverable ≠ change：代答 / 实测 / 只记一笔 / 运维）或只读命令（状态查询）。
 *   · change   其余：普通改码单（群里 / 私信交办的修复、需求分析后实施）。
 * 纯函数、零副作用；只依赖项目号原语和消息解析（不反向依赖路由层 lark-work-context，它从这里取 isPtcTask）。
 */

import { isReadOnlyTask } from './lark-message.mjs'
import { safeProject } from './lark-project-id.mjs'

// bug 表来源（bugtable-poller 建单时写的 source）。只在这里写一次字面；建单 / 入口按 body.source 落值的地方不算判定。
export const BUG_TABLE_SOURCE = 'lark-bugtable'

/** bug 表来的单（原 lark-outbound-routes isBugTableTask / lark-work-policy isBugTableSource 两个同义函数，12-01 C2 合一）。纯函数。 */
export const isBugTableTask = (task) => task?.source === BUG_TABLE_SOURCE

// 新需求按 PTC 跑（aven 11-30 拍板「恢复 bot 真的调 PTC，走轻量方向」）：执行器就是 PTC 的主会话，在 PTC 的 worktree（~/github/<需求号>，
// feature/<需求号>）里照 SKILL.md 做；worktree 由 worker 开工时建 / 复用（lib/lark-ptc-worktree），提示给 SKILL 入口（lib/lark-worker-modes buildPtcModeBlock）。
// 纯结构（aven 11-30 拍板，不交模型判）：分类器读成新需求（decision=requirement）、交付改码，且本条 / 被引用消息链的 Lark 文档定出了唯一需求号
//（task.docProject：标题里的，标题没有看开头的前言 / 背景段，lib/lark-intake-doc-project；网关落分类时记），而且和这单的需求号是同一个。
// 文档号和入口定的号（正文 / 群绑定 / 群名）对不上：两路结构来源打架、代码不猜哪个对（四条不变式第 1 条），也不为一个可能错的号新建 worktree / 分支——
// 不走 PTC，按入口的号维持原路（分析 → 实施）。文档定不出号（没有、或好几个）同样维持原路。
// 定出号之后是不是全新项目由 PTC 自己的 §0 预检说了算（lib/lark-ptc-worktree：0 新建、10 / 20 按 §0 规则；预检跑不通退回原路）。
// bug（含 bug 表）、改 bot 自己、QA 用例实跑不算。纯函数。
export const isPtcTask = (task) => Boolean(safeProject(task?.project))
  && safeProject(task?.docProject) === safeProject(task?.project)
  && task?.contract?.deliverable === 'change'
  && task?.intake?.classification?.decision === 'requirement'
  && !isBugTableTask(task) && !task?.contract?.botSelf && !task?.qaRun

export const TASK_KINDS = Object.freeze({ ptc: 'ptc', botSelf: 'botSelf', qaRun: 'qaRun', bug: 'bug', readonly: 'readonly', change: 'change' })

/**
 * 这单是哪一类。workContext 给了就以开工后的现场判 PTC（workContext.ptc：resolveWorkContext 路由时置 true、preparePtcWorktree 准备后换成对象、
 * 预检没跑通退回原路时去掉）；没给按任务本身（isPtcTask）。纯函数。
 */
export const taskKindOf = (task, workContext = null) => {
  const ptc = workContext ? Boolean(workContext.ptc) : isPtcTask(task)
  if (ptc) return TASK_KINDS.ptc
  if (task?.contract?.botSelf) return TASK_KINDS.botSelf
  if (task?.qaRun) return TASK_KINDS.qaRun
  if (isBugTableTask(task)) return TASK_KINDS.bug
  if ((task?.contract && task.contract.deliverable !== 'change') || isReadOnlyTask(task)) return TASK_KINDS.readonly
  return TASK_KINDS.change
}

/**
 * 策略表：一类一行，列都必填（validateKindPolicy 守着）。每列的取值与现有行为一一对应（12-01 C2 行为不变）：
 *   analysis        先跑只读分析出范围契约：byContext = 照现场定（codex 只有单趟实测 singlePass 不分析；其它执行器只读 / 单趟不分析）| never = 不分析（PTC 的清单 §2 + 计划 §3.5 就是分析）
 *   scopeContract   收尾核范围契约（还要这单预期改业务代码，lib/lark-work-policy expectsCodeChange）
 *   steer           运行中插话（lib/lark-claude-steer）：PTC 不开——插话见到 result 就关 stdin，PTC 派的子 agent 之后的工具调用会被拒（11-28 探针）
 *   executorTimeout 执行器超时：default = 执行器自己的单次上限 | finalizeReserve = 任务剩余预算减收尾余量（lib/lark-worker-run ptcExecutorTimeoutMs，aven 12-01）
 *   resumable       claude 执行器那一趟能被排空打断（lib/lark-resumable）：重启后续得上原会话的才开
 *   recordLeftover  失败 / 中断 / 停下时在已有 worktree 里留了未提交改动，收尾记半成品指纹（lib/lark-resume-context），下一单开工认得出是 bot 自己的
 *   resume          接着做：session = 认出自己的半成品续原会话（PTC）| inPlace = 认出本单上一代的半成品就在原 worktree 接着做、开新会话（普通改码单 / bug，12-01 C3）| none
 *   promptBlock     执行器提示的流程边界：ptc = PTC 入口（lib/lark-worker-modes buildPtcModeBlock）| regular = 按任务模式（只读 / 代答 / 实测 / 测试反馈 / 常规）
 *   worktree        已有 worktree 不干净时：ptc = 认不出是自己的半成品就停下不碰（lib/lark-ptc-worktree）| isolateWip = 改道隔离分支、不碰现场（PR-02273）
 *   triage          先跑只读分诊（lib/lark-triage）：bug 表来的修复单
 *   repair          算不算「修 bug」（改完另开会话复核 lib/lark-fix-review、修过几轮没好要换思路 lib/lark-fix-rounds 都问它，12-10）：always = bug 表来的 |
 *                   byContract = 看分类器判没判缺陷（契约 defect）| never = 不算（PTC 有自己的冷读）
 */
const POLICY_VALUES = Object.freeze({
  analysis: ['byContext', 'never'],
  scopeContract: [true, false],
  steer: [true, false],
  executorTimeout: ['default', 'finalizeReserve'],
  resumable: [true, false],
  recordLeftover: [true, false],
  resume: ['session', 'inPlace', 'none'],
  promptBlock: ['ptc', 'regular'],
  worktree: ['ptc', 'isolateWip'],
  triage: [true, false],
  repair: ['always', 'byContract', 'never'],
})

const REGULAR = { analysis: 'byContext', scopeContract: true, steer: true, executorTimeout: 'default', resumable: false, recordLeftover: false, resume: 'none', promptBlock: 'regular', worktree: 'isolateWip', triage: false, repair: 'never' }

export const KIND_POLICY = Object.freeze({
  [TASK_KINDS.ptc]: Object.freeze({ analysis: 'never', scopeContract: false, steer: false, executorTimeout: 'finalizeReserve', resumable: true, recordLeftover: true, resume: 'session', promptBlock: 'ptc', worktree: 'ptc', triage: false, repair: 'never' }),
  [TASK_KINDS.change]: Object.freeze({ ...REGULAR, recordLeftover: true, resume: 'inPlace', repair: 'byContract' }),
  [TASK_KINDS.bug]: Object.freeze({ ...REGULAR, recordLeftover: true, resume: 'inPlace', triage: true, repair: 'always' }),
  [TASK_KINDS.readonly]: Object.freeze({ ...REGULAR }),
  [TASK_KINDS.qaRun]: Object.freeze({ ...REGULAR }),
  [TASK_KINDS.botSelf]: Object.freeze({ ...REGULAR }),
})

/** 校验整张表：每类都有一行、每列都填了合法值、没有表外的列。纯函数，单测直接喂坏表。 */
export const validateKindPolicy = (table = KIND_POLICY) => {
  const errors = []
  for (const kind of Object.values(TASK_KINDS)) if (!table[kind]) errors.push(`缺 ${kind} 那一行`)
  for (const [kind, row] of Object.entries(table)) {
    for (const [column, allowed] of Object.entries(POLICY_VALUES)) {
      if (!(column in row)) errors.push(`${kind} 缺列 ${column}`)
      else if (!allowed.includes(row[column])) errors.push(`${kind}.${column} = ${row[column]} 不合法（${allowed.join(' / ')}）`)
    }
    for (const column of Object.keys(row)) if (!(column in POLICY_VALUES)) errors.push(`${kind} 多了表外的列 ${column}`)
  }
  return errors
}

/** 这单该按哪一行做。纯函数。 */
export const kindPolicyOf = (task, workContext = null) => KIND_POLICY[taskKindOf(task, workContext)]

/** 要不要先跑只读分析（原 worker-run 两套三元式，C10 收进表）：analysis=never 不分析；codex 只有单趟不分析，其它执行器只读 / 单趟都不分析。纯函数。 */
export const needsAnalysisFor = ({ policy, executor, workContext = {} }) => {
  if (policy.analysis === 'never') return false
  return executor === 'codex' ? !workContext.singlePass : !(workContext.readOnly || workContext.singlePass)
}

/** 这一趟执行器能不能被排空打断：表里开了、而且是 claude（只有它续得上原会话）。纯函数。 */
export const resumableFor = ({ policy, executor }) => executor === 'claude' && policy.resumable

/** 收尾要不要记半成品：表里开了、在已有 worktree 里直接改（不是隔离临时分支、不是只读）。纯函数。 */
export const recordsLeftoverAt = ({ policy, workContext = {} }) => policy.recordLeftover && !workContext.hotfixBranch && !workContext.readOnly

/** 这一趟是不是在修 bug（表里 repair 列）：只读 / 单趟实测不算。纯函数。 */
export const isRepairRun = (task, workContext = {}) => {
  if (workContext?.readOnly || workContext?.singlePass) return false
  const { repair } = kindPolicyOf(task, workContext)
  return repair === 'always' || (repair === 'byContract' && task?.contract?.defect === true)
}
