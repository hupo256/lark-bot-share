#!/usr/bin/env node

/**
 * Lark Bot Gateway worker：从 Gateway 领取 pending 任务派给 AI 执行，跑规范闸/可信度评估后回写。
 * 本文件只做「装配 + 调度」——领取任务、按 workContext（同一 worktree 串行、不同 worktree 并行）
 * 分发给 lib/lark-task-runner。同一个需求里谁先谁后不在这里定：任务库领取时过需求车道（lib/lark-requirement），这里只是提前跳过。各职责（git/审计/路由/规范闸/结果文案/AI 编排/HTTP）已拆到 lib/lark-*。
 */

import {
  defaultAiExecutor,
  defaultConcurrency,
  defaultGatewayUrl,
  defaultPollMs,
} from './lib/lark-worker-env.mjs'
import { aiTimeoutMs, preflightAiExecutor, resolveAiExecutor, resolveAiModelConfig } from './lib/lark-ai-executor.mjs'
import { decideStartupModelProbe } from './lib/lark-startup-probe.mjs'
import { createGatewayClient, sleep } from './lib/lark-gateway-client.mjs'
import { REPLAY_MS as REPORT_REPLAY_MS } from './lib/lark-report-outbox.mjs'
import { loadWorkerLocalConfig } from './lib/lark-worker-run.mjs'
import { resolveWorkContext, safeProject } from './lib/lark-work-context.mjs'
import { createTaskRunner } from './lib/lark-task-runner.mjs'
import { startLogRotation } from './lib/lark-log-rotate.mjs'
import { createRuntimeVersion, heartbeatActivity, versionWarnings, writeWorkerHeartbeat } from './lib/lark-runtime-version.mjs'
import { createDrainRestart, drainRestartSwitch } from './lib/lark-drain-restart.mjs'
import { resumableCount } from './lib/lark-resumable.mjs'
import { announceDeploy } from './lib/lark-deploy-notice.mjs'
import { startDoctorSchedule } from './lib/lark-doctor.mjs'
import { twinShadowEnabled } from './lib/lark-twin-watch.mjs'
import { selfFixEnabled } from './lib/lark-self-fix.mjs'
import { createSelfFixRunner } from './lib/lark-self-fix-run.mjs'
import { applySelfFix, discardSelfFix } from './lib/lark-self-fix-cli.mjs'
import { sendPrincipalNote } from './lib/lark-group-exit.mjs'
import { describeQuotaPause, noteQuotaPause, notifyQuotaPause, quotaPausedUntil, quotaResetOf } from './lib/lark-ai-quota.mjs'
import { larkRuntimeDir } from './lib/lark-repo.mjs'
import { defaultTaskLeaseMs } from './lib/lark-constants.mjs'
import { claimAllowed, describeClaimMode, halfAwake, resolveClaimMode } from './lib/lark-claim-policy.mjs'
import { sampleWakeState } from './lib/lark-power.mjs'
import { cwdLaneKeyOf, laneBlocker, requirementKeyOf } from './lib/lark-requirement.mjs'
import { sessionLaneOf } from './lib/lark-principal-session-mode.mjs'
import { anyRoom, isIntakeTask, poolAllows, poolCaps, poolCounts, poolOf } from './lib/lark-claim-pools.mjs'
import { createWorkWaiter } from './lib/lark-work-signal.mjs'
import { createWriteLockGate } from './lib/lark-worktree-lock.mjs'
import { claimBlocking, deliverClaimedTask } from './lib/lark-session-claim.mjs'
import { installLogTimestamps } from './lib/lark-log-time.mjs'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { createWaveRunner } from './lib/lark-wave.mjs'
import { createRegressRunner } from './lib/lark-wave-regress.mjs'
import { continuePendingShip } from './lib/lark-wave-gate.mjs'
import { realWaveDeps } from './lib/lark-wave-deps.mjs'
import { reconcileShip } from './lib/lark-ship-run.mjs'
import { autoShipAfterWave, autoShipDeps } from './lib/lark-auto-ship.mjs'
import { createShipExecutor } from './lib/lark-ship-exec.mjs'
import { defaultShipRegistry } from './lib/lark-ship-registry.mjs'
import { P2C_SELFTEST_SERVICE_TOOL, larkReportOutboxDir } from './lib/lark-paths.mjs'

function printHelp() {
  console.log(`usage: lark-worker.mjs [--once] [--preflight] [--help]

Lark Bot Gateway worker: claim pending tasks from the gateway and dispatch them to the configured AI executor.
Normally invoked by the per-project wrapper; this module also exports runLarkWorker().

Options:
  --help       Show this help message and exit
  --preflight  Validate the configured executor/model and exit
  --once       Process one task then exit instead of polling forever`)
}

if (process.argv.includes('--help')) {
  printHelp()
  process.exit(0)
}

export async function runLarkWorker({
  argv = process.argv.slice(2),
  gatewayUrl = defaultGatewayUrl,
  pollMs = defaultPollMs,
  projectId,
  projectName,
  aiExecutor = defaultAiExecutor,
  configPath,
}) {
  installLogTimestamps() // worker.log 每行带本地时间（lib/lark-log-time，LARK_LOG_TIMESTAMPS=0 关）
  const localConfig = loadWorkerLocalConfig(configPath)
  // 版本快照要在装配前拍（= 本进程真正加载的源码版本）。worker 无 HTTP 端口，故靠心跳文件让
  // gateway 的 /lark/health 代为上报——「gateway 重启了但 worker 还是旧的」是最容易漏的半重启态。
  const runtimeVersion = await createRuntimeVersion({ configPath })
  // worker 是多项目的：真正干活的 projectId/projectName/projectDocs/cwd 由 resolveWorkContext 按
  // 每条 task.project 推导（见 lib/lark-work-context.mjs）。这里的项目身份只作软默认——从 config
  // 派生，用于 adhoc 任务的审计归桶兜底（lib/lark-worker-audit.mjs），不写死在 wrapper 里。
  projectId = projectId || safeProject(localConfig.project)
  projectName = projectName || localConfig.title || projectId || '(adhoc)'

  // 焊死「孤儿回收不与活着的 AI 双跑」这条唯一防线：AI 执行超时必须 < gateway 租约。
  // 否则 AI 还在跑，gateway 已判租约过期把任务重投/领走，两个 AI 同 worktree 改文件打架。
  // 默认 30min < 40min 成立；env 覆盖（LARK_WORKER_AI_TIMEOUT_MS / LARK_TASK_LEASE_MS）可能破坏，故启动即断言。
  const leaseMs = defaultTaskLeaseMs
  if (Number.isFinite(aiTimeoutMs) && aiTimeoutMs > 0 && aiTimeoutMs >= leaseMs) {
    throw new Error(
      `[lark-worker] 配置冲突：AI 超时(${aiTimeoutMs}ms) 必须小于任务租约 LARK_TASK_LEASE_MS(${leaseMs}ms)，` +
        '否则孤儿回收会与活着的 AI 双跑同一 worktree。请调低 LARK_WORKER_AI_TIMEOUT_MS 或调高 LARK_TASK_LEASE_MS。',
    )
  }

  const workerConfig = { projectId, projectName, aiExecutor, localConfig }
  const startupExecutor = resolveAiExecutor(workerConfig, {})
  const startupModelCfg = resolveAiModelConfig(localConfig, startupExecutor)
  const executorProfile = startupModelCfg?.model
    ? ` model=${startupModelCfg.model}${startupModelCfg.reasoningEffort ? ` reasoning=${startupModelCfg.reasoningEffort}` : ''}`
    : ''
  // 所选执行器为 Codex/Pi/Claude 时，Worker 在写首个 heartbeat 前真实探测模型；restart 只有看到该 heartbeat 才成功。
  // 额度用完不算起不来（lib/lark-ai-quota）：记暂停、私信一次、照常起，领任务口径停到恢复；别的失败照旧退出（11-28 额度用完起了 377 次、停摆 70 分钟）。
  // 断网时先跳过模型检查照常起（lib/lark-startup-probe）：不然 claude 重试满 120 秒、worker 退出被反复拉起。
  const startupProbe = await decideStartupModelProbe({ executor: startupExecutor })
  if (startupProbe.offline) console.warn(`[lark-worker] 启动探活：${startupProbe.offline.host} 连不上（${startupProbe.offline.reason}），跳过模型就绪检查照常起，网好了领任务时照常调用`)
  let readiness
  try {
    readiness = preflightAiExecutor(startupExecutor, { localConfig, probeModel: startupProbe.probeModel })
    if (startupProbe.offline) readiness = { ...readiness, modelProbe: 'skipped-offline' }
  } catch (error) {
    const hit = startupExecutor === 'claude' ? quotaResetOf(error?.message) : null
    if (!hit) throw error
    const { pausedUntil, fresh } = noteQuotaPause({ resetsAt: hit.resetsAt, text: error.message, source: 'startup' })
    console.warn(`[lark-worker] 启动探活：${describeQuotaPause(pausedUntil)}`)
    if (fresh) notifyQuotaPause({ localConfig, pausedUntil }).catch(() => {})
    readiness = { ok: true, executor: startupExecutor, modelProbe: 'quota-paused', pausedUntil }
  }
  console.log(`[lark-worker] AI executor=${startupExecutor}${executorProfile} readiness=${readiness.modelProbe}（task > config > wrapper > default）`)
  console.log(`[lark-worker] code=${runtimeVersion.codeHash}（${runtimeVersion.codeBasis === 'commit' ? `按已提交的算，HEAD ${String(runtimeVersion.head).slice(0, 8)}` : '读不到 git，按磁盘内容算'}） startedAt=${runtimeVersion.startedAt}`)
  // 总指纹「+」后面那半是共用件（与 PTC 共用、原件在 ai-rules）：它有新提交也走排空重启。读不到记「?」，不影响 bot 这半。
  const loadedShared = runtimeVersion.shared()
  console.log(`[lark-worker] 共用件：${loadedShared ? `${loadedShared.hash}（ai-rules HEAD ${String(loadedShared.head).slice(0, 8)}，${loadedShared.paths.length} 个文件）` : `版本读不到（${runtimeVersion.observe().sharedProblem || '没在看'}），共用件有新提交不会自动重启`}`)

  if (argv.includes('--preflight')) {
    console.log(JSON.stringify(readiness))
    return
  }

  const heartbeat = (extra) => writeWorkerHeartbeat({ runtimeDir: larkRuntimeDir, version: runtimeVersion, extra: { readiness, ...extra } })
  heartbeat(heartbeatActivity({ tasks: 0 }))

  const client = createGatewayClient(gatewayUrl, { reportOutboxDir: larkReportOutboxDir })
  // 网关没接住的终态结果：启动先补报一轮，之后每 REPLAY_MS 一轮（lib/lark-report-outbox；租约 40 分钟内补上，任务不会被回收重跑）。
  const replayReports = () => client.reportOutbox?.replay().catch((error) => console.warn(`[lark-worker] 补报结果出错（下轮再试）：${String(error?.message || error).slice(0, 160)}`))
  replayReports()
  const reportOutboxTimer = setInterval(replayReports, REPORT_REPLAY_MS)
  reportOutboxTimer.unref?.()
  // 并行修 bug 合回需求分支前占住需求 worktree（lib/lark-bug-parallel）：调度器的 inFlight 建好后才有真实现，见下。
  let holdCwd = async () => () => {}
  const runTask = createTaskRunner({ client, workerConfig, deps: { holdCwd: (cwd) => holdCwd(cwd) } })

  if (argv.includes('--once')) {
    const task = await client.getNextPendingTask()
    if (task) await runTask(task, resolveWorkContext(workerConfig, task))
    return
  }

  // 日志轮转：worker.log 里带 AI 完整 transcript，实测一天就能到 10MB，且进程连跑数周不重启。
  // 放在 --once 之后：一次性执行不需要定时器。只有 plist 注入了 LARK_LOG_FILE 才真的截断。
  const logTimer = startLogRotation()

  // 排空重启（从 livesite 移植；11-14 改成只有提交才上线）：运行分支有新提交 / 配置变了 → 合并窗口 10 分钟内没有新提交、
  // 运行目录没有未提交改动 → 不再领新任务 → 在飞跑完、自检绿 → lark-bot restart。运行目录不干净就等着（照常领任务），满 30 分钟私信一次。
  // 自检红：不重启、私信 notifyOpenId 一次（没配只写日志），同一版不再重跑。开关见 drainRestartSwitch。
  const selfHeal = localConfig.selfHeal || {}
  const drainSwitch = drainRestartSwitch({ selfHeal })
  const notifyOpenId = typeof localConfig.notifyOpenId === 'string' && localConfig.notifyOpenId.startsWith('ou_') ? localConfig.notifyOpenId : null
  // worker 自己发的都是私信负责人的系统提醒，走出口 sendPrincipalNote（阶段表逐种声明、出口闸、发件簿）；按纯文本发（正文带命令 / 符号），
  // 日志打 [lark-worker]（lark-cli 缺省前缀是 [lark-gateway]，10-24 沙箱试跑发现）。没配 notifyOpenId 出口自己不发。
  const notePrincipal = (kind) => (text, { idempotencyKey } = {}) => sendPrincipalNote({ config: { notifyOpenId }, text, kind, idempotencyKey, plain: true, logTag: '[lark-worker]' })
  const drain = createDrainRestart({
    version: runtimeVersion,
    configPath,
    enabled: drainSwitch.enabled,
    settleMs: Number(selfHeal.settleMs) > 0 ? Number(selfHeal.settleMs) : undefined,
    notify: notifyOpenId ? notePrincipal('drain_restart') : async () => {},
    // 自检放后台跑（tick 的 detachVerify），绿了按此刻的在飞数判能不能重启。
    // 后台收口不算在飞（aven 11-26：排空等收口、收口又在排空里开新的一轮，18:01 起排空一个半小时只接分类）；重启打断的那轮，重启后按 pid 不在了重跑，验过的按内容复用
    inFlightNow: () => inFlightCount(),
    interruptibleNow: () => interruptibleCount(), // 排空满 10 分钟后不等的：正在跑执行器的 PTC 单（lib/lark-resumable）
  })
  // 上线通知：bot 的 HEAD 或共用件版本跟上次上线时不一样就私信负责人「已上线 + 提交标题」（lib/lark-deploy-notice.mjs，aven 11-10）
  if (notifyOpenId) {
    announceDeploy({ shared: loadedShared, send: notePrincipal('deploy_notice') })
      .catch((error) => console.warn(`[lark-worker] 上线通知出错（忽略）：${String(error?.message || error).slice(0, 160)}`))
  }
  const drainTrigger = runtimeVersion.codeBasis === 'commit' ? '新提交（bot 或共用件）→ 合并窗口 10 分钟 → 运行目录干净' : '磁盘改动'
  console.log(`[lark-worker] 排空重启：${drainSwitch.enabled ? `开（${drainTrigger} → 排空 → 自检绿 → 自动 restart；自检红${notifyOpenId ? '私信 notifyOpenId' : '只写日志：未配 notifyOpenId'}）` : `关（${drainSwitch.reason}）`}`)

  // 运行态体检（自愈环 3，从 livesite 移植）：启动 3 分钟后一次、之后每小时；warn / bad 私信 notifyOpenId（没配只写日志），
  // 同一条 24h 只报一次。开关 selfHeal.doctor=false / LARK_DOCTOR=0（只关定时，`lark-bot doctor` 照常可用）。
  startDoctorSchedule({ selfHeal, twinShadowOn: twinShadowEnabled(localConfig), notifyOpenId, send: ({ text, idempotencyKey }) => notePrincipal('doctor')(text, { idempotencyKey }), gatewayUrl, listTasks: () => client.listTasks() })

  // 优雅退出：SIGTERM/SIGINT（launchd bootout 与 lark-bot stop 都发 SIGTERM）时，先把在飞任务
  // 交还队列（releaseTask → queued + epoch++），再中断在跑的 AI 子进程，让重启后的 worker 立刻重领，
  // 而非空等 40min 租约过期。必须「先释放再 abort」：被中断执行随后那条 failed 迟到回写会因 epoch
  // 不匹配被 gateway 409 挡掉，任务干净停在 queued。中断 AI 子进程是必须的——Node 退出不杀子进程，
  // 不杀会与重领后的新 AI 双跑同一 worktree。
  const shutdownController = new AbortController()
  const inFlight = new Map() // cwd -> { promise, taskId, pool }；taskId 为 null 的是并行修 bug 的合回占位（不是任务，退出时不交还，算通用池）
  // 分池计数（lib/lark-claim-pools）：分类 / 旁观各自单独计，不占通用的 defaultConcurrency 个槽。
  const caps = poolCaps({ general: defaultConcurrency })
  let shuttingDown = false
  // 等这个目录上没有在飞的任务再占住，返回放开函数。检查与占住之间没有 await，不会被调度器插队。
  holdCwd = async (cwd) => {
    while (inFlight.has(cwd)) await inFlight.get(cwd).promise.catch(() => {})
    let done
    inFlight.set(cwd, { promise: new Promise((resolve) => { done = resolve }), taskId: null })
    return () => {
      inFlight.delete(cwd)
      done()
      waiter.wake()
    }
  }

  // 自修工单（从 livesite 移植，lib/lark-self-fix-run.mjs）：没有在飞任务时一次跑一张 runtime/lark-self-fix 里的待执行工单；
  // 跑的时候只领轻活（分类 + 只读答疑，lib/lark-claim-policy），排空重启把它算一个在飞（不会在自修中途重启）。开关 selfHeal.selfFix=false / LARK_SELF_FIX=0。
  const selfFixOn = selfFixEnabled({ localConfig })
  const selfFix = createSelfFixRunner({
    localConfig,
    apply: applySelfFix,
    discard: discardSelfFix,
    enabled: selfFixOn,
    signal: shutdownController.signal,
    notify: notifyOpenId ? notePrincipal('self_fix_report') : async () => {},
  })
  console.log(`[lark-worker] 自修工单：${selfFixOn ? `开（空闲时执行；结果${notifyOpenId ? '私信 notifyOpenId' : '只写日志与 lark-bot self-fix list：未配 notifyOpenId'}）` : '关（selfHeal.selfFix=false 或 LARK_SELF_FIX=0）'}`)

  // 收口自测（lib/lark-wave，aven 11-25 plan §4.3；11-26 起所有需求 dev / test / pre）：需求 worktree 有新提交、没有在修的单，就先在这个提交上跑一次，发的时候直接用结果；每分钟看一眼，一次只跑一波。
  // dev server 资源池回收（PTC dev.mjs reap）：没租约、空闲满 20 分钟的停掉，也是每分钟一次。
  // 红了重跑一次，还红的（lib/lark-wave-red，aven 11-27 删了开模型分三类、自动改用例）：看结构就能认的环境问题记没验到，其余带证据退回修它的任务；退回 2 轮还红私信。
  // 跑完绿了：「在等修好再发」的那次（lib/lark-wave-gate continuePendingShip）、bot 修好的 bug（lib/lark-auto-ship）——
  // aven 12-01 起一律不发，私信「可以发了」（lib/lark-ship-ready），他说「发 <环境> <需求号>」才发。办完了记在那一轮的记录上；办到一半 worker 重启的每分钟补办一次。
  // 合盖半醒（lib/lark-claim-policy halfAwake）：只领分类，自修工单 / 收口自测这种几分钟起的重活也先不开。读不到电源态按醒着。
  const justWoke = () => sampleWakeState().then((state) => halfAwake({ ...state, now: Date.now() }), () => false)
  const waveDeps = realWaveDeps({ localConfig, client, auditDir: join(larkRuntimeDir, 'lark-ship-cli') })
  const waveNotify = (text, { kind = 'wave_result', key = null, ask = null } = {}) => waveDeps.notify(text, { kind, key: key || `wave-${createHash('sha1').update(text).digest('hex').slice(0, 16)}`, ...(ask ? { ask } : {}) })
  // 发版登记收拾（lib/lark-ship-exec）：aven 12-01 自动发版全关、执行器的种类表和在排开发版整块删了——只收拾主人进程没了的发版登记
  //（任务库发版单 / 命令行合到一半的补登记或记中断），旧在排一律丢掉
  const shipRegistry = defaultShipRegistry()
  const autoShip = autoShipDeps({ listTasks: () => client.listTasks(), notify: waveNotify, localConfig })
  const shipExec = createShipExecutor({
    registry: shipRegistry,
    deps: {
      reconcile: (entry) => reconcileShip({ entry, localConfig }),
      notify: waveNotify,
      log: (line) => console.log(line),
    },
  })
  const shipTick = () => shipExec.tick().catch((error) => console.warn(`[lark-worker] 发版登记收拾出错（忽略）：${String(error?.message || error).slice(0, 160)}`))
  const waveRunner = createWaveRunner({
    ...waveDeps,
    listTasks: () => client.listTasks(),
    localConfig,
    notify: waveNotify,
    afterWave: async (state) => {
      try {
        // 在等修好再发的那次（lib/lark-wave-gate）：私信过可以发了就不再说别的（说的是同一个分支）
        if (await continuePendingShip({ state, deps: { notify: waveNotify, config: localConfig } })) return null
        // bot 修好的 bug（lib/lark-auto-ship）：够格就私信可以发了
        await autoShipAfterWave({ state, deps: autoShip })
        return null
      } finally {
        shipTick()
      }
    },
  })
  // 发完之后、构建期间跑这次改动碰到的历史用例，只记不拦（lib/lark-wave-regress）：发版前自测在跑就让它先
  const regressRunner = createRegressRunner({ localConfig, notify: waveNotify, isBusy: () => waveRunner.busy() })
  // 发版登记每分钟收拾一拍（主人进程没了的补登记或记中断、旧在排丢掉）
  const devPoolTimer = setInterval(() => {
    if (shuttingDown) return
    // 排空中不开新的收口（等重启后再跑）；合盖半醒也不开
    if (!drain.isDraining()) justWoke().then((woke) => !woke && waveRunner.tick().then(() => regressRunner.tick())).catch((error) => console.warn(`[lark-worker] 收口自测调度出错（忽略）：${String(error?.message || error).slice(0, 160)}`))
    shipTick()
    const reap = spawn(process.execPath, [join(dirname(P2C_SELFTEST_SERVICE_TOOL), 'dev.mjs'), 'reap'], { stdio: ['ignore', 'pipe', 'ignore'] })
    reap.stdout.on('data', (chunk) => String(chunk).trim() && console.log(`[lark-worker] dev server 回收：${String(chunk).trim().slice(0, 300)}`))
    reap.on('error', () => {})
  }, 60_000)
  devPoolTimer.unref?.()

  // 版本心跳 + 自检告警：每分钟落一次盘（供 gateway health 汇总），同时把落后状态打进 worker.log。
  // 这里只告警不自杀——正在跑的长任务比"跑最新代码"更值得保住；重启时机由上面的排空重启（或人）决定。
  let lastVersionWarning = ''
  // 心跳的「在干什么」：在飞任务 + 自修工单（自修算一个在飞并带工单 id，10-24 沙箱试跑：原来自修中显示在飞 0）。
  const activity = () => heartbeatActivity({ tasks: inFlight.size, selfFix: selfFix.status(), draining: drain.isDraining(), deployWait: drain.waiting() })
  // 在飞（排空重启等它们）：任务、自修工单
  function interruptibleCount() {
    return resumableCount([...inFlight.values()].map((entry) => entry.taskId))
  }
  function inFlightCount() {
    return inFlight.size + selfFix.inFlightCount()
  }
  // 启动先收拾上一个 worker 留下的发版（合到一半的补登记 / 退回在排），再开领任务
  await shipExec.recover().catch((error) => console.warn(`[lark-worker] 发版登记收拾出错（下一拍再来）：${String(error?.message || error).slice(0, 160)}`))
  const heartbeatTimer = setInterval(() => {
    heartbeat(activity())
    // 版本落后只在内容变化时打一行（原每分钟一行，worker.log 里一天几千行同样的话）。排空中改口「会自动 restart」。
    const warningText = versionWarnings(runtimeVersion.observe(), { draining: drain.isDraining() }).join('\n')
    if (warningText && warningText !== lastVersionWarning) console.warn(`[lark-worker] ⚠ ${warningText}`)
    lastVersionWarning = warningText
  }, 60_000)
  heartbeatTimer.unref?.()
  const gracefulShutdown = async (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    if (logTimer) clearInterval(logTimer)
    clearInterval(heartbeatTimer)
    clearInterval(reportOutboxTimer)
    clearInterval(devPoolTimer)
    const entries = [...inFlight.values()].filter((entry) => entry.taskId)
    console.log(`[lark-worker] 收到 ${signal}，优雅退出：交还 ${entries.length} 个在飞任务并中断 AI`)
    await Promise.allSettled(
      entries.map(({ taskId }) =>
        client.releaseTask(taskId).catch((error) =>
          console.error(`[lark-worker] 释放任务 ${taskId} 失败（回落到租约过期回收）：${String(error).slice(0, 120)}`),
        ),
      ),
    )
    shutdownController.abort()
    // 给在飞任务一点收尾时间（worktree 清理等），但不超过 launchd SIGKILL 宽限（~5s）。
    await Promise.race([Promise.allSettled([...entries.map(({ promise }) => promise), selfFix.current()]), sleep(3000)])
    process.exit(0)
  }
  // 任何漏网的 rejection 只记日志不退出：进程退出 = 在飞任务全部成孤儿、要等租约回收。
  process.on('unhandledRejection', (reason) => console.error(`[lark-worker] unhandledRejection（忽略，不退出）：${String(reason?.stack || reason).slice(0, 400)}`))
  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'))
  process.on('SIGINT', () => void gracefulShutdown('SIGINT'))

  // 并行调度器：inFlight 以 workContext.cwd 为 key（同一 worktree 只允许一个在飞、天然串行；
  // 不同 worktree 并行）。git worktree add/remove 等走 spawnSync 同步执行，本就互不交错，无需额外锁。
  // 领任务口径（lib/lark-claim-policy）：排空 / 自修期间不再全停，照样接分类和只读答疑。
  // 等下一轮（lib/lark-work-signal）：gateway 有活了长轮询立刻返回、本地任务跑完立刻唤醒，pollMs 只是上限。
  const waiter = createWorkWaiter({ remoteWait: (options) => client.waitForWork(options) })
  let lastMode = 'all'
  let lastDraining = false
  let lastDeployWait = null
  let lastSelfFix = null
  // 在等同需求里前面那单收口的任务（lib/lark-requirement laneBlocker）：每条只记一次日志
  const laneWaitLogged = new Set()
  // worktree 写锁（lib/lark-worktree-lock）：人工会话拿着锁的 worktree，要改文件的单先不领、私信负责人；领到就拿锁、跑完放
  const writeLock = createWriteLockGate({ notify: notifyOpenId ? notePrincipal('worktree_lock') : async () => {} })
  // 需求有会话盯着时排着的改码单（lib/lark-session-claim）：每单每次接管只投会话一行、记一次日志
  const claimTold = new Set()
  for (;;) {
    // 本轮跳过集：claim 竞态失败的 id 记下来，避免「可列出却不可领」的任务被反复重挑，
    // 把内层 while 变成不带退避的紧循环、满速打 gateway。每轮重新开始，不会永久屏蔽任务。
    const skipThisRound = new Set()
    // 排空重启每轮先判：排空中不领新任务（在飞的照常跑完）。
    // 自检（两分多钟）在后台跑，这里只等「该不该排空」这一步（读 git 几十毫秒）；自检期间照样往下领分类。
    await drain.tick({ inFlight: inFlightCount(), interruptible: interruptibleCount(), detachVerify: true }).catch((error) => console.error('[lark-worker] 排空重启 tick 异常（忽略）：', error))
    // 排空状态（或「在等合并窗口 / 等未提交改动」）一变就补写心跳，health / `lark-bot status` 不用等下一分钟才看到。
    if (drain.isDraining() !== lastDraining || drain.waiting() !== lastDeployWait) heartbeat(activity())
    lastDraining = drain.isDraining()
    lastDeployWait = drain.waiting()
    const mode = resolveClaimMode({ draining: drain.isDraining(), drainingSince: drain.drainingSince(), verifying: drain.verifying(), restartRequested: drain.restartRequested(), selfFixBusy: selfFix.busy(), justWoke: await justWoke(), modelPaused: quotaPausedUntil() != null })
    if (mode !== lastMode) console.log(`[lark-worker] 领任务：${describeClaimMode(mode)}`)
    lastMode = mode
    while (!shuttingDown && mode !== 'none' && anyRoom({ counts: poolCounts([...inFlight.values()]), caps })) {
      // gateway 重启 / 抖动时不裸崩：listClaimable 的 reliableRequest 只重试 3×150ms，超过就抛；
      // 原来这里没 try，一次 ECONNREFUSED 就让整个 worker 进程退出、在飞任务成孤儿。
      let candidates
      let allTasks
      try {
        allTasks = await client.listTasks()
        candidates = allTasks.filter((item) => item.status === 'queued' || item.status === 'received').sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
      } catch (error) {
        console.warn(`[lark-worker] 拉取可领取任务失败（${String(error?.cause?.code || error?.message || error).slice(0, 120)}），${Math.round(pollMs / 1000)}s 后再试`)
        break
      }
      // 挑第一个「目标 cwd 未在飞」、它那个池还有空的任务；其余留到下一轮（保证同 worktree 串行）。
      // 分身对分给分类让路：有分类在跑或候选里还有分类没领，就先不领它（分身判断不让路，lib/lark-claim-pools poolAllows）。
      let picked = null
      let pickedCtx = null
      const counts = poolCounts([...inFlight.values()])
      const intakeWaiting = candidates.some((item) => isIntakeTask(item) && !skipThisRound.has(item.id))
      for (const candidate of candidates) {
        if (skipThisRound.has(candidate.id)) continue
        const sessionLane = isIntakeTask(candidate) ? sessionLaneOf({ task: candidate, localConfig: workerConfig.localConfig }) : null
        if (!poolAllows({ task: candidate, counts, caps, intakeWaiting, principalSession: Boolean(sessionLane) })) continue
        const ctx = { ...resolveWorkContext(workerConfig, candidate), ...(sessionLane ? { sessionLane } : {}) }
        if (inFlight.has(cwdLaneKeyOf({ task: candidate, workContext: ctx }))) continue
        if (!claimAllowed(mode, { task: candidate, workContext: ctx })) continue
        // 需求车道：同需求里会动代码 / 环境分支的任务一次只跑一个、先来先跑（发版等改码收口、改码单之间不并行）。
        // 任务库领取时会再判一次（那边才作数）；这里提前跳过，省一次必然落空的 claim，顺带记日志。
        const waitingOn = laneBlocker({ task: candidate, tasks: allTasks })
        if (waitingOn) {
          if (!laneWaitLogged.has(candidate.id)) console.log(`[lark-worker] ${candidate.id} 先等同需求（${requirementKeyOf(candidate) || requirementKeyOf(waitingOn) || '接着的那一单'}）的 ${waitingOn.id}（${waitingOn.status}）收口再领`)
          laneWaitLogged.add(candidate.id)
          continue
        }
        // 需求有会话盯着（lib/lark-session-claim）：改码单先不领（任务库领取时也不放），给会话投一行，它放了 / 失效了再领
        const claimedBy = claimBlocking(candidate)
        if (claimedBy) {
          const told = `${candidate.id}|${claimedBy.session.id}|${claimedBy.startedAt}`
          if (!claimTold.has(told)) {
            claimTold.add(told)
            const delivered = deliverClaimedTask({ claim: claimedBy, task: candidate, state: 'queued' })
            console.log(`[lark-worker] ${candidate.id} 的需求 ${claimedBy.project} 由会话 ${claimedBy.session.id} 盯着，先不领${delivered.ok ? '，已投会话收件箱' : `（收件箱没投进：${delivered.error}）`}`)
          }
          continue
        }
        if (writeLock.blocked({ task: candidate, workContext: ctx })) continue
        picked = candidate
        pickedCtx = ctx
        break
      }
      if (!picked) break

      let claimed = null
      try {
        claimed = await client.claimTask(picked.id)
      } catch (error) {
        console.error('[lark-worker] claim 失败：', error)
        break
      }
      if (!claimed) {
        skipThisRound.add(picked.id) // 被并发领走 / 状态已变，本轮不再重挑，下一轮重新 list
        continue
      }
      // 领取与 SIGTERM 的竞态：若在上面两次 await 期间收到 SIGTERM，gracefulShutdown 已快照过
      // inFlight（此时还没加入本任务），不会替它释放租约 → 任务卡 running 白等 40min 租约过期。
      // 故退出中刚领到的任务自行交还，再退出。
      if (shuttingDown) {
        await client
          .releaseTask(claimed.id)
          .catch((error) =>
            console.error(`[lark-worker] 退出期间交还刚领取的 ${claimed.id} 失败（回落到租约回收）：${String(error).slice(0, 120)}`),
          )
        return
      }

      // 看锁和拿锁之间会话抢先拿了：交还（不算重试次数），本轮不再挑它
      const lease = writeLock.hold({ task: claimed, workContext: pickedCtx })
      if (!lease.ok) {
        await client.releaseTask(claimed.id).catch((error) => console.error(`[lark-worker] 交还 ${claimed.id}（worktree 被锁）失败（回落到租约回收）：${String(error).slice(0, 120)}`))
        skipThisRound.add(picked.id)
        continue
      }
      const key = cwdLaneKeyOf({ task: picked, workContext: pickedCtx })
      const running = runTask(claimed, pickedCtx, { signal: shutdownController.signal })
        .catch((error) => console.error(`[lark-worker] ${claimed.id} runTask 未捕获异常（任务交给租约回收）：${String(error?.stack || error).slice(0, 400)}`))
        .finally(() => {
          lease.release()
          inFlight.delete(key)
          waiter.wake() // 同 worktree 排着的下一条、排空等的「0 在飞」都不用再等一轮
        })
      inFlight.set(key, { promise: running, taskId: claimed.id, pool: poolOf(picked, pickedCtx) })
    }

    // 没领到任务、也没有在飞的：跑一张自修工单（一次一张）。开跑 / 跑完都补写心跳，status 立刻看到「自修中」。
    selfFix.maybeStart({ inFlight: inFlight.size, draining: drain.isDraining() || mode === 'woke', shuttingDown })
    const selfFixNow = selfFix.status()?.id || null
    if (selfFixNow !== lastSelfFix) heartbeat(activity())
    lastSelfFix = selfFixNow
    if (shuttingDown) return
    await waiter.wait(pollMs)
  }
}
