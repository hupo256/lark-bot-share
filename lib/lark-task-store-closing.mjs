/**
 * 任务存储里「了结与重开」那几个动作（从 lark-task-store 拆出，12-10 体量预算）：同话题收尾、人工结单、旧复测换代、误结单重开。
 * 任务表、落盘、换代回队都由 lib/lark-task-store.mjs 传进来，这里不持有状态；对外仍是 store 上的同名方法。
 */
import { isSessionWaitTask } from './lark-outbound-routes.mjs'
import { isReplaceableRetest } from './lark-requirement.mjs'
import { CLOSE_NOTE_BY_REASON, EXTERNALLY_CLOSABLE_STATUSES, isReopenableClosedTask, normalizeClosureReason } from './lark-task-status.mjs'

export const createStoreClosing = ({ tasks, persist, requeueTask }) => ({
  // 收尾一条挂起任务：它要等的补料/结论已由同话题的兄弟任务落地，故不再实施、不再催办。
  // 仅对 parked 态生效（done/failed/running 不动，避免覆盖已了结或在跑的任务）。终态 'superseded'
  // 不在催办集合内，且被纳入每小时 prune，24h 后自动清掉，不残留僵尸卡。
  supersede({ id, bySiblingId, note } = {}) {
    const task = tasks.get(id)
    if (!task || (task.status !== 'waiting_confirmation' && task.status !== 'blocked')) return null
    task.status = 'superseded'
    task.supersededBy = bySiblingId || null
    task.parkedAt = null
    task.parkedRemindedRound = 0
    task.result = note || `已由同话题任务 ${bySiblingId || '(未知)'} 完成，本挂起任务收尾关闭。`
    task.updatedAt = new Date().toISOString()
    persist(task)
    return task
  },
  // 人工明确确认「取消 / 无需处理 / 已由其他人·AI 完成」时直接结单。落稳定终态 superseded，
  // 但允许关闭 queued/running/waiting 等未了结状态；epoch++ 使已领取的 worker 迟到回写失效。
  // closureReason 区分取消类与外部完成类，供回群文案分流——取消绝不记成「已完成」。
  closeAsExternallyResolved({ id, operator, messageId, closureReason, note } = {}) {
    const task = tasks.get(id)
    if (!task || !EXTERNALLY_CLOSABLE_STATUSES.has(task.status)) return null
    const previousStatus = task.status
    const reason = normalizeClosureReason(closureReason)
    task.status = 'superseded'
    task.claimedAt = null
    task.parkedAt = null
    task.parkedRemindedRound = 0
    task.ackPending = null // 挂着的「收到」一并撤掉（R2）：结单回执就是它的下文，45s 巡检不能再补「稍后回你」
    delete task.pendingReceipt
    task.epoch = (task.epoch || 0) + 1
    task.closureReason = reason
    task.externalResolution = {
      previousStatus,
      closureReason: reason,
      operator: operator || null,
      messageId: messageId || null,
      resolvedAt: new Date().toISOString(),
    }
    task.result = note || CLOSE_NOTE_BY_REASON[reason]
    task.updatedAt = task.externalResolution.resolvedAt
    persist(task)
    return { task, previousStatus, closureReason: reason }
  },
  // 部署复测换代（谁取代谁只在 lib/lark-requirement 定，网关建新复测时由 lib/lark-retest-supersede 调）：旧复测结掉、不对外说话。
  // 落 superseded + supersededBy（不是人工结单：没有 externalResolution / closureReason，不可 reopen）；epoch++ 让在跑的那次执行
  // 被 worker 协作式取消停下（lark-task-runner-support isExecutionSuperseded）、迟到回写 409，不出结论、不改 bug 表。
  supersedeRetest({ id, byId, note } = {}) {
    const task = tasks.get(id)
    if (!byId || !isReplaceableRetest(task)) return null
    const previousStatus = task.status
    const at = new Date().toISOString()
    task.status = 'superseded'
    task.supersededBy = byId
    task.retestSuperseded = { by: byId, previousStatus, at }
    task.claimedAt = null
    task.ackPending = null
    delete task.pendingReceipt
    delete task.rerunAfterDone
    task.epoch = (task.epoch || 0) + 1
    task.result = note || `被 ${byId} 取代，不再单独复测。`
    task.updatedAt = at
    persist(task)
    return { task, previousStatus }
  },
  // 误结单可逆：把经控制通道人工结单的 superseded 任务复活回 queued（epoch++ 挡迟到回写），
  // 把本次结单存档进 closureHistory 留痕，再清掉 closureReason/externalResolution。复用同一 task.id
  // → resolveWorkContext 算出同一 hotfix 分支/worktree，天然复用原执行现场。非可重开任务返回 null。
  reopenClosed({ id, operator, messageId, note, supplementText = '', supplementAttachments = [] } = {}) {
    const task = tasks.get(id)
    if (!isReopenableClosedTask(task) || isSessionWaitTask(task)) return null
    const supplement = String(supplementText || '').trim()
    task.closureHistory = [
      ...(task.closureHistory || []),
      {
        ...task.externalResolution,
        reopenedBy: operator || null,
        reopenedFromMessageId: messageId || null,
        reopenedAt: new Date().toISOString(),
      },
    ].slice(-20)
    delete task.closureReason
    delete task.externalResolution
    if (supplement) {
      task.text = `${task.text || ''}\n\n【重开补充】\n${supplement}`.trim()
      task.summary = task.summary || supplement.slice(0, 80)
    }
    if (supplementAttachments.length) {
      task.attachments = [...(task.attachments || []), ...supplementAttachments]
    }
    task.reopenHistory = [
      ...(task.reopenHistory || []),
      {
        operator: operator || null,
        messageId: messageId || null,
        supplementText: supplement || null,
        supplementAttachments,
        reopenedAt: new Date().toISOString(),
      },
    ].slice(-20)
    task.parkedAt = null
    task.parkedRemindedRound = 0
    task.result = note || null
    task.owner = null
    requeueTask(task, Date.now(), { newRound: true })
    task.reopenedAt = task.requeuedAt
    // 这一轮是谁开的（同 lib/lark-task-merge 终态重开）：bug 单领取时据此判是不是负责人重开（lib/lark-bug-flow claimTransitionOf）。
    task.roundBy = { by: operator || null, fromPrincipal: false, at: task.roundStartedAt }
    persist(task)
    return task
  },
})
