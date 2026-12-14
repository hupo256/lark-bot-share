/**
 * 用 aven 的身份（lark-cli --as user）调接口：额度和授权只在这里判、只记一份（11-29 复查 F1 / F3）。
 *
 * 为什么一份：@aven 搜索（lib/lark-twin-watch，30 秒）、私聊轮询（lib/lark-twin-dm，30 秒）、出口发话前现拉这一串、代答现取原消息……
 * 用的是同一个用户身份、同一份飞书额度。原来两路轮询各退各的（一个按 200 字错误尾巴里的正则认限流、一个按错误信封），搜成一次就弹回 30 秒，
 * 别的调用被限流了它们也不知道。现在：
 *   · 所有用户身份调用都过 lib/lark-cli runAsUser，调完交给 noteUserCall（结构化判定，不读说明文字）：
 *       限流（错误信封里飞书限流码 / subtype=rate_limit / HTTP 429）→ 档位升一级；
 *       授权掉了（lark-cli 报 need_user_authorization / token_missing / User identity: missing）→ 记 authLostAt；
 *       成功 → 清 authLostAt；档位在最后一次被限流后每过 stepDownMs 退一级（一级一级回到配置的间隔，不一次弹回）。
 *   · 两路轮询的间隔都问 userPollDelay(base)：max(配置的间隔, 当前档位)。
 *   · 授权掉了：分身总开关当停着（lib/lark-twin-lanes twinOpen 问 userAuthLost）——不从他的账号发话、不贴表情、不拉群，
 *     要发的改投他私信（出口照「停着」走）；重新授权的私信只由 bug 表轮询进程发（lib/lark-user-reauth maybeSendReauth，它每轮看 userAuthLost），
 *     授权回来（任何一次用户身份调用成功，或它核到已恢复）就清掉，分身自己接着发。不改用 bot 身份硬发。
 * 状态 runtime/lark-user-call-state.json：gateway / worker / 轮询进程都会写，用 lib/lark-fs updateJsonLocked；只在有变化时写。
 * 只管轮询的节奏，不拦按需的调用（出口核这一串、取原消息拿不到就「核不了、不发」，再拦只会多一种发不出去）。
 */
import { existsSync, readFileSync } from 'node:fs'

import { updateJsonLocked } from './lark-fs.mjs'
import { larkUserCallStatePath } from './lark-paths.mjs'

// 档位：0 = 按配置的间隔；之后 35 秒（aven 11-23：被限流就改 35 秒）→ 60 秒 → 2 分钟 → 5 分钟。
export const USER_CALL_LADDER = Object.freeze([0, 35_000, 60_000, 120_000, 300_000])
export const USER_CALL_TIMING = Object.freeze({ stepDownMs: 10 * 60_000, notifyLevel: 2 })
// 飞书接口限流的错误码：99991400 = 应用 / 用户接口频率超限（lark-cli 归 subtype=rate_limit）；230020 = IM 操作频率超限。
export const RATE_LIMIT_CODES = new Set([99991400, 230020])

// lark-cli 失败时的 JSON 错误信封（{ ok:false, error:{ type, subtype, code, message } }，在 stderr；前面可能夹着 uat-client 行）。取不到返回 null。
export const cliErrorEnvelope = (result) => {
  for (const text of [result?.stderr, result?.stdout]) {
    const value = String(text || '')
    const start = value.indexOf('{')
    if (start < 0) continue
    try {
      const parsed = JSON.parse(value.slice(start, value.lastIndexOf('}') + 1))
      if (parsed && parsed.ok === false && parsed.error && typeof parsed.error === 'object') return parsed.error
    } catch {
      // 不是 JSON，看下一个
    }
  }
  return null
}

const HTTP_STATUS_KEYS = ['http_status', 'status_code', 'status', 'httpStatus']
// 限流只看结构化字段：飞书限流码 / lark-cli 的 subtype=rate_limit / HTTP 429。
export const isRateLimited = (result) => {
  const error = cliErrorEnvelope(result)
  if (!error) return false
  if (RATE_LIMIT_CODES.has(Number(error.code)) || error.subtype === 'rate_limit') return true
  return HTTP_STATUS_KEYS.some((key) => Number(error[key]) === 429 || Number(error.detail?.[key]) === 429)
}

// lark-cli 报的「用户身份没了」（它自己的错误类型名，不是人话）。lib/lark-user-reauth 用同一份。
const MISSING_RE = /need_user_authorization|token_missing|User identity: missing/i
export const isUserAuthMissing = (text) => MISSING_RE.test(String(text || ''))

// 一次调用的结果 → 'limited' / 'auth_lost' / 'ok' / 'failed'（别的失败：断网探测跳过、超时、参数错，不动档位也不动授权）。
export const userCallOutcome = (result) => {
  if (!result) return 'failed'
  if (result.code === 0 && !/"ok"\s*:\s*false/.test(String(result.stdout || ''))) return 'ok'
  // 刷新凭证时被限流、凭证被 lark-cli 误删又被我们放回（lib/lark-cli runAsUser 标 tokenRestored）：是限流，授权其实还在。
  if (isRateLimited(result) || result.tokenRestored) return 'limited'
  if (isUserAuthMissing(`${result.stderr || ''}\n${result.stdout || ''}`)) return 'auth_lost'
  return 'failed'
}

// 状态换一步（纯函数）：返回新状态；没变化返回原对象（调用方据此不写盘）。
export const nextUserCallState = ({ state = {}, outcome, now, ladder = USER_CALL_LADDER, timing = USER_CALL_TIMING }) => {
  const at = new Date(now).toISOString()
  const level = Math.max(0, Math.min(ladder.length - 1, Number(state.level) || 0))
  if (outcome === 'limited') return { ...state, level: Math.min(ladder.length - 1, level + 1), limitedAt: at, steppedAt: at }
  if (outcome === 'auth_lost') return state.authLostAt ? state : { ...state, authLostAt: at }
  if (outcome !== 'ok') return state
  let next = state
  if (state.authLostAt) next = { ...next, authLostAt: null }
  const since = Date.parse(state.steppedAt || state.limitedAt || '') || 0
  if (level > 0 && now - since >= timing.stepDownMs) {
    const down = level - 1
    next = { ...next, level: down, steppedAt: at, ...(down < timing.notifyLevel ? { notifiedAt: null } : {}) }
  }
  return next
}

export const readUserCallState = ({ path = larkUserCallStatePath } = {}) => {
  try {
    return path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) || {} : {}
  } catch {
    return {}
  }
}

// runAsUser 每次调完调这里。只在状态有变化时锁住写盘；任何异常吞掉（记账不挡调用）。返回 outcome。
export const noteUserCall = (result, { path = larkUserCallStatePath, now = Date.now(), log = console.warn } = {}) => {
  const outcome = userCallOutcome(result)
  if (outcome === 'failed' || !path) return outcome
  try {
    const before = readUserCallState({ path })
    if (nextUserCallState({ state: before, outcome, now }) === before) return outcome
    const after = updateJsonLocked(path, (current) => {
      const next = nextUserCallState({ state: current, outcome, now })
      return next === current ? undefined : next
    })
    if (outcome === 'limited') log(`[lark-cli] 用户身份调用被飞书限流：轮询退到 ${userPollDelay({ base: 0, state: after }) / 1000} 秒一档（每 ${USER_CALL_TIMING.stepDownMs / 60_000} 分钟没再被限流退一级）`)
    if (outcome === 'auth_lost' && !before.authLostAt) log('[lark-cli] 用户身份授权掉了：分身停发（不改用 bot 身份），等重新授权（bug 表轮询进程私信他扫码）')
    if (outcome === 'ok' && before.authLostAt) log('[lark-cli] 用户身份授权恢复：分身接着发')
  } catch (error) {
    log(`[lark-cli] 用户身份调用记账失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
  }
  return outcome
}

// 轮询该隔多久：配置的间隔和当前档位取大的。
export const userPollDelay = ({ base, state = null, path = larkUserCallStatePath, ladder = USER_CALL_LADDER }) => {
  const current = state || readUserCallState({ path })
  const level = Math.max(0, Math.min(ladder.length - 1, Number(current.level) || 0))
  return Math.max(Number(base) || 0, ladder[level])
}

// 授权掉了没有（分身总开关、bug 表轮询进程的重新授权都问它）。
export const userAuthLost = ({ path = larkUserCallStatePath, state = null } = {}) => Boolean((state || readUserCallState({ path })).authLostAt)
// 重新授权核到已经恢复（lib/lark-user-reauth）：清掉。
export const clearUserAuthLost = ({ path = larkUserCallStatePath } = {}) => updateJsonLocked(path, (current) => (current.authLostAt ? { ...current, authLostAt: null } : undefined))

// 退到要告诉他的档位（≥ 60 秒）且这一轮退档还没告诉过：锁里记 notifiedAt 并返回当前间隔（毫秒），只有一个进程拿得到；不用告诉返回 null。
// 退回 60 秒以下时 nextUserCallState 清掉 notifiedAt，下次再退到这档再说一次。
export const takeLimitNotice = ({ path = larkUserCallStatePath, now = Date.now(), ladder = USER_CALL_LADDER, timing = USER_CALL_TIMING } = {}) => {
  let due = null
  updateJsonLocked(path, (current) => {
    const level = Number(current.level) || 0
    if (level < timing.notifyLevel || current.notifiedAt) return undefined
    due = ladder[Math.min(level, ladder.length - 1)]
    return { ...current, notifiedAt: new Date(now).toISOString() }
  })
  return due
}
// 撤回那次「告诉过」（私信没发出去，下轮再说）。
export const releaseLimitNotice = ({ path = larkUserCallStatePath } = {}) => updateJsonLocked(path, (current) => (current.notifiedAt ? { ...current, notifiedAt: null } : undefined))

export const limitNoticeText = (delayMs) => [
  `⚠️ 用你身份的接口调用被飞书限流，私聊轮询和 @你 的搜索已退到 ${delayMs / 1000} 秒一轮。`,
  `别人找你的消息分身会晚一点看到；不再被限流后每 ${USER_CALL_TIMING.stepDownMs / 60_000} 分钟自动调回一级。`,
].join('\n')
