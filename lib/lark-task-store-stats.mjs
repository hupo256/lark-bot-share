/**
 * 任务库健康统计（从 lark-task-store 拆出，aven 11-26：任务库近 600 行，加部署复测换代前先拆）。纯函数，只读任务。
 * 各状态计数 + 卡住任务 + 队列年龄 / 租约余量 / requeue·retry Top / 死信数（/lark/health 用）。
 */

export const taskStoreStats = ({ tasks, leaseMs, isOrphan, leaseAtOf, now = Date.now() }) => {
  const byStatus = {}
  const stuck = []
  let oldestQueuedAgeMs = 0 // 最老 pending 的排队时长（积压信号）
  let minLeaseRemainingMs = null // 所有 running 里离租约到期最近的余量（负=已超期=孤儿）
  let deadLetters = 0 // 已转 failed 的死信（deadLetterReason 存在）
  const requeued = [] // 有 requeueCount/retryCount 的任务，供暴露 Top
  for (const task of tasks) {
    byStatus[task.status] = (byStatus[task.status] || 0) + 1
    if (isOrphan(task, now)) stuck.push(task.id)
    if (task.deadLetterReason) deadLetters += 1
    if (task.requeueCount || task.retryCount) {
      requeued.push({ id: task.id, requeueCount: task.requeueCount || 0, retryCount: task.retryCount || 0 })
    }
    if (task.status === 'queued' || task.status === 'received') {
      const age = now - new Date(task.createdAt || now).getTime()
      if (Number.isFinite(age) && age > oldestQueuedAgeMs) oldestQueuedAgeMs = age
    }
    if (task.status === 'running' && task.claimedAt) {
      const remaining = leaseMs - (now - leaseAtOf(task))
      if (minLeaseRemainingMs === null || remaining < minLeaseRemainingMs) minLeaseRemainingMs = remaining
    }
  }
  const topRequeued = requeued
    .sort((a, b) => b.requeueCount + b.retryCount - (a.requeueCount + a.retryCount))
    .slice(0, 5)
  return { counts: byStatus, stuck, oldestQueuedAgeMs, minLeaseRemainingMs, deadLetters, topRequeued }
}
