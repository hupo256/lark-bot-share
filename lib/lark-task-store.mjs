/**
 * 任务存储：文件队列 + 内存索引。启动恢复未完成任务、领取时回收租约过期的孤儿 running 任务。
 * 逻辑集中在此，便于单测（`node --test`）覆盖租约回收与优先级排序。
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from './lark-fs.mjs'
import { applyIntakeClassification, intakeActionable, sameIntentClassification } from './lark-intake-resolve.mjs'
import { clearReclassify, dropStaleReplay, planIntakeRetry, planReclassify, reopenIntakeForRetry } from './lark-intake-retry.mjs'
import { isSessionWaitTask } from './lark-outbound-routes.mjs'
import { laneBlocker } from './lark-requirement.mjs'
import { claimBlocking, liveClaimOf } from './lark-session-claim.mjs'
import { resolveScopeApproval } from './lark-scope-contract.mjs'
import { mergeTaskObjects, prepareMergedRerun } from './lark-task-merge.mjs'
import { createStoreClosing } from './lark-task-store-closing.mjs'
import { taskStoreStats } from './lark-task-store-stats.mjs'
import { intakeDeferred, isControlActiveStatus, normalizeLegacyStatus, QA_RETURN_REOPENABLE_STATUSES, RETRYABLE_STATUSES } from './lark-task-status.mjs'
import { isDmCleared } from './lark-twin-dm-clear.mjs'
import { reopenedTextOf } from './lark-task-supplement.mjs'
import { isProjectId } from './lark-project-id.mjs'
import { releaseProjectOf } from './lark-project-candidates.mjs'
import { PROJECT_NONE } from './lark-work-order.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'

// 孤儿自动重入队上限：crash 型毒任务（每次都让 worker/AI 崩）会绕过「failed 需人工 retry」闭环
// 被无限 reclaim→领取→再崩，无限烧钱。达上限即转 failed（死信），停止自动重投，交人工。
const maxRequeue = Number(process.env.LARK_MAX_REQUEUE || 2)
// 人工 retry 上限（人在环里，主要防误触发的连环重跑；给得比自动 requeue 宽松）。
const maxRetry = Number(process.env.LARK_MAX_RETRY || 5)
// 疑似任务挂多久没人放行就自动关（plan 目标 8：48h）。
const SUSPECTED_MAX_AGE_MS = 48 * 60 * 60_000

// onClaimable：任务被写成可领取（queued / received）时回调，gateway 用它唤醒长轮询的 worker（lib/lark-work-signal）。
export const createTaskStore = ({ tasksDir, leaseMs, onDeadLetter, onClaimable, sessionClaimOf = liveClaimOf } = {}) => {
  mkdirSync(tasksDir, { recursive: true })
  const tasks = new Map()

  // 启动时恢复未完成任务。解析失败的文件改名为 .corrupt 并告警，不静默跳过——
  // persist 崩溃中断会截断出非法 JSON，静默 continue 会让该任务从恢复集里彻底消失（静默丢单）。
  for (const file of readdirSync(tasksDir)) {
    if (!file.endsWith('.json')) continue
    const full = join(tasksDir, file)
    try {
      const task = normalizeLegacyStatus(JSON.parse(readFileSync(full, 'utf8'))) // 老文件里的 verifying 按 running 读
      tasks.set(task.id, task)
    } catch (error) {
      const corruptPath = `${full}.corrupt`
      try {
        renameSync(full, corruptPath)
      } catch {
        // 改名失败也不阻塞启动，但下面的告警仍会打
      }
      console.warn(`[lark-gateway] ⚠ 任务文件损坏，已隔离为 ${file}.corrupt（需人工排查是否丢单）：${String(error).slice(0, 120)}`)
    }
  }

  // 原子写：先写同目录 .tmp 再 rename（同文件系统 rename 是原子替换），
  // 避免进程在写一半时被 kill/断电，把唯一副本截断成非法 JSON。
  // 0600：任务 JSON 里有群消息原文、附件本地路径与 AI 结论，属业务内容，不该 world-readable。
  const persist = (task) => {
    const target = join(tasksDir, `${task.id}.json`)
    writeFileAtomic(target, JSON.stringify(task, null, 2))
    if ((task.status === 'queued' || task.status === 'received') && onClaimable) onClaimable(task)
  }

  const removeFile = (id) => {
    try {
      unlinkSync(join(tasksDir, `${id}.json`))
    } catch {
      // 文件可能已被清理，忽略
    }
  }

  // 租约从最近一次领取 / 续租起算。claimedAt 只记领取那一刻（时延按它算 runMs / waitMs），续租只动 leaseTouchedAt
  //（aven 11-26：原来续租改 claimedAt，跑过 13 分钟的单「领到」被推后，跑的时间算成了排队，14 天「分类完 → 领到」p90 虚高到 15 分钟）。
  const leaseAtOf = (task) => Math.max(Date.parse(task.claimedAt || '') || 0, Date.parse(task.leaseTouchedAt || '') || 0)
  const isOrphan = (task, now) =>
    task.status === 'running' && task.claimedAt && now - leaseAtOf(task) > leaseMs

  // 把任务重置回可领取态（queued）并递增 epoch（fencing token）：挡掉被作废的旧执行
  //（租约回收 / 人工 retry / 补料续跑 / 优雅退出释放）迟到回写覆盖新一代执行的状态。
  // 只做「回队 + 换代」的公共部分；各调用方按需再叠加自己的计数（requeueCount/retryCount/resumeCount）与持久化。
  // newRound：人发起的新一轮（重开 / 重跑 / QA 打回 / 补料续跑）——记 roundStartedAt，时延从这一刻算（lib/lark-latency）；
  // worker 侧回队（孤儿回收 / 排空释放）和分类入队不算新一轮，人还在等原来那一刻起的那件事（aven 11-12 日报「答疑结论中位 17.2 小时」）。
  const requeueTask = (task, now = Date.now(), { newRound = false } = {}) => {
    task.status = 'queued'
    task.claimedAt = null
    // 换代后上一轮的 waiting/blocked 回执已失效；若后台发送请求仍在飞，其返回值也会因
    // pending 对象不再相同而被忽略，避免新一轮执行期间补发旧卡。
    delete task.pendingReceipt
    // 11-02 复核：在跑时并入的后续（lark-task-merge 打的 rerunAfterDone）只是「下一轮要带上补充再跑」；凡回队（续跑 / 释放 /
    // 孤儿回收）下一轮都已拿到带补充的 text，标记就没用了——不清掉，那一轮跑完又会多跑一轮。
    delete task.rerunAfterDone
    delete task.rerunFor
    task.requeuedAt = new Date(now).toISOString()
    if (newRound) task.roundStartedAt = task.requeuedAt
    task.epoch = (task.epoch || 0) + 1
    task.updatedAt = task.requeuedAt
  }

  // 回收租约过期的孤儿 running 任务（worker 崩溃/被杀后任务不会永卡 running），重新入队待领取。
  // 达 maxRequeue 上限的任务判定为毒任务（每次都让 worker/AI 崩），转 failed 死信、停止自动重投，
  // 交人工 —— 否则会无限 reclaim→领取→再崩、无限烧钱。
  const reclaimOrphans = () => {
    const now = Date.now()
    for (const task of tasks.values()) {
      if (!isOrphan(task, now)) continue
      if ((task.requeueCount || 0) >= maxRequeue) {
        task.status = 'failed'
        task.claimedAt = null
        task.deadLetterReason = `孤儿重入队达上限（${maxRequeue} 次仍未跑完），判定为毒任务，停止自动重投，需人工排查后 retry`
        task.updatedAt = new Date(now).toISOString()
        persist(task)
        console.warn(`[lark-gateway] 孤儿任务 ${task.id} 达重投上限，转 failed 死信：${task.deadLetterReason}`)
        try {
          onDeadLetter?.(task)
        } catch (error) {
          console.error(`[lark-gateway] onDeadLetter 回调异常：${String(error).slice(0, 120)}`)
        }
        continue
      }
      requeueTask(task, now)
      task.requeueCount = (task.requeueCount || 0) + 1
      persist(task)
      console.warn(`[lark-gateway] 租约过期，重新入队孤儿任务 ${task.id}（第 ${task.requeueCount} 次，epoch=${task.epoch}）`)
    }
  }

  // 现在能不能领：需求车道（lib/lark-requirement）——同需求里会动共享状态的任务一次只跑一个、先来先跑；只读任务和前置分类不受限。
  // 会话登记的「在等别人」单（lib/lark-session-wait）没有活可跑：放回队列的几条路（续跑 / 归并 / retry / 重开）对它都不放行，这里是第二道；清过私聊正文的单同理。
  // 需求有会话盯着的改码单不放（lib/lark-session-claim，aven 12-04）：会话放了 / 失效了再领。
  const claimable = (task) => (task.status === 'queued' || task.status === 'received') && !isSessionWaitTask(task) && !isDmCleared(task) && !intakeDeferred(task) && !laneBlocker({ task, tasks: tasks.values() }) && !claimBlocking(task, { claimOf: sessionClaimOf })
  const markClaimed = (task) => {
    task.status = 'running'
    task.claimedAt = new Date(Date.now()).toISOString()
    delete task.leaseTouchedAt // 上一代的续租时刻作废
    task.epoch = task.epoch || 0 // fencing token 基线，worker 回写时须带上
    clearReclassify(task) // 领到的就是最新正文（R7）
    persist(task)
    return task
  }

  return {
    has: (id) => tasks.has(id),
    get: (id) => tasks.get(id),
    list: () => [...tasks.values()],
    // 供 gateway 启动/定时调用：claim 前回收只在队列有可领任务时触发，空队列下孤儿会永卡 running。
    reclaimOrphans,
    // 回执卡由机器人主动发送，其 Lark message_id 与 task.id 不同。持久化反向索引所需数据，
    // 重启后仍能把“回复这张待确认卡”的消息定位回原任务。
    findByReceiptMessageId(messageId) {
      if (!messageId) return null
      return [...tasks.values()].find((task) =>
        (task.receipts || []).some((receipt) =>
          receipt.messageId === messageId && receipt.epoch === (task.epoch || 0))) || null
    },
    // 忽略代次的回执反查：结单/取消对代次不敏感——任务续跑过(epoch++)后，人回复的可能是旧代次那张卡，
    // 上面的 findByReceiptMessageId 会因 epoch 不匹配漏掉。控制通道锚定用本方法，确保回复任意历史卡都能关掉。
    findTaskByAnyReceipt(messageId) {
      if (!messageId) return null
      return [...tasks.values()].find((task) =>
        (task.receipts || []).some((receipt) => receipt.messageId === messageId)) || null
    },
    // chatId：回执发在哪（群 / 负责人私信）。负责人私信主通道只认 chatId=他的私信的回执（plan §3.4），群里的卡不算。
    recordReceipt(id, { messageId, kind, epoch, chatId } = {}) {
      const task = tasks.get(id)
      if (!task || !messageId) return null
      // 同一条消息被出口（带 chatId）和状态落地（不带）各登记一次：保留已知的会话 id，别把私信回执的 chatId 冲成 null（负责人回复私信要靠它锚回任务）。
      const existing = (task.receipts || []).find((receipt) => receipt.messageId === messageId)
      const receipts = (task.receipts || []).filter((receipt) => receipt.messageId !== messageId)
      task.receipts = [
        ...receipts,
        { messageId, kind: kind || 'receipt', epoch: epoch ?? task.epoch ?? 0, chatId: chatId || existing?.chatId || null, createdAt: existing?.createdAt || new Date().toISOString() },
      ].slice(-20)
      persist(task)
      return task
    },
    upsert(task) {
      task.updatedAt = new Date().toISOString()
      tasks.set(task.id, task)
      persist(task)
      return task
    },
    // 同话题(thread)里仍挂起(待确认/阻塞)的其它任务：供「同话题后续 @ 归并到原任务」与
    // 「兄弟任务完成后收尾挂起任务」两处使用。threadRootId 是对称存储的稳定话题键（见 lark-message），
    // 只认 parked 态且可排除自身，避免把已了结/正在跑的任务卷进来。空 threadRootId 直接返回 []。
    listParkedByThread(threadRootId, { excludeId } = {}) {
      if (!threadRootId) return []
      return [...tasks.values()].filter((task) =>
        task.id !== excludeId &&
        task.threadRootId === threadRootId &&
        !isSessionWaitTask(task) &&
        (task.status === 'waiting_confirmation' || task.status === 'blocked'))
    },
    // 同话题里仍「活动」(未了结)的其它任务：供任务控制通道 thread 兜底锚定用。比 listParkedByThread 更宽——
    // 结单/取消可作用于 queued/running 等非 parked 态；调用方仍收窄到「恰好一条」才归并，避免误关。
    listActiveByThread(threadRootId, { excludeId } = {}) {
      if (!threadRootId) return []
      return [...tasks.values()].filter((task) =>
        task.id !== excludeId &&
        task.threadRootId === threadRootId &&
        isControlActiveStatus(task.status))
    },
    // 收尾 / 结单 / 复测换代 / 重开（lib/lark-task-store-closing）
    ...createStoreClosing({ tasks, persist, requeueTask }),
    // 只 @ 负责人的消息由 Worker 完成前置意图分类后在这里原子落态：
    // bug/明确需求重新排队并换代；普通消息静默终止；分类器故障单列，绝不误触发写代码。
    resolveIntake({ id, epoch, classification, error, docProject = null, failure = null } = {}) {
      const task = tasks.get(id)
      // 状态已持久化、但路由随后发领取卡失败时，Worker 会用同一 payload 重试。
      // 仅对与已存结果完全一致的请求幂等成功；不同结果仍 409，防止覆盖已决策的入队结论。
      if (task?.intake?.resolvedAt && !task.intake.required) {
        const sameError = error != null && task.intake.error === String(error).slice(0, 1000)
        const sameClassification = error == null && task.intake.error == null &&
          sameIntentClassification(task.intake.classification, classification)
        if (sameError || sameClassification) {
          const actionable = intakeActionable(task, task.intake.classification, task.intake.error)
          // actionable 首次落态会 bump epoch，非 actionable 不换代。幂等重试只允许
          // 对应的上一代/当前代，任务后续 retry/resume 再换代后，旧 intake 请求不得重放。
          const expectedEpoch = actionable ? (task.epoch || 0) - 1 : (task.epoch || 0)
          if (epoch == null || Number(epoch) === expectedEpoch) {
            return { ok: true, actionable, alreadyResolved: true, task }
          }
        }
      }
      if (!task || task.status !== 'running' || !task.intake?.required) {
        return { ok: false, code: 409, error: 'task is not awaiting intake classification' }
      }
      if (epoch != null && Number(epoch) !== (task.epoch || 0)) {
        return { ok: false, code: 409, error: `stale epoch: got ${epoch}, current ${task.epoch || 0}` }
      }
      const reclassified = planReclassify(task, { persist }) // R7：分类中并入了补充，这轮结果作废、放回 received 重分类（lark-intake-retry）
      if (reclassified) return reclassified

      // 掉线（登录 / 额度 / 模型 / 断网，重试到恢复为止）和这条自己超时（有限次）延后重分类，不落终态 intake_failed（lark-intake-retry，aven 12-09 R5）。
      const retry = error ? planIntakeRetry(task, error, { kind: failure?.kind || null, line: failure?.line || null }) : null
      if (retry) {
        Object.assign(task, retry)
        persist(task)
        return { ok: true, actionable: false, retried: true, task }
      }

      // 怎么落（代答 / 开跑 / 追问 / 疑似 / 只记一笔 / 忽略）全在 lark-intake-resolve（plan §3.3）；这里只管换代排队与持久化。
      const out = applyIntakeClassification(task, { classification, error, lookup: (otherId) => tasks.get(otherId) })
      // 文档定出的需求号（lib/lark-intake-doc-project）记在 docProject，走不走 PTC 按它（lark-work-context isPtcTask）；入口和前台都没定出的才拿它补 project，
      // 前台判「本来不属于需求」（工作单 project=none，aven 12-08 §2）的不补。
      if (!error && isProjectId(docProject)) Object.assign(task, { docProject: String(docProject).toUpperCase() }, task.project || task.workOrder?.project === PROJECT_NONE ? {} : { project: String(docProject).toUpperCase(), projectVia: 'doc' })
      if (out.requeue) requeueTask(task)
      persist(task)
      return { ok: true, ...out, task }
    },
    // 掉线恢复后补判已不用处理（aven 12-09 R5，lib/lark-routes-intake）：这一轮不落地、结成 ignored（lib/lark-intake-retry dropStaleReplay）
    dropStaleIntake({ id, epoch, reason } = {}) { return dropStaleReplay(tasks.get(id), { epoch, reason, persist }) },
    // 11-02 复核：消费 rerunAfterDone——在跑时并入的后续（lark-task-merge rerun_after_done）此前只打标记、没人读，补充永远不被执行。
    // 网关在本轮结论发出去之后调：清标记、本轮存进 threadHistory 并当 priorConclusion、清结果 / 挂起字段（prepareMergedRerun）、换代回队、rerunCount++
    //（deliverStart 据它说「接着做」）。还在跑（running）的不动，等它回写终态再消费；bug 表任务回写挂起也照样回队，重跑的 done 会再回写一次。
    requeueMergedFollowUp(id) {
      const task = tasks.get(id)
      if (!task || task.rerunAfterDone !== true || isDmCleared(task) || task.status === 'running') return null
      prepareMergedRerun(task)
      requeueTask(task, Date.now(), { newRound: true })
      task.rerunCount = (task.rerunCount || 0) + 1
      persist(task)
      return task
    },
    // 主题归并（plan §3.3）：本条是已有任务的延续 → 并入目标，本条落 superseded；模式见 lark-task-merge。两份都持久化。
    mergeIntoTask({ fromId, intoId } = {}) {
      const from = tasks.get(fromId)
      const into = tasks.get(intoId)
      const mode = isSessionWaitTask(into) ? null : mergeTaskObjects({ from, into, requeueTask })
      if (!mode) return null
      persist(into)
      persist(from)
      return { mode, into, from }
    },
    // 最近 N 天同一群的任务（给分类器当候选）：按更新时间倒序，排除自身与被归并 / 忽略 / 分类失败的。
    listRecentForChat(chatId, { excludeId, days = 7, limit = 15 } = {}) {
      const cutoff = Date.now() - days * 24 * 60 * 60_000
      return [...tasks.values()]
        .filter((task) => task.chatId === chatId && task.id !== excludeId &&
          task.status !== 'superseded' && task.status !== 'ignored' && task.status !== 'intake_failed' &&
          Date.parse(task.updatedAt || task.createdAt || '') >= cutoff)
        .sort((a, b) => (String(a.updatedAt || a.createdAt || '') < String(b.updatedAt || b.createdAt || '') ? 1 : -1))
        .slice(0, limit)
    },
    // 还挂着等负责人决定的疑似任务（每日汇总用）。
    listSuspected() {
      return [...tasks.values()].filter((task) => task.status === 'waiting_confirmation' && task.suspected === true)
    },
    // 疑似任务过期：挂了 maxAgeMs 还没人放行 → 落 ignored、记 expiredAt，返回过期的任务列表供合并知会负责人。
    expireSuspected({ now = Date.now(), maxAgeMs = SUSPECTED_MAX_AGE_MS } = {}) {
      const expired = []
      for (const task of tasks.values()) {
        if (task.status !== 'waiting_confirmation' || task.suspected !== true) continue
        const since = Date.parse(task.parkedAt || task.updatedAt || '')
        if (!Number.isFinite(since) || now - since < maxAgeMs) continue
        task.status = 'ignored'
        task.suspected = false
        task.parkedAt = null
        task.expiredAt = new Date(now).toISOString()
        task.result = `${task.result || ''}\n（疑似任务 48 小时无人放行，自动关闭）`.trim()
        task.updatedAt = task.expiredAt
        persist(task)
        expired.push(task)
      }
      return expired
    },
    // 人工重触发：把失败/阻塞的任务重置为待领取，worker 下一轮重新执行。
    // 群 @ 任务本可直接重新 @（新 messageId 天然是新任务）；bug 表任务 id=record_id 固定，
    // POST 幂等会命中旧 failed，只能靠这里显式重置，否则永远重跑不了。
    retry(id) {
      const task = tasks.get(id)
      // superseded：被并错的单（aven 11-23 PR-02698「去 pre 完整复测」被并进运维单，没人去测）人工判断后可以单独重跑
      if (!task || isSessionWaitTask(task) || !RETRYABLE_STATUSES.has(task.status)) return null
      if (isDmCleared(task)) return { task: null, reason: '这是分身代回的私聊，单子结束后私聊正文已清，没法重跑；有新消息会按新单处理' }
      if (task.status === 'superseded') delete task.supersededBy
      // 人工 retry 上限：主要防误触发的连环重跑。达上限返回带原因的信号，交调用方提示人工 clean。
      if ((task.retryCount || 0) >= maxRetry) {
        return { task: null, reason: `已达人工重试上限（${maxRetry} 次），请人工排查根因后 clean 再重建，或调高 LARK_MAX_RETRY` }
      }
      // 分类失败（intake_failed，aven 12-01：前台超时被当永久失败吞掉的那条）：放回待分类重读一遍，不进执行队列。
      if (task.status === 'intake_failed') reopenIntakeForRetry(task, { requeueTask })
      else requeueTask(task, Date.now(), { newRound: true })
      task.retryCount = (task.retryCount || 0) + 1
      persist(task)
      return task
    },
    // 回执发送达到上限后仅重开“发卡”，不重新执行 AI、不重复提交代码。
    retryReceipt(id) {
      const task = tasks.get(id)
      if (!task?.pendingReceipt || isDmCleared(task)) return null
      task.pendingReceipt.attempts = 0
      task.pendingReceipt.gaveUp = false
      task.pendingReceipt.updatedAt = new Date().toISOString()
      persist(task)
      return task
    },
    // QA 验退是新的人工验收轮次，不等同于工具失败重试：保留上一轮结论到 executionHistory，
    // 用最新表格正文重建 prompt、epoch 换代后重新排队。record_id 不变，故继续复用同一 hotfix 分支。
    reopenFromQaReturn({ id, text, summary, project, recordId, chatId, aiExecutor, commandType, operator, reason = 'qa_return' } = {}) {
      const task = tasks.get(id)
      // 人工结单的单只在「表里有人更新」时重开（lib/lark-bug-record-watch）；QA 验退不重开它
      if (!task || !isBugTableTask(task) || !(QA_RETURN_REOPENABLE_STATUSES.has(task.status) || (reason === 'record_changed' && task.status === 'superseded'))) return null

      const previousResult = String(task.result || '').trim()
      const previousRound = (task.qaReturnCount || 0) + 1
      task.executionHistory = [
        ...(task.executionHistory || []),
        {
          round: previousRound,
          epoch: task.epoch || 0,
          status: task.status,
          result: task.result ?? null,
          branch: task.branch || null,
          owner: task.owner || null,
          aiExecutor: task.aiExecutor || null,
          finishedAt: task.updatedAt || null,
        },
      ]

      task.text = reopenedTextOf({ text, oldText: task.text, reason, status: task.status, previousRound, previousResult })
      task.summary = summary || task.summary
      if (project !== undefined) task.project = project
      if (recordId) task.recordId = recordId
      if (chatId) task.chatId = chatId
      if (aiExecutor) task.aiExecutor = aiExecutor
      if (commandType) task.commandType = commandType
      if (operator) task.operator = operator

      task.result = null
      task.owner = null
      task.qualityNote = null
      task.parkedAt = null
      task.parkedRemindedRound = 0
      task.deadLetterReason = null
      task.writebackAttempts = 0
      task.writebackGaveUp = false
      task.requeueCount = 0
      task.retryCount = 0
      task.resumeCount = 0
      task.qaReturnCount = previousRound
      requeueTask(task, Date.now(), { newRound: true })
      task.reopenedAt = task.requeuedAt
      persist(task)
      return task
    },
    // worker 优雅退出（收到 SIGTERM）时把它正在跑、尚未回写终态的 running 任务交还队列，
    // 让重启后的 worker 立刻重领，而不必空等 40min 租约过期。不计入 retry/requeue 上限
    //（正常运维重启不该把任务推向死信）；epoch++ 挡掉被中断执行的迟到回写。
    releaseRunning(id) {
      const task = tasks.get(id)
      if (!task || task.status !== 'running') return null
      requeueTask(task)
      persist(task)
      return task
    },
    // 续租（worker 每 leaseMs/3 调一次）：leaseTouchedAt 推到现在，isOrphan 从最近一次心跳起算；claimedAt 不动（见 leaseAtOf）。
    // epoch 不符 = 本次执行已被作废（租约回收 / 人工 retry），拒绝续命（409），worker 据此停心跳。
    touchLease(id, epoch) {
      const task = tasks.get(id)
      if (!task) return { ok: false, code: 404, error: 'task not found' }
      if (task.status !== 'running') return { ok: false, code: 409, error: `task status ${task.status} is not running` }
      if (epoch != null && Number(epoch) !== (task.epoch || 0)) return { ok: false, code: 409, error: `stale epoch: got ${epoch}, current ${task.epoch || 0}` }
      task.leaseTouchedAt = new Date(Date.now()).toISOString()
      persist(task)
      return { ok: true, leaseTouchedAt: task.leaseTouchedAt }
    },
    // waiting_confirmation / blocked 续任务：用户补料后复用**原任务**继续跑（而非新建孤儿任务）。
    // 把补料 append 到原 task.text 并重置为 queued；因复用同一 task.id，resolveWorkContext 会算出
    // 同一 hotfix 分支/worktree，天然复用原执行现场。bump epoch 挡掉旧执行残留 worker 的迟到回写。
    // 「确认扩大范围」也走这个出口：任务因范围契约越界挂起（task.scopeRequest）且调用方认定这句是批准（scopeApproved：整句固定命令
    // 「确认扩大范围」，lark-scope-contract isScopeApprovalCommand）时，把被拦文件（及补料里点名的文件）记入 task.scopeApprovals，
    // 重跑的分析与收尾核对都把它们并入允许集合。请求无论是否被批准都在本次续跑消费掉——下一轮核对会按新改动重新产出。
    resumeWithSupplement({ id, supplementText = '', supplementAttachments = [], operator = null, scopeApproved = false } = {}) {
      const task = tasks.get(id)
      if (!task || isSessionWaitTask(task) || isDmCleared(task) || (task.status !== 'waiting_confirmation' && task.status !== 'blocked')) return null
      const supplement = String(supplementText || '').trim()
      if (!supplement && !supplementAttachments.length) return null
      task.waitingHistory = [
        ...(task.waitingHistory || []),
        {
          round: task.waitRound || 1,
          epoch: task.epoch || 0,
          status: task.status,
          result: task.result ?? null,
          owner: task.owner || null,
          resumedAt: new Date().toISOString(),
        },
      ].slice(-20)
      if (supplement) {
        task.text = `${task.text || ''}\n\n【补料】\n${supplement}`.trim()
        task.summary = task.summary || supplement.slice(0, 80)
      }
      // 定不出需求停下问的那张（lib/lark-intake-holds holdProjectAsk）：负责人放行时话里带了一个需求号就按它做，没带 = 不属于需求（§2 第 3 条停下问 aven 的答复）；工作单跟着改，执行器读到的是他定的。
      const released = task.projectAskHeld && supplement ? releaseProjectOf(supplement) : null
      if (released) Object.assign(task, { project: released, projectVia: 'principal' })
      if (task.projectAskHeld && task.workOrder) task.workOrder = { ...task.workOrder, project: released || PROJECT_NONE }
      if (supplementAttachments.length) {
        task.attachments = [...(task.attachments || []), ...supplementAttachments]
      }
      const approval = resolveScopeApproval({ request: task.scopeRequest, approved: scopeApproved, supplementText: supplement, approvedBy: operator })
      if (approval) task.scopeApprovals = [...(task.scopeApprovals || []), approval].slice(-20)
      task.scopeRequest = null
      requeueTask(task, Date.now(), { newRound: true })
      // 交给会话的单放回来（交还 / 没交接 bot 接着做 / 负责人放行）：记哪一轮接着会话做（提示带「会话做到哪了」，lib/lark-session-claim sessionTakeoverOf）；endedAt 后再挂起不再当会话的单
      if (task.sessionHeld) task.sessionHeld = { ...task.sessionHeld, endedAt: task.sessionHeld.endedAt || task.requeuedAt, resumedRound: task.roundStartedAt }
      task.resumeCount = (task.resumeCount || 0) + 1
      task.result = null
      task.owner = null
      task.parkedAt = null
      task.parkedRemindedRound = 0
      persist(task)
      return task
    },
    // 让 /lark/health 计数不再单调增长。返回被删除的 id 列表。
    // 注意：清 failed 会让 bug 表对应记录（若仍待处理）在 poller 下一轮被当新任务重投，
    // 等于变相自动重试，故 failed 默认保留、交由人工 retry/clear 处置。
    pruneTerminal({ olderThanMs = 0, statuses = ['done'], keep = () => false } = {}) {
      const cutoff = Date.now() - olderThanMs
      const removed = []
      for (const task of [...tasks.values()]) {
        // 11-02 复核：还欠一轮重跑的（rerunAfterDone，结论回执没送达前标记一直在）不清，否则并入的后续随任务一起丢。
        if (!statuses.includes(task.status) || keep(task) || task.rerunAfterDone === true) continue
        const ts = new Date(task.updatedAt || task.createdAt).getTime()
        if (Number.isFinite(ts) && ts > cutoff) continue
        tasks.delete(task.id)
        removeFile(task.id)
        removed.push(task.id)
      }
      return removed
    },
    // 领取：置 running、盖 claimedAt 作租约；先回收租约过期的孤儿 running 任务（worker 崩溃 / 被杀后任务不会永卡 running）。
    // 两条领取路（--once 领最早的一条 / 并行调度器按 id 领）过同一个 claimable：可领取态、没被延后分类、需求车道放行。
    claimNext() {
      reclaimOrphans()
      const pending = [...tasks.values()].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).find(claimable)
      return pending ? markClaimed(pending) : null
    },
    // 已被并发领走 / 状态已变 / 同需求前面那单还没收口 → 返回 null，调用方跳过。
    claimById(id) {
      reclaimOrphans()
      const task = tasks.get(id)
      return task && claimable(task) ? markClaimed(task) : null
    },
    // 健康检查用（lib/lark-task-store-stats）
    stats() {
      return taskStoreStats({ tasks: tasks.values(), leaseMs, isOrphan, leaseAtOf })
    },
  }
}
