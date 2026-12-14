// 任务状态的唯一来源（aven 12-01 三大工作流审查 C1）：状态有哪些、哪几个算「还在跑 / 挂起 / 收尾中 / 终态」、
// 「前面那单完了没有」（isSettled）、收口后落在哪（finalStatusOf）、交付物（deliverableOf）都只在这里定。
// 原来十几处各写一份集合（auto-ship 比 auto-dev 少 result_pending_receipt 这类不一致就是这么来的）；lib/ 里别处再写
// 「状态字面组成的 Set / 数组」单测会红（__tests__/lark-task-status.test.mjs）。某处要的是故意不同的子集，就在这里具名导出、写清为什么不同。
// 纯函数、零依赖（不 import 别的模块，谁都能引、不成环）。12-01 从 lib/lark-task-store.mjs 拆出（task-store 超体量预算）。

// ── 状态全集 ──
// 在飞：等分类（received）、排队（queued）、在跑（running，含前置分类那几秒）。
const IN_FLIGHT = ['received', 'queued', 'running']
// 挂起：停下来等人（等确认 / 卡住要材料）。
const PARKED = ['waiting_confirmation', 'blocked']
// 收尾中：代码已经交了、在等 bug 表回写（done_pending_writeback）或结论回执送达（result_pending_receipt，真正的结论在 pendingReceipt.status）。
const WRAPPING_UP = ['done_pending_writeback', 'result_pending_receipt']
// 终态。
const TERMINAL = ['done', 'done_with_warnings', 'no_change_needed', 'answered', 'failed', 'ignored', 'intake_failed', 'superseded']
export const TASK_STATUSES = Object.freeze([...IN_FLIGHT, ...PARKED, ...WRAPPING_UP, ...TERMINAL])

const has = (list) => {
  const set = new Set(list)
  return (status) => set.has(status)
}

export const isInFlight = has(IN_FLIGHT)
export const isParked = has(PARKED)
export const isWrappingUp = has(WRAPPING_UP)
export const isTerminal = has(TERMINAL)
// 做完了（含带警告做完）。
export const isDone = has(['done', 'done_with_warnings'])
// 真出了结论的：done / no_change_needed（并入人的「补充也一起处理了」、mergedNotified、回执是否已送达结论只认这两种；failed / blocked 不是结论）。
const CONCLUDED = ['done', 'no_change_needed']
export const isConcluded = has(CONCLUDED)
// 出口会发消息的结束 / 挂起状态（去向表 OUTBOUND_STATES 去掉开始回执 start）：真出结论 + 没做成 + 挂起。
export const OUTBOUND_END_STATUSES = Object.freeze([...CONCLUDED, 'failed', 'blocked', 'waiting_confirmation'])
// 落成功终态：做完 / 带警告做完 / 不用改（群里欠的那句可以补、同话题挂起的兄弟可以收尾）。
export const isSucceeded = has(['done', 'done_with_warnings', 'no_change_needed'])
// 自己没有活：分类判不处理、分类器已答完、分类失败、并进别的单或被人结掉。
export const isNoWork = has(['ignored', 'answered', 'intake_failed', 'superseded'])
// 分完类、已派出去：排队或在跑（received 还没分类，不算）。
export const isQueuedOrRunning = has(['queued', 'running'])
// 还在分类这一步：等分类（received）或正在跑前置分类（running 且 intake.required 还是 true）——分类没落地前补进来的话会被这一轮读到（lib/lark-wait-reply）。
export const isAwaitingIntake = (task) => task?.intake?.required === true && (task.status === 'received' || task.status === 'running')

/** 老任务文件读入兼容：verifying（12-01 删，从来没有代码写它，原来各处都和 running 同等看待）按 running 读，租约到期照常回收。就地改、返回同一个对象。 */
export const normalizeLegacyStatus = (task) => {
  if (task?.status === 'verifying') task.status = 'running'
  return task
}

// ── 具名子集：别处要的口径故意和上面的分组不同，在这里写清为什么 ──
// 控制通道可结单 / 视作活动：在飞 + 挂起 + failed（failed 留着等人 retry / clear，也可以结掉）。
export const EXTERNALLY_CLOSABLE_STATUSES = new Set([...IN_FLIGHT, ...PARKED, 'failed'])
// 任务控制通道视角下的「活动态」：尚未了结、回复其卡片时禁止 fall through 新建任务。与 EXTERNALLY_CLOSABLE_STATUSES 同集合（凡可结单的都算活动）。
export const isControlActiveStatus = (status) => EXTERNALLY_CLOSABLE_STATUSES.has(status)
// worker 状态回写接口接受的状态（lib/lark-status 原 VALID_STATUSES 原样搬来，去掉 12-01 删的 verifying）；其余状态由网关自己写（建单 / 分类 / 回执 / 结单）。
export const WORKER_REPORTABLE_STATUSES = new Set(['queued', 'running', 'done', 'failed', 'no_change_needed', ...PARKED])
// 结论回执没送达时转成 result_pending_receipt 的状态（lib/lark-status savePendingReceipt）；挂起态回执没送达仍保留原状态，确保补料续跑可用。
export const RESULT_RECEIPT_STATUSES = new Set(['done', 'failed', 'no_change_needed'])
// 人工 retry 能重置回队的（lib/lark-task-store retry）：没做成 / 卡住 / 被结掉或并错的（人判断后单独重跑）/ 分类失败。
export const RETRYABLE_STATUSES = new Set(['failed', 'blocked', 'superseded', 'intake_failed'])
// 网关每小时清的陈旧终态（lark-gateway pruneTerminal）：终态里只有 failed 不清，留着待人工 retry / clear。
export const PRUNABLE_STATUSES = Object.freeze(TERMINAL.filter((status) => status !== 'failed'))
// QA 打回能重开的 bug 表任务（lib/lark-task-store、lib/lark-bugtable-parse）：交过一轮的（含回写挂起）和没做成的。
export const QA_RETURN_REOPENABLE_STATUSES = new Set(['done', 'done_pending_writeback', 'failed', 'no_change_needed'])
// bug 表对账时状态没变也要交给 poller 比一比的任务状态（lib/lark-bug-watch-round）：对应 lib/lark-bug-record-watch WATCHED_DISPOSITIONS 的等人 / 不用改 / 没做成三种分流。
export const BUG_WATCHED_STATUSES = new Set([...PARKED, 'no_change_needed', 'superseded', 'failed'])
// 部署复测回写这些状态算「核完」（lib/lark-ship-e2e；在飞是中途）。
export const RETEST_FINAL_STATUSES = Object.freeze([...RESULT_RECEIPT_STATUSES, 'blocked'])
// 修复单判成「不是我们的」（lib/lark-wave-red：卡住 / 不用改，记 notOurs 不拦发版）。
export const NOT_OURS_STATUSES = Object.freeze(['blocked', 'no_change_needed'])

// ── 收口 ──
/**
 * 这单不再占着道了没有——「前面那单完了没有」的唯一判据（需求车道 lib/lark-requirement 等都用它）。
 * 占着：没跑完；跑完了但并进来的后续还欠一轮重跑（rerunAfterDone）；结论回执还没送达（result_pending_receipt，送达后才消费重跑、才落终态）。
 * 回执重试到上限放弃了的不会再有下文，算收口（不然后面的永远领不到）。
 */
export const isSettled = (task) => {
  if (!task) return true
  if (isInFlight(task.status)) return false
  if (task.pendingReceipt?.gaveUp) return true
  return !(task.rerunAfterDone === true || (task.status === 'result_pending_receipt' && task.pendingReceipt))
}

/** 收口后落在哪个状态：回执没送达时真正的结论在 pendingReceipt.status；bug 表回写挂起（done_pending_writeback）代码已经交了，算 done。 */
export const finalStatusOf = (task) => {
  if (task?.status === 'result_pending_receipt') return task.pendingReceipt?.status || task.status
  return task?.status === 'done_pending_writeback' ? 'done' : task?.status || null
}

/**
 * 交付物只读契约（I2）；没契约的老任务按命令类型折算：运维 → ops，只读查询（status）→ answer，其余改码。
 * 唯一一份（12-01 B11：原来催办 / 日报摘要把没契约的 status 单当改码，会被催改码；交付按答疑）。
 */
export const deliverableOf = (task) => task?.contract?.deliverable || (task?.commandType === 'ops' ? 'ops' : task?.commandType === 'status' ? 'answer' : 'change')

// ── 结单 ──
// 前置分类瞬时失败后延后重分类的任务：到 intake.notBefore 之前不可领取（见 lark-intake-retry）。
export const intakeDeferred = (task, now = Date.now()) => task.status === 'received' && Boolean(task.intake?.notBefore) && now < Date.parse(task.intake.notBefore)
// 结单原因 → 默认落态文案（回执卡另有面向用户文案，这里是 task.result 存档）。
export const CLOSE_NOTE_BY_REASON = {
  cancelled: '人工确认取消该任务，原任务直接结单，不再排队/执行/催办。',
  no_longer_needed: '人工确认无需处理该任务，原任务直接结单，不再排队/执行/催办。',
  completed_elsewhere: '人工确认该问题已由其他人员或 AI 完成，原任务直接结单。',
}
export const normalizeClosureReason = (reason) =>
  ['cancelled', 'no_longer_needed', 'completed_elsewhere'].includes(reason) ? reason : 'completed_elsewhere'
// 分身代回私聊清过正文的单（lib/lark-twin-dm-clear 清的，那边转出同一个函数）：不再续跑 / 重开 / 并入。
export const isDmCleared = (task) => task?.dmCleared === true
// 可重开的「已结单」任务：仅限经控制通道人工结单（externalResolution 落态）的 superseded，
// 兄弟归并 supersede（supersededBy，无 externalResolution）不走此路——那是被同话题任务完成的收尾，
// 复活它会与已完成的兄弟重复劳动。误结单可逆只针对「人手动关掉、事后发现关错」这一场景。分身代回私聊清过正文的不重开。
export const isReopenableClosedTask = (task) =>
  task?.status === 'superseded' && Boolean(task.externalResolution) && !isDmCleared(task)
