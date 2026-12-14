/**
 * 模型线路掉线（aven 12-09 R5，docs/plan/plan-bot-finish-work-2026-12-09.md）：登录失效、额度 / 限额、模型不可用、断网 / 网关出错——
 * 整条线路暂时用不了，不是这条消息 / 这一单的问题：恢复前重试多少次都一样，恢复了就好。
 * 现象（12-01 → 12-06）：17:12 `Not logged in` 一次打掉 5 条、35 分钟后才私信；LiteLLM 额度用完打掉 5 条 + 执行器 2 次，恢复后没人补判；
 * `There's an issue with the selected model`；每晚 19:05 后断网约半小时。原来入口只认超时 / 限流 / 5xx、重试两次就落 intake_failed 等人看，
 * 执行器只等额度那一种。
 *
 * 收成这一处：
 *   · outageKindOf：这次失败是不是掉线、哪一种。先看结构（已认过的 outage、lib/lark-claude-json 的 cause、HTTP 状态、errno）；
 *     CLI 只给退出码 1 + 一句固定原文的，认原文只在下面 OUTAGE_TEXT 一张表（额度认 lib/lark-ai-quota、断网 / 网关认 lib/lark-ai-exit-error，不另抄）。
 *   · 掉线账（runtime/lark-ai-outage.json）：这一次从几点起、哪条线路、影响了哪几条；连续 OUTAGE_NOTIFY_AFTER_MS 调不通才私信负责人一次
 *    （model_outage），调通一次就清账、不追发「恢复了」。gateway（分类失败）和 worker（执行器）共用这一份。
 *   · outageInterruption：执行器里撞上了，原地退避等恢复再续会话，不扣重试、不判失败（同额度那条，lib/lark-ai-quota quotaInterruption）。
 * 入口那边（分类失败放回待分类、重试到恢复为止）在 lib/lark-intake-retry；恢复后补判带上「现在」在 lib/lark-routes-intake + 前台提示。
 */

import { existsSync, readFileSync, rmSync } from 'node:fs'

import { delay, errorTextOf, isTransientAiError } from './lark-ai-exit-error.mjs'
import { quotaPausedUntil, quotaResetOf } from './lark-ai-quota.mjs'
import { withFileLock, writeJsonAtomic } from './lark-fs.mjs'
import { larkAiOutagePath, larkAiQuotaPath } from './lark-paths.mjs'

// 掉线的几种 → 私信里怎么叫它。
export const OUTAGE_KINDS = Object.freeze({ login: '登录失效', quota: '额度用完', model: '模型不可用', network: '断网 / 网关出错' })

// 只认 CLI 固定吐的原文（真样本：12-01 前台 `claude 退出 1：Not logged in · Please run /login`；12-05 前台
// `There's an issue with the selected model (HQEX-…-claude-opus-5-5). It may not exist or you may not have access to it.`；
// 12-05 codex 执行器 `model_not_in_accessible_catalog`；12-09 18:39 / 18:46 前台 `API Error: 400 no available source for the requested model`——
// 中转那头这个模型暂时没有可用渠道，原来不认、两条私信直接落了分类失败）。`Invalid API key · Please run /login` 是 CLI 同一处的另一句。
const OUTAGE_TEXT = [
  ['login', /not logged in|please run \/login|invalid api key/i],
  ['model', /issue with the selected model|model_not_in_accessible_catalog|no available source for the requested model/i],
]
const NETWORK_ERRNO = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH'])

/**
 * 这次失败是不是掉线、哪一种（OUTAGE_KINDS 的键）；不是返回 null。纯函数。
 * error 可以是 Error（带结构化字段的先看字段）或错误原文。
 */
export const outageKindOf = (error) => {
  if (error == null || error === '') return null
  if (typeof error === 'object') {
    if (Object.hasOwn(OUTAGE_KINDS, error.outage)) return error.outage
    if (error.cause === 'quota') return 'quota'
    if (error.cause === 'rate_limit') return 'network'
    const status = Number(error.status ?? error.statusCode)
    if (status === 401) return 'login'
    if (status === 429 || (status >= 500 && status < 600)) return 'network'
    if (NETWORK_ERRNO.has(error.code)) return 'network'
  }
  const text = errorTextOf(error)
  if (quotaResetOf(text)) return 'quota'
  const hit = OUTAGE_TEXT.find(([, re]) => re.test(text))
  if (hit) return hit[0]
  return isTransientAiError(text) ? 'network' : null
}

// 分类失败属于哪类（lib/lark-intake-retry 按它决定怎么重试）：掉线类 → 那一种（重试到恢复为止）；
// 这一条自己超时（前台起不来 / 跑超时被我们杀掉，callFrontDesk 以 code='timeout' 拒绝）→ 'timeout'（有限次）；其余 null（落 intake_failed）。
// 只有原文的（gateway 收到的旧格式回写）超时认「timed out」和 worker 补的「（timeout）」。
export const intakeFailureKindOf = (error) => {
  const outage = outageKindOf(error)
  if (outage) return outage
  if (error?.code === 'timeout' || error?.timedOut === true) return 'timeout'
  return /timed? ?out|（timeout）/i.test(String(error?.message ?? error ?? '')) ? 'timeout' : null
}

// 哪条线路（私信里说清楚）：`apikey <线路>` 写进 claude.env 的 ANTHROPIC_BASE_URL，有就报它的主机，没有是本机订阅登录。
export const modelLineOf = (env = process.env) => {
  const base = String(env?.ANTHROPIC_BASE_URL || '').trim()
  if (!base) return '本机订阅'
  try {
    return new URL(base).host || base.slice(0, 60)
  } catch {
    return base.slice(0, 60)
  }
}

// ── 掉线账 ──────────────────
// 连续多久调不通才私信负责人（aven 12-09 D5：「连续 30 分钟调不通才私信你一次」）。
export const OUTAGE_NOTIFY_AFTER_MS = 30 * 60_000
// 两次失败隔多久算断开、另起一次：入口按 lib/lark-intake-retry 退避（最长 10 分钟一轮），掉着的线路只要有活在等，至少每 10 分钟进一次账；
// 隔了 20 分钟没进账（没活了，或者早好了只是没人调）就不接着算，免得半夜一次失败拿几个小时前的起点立刻私信。
export const OUTAGE_GAP_MS = 20 * 60_000
const MAX_AFFECTED = 50

const readState = (path) => {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return value && typeof value === 'object' && Number.isFinite(Number(value.since)) ? value : null
  } catch {
    return null
  }
}
// 在文件锁里读改写（gateway、worker 两个进程都写）。锁拿不到 / 写不了不影响主流程：返回 null。
const mutate = (path, fn) => {
  try {
    return withFileLock(path, () => fn(readState(path)))
  } catch {
    return null
  }
}

/**
 * 记一次掉线（kind 必须是 OUTAGE_KINDS 的键）。id：受影响的那条（任务 id），同一条重试多次只算一条。
 * 返回这一次掉线的账 { since, lastAt, kind, line, affected, hits, notifiedAt, due }：due=true 是连续够久、还没私信过，调用方据此私信一次。
 */
export const noteOutage = ({ kind, line = null, id = null, text = '', path = larkAiOutagePath, now = Date.now() } = {}) => mutate(path, (prev) => {
  const ongoing = Boolean(prev) && now - Number(prev.lastAt) <= OUTAGE_GAP_MS
  const next = {
    since: ongoing ? Number(prev.since) : now,
    lastAt: now,
    kind,
    line: line || (ongoing ? prev.line : null) || null,
    affected: [...new Set([...(ongoing ? prev.affected || [] : []), ...(id ? [id] : [])])].slice(-MAX_AFFECTED),
    hits: (ongoing ? Number(prev.hits) || 0 : 0) + 1,
    notifiedAt: ongoing ? prev.notifiedAt || null : null,
    text: String(text || '').slice(-200),
  }
  writeJsonAtomic(path, next)
  return { ...next, due: !next.notifiedAt && now - next.since >= OUTAGE_NOTIFY_AFTER_MS }
})

const markNotified = ({ path, now }) => mutate(path, (prev) => {
  if (!prev) return null
  writeJsonAtomic(path, { ...prev, notifiedAt: now })
  return prev
})

// 调通了一次：清账（这一次掉线结束）。不追发「恢复了」（aven 12-09）。返回清掉的那份账（没有返回 null），调用方记日志。
export const clearOutage = ({ path = larkAiOutagePath } = {}) => {
  if (!existsSync(path)) return null
  return mutate(path, (prev) => {
    rmSync(path, { force: true })
    return prev
  })
}

const hhmm = (ms) => {
  const at = new Date(ms)
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}
// 私信那句：哪条线路、从几点起、哪一种、多久了、影响几条；恢复后自动补，要马上恢复怎么办。原样发（阶段表 model_outage = ALERT）。
export const describeOutage = (state, { now = Date.now() } = {}) => [
  `模型线路（${state.line || '未知线路'}）从 ${hhmm(state.since)} 起调不通（${OUTAGE_KINDS[state.kind] || state.kind}），已经 ${Math.round((now - state.since) / 60_000)} 分钟，影响 ${state.affected?.length || 0} 条。`,
  '恢复后自动补判 / 接着做，过时的不再回；要马上恢复：终端跑 `apikey <线路>` 切线路，或重新登录 claude。',
].join('\n')

/**
 * 记一次掉线，到点（连续 OUTAGE_NOTIFY_AFTER_MS、这次还没私信过）就私信负责人一次。send({ text, kind, idempotencyKey, plain }) 由调用方给
 *（gateway 走 say.principal，worker 走出口 sendPrincipalNote）——幂等键按这次掉线的起点，两个进程同时到点也只发一条。
 * 额度用完、且整机已经记了额度暂停的不另发：执行器 / 分身已经按 model_quota 私信过「停到几点」（lib/lark-ai-quota）。
 * 返回 { state, notified }。
 */
export const noteOutageAndNotify = async ({ kind, line = null, id = null, text = '', send, path = larkAiOutagePath, quotaPath = larkAiQuotaPath, now = Date.now() } = {}) => {
  const state = noteOutage({ kind, line, id, text, path, now })
  if (!state?.due) return { state, notified: false }
  if (kind === 'quota' && quotaPausedUntil({ path: quotaPath, now })) {
    markNotified({ path, now })
    return { state, notified: false }
  }
  const sent = await Promise.resolve().then(() => send?.({ text: describeOutage(state, { now }), kind: 'model_outage', idempotencyKey: `model-outage-${state.since}`, plain: true })).catch(() => null)
  if (sent?.ok) markNotified({ path, now })
  return { state, notified: Boolean(sent?.ok) }
}

// ── 执行器：原地等恢复 ──────────────────
// 每次等多久（第 n 次掉线用第 n 个，用完一直用最后一个）；一单最多等多久（等满交回原来的失败路径，免得认错了一直空转）。
export const OUTAGE_WAIT_STEPS_MS = [60_000, 180_000, 300_000, 600_000]
export const OUTAGE_EXEC_MAX_WAIT_MS = 2 * 3600_000

// 私信负责人走出口；出口模块按需加载（免得执行器 → 本模块 → 出口互相 import，同 lib/lark-ai-quota notifyQuotaPause）。
const principalSender = (localConfig, logTag = '[lark-worker]') => async (args) => {
  const notifyOpenId = typeof localConfig?.notifyOpenId === 'string' && localConfig.notifyOpenId.startsWith('ou_') ? localConfig.notifyOpenId : null
  if (!notifyOpenId) return null
  const { sendPrincipalNote } = await import('./lark-group-exit.mjs')
  return sendPrincipalNote({ config: { notifyOpenId }, logTag, ...args })
}

/**
 * 执行器重试循环里用（lib/lark-ai-executor，排在额度那条之后）：这次失败是不是掉线。是就进掉线账（到点私信一次）、原地退避等一轮，
 * 返回 true，执行器不扣重试次数、续会话接着做；不是 / 被打断 / 这单已经等满 maxWaitMs 返回 false，执行器照原逻辑走。
 * 额度用完不在这里（lib/lark-ai-quota 按恢复时刻等）。断网 / 网关出错先让执行器自己的瞬时重试跑完（transientLeft=true 时不接）。
 * state：这一单的 { waits, waitedMs }，调用方每单一份、跨次传进来（就地累加）。
 */
export const outageInterruption = async ({ error, signal, state, transientLeft = false, taskId = null, localConfig = null, path = larkAiOutagePath, quotaPath = larkAiQuotaPath, now = Date.now, wait = delay, send = principalSender(localConfig), audit = () => {}, log = console.warn, maxWaitMs = OUTAGE_EXEC_MAX_WAIT_MS } = {}) => {
  if (signal?.aborted || !state) return false
  const kind = outageKindOf(error)
  if (!kind || kind === 'quota' || (kind === 'network' && transientLeft)) return false
  const waitMs = OUTAGE_WAIT_STEPS_MS[Math.min(state.waits || 0, OUTAGE_WAIT_STEPS_MS.length - 1)]
  if ((state.waitedMs || 0) + waitMs > maxWaitMs) return false
  const reason = String(error?.message || error).slice(0, 160)
  await noteOutageAndNotify({ kind, line: modelLineOf(), id: taskId, text: reason, send, path, quotaPath, now: now() })
  state.waits = (state.waits || 0) + 1
  state.waitedMs = (state.waitedMs || 0) + waitMs
  audit(`[retry-outage] ${new Date(now()).toISOString()} 模型线路${OUTAGE_KINDS[kind]}，等 ${Math.round(waitMs / 60_000)} 分钟再接着做（不扣重试次数）：${reason}\n`)
  log(`[lark-worker] 模型线路${OUTAGE_KINDS[kind]}，等 ${Math.round(waitMs / 60_000)} 分钟再接着做（第 ${state.waits} 次）：${reason}`)
  await wait(waitMs, signal)
  return !signal?.aborted
}
