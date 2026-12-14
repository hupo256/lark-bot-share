/**
 * 运行态体检（自愈环 3，从 livesite 移植，aven 2026-10-24；livesite 原设计见其 docs/livesite-self-healing.md §4）：
 * 把散在 /lark/health、worker 心跳、任务列表、失败台账、bug 表轮询状态里「bot 自己能看见的异常」收成一份带等级的报告。
 * 两个出口：
 *   · `lark-bot doctor [--json]`（scripts/lark-doctor.mjs）人工看，有 warn / bad 非零退出；
 *   · worker 启动 3 分钟后一次、之后每小时一次：warn / bad 私信 notifyOpenId（没配只写 worker.log），
 *     同一条（检查项 + 内容指纹）24 小时只报一次，状态在 runtime/lark-doctor-state.json。
 * 判定是纯函数（buildDoctorReport），取数与副作用由调用方注入。
 * livesite 的日报到点 / 发件簿 / 外部群轮询 / 台账检查不搬（acme 没有这些）。
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { summarizeFailures } from './lark-failure-ledger.mjs'
import { writeJsonAtomic } from './lark-fs.mjs'
import { larkBotRoot, larkLocalConfigPath, larkRuntimeDir, p2cScriptsDir, readSharedManifest, reportOutboxDirOf, sharedPathIn, sharedPathProblems, sleepIntervalsPathOf } from './lark-paths.mjs'
import { SHIPPABLE_ID } from './lark-project-id.mjs'
import { sharedRuleProblems } from './lark-shared-version.mjs'
import { readReportOutboxStatus, reportOutboxCheck } from './lark-report-outbox.mjs'
import { deployedCommitsSince, readRegressSamples, regressCheckOf, REGRESS_BASELINE_DAYS, REGRESS_RECENT_HOURS } from './lark-regress-watch.mjs'
import { checkLedgerCheck, readLedger } from './lark-check-ledger.mjs'
import { ruleRoutesHealth } from './lark-rule-routes.mjs'
import { envSitesCheck, readPtcSites } from './lark-env-sites.mjs'
import { EXECUTOR_METRICS_DAYS, executorMetricsCheck, readExecutorRuns } from './lark-executor-metrics.mjs'
import { FRONT_METRICS_DAYS, frontMetricsCheck, frontRunsOf, readFrontRecords } from './lark-front-metrics.mjs'
import { replayDebtCheck } from './lark-replay-gate.mjs'
import { liveWindowStart, readReplayLedger } from './lark-replay-ledger.mjs'
import { isLidClosed, lastSystemWakeAt } from './lark-power.mjs'
import { loadSleepIntervals } from './lark-sleep-intervals.mjs'
import { prdBackupCheck, readPrdBackupStatus } from './lark-prd-cache-backup-state.mjs'
import { COMMIT_WINDOW_MS, readDiskCode, readWorkerHeartbeat, staleCodeParts } from './lark-runtime-version.mjs'
import { DEGRADE_ESCALATE_AT, DEGRADE_HINTS } from './lark-wave.mjs'
import { SHADOW_TIMING, judgeStallCheck, judgeStallOf, readShadowEvents } from './lark-twin-shadow-state.mjs'
import { readTwinObservations } from './lark-twin-ledger.mjs'
import { CHAT_ACTIVITY_FILE, chatLoadCheck, fileActivityIo } from './lark-chat-activity.mjs'
import { localDayKey, mirrorDayLineCount } from './lark-msg-mirror.mjs'
import { USAGE_STALE_MS, diskUsageCheck, freeBytesOf, logDirCheck, measureWorktreeUsage, readDiskUsage, readLogSizes, writeDiskUsage } from './lark-disk-usage.mjs'

const HOUR_MS = 3600_000
export const STALE_PARKED_MS = 24 * HOUR_MS
// 自修工单执行出错（failed）后停这么久没人清就报（11-14 加固计划 E1：11-05 ~ 11-07 四张「AI 会话没响应」的失败工单挂了一周没人知道）。
export const STALE_SELF_FIX_MS = 48 * HOUR_MS
export const DEDUPE_MS = 24 * HOUR_MS
// 开盖 / 唤醒后这么久内不体检：睡眠期间心跳、事件、轮询都停着，刚醒那一下看到的「停了」不是故障。
export const WAKE_GRACE_MS = 10 * 60_000
// 改动（新提交 / 配置存盘）→ worker 接手之间的正常空档（10-24 沙箱试跑：体检正好落在这段里，误报「排空重启没接手」并私信，
// 还被 24h 去重压住了后面真没接手的那次）。worker 每个主循环（轮询 LARK_WORKER_POLL_MS，默认 5s）调一次排空 tick，
// 版本观测有 10s 缓存，进入排空立刻补写心跳；按 settleMs（默认 60s）+ 2 个轮询周期再留余量，取 2 分钟：
// diskChangedAt 之后 2 分钟内还没排空只算 info，超过才 warn。
// 11-14 只有提交才上线：worker 接手后先等合并窗口 / 等运行目录提交干净，这段不排空但心跳带 deployWait，也只算 info。
export const DRAIN_PICKUP_GRACE_MS = 2 * 60_000
// 与 poller 自己的群告警阈值同一默认值（LARK_BUGTABLE_ERROR_ALERT_ROUNDS）。
const POLLER_ERROR_ROUNDS = 3
const POLLER_MIN_STALL_MS = 10 * 60_000
const RECURRING_ACTIVE_MS = 24 * 60 * 60_000

const LEVEL_ORDER = { ok: 0, info: 1, warn: 2, bad: 3 }
const ICON = { ok: '✓', info: 'ℹ', warn: '⚠', bad: '✖' }
const minutes = (ms) => Math.round(ms / 60_000)
const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 开关：配置 selfHeal.doctor=false 或环境 LARK_DOCTOR=0 只关 worker 里的定时体检 / 私信；
 * `lark-bot doctor` 手动命令始终可用。
 */
export const doctorSwitch = ({ selfHeal = {}, env = process.env } = {}) =>
  selfHeal?.doctor === false || env.LARK_DOCTOR === '0' ? { enabled: false, reason: '配置 / 环境关闭' } : { enabled: true, reason: '默认开' }

// ---- bug 表轮询状态（poller 每轮写，体检读；文件名以 -state.json 结尾，不算源码） ----
export const pollerStatePath = (runtimeDir = larkRuntimeDir) => join(runtimeDir, 'lark-bugtable-poller-state.json')
export const writePollerStatus = (status, { runtimeDir = larkRuntimeDir, log = console.warn } = {}) => {
  try {
    writeJsonAtomic(pollerStatePath(runtimeDir), status)
  } catch (error) {
    log(`[bugtable-poller] 轮询状态写入失败（忽略）：${String(error).slice(0, 120)}`)
  }
}
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}
// null = 从没开过轮询；alive = 进程还在且没写过「已收工」。
export const readPollerStatus = ({ runtimeDir = larkRuntimeDir, isAlive = pidAlive } = {}) => {
  const raw = readJson(pollerStatePath(runtimeDir))
  if (!raw) return null
  return { ...raw, alive: !raw.stoppedAt && isAlive(raw.pid) }
}

// ---- 自修工单（lib/lark-self-fix.mjs 落盘；这里只看目录在不在，不 import 它的模块） ----
// 约定：runtime/lark-self-fix/<id>.json 一张工单，status === 'ready' = 验收通过、已本地提交，等人 apply；
// 转成 ready 时 updatedAt 被刷新，拿它当「就绪时间」；failed 同理，updatedAt 当「出错时间」（之后没人再写它）。
export const readSelfFixQueue = ({ runtimeDir = larkRuntimeDir } = {}) => {
  const dir = join(runtimeDir, 'lark-self-fix')
  if (!existsSync(dir)) return null
  const ready = []
  const applied = []
  const failed = []
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.json')).sort()) {
    const ticket = readJson(join(dir, name))
    const id = ticket?.id || name.slice(0, -'.json'.length)
    // 在等自动合并重试的（autoApply 在、没放弃，lib/lark-self-fix-autoapply）不算等人看
    if (ticket?.status === 'ready' && !(ticket.autoApply && !ticket.autoApply.gaveUp)) ready.push({ id, at: ticket.readyAt || ticket.updatedAt || ticket.createdAt || null })
    if (ticket?.status === 'failed') failed.push({ id, at: ticket.updatedAt || ticket.createdAt || null })
    // 已 apply 的工单：apply 时刷新 updatedAt，拿它当「修复上线时间」；体检据此把修好前的复发指纹算作已修（11-10）
    if (ticket?.status === 'applied' && ticket.fingerprint?.fingerprint) applied.push({ id, fingerprint: ticket.fingerprint.fingerprint, at: ticket.updatedAt || null })
  }
  return { ready, applied, failed }
}

/**
 * 纯判定。输入都是快照：
 * @param health    GET /lark/health 的 JSON（null = gateway 不可达；503 也照样解析，ok=false = 长连接不在线）
 * @param tasks     GET /lark/tasks 的 tasks（null = 取不到，如缺 gateway 密钥）
 * @param failures  summarizeFailures() 的结果（7 天）
 * @param heartbeat readWorkerHeartbeat()（health 不可达时兜底看 worker）
 * @param poller    readPollerStatus()（null = 从没开过）
 * @param selfFix   readSelfFixQueue()（null = 没有自修工单目录，这项不出现）：{ ready, applied, failed }
 * @param prdBackup readPrdBackupStatus()（null = PRD 缓存不是 git 仓库，这项不出现）
 * @param sharedProblems readSharedProblems()：与 PTC 共用的工具 / 规则里现在定位不了的（空 / null = 都在，这项不出现）
 * @param ruleRoutes ruleRoutesHealth()（lib/lark-rule-routes）：Acme 规则路由库 / 表 / 表里引的规则在不在（null = 没取，这项不出现）
 * @param disk      diskUsageCheck()（lib/lark-disk-usage）：worktree 总占用 / 磁盘剩余（null = 都读不到，这项不出现）
 * @param chatLoad  chatLoadCheck()（lib/lark-chat-activity）：bot 所在群数 / 昨天群消息条数（null = 都读不到，这项不出现）
 * @param twinJudge judgeStallCheck()（lib/lark-twin-shadow-state）：分身判断卡了（null = 没卡 / 旁观关着，这项不出现）
 * @param envSites  envSitesCheck()（lib/lark-env-sites）：运行配置里和 PTC 环境表重复 / 冲突的项（null = 没有，这项不出现）
 * 每项 { id, level: ok|info|warn|bad, text: 一句人话, action: 建议动作（ok 为空） }；带 items 的按条去重（见 doctorCheckKeys）。
 */
export const buildDoctorReport = ({ health = null, tasks = null, failures = null, heartbeat = null, poller = null, selfFix = null, prdBackup = null, sharedProblems = null, ruleRoutes = null, executorChecks = null, waves = null, reportOutbox = null, frontMetrics = null, executorMetrics = null, replayDebt = null, regress = null, checkLedger = null, disk = null, logs = null, twinJudge = null, chatLoad = null, envSites = null, now = Date.now() }) => {
  const checks = []
  const push = (id, level, text, action = '') => checks.push({ id, level, text, action })

  // 1. gateway / worker 存活与版本
  if (!health) push('gateway', 'bad', 'gateway 不可达（/lark/health 没响应）', 'lark-bot status 看进程；停了就 lark-bot start，起不来看 ~/Library/Logs/acme-lark/gateway.log')
  else if (!health.ok) push('gateway', 'bad', 'gateway 在，但飞书长连接不在线，群里 @bot 收不到', '看 gateway.log 里 event consume 的报错；lark-cli 登录态过期就重新登录再 lark-bot restart')
  else push('gateway', 'ok', 'gateway 在线')

  const worker = health?.worker || heartbeat
  if (!worker) push('worker', 'bad', '没有 worker 心跳（worker 没起来）', 'lark-bot status；没起来就 lark-bot restart，看 worker.log 末尾')
  else if (worker.heartbeatStale) push('worker', 'bad', `worker 心跳已停 ${minutes(worker.heartbeatAgeMs || 0)} 分钟（pid ${worker.pid} 可能已死）`, 'lark-bot restart，看 worker.log 末尾为什么停')
  else if (!worker.readiness?.ok) push('worker', 'bad', 'worker 的 AI 执行器就绪检查没过，新任务跑不了', 'worker.log 搜 readiness；Claude 鉴权问题用 lark-bot claude-auth local|proxy 切换')
  else push('worker', 'ok', workerOnlineText(worker))

  const codeStale = Boolean(health?.version?.codeStale || worker?.codeStale)
  const configStale = Boolean(health?.version?.configStale)
  // 版本指纹按已提交的算时（codeBasis=commit）代码那半句叫「已提交未上线」；读不到 git 回落内容哈希时还是「落后磁盘」。
  const committed = health?.version?.codeBasis === 'commit'
  const plainWhat = [codeStale && '代码', configStale && '配置'].filter(Boolean).join('和')
  // 落后的是 bot 自己的代码还是共用件（ai-rules），按 gateway 版本快照里分开的两半说清；只有 worker 心跳对不上时按代码算。
  const staleWhat = committed && codeStale ? [`${staleCodeParts(health.version) || '代码'}已提交未上线`, configStale && '配置落后磁盘'].filter(Boolean).join('、') : plainWhat && `${plainWhat}落后磁盘`
  const changedAgoMs = now - Date.parse(health?.version?.diskChangedAt || '')
  const dirtyCount = health?.version?.dirtyFiles?.length || 0
  if (!staleWhat) push('version', 'ok', committed ? '运行版本与运行分支已提交的代码一致' : '运行版本与磁盘一致')
  else if (worker?.draining) push('version', 'info', `${staleWhat}，worker 正在排空，在飞任务跑完、自检绿会自动重启`)
  else if (worker?.deployWait === 'dirty') push('version', 'info', `${staleWhat}，运行目录还有${dirtyCount ? ` ${dirtyCount} 个` : ''}未提交的改动，worker 等它们提交（或撤掉）后自检重启，等满 30 分钟会私信一次`)
  else if (worker?.deployWait === 'settle') push('version', 'info', `${staleWhat}，worker 在等合并窗口（最后一次提交后 ${minutes(COMMIT_WINDOW_MS)} 分钟没有新提交，配置是存盘后 1 分钟）过后自检重启`)
  else if (changedAgoMs < DRAIN_PICKUP_GRACE_MS) push('version', 'info', `${staleWhat}（${committed && codeStale ? '' : '磁盘 '}${minutes(changedAgoMs)} 分钟前刚${committed && codeStale ? '提交' : '改'}），等排空重启接手（${minutes(DRAIN_PICKUP_GRACE_MS)} 分钟内接手属正常）`)
  else push('version', 'warn', `${staleWhat}，排空重启没接手`, '看 worker.log「排空重启」：关着（selfHeal.drainRestart=false / LARK_DRAIN_RESTART=0 / 非 launchd 托管）就手动 lark-bot restart；自检红就先修红的测试')

  // 2. gateway 自己的 warnings（事件静默 / 意图分类失败 / 回写 / 回执 / 死信）原样带上；上面已归并的、下面单列的跳过
  for (const warning of health?.warnings || []) {
    if (/落后磁盘|还没上线|旧代码|worker 版本心跳|worker 心跳已停|就绪检查|failed 任务待人工处置|^结果补报/.test(warning)) continue
    if (/夜间空闲属正常|正在重试/.test(warning)) push('gateway-warning', 'info', warning)
    else push('gateway-warning', 'warn', warning, 'lark-bot status 看明细')
  }
  // 共用件定位不了（清单读不到 / 缺某个 id）：用到它的任务会失败，下次重启新进程起不来——最重的一档
  if (sharedProblems?.length) {
    push('shared', 'bad', `与 PTC 共用的工具 / 规则定位不了（${sharedProblems.length} 项）：${sharedProblems.slice(0, 3).join('；')}`, '看 ~/.ai-rules/shared/manifest.json 在不在、id 对不对（node ~/.ai-rules/scripts/shared-check.mjs）；修好之前别 lark-bot restart，重启前预检会拒')
  }
  // Acme 规则路由（11-29 复查 P5）：库 / 表读不到时每张单都只带 L1（claude 执行器还剔掉 L1），一条工程规则都没有——任务里只出 warning 没人看见，这里每小时报
  if (ruleRoutes && !ruleRoutes.ok) {
    push('rule-routes', ruleRoutes.level === 'bad' ? 'bad' : 'warn', ruleRoutes.level === 'bad' ? `Acme 规则路由读不到，每张单都没注入工程 / 场景规则：${ruleRoutes.problems[0] || ''}` : `Acme 规则路由表里有 ${ruleRoutes.problems.length} 条规则抽不到（这几段没注入）：${ruleRoutes.problems.slice(0, 3).join('；')}`, '核对 ~/.ai-rules/shared/acme-rule-routes.json 与规则原文（已提交的版本）；node --test ~/.ai-rules/skills/ptc/scripts/lib/acme-rule-routes.test.mjs')
  } else if (ruleRoutes) push('rule-routes', 'ok', `Acme 规则路由正常（表里 ${ruleRoutes.refs} 条 ~/.ai-rules 规则都抽得到）`)
  // 环境 → 地址 / 能写的环境只认 PTC browser-sites.json，运行配置里重复的可删、对不上的报（lib/lark-env-sites）
  if (envSites) push('env-sites', envSites.level, envSites.text, envSites.action)
  // gateway 的提示（运行目录有未提交改动、共用件版本读不到…）：不算异常
  for (const notice of health?.notices || []) if (!/^结果补报/.test(notice)) push('gateway-notice', 'info', notice)
  // worker 报给网关没送到、落盘待补报的结论（lib/lark-report-outbox）：体检自己读目录（gateway 不可达时照样看得到），判定同 health 那份。
  const outboxCheck = reportOutboxCheck(reportOutbox, now)
  if (outboxCheck) push('report-outbox', outboxCheck.level, outboxCheck.text, outboxCheck.action || '')

  // 3. bug 表轮询（QA 期手动 poll-on，空闲 4h 自动收工：没在跑是常态，只算 info）
  if (!poller?.alive) {
    push('poller', 'info', `bug 表轮询没在跑${poller?.stopReason === 'idle' ? '（空闲自动收工）' : ''}，新 bug 不会被自动捞；群里 @bot 不受影响`, 'QA 期要捞 bug 表就 lark-bot poll-on')
  } else {
    const lastRoundAt = Date.parse(poller.lastRoundAt || poller.startedAt || '') || 0
    // 两档调度每 tick 写 lastTickAt：平时档一轮间隔长达 60–240 分钟，卡没卡看 tick 心跳；老循环没有 tick，仍看 lastRoundAt
    const lastAliveAt = Date.parse(poller.lastTickAt || '') || lastRoundAt
    const stallMs = Math.max(3 * (Number(poller.pollMs) || 0), POLLER_MIN_STALL_MS)
    const errors = Number(poller.consecutiveErrors) || 0
    if (now - lastAliveAt > stallMs) push('poller', 'warn', `bug 表轮询进程在（pid ${poller.pid}），但 ${minutes(now - lastAliveAt)} 分钟没动静`, '可能卡住了：lark-bot poll-off 再 lark-bot poll-on，看 poller.log')
    else if (errors >= POLLER_ERROR_ROUNDS) push('poller', 'warn', `bug 表轮询连续 ${errors} 次失败（${String(poller.lastError || '').slice(0, 80)}），期间新 bug 捞不到`, '看 poller.log：lark-cli 登录态 / 表格权限 / gateway 是否在跑')
    else if (errors > 0) push('poller', 'info', `bug 表轮询最近 ${errors} 次失败，还在重试`)
    else push('poller', 'ok', `bug 表轮询在跑（上一轮 ${minutes(now - lastRoundAt)} 分钟前）`)
  }

  // 4. 挂起超 24 小时 / failed 积压
  if (Array.isArray(tasks)) {
    const parked = tasks.filter((task) => task.status === 'waiting_confirmation' || task.status === 'blocked')
    const old = parked.filter((task) => now - (Date.parse(task.parkedAt || task.updatedAt || '') || 0) > STALE_PARKED_MS)
    if (old.length) {
      const sample = old.slice(0, 3).map((task) => `${task.id}「${(task.summary || '').slice(0, 24)}」`).join('、')
      push('parked', 'warn', `${old.length} 条任务挂起超过 24 小时等人补料 / 确认：${sample}${old.length > 3 ? '…' : ''}`, '补料 lark-bot resume <id> "<补充>"；不要了 lark-bot close <id>')
    } else push('parked', 'ok', parked.length ? `${parked.length} 条挂起，都不到 24 小时` : '没有挂起任务')
  }
  const failedCount = Array.isArray(tasks) ? tasks.filter((task) => task.status === 'failed').length : Number(health?.counts?.failed) || 0
  if (failedCount) push('failed-tasks', 'warn', `${failedCount} 条 failed 任务等人处置`, 'lark-bot failed 看明细；lark-bot retry <id> 重跑，或 lark-bot clean --failed 清掉')
  else push('failed-tasks', 'ok', '没有 failed 任务')

  // 5. 失败台账（7 天）
  if (failures) {
    const classes = Object.entries(failures.byClass).sort((a, b) => b[1] - a[1]).map(([cls, n]) => `${cls} ${n}`).join('、')
    // recurring.count 是撞上该指纹的任务数（同一任务的 requeue + fail 只算一个，见 summarizeFailures）。
    // 只有 24 小时内还在出的复发指纹才 warn：修好的老问题不该在 7 天窗口里天天报（11-10）
    // 自修工单已 apply、且 apply 晚于该指纹最近一次出现 → 已修，不再 warn（11-10：修好上线后还连报 24 小时）
    const fixedBy = (item) => (selfFix?.applied || []).find((ticket) => ticket.fingerprint === item.fingerprint && item.lastAt && Date.parse(ticket.at || '') > Date.parse(item.lastAt))
    const active = failures.recurring.filter((item) => !fixedBy(item) && (!item.lastAt || now - Date.parse(item.lastAt) <= RECURRING_ACTIVE_MS))
    const recurring = active.map((item) => `${item.fingerprint}（${item.count} 个任务）`).join('、')
    const fixed = failures.recurring.filter(fixedBy).length
    const quiet = failures.recurring.length - active.length - fixed
    const quietNote = `${fixed ? `，${fixed} 个复发指纹已由自修工单修复上线` : ''}${quiet ? `，另有 ${quiet} 个复发指纹 24 小时内没再出现` : ''}`
    if (!failures.total) push('failures', 'ok', `7 天内没有 worker 层失败${failures.healed ? `（自动重跑 ${failures.healed} 次）` : ''}`)
    else if (recurring) push('failures', 'warn', `7 天失败 ${failures.total}（${classes}），自动重跑 ${failures.healed} 次，24 小时内仍在复发的指纹 ${active.length} 个：${recurring}${quietNote}`, '同一种错在复发：runtime/lark-failures/acme.jsonl 按指纹看原文，修根因')
    else push('failures', 'info', `7 天失败 ${failures.total}（${classes}），自动重跑 ${failures.healed} 次，没有正在复发的${quietNote}`)
  }

  // 6. 自修工单（只有目录存在才查）
  // 收口自测降级不能变常态（aven 11-26：试运行挂着没人管、本地自测次次登录失败，部署前自测等于没开）：同一需求环境连续同一原因没跑成就报
  if (Array.isArray(waves) && waves.length) {
    const stuck = waves.filter((w) => (w.degradedStreak || 0) >= DEGRADE_ESCALATE_AT)
    const degraded = waves.filter((w) => w.degraded)
    if (stuck.length) push('wave', 'warn', `收口自测连续没跑成：${stuck.map((w) => `${w.project} ${w.env} ${w.degradedStreak} 次（${w.degradedReason}）`).join('；')}，部署前自测等于没开（dev / test 部署后只核部署、不补验，这几个等于没验过）`, [...new Set(stuck.map((w) => DEGRADE_HINTS[w.degradedReason] || DEGRADE_HINTS.other))].join('；'))
    else if (degraded.length) push('wave', 'info', `收口自测最近一次有没跑成的：${degraded.map((w) => `${w.project} ${w.env}（${w.degradedReason}）`).join('；')}，这几个没验到（dev / test 部署后只核部署、不补验；pre 部署后补验）`)
    else push('wave', 'ok', `收口自测正常（${waves.length} 个需求环境）`)
  }
  if (selfFix) {
    const old = selfFix.ready.filter((ticket) => now - (Date.parse(ticket.at || '') || now) > STALE_PARKED_MS)
    if (!selfFix.ready.length) push('self-fix', 'ok', '没有待处理的自修工单')
    else push('self-fix', old.length ? 'warn' : 'info', `${selfFix.ready.length} 个自修工单已就绪等你看${old.length ? `，其中 ${old.length} 个超过 24 小时` : ''}：${selfFix.ready.slice(0, 3).map((ticket) => ticket.id).join('、')}`, 'lark-bot self-fix list 查看；要上线 lark-bot self-fix apply <id>，不要 lark-bot self-fix discard <id>')
    // 停在 failed 超过 48 小时的单列一条（没有就不出现）。就绪等 apply 的上面满 24 小时就 warn 了，这里不重复报。
    const stuck = (selfFix.failed || []).filter((ticket) => now - (Date.parse(ticket.at || '') || now) > STALE_SELF_FIX_MS)
    if (stuck.length) {
      const sample = stuck.slice(0, 3).map((ticket) => `${ticket.id}（${Math.floor((now - Date.parse(ticket.at)) / (24 * HOUR_MS))} 天）`).join('、')
      push('self-fix-failed', 'warn', `${stuck.length} 个自修工单执行出错后停了超过 48 小时没处理：${sample}${stuck.length > 3 ? '…' : ''}`, 'lark-bot self-fix list 看出错原因；不用了就 lark-bot self-fix discard <id> 清掉')
    }
  }

  // 7. AI 执行层（只在手动 doctor 里取数，见 lark-executor-doctor）
  for (const check of executorChecks || []) push(check.id, check.level, check.text, check.action)

  // 8. PRD 缓存备份（缓存根是 git 仓库才查；超过 3 天没成功 / 有文件被泄密扫描拦下，判定在 lib/lark-prd-cache-backup-state.mjs）
  const backupCheck = prdBackupCheck({ status: prdBackup, now })
  if (backupCheck) push(backupCheck.id, backupCheck.level, backupCheck.text, backupCheck.action)

  // 9. 前台线上真指标（lib/lark-front-metrics：近 7 天输入 token 对固定上限 warn、耗时对目标线 info；aven 11-26 换掉规则字数预算，12-09 去棘轮）
  if (frontMetrics) push(frontMetrics.id, frontMetrics.level, frontMetrics.text, frontMetrics.action || '')
  // 9b. 执行器线上真指标（lib/lark-executor-metrics：近 7 天首轮输入 token 对固定上限；aven 12-07 换掉执行器提示的字数预算，12-09 去棘轮）
  if (executorMetrics) push(executorMetrics.id, executorMetrics.level, executorMetrics.text, executorMetrics.action || '')
  // 9c. 回放题库的欠账（lib/lark-replay-gate：挂着的题超过 7 天点名，要么修、要么删题；aven 12-09）
  if (replayDebt) push(replayDebt.id, replayDebt.level, replayDebt.text, replayDebt.action || '')
  // 10. 上线后变没变重（lib/lark-regress-watch：近 48 小时比之前 7 天的首句回话 / 跑一单 / 每单花费 / 调模型趟数 / 开跑前上下文，aven 11-26）
  if (regress) push(regress.id, regress.level, regress.text, regress.action || '')
  // 同一项下面一行：发版端到端（发起 → 核完）中位的前后对比（lib/lark-ship-e2e，aven 11-26 plan-retest-fast 第 3 节）
  if (regress?.ship) push(regress.ship.id, regress.ship.level, regress.ship.text, regress.ship.action || '')

  // 11. 终检各道检查的账（lib/lark-check-ledger：跑 / 没过 / 拦 / 拦错；拦错过的自动降成只记，aven 11-27）
  if (checkLedger) push(checkLedger.id, checkLedger.level, checkLedger.text, checkLedger.action || '')

  // 12. 磁盘（lib/lark-disk-usage，aven 12-01）：acme-web worktree 总占用 > 100G 或磁盘剩余 < 50G 报警；占用读 worker 每天量的缓存，剩余现取
  if (disk) push(disk.id, disk.level, disk.text, disk.action || '')
  // 同一项下面一行：日志目录超 100MB（lib/lark-disk-usage logDirCheck，aven 12-08 worker.log 一小时涨到 149G）
  if (logs) push(logs.id, logs.level, logs.text, logs.action || '')

  // 13. 分身判断卡了（lib/lark-twin-shadow-state judgeStallOf，aven 12-02：排空重启那一阵 15–20 分钟没领判断单没人发现）：只报不拦，按条去重
  if (twinJudge) checks.push({ id: twinJudge.id, level: twinJudge.level, text: twinJudge.text, action: twinJudge.action || '', ...(twinJudge.items?.length ? { items: twinJudge.items } : {}) })

  // 14. 群的量（lib/lark-chat-activity chatLoadCheck，aven 12-08）：bot 在多少个群、昨天收了多少条群消息，超线 warn
  if (chatLoad) push(chatLoad.id, chatLoad.level, chatLoad.text, chatLoad.action || '')

  const worst = Math.max(...checks.map((check) => LEVEL_ORDER[check.level]))
  const level = Object.keys(LEVEL_ORDER).find((key) => LEVEL_ORDER[key] === worst)
  return { checks, ok: worst < LEVEL_ORDER.warn, level, at: new Date(now).toISOString() }
}

// ---- 展示（与判定无关） ----
// worker 在线那一行：自修工单在跑时单列「自修中 <id>」（心跳 inFlight 已把它算进去，10-24 沙箱试跑发现原来看不出）。
const workerOnlineText = (worker) =>
  `worker 在线（${[`在飞 ${worker.inFlight ?? '?'}`, worker.selfFix && `自修中 ${worker.selfFix.id}`, worker.draining && '排空中'].filter(Boolean).join('，')}）`
// 不足 1 分钟按秒（向上取整）显示：LARK_DOCTOR_FIRST_MS=20000 原来显示成「0 分钟后首次」。
const formatDelay = (ms) => (ms < 60_000 ? `${Math.ceil(ms / 1000)} 秒` : `${minutes(ms)} 分钟`)

const formatCheck = (check) => `${ICON[check.level]} ${check.text}${check.action ? `\n    → ${check.action}` : ''}`
export const formatDoctorReport = (report) => report.checks.map(formatCheck).join('\n')

// ---- 取数（CLI 与 worker 共用） ----
// 503 也要解析：长连接掉线时 gateway 回 503 + ok:false，那是「在但长连接不在线」，不是不可达。
export const fetchHealth = async ({ gatewayUrl, fetchImpl = fetch, timeoutMs = 3000 }) => {
  try {
    const response = await fetchImpl(`${gatewayUrl}/lark/health`, { signal: AbortSignal.timeout(timeoutMs) })
    return await response.json()
  } catch {
    return null
  }
}

// 共用件现在定位不了的：清单重读一遍（常驻进程里 sharedPathProblems 是启动那一刻的），加上启动时没定位到的常量。
// 再核一遍规则类共用件的标题还在不在（lib/lark-shared-version sharedRuleProblems）：规则提交不再触发重启和自检（11-28），标题被改掉靠这里每小时报出来。
const currentSharedProblems = () => {
  const manifest = readSharedManifest()
  const rules = sharedRuleProblems({ manifest, resolvePath: (id) => sharedPathIn(manifest, id, { ptcScriptsDir: p2cScriptsDir }), read: (path) => readFileSync(path, 'utf8') })
  return [...new Set([manifest.error, ...sharedPathProblems(), ...rules].filter(Boolean))]
}

// 各需求环境最近一次收口的状态（runtime/lark-wave/<需求>-<环境>.json，最近一轮；按提交存的和别的记录在子目录里）。读不到返回 []。
export const readWaveStates = ({ runtimeDir = larkRuntimeDir } = {}) => {
  const dir = join(runtimeDir, 'lark-wave')
  try {
    return readdirSync(dir).filter((f) => new RegExp(`^${SHIPPABLE_ID}-[a-z]+\\.json$`).test(f)).map((f) => readJson(join(dir, f))).filter(Boolean)
  } catch {
    return []
  }
}

// 读不到 / 出错不影响别的检查项（这项不出现）。跑一单 / 发版端到端扣合盖睡眠：有时延账才取睡眠区间（pmset 一次 3 秒，顺带并进缓存）。
const regressInputOf = async ({ runtimeDir, now, loadSleep }) => {
  try {
    const latencyPath = join(runtimeDir, 'lark-latency.jsonl')
    const sleep = existsSync(latencyPath) ? await loadSleep({ path: sleepIntervalsPathOf(runtimeDir) }) : null
    const samples = readRegressSamples({ latencyPath, auditsRoot: join(runtimeDir, 'lark-audits'), shipE2ePath: join(runtimeDir, 'lark-ship-e2e.jsonl'), deployWatchDir: join(runtimeDir, 'lark-deploy-watch'), now, sleep })
    const commits = deployedCommitsSince({ root: larkBotRoot, headFile: join(runtimeDir, 'lark-deployed-head.json'), sinceMs: now - REGRESS_RECENT_HOURS * 3_600_000 })
    return regressCheckOf({ samples, commits, now, recentHours: REGRESS_RECENT_HOURS, baselineDays: REGRESS_BASELINE_DAYS })
  } catch {
    return null
  }
}

// 磁盘一项的输入：占用读缓存（du 慢，不现量），剩余现取；缓存过期且给了 refreshUsage 就在后台补量一次（不等它，下一轮体检用上）。
const diskInputOf = ({ now, readUsage, readFree, refreshUsage }) => {
  try {
    const usage = readUsage()
    if (refreshUsage && !(usage && now - Date.parse(usage.at || '') < USAGE_STALE_MS)) refreshUsage()
    return diskUsageCheck({ usage, freeBytes: readFree(), now })
  } catch {
    return null
  }
}

// 分身判断卡没卡（lib/lark-twin-shadow-state judgeStallOf）：旁观关着不查（观察账照记、没人判，查了全是误报）。
// 先不扣睡眠算一遍，卡了才取睡眠区间再算（发现后合盖、开盖才判的不算卡；pmset 一次 3 秒，没卡不取）。读不到 / 出错这项不出现。
const twinJudgeInputOf = async ({ runtimeDir, now, loadSleep, twinShadowOn }) => {
  if (!twinShadowOn) return null
  try {
    const sinceMs = now - SHADOW_TIMING.lookbackMs
    const observations = readTwinObservations({ path: join(runtimeDir, 'lark-twin-observations.jsonl'), sinceMs })
    const events = readShadowEvents({ path: join(runtimeDir, 'lark-twin-shadow.jsonl'), sinceMs })
    const startedAt = Date.parse(readJson(join(runtimeDir, 'lark-twin-watch-state.json'))?.startedAt || '') || 0
    const input = { observations, events, now, startedAt }
    if (!judgeStallOf(input)) return null
    const sleep = await loadSleep({ path: sleepIntervalsPathOf(runtimeDir) })
    return judgeStallCheck(judgeStallOf({ ...input, sleep }))
  } catch {
    return null
  }
}

// worker 定时体检用：缓存过期时后台量一次各 worktree 占用（同一时间只量一份）。
let usageRefreshing = null
export const refreshDiskUsageInBackground = ({ measure = measureWorktreeUsage, write = writeDiskUsage, log = console.log } = {}) => {
  if (usageRefreshing) return usageRefreshing
  usageRefreshing = measure().then((usage) => usage && write(usage), (error) => log(`[lark-worker] 体检：量 worktree 占用没成（忽略）：${String(error).slice(0, 120)}`)).finally(() => { usageRefreshing = null })
  return usageRefreshing
}

// 群的量：群数读群活跃账（每天巡检记），昨天的条数数镜像（runtime 下的镜像目录；单测指了别的运行态目录就跟着走）。
const chatLoadInputOf = ({ runtimeDir, now }) => {
  const chatCount = fileActivityIo(join(runtimeDir, CHAT_ACTIVITY_FILE)).read().chatCount
  const messagesYesterday = mirrorDayLineCount({ dayKey: localDayKey(now - 24 * 3600_000), dir: process.env.NODE_TEST_CONTEXT && runtimeDir === larkRuntimeDir ? null : join(runtimeDir, 'lark-msg-mirror') })
  return chatLoadCheck({ chatCount: Number.isFinite(chatCount) ? chatCount : null, messagesYesterday })
}

// 运行配置（只取上限的覆盖值用）：读不到当没配；测试里不读本机的。
const readDoctorConfig = () => {
  if (process.env.NODE_TEST_CONTEXT) return {}
  try {
    return JSON.parse(readFileSync(larkLocalConfigPath, 'utf8'))
  } catch {
    return {}
  }
}

export const collectDoctorInputs = async ({ gatewayUrl, listTasks, runtimeDir = larkRuntimeDir, fetchImpl = fetch, now = Date.now(), prdCacheDir, readDisk = readDiskCode, readSharedProblems = currentSharedProblems, readRuleRoutes = ruleRoutesHealth, loadSleep = loadSleepIntervals, readUsage = readDiskUsage, readFree = () => (process.env.NODE_TEST_CONTEXT ? null : freeBytesOf()), readLogs = () => (process.env.NODE_TEST_CONTEXT ? null : readLogSizes()), refreshUsage = null, twinShadowOn = false, localConfig = null, replayLedger = null }) => {
  const health = await fetchHealth({ gatewayUrl, fetchImpl })
  let tasks = null
  try {
    tasks = await listTasks()
  } catch {
    tasks = null
  }
  // health 里已有 worker（gateway 代读心跳）；gateway 不可达时才自己读心跳兜底（指纹算法和 worker 同一份：按已提交的，读不到 git 按内容）。
  const disk = health?.worker ? null : await readDisk()
  const heartbeat = disk ? readWorkerHeartbeat({ runtimeDir, expectedCodeHash: disk.hash, expectedCodeBasis: disk.basis, now: () => now }) : null
  return {
    health,
    tasks,
    heartbeat,
    failures: summarizeFailures({ dir: join(runtimeDir, 'lark-failures'), now }),
    poller: readPollerStatus({ runtimeDir }),
    selfFix: readSelfFixQueue({ runtimeDir }),
    prdBackup: readPrdBackupStatus({ runtimeDir, cacheRoot: prdCacheDir }),
    sharedProblems: readSharedProblems(),
    ruleRoutes: (() => {
      try {
        return readRuleRoutes()
      } catch (error) {
        return { ok: false, level: 'bad', problems: [String(error?.message || error).slice(0, 160)], refs: 0 }
      }
    })(),
    waves: readWaveStates({ runtimeDir }),
    reportOutbox: readReportOutboxStatus({ dir: reportOutboxDirOf(runtimeDir) }),
    regress: await regressInputOf({ runtimeDir, now, loadSleep }),
    checkLedger: checkLedgerCheck({ rows: readLedger({ path: join(runtimeDir, 'lark-check-ledger.jsonl') }), now }),
    disk: diskInputOf({ now, readUsage, readFree, refreshUsage }),
    logs: logDirCheck({ files: readLogs() }),
    twinJudge: await twinJudgeInputOf({ runtimeDir, now, loadSleep, twinShadowOn }),
    chatLoad: chatLoadInputOf({ runtimeDir, now }),
    // 看的是没合并的原始运行配置（合并后就看不出重复 / 冲突了）；单测不读本机的
    envSites: process.env.NODE_TEST_CONTEXT ? null : envSitesCheck({ config: readDoctorConfig(), sites: readPtcSites() }),
    ...(() => {
      // 上限可由负责人在运行配置 metricCaps / metricTargets 里改（lib/lark-metric-caps）；窗口起点、欠账在逐题账（lib/lark-replay-ledger）。
      const config = localConfig || readDoctorConfig()
      // 逐题账是仓库里的文件：单测不读真的那份（有欠账时体检会多一行，单测不该跟着仓库状态变）。
      const ledger = replayLedger || (process.env.NODE_TEST_CONTEXT ? { cases: {}, windows: {} } : readReplayLedger())
      const frontSince = liveWindowStart({ kind: 'front', ledger, now, days: FRONT_METRICS_DAYS })
      const executorSince = liveWindowStart({ kind: 'executor', ledger, now, days: EXECUTOR_METRICS_DAYS })
      return {
        frontMetrics: frontMetricsCheck({ runs: frontRunsOf(readFrontRecords({ path: join(runtimeDir, 'lark-front-shadow.jsonl') }), { now, since: frontSince }), localConfig: config, since: frontSince, now }),
        executorMetrics: executorMetricsCheck({ runs: readExecutorRuns({ root: join(runtimeDir, 'lark-audits'), now, since: executorSince }), localConfig: config, since: executorSince, now }),
        replayDebt: replayDebtCheck({ ledger, now }),
      }
    })(),
  }
}

// `lark-bot doctor [--json]`：打印报告，返回退出码（有 warn / bad 为 1）。
// executorChecks：手动体检额外带「AI 执行层」检查（scripts/lark-doctor.mjs 取数后传入）。
export const runDoctorCli = async ({ argv = [], out = console.log, now = Date.now(), executorChecks = null, ...collect }) => {
  const report = buildDoctorReport({ ...(await collectDoctorInputs({ ...collect, now })), executorChecks, now })
  out(argv.includes('--json') ? JSON.stringify(report, null, 2) : formatDoctorReport(report))
  return report.ok ? 0 : 1
}

// ---- 定时体检 + 私信去重 ----
export const doctorStatePath = (runtimeDir = larkRuntimeDir) => join(runtimeDir, 'lark-doctor-state.json')
// 指纹去掉数字：「心跳已停 10 分钟」→「11 分钟」是同一件事，不该每小时重报。
export const doctorCheckKey = (check) => `${check.id}:${createHash('sha1').update(check.text.replace(/\d+/g, '#')).digest('hex').slice(0, 10)}`
// 带 items 的检查（一批具体的东西，如卡住的那几条消息）按条去重：每条一个键，里面有一条去重窗内没报过的才报，报了把这批都记上。
export const doctorCheckKeys = (check) => (check.items?.length ? check.items.map((item) => `${check.id}:${item}`) : [doctorCheckKey(check)])

export const pickNotifiable = ({ report, state, now = Date.now(), dedupeMs = DEDUPE_MS }) =>
  report.checks.filter((check) => {
    if (LEVEL_ORDER[check.level] < LEVEL_ORDER.warn) return false
    return doctorCheckKeys(check).some((key) => {
      const last = state.notified?.[key]
      return !(last && now - last < dedupeMs)
    })
  })

/**
 * deps：collect(at) → buildDoctorReport 的输入；notify(text, { idempotencyKey }) → { ok }（返回 ok:false 或抛错 = 没报出去，
 * 不记已报，下一轮再报）；lidClosed / lastWakeAt 取电源态（合盖跳过、醒来 10 分钟内跳过）。
 * 宽限按「醒来」算，不按「入睡」：合盖期间常有后台半醒再睡（11-26 13:25 半醒又睡、13:37 开盖），
 * 按入睡时刻算会把刚开盖当成早醒了，把睡着的那段报成「轮询 22 分钟没动静」。
 */
export const createDoctorMonitor = ({
  collect,
  notify,
  statePath = doctorStatePath(),
  now = Date.now,
  log = console.log,
  lidClosed = isLidClosed,
  lastWakeAt = lastSystemWakeAt,
}) => {
  const tick = async () => {
    // 合盖 = 下班：Power Nap 半醒时网络 / 进程状态都不可信，体检也不跑，开盖后下一轮照常。
    if (await lidClosed()) return { report: null, notified: [], skipped: 'lid-closed' }
    const at = now()
    const wokeAt = await lastWakeAt()
    if (wokeAt && at - wokeAt < WAKE_GRACE_MS) return { report: null, notified: [], skipped: 'just-woke' }
    const report = buildDoctorReport({ ...(await collect(at)), now: at })
    const state = readJson(statePath) || {}
    const fresh = pickNotifiable({ report, state, now: at })
    if (!fresh.length) return { report, notified: [] }
    const keys = fresh.flatMap(doctorCheckKeys)
    const text = `lark-bot 体检（${new Date(at).toTimeString().slice(0, 5)}）发现 ${fresh.length} 条异常：\n${fresh.map(formatCheck).join('\n')}`
    const idempotencyKey = `doctor-${createHash('sha1').update(keys.join(',')).digest('hex').slice(0, 12)}-${Math.floor(at / HOUR_MS)}`
    let sent
    try {
      sent = await notify(text, { idempotencyKey })
    } catch (error) {
      sent = { ok: false, reason: String(error) }
    }
    if (sent?.ok === false) {
      log(`[lark-worker] 体检：私信失败（下次再报）：${String(sent.reason || 'ok:false').slice(0, 120)}`)
      return { report, notified: [], failed: true }
    }
    // 只留去重窗内的记录，文件不无限长。
    const kept = Object.fromEntries(Object.entries(state.notified || {}).filter(([, last]) => at - last < DEDUPE_MS))
    try {
      writeJsonAtomic(statePath, { notified: { ...kept, ...Object.fromEntries(keys.map((key) => [key, at])) } })
    } catch (error) {
      log(`[lark-worker] 体检状态写入失败（下次可能重报）：${String(error).slice(0, 120)}`)
    }
    log(`[lark-worker] 体检：${fresh.length} 条异常已报`)
    return { report, notified: fresh }
  }
  return { tick }
}

// 私信出口：notifyOpenId 没配时异常只写日志（仍按 24h 去重）。send 由 worker 注入（出口 lib/lark-group-exit sendPrincipalNote，kind=doctor），本模块不直接依赖 lark-cli。
export const doctorNotifier = ({ notifyOpenId, send, log = console.log }) =>
  notifyOpenId
    ? (text, { idempotencyKey } = {}) => send({ chatId: notifyOpenId, text, idempotencyKey, logPrefix: 'doctor' })
    : async (text) => log(`[lark-worker] 体检（未配 notifyOpenId，只写日志）：\n${text}`)

// worker 装配入口：启动 firstMs 后一次、之后每 everyMs 一次。
export const startDoctorSchedule = ({
  selfHeal,
  twinShadowOn = false,
  env = process.env,
  notifyOpenId,
  send,
  gatewayUrl,
  listTasks,
  log = console.log,
  firstMs = Number(env.LARK_DOCTOR_FIRST_MS) || 3 * 60_000,
  everyMs = Number(env.LARK_DOCTOR_EVERY_MS) || HOUR_MS,
  monitor = createDoctorMonitor({
    collect: (at) => collectDoctorInputs({ gatewayUrl, listTasks, now: at, twinShadowOn, refreshUsage: () => refreshDiskUsageInBackground({ log }) }),
    notify: doctorNotifier({ notifyOpenId, send, log }),
    log,
  }),
}) => {
  const doctorSw = doctorSwitch({ selfHeal, env })
  if (!doctorSw.enabled) {
    log(`[lark-worker] 体检：关（${doctorSw.reason}；lark-bot doctor 手动命令照常可用）`)
    return { enabled: false, stop() {} }
  }
  const tick = () => monitor.tick().catch((error) => log(`[lark-worker] 体检 tick 异常（忽略）：${String(error).slice(0, 160)}`))
  const first = setTimeout(tick, firstMs)
  const every = setInterval(tick, everyMs)
  first.unref?.()
  every.unref?.()
  log(`[lark-worker] 体检：开（${formatDelay(firstMs)}后首次、之后每 ${minutes(everyMs)} 分钟；异常${notifyOpenId ? '私信 notifyOpenId' : '只写日志：未配 notifyOpenId'}，同一条 24h 只报一次）`)
  return {
    enabled: true,
    tick,
    stop() {
      clearTimeout(first)
      clearInterval(every)
    },
  }
}
