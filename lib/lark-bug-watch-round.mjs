/**
 * bug 发现两档调度的一轮（aven 2026-11-01，B2）：推进时钟 → 到期的入口跑一遍（读通知 / 对账）→ 自动开关档。
 * 每轮由 lark-bugtable-poller 的 watch 循环调用（tick 默认 1 分钟）；所有外部依赖注入，测试不碰 lark-cli / gateway。
 */
import { assigneeHasOpenId, BUGTABLE_FIELD_DEFAULTS, buildBugStatusFilter, readStatusText } from './lark-bugtable-parse.mjs'
import { isProjectId } from './lark-project-id.mjs'
import {
  dueActions,
  formatModeSwitch,
  maybeAutoOff,
  notificationsAfter,
  onNewBugs,
  pickNotifiedRecord,
  reconcileAgainstBaseline,
  retryDelayMs,
  tickClock,
  titleProbe,
} from './lark-bug-watch.mjs'
import { WATCH_SELF_FIX_AFTER } from './lark-bug-watch-io.mjs'
import { principalIds } from './lark-grants.mjs'
import { handleMentions, parseCommentMention } from './lark-bug-mention.mjs'
import { parkedTasksOffMyList, planLeftTableClosure, WATCHED_TASK_STATUSES } from './lark-bug-record-watch.mjs'

const ENTRY_LABEL = { notify: '读新 bug 通知', reconcile: '对账' }

/**
 * deps:
 *   readMessages({ chatId, cursor, now }) → { messages, cursorInit?, readFrom }
 *   listRecords({ filter }) → records
 *   listTasks() → Map(recordId → task)
 *   handleRecords({ records, taskById }) → counts
 *   readRecord({ recordId, fields }) → { ok, values }、closeTask({ id, closureReason, note })：可选，挂起的单离开我的未结时收单
 *   save(state)、dm(text)、info(text)（只报不用他动手的：切档 / 恢复正常 / 补读，没给就走 dm）、recordFailure({ entry, error, consecutive, context }) → { external, selfFix }
 *   评论 @ 我 / @ bot（lib/lark-bug-mention，可选）：recordByBugNo、recordById、wakeForMention、scanBotMentions({ since, handled }) → { mentions, since }
 */
export const runWatchRound = async ({ config, cfg, state: initial, now = Date.now(), deps }) => {
  const bug = config.bugTable
  // bug 表里「我」= 负责人（lib/lark-grants principalIds），taskMentionOpenIds 是「@ 谁算叫 bot」不是负责人（12-01 C7）
  const myOpenId = bug.myOpenId || principalIds(config)[0]
  const titleField = bug.titleField || BUGTABLE_FIELD_DEFAULTS.titleField
  const projectField = bug.projectField || BUGTABLE_FIELD_DEFAULTS.projectField
  let state = tickClock(initial, now, cfg)
  const report = { notify: null, reconcile: null, switched: [] }
  const persist = () => deps.save(state)
  const due = dueActions(state, now, cfg)

  const guard = async (entry, run) => {
    try {
      const out = await run()
      if ((state.failures?.[entry] || 0) >= WATCH_SELF_FIX_AFTER) await (deps.info || deps.dm)(`${ENTRY_LABEL[entry]}恢复正常。`)
      state = { ...state, failures: { ...state.failures, [entry]: 0 }, retryAt: { ...state.retryAt, [entry]: 0 } }
      return out
    } catch (error) {
      const consecutive = (state.failures?.[entry] || 0) + 1
      state = { ...state, failures: { ...state.failures, [entry]: consecutive }, retryAt: { ...state.retryAt, [entry]: now + retryDelayMs(consecutive, cfg) } }
      const outcome = deps.recordFailure({ entry, error, consecutive, context: `模式 ${state.mode}，断点 ${JSON.stringify(state.cursor)}` })
      if (consecutive === WATCH_SELF_FIX_AFTER) {
        await deps.dm([
          `⚠ ${ENTRY_LABEL[entry]}已连续 ${consecutive} 次失败，期间${entry === 'notify' ? '新 bug 通知读不到' : '验退 / 漏掉的 bug 捞不到'}。`,
          `原因：${String(error?.message || error).slice(0, 160)}`,
          ...(outcome?.external ? ['外部原因（网络 / 登录 / 权限），只告警。'] : outcome?.selfFix?.opened ? [`已开自修工单 ${outcome.selfFix.id}。`] : []),
        ].join('\n'))
      }
      // 报告里放错误原文（Error 对象 JSON 化是 {}，日志里看不出错在哪）
      return { error: String(error?.message || error).slice(0, 200) }
    } finally {
      persist()
    }
  }

  const handleNotification = async (notification, taskById) => {
    const label = `${notification.project || '?'}「${notification.title.slice(0, 40)}」`
    if (!isProjectId(notification.project) || !notification.title) {
      await deps.dm(`读到一条新 bug 通知，但项目号或标题不完整：${label}\n没开工。回我记录链接或项目号我再接。`)
      return 'unlocated'
    }
    const records = await deps.listRecords({
      filter: { logic: 'and', conditions: [[projectField, '==', notification.project], [titleField, 'intersects', titleProbe(notification.title)]] },
    })
    const picked = pickNotifiedRecord({
      records,
      title: notification.title,
      myOpenId,
      readTitle: (record) => readStatusText(record.fields?.[titleField]),
      isMine: (record, id) => assigneeHasOpenId(record.fields?.[bug.assigneeField], id),
    })
    if (!picked.record) {
      await deps.dm(`新 bug 通知：${label}\n在表里${picked.reason === 'multiple' ? `找到 ${picked.count} 条同名、都分给你` : '没找到分给你的同名记录'}，没开工（不猜）。\n回我记录链接我再接。`)
      return 'unlocated'
    }
    await deps.handleRecords({ records: [picked.record], taskById })
    return 'handled'
  }

  // 评论 @ 我（卡片）/ @ bot（评论缓存）→ 接进 bug 工作流；@ bot 的扫失败不算读通知失败（lib/lark-bug-mention）
  const runMentions = async (fromCards) => {
    if (!deps.wakeForMention) return []
    let fromBot = []
    if (deps.scanBotMentions) {
      try {
        const scanned = await deps.scanBotMentions({ since: state.botMentionSince ?? null, handled: new Set(state.handledMentions || []) })
        fromBot = scanned.mentions || []
        state = { ...state, botMentionSince: scanned.since }
      } catch (error) {
        console.warn(`[bugtable-poller] 扫评论里 @ bot 的没成（下一轮再扫）：${String(error?.message || error).slice(0, 160)}`)
      }
    }
    const out = await handleMentions({ mentions: [...fromCards, ...fromBot], state, bug, deps: { ...deps, log: console.log }, now, readStatus: (record) => readStatusText(record.fields?.[bug.statusField]) })
    state = out.state
    persist()
    return out.outcomes
  }

  if (due.notify) {
    report.notify = await guard('notify', async () => {
      const read = await deps.readMessages({ chatId: cfg.notifyChatId, cursor: state.cursor, now })
      if (read.cursorInit) {
        state = { ...state, cursor: read.cursorInit, lastNotifyReadAt: now }
        return { init: true }
      }
      const fresh = notificationsAfter(read.messages, state.cursor)
      // 评论提及卡片（@ 我）：和新 bug 通知同一个会话、同一个断点（lib/lark-bug-mention）
      const startPosition = state.cursor?.position ?? -Infinity
      const mentions = deps.wakeForMention ? read.messages.map(parseCommentMention).filter((m) => m && m.position !== null && m.position > startPosition).sort((a, b) => a.position - b.position) : []
      const taskById = fresh.length ? await deps.listTasks() : new Map()
      const outcomes = []
      for (const notification of fresh) {
        outcomes.push(await handleNotification(notification, taskById))
        // 每处理完一条就落断点：中途失败下轮从这条之后接着读，不重复、不漏
        state = { ...state, cursor: { ...state.cursor, position: notification.position } }
        persist()
      }
      const mentioned = await runMentions(mentions)
      const lastPosition = Math.max(state.cursor?.position ?? -Infinity, ...mentions.map((m) => m.position))
      state = { ...state, cursor: { ...state.cursor, ...(Number.isFinite(lastPosition) ? { position: lastPosition } : {}), readFrom: read.readFrom }, lastNotifyReadAt: now }
      if (fresh.length) {
        const turned = onNewBugs(state, fresh.length, now)
        state = turned.state
        if (turned.switched) {
          report.switched.push('on')
          await (deps.info || deps.dm)(formatModeSwitch({ switched: 'on', notification: fresh[0], cfg }))
        }
        if (fresh.length >= 3) await (deps.info || deps.dm)(`补读了 ${fresh.length} 条新 bug 通知（可能是合盖 / 离线期间来的）。\n都已按项目分流处理。`)
      }
      return { fresh: fresh.length, outcomes, ...(mentioned.length ? { mentions: mentioned } : {}) }
    })
  }

  // 挂起的单，记录已不在我的未结里（转给别人 / 状态改到窗口外）：逐条回读，按实况结单（lib/lark-bug-record-watch）。
  // 单条读 / 结失败只记日志，不算对账失败（对账主体已经做完，下轮再试）。
  const closeParkedOffMyList = async ({ taskById, mineIds, pickUp }) => {
    if (!deps.readRecord || !deps.closeTask) return 0
    let closed = 0
    for (const task of parkedTasksOffMyList({ taskById, mineIds })) {
      const recordId = task.recordId || task.id
      try {
        const read = await deps.readRecord({ recordId, fields: [bug.statusField, bug.assigneeField] })
        const plan = read?.ok ? planLeftTableClosure({ values: read.values, bug, pickUp }) : null
        if (!plan) continue
        await deps.closeTask({ id: task.id, ...plan })
        closed += 1
        console.log(`[bugtable-poller] 挂起的单 ${recordId} 已不在我的未结里，收单：${plan.note}`)
      } catch (error) {
        console.warn(`[bugtable-poller] 挂起的单 ${recordId} 回读 / 收单失败：${String(error?.message || error).slice(0, 160)}`)
      }
    }
    return closed
  }

  if (due.reconcile) {
    report.reconcile = await guard('reconcile', async () => {
      // 「修复中」的也读：等产品给信息的单状态是修复中（aven 11-24），它们只走下面「挂着的单比表里改动」那条，不当新单 / 状态变化处理。
      const statusOf = (record) => readStatusText(record.fields?.[bug.statusField])
      const all = await deps.listRecords({ filter: buildBugStatusFilter({ ...bug, extraValues: [bug.inProgressValue] }) })
      const pickUp = [myOpenId, ...(cfg.team?.enabled ? cfg.team.assignees : [])]
      const mineAll = all.filter((record) => pickUp.some((id) => assigneeHasOpenId(record.fields?.[bug.assigneeField], id)))
      const mine = mineAll.filter((record) => !bug.inProgressValue || statusOf(record) !== bug.inProgressValue)
      const result = reconcileAgainstBaseline({ baseline: state.baseline, records: mine, readStatus: statusOf, now })
      state = { ...state, baseline: result.baseline, lastReconcileAt: now }
      if (result.created) {
        const rejected = mine.filter((record) => readStatusText(record.fields?.[bug.statusField]) === bug.rejectedValue).length
        await deps.dm([
          `bug 对账基线已建：你头上现有 ${mine.length} 条未结。`,
          `- 待处理 ${mine.length - rejected} 条`,
          `- 验退 ${rejected} 条`,
          '这些不自动开工；之后新来的、状态变了的（如被验退）才处理。',
          '要修其中某条，回我记录链接。',
        ].join('\n'))
        return { baseline: mine.length }
      }
      // 状态没变、但任务挂着（待确认 / 阻塞）、转走了或失败的也一并交下去：表里备注 / 负责RD 有人改过就接着做
      //（lib/lark-bug-record-watch；只按状态比，产品在备注里拍板永远到不了这里）。没改过的那边只计数。
      const taskById = await deps.listTasks()
      const watched = mineAll.filter((record) => !result.actionable.includes(record) && WATCHED_TASK_STATUSES.has(taskById.get(record.record_id)?.status))
      const records = [...result.actionable, ...watched]
      const counts = records.length ? await deps.handleRecords({ records, taskById }) : null
      const left = await closeParkedOffMyList({ taskById, mineIds: new Set(mineAll.map((record) => record.record_id)), pickUp })
      return { actionable: result.actionable.length, watched: watched.length, counts, ...(left ? { left } : {}) }
    })
  }

  const off = maybeAutoOff(state, cfg, now)
  if (off.switched) {
    state = off.state
    report.switched.push('off')
    await (deps.info || deps.dm)(formatModeSwitch({ switched: 'off', cfg }))
  }
  persist()
  return { state, report }
}
