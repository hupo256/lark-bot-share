#!/usr/bin/env node

/**
 * Lark Bot Gateway（本地专用）。事件源用 `lark-cli event consume` 长连接，对外暴露与 worker/poller
 * 约定的本地 HTTP 契约（/lark/health、/lark/tasks[/next|/:id/claim|/:id/release|/:id/retry|/prune|/:id/status]）。
 *
 * 本文件只做「装配 + 生命周期」：装载配置、建 store/consumer、挂 HTTP 路由（lib/lark-routes）、
 * 起定时器（prune / 回写重试）与优雅退出。各职责已拆到 lib/lark-*：
 *   · lark-message   信封归一 + 白名单/@bot 判定（纯，可单测）
 *   · lark-cli       lark-cli 子进程 + 发消息/附件/群名缓存/引用消息
 *   · lark-task-store 文件队列 + 租约回收
 *   · lark-consumer  长连接自愈消费   · lark-ingest 事件摄入
 *   · lark-bugtable-writeback bug 表回写   · lark-status 状态回写处理
 *   · lark-routes    HTTP 路由分发   · lark-http body/响应工具
 *
 * 硬规则来源：本仓 docs/README.md；主动通知规则原在 docs_tdd@165b070 common/rules/lark-active-notification.md（已冻结，未随拆仓复制）。
 */

import { createServer } from 'node:http'
import { join } from 'node:path'
import { assertConfigOrExit, gatewaySecret, loadConfig } from './lib/lark-config.mjs'
import { sendPrincipalNote } from './lib/lark-group-exit.mjs'
import { hardenRuntimeFiles, larkRuntimeDir, larkTasksDir } from './lib/lark-repo.mjs'
import { normalizeAiExecutor } from './lib/lark-http.mjs'
import { createTaskStore } from './lib/lark-task-store.mjs'
import { startConsumer } from './lib/lark-consumer.mjs'
import { ingestIdle, ingestLarkEvent } from './lib/lark-ingest.mjs'
import { isBugtableTombstone } from './lib/lark-bugtable-parse.mjs'
import { PRUNABLE_STATUSES } from './lib/lark-task-status.mjs'
import { retryPendingWriteback } from './lib/lark-bugtable-writeback.mjs'
import { retryPendingReceipts } from './lib/lark-status.mjs'
import { remindParkedTasks } from './lib/lark-parked-reminder.mjs'
import { closeCompletedElsewhere } from './lib/lark-parked-elsewhere.mjs'
import { resumeOrphanedHolds } from './lib/lark-session-claim-orphans.mjs'
import { fireDueReminders } from './lib/lark-timed-remind.mjs'
import { startLogRotation } from './lib/lark-log-rotate.mjs'
import { createMirrorSweeper, FRONT_SHADOW_KEEP_DAYS, RUNTIME_LEDGER_KEEP_DAYS, RUNTIME_LOG_KEEP_DAYS, sweepAttachments, sweepFilesByMtime, sweepJsonlByAt, sweepWaveResults, TWIN_INPUTS_KEEP_DAYS, TWIN_SHADOW_KEEP_DAYS, WAVE_KEEP_DAYS } from './lib/lark-retention.mjs'
import { larkAttachmentsRoot, larkCheckLedgerPath, larkDeployWatchDir, larkFrontShadowPath, larkIncidentsPath, larkLatencyPath, larkSelfFixDir, larkShipCliDir, larkShipE2ePath, larkTwinInputsPath, larkTwinShadowPath, larkWaveDir } from './lib/lark-paths.mjs'
import { installLogTimestamps } from './lib/lark-log-time.mjs'
import { createRequestHandler } from './lib/lark-routes.mjs'
import { appendShipE2eOnStatus } from './lib/lark-ship-e2e.mjs'
import { createWorkSignal } from './lib/lark-work-signal.mjs'
import { createRuntimeVersion } from './lib/lark-runtime-version.mjs'
import { startKeepAwake } from './lib/lark-keep-awake.mjs'
import { readLastAliveAt, RESTART_FIRST_TICK_MS, startWakeCatchup } from './lib/lark-wake-catchup.mjs'
import { mirrorCatchupHooks, mirrorDir, mirrorEventCount } from './lib/lark-msg-mirror.mjs'
import { closeStaleOnline, noteLinkDown, noteLinkUp } from './lib/lark-msg-mirror-coverage.mjs'
import { createMirrorBackfill, withBackfillOnGap } from './lib/lark-msg-mirror-backfill.mjs'
import { handleBotAddedEvent, startProjectChatSync } from './lib/lark-project-chat-sync.mjs'
import { buildMissingRosters } from './lib/lark-project-roster.mjs'
import { ACK_SWEEP_EVERY_MS, sweepPendingAcks } from './lib/lark-intake-ack.mjs'
import { deliverOverdueObligations, deliverUnansweredAddressed } from './lib/lark-obligation-patrol.mjs'
import { expireSuspectedAndNotify, startDailyDigest } from './lib/lark-daily-digest.mjs'
import { startDailyReport } from './lib/lark-daily-schedule.mjs'
import { startChatRetention } from './lib/lark-chat-retention.mjs'
import { startForwardedMailProxy } from './lib/lark-forwarded-mail-proxy.mjs'
import { startMailRelay } from './lib/lark-mail-relay.mjs'
import { startGatewayDeployWatch } from './lib/lark-deploy-watch.mjs'
import { startDutyFollow } from './lib/lark-duty-online.mjs'
import { startQaRunWatch } from './lib/lark-qa-run.mjs'
import { startTwinDmPoll } from './lib/lark-twin-dm.mjs'
import { clearSettledTwinDms } from './lib/lark-twin-dm-clear.mjs'
import { startTwinWatch } from './lib/lark-twin-watch.mjs'
import { TWIN_COMMAND_TYPE } from './lib/lark-twin-shadow-state.mjs'
import { landSaidPromise } from './lib/lark-said-promise-flow.mjs'
import { GATEWAY_HOST, defaultGatewayPort, defaultTaskLeaseMs } from './lib/lark-constants.mjs'

// 任务领取租约：worker 领走后置 running；超过此时长仍 running 视为孤儿，下次 claim 时自动重入队。
// 必须 > worker 的 AI 执行超时（默认 30min），避免误回收正在跑的长任务。

// 网关告警（死信 / 长连接断）：只私信负责人一句人话，不往群里发卡片（aven 11-02：消息不用卡片）。
const sendAlert = ({ config, text, kind, idempotencyKey }) => sendPrincipalNote({ config, text, kind, idempotencyKey })

export async function runLarkGateway({ configPath, port = defaultGatewayPort }) {
  installLogTimestamps() // gateway.log 每行带本地时间（lib/lark-log-time，LARK_LOG_TIMESTAMPS=0 关）
  // 版本快照必须在最前面拍：它代表「本进程 import 进内存的那一版源码」，晚于任何磁盘改动就失去意义。
  const runtimeVersion = await createRuntimeVersion({ configPath })
  const loadedConfig = loadConfig(configPath, 'gateway config')
  const config = { ...loadedConfig, aiExecutor: normalizeAiExecutor(loadedConfig.aiExecutor) }
  // 结构校验前置：字段缺失/类型错会让下游静默跑歪（bugTable 尤甚），缺了直接拒绝启动。
  assertConfigOrExit(config, 'lark-gateway')
  const membershipMode = config.allowedChatIds === 'auto'
  // 本地 API 鉴权是硬前置：没有共享密钥时本机任一进程都能 POST 触发改代码 / commit / prune，
  // 「只绑 127.0.0.1」不构成边界。与 isWhitelisted 同一立场——缺配置就拒绝启动，而不是降级放行。
  if (!gatewaySecret) {
    console.error(
      '[lark-gateway] ✖ 缺少 LARK_GATEWAY_SECRET，拒绝启动。\n' +
        '  写入 0600 的 ~/.config/acme-lark/gateway-secret（launchd-node.sh 与 lark-bot 均从该文件注入）：\n' +
        "  mkdir -p ~/.config/acme-lark && (umask 077 && node -e 'process.stdout.write(require(\"crypto\").randomBytes(32).toString(\"base64url\"))' > ~/.config/acme-lark/gateway-secret)\n" +
        '  然后 `lark-bot restart`（worker/poller 会从同一文件读同一密钥）。',
    )
    process.exit(1)
  }
  // 本机运行时文件权限收紧（配置含 bug 表 appToken/URL；历史文件多为 0644）。
  const tightened = hardenRuntimeFiles([configPath, ...['lark-bot.local.json', 'lark-worker-state.json', 'lark-bugtable-state.json'].map((name) => join(larkRuntimeDir, name))])
  if (tightened.length) console.warn(`[lark-gateway] ⚠ 已收紧运行时文件权限：${tightened.join('、')}`)
  if (!membershipMode && !config.allowedChatIds?.length && !config.allowedOpenIds?.length) {
    console.warn('[lark-gateway] ⚠ 未配置任何白名单（allowedChatIds/allowedOpenIds），将拒绝所有事件（fail-closed）。请填 allowedChatIds:"auto"（bot 所在群）或显式群 id。')
  }
  // 有活了就唤醒长轮询的 worker（GET /lark/work/wait），新消息不再白等 worker 的 5 秒轮询。
  const workSignal = createWorkSignal()
  const store = createTaskStore({
    tasksDir: larkTasksDir,
    leaseMs: defaultTaskLeaseMs,
    onClaimable: () => workSignal.bump(),
    // 孤儿达重投上限转 failed 死信时发一次告警卡：无人值守下这是人工介入的唯一信号
    onDeadLetter: (task) => {
      sendAlert({
        config,
        text: `⛔ 任务「${task.summary || task.id}」${task.deadLetterReason}，已经停止自动重投。查清原因修好后回「继续任务 ${task.id}」或跑 lark-bot retry ${task.id}。`,
        kind: 'dead-letter',
        idempotencyKey: `${task.id}-deadletter`,
      })
    },
  })

  // 本地消息镜像的在线区间（lib/lark-msg-mirror-coverage）：上一个进程没关上的按「上次活着」关；长连接连上 / 断开各记一笔。
  closeStaleOnline({ dir: mirrorDir(), lastAliveAt: readLastAliveAt() })
  // 停机 / 掉线那段后台补（lib/lark-msg-mirror-backfill）：长连接一连上就把镜像里没覆盖的时段补齐，不等有人 @ 了才补。LARK_MIRROR_BACKFILL=0 关。
  const catchupRef = { current: null } // 补拉在下面起，长连接的 onLink 先挂上
  const mirrorBackfill = createMirrorBackfill({ dir: process.env.LARK_MIRROR_BACKFILL === '0' ? null : mirrorDir() })
  const consumer = startConsumer({
    eventKey: 'im.message.receive_v1',
    onLine: (raw) => ingestLarkEvent({ raw, config, store }),
    onLink: (state) => {
      ;(state === 'up' ? noteLinkUp : noteLinkDown)({ dir: mirrorDir() })
      if (state === 'up') mirrorBackfill.schedule()
      // 重启补拉等长连接连上再拉（aven 12-01）：早了补完到连上之间的消息两头都接不到；连上就拉，不等第一个 60 秒 tick。
      if (state === 'up') catchupRef.current?.kick?.()
    },
    onDownAlert: (attempt) =>
      sendAlert({
        config,
        text: `⚠ 飞书消息长连接连续 ${attempt} 次重连都没恢复，这段时间群里 @我可能收不到；看下网络或 lark-cli 登录。恢复后会补拉这段时间的群消息。`,
        kind: 'consumer-down',
        idempotencyKey: `consumer-down-${attempt}`,
      }),
  })

  // 项目群绑定表（aven 2026-11-01）：定时拉 bot 所在群，新入群按群名线索绑定项目号、换群改绑，回群一律按 chat_id。
  const projectChatSync = startProjectChatSync({ config })
  // 项目分工表（aven 12-01 BUG-8370）：绑定了还没读过的项目群各读一次项目管理发的排期 / 调整；之后只在群里来了相关消息时重读（lib/lark-ingest），不轮询。
  buildMissingRosters({ config })
  // 入群事件（11-01 对话层）：进群立刻同步绑定表、私信负责人；后台没订阅该事件时 consumer 自停（maxRestarts），仍靠上面的定时拉。
  const joinConsumer = startConsumer({
    eventKey: 'im.chat.member.bot.added_v1',
    maxRestarts: 5,
    onLine: (raw) => handleBotAddedEvent({ raw, config, sync: () => projectChatSync.tick() }),
    onDownAlert: () => {},
  })

  // 分身旁观任务回写状态（worker 判完一批会回写一次 running）：当场挑阶段 ③ 的代答，不等 5 分钟一轮（twinWatch 在下面才起，这里晚绑定）。
  const twinHook = { takeover: null }
  // 部署复测回写终态：记一行发版端到端（lib/lark-ship-e2e，改完 → 发起 → 合进 → 部署完 → 开测 → 核完；同步读一个登记 + 追加写）
  const onStatus = ({ status, task }) => {
    appendShipE2eOnStatus({ task, status, watchDir: larkDeployWatchDir, path: larkShipE2ePath })
    // 读 aven 亲口说的那句回写 done：许了要等、带事项键的登记在等（lib/lark-said-promise-flow，aven 12-09 E1；自己吞错）
    landSaidPromise({ status, task, config, store })
    return task?.commandType === TWIN_COMMAND_TYPE ? twinHook.takeover?.() : null
  }
  const server = createServer(createRequestHandler({ config, store, consumer, port, runtimeVersion, workSignal, latencyPath: larkLatencyPath, onStatus }))
  server.listen(port, GATEWAY_HOST, () => {
    console.log(`[lark-gateway] listening on http://${GATEWAY_HOST}:${port} for ${config.project}`)
    console.log(`[lark-gateway] whitelist chats=${config.allowedChatIds === 'auto' ? 'auto(bot 所在群)' : ((config.allowedChatIds || []).join(',') || '(none)')} consume=im.message.receive_v1,im.chat.member.bot.added_v1`)
    console.log(`[lark-gateway] code=${runtimeVersion.codeHash} startedAt=${runtimeVersion.startedAt}（health.version 会在运行分支有新提交后报 codeStale；读不到 git 时按磁盘内容）`)
  })

  // 开盖不空闲睡眠（caffeinate -i -w <gateway pid>，LARK_KEEP_AWAKE=0 关）；睡过 / 合过盖 → 开盖后补拉 bot 所在群
  // 睡眠期间的消息送进同一条 ingest（LARK_WAKE_CATCHUP=0 关；应用没有读群消息权限时会放弃并告警一次）。
  // 重启留下的空窗：长连接一连上就补（最迟起来 15 秒）、几个会话并行拉（aven 12-01：原来等第一个 60 秒 tick，空窗里的消息中位 84 秒才送进来）。
  const keepAwake = startKeepAwake()
  const wakeCatchup = process.env.LARK_WAKE_CATCHUP === '0' ? { stop: () => {} } : startWakeCatchup({ config, store, ingest: ingestLarkEvent, deps: withBackfillOnGap(mirrorCatchupHooks(), mirrorBackfill), firstTickMs: RESTART_FIRST_TICK_MS })
  catchupRef.current = wakeCatchup

  // 定期清理陈旧终态任务，防止 /lark/health 计数单调增长（failed 保留待人工 retry/clear）。
  // no_change_needed / done_with_warnings 同属「已了结」终态，一并纳入（否则会永久残留、催办残影）。
  const pruneDoneAfterMs = Number(config.pruneDoneAfterHours ?? 24) * 3600000
  const pruneTimer = setInterval(() => {
    const removed = store.pruneTerminal({
      olderThanMs: pruneDoneAfterMs,
      statuses: PRUNABLE_STATUSES, // 终态里除 failed
      keep: isBugtableTombstone, // 表格仍是待处理的终局 bug 任务留着，否则 poller 当新 bug 重跑
    })
    if (removed.length) console.log(`[lark-gateway] 清理陈旧终态任务 ${removed.length} 条`)
  }, 60 * 60 * 1000)
  pruneTimer.unref?.()

  // 附件保留期清扫：lark-attachments 此前无任何清理会单调膨胀（含任务 prune 后的孤儿图片）。
  // 按目录 mtime TTL 清，每小时一次 + 启动即扫一次，默认保留 7 天（config.attachmentRetentionDays 可调）。
  // 本地消息镜像也挂在这个定时器上清（lib/lark-retention createMirrorSweeper）：文件名日期早于「今天 − 15 天」的删（config.msgMirrorRetentionDays 可调），
  // 每 4 小时最多一次、只在没有在处理的入站事件时、异步逐个会话目录做，有新事件进来就停、下次接着扫；启动时不扫。
  // 前台影子记录（runtime/lark-front-shadow.jsonl）同一个定时器按每行的记录时间留 15 天（lib/lark-retention sweepJsonlByAt；第一行没过期只读几十 KB）。
  // 收口自测按提交存的结果（runtime/lark-wave/<需求>-<环境>/<提交>.json）同一个定时器留 7 天（lib/lark-retention sweepWaveResults）。
  // 自修 / 命令行发版日志 30 天、时延账 / 乌龙台账 90 天、终检检查账 180 天也挂在这里（aven 12-01）；分身判断原样输入 15 天（aven 12-08）。
  const attachmentMaxAgeMs = Number(config.attachmentRetentionDays ?? 7) * 24 * 3600000
  const mirrorSweeper = createMirrorSweeper({ root: mirrorDir(), keepDays: Number(config.msgMirrorRetentionDays ?? 15), isIdle: ingestIdle, eventCount: mirrorEventCount })
  const sweepAttachmentsOnce = () => {
    try {
      const { removed } = sweepAttachments({ attachmentsRoot: larkAttachmentsRoot, maxAgeMs: attachmentMaxAgeMs })
      if (removed) console.log(`[lark-gateway] 清理过期附件目录 ${removed} 个（保留期 ${attachmentMaxAgeMs / 86400000} 天）`)
      const shadow = sweepJsonlByAt({ path: larkFrontShadowPath, keepDays: FRONT_SHADOW_KEEP_DAYS })
      if (shadow.removed) console.log(`[lark-gateway] 清理过期前台影子记录 ${shadow.removed} 条（按记录时间留 ${FRONT_SHADOW_KEEP_DAYS} 天，剩 ${shadow.kept} 条）`)
      // 分身旁观事件（runtime/lark-twin-shadow.jsonl，worker 判断 / gateway 草稿都往里追加）：和观察账一样留 90 天（11-29 复查 F5）。
      const twinShadow = sweepJsonlByAt({ path: larkTwinShadowPath, keepDays: TWIN_SHADOW_KEEP_DAYS })
      if (twinShadow.removed) console.log(`[lark-gateway] 清理过期分身旁观事件 ${twinShadow.removed} 条（按记录时间留 ${TWIN_SHADOW_KEEP_DAYS} 天，剩 ${twinShadow.kept} 条）`)
      const waves = sweepWaveResults({ root: larkWaveDir })
      if (waves.removed) console.log(`[lark-gateway] 清理过期收口自测结果 ${waves.removed} 份（按提交存的，留 ${WAVE_KEEP_DAYS} 天）`)
      // 运行目录小件（aven 12-01）：自修日志、命令行发版日志按文件 mtime 留 30 天；时延账 / 乌龙台账 / 终检检查账按每行 at 清（留多久见 lib/lark-retention）。
      const logs = sweepFilesByMtime({ dir: larkSelfFixDir, keepDays: RUNTIME_LOG_KEEP_DAYS, match: (name) => name.endsWith('.log') }).removed
        + sweepFilesByMtime({ dir: larkShipCliDir, keepDays: RUNTIME_LOG_KEEP_DAYS }).removed
      if (logs) console.log(`[lark-gateway] 清理过期自修 / 发版日志 ${logs} 个（按文件时间留 ${RUNTIME_LOG_KEEP_DAYS} 天）`)
      for (const [name, path, keepDays] of [['时延账', larkLatencyPath, RUNTIME_LEDGER_KEEP_DAYS.latency], ['乌龙台账', larkIncidentsPath, RUNTIME_LEDGER_KEEP_DAYS.incidents], ['终检检查账', larkCheckLedgerPath, RUNTIME_LEDGER_KEEP_DAYS.checkLedger], ['分身判断原样输入', larkTwinInputsPath, TWIN_INPUTS_KEEP_DAYS]]) {
        const swept = sweepJsonlByAt({ path, keepDays })
        if (swept.removed) console.log(`[lark-gateway] 清理过期${name} ${swept.removed} 条（按记录时间留 ${keepDays} 天，剩 ${swept.kept} 条）`)
      }
    } catch (error) {
      console.error(`[lark-gateway] 附件清扫异常：${String(error).slice(0, 120)}`)
    }
  }
  sweepAttachmentsOnce()
  const sweepTimer = setInterval(() => {
    sweepAttachmentsOnce()
    mirrorSweeper.maybeRun().catch((error) => console.error(`[lark-gateway] 消息镜像清理异常：${String(error).slice(0, 120)}`))
  }, 60 * 60 * 1000)
  sweepTimer.unref?.()

  // 孤儿租约回收：worker 只在队列有可领任务时才 claim，仅靠 claim 前回收会让空队列下的孤儿永卡 running
  //（2026-10-05 gateway 重启致 worker release 失败，任务卡了 5 天）。启动即扫一次，之后每 5min 一次。
  store.reclaimOrphans()
  const reclaimTimer = setInterval(() => store.reclaimOrphans(), 5 * 60 * 1000)
  reclaimTimer.unref?.()

  // 分身代回的私聊单结束就清正文（aven 11-28「B」，lib/lark-twin-dm-clear）：启动扫一次（补清已在终态的旧单），之后每 5 分钟一次。
  const clearTwinDms = () => {
    try {
      const out = clearSettledTwinDms({ store })
      if (out.cleared.length || out.obligations) console.log(`[lark-gateway] 清分身代回私聊正文：任务 ${out.cleared.length} 张（附件 ${out.files} 个、审计 ${out.audits} 个、前台记录 ${out.frontRows} 行），回复义务原话 ${out.obligations} 条`)
    } catch (error) {
      console.error(`[lark-gateway] 清分身代回私聊正文异常：${String(error).slice(0, 120)}`)
    }
  }
  clearTwinDms()
  const dmClearTimer = setInterval(clearTwinDms, 5 * 60 * 1000)
  dmClearTimer.unref?.()

  // 回写重试：done_pending_writeback 的 bug 任务每 5min 重试回写，成功即落地 done。
  const writebackTimer = setInterval(() => {
    retryPendingWriteback({ config, store }).catch((error) =>
      console.error(`[lark-gateway] 回写重试异常：${String(error).slice(0, 120)}`),
    )
  }, 5 * 60 * 1000)
  writebackTimer.unref?.()

  // 回执重试：终态/挂起卡发送失败时任务会持久化 pendingReceipt，避免“已 done 但群里无消息”。
  const receiptTimer = setInterval(() => {
    retryPendingReceipts({ config, store }).catch((error) =>
      console.error(`[lark-gateway] 回执重试异常：${String(error).slice(0, 120)}`),
    )
  }, 5 * 60 * 1000)
  receiptTimer.unref?.()

  // 挂起催办：waiting_confirmation / blocked 的任务每 15min 盘一遍，超时未处理按轮次催办。
  // 无此定时器时，挂起任务只有最初那一条回执，被群里讨论刷下去就再无人记得。
  // 同一轮顺带：答应了 4h 没结论的私信负责人一次（回复义务）、群里 @bot 半小时一句没回过的私信一次、疑似 48h 没人认领的自动关（合并私信一条）。
  // 先结掉已在别处做完的挂起改码单（lib/lark-parked-elsewhere：停下后同分支有新提交且发过版），再催——结掉的不再被催。
  const parkedTimer = setInterval(() => {
    closeCompletedElsewhere({ config, store })
      .catch((error) => console.error(`[lark-gateway] 挂起单在别处已完成巡检异常：${String(error).slice(0, 120)}`))
      // 会话没交接就没了：交给它的单由 bot 在同一工作区接着做（lib/lark-session-claim-orphans），在催办之前
      .then(() => resumeOrphanedHolds({ store }))
      .catch((error) => console.error(`[lark-gateway] 会话交接巡检异常：${String(error).slice(0, 120)}`))
      .then(() => remindParkedTasks({ config, store }))
      .catch((error) => console.error(`[lark-gateway] 挂起催办异常：${String(error).slice(0, 120)}`))
    deliverOverdueObligations({ config, store }).catch((error) =>
      console.error(`[lark-gateway] 逾期义务巡检异常：${String(error).slice(0, 120)}`),
    )
    // 群里 @bot 半小时一句没回过的：私信负责人一次（不变量巡检，b4 波 6 E3）。
    deliverUnansweredAddressed({ config, store }).catch((error) =>
      console.error(`[lark-gateway] 未回 @ 巡检异常：${String(error).slice(0, 120)}`),
    )
    expireSuspectedAndNotify({ config, store }).catch((error) =>
      console.error(`[lark-gateway] 疑似过期巡检异常：${String(error).slice(0, 120)}`),
    )
  }, 15 * 60 * 1000)
  parkedTimer.unref?.()

  // 按时提醒（lib/lark-timed-remind，aven 11-24）：每分钟盘一次到点的，启动先跑一次补上停机期间到点的。
  const fireReminders = () => fireDueReminders({ config, store }).catch((error) => console.error(`[lark-gateway] 按时提醒异常：${String(error).slice(0, 120)}`))
  fireReminders()
  const timedRemindTimer = setInterval(fireReminders, 60 * 1000)
  timedRemindTimer.unref?.()

  // 「收到」兜底：挂着 ackPending 的任务到点（45s）还没分类就发固定句；启动先跑一次接上重启前挂着的。
  const sweepAcks = () => sweepPendingAcks({ config, store }).catch((error) => console.error(`[lark-gateway] 收到巡检异常：${String(error).slice(0, 120)}`))
  sweepAcks()
  const ackTimer = setInterval(sweepAcks, ACK_SWEEP_EVERY_MS)
  ackTimer.unref?.()

  // 每天「等你决定的 n 条」（疑似 / 扣下的草稿 / 答应了没结论 / 等材料超 24h）私信负责人；没有就不发。
  const digest = startDailyDigest({ config, store })
  // acme 日报（默认工作日 19:00，config.dailyReport）：到点建系统任务交给 worker 生成，只私发负责人。
  const dailyReport = startDailyReport({ config, store })
  // 闲置群自动退出（默认每天 09:35，config.chatRetention）：14 天没人 @bot 先私信负责人，48 小时后还没人找就退群。
  const chatRetention = startChatRetention({ config })
  // 审批邮件 → 审批群（11-02，config.mailRelay 路由表；OL 上线附评分）：默认每 2 分钟 mail +triage 拉一次（邮箱主人 user 身份）；
  // 不在本应用里开 mail +watch——它另开的 WebSocket 会分走私信 / @bot 事件（11-02 实测丢了 6 条），见 lib/lark-mail-relay。
  // 拆成独立应用时这里关掉，改跑 scripts/lark-mail-relay.mjs run（见 lib/lark-mail-relay.mjs 头注释）。
  // 连续读收件箱失败（默认 5 次）私信负责人一次、恢复再报一次；收件人可用 mailRelay.alert.openId 另配。
  const mailRelay = startMailRelay({ relay: config.mailRelay, notifyOpenId: config.notifyOpenId })
  // 审批群里 Nora 转发的邮件：审批邮件助手的读群权限批下来前 Aven.bot 代跑（config.forwardedMail，lib/lark-forwarded-mail-proxy，aven 11-24）；没开就不起。
  const forwardedMail = startForwardedMailProxy({ config, store })
  // 部署等待（11-06「部署 dev / test」）：有等待时每分钟看一眼建置通知群，部署成功开复测任务、失败 / 超时私信（lib/lark-deploy-watch.mjs）。
  const deployWatch = startGatewayDeployWatch({ config, store })
  // 线上值班单跟到上线 + 值班小结（lib/lark-duty-online，aven 12-04；没配 config.duty 不开）
  const dutyFollow = startDutyFollow({ config, store })
  // QA 用例实跑（aven 11-16）：有没收口的轮时每分钟推进——收准备活动 / 各批结论、按并行位补下一批、收齐出报告私信（lib/lark-qa-run.mjs）。
  const qaRunWatch = startQaRunWatch({ config, store })
  // 数字分身旁观（aven 11-16）：每 5 分钟用 aven 的身份搜点名 @他的群消息，只记、只判、只私信他（lib/lark-twin-watch.mjs，判断在 worker）。
  // 新记了一条 @（这里的搜索 / 推送 / 私聊轮询）当场建任务去判，没有等待窗口（aven 11-23，scheduleTwinWork）。
  // 起来 5 秒先搜一轮（让开长连接和重启补拉），不等满 5 分钟。
  const twinWatch = startTwinWatch({ config, store, ingest: ingestLarkEvent, firstTickMs: 5_000 })
  twinHook.takeover = twinWatch.takeover
  // 别人私聊 aven（aven 11-23：私聊算 @分身）：收消息事件只推 bot 所在会话，只能用他的身份每 30 秒搜一次，记进同一本观察账（lib/lark-twin-dm.mjs）。
  const twinDm = startTwinDmPoll({ config, store })

  // 日志轮转：launchd 把 stdout/stderr 定向到固定文件，进程可连跑数周不重启，日志无上限。
  // 只有 plist 注入了 LARK_LOG_FILE 才生效（前台手跑不截断任何文件）。
  const logTimer = startLogRotation()

  const shutdown = () => {
    clearInterval(pruneTimer)
    projectChatSync.stop()
    clearInterval(sweepTimer)
    clearInterval(dmClearTimer)
    clearInterval(writebackTimer)
    clearInterval(receiptTimer)
    clearInterval(parkedTimer)
    clearInterval(timedRemindTimer)
    clearInterval(ackTimer)
    digest.stop()
    dailyReport.stop()
    chatRetention.stop()
    mailRelay.stop()
    forwardedMail.stop()
    deployWatch.stop()
    dutyFollow.stop()
    qaRunWatch.stop()
    twinWatch.stop()
    twinDm.stop()
    if (logTimer) clearInterval(logTimer)
    wakeCatchup.stop()
    mirrorBackfill.stop()
    keepAwake.stop()
    joinConsumer.stop()
    consumer.stop()
    server.close()
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const configArgIndex = process.argv.indexOf('--config')
  const configPath = configArgIndex >= 0 ? process.argv[configArgIndex + 1] : undefined
  if (!configPath) {
    console.error('usage: lark-gateway.mjs --config <path> [--port <n>]')
    process.exit(1)
  }
  const portArgIndex = process.argv.indexOf('--port')
  runLarkGateway({
    configPath,
    port: portArgIndex >= 0 ? Number(process.argv[portArgIndex + 1]) : defaultGatewayPort,
  }).catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
