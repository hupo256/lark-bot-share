/**
 * 排空时能打断的在飞单（aven 12-01，docs/plan/plan-ptc-resume-2026-12-01.md §2.4）。
 * 只登记一种：PTC 单正在跑 claude 执行器那一趟（runAI 开跑前登记、跑完不论成败撤掉）。被打断 = 重启时交还队列，新进程认出半成品、
 * 续原会话接着做（lib/lark-ptc-worktree priorSessionOf / isPriorEpochClaim）。收尾 / 终检 / 提交阶段不在这里：那时打断会丢掉提交前的核对。
 * 进程内一份：runAI 登记，worker 的排空（lib/lark-drain-restart）按它数在飞里有几个可以不等。
 */
const running = new Set()

export const markResumable = (taskId) => {
  if (taskId) running.add(taskId)
}

export const clearResumable = (taskId) => {
  running.delete(taskId)
}

/** 给的这些在飞任务里有几个此刻可以打断。 */
export const resumableCount = (taskIds = []) => taskIds.filter((id) => id && running.has(id)).length
