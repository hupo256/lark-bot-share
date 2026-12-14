/**
 * 排空重启（从 livesite 移植，aven 2026-10-24；livesite 原设计见其 docs/livesite-self-healing.md §4）：
 * 运行分支上已提交的代码 / 磁盘上的配置和进程加载的不一样时，worker 不再领新任务，在飞的跑完就 `lark-bot restart`。
 * 原来只会打一行「已落后磁盘」警告，改完代码一直用旧代码跑到有人手动重启。
 * 「马上重启」会把跑了一半的任务作废重来，「等完全空闲」可能等一晚上，排空是折中：通常几分钟。
 *
 * 只有提交才上线（aven 11-14，docs/plan/plan-hardening-2026-11-14.md 第三节）：
 *   · 触发看提交（版本指纹按已提交的内容算，lib/lark-runtime-version），没提交的改动不触发；
 *   · 合并窗口：最后一次提交后 COMMIT_WINDOW_MS 没有新提交才往下走，窗口里照常领任务，连着提交几次只重启一次；
 *     排空满 DRAIN_SETTLE_CAP_MS 后不再为新提交等窗口（提交不停时排空走不完、队列压着没人领）；
 *   · 运行目录里还有没提交的源码 / 测试改动就不重启（自检会跑在半成品上，重启会把没自检过的东西带上线）：
 *     照常领任务等它提交，连续等满 DIRTY_NOTIFY_MS 私信一次列出文件；
 *   · 自检绿了再看一眼：自检期间又有新提交 / 新改动就不重启，按新的再来。线上跑的一定是自检过的提交。
 * 读不到 git（版本快照 codeBasis 不是 commit）时回落到原来的做法：磁盘内容变了就排空、最后改动后 settleMs 自检。
 *
 * 共用件走同一套（plan-hardening 5.3 ③）：ai-rules 里清单登记的共用逻辑库（进程内加载的）有新提交同样触发（版本快照的 sharedStale；
 * 命令行工具 / 规则 / 文档现起现读、提交即生效，11-28 起不触发，见 lib/lark-shared-version）；
 * 共用逻辑库有未提交改动同样不重启；自检除了全量单测再跑 ai-rules 的 shared-check（--no-bot），最前面先过重启前预检
 *（scripts/lark-shared-preflight.mjs，`lark-bot restart` 自己也跑它——预检不过 restart 会被拒，这里先知道就按自检红收口，
 * 不去发起注定被拒的重启）。发起了重启进程却一直没被换掉，重发 RESTART_MAX_ATTEMPTS 次为止，之后按红处理、私信一次。
 *
 * 重启前先自检：代码改了跑全量单测，配置改了做启动期同款校验；不过就不重启、只私信一次，继续用旧代码跑
 * （坏代码 / 坏配置上线比旧代码更糟：gateway 启动校验不过会直接起不来）。
 * 决策是纯函数（planDrainRestart），副作用（自检 / 发起重启 / 私信）由 createDrainRestart 注入，便于单测。
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, openSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadConfig, validateConfig } from './lark-config.mjs'
import { aiRulesRoot, larkBotRoot } from './lark-paths.mjs'
import { COMMIT_WINDOW_MS, dirtyWhere, listFiles, pendingDirtyFiles, staleCodeParts } from './lark-runtime-version.mjs'
import { SHARED_FILE_LABEL } from './lark-shared-version.mjs'
import { SIZE_BUDGET_TEST, overBudgetFiles, overBudgetText } from './lark-size-budget.mjs'
import { createTestTmp, entriesOf, LEAK_HINT, prefixSummary } from './lark-test-tmp.mjs'
import { lastSystemWakeAt } from './lark-power.mjs'
import { killGroup, trackGroup } from './lark-process-group.mjs'
import { recordSelfTestRun } from './lark-test-growth.mjs'

export { COMMIT_WINDOW_MS }
// 自检附加的逐文件报告器（node --test 按路径加载）
const TEST_RUN_REPORTER = join(larkBotRoot, 'lib', 'lark-test-reporter.mjs')
// 配置文件（和读不到 git 时的源码）最后改动后等这么久再自检：人可能还在存盘。
export const DEFAULT_SETTLE_MS = 60_000
// 运行目录有未提交改动、连续等了这么久还没提交：私信负责人一次（同一批文件只报一次，两次私信至少隔这么久）。
export const DIRTY_NOTIFY_MS = 30 * 60_000
const DIRTY_LIST_MAX = 10
// 发起重启后 launchd 应在几秒内 SIGTERM 本进程；超过这个时间还活着，说明 restart 没生效，允许再发一次。
export const RESTART_OVERDUE_MS = 3 * 60_000
// 排空最多为新提交等这么久（aven 11-26）：排空中又来提交原本接着等下一个合并窗口，几个会话轮流每 5–10 分钟提交一次，
// 17:13 开始的排空 40 分钟走不完，排空里只接分类，PR-02374 的答疑 / 改码单一直没人领。满这么久就不再等窗口，
// 自检已提交的那版就重启（之后的提交下一轮再上；自检期间又来提交仍不重启，线上跑的还是自检过的）。
export const DRAIN_SETTLE_CAP_MS = 10 * 60_000
// 合并窗口拉到 10 分钟后（aven 12-01）：一直有人每几分钟提交一次，窗口就一直过不去。从这一轮第一次看到「有提交待上线」起满这么久，
// 不再等窗口，照常往下走（运行目录干净 → 排空 → 自检）；之后的提交下一轮再上。
export const COMMIT_WAIT_CAP_MS = 30 * 60_000
// 排空满 DRAIN_SETTLE_CAP_MS 后，在飞的只剩可打断的 PTC 单（正在跑 claude 执行器那一趟，lib/lark-resumable）就不再等它们（aven 12-01，
// docs/plan/plan-ptc-resume-2026-12-01.md §2.4）：PTC 单一跑两小时，原来新代码要等它跑完才上得去；打断后重启交还，新进程续原会话接着做（12-01 PR-02838 实测续上）。
// 同一版最多发起这么多次重启；都没生效（restart 被重启前预检拒了、launchd 出问题）就按红处理，不再每几分钟自检一轮地重发。
export const RESTART_MAX_ATTEMPTS = 2
// 共用件检查 / 重启前预检没过时，私信和日志里带它输出的最后几行。
const CHECK_TAIL_LINES = 8
// 自检超时 ≠ 测试红（livesite 10-30 教训 #100：机器负载 55 时全量单测跑满 5 分钟被判红，bot 一直停在旧代码，要人手动 restart）：
// 超时先恢复领任务，隔 SELF_TEST_RETRY_MS 再试；同一版磁盘代码连续 SELF_TEST_MAX_TIMEOUTS 次超时才按红处理。
export const SELF_TEST_RETRY_MS = 5 * 60_000
export const SELF_TEST_MAX_TIMEOUTS = 3
// 自检红也先重跑一次（aven 11-12 体检「代码落后磁盘，排空重启没接手」：17:12、22:48 两次都是机器忙时时序用例挂了，单独重跑都绿，
// 红过的那版不再自检，线上一直卡旧代码）。同一版磁盘代码连续 SELF_TEST_MAX_REDS 次红才按红处理、私信、不再试。
export const SELF_TEST_MAX_REDS = 2

// 「这一版」的标识：代码指纹 + 配置指纹；提交口径下再带测试目录指纹——自检红过的那版，只修了测试的提交进来也要再试
// （代码指纹不含 __tests__，不带的话那版永远被跳过）。
const diskKeyOf = (version) => `${version?.diskCodeHash || ''}:${version?.diskConfigHash || ''}${version?.diskTestHash ? `:${version.diskTestHash}` : ''}`
// 自检绿了核「要上线的还是不是刚验的那版」：只看会进进程 / 自检验过的——代码（含共用逻辑库）、配置、bot 自己的测试。
// 不看共用件那半的测试指纹：它含 ai-rules 的规则文档这类现读现起的，提交即生效、不该挡上线（11-30：自检那两分多钟里 ai-rules 提交了一次
// rules/lark-outbound.md，自检绿了也判成「自检期间又有新提交」白跑一轮；规则两周改 27 次，赶上了就一直上不去）。
// diskKeyOf 仍带它：自检红了以后规则修好要能重试（failedKey / retryKey 比的是 diskKeyOf）。老快照没有 diskBotTestHash 时回落到总的。
const verifyKeyOf = (version) => `${version?.diskCodeHash || ''}:${version?.diskConfigHash || ''}:${version?.diskBotTestHash ?? version?.diskTestHash ?? ''}`
// 等着提交的文件：运行目录的源码 / 测试 + ai-rules 的共用逻辑库（带 ai-rules: 前缀）。内容口径（读不到 git）不拦。
const dirtyFilesOf = (version) => (version?.codeBasis === 'commit' ? pendingDirtyFiles(version) : [])

/**
 * 开关：配置 selfHeal.drainRestart=false 或环境 LARK_DRAIN_RESTART=0 关；
 * 只在 launchd 托管时开（plist 注入 LARK_LOG_FILE）：手工前台起的 worker 自己发起 restart 会和 launchd 双跑。
 */
export const drainRestartSwitch = ({ selfHeal = {}, env = process.env } = {}) => {
  if (selfHeal?.drainRestart === false || env.LARK_DRAIN_RESTART === '0') return { enabled: false, reason: '配置 / 环境关闭' }
  if (!env.LARK_LOG_FILE) return { enabled: false, reason: '非 launchd 托管' }
  return { enabled: true, reason: 'launchd 托管' }
}

/**
 * 纯决策。state：{ draining, failedKey, restartRequestedAt }（由调用方持有并按返回的 patch 更新）。
 * 返回 { action, reason, patch }：
 *   none           无事（磁盘与进程一致，或功能关闭）
 *   cancel-drain   排空中磁盘又改回来了 → 取消排空
 *   start-drain    该上线了 → 进入排空（不再领新任务）
 *   wait-inflight  排空中，等在飞任务跑完
 *   wait-settle    刚提交完不到 commitWindowMs（还可能接着提交）/ 配置刚存完不到 settleMs。提交口径下这一步在排空之前，
 *                  照常领任务；内容口径（读不到 git）下和原来一样在排空之后
 *   wait-dirty     运行目录还有未提交的源码 / 测试改动：不排空、不重启，照常领任务等它提交
 *   wait-restart   已发起重启，等 SIGTERM
 *   verify         该自检并重启了（调用方据结果更新 state）；interrupt = 这次要打断的可续做 PTC 单个数（排空满 DRAIN_SETTLE_CAP_MS、在飞的只剩它们）
 *   skip-failed    这版磁盘自检已红过，照旧跑旧代码，等下一次改动
 *   restart-failed 这版发起过 RESTART_MAX_ATTEMPTS 次重启都没生效：不再重发，记成红（之后 skip-failed）
 *   wait-retry     这版自检上次超时 / 第一次红，到 retryAfter 前照常干活，到点再排空重试
 */
export const planDrainRestart = ({ version, inFlight = 0, interruptible = 0, now = Date.now(), state = {}, settleMs = DEFAULT_SETTLE_MS, commitWindowMs = COMMIT_WINDOW_MS, enabled = true }) => {
  if (!enabled || !version) return { action: 'none', reason: enabled ? 'no version' : 'disabled' }
  const stale = Boolean(version.codeStale || version.configStale)
  if (!stale) {
    return state.draining
      ? { action: 'cancel-drain', reason: '磁盘又与进程一致', patch: { draining: false, restartRequestedAt: null } }
      : { action: 'none', reason: 'fresh' }
  }
  if (state.failedKey === diskKeyOf(version)) return { action: 'skip-failed', reason: '这版磁盘自检已红' }
  if (state.retryKey === diskKeyOf(version) && state.retryAfter && now < state.retryAfter) return { action: 'wait-retry', reason: '自检上次超时或红了一次，等会儿再试' }
  if (state.restartRequestedAt) {
    if (now - state.restartRequestedAt < RESTART_OVERDUE_MS) return { action: 'wait-restart', reason: '已发起重启' }
    if (state.restartKey === diskKeyOf(version) && state.restartAttempts >= RESTART_MAX_ATTEMPTS) {
      return { action: 'restart-failed', reason: `发起了 ${state.restartAttempts} 次重启都没生效`, patch: { restartRequestedAt: null, draining: false, failedKey: diskKeyOf(version) } }
    }
    return { action: 'verify', reason: 'restart 逾期未生效，重发', patch: { restartRequestedAt: null } }
  }
  const committed = version.codeBasis === 'commit'
  // staleSince：这一轮第一次看到待上线的时刻（tick 记，进程内）；满 COMMIT_WAIT_CAP_MS 不再为新提交等窗口。
  const waitedLong = committed && Number(state.staleSince) > 0 && now - Number(state.staleSince) >= COMMIT_WAIT_CAP_MS
  const drainedLong = Boolean(state.draining) && Number.isFinite(Number(state.drainingSince)) && Number(state.drainingSince) > 0 && now - Number(state.drainingSince) >= DRAIN_SETTLE_CAP_MS
  // 老快照只有 diskChangedAt（代码 / 配置里较新的那个）；新快照两样分开给，各等各的时长。
  const within = (changedAt, windowMs) => Number.isFinite(Date.parse(changedAt || '')) && now - Date.parse(changedAt) < windowMs
  const settling =
    (Boolean(version.codeStale) && within(version.codeChangedAt || version.diskChangedAt, committed ? commitWindowMs : settleMs)) ||
    (Boolean(version.configStale) && within(version.configChangedAt || version.diskChangedAt, settleMs))
  if (committed) {
    // 提交口径：先等合并窗口、等运行目录干净，这两步都照常领任务（排空中途又来了提交就接着排空等）；都过了才排空。
    if (settling && !drainedLong && !waitedLong) return { action: 'wait-settle', reason: version.codeStale ? '刚有新提交，等合并窗口' : '配置刚改完，等稳定' }
    const dirty = dirtyFilesOf(version)
    if (dirty.length) return { action: 'wait-dirty', reason: `${dirtyWhere(version)}还有 ${dirty.length} 个未提交的改动`, patch: { draining: false, dirtySince: state.dirtySince || now } }
  }
  if (!state.draining) return { action: 'start-drain', reason: committed && version.codeStale ? `有已提交的${staleCodeParts(version)}待上线` : version.codeStale ? '磁盘代码已更新' : '磁盘配置已更新', patch: { draining: true, drainingSince: now } }
  // 在飞的只剩可打断的 PTC 单、排空也满了：不再等，自检绿了重启时交还、新进程续原会话（interrupt 带给调用方，重启前按此刻再数）
  const interrupt = inFlight > 0 && drainedLong && inFlight <= interruptible ? inFlight : 0
  if (inFlight > 0 && !interrupt) return { action: 'wait-inflight', reason: `还有 ${inFlight} 个在飞${interruptible ? `（其中 ${interruptible} 个可续做的 PTC 单，排空满 ${DRAIN_SETTLE_CAP_MS / 60_000} 分钟后不再等）` : ''}` }
  const extra = interrupt ? { interrupt } : {}
  const why = interrupt ? `，打断 ${interrupt} 个可续做的 PTC 单（重启后续原会话接着做）` : ''
  if (settling && !(committed && (drainedLong || waitedLong))) return { action: 'wait-settle', reason: '磁盘刚改完，等稳定' }
  if (settling) return { action: 'verify', reason: drainedLong ? `排空已满 ${DRAIN_SETTLE_CAP_MS / 60_000} 分钟，不再等新提交的合并窗口${why}` : `有提交待上线已满 ${COMMIT_WAIT_CAP_MS / 60_000} 分钟，不再等新提交的合并窗口${why}`, ...extra }
  if (interrupt) return { action: 'verify', reason: `排空已满 ${DRAIN_SETTLE_CAP_MS / 60_000} 分钟${why}`, ...extra }
  return { action: 'verify', reason: committed ? '0 在飞、合并窗口已过、运行目录干净' : '0 在飞且磁盘已稳定' }
}

// 从 node --test 的 spec 输出里摘失败项：只看「✖ failing tests:」那一节（不要文件级 ✖ 和节标题）。
// 合并过的用例报错里每个失败段是一行「▶ 原用例标题 ◀ 说明」（livesite 的 support/steps.mjs 格式，本仓暂无，
// 留着通用解析无害），摘出前几段的原标题；普通用例取报错第一行。没有那一节时退回所有 ✖ 行。
export const pickFailingTests = (stdout, { limit = 5, stepLimit = 3 } = {}) => {
  const lines = String(stdout || '').split('\n')
  const start = lines.findIndex((line) => /^✖ failing tests:/.test(line))
  if (start < 0) return lines.filter((line) => /^✖ /.test(line)).slice(0, limit)
  const out = []
  for (let i = start + 1; i < lines.length && out.length < limit; i += 1) {
    if (!/^✖ /.test(lines[i])) continue
    const steps = []
    let message = ''
    for (let j = i + 1; j < lines.length && !/^(✖ |test at )/.test(lines[j]); j += 1) {
      const step = lines[j].match(/^\s+▶ (.+?) ◀/)
      if (step) steps.push(step[1].trim().slice(0, 80))
      else if (!message && /^\s+\S/.test(lines[j]) && !/^\s+at /.test(lines[j])) message = lines[j].trim().slice(0, 120)
    }
    const detail = steps.length ? steps.slice(0, stepLimit).join(' / ') + (steps.length > stepLimit ? ` / 另 ${steps.length - stepLimit} 段` : '') : message
    out.push(detail ? `${lines[i].trim()} → ${detail}` : lines[i].trim())
  }
  return out
}

// bot 自己跑单测时的子进程环境：去掉全部 LARK_* 实例变量（launchd 注入的 LARK_LOG_FILE、gateway 密钥、
// claude.env 里可能写的 LARK_RUNTIME_DIR / 端口 / 超时……），测试结果不随跑在哪套实例里变；
// 也去掉 NODE_TEST_CONTEXT（本进程若跑在 node --test 下，子 node --test 会改走序列化通道、不出 spec 摘要）。
export const hermeticTestEnv = (env = process.env) =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('LARK_') && key !== 'NODE_TEST_CONTEXT'))

// 超时只算机器醒着的时间（aven 11-26：夜里笔记本用电池休眠，DarkWake 每 15 分钟醒二十来秒，自检子进程跟着被挂起，
// 墙钟超时在睡眠里耗光，连着 3 次「自检超时」被判红、线上卡旧代码；醒着跑单测 13 秒、共用件 2 秒）。
// 每 AWAKE_TICK_MS 看一眼墙钟；两拍间隔超过 SLEEP_GAP_MS 时查一次机器最近一次被唤醒的时刻（macOS kern.waketime）：落在这段间隔里才算睡过，
// 这段只记一拍醒着、其余记进 sleptMs；不在（系统忙——worker 是 launchd ProcessType=Background，负载一高定时器被合并拉长）照算醒着。
// 11-26 09:15 负载 67 时只看间隔把忙当成睡，自检跑了 30 分钟超时一直没触发。node 的 hrtime 在这台 Mac 上睡眠时也走，分不出睡眠，所以查系统记录。
export const AWAKE_TICK_MS = 1000
export const SLEEP_GAP_MS = 15_000
// 纯函数。wokeAt：机器最近一次被唤醒的时刻（lib/lark-power lastSystemWakeAt，间隔大时调用方去取；读不到 null 按没睡过）。
export const awakeStep = ({ awakeMs, sleptMs, last }, t, { tickMs = AWAKE_TICK_MS, sleepGapMs = SLEEP_GAP_MS, wokeAt = null } = {}) => {
  const gap = Math.max(0, t - last)
  if (gap <= sleepGapMs) return { awakeMs: awakeMs + gap, sleptMs, last: t }
  const woke = wokeAt
  return woke != null && woke > last && woke <= t ? { awakeMs: awakeMs + tickMs, sleptMs: sleptMs + gap - tickMs, last: t } : { awakeMs: awakeMs + gap, sleptMs, last: t }
}

// 异步跑子进程（worker 主循环和心跳不能被同步调用卡住）。detached + 杀进程组：超时 / abort / 本进程退出时测试孙进程一起死。
// 排空自检与自修验收共用（lark-self-fix-run 从这里 re-export）。tail 只留最后 tailMax 字。
// timeoutMs 按醒着的时间算（见 awakeStep）；返回的 sleptMs > 0 = 跑的过程中机器睡过，结果（尤其时序用例红）不可信。
export const runCommand = ({ cmd = process.execPath, args = [], cwd, env = hermeticTestEnv(), timeoutMs = 0, signal = null, tailMax = 4000 }) =>
  new Promise((resolve) => {
    let tail = ''
    let timedOut = false
    let clock = { awakeMs: 0, sleptMs: 0, last: Date.now() }
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    const untrack = trackGroup(child) // 本进程退出时整组杀（lib/lark-process-group）
    const keep = (chunk) => {
      tail = (tail + chunk).slice(-tailMax)
    }
    const kill = () => killGroup(child, 'SIGKILL')
    const tickMs = timeoutMs > 0 ? Math.min(AWAKE_TICK_MS, timeoutMs) : AWAKE_TICK_MS
    let stepping = false
    const timer = setInterval(async () => {
      if (stepping) return
      stepping = true
      const t = Date.now()
      const wokeAt = t - clock.last > SLEEP_GAP_MS ? await lastSystemWakeAt().catch(() => null) : null
      clock = awakeStep(clock, t, { tickMs, wokeAt })
      stepping = false
      if (timeoutMs > 0 && !timedOut && clock.awakeMs >= timeoutMs) {
        timedOut = true
        kill()
      }
    }, tickMs)
    signal?.addEventListener('abort', kill, { once: true })
    const done = (code, extra = '') => {
      untrack()
      clearInterval(timer)
      clock = awakeStep(clock, Date.now(), { tickMs })
      signal?.removeEventListener('abort', kill)
      resolve({ ok: code === 0 && !timedOut, code, timedOut, sleptMs: clock.sleptMs, tail: `${tail}${extra}` })
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    child.on('error', (error) => done(null, String(error?.message || error).slice(0, 160)))
    child.on('close', (code) => done(code))
  })

// 默认自检（代码）：跑全量单测（与 scripts/test-all.mjs 同一组文件，只少体量预算那个；不卡运行时间预算：机器忙时变慢不该让 bot 起不来）。
// 体量超线只点名、不算红（12-10，lib/lark-size-budget）：合并前的 test-affected / test-all 照样拦，这里再拦就是新代码上不去。
// 超时 10 分钟：worker 在后台档里跑，平时 130–300 秒，原来 5 分钟的线贴着上沿，12-09 17:12 连着 3 次超时被判红。
// 异步子进程（原 spawnSync 卡住 worker 事件循环 8–11 秒、心跳不更新，10-24 沙箱试跑发现）。
// 另挂一个报告器（lib/lark-test-reporter）把逐文件的测试数写到临时文件，跑完记进测试增长账（lib/lark-test-growth，aven 12-02，只报不拦；记账失败不影响自检结论）。
// 子进程的 TMPDIR 指到本次自检的临时总目录（lib/lark-test-tmp，和 scripts/test-all 同一套，12-02）：测试漏删的临时目录落在里面，
// 跑完点名还剩什么（只记日志，不改判红绿），然后整个删掉——一天十几次自检不再往系统临时目录里攒。
export const runSelfTests = async ({ root = larkBotRoot, timeoutMs = 10 * 60_000, record = recordSelfTestRun, log = console.log } = {}) => {
  const files = readdirSync(join(root, '__tests__')).filter((name) => name.endsWith('.test.mjs') && name !== SIZE_BUDGET_TEST).map((name) => `__tests__/${name}`)
  const over = overBudgetFiles({ root })
  if (over.length) log(`[lark-worker] 排空重启：体量超线，不挡上线，下次改动前先拆：${overBudgetText(over)}`)
  const reportFile = join(tmpdir(), `lark-bot-selftest-${process.pid}-${Date.now()}.jsonl`)
  const started = Date.now()
  const reporters = ['--test-reporter=spec', '--test-reporter-destination=stdout', `--test-reporter=${TEST_RUN_REPORTER}`, `--test-reporter-destination=${reportFile}`]
  const testTmp = createTestTmp()
  let run
  try {
    run = await runCommand({ args: ['--test', ...reporters, ...files], cwd: root, env: { ...hermeticTestEnv(), TMPDIR: testTmp.root }, timeoutMs, tailMax: 256 * 1024 })
    const left = entriesOf(testTmp.root)
    if (left.length) log(`[lark-worker] 排空重启：自检留下临时目录 ${left.length} 个（${LEAK_HINT}，已删）：${prefixSummary(left)}`)
  } finally {
    testTmp.remove()
  }
  await Promise.resolve(record({ root, run, reportFile, wallMs: Date.now() - started })).catch(() => {})
  const summary = run.tail.split('\n').filter((line) => /^ℹ (tests|pass|fail) /.test(line)).join(' ')
  const fallback = run.timedOut ? `超时（${timeoutMs}ms）` : `exit ${run.code}`
  return { ok: run.ok, timedOut: run.timedOut, sleptMs: run.sleptMs || 0, summary: summary || fallback, failing: pickFailingTests(run.tail) }
}

// 默认自检（配置）：JSON 能解析 + 启动期同款结构校验（gateway / poller 启动时校验不过会直接拒绝启动）。
export const checkConfigFile = (configPath) => {
  let config
  try {
    config = loadConfig(configPath)
  } catch (error) {
    return { ok: false, summary: `配置读不了：${String(error?.message || error).slice(0, 160)}`, failing: [] }
  }
  const { errors } = validateConfig(config)
  if (errors.length) return { ok: false, summary: `配置校验 ${errors.length} 条不过`, failing: errors.slice(0, 5) }
  return { ok: true, summary: '配置校验通过', failing: [] }
}

// 默认重启：脱离本进程组起 `lark-bot restart`（脚本会 bootout worker → 本进程收 SIGTERM 优雅退出 → start）。
// 输出追加到 worker.log（LARK_LOG_FILE），没有就丢弃。
export const requestRestartViaScript = ({ root = larkBotRoot, logFile = process.env.LARK_LOG_FILE } = {}) => {
  let out = 'ignore'
  try {
    if (logFile) out = openSync(logFile, 'a')
  } catch {
    out = 'ignore'
  }
  // LARK_BOT_ROOT 钉成本进程所在的仓：脚本缺省控制 ~/github/lark-bot，从别的目录跑的 worker 不能去重启生产那套。
  const child = spawn('/bin/bash', [join(root, 'scripts', 'lark-bot'), 'restart'], {
    cwd: root,
    env: { ...process.env, LARK_BOT_ROOT: root },
    detached: true,
    stdio: ['ignore', out, out],
  })
  child.unref()
  return child.pid
}

const tailLines = (text) => String(text || '').split('\n').map((line) => line.trimEnd()).filter(Boolean).slice(-CHECK_TAIL_LINES)

// 默认自检（共用件）：ai-rules 的检查命令，--no-bot = 契约（库的导出名 / 命令行工具语法 / 规则标题…）+ ai-rules 自己的测试，约 1 秒；
// bot 这边用到共用件的测试已经在全量单测里。脚本不在（ai-rules 还没有这条命令的机器）返回 null = 跳过。
export const runSharedCheck = async ({ root = aiRulesRoot, timeoutMs = 2 * 60_000, log = console.log } = {}) => {
  const script = join(root, 'scripts', 'shared-check.mjs')
  if (!existsSync(script)) {
    log(`[lark-worker] 排空重启：共用件检查脚本不在（${script}），跳过这一项`)
    return null
  }
  const run = await runCommand({ args: [script, '--no-bot'], cwd: root, timeoutMs, tailMax: 16 * 1024 })
  if (run.ok) return { ok: true, summary: '共用件检查通过', failing: [] }
  const summary = run.timedOut ? `共用件检查超时（${timeoutMs}ms）` : `共用件检查没过（ai-rules 的 shared-check --no-bot，exit ${run.code}）`
  return { ok: false, timedOut: run.timedOut, sleptMs: run.sleptMs || 0, summary, failing: tailLines(run.tail) }
}

// 默认重启前预检：和 `lark-bot restart` 跑的是同一个脚本、同一份环境（scripts/lark-shared-preflight.mjs）。
export const runSharedPreflight = async ({ root = larkBotRoot, timeoutMs = 60_000 } = {}) => {
  const run = await runCommand({ args: [join(root, 'scripts', 'lark-shared-preflight.mjs')], cwd: root, env: { ...process.env, LARK_BOT_ROOT: root }, timeoutMs, tailMax: 16 * 1024 })
  if (run.ok) return { ok: true, summary: '重启前预检通过', failing: [] }
  const summary = run.timedOut ? `重启前预检超时（${timeoutMs}ms）` : `重启前预检没过（共用件加载不了，lark-bot restart 会被拒；exit ${run.code}）`
  return { ok: false, timedOut: run.timedOut, sleptMs: run.sleptMs || 0, summary, failing: tailLines(run.tail) }
}

// 合并几路自检：先过重启前预检（不过的话 restart 一定被拒，不白跑两分多钟单测）；代码 / 共用件变了跑单测 + 共用件检查，
// 配置改了校验配置，都变了都做。
const selfCheck = async ({ snapshot, runTests, checkConfig, configPath, checkShared, preflight }) => {
  const pre = await preflight()
  if (!pre.ok) return { ok: false, testsOnlyRed: false, timedOut: Boolean(pre.timedOut), sleptMs: pre.sleptMs || 0, summary: pre.summary, failing: pre.failing || [] }
  const tests = snapshot.codeStale ? await runTests() : null
  const shared = snapshot.codeStale ? await checkShared() : null
  const config = snapshot.configStale ? checkConfig(configPath) : null
  const results = [tests, shared, config].filter(Boolean)
  return {
    ok: results.every((item) => item.ok),
    // 只有单测红（共用件检查、配置都没红）才值得隔一会儿重跑：那两样是确定性的，重跑也一样。
    testsOnlyRed: Boolean(tests && !tests.ok && !tests.timedOut) && results.every((item) => item === tests || item.ok),
    timedOut: results.some((item) => item.timedOut),
    sleptMs: results.reduce((sum, item) => sum + (item.sleptMs || 0), 0),
    summary: results.map((item) => item.summary).join('；'),
    failing: results.flatMap((item) => item.failing || []),
  }
}

// 日志里「从哪版变到哪版」：改了什么打什么的哈希（只改配置时原来打的是代码哈希「a → a」，看不出变化）。
const staleHashes = (snapshot) =>
  [
    // 版本快照把 bot 自己的代码和共用件（ai-rules）分开给时各打各的；老快照只有总的。
    (snapshot.botCodeStale ?? snapshot.codeStale) && `代码 ${snapshot.botCodeHash ?? snapshot.codeHash} → ${snapshot.diskBotCodeHash ?? snapshot.diskCodeHash}`,
    snapshot.sharedStale && `共用件 ${snapshot.sharedHash} → ${snapshot.diskSharedHash}`,
    snapshot.configStale && `配置 ${snapshot.configHash} → ${snapshot.diskConfigHash}`,
  ].filter(Boolean).join('，')

// 等未提交改动的私信：列出文件（最多 DIRTY_LIST_MAX 个）。纯函数。
export const dirtyWaitText = ({ snapshot, files, waitedMs, root = larkBotRoot, sharedRoot = aiRulesRoot }) => {
  const shown = files.slice(0, DIRTY_LIST_MAX).map((file) => `- ${file}`)
  const more = files.length > DIRTY_LIST_MAX ? [`- …另外 ${files.length - DIRTY_LIST_MAX} 个`] : []
  const shared = files.some((file) => file.startsWith(SHARED_FILE_LABEL))
  return [
    `⚠ lark-bot 有改动等上线（${staleHashes(snapshot)}），但运行目录 ${root} 里还有 ${files.length} 个没提交的源码 / 测试改动，已经等了 ${Math.floor(waitedMs / 60_000)} 分钟，没重启、还在跑旧代码：`,
    ...shown,
    ...more,
    ...(shared ? [`（${SHARED_FILE_LABEL} 开头的是与 PTC 共用的逻辑库，在 ${sharedRoot}，到那边提交）`] : []),
    '提交或撤掉它们之后会自动自检、重启（期间照常干活）；要立刻生效手动 lark-bot restart。',
  ].join('\n')
}

/**
 * 有状态的驱动：每轮主循环调一次 tick({ inFlight })。
 * deps：version（createRuntimeVersion 的实例：refresh / observe）、configPath、runTests、checkConfig、
 * checkShared（共用件检查，返回 null = 跳过）、preflight（重启前预检）、requestRestart、notify(text, { idempotencyKey })、log、now。
 */
export const createDrainRestart = ({
  version,
  configPath,
  enabled = true,
  settleMs = DEFAULT_SETTLE_MS,
  commitWindowMs = COMMIT_WINDOW_MS,
  root = larkBotRoot,
  sharedRoot = aiRulesRoot,
  runTests = runSelfTests,
  checkConfig = checkConfigFile,
  checkShared = () => runSharedCheck({ root: sharedRoot, log }),
  preflight = () => runSharedPreflight({ root }),
  requestRestart = requestRestartViaScript,
  notify = async () => {},
  log = console.log,
  now = Date.now,
  // 现在在飞几个（worker 传 getter）：自检放后台跑时，绿了要按「此刻」判能不能重启——自检那两分多钟里分类可能又领了几条。
  inFlightNow = null,
  // 现在在飞里有几个可打断的 PTC 单（worker 传 getter，lib/lark-resumable）：决定打断后，自检绿了按此刻再数——那一趟跑完进了收尾就不能打断了。
  interruptibleNow = null,
}) => {
  const state = { verifying: false, verifiedKey: null, lastInFlight: 0, lastInterruptible: 0, interrupting: 0, draining: false, drainingSince: null, failedKey: null, restartRequestedAt: null, retryKey: null, retryAfter: null, timeouts: 0, redKey: null, reds: 0, dirtySince: null, dirtyNotifiedKey: null, dirtyNotifiedAt: null, waiting: null, restartKey: null, restartAttempts: 0 }
  const apply = (patch) => Object.assign(state, patch || {})
  // 做决定前要最新的版本快照（refresh 等 git 读完）；测试桩 / 老接口只有 observe。
  const readVersion = async () => (version.refresh ? version.refresh() : version.observe())

  const runVerify = async (snapshot) => {
    const diskKey = diskKeyOf(snapshot)
    // 这版已经自检绿过、只是当时还有在飞（后台自检期间领的分类）：不再跑一遍，直接往下核版本、发起重启。
    const check = state.verifiedKey === diskKey ? { ok: true, summary: '这版已自检绿' } : await selfCheck({ snapshot, runTests, checkConfig, configPath, checkShared, preflight })
    // 没过、但跑的过程中机器睡过（合盖 / 夜里休眠）：超时和时序用例红都不可信，这次不计数，醒着再试。
    if (!check.ok && check.sleptMs > 0) {
      apply({ draining: false, retryKey: diskKey, retryAfter: now() + SELF_TEST_RETRY_MS })
      log(`[lark-worker] 排空重启：自检没过，但期间机器休眠过约 ${Math.round(check.sleptMs / 60_000)} 分钟，这次不算，先照常干活，${SELF_TEST_RETRY_MS / 60_000} 分钟后再试。${check.summary}`)
      return
    }
    const timeouts = check.timedOut ? (state.retryKey === diskKey ? state.timeouts : 0) + 1 : 0
    if (!check.ok && check.timedOut && timeouts < SELF_TEST_MAX_TIMEOUTS) {
      apply({ draining: false, retryKey: diskKey, retryAfter: now() + SELF_TEST_RETRY_MS, timeouts })
      log(`[lark-worker] 排空重启：自检超时（第 ${timeouts} 次，多半是机器忙），先照常干活，${SELF_TEST_RETRY_MS / 60_000} 分钟后再试`)
      return
    }
    const reds = check.testsOnlyRed ? (state.redKey === diskKey ? state.reds : 0) + 1 : 0
    if (check.testsOnlyRed && reds < SELF_TEST_MAX_REDS) {
      apply({ draining: false, retryKey: diskKey, retryAfter: now() + SELF_TEST_RETRY_MS, timeouts: 0, redKey: diskKey, reds })
      log(`[lark-worker] 排空重启：自检红（第 ${reds} 次，可能是机器忙时时序用例不稳），先照常干活，${SELF_TEST_RETRY_MS / 60_000} 分钟后重跑一次。${check.summary}${check.failing.length ? `；红：${check.failing.join(' / ')}` : ''}`)
      return
    }
    apply({ retryKey: null, retryAfter: null, timeouts: 0, redKey: null, reds: 0 })
    if (check.timedOut) check.summary = `连续 ${timeouts} 次自检超时（机器一直很忙，或有用例卡死）：${check.summary}`
    if (!check.ok) {
      apply({ failedKey: diskKey, draining: false })
      const failingText = check.failing.length ? `\n${check.failing.join('\n')}` : ''
      // 红的项也进 worker.log：没配 notifyOpenId 时这是唯一出口，配了也方便排查时翻。
      log(`[lark-worker] 排空重启：自检红，不重启。${check.summary}${check.failing.length ? `；红：${check.failing.join(' / ')}` : ''}`)
      const again = check.testsOnlyRed ? `（隔 ${SELF_TEST_RETRY_MS / 60_000} 分钟重跑也是红）` : ''
      const committed = snapshot.codeBasis === 'commit'
      const text = `⚠ lark-bot ${committed ? '新提交的代码 / 改过的配置' : '磁盘上的代码 / 配置改了但'}自检没过${again}，没重启、还在跑旧代码（${snapshot.codeHash}）。${check.summary}${failingText}\n修好再${committed ? '提交' : '存盘'}会自动再试。`
      await notify(text, { idempotencyKey: `drain-red-${diskKey}` }).catch((error) => log(`[lark-worker] 排空重启：私信失败（忽略）：${String(error).slice(0, 120)}`))
      return
    }
    // 自检要跑两分多钟：这期间又有新提交 / 运行目录又脏了，刚才验的就不是要上线的那一版，不重启，按新的再来。
    const after = await readVersion()
    const moved = verifyKeyOf(after) !== verifyKeyOf(snapshot)
    if (moved || dirtyFilesOf(after).length) {
      log(`[lark-worker] 排空重启：自检绿（${check.summary}），但自检期间${moved ? '又有新提交 / 配置又改了' : '运行目录出现未提交的改动'}，这次不重启，按新的再走一遍`)
      return
    }
    // 决定了打断（state.interrupting）：此刻还在跑执行器的 PTC 单不算忙；跑完进了收尾的照样算，等它
    const resumable = state.interrupting ? (interruptibleNow ? interruptibleNow() : state.lastInterruptible) : 0
    const busy = (inFlightNow ? inFlightNow() : state.lastInFlight) - resumable
    if (busy > 0) {
      apply({ verifiedKey: diskKey })
      log(`[lark-worker] 排空重启：自检绿（${check.summary}），自检期间又领了 ${busy} 个，等它们跑完再重启`)
      return
    }
    apply({ verifiedKey: null })
    const pid = requestRestart()
    apply({ restartRequestedAt: now(), restartKey: diskKey, restartAttempts: (state.restartKey === diskKey ? state.restartAttempts : 0) + 1 })
    log(`[lark-worker] 排空重启：自检绿（${check.summary}），已发起 lark-bot restart（pid ${pid ?? '?'}），等 SIGTERM${resumable ? `；打断 ${resumable} 个在跑的 PTC 单，重启后续原会话接着做` : ''}`)
  }

  // detachVerify：自检（预检 + 全量单测 + 共用件检查，两分多钟）放后台跑、tick 立刻返回，worker 主循环不被卡住，
  // 自检期间照样接分类（aven 11-26 看前台线上数据：三条 @bot 赶上自检，排队 2–4 分钟才开始分类）。
  // 后台自检没跑完时再 tick 直接返回 verifying，不重复起。
  const tick = async ({ inFlight = 0, interruptible = 0, detachVerify = false } = {}) => {
    apply({ lastInFlight: inFlight, lastInterruptible: interruptible })
    if (state.verifying) return { action: 'verifying', reason: '后台自检中' }
    const snapshot = await readVersion()
    const before = { draining: state.draining, waitingDirty: Boolean(state.dirtySince) }
    // 「有提交待上线」从哪一刻起（COMMIT_WAIT_CAP_MS 的起点）：磁盘与进程一致了就清零。
    const stale = Boolean(snapshot?.codeStale || snapshot?.configStale)
    if (stale && !state.staleSince) apply({ staleSince: now() })
    else if (!stale && state.staleSince) apply({ staleSince: null })
    const plan = planDrainRestart({ version: snapshot, inFlight, interruptible, now: now(), state, settleMs, commitWindowMs, enabled })
    apply({ ...plan.patch, interrupting: plan.action === 'verify' ? plan.interrupt || 0 : 0 })
    // 还没排空、在等什么（给心跳）：排空中途等窗口的算排空，不算在等。
    apply({ waiting: plan.action === 'wait-dirty' ? 'dirty' : plan.action === 'wait-settle' && !state.draining ? 'settle' : null })
    // 「连续等」的起点：运行目录干净了（或不用上线了）就清零，下次再脏重新计时。
    if (plan.action !== 'wait-dirty' && state.dirtySince && !(dirtyFilesOf(snapshot).length && (snapshot.codeStale || snapshot.configStale))) apply({ dirtySince: null })
    switch (plan.action) {
      case 'start-drain':
        log(`[lark-worker] 排空重启：${plan.reason}（${staleHashes(snapshot)}），不再领新任务，在飞 ${inFlight} 个跑完即重启`)
        break
      case 'cancel-drain':
        log('[lark-worker] 排空重启：磁盘又与进程一致，取消排空')
        break
      case 'restart-failed': {
        const diskKey = diskKeyOf(snapshot)
        log(`[lark-worker] 排空重启：${plan.reason}（进程没被换掉：重启前预检拒了，或 launchd 没动），这一版不再重发，照常干活`)
        const text = `⚠ lark-bot 自检过了、也发起了 lark-bot restart（${state.restartAttempts} 次），但进程一直没被换掉，还在跑旧代码（${snapshot.codeHash}）。多半是重启前预检拒了，或 launchd 出了问题：看 worker.log 里 lark-bot restart 的输出。这一版不再重试；修好后再提交会自动再试，或手动 lark-bot restart。`
        await notify(text, { idempotencyKey: `drain-restart-failed-${diskKey}` }).catch((error) => log(`[lark-worker] 排空重启：私信失败（忽略）：${String(error).slice(0, 120)}`))
        break
      }
      case 'wait-dirty': {
        const files = dirtyFilesOf(snapshot)
        const key = files.join('\n')
        const waitedMs = now() - state.dirtySince
        if (before.draining || !before.waitingDirty) log(`[lark-worker] 排空重启：${plan.reason}（${listFiles(files, 5)}），先不重启（${staleHashes(snapshot)} 等它们提交），照常领任务`)
        const notifiedAgoMs = state.dirtyNotifiedAt == null ? DIRTY_NOTIFY_MS : now() - state.dirtyNotifiedAt
        if (waitedMs >= DIRTY_NOTIFY_MS && notifiedAgoMs >= DIRTY_NOTIFY_MS && key !== state.dirtyNotifiedKey) {
          apply({ dirtyNotifiedKey: key, dirtyNotifiedAt: now() })
          const idempotencyKey = `drain-dirty-${createHash('sha1').update(key).digest('hex').slice(0, 16)}`
          log(`[lark-worker] 排空重启：未提交的改动已等 ${Math.floor(waitedMs / 60_000)} 分钟，私信负责人（${files.length} 个文件）`)
          await notify(dirtyWaitText({ snapshot, files, waitedMs, root, sharedRoot }), { idempotencyKey }).catch((error) => log(`[lark-worker] 排空重启：私信失败（忽略）：${String(error).slice(0, 120)}`))
        }
        break
      }
      case 'verify': {
        if (!detachVerify) {
          await runVerify(snapshot)
          break
        }
        apply({ verifying: true })
        runVerify(snapshot)
          .catch((error) => log(`[lark-worker] 排空重启：后台自检异常（忽略，下轮再判）：${String(error?.message || error).slice(0, 160)}`))
          .finally(() => apply({ verifying: false }))
        break
      }
      default:
        break
    }
    return plan
  }

  // drainingSince / restartRequested 给 worker 的领任务口径用（lib/lark-claim-policy：排空初期仍接分类和只读答疑）。
  // waiting：有改动等上线、还没排空时在等什么（'settle' 合并窗口 / 'dirty' 未提交改动），给心跳用。
  return { tick, isDraining: () => state.draining, verifying: () => state.verifying, waiting: () => state.waiting, drainingSince: () => (state.draining ? state.drainingSince ?? null : null), restartRequested: () => Boolean(state.restartRequestedAt), state }
}
