#!/usr/bin/env node
/**
 * `lark-bot status` 的渲染（12-07 从 scripts/lark-bot 里内联的 node -e 拆出来：渲染改成纯函数直接测，
 * 原来每个断言都要起 bash + 加载整个脚本 + 起 node，bot-control 测试四十来次）。
 * scripts/lark-bot 的 status() 取完 health / tasks / 各进程 pid 后调本文件：
 *   stdin  两行：health 的 JSON、/lark/tasks 的 JSON（任一行取不到 / 不是 JSON 都照常渲染，按缺省降级）
 *   env    LARK_STATUS_GATEWAY_PID / _WORKER_PID / _POLLER_PID / _RUNTIME_DIR / _CLAUDE_AUTH / _GATEWAY_URL，LARK_PARKED_REMIND_ROUNDS
 *   输出   状态文本；不健康时退出码 1
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const parseJson = (text) => {
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return null
  }
}

// 两段 JSON 各占一行：JSON.stringify 的输出内不含裸换行，按首个 \n 切分是安全的。tasks 解析不了是 null（和「没有挂起」区分开）。
export const parseStatusInput = (input = '') => {
  const [healthLine = '', tasksLine = ''] = String(input).split('\n')
  const tasksBody = parseJson(tasksLine)
  return { health: parseJson(healthLine), tasks: tasksBody ? (tasksBody.tasks || []) : null }
}

// poller 的两档调度（lark-bug-watch.json）→ 行尾标注；没有状态文件是 null。
const watchModeOf = (watch) => (watch ? `  ${watch.mode === 'testing' ? '测试中' : '平时'}${watch.modeSince ? `（自 ${String(watch.modeSince).slice(5, 16)}）` : ''}` : '')

const formatAge = (ms) => (Number.isFinite(ms) && ms > 0
  ? (ms >= 3600000 ? `${Math.floor(ms / 3600000)}h` : `${Math.floor(ms / 60000)}min`)
  : '?')

// 纯函数：→ { lines, exitCode }。pids 里是 pgrep 到的 pid 字符串（没有是 ''）。
export const renderStatus = ({ health = null, tasks = null, pids = {}, gatewayUrl = '', claudeAuth = '', watch = null, parkedRounds = 3, now = Date.now() }) => {
  const lines = []
  const say = (line) => lines.push(line)
  const { gateway: gatewayPid = '', worker: pgrepWorkerPid = '', poller: pollerPid = '' } = pids
  const worker = health?.worker
  // pgrep 偶发落空（权限 / 沙箱 / 路径漂移）时仍以 health 心跳 pid 为准，避免 running 任务却显示 stopped。
  const workerPid = pgrepWorkerPid || (worker?.pid && !worker.heartbeatStale ? String(worker.pid) : '')
  const gatewayState = health ? (health.ok ? 'running' : 'unhealthy') : (gatewayPid ? 'unhealthy' : 'stopped')
  // 排空重启：运行分支有新提交 / 配置已更新，worker 不领新任务，在飞跑完、自检绿自己发起 restart（lib/lark-drain-restart.mjs）。
  // 排空是正常的自动上线过程，不算 unhealthy（10-24 沙箱试跑：原来标 unhealthy、退出码 1）。
  const workerAlive = Boolean(worker && workerPid && worker.pid === Number(workerPid) && !worker.heartbeatStale)
  const draining = Boolean(worker?.draining && workerAlive)
  // 只有提交才上线（11-14）：排空之前 worker 先等合并窗口（settle）/ 等运行目录的未提交改动提交（dirty），照常领任务，也是正常过程。
  const deployWait = !draining && workerAlive && worker.deployWait ? worker.deployWait : ''
  const committed = health?.version?.codeBasis === 'commit'
  const diskLabel = committed ? '已提交' : '磁盘'
  const workerHealthy = Boolean(
    workerPid && worker && worker.pid === Number(workerPid) &&
    !worker.heartbeatStale && (!worker.codeStale || draining || deployWait) && worker.readiness?.ok,
  )
  const workerPidMismatch = Boolean(pgrepWorkerPid && worker?.pid && Number(pgrepWorkerPid) !== worker.pid)
  const workerState = workerPid ? (workerHealthy ? 'running' : 'unhealthy') : 'stopped'
  const pollerState = pollerPid ? 'running' : 'stopped'
  const readiness = worker?.readiness
  const counts = health?.counts || {}

  say(`started time: ${health?.version?.startedAt || '--'}`)
  let gatewayPort = ''
  try { gatewayPort = new URL(gatewayUrl).port } catch {}
  say(`lark-gateway: ${gatewayState}  ${gatewayPort ? `port=${gatewayPort}` : `url=${gatewayUrl}`}`)
  const staleFix = draining ? 'worker 排空中，在飞任务跑完、自检绿会自动 restart'
    : deployWait === 'dirty' ? '运行目录还有未提交的改动，worker 等它们提交（或撤掉）后自检、自动 restart；要立刻生效手动 lark-bot restart'
      : deployWait ? 'worker 在等合并窗口（最后一次提交后 10 分钟没有新提交）过后排空、自检、自动 restart'
        : '需 lark-bot restart'
  const deployWaitText = deployWait === 'dirty' ? '  等上线（运行目录有未提交改动，等提交）' : deployWait ? '  等上线（合并窗口内）' : ''
  // 自修工单在跑：心跳的 inFlight 已把它算进去，这里单列出工单 id 与开始时间（lark-bot self-fix list 看明细）。
  const selfFix = worker?.selfFix && !worker.heartbeatStale ? `  自修中 ${worker.selfFix.id}（自 ${String(worker.selfFix.since || '?').slice(0, 16)}）` : ''
  say(`lark-worker:  ${workerState}${workerPid ? `  pid=${workerPid}` : ''}${workerPidMismatch ? `  （pgrep=${pgrepWorkerPid} 与心跳 pid 不一致，以心跳为准）` : ''}${draining ? `  排空中（在飞 ${worker.inFlight ?? '?'} 个，跑完即自动 restart）` : ''}${deployWaitText}${selfFix}`)
  say(`poller:       ${pollerState}${pollerPid ? `  pid=${pollerPid}` : ''}${watchModeOf(watch)}`)
  say('')
  say(`executor:     ${readiness?.executor || '--'}${readiness?.model ? `  model=${readiness.model}  reasoning=${readiness.reasoningEffort}  probe=${readiness.modelProbe}` : ''}${readiness?.executor === 'claude' ? `  auth=${claudeAuth}` : ''}`)
  say(`tasks:        queued=${counts.queued || 0} running=${counts.running || 0} waiting=${counts.waiting_confirmation || 0} failed=${counts.failed || 0} receipt-pending=${health?.pendingReceipts?.total || 0} writeback-pending=${counts.done_pending_writeback || 0}`)

  // 挂起任务明细：催办满 N 轮后 gateway 就不再提醒（见 lark-parked-reminder），此后它们只能靠
  // 这里被盘点到，否则会静静躺着占着 bug 表条目。轮次上限与 lib 侧同一 env 默认值。
  const parked = (tasks || []).filter((task) => task.status === 'waiting_confirmation')
  const parkedAgeMs = (task) => now - new Date(task.parkedAt || task.updatedAt || 0).getTime()
  if (parked.length) {
    say(`\nwaiting-confirmation（等人补料/确认，催办满 ${parkedRounds} 轮即停，之后只能在此盘点）：`)
    for (const task of parked.sort((a, b) => parkedAgeMs(b) - parkedAgeMs(a))) {
      say(`  ${task.id}  [${task.project || '-'}]  已挂起 ${formatAge(parkedAgeMs(task))}  已催 ${task.parkedRemindedRound || 0}/${parkedRounds} 轮`)
      say(`    ${(task.summary || '').slice(0, 70)}`)
      if (task.result) say(`    → ${task.result.replace(/\n/g, ' ').slice(0, 90)}`)
      say(`    群里续跑：继续任务 ${task.id} <补充内容>   |   结单：结单 ${task.id}`)
    }
  } else if ((counts.waiting_confirmation || 0) > 0) {
    say(`\n⚠ 有 ${counts.waiting_confirmation} 个挂起任务但取不到明细（gateway 不可达或缺 gateway secret）`)
  }

  if (health?.version?.codeStale) {
    say(`\n⚠ gateway 跑的是旧代码（${health.version.codeHash || '?'}，${diskLabel} ${health.version.diskCodeHash || '?'}）：${staleFix}`)
  }
  if (health?.version?.configStale) {
    say(`\n⚠ gateway 跑的是旧配置（${health.version.configHash || '?'}，磁盘 ${health.version.diskConfigHash || '?'}）：${staleFix}`)
  }
  if (worker?.codeStale) {
    say(`\n⚠ worker 跑的是旧代码（${worker.codeHash || '?'}，${diskLabel} ${health?.version?.diskCodeHash || '?'}）：${staleFix}`)
  }
  for (const warning of health?.warnings || []) say(`⚠ ${warning}`)
  for (const notice of health?.notices || []) say(`ℹ ${notice}`)

  const unhealthy = gatewayState !== 'running' || workerState !== 'running' ||
    (!draining && !deployWait && (health?.version?.codeStale || health?.version?.configStale)) ||
    (health?.pendingReceipts?.gaveUp || 0) > 0
  return { lines, exitCode: unhealthy ? 1 : 0 }
}

const readWatch = (runtimeDir) => {
  try {
    return JSON.parse(readFileSync(`${runtimeDir}/lark-bug-watch.json`, 'utf8'))
  } catch {
    return null
  }
}

const main = async () => {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  const env = process.env
  const { lines, exitCode } = renderStatus({
    ...parseStatusInput(input),
    pids: { gateway: env.LARK_STATUS_GATEWAY_PID || '', worker: env.LARK_STATUS_WORKER_PID || '', poller: env.LARK_STATUS_POLLER_PID || '' },
    gatewayUrl: env.LARK_STATUS_GATEWAY_URL || '',
    claudeAuth: env.LARK_STATUS_CLAUDE_AUTH || '',
    watch: readWatch(env.LARK_STATUS_RUNTIME_DIR),
    parkedRounds: Number(env.LARK_PARKED_REMIND_ROUNDS || 3),
  })
  process.stdout.write(`${lines.join('\n')}\n`)
  process.exitCode = exitCode
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
