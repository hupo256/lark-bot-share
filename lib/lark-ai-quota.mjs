/**
 * 模型额度用完（订阅的 5 小时 / 每周上限）：整台机器、整个账号一起停，到点自己回来。这是「暂停到几点」，不是「坏了」。
 *
 * 11-28 16:20–17:30：后台几路回放和会话把订阅额度用光，worker 排空重启后启动探活报「You've hit your 5-hour limit · resets 5:30pm」，
 * 启动探活一失败就整进程退出、launchd 再拉起，70 分钟里起了 377 次，分类、分身、答疑全停，也没人收到一句告警（体检就在 worker 里）。
 * 执行器里撞上同一句也只当普通失败：不在瞬时错误里（原文没有 rate limit），任务直接判 failed。
 *
 * 收成这一处：
 *   · quotaResetOf：认 CLI 固定吐的那句（不是人话），解析出「几点恢复」；
 *   · 状态记在运行态 lark-ai-quota.json：哪一刻起停、停到几点；worker 启动探活、执行器、定时任务、回放台都读写这一份；
 *   · quotaInterruption：执行器里撞上了，像合盖睡眠那样（lib/lark-ai-sleep-gate）原地等到恢复再续会话，不扣重试、不判失败（等的时候照常续租约）；
 *   · 领任务口径（lib/lark-claim-policy）看 quotaPausedUntil：停着就一单不领，等恢复；
 *   · 一次暂停只私信负责人一次（model_quota），说停到几点、要马上恢复怎么切线路。
 */

import { readFileSync } from 'node:fs'

import { delay, errorTextOf } from './lark-ai-exit-error.mjs'
import { writeJsonAtomic } from './lark-fs.mjs'
import { larkAiQuotaPath } from './lark-paths.mjs'

// 解析不出时间时按多久后再试；等一次最长多久（每周上限可能要等一两天，等满了交回原来的失败路径）。
export const QUOTA_FALLBACK_MS = 30 * 60_000
export const QUOTA_MAX_WAIT_MS = 6 * 3600_000
// 到点后多等一会儿再试：CLI 的「resets 5:30pm」是整点刻，边界上常常还差几十秒。
export const QUOTA_RESET_SLACK_MS = 60_000

// Claude Code CLI 额度用完时固定吐的句子（2.1.x）：「You've hit your 5-hour limit · resets 5:30pm (Asia/Dubai)」/
// 「…weekly limit · resets Dec 2, 9am (…)」/ 早期的「Claude usage limit reached. Your limit will reset at 5pm (…)」；
// 走 LiteLLM 代理线路时代理固定回的 403「token quota is not enough, token remain quota: …」（12-05 晚额度用完，分身判断连失败 3 次被放弃、晾了 13 小时）——
// 这句不带恢复时刻，按 QUOTA_FALLBACK_MS 后再试。
const QUOTA_RE = /hit your [\w -]*limit|usage limit reached|limit will reset at|token quota is not enough/i
const RESET_RE = /reset(?:s| at)\s+(?:([A-Z][a-z]{2,8})\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:\(([^)]+)\))?/i
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

// 某个时区里 now 那一刻的年月日时分（Intl 给的墙上时间），用来把「5:30pm (Asia/Dubai)」换成时间戳。
const wallClockOf = (ms, timeZone) => {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
    .formatToParts(new Date(ms))
  const get = (type) => Number(parts.find((part) => part.type === type)?.value)
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute') }
}
// 时区 timeZone 的墙上时间 → 时间戳：先当 UTC 算，再按那一刻的时区偏移校正一次（不跨夏令时边界时精确，够用）。
const epochOfWall = ({ year, month, day, hour, minute }, timeZone) => {
  const guess = Date.UTC(year, month - 1, day, hour, minute)
  const shown = wallClockOf(guess, timeZone)
  const offset = Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute) - guess
  return guess - offset
}

/**
 * 这段输出是不是「额度用完」；是就给出恢复时刻。纯函数。
 * 返回 null（不是）或 { resetsAt, parsed }：parsed=false 表示认出了额度用完、但时间没解析出来，按 QUOTA_FALLBACK_MS 后再试。
 */
export const quotaResetOf = (text, { now = Date.now() } = {}) => {
  const s = String(text || '')
  if (!QUOTA_RE.test(s)) return null
  const m = s.match(RESET_RE)
  if (!m) return { resetsAt: now + QUOTA_FALLBACK_MS, parsed: false }
  const [, monthName, dayText, hourText, minuteText, ampm, zoneText] = m
  let timeZone = (zoneText || '').trim() || Intl.DateTimeFormat().resolvedOptions().timeZone
  try { new Intl.DateTimeFormat('en-US', { timeZone }) } catch { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone }
  const hour = (Number(hourText) % 12) + (/pm/i.test(ampm) ? 12 : 0)
  const minute = Number(minuteText || 0)
  const today = wallClockOf(now, timeZone)
  const monthIndex = monthName ? MONTHS.indexOf(monthName.slice(0, 3).toLowerCase()) : -1
  if (monthName && monthIndex < 0) return { resetsAt: now + QUOTA_FALLBACK_MS, parsed: false }
  const base = monthIndex >= 0
    ? { year: today.year + (monthIndex + 1 < today.month ? 1 : 0), month: monthIndex + 1, day: Number(dayText) }
    : { year: today.year, month: today.month, day: today.day }
  let resetsAt = epochOfWall({ ...base, hour, minute }, timeZone)
  // 只给了钟点、已经过了：是明天的这个点。
  if (monthIndex < 0 && resetsAt <= now) resetsAt += 24 * 3600_000
  if (!Number.isFinite(resetsAt)) return { resetsAt: now + QUOTA_FALLBACK_MS, parsed: false }
  return { resetsAt, parsed: true }
}

const readState = (path) => {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

// 现在是不是停着：停着返回恢复时刻（ms），没停 / 已过点返回 null。
export const quotaPausedUntil = ({ path = larkAiQuotaPath, now = Date.now() } = {}) => {
  const until = Number(readState(path)?.pausedUntil)
  return Number.isFinite(until) && until > now ? until : null
}

/**
 * 记一次「额度用完」。同一次暂停（上一条还没过点）只延长恢复时刻、不算新的一次。
 * 返回 { pausedUntil, fresh }：fresh=true 是这次暂停的第一条（调用方据此私信一次）。
 */
export const noteQuotaPause = ({ resetsAt, text = '', source = '', path = larkAiQuotaPath, now = Date.now() } = {}) => {
  const prev = readState(path)
  const prevUntil = Number(prev?.pausedUntil)
  const ongoing = Number.isFinite(prevUntil) && prevUntil > now
  const pausedUntil = Math.max(Number(resetsAt) || now + QUOTA_FALLBACK_MS, ongoing ? prevUntil : 0)
  const next = {
    pausedUntil,
    since: ongoing ? prev.since : now,
    source: ongoing ? prev.source : source,
    text: String(text).slice(-300),
    hits: (ongoing ? Number(prev.hits) || 0 : 0) + 1,
  }
  try { writeJsonAtomic(path, next) } catch {}
  return { pausedUntil, fresh: !ongoing }
}

export const describeQuotaPause = (pausedUntil) => {
  const at = new Date(pausedUntil)
  const hh = String(at.getHours()).padStart(2, '0')
  const mm = String(at.getMinutes()).padStart(2, '0')
  return `模型额度用完了，${at.getMonth() + 1}-${at.getDate()} ${hh}:${mm} 恢复；到点前 bot 不领新任务，在飞的等额度回来接着做。要马上恢复：终端跑 \`apikey <线路>\` 切到付费线路（会连 lark-bot 一起切）`
}

/**
 * 执行器重试循环里用：这次失败是不是额度用完。是就记暂停（首条私信一次）、原地等到恢复再返回 true，执行器不扣重试次数、续会话接着做；
 * 不是（或被打断 / 要等太久）返回 false，执行器照原逻辑走。
 */
// 私信负责人（一次暂停一条，键按恢复时刻）。出口模块按需加载，免得执行器 → 本模块 → 出口互相 import。
export const notifyQuotaPause = async ({ localConfig, pausedUntil, logTag = '[lark-worker]' }) => {
  const notifyOpenId = typeof localConfig?.notifyOpenId === 'string' && localConfig.notifyOpenId.startsWith('ou_') ? localConfig.notifyOpenId : null
  if (!notifyOpenId) return null
  const { sendPrincipalNote } = await import('./lark-group-exit.mjs')
  return sendPrincipalNote({ config: { notifyOpenId }, text: describeQuotaPause(pausedUntil), kind: 'model_quota', idempotencyKey: `model-quota-${pausedUntil}`, plain: true, logTag })
}

export const quotaInterruption = async ({ error, signal, executor = 'claude', localConfig = null, path = larkAiQuotaPath, now = Date.now, wait = delay, notify = (pausedUntil) => notifyQuotaPause({ localConfig, pausedUntil }), audit = () => {}, log = console.warn, maxWaitMs = QUOTA_MAX_WAIT_MS } = {}) => {
  if (signal?.aborted || executor !== 'claude') return false
  const hit = quotaResetOf(errorTextOf(error), { now: now() })
  if (!hit) return false
  const { pausedUntil, fresh } = noteQuotaPause({ resetsAt: hit.resetsAt, text: error?.message, source: 'executor', path, now: now() })
  const waitMs = pausedUntil + QUOTA_RESET_SLACK_MS - now()
  if (waitMs > maxWaitMs) return false
  if (fresh) await Promise.resolve().then(() => notify(pausedUntil)).catch(() => {})
  const reason = String(error?.message || error).slice(0, 160)
  audit(`[retry-quota] ${new Date(now()).toISOString()} 额度用完，等到 ${new Date(pausedUntil).toISOString()} 恢复再接着做（不扣重试次数）：${reason}\n`)
  log(`[lark-worker] ${executor} 额度用完，等 ${Math.round(waitMs / 60_000)} 分钟到 ${new Date(pausedUntil).toISOString()} 恢复再接着做：${reason}`)
  await wait(Math.max(0, waitMs), signal)
  return !signal?.aborted
}
