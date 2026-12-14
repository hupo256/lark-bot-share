/**
 * Lark Gateway 的 HTTP 路由分发：createRequestHandler({config,store,consumer,port}) 返回 server 回调。
 * 覆盖 health / tasks 列表 / next / claim / release / retry / prune / 投递 / status 回写，并统一做写操作鉴权。
 */

import { configTitleFor, gatewaySecret } from './lark-config.mjs'
import { normalizeAiExecutor, readJsonBody, sendJson } from './lark-http.mjs'
import { classifyCommandType, summarize } from './lark-message.mjs'
import { staleFixText, versionNotices, versionWarnings, readWorkerHeartbeat, workerDraining } from './lark-runtime-version.mjs'
import { larkRuntimeDir } from './lark-repo.mjs'
import { larkReportOutboxDir } from './lark-paths.mjs'
import { readReportOutboxStatus, reportOutboxCheck } from './lark-report-outbox.mjs'
import { downloadAttachments, downloadBugScreenshots } from './lark-cli.mjs'
import { resolveGatewayAiExecutor } from './lark-ai-executor-select.mjs'
import { deliveryChatIdFor, handleStatusUpdate, sendQueuedReceipt } from './lark-status.mjs'
import { handleIntakeResolution } from './lark-routes-intake.mjs'
import { PRINCIPAL_ROUTE, handlePrincipalAction } from './lark-routes-principal.mjs'
import { closeFromCli } from './lark-close-say.mjs'
import { registerSessionWait } from './lark-session-wait.mjs'
import { sendResumedAskerNotice } from './lark-group-exit.mjs'
import { enqueuedChatIdFor } from './lark-outbound-routes.mjs'
import { clampWaitMs } from './lark-work-signal.mjs'
import { isScopeApprovalCommand } from './lark-scope-contract.mjs'
import { deriveContract } from './lark-task-contract.mjs'
import { isInFlight } from './lark-task-status.mjs'
import { BUG_TABLE_SOURCE, isBugTableTask } from './lark-task-kind.mjs'

// 附件的下载键：文件附件用 fileKey、图片用 imageKey（与 lark-cli downloadAttachments 同口径）。

// bug 表有人把某人从负责RD 去掉后 poller 续跑 / 重开（lib/lark-bug-record-watch）：记在任务上，这一轮挂起时不再把他加回去、不再 @ 他
//（lib/lark-bug-waiting-note；aven 11-24 BUG-8378：有人去掉了 Lena，bot 重开后又把她加回去、又发了一遍待确认文档）。
const rememberRemovedAssignees = ({ store, task, body }) => {
  if (!Array.isArray(body?.removedAssignees) || !isBugTableTask(task)) return
  task.bugRemovedAssignees = [...new Set([...(task.bugRemovedAssignees || []), ...body.removedAssignees.filter((id) => String(id).startsWith('ou_'))])]
  store.upsert(task)
}
export const attachmentResourceKey = (attachment) => (attachment?.type === 'file' ? attachment.fileKey : attachment?.imageKey) || null
// 上次下载失败、还没拿到本地文件的附件（有下载键、无 localPath、记了 downloadError）：人工 retry 时重下这些。
export const failedAttachmentsOf = (task) => (task?.attachments || []).filter((a) => attachmentResourceKey(a) && !a.localPath && a.downloadError)
// 人工 retry 重下后按下载键回填：重下到的覆盖原条目，其余原样保留。
export const mergeRedownloadedAttachments = (attachments = [], redownloaded = []) => {
  const byKey = new Map(redownloaded.map((a) => [attachmentResourceKey(a), a]))
  return attachments.map((a) => byKey.get(attachmentResourceKey(a)) || a)
}

// onStatus：worker 回写任务状态成功后的回调（{ id, status, task }，不等它、异常吞掉）；网关用它在分身判完时当场挑代答（lib/lark-twin-watch）。
export const createRequestHandler = ({ config, store, consumer, port, runtimeVersion, workSignal = null, latencyPath = null, onStatus = null }) =>
  async function handleRequest(req, res) {
    const url = new URL(req.url, `http://127.0.0.1:${port}`)
    const { pathname } = url

    // 发回执卡前按项目号改投项目群：入队时若 bot 未进群，chatId 冻结成了私聊/通知群；此刻项目群可解析
    // 就改投并回写（持久化后本任务后续所有卡都用改投后的 id）。未命中群则语义不变、仍用原 chatId。
    // 只对 bug 表来源（没有来源群）生效：Lark 消息发起的任务（私信 / 群里 @bot）一律留在原会话（deliveryChatIdFor，与状态回写同一口径），
    // 答案不能因为正文带了别的 PR 号进项目群（11-02 豁免私信，11-03 R4 群里发起的也不改投）。
    const deliverTo = async (task) => {
      const chatId = await deliveryChatIdFor({ task })
      if (chatId !== task.chatId) {
        task.chatId = chatId
        store.upsert(task)
      }
      return chatId
    }

    try {
      // 写操作鉴权：所有 POST 必须带匹配的 x-lark-gateway-secret。
      // 密钥缺失不再短路放行——gateway 启动时已断言必须有密钥（见 lark-gateway.mjs），
      // 这里若还保留 `gatewaySecret &&` 就等于给「配置被清空」留一条静默敞开的路。
      if (req.method === 'POST' && req.headers['x-lark-gateway-secret'] !== gatewaySecret) {
        return sendJson(res, 401, { ok: false, error: 'unauthorized' })
      }
      // /lark/tasks 列表也要鉴权：它返回全部任务的正文、附件本地路径、AI 结论与内部分支名，
      // 属于业务内容而非运行指标（health 才是可匿名探活的那个）。本机任一进程都能 curl 到，
      // 不鉴权等于把群里的工单内容对本机所有程序敞开。三个客户端（worker/poller/CLI）都已带密钥。
      if (req.method === 'GET' && pathname === '/lark/tasks' && req.headers['x-lark-gateway-secret'] !== gatewaySecret) {
        return sendJson(res, 401, { ok: false, error: 'unauthorized' })
      }
      if (req.method === 'GET' && pathname === '/lark/health') {
        const consumerObs = consumer.observe()
        // 事件静默是**诊断信号，不是存活判据**：群里夜间本就没消息，隔夜必然静默 >30min，
        // 若让它参与 ok 就会每天早上误报 503（实测 consumer alive、restarts=0 仍报不健康），
        // 把 `lark-bot start` 的健康门白等到超时、外部探活误重启。故 ok 只看长连接是否活着，
        // eventStale 仅作为 warnings 暴露给人看。
        const staleMs = Number(process.env.LARK_EVENT_STALE_MS || 30 * 60 * 1000)
        const eventStale = consumerObs.lastEventAt != null && Date.now() - consumerObs.lastEventAt > staleMs
        const stats = store.stats()
        const warnings = []
        if (eventStale) warnings.push(`已 ${Math.round((Date.now() - consumerObs.lastEventAt) / 60000)}min 无事件（夜间空闲属正常，持续整个工作日则需排查长连接）`)
        if (stats.counts?.failed) warnings.push(`${stats.counts.failed} 个 failed 任务待人工处置（lark-bot failed 查看）`)
        if (stats.counts?.intake_failed) warnings.push(`${stats.counts.intake_failed} 条 @负责人消息意图分类失败（未触发代码执行）`)
        // 中间态不出现在任何终态列表里，不在这儿点名就只能靠翻日志发现。回写重试有 1h 上限，
        // 到上限后任务**仍停在这个中间态**（见 lark-bugtable-writeback：不落 done，否则不一致会被 prune 抹掉），
        // 故这里把「还在重试」与「已放弃、等人改表格」分开报，后者是需要人动手的。
        if (stats.counts?.done_pending_writeback) {
          const gaveUp = store.list().filter((task) => task.status === 'done_pending_writeback' && task.writebackGaveUp).length
          warnings.push(
            `${stats.counts.done_pending_writeback} 个任务已完成但 bug 表状态回写挂起${gaveUp ? `，其中 ${gaveUp} 个已停止重试、需人工改表格` : '，正在重试'}`,
          )
        }
        const receiptPending = store.list().filter((task) => task.pendingReceipt)
        if (receiptPending.length) {
          const gaveUp = receiptPending.filter((task) => task.pendingReceipt.gaveUp).length
          warnings.push(
            `${receiptPending.length} 个任务回执尚未送达${gaveUp ? `，其中 ${gaveUp} 个已停止重试、需人工检查 Lark 发送能力` : '，正在重试'}`,
          )
        }
        if (stats.deadLetters) warnings.push(`${stats.deadLetters} 个死信任务`)
        // 运行版本漂移：常驻进程跑着旧代码时，本进程的一切行为都按旧版走，外部无从发现（见 lark-runtime-version）。
        // 不参与 ok 判定（同 eventStale：会让 `lark-bot start` 的健康门白等超时），但必须在 warnings + 字段里显形。
        const version = runtimeVersion?.observe() || null
        // worker 版本代报：两个 launchd label 独立，只重启 gateway 时 worker 会静默留在旧代码上。
        const worker = readWorkerHeartbeat({ runtimeDir: larkRuntimeDir, expectedCodeHash: version?.diskCodeHash, expectedCodeBasis: version?.codeBasis })
        // worker 排空中会自己 restart：gateway 的版本提示跟着改口，不再写「需 lark-bot restart」。
        warnings.push(...versionWarnings(version, { draining: workerDraining(worker) }))
        if (!worker) warnings.push('未见 worker 版本心跳（worker 未启动，或仍是不写心跳的旧版本）')
        else if (worker.heartbeatStale) warnings.push(`worker 心跳已停 ${Math.round(worker.heartbeatAgeMs / 60000)}min（pid ${worker.pid} 可能已死）`)
        else if (worker.codeStale) {
          warnings.push(`worker 跑的是旧代码（${worker.codeHash}，${version?.codeBasis === 'commit' ? '已提交' : '磁盘'} ${version?.diskCodeHash}）：${worker.draining ? '已在排空，在飞任务跑完、自检绿会自动 restart' : staleFixText(version)}`)
        } else if (worker.codeBasisMismatch) {
          warnings.push('worker 和 gateway 的版本指纹口径不一样（有一边启动时读不到 git，回落成了磁盘内容哈希），没法比谁新谁旧；一直这样就 `lark-bot restart`')
        }
        if (worker && !worker.readiness?.ok) warnings.push('worker 尚未完成 AI executor/model 就绪检查，不能确认新任务可执行')
        // worker 报给网关没送到、落盘待补报的结论（lib/lark-report-outbox）：一直没送到 / 被隔离进 warnings，刚落盘的只提示。
        const reportOutbox = readReportOutboxStatus({ dir: larkReportOutboxDir })
        const outboxCheck = reportOutboxCheck(reportOutbox)
        if (outboxCheck?.level === 'warn') warnings.push(outboxCheck.text)
        return sendJson(res, consumerObs.alive ? 200 : 503, {
          ok: consumerObs.alive,
          consumer: consumerObs.alive,
          consumerDetail: consumerObs,
          eventStale,
          version,
          worker,
          // 运行目录有没提交的改动 / 进程启动时带着没提交的改动：只提示，不算异常（不进 warnings）。
          notices: [...versionNotices(version), ...(outboxCheck?.level === 'info' ? [outboxCheck.text] : [])],
          reportOutbox: reportOutbox ? { pending: reportOutbox.pending.length, quarantined: reportOutbox.quarantined.length } : null,
          pendingReceipts: {
            total: receiptPending.length,
            gaveUp: receiptPending.filter((task) => task.pendingReceipt.gaveUp).length,
          },
          warnings,
          ...stats,
        })
      }
      if (req.method === 'GET' && pathname === '/lark/tasks') {
        return sendJson(res, 200, { tasks: store.list() })
      }
      // worker 长轮询「有活了」（lib/lark-work-signal）：since 是 worker 上次见过的序号，有新序号或超时就返回 { seq, woke }。鉴权同列表。
      if (req.method === 'GET' && pathname === '/lark/work/wait' && workSignal) {
        if (req.headers['x-lark-gateway-secret'] !== gatewaySecret) return sendJson(res, 401, { ok: false, error: 'unauthorized' })
        const out = await workSignal.wait({
          since: url.searchParams.get('since'),
          timeoutMs: clampWaitMs(url.searchParams.get('timeoutMs')),
          onCancel: (cancel) => res.on?.('close', cancel),
        })
        if (!res.writableEnded && !res.destroyed) sendJson(res, 200, out)
        return
      }
      // 按 id 取一条（鉴权同列表）：worker 的取消监控每秒调一次，不能再拉全量 dump 再 find。
      const getMatch = pathname.match(/^\/lark\/tasks\/([^/]+)$/)
      if (req.method === 'GET' && getMatch) {
        if (req.headers['x-lark-gateway-secret'] !== gatewaySecret) return sendJson(res, 401, { ok: false, error: 'unauthorized' })
        const task = store.get(decodeURIComponent(getMatch[1]))
        return task ? sendJson(res, 200, { task }) : sendJson(res, 404, { ok: false, error: 'task not found' })
      }
      // 续租：worker 在跑时每 leaseMs/3 调一次；epoch 不符 409（本次执行已被作废，worker 据此停心跳）。
      const heartbeatMatch = pathname.match(/^\/lark\/tasks\/([^/]+)\/heartbeat$/)
      if (req.method === 'POST' && heartbeatMatch) {
        const body = await readJsonBody(req, res)
        if (!body) return
        const outcome = store.touchLease(decodeURIComponent(heartbeatMatch[1]), body.epoch)
        return sendJson(res, outcome.ok ? 200 : outcome.code || 409, outcome)
      }
      // 终端结单（lark-bot close）：与群里回复卡片「结单」同一个 store 方法。带了一句（say）就回在原消息下；没带而群里还欠着提问人结论的，
      // 返回里带 owes + hint（lib/lark-close-say.mjs，aven 11-28：会话接手结单后群里没人告诉提问人）。
      const closeMatch = pathname.match(/^\/lark\/tasks\/([^/]+)\/close$/)
      if (req.method === 'POST' && closeMatch) {
        const body = await readJsonBody(req, res)
        if (!body) return
        const out = await closeFromCli({ config, store, id: decodeURIComponent(closeMatch[1]), body })
        return sendJson(res, out.status, out.body)
      }
      // 终端续跑（lark-bot resume）：挂起 / 阻塞任务补料后复用原任务重跑，并补发「已重新入队」卡片。
      const resumeMatch = pathname.match(/^\/lark\/tasks\/([^/]+)\/resume$/)
      if (req.method === 'POST' && resumeMatch) {
        const body = await readJsonBody(req, res)
        if (!body) return
        // 补料整句是「确认扩大范围」（可带文件路径）才算批准（固定命令，lark-scope-contract isScopeApprovalCommand）。
        const task = store.resumeWithSupplement({
          id: decodeURIComponent(resumeMatch[1]),
          supplementText: body.supplementText || '',
          operator: body.operator || 'cli',
          scopeApproved: isScopeApprovalCommand(body.supplementText),
        })
        if (!task) return sendJson(res, 409, { ok: false, error: 'task not found, not parked, or no supplement given' })
        rememberRemovedAssignees({ store, task, body })
        await deliverTo(task)
        await sendResumedAskerNotice({ config, store, task: store.get(task.id) || task })
        await sendQueuedReceipt({ config, store, task, logPrefix: 'resume receipt', idempotencyKey: `${task.id}-e${task.epoch}-resume` })
        return sendJson(res, 200, { ok: true, task })
      }
      if (req.method === 'POST' && pathname === '/lark/tasks/next') {
        return sendJson(res, 200, { task: store.claimNext() })
      }
      // @负责人消息的前置分类回写。只有 bug / 明确需求才正式排队和发领取卡；ignore / 分类失败均静默。
      const intakeMatch = pathname.match(/^\/lark\/tasks\/([^/]+)\/intake$/)
      if (req.method === 'POST' && intakeMatch) {
        const body = await readJsonBody(req, res)
        if (!body) return
        // 怎么落、群里 / 负责人该说什么，全在 lib/lark-routes-intake.mjs（11-01 对话层）。
        const out = await handleIntakeResolution({ config, store, id: decodeURIComponent(intakeMatch[1]), body, deliverTo, latencyPath })
        return sendJson(res, out.status, out.body)
      }
      // QA 验退：同一 bug record_id 开启新一轮修复。保留上一轮执行历史、epoch 换代并补发领取卡；
      // 活动态的重复请求按幂等成功处理，避免 poller 读写并发导致整轮报错。
      const reopenMatch = pathname.match(/^\/lark\/tasks\/([^/]+)\/reopen$/)
      if (req.method === 'POST' && reopenMatch) {
        const id = decodeURIComponent(reopenMatch[1])
        const existing = store.get(id)
        if (!existing || !isBugTableTask(existing)) {
          return sendJson(res, 404, { ok: false, error: 'bug table task not found' })
        }
        if (isInFlight(existing.status)) {
          return sendJson(res, 200, { ok: true, reopened: false, task: existing })
        }

        const body = await readJsonBody(req, res)
        if (!body) return
        // 验退时 QA 常补新截图：先下载再重开，重开后同步挂上（中间没有 await，worker 领不到没截图的那一刻）。
        const screenshots = await downloadBugScreenshots({ project: body.project || existing.project, recordId: body.recordId || id, bug: config.bugTable, screenshots: body.screenshots || [] })
        const task = store.reopenFromQaReturn({
          id,
          text: body.text,
          summary: summarize(body.text),
          project: body.project || existing.project || null, // 正文没带项目号沿用原任务的（11-02 补测发现：原来清成 null，验退后改走临时 hotfix worktree）
          recordId: body.recordId || id,
          chatId: body.chatId || existing.chatId,
          aiExecutor: resolveGatewayAiExecutor({ requestedExecutor: normalizeAiExecutor(body.aiExecutor), config }),
          commandType: body.commandType || 'fix',
          operator: body.operator || existing.operator,
          // record_changed：不是 QA 验退，是挂起 / 转走 / 失败的单表里有人更新了（lib/lark-bug-record-watch），正文的轮次说明换一句
          // wave_red：发版前自测查到这单代码没改对，带着证据续修（lib/lark-wave-deps，aven 11-26）
          reason: ['record_changed', 'wave_red'].includes(body.reopenReason) ? body.reopenReason : 'qa_return',
        })
        if (!task) {
          return sendJson(res, 409, { ok: false, error: `task status ${existing.status} is not reopenable` })
        }
        if (screenshots.length) {
          task.attachments = [...(task.attachments || []).filter((item) => item.source !== 'bugtable'), ...screenshots]
          store.upsert(task)
        }
        rememberRemovedAssignees({ store, task, body })
        await deliverTo(task)
        await sendQueuedReceipt({
          config,
          store,
          task,
          logPrefix: body.reopenReason === 'record_changed' ? 'record-changed reopen receipt' : 'QA return receipt',
          idempotencyKey: `${task.id}-e${task.epoch}-${body.reopenReason === 'record_changed' ? 'reopen' : 'qa-return'}`,
        })
        return sendJson(res, 200, { ok: true, reopened: true, task })
      }
      // 人工重触发：把 failed/blocked 任务重置为 queued，worker 下一轮重跑，并补发「已重新入队」卡片。
      const retryMatch = pathname.match(/^\/lark\/tasks\/([^/]+)\/retry$/)
      if (req.method === 'POST' && retryMatch) {
        const outcome = store.retry(decodeURIComponent(retryMatch[1]))
        // retry 返回 task（成功）或 { task:null, reason }（达上限）或 null（不存在/非 failed·blocked）
        const task = outcome && 'task' in outcome ? outcome.task : outcome
        if (!task) {
          const reason = outcome?.reason || 'task not found or not retryable (must be failed/blocked/superseded/intake_failed)'
          return sendJson(res, 404, { ok: false, error: reason })
        }
        // 上次因下载 bug 失败的附件，retry 时用 task.messageId 重下一次；修了下载链路后 retry 才能真正恢复视觉任务。
        // 10-24（livesite）：按附件的下载键过滤和回填（文件用 fileKey、图片用 imageKey，与 downloadAttachments 同口径）。原先只认 imageKey，
        // 文件附件（对接文档 / 日志）下载失败后人工 retry 永远不重下。
        const failedAttachments = failedAttachmentsOf(task)
        if (failedAttachments.length && task.messageId) {
          const redownloaded = await downloadAttachments({
            project: task.project || config.project,
            messageId: task.messageId,
            attachments: failedAttachments,
          })
          task.attachments = mergeRedownloadedAttachments(task.attachments, redownloaded)
          store.upsert(task)
        }
        await deliverTo(task)
        // 放回待分类的（原 intake_failed）没进执行队列，不发「已排队」回执，分类完按结果回。
        if (task.status !== 'received') await sendQueuedReceipt({
          config,
          store,
          task,
          logPrefix: 'retry receipt',
          idempotencyKey: `${task.id}-retry-${task.retryCount}`,
        })
        return sendJson(res, 200, { task })
      }
      // 陈旧终态清理：默认清 done（failed 需显式传 statuses，见 store 注释里的自动重投风险）。
      if (req.method === 'POST' && pathname === '/lark/tasks/prune') {
        const body = await readJsonBody(req, res)
        if (!body) return
        const olderThanMs = Math.max(0, Number(body.olderThanHours ?? 0)) * 3600000
        const statuses = Array.isArray(body.statuses) && body.statuses.length ? body.statuses : ['done']
        const removed = store.pruneTerminal({ olderThanMs, statuses })
        return sendJson(res, 200, { ok: true, removed })
      }
      // 并行调度器按 id 原子领取：cwd 相同的任务串行、不同 worktree 并行，worker 侧决策哪个可领
      const claimMatch = pathname.match(/^\/lark\/tasks\/([^/]+)\/claim$/)
      if (req.method === 'POST' && claimMatch) {
        return sendJson(res, 200, { task: store.claimById(decodeURIComponent(claimMatch[1])) })
      }
      // worker 优雅退出释放租约：把它在跑的 running 任务交还队列（queued, epoch++），重启后的 worker 立刻重领。
      // 静默处理（不发卡片）——这是运维态的进程交接，对群里无意义；非 running 则 404。
      const releaseMatch = pathname.match(/^\/lark\/tasks\/([^/]+)\/release$/)
      if (req.method === 'POST' && releaseMatch) {
        const task = store.releaseRunning(decodeURIComponent(releaseMatch[1]))
        if (!task) return sendJson(res, 404, { ok: false, error: 'task not found or not running' })
        return sendJson(res, 200, { ok: true, task })
      }
      // 负责人私信会话自己动手的口子（scripts/lark-dm.mjs：放行 / 结掉草稿、看 / 结单、改 bug 状态）：核 asTask 那张单才动，lib/lark-routes-principal。
      const principalMatch = pathname.match(PRINCIPAL_ROUTE)
      if (req.method === 'POST' && principalMatch) {
        const body = await readJsonBody(req, res)
        if (!body) return
        const out = await handlePrincipalAction({ config, store, action: principalMatch[1], body })
        return sendJson(res, out.status, out.body)
      }
      // 会话手发对接文档 / 联调阻塞后登记在等谁（lark-bot wait，lib/lark-session-wait）：建一张只给挂起催办用的单，同一条消息不重复建。
      if (req.method === 'POST' && pathname === '/lark/waits') {
        const body = await readJsonBody(req, res)
        if (!body) return
        // internal：bot 自己的 worker 进程登记（需求发版前自测碰上环境挂了，lib/lark-env-down-post raiseWaveEnvDown）——过了网关密钥这一关才到这里
        const out = await registerSessionWait({ config, store, body, internal: body?.internal === true })
        return sendJson(res, out.status, out.body)
      }
      if (req.method === 'POST' && pathname === '/lark/tasks') {
        const body = await readJsonBody(req, res)
        if (!body) return
        const id = body.id || body.recordId || body.messageId
        if (!id) return sendJson(res, 400, { ok: false, error: 'missing id' })
        if (store.has(id)) return sendJson(res, 200, { task: store.get(id) })
        // bug 表「问题截图」：poller 只传 file_token，这里先下载再入队，任务一出现就带着本地截图。
        const screenshots = isBugTableTask(body) || !body.source
          ? await downloadBugScreenshots({ project: body.project || null, recordId: body.recordId || id, bug: config.bugTable, screenshots: body.screenshots || [] })
          : []
        if (store.has(id)) return sendJson(res, 200, { task: store.get(id) })
        const task = store.upsert({
          id,
          source: body.source || BUG_TABLE_SOURCE,
          // 没给会话落哪问去向表（enqueuedChatIdFor）：bugTable.chatId > allowedChatIds 第一个群
          chatId: enqueuedChatIdFor(config, body.chatId),
          recordId: body.recordId,
          // 无 project 一律走 adhoc 临时 hotfix worktree（与 ingest 的 project||null 口径统一）。
          project: body.project || null,
          // body.commandType 来自 poller 的 readBugCommandType（现为显式前缀 only），有值即权威口径；
          // 无值时按正文分类并记录来源，供 worker/回写/卡片据 source 决定是否可写回完成态。
          ...(() => {
            const { type, source } = body.commandType
              ? { type: body.commandType, source: 'explicit' }
              : classifyCommandType(body.text)
            return { commandType: type, commandTypeSource: source }
          })(),
          operator: body.operator || null,
          projectTitle: configTitleFor(body.project, config),
          text: body.text || '',
          summary: summarize(body.text),
          attachments: [...(body.attachments || []), ...screenshots],
          aiExecutor: resolveGatewayAiExecutor({ requestedExecutor: normalizeAiExecutor(body.aiExecutor), config }),
          status: 'queued',
          createdAt: new Date().toISOString(),
          // 系统建的改码单（发版前自测查到代码没改对、找不到原 bug 任务时开的修复单，lib/lark-wave-deps，aven 11-26）：
          // 契约直接定成改码（不过分类器），落在负责人私信
          ...(body.source === 'system' && body.intake?.classification ? { intake: body.intake, chatType: 'p2p', addressedToBot: true, fromPrincipal: true } : {}),
        })
        if (task.source === 'system' && task.intake?.classification && !task.contract) {
          task.contract = deriveContract(task)
          store.upsert(task)
        }
        await deliverTo(task)
        await sendQueuedReceipt({ config, store, task })
        return sendJson(res, 200, { task })
      }
      const statusMatch = pathname.match(/^\/lark\/tasks\/([^/]+)\/status$/)
      if (req.method === 'POST' && statusMatch) {
        const body = await readJsonBody(req, res)
        if (!body) return
        const outcome = await handleStatusUpdate({
          config,
          store,
          id: decodeURIComponent(statusMatch[1]),
          status: body.status,
          result: body.result,
          aiExecutor: body.aiExecutor,
          epoch: body.epoch,
          owner: body.owner,
          branch: body.branch,
          noChangeReason: body.noChangeReason,
          scopeRequest: body.scopeRequest,
          outcome: body.outcome,
          latencyPath,
        })
        if (outcome.ok && onStatus) {
          const id = decodeURIComponent(statusMatch[1])
          Promise.resolve().then(() => onStatus({ id, status: body.status, task: store.get(id) })).catch((error) => console.warn(`[lark-gateway] ${id} 状态回调异常（忽略）：${String(error?.message || error).slice(0, 160)}`))
        }
        return sendJson(res, outcome.ok ? 200 : (outcome.code || 404), outcome)
      }
      const receiptRetryMatch = pathname.match(/^\/lark\/tasks\/([^/]+)\/receipt\/retry$/)
      if (req.method === 'POST' && receiptRetryMatch) {
        const task = store.retryReceipt(decodeURIComponent(receiptRetryMatch[1]))
        return sendJson(res, task ? 200 : 409, task
          ? { ok: true, task }
          : { ok: false, error: 'task has no pending receipt' })
      }
      return sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: error.message })
    }
  }
