/**
 * 群里 @bot / 回复 bot、分身代接的消息，由一段会话听懂、查证、答完，要改码 / 实测的在同一段会话里接着做
 *（aven 12-10「这几种场景也用新的方法」，docs/plan/plan-principal-session-2026-12-10.md「群里和分身」）。开关在 lib/lark-principal-session-mode。
 *
 * 它是「带手的前台」：提示、判断标准、交的字段和前台同一份（lib/lark-front-desk-prompt 会话版），所以落地不另造；多的只有两样——
 *   · 自己查：和只读答疑的执行器同档的权限（只读命令、读 bug 表 / 环境版本、带登录态只读查接口），查清了当场答完（answered）；
 *   · 会话留着：要动手的单带着会话 id（heldSession），分析 / 答疑 / 实测续它（lib/lark-worker-run）；同一个话题接着说的也续它。
 * 和 aven 私信那段（lib/lark-principal-session）不同：它手里没有发消息、放行、结单这些动作，话一律由网关落地时从出口发。
 * 所以没跑成 / 交不出结果时返回 null，当场退回前台，不会发重。
 */

import { execAiExecutor } from './lark-ai-executor.mjs'
import { executorPermissions } from './lark-executor-sandbox.mjs'
import { classificationOfFront, frontDeskPrompts, sessionSchemaText, unsupported } from './lark-front-desk.mjs'
import { unsupportedSayNote } from './lark-front-desk-prompt.mjs'
import { BUG_RECORD_TOOL, ENV_LOGIN_TOOL, ENV_VERSION_TOOL, consumerRoot, worktreesDir } from './lark-paths.mjs'
import { groupScopeOf, sessionScopeKeyOf } from './lark-principal-session-mode.mjs'
import { PRINCIPAL_SESSIONS_PATH, SESSION_KEEP_MS, loadSessions, markSessionBusy, releaseSession, rememberSession } from './lark-principal-session-store.mjs'
import { createSessionTracker } from './lark-principal-session-track.mjs'

const TOOLS = Object.freeze({ bugRecord: BUG_RECORD_TOOL, envVersion: ENV_VERSION_TOOL, envLogin: ENV_LOGIN_TOOL })
// 一趟最多这么久：对方在群里等着，到点退回前台（前台约 10 秒，要查的照旧另开答疑）。
export const GROUP_SESSION_TIMEOUT_MS = Number(process.env.LARK_GROUP_SESSION_TIMEOUT_MS || 4 * 60_000)
// 换新的一段：提示缓存按 1 小时算，过了要把整段上文按写入价重付。新开一段约 4 万 token，上文已经翻倍还过了缓存的，新开更便宜也更快
//（这个话题前面说过什么，新开的那段从材料里一样读得到）。
export const RESUME_CACHE_MS = 3_600_000
export const RESUME_CONTEXT_MAX = 80_000

const threadIdsOf = (task) => [task.threadPredecessorId, task.quotedTaskId, task.replyToDirect, task.threadRootId].filter(Boolean)
const latest = (sessions) => [...sessions].sort((a, b) => Date.parse(a.lastAt || 0) - Date.parse(b.lastAt || 0)).at(-1) || null

/**
 * 续哪段（纯函数，只看结构）：本条自己已经在某段里（补了话重跑）→ 那段；同一个话题 / 引用的那条所在的 → 那段，太长又过了缓存的不续；都不是 → null 新开。
 */
export const pickGroupSession = ({ task, sessions = [], now = Date.now() }) => {
  const age = (item) => now - Date.parse(item.lastAt || item.startedAt || '')
  const live = sessions.filter((item) => item?.sessionId && item.scope === sessionScopeKeyOf(task) && age(item) < SESSION_KEEP_MS)
  const holding = (ids) => live.filter((item) => ids.some((id) => item.taskIds?.includes(id) || item.messageIds?.includes(id)))
  const own = latest(live.filter((item) => item.taskIds?.includes(task.id)))
  if (own) return { session: own, via: 'task' }
  const related = latest(holding(threadIdsOf(task)))
  const worth = related && (age(related) < RESUME_CACHE_MS || (related.contextTokens || 0) <= RESUME_CONTEXT_MAX)
  return worth ? { session: related, via: 'thread' } : { session: null, via: null }
}

const parseJson = (raw) => {
  const text = String(raw || '')
  const end = text.lastIndexOf('}')
  for (let start = text.indexOf('{'); start >= 0 && start < end; start = text.indexOf('{', start + 1)) {
    try {
      const value = JSON.parse(text.slice(start, end + 1))
      if (value && typeof value === 'object' && 'decision' in value) return value
    } catch { /* 前面带了话 / 代码围栏：从下一个 { 再试 */ }
  }
  return null
}

/**
 * 会话交的 JSON → 分类结果（和前台同形，纯函数）。读不出 / 字段不合法抛错。
 *   answered：已经查清答完 → 当场发那句、结单（selfAnswer），不再另开一趟答疑。落成指令 / 控制 / 登记用例 / 在回一个等着的问的不算，照各自的路走；
 *   其余要动手的照 deliverable 排队，heldSession 带着这段会话的 id。
 */
export const classificationOfGroupSession = ({ raw, sessionId = null }) => {
  const value = parseJson(raw)
  if (!value) throw new Error('会话没交出约定的 JSON')
  const { answered, ...rest } = value
  const cls = classificationOfFront(rest)
  const done = answered === true && cls.reply && cls.forMe !== false && !['change', 'verification'].includes(cls.deliverable) && !cls.command && !cls.control && !cls.qaCases && !cls.waitReply && !cls.answer
  return { ...cls, ...(done ? { decision: 'question', deliverable: 'answer', selfAnswer: true } : {}), ...(sessionId ? { heldSession: { id: sessionId } } : {}) }
}

const permissions = () => ({ allow: [`Read(/${worktreesDir}/**)`], dirs: [], settings: JSON.stringify({ permissions: executorPermissions() }) })
const REPLY_JSON_AGAIN = '上一条没有交出约定的 JSON。别再查，只把这一趟的结果按约定的那份 JSON 重新交一次，前后不带别的字。'
const RESUMED_NOTE = '【接着这段会话】同一个话题又来了一条，材料在下面（前面查过、答过的不用重来；有冲突以这次的为准）：'

/**
 * 跑这条。返回 { classification, scope, sessionId, resumed, usd, ms, turns, usage, contextTokens, outcome }；没跑成时 classification=null、outcome.reason 写原因。
 * 被叫停（signal）原样抛出：单子会重新排队，重跑按任务 id 续回这段。
 * deps（单测 / 回放注入）：exec、storePath、sessions、prompts（frontDeskPrompts 的 deps）、cwd、now、alive。
 */
export const runGroupSession = async ({ task, localConfig = {}, signal = null, auditLogPath = null, deps = {} }) => {
  const now = deps.now || Date.now
  const startedAt = now()
  const path = deps.storePath || PRINCIPAL_SESSIONS_PATH
  const exec = deps.exec || execAiExecutor
  const cwd = deps.cwd || consumerRoot
  const alive = deps.alive ? { alive: deps.alive } : {}
  const scope = groupScopeOf(task)
  const scopeKey = sessionScopeKeyOf(task)
  const picked = pickGroupSession({ task, sessions: deps.sessions || loadSessions({ path }), now: startedAt })
  const marked = new Set()
  const total = { usd: 0, turns: 0, contextTokens: null, usage: {}, firstUsage: null }
  const last = { sessionId: null, replies: 0 }
  const { system, user } = frontDeskPrompts({ task, localConfig, session: { tools: TOOLS, schemaText: sessionSchemaText() }, deps: deps.prompts || {} })

  const hold = (sessionId) => {
    const mark = markSessionBusy({ sessionId, taskId: task.id, now: now(), path, ...alive })
    if (mark.ok) marked.add(sessionId)
    return mark.ok
  }
  const call = async ({ promptText, systemPromptText = null, resume = null, fork = false }) => {
    const tracker = createSessionTracker({
      onSession: (sessionId) => {
        last.sessionId = sessionId
        rememberSession({ sessionId, cwd, scope: scopeKey, project: task.project || null, taskIds: [task.id], messageIds: [task.threadRootId], ...(fork ? { forkedFrom: resume } : {}), now: now(), path })
        hold(sessionId)
      },
    })
    try {
      const { result } = await exec({
        executor: 'claude', resultKind: 'principal', cwd, promptText, systemPromptText, localConfig, signal, auditLogPath, egressScope: 'answer',
        resumeSessionId: resume, forkSession: fork, principal: permissions(), attachments: task.attachments || [], timeoutMs: GROUP_SESSION_TIMEOUT_MS, onStdout: tracker.feed,
      })
      return result
    } finally {
      tracker.finish()
      const { state } = tracker
      last.replies += state.replies
      total.usd += state.usd
      total.turns += state.turns
      total.contextTokens = state.contextTokens ?? total.contextTokens
      total.firstUsage ||= state.firstUsage
      for (const [key, value] of Object.entries(state.usage)) total.usage[key] = (total.usage[key] || 0) + value
      if (last.sessionId) rememberSession({ sessionId: last.sessionId, usd: state.usd, turns: state.turns, contextTokens: state.contextTokens ?? undefined, now: now(), path })
    }
  }
  const read = (raw) => classificationOfGroupSession({ raw, sessionId: last.sessionId })

  let resumed = null
  let classification = null
  let reason = null
  try {
    let raw = null
    if (picked.session) {
      const { sessionId } = picked.session
      try {
        raw = await call({ promptText: `${RESUMED_NOTE}\n\n${user}`, systemPromptText: system, resume: sessionId, fork: !hold(sessionId) })
        resumed = sessionId
      } catch (error) {
        if (signal?.aborted || last.replies) throw error // 一句都没说就退了才是续不上（存档清了）：新开一段
        console.warn(`[lark-worker] ${task.id} 会话 ${sessionId} 续不上，新开一段：${String(error?.message || error).slice(0, 160)}`)
      }
    }
    if (raw === null) raw = await call({ promptText: user, systemPromptText: system })
    try {
      classification = read(raw)
    } catch (error) {
      if (!last.sessionId) throw error
      classification = read(await call({ promptText: `${REPLY_JSON_AGAIN}（${String(error.message).slice(0, 200)}）`, resume: last.sessionId }))
    }
    // 断言了状态却没写依据：同前台，打回重写一次；重写没成就用第一版（落地有兜底）。
    if (unsupported(classification) && last.sessionId) {
      const first = classification.reply
      classification = await call({ promptText: `${unsupportedSayNote(first)} 仍按约定的那份 JSON 整份重交。`, resume: last.sessionId }).then((again) => ({ ...read(again), sayRetried: { first } })).catch((error) => {
        if (signal?.aborted) throw error
        return classification
      })
    }
  } catch (error) {
    if (signal?.aborted) throw error
    classification = null
    reason = `会话没跑完：${String(error?.message || error).slice(0, 300)}`
  } finally {
    for (const sessionId of marked) releaseSession({ sessionId, taskId: task.id, path })
  }
  const act = classification ? (classification.selfAnswer ? 'done' : classification.deliverable || classification.decision) : 'legacy'
  return {
    classification, scope, sessionId: last.sessionId, resumed, usd: Math.round(total.usd * 10_000) / 10_000, ms: now() - startedAt, turns: total.turns, usage: total.usage, firstUsage: total.firstUsage, contextTokens: total.contextTokens, acted: [],
    outcome: { act, reply: classification?.reply || null, reason, ...(classification ? {} : { failed: true }) },
  }
}
