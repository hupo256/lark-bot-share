/**
 * AI 子进程「卡住」其实是机器睡着了（合盖）：不占瞬时重试次数，等真醒了再续会话（lib/lark-ai-executor.mjs 的重试循环用）。
 *
 * 11-26 量的（审计里的「[worker] … idle」杀点 + worker.log 退避行，对 `pmset -g log` 的 Sleep / DarkWake / Wake；pmset 只留到 11-20）：
 * 11-20～26 共 15 次 AI 空闲被杀，全部落在合盖睡眠里，没有一次是醒着时 API 卡住。node 的定时器按含睡眠的时钟走，合盖超过空闲阈值
 *（5 分钟）后，第一次 Power Nap 半醒（DarkWake，只醒十几秒）就判卡死、杀掉、退避两秒立刻续会话——新进程十几秒后跟着机器又睡过去，
 * 下一次半醒再被杀。12 次重试里 9 次起在半醒窗口里白起；3 次重试额度一夜烧完、整单判失败的 3 单（11-24、11-25 PR-02374 test 复测，
 * 11-26 自修工单），复测是早上整单重跑。硬超时（30 分钟，同样含睡眠）也一样：11-26 半醒时领的 bug 分诊睡过去，半醒时超时判失败。
 *
 * 做法：被杀 / 超时 / 瞬时出错之后，先看从最后一次有动静到现在机器睡没睡过（sysctl kern.sleeptime，lib/lark-power）：
 *   · 睡过：这次不算瞬时重试（不扣 maxAttempts、不退避），等醒稳——盖子开着就是真醒了立刻续；盖子合着（半醒 / 外接屏合盖用）
 *     就等 AWAKE_STABLE_MS，这段时间里没再睡过才算醒稳。最多 SLEEP_RESUME_MAX 次，多了照常走瞬时重试。
 *   · 没睡过：原样走瞬时重试（这类没出现过，阈值不动，按「不编前提」不提前收紧）。
 * 非 macOS / 读不到睡眠时刻：一律按没睡过，行为与原来一样。
 */

import { delay } from './lark-ai-exit-error.mjs'
import { isLidClosed, lastSystemSleepAt } from './lark-power.mjs'

export const SLEEP_RESUME_MAX = Math.max(0, Number(process.env.LARK_AI_SLEEP_RESUME_MAX || 6))
// 半醒窗口实测 2～23 秒就又睡过去（11-24～26 pmset），30 秒里没再睡算醒稳。
export const AWAKE_STABLE_MS = Math.max(0, Number(process.env.LARK_AI_AWAKE_STABLE_MS || 30_000))
// 合盖一整夜也照等；等太久（周末）就不等了，交回原来的瞬时重试。
const MAX_WAIT_MS = 24 * 3600_000

// kern.sleeptime 只到秒：入睡与最后一个事件同一秒时向下取整会早于 since，放宽 1 秒。
const sleptAfter = (sleepAt, since) => sleepAt != null && sleepAt >= since - 1000

export const defaultSleepProbe = {
  lastSleepAt: () => lastSystemSleepAt({ maxAgeMs: 0 }),
  lidClosed: () => isLidClosed({ maxAgeMs: 0 }),
  now: Date.now,
  wait: delay,
}

// 等真醒：盖子开着 → 'lid-open'；合盖但 stableMs 里没再睡 → 'stable'；被打断 → 'aborted'；等满 → 'gave-up'。
export const waitUntilAwake = async ({ probe = defaultSleepProbe, signal, stableMs = AWAKE_STABLE_MS, maxWaitMs = MAX_WAIT_MS } = {}) => {
  const started = probe.now()
  while (probe.now() - started < maxWaitMs) {
    if (signal?.aborted) return 'aborted'
    if (!(await probe.lidClosed())) return 'lid-open'
    const windowStart = probe.now()
    await probe.wait(stableMs, signal)
    if (signal?.aborted) return 'aborted'
    if (!sleptAfter(await probe.lastSleepAt(), windowStart)) return 'stable'
  }
  return 'gave-up'
}

// 这次失败是不是睡眠造成的：只看空闲被杀 / 硬超时 / 瞬时出错这三种（API 永久错误、被人手动杀不算），且 since 之后机器睡过。
// 是就等醒稳、记一行审计 + 一行 worker.log，返回 true；不是（或额度用完 / 等不到 / 被打断）返回 false，执行器照原逻辑走。
export const sleepInterruption = async ({ error, since, resumes = 0, signal, executor = 'claude', probe = defaultSleepProbe, stableMs, maxWaitMs, audit = () => {}, log = console.warn } = {}) => {
  if (signal?.aborted || resumes >= SLEEP_RESUME_MAX) return false
  if (!(error?.idle || error?.timedOut || error?.transient)) return false
  let sleepAt = null
  try {
    sleepAt = await probe.lastSleepAt()
  } catch {
    return false
  }
  if (!sleptAfter(sleepAt, since)) return false
  const waitStarted = probe.now()
  const woke = await waitUntilAwake({ probe, signal, stableMs, maxWaitMs })
  if (woke === 'aborted' || woke === 'gave-up') return false
  const waitedS = Math.round((probe.now() - waitStarted) / 1000)
  const reason = String(error?.message || error).slice(0, 160)
  const how = woke === 'lid-open' ? '盖子开着' : `合盖但 ${Math.round((stableMs ?? AWAKE_STABLE_MS) / 1000)} 秒没再睡`
  const slept = new Date(sleepAt).toISOString()
  audit(`[retry-sleep] ${new Date(probe.now()).toISOString()} 机器 ${slept} 睡过（合盖 / 睡眠），不算瞬时重试；等了 ${waitedS} 秒醒稳（${how}）再接着做（第 ${resumes + 1}/${SLEEP_RESUME_MAX} 次）：${reason}\n`)
  log(`[lark-worker] ${executor} 中断是因为机器睡过（${slept}），等了 ${waitedS} 秒醒稳（${how}），不扣重试次数接着做（第 ${resumes + 1}/${SLEEP_RESUME_MAX} 次）：${reason}`)
  return true
}
