/**
 * 负责人私信由一段会话做到底（aven 12-10，docs/plan/plan-principal-session-2026-12-10.md「接口约定」）：
 * 取代「前台 + 只读答疑的执行器」——听懂、查证、发话、回他都在这一段里；要改码 / 发环境交给现有流程，同一张单、同一段会话接着做。
 *
 * 本文件：挑会话 → 起 claude → 读结果。提示在 -prompt，材料和权限在 -context，从事件流认动作在 -track，会话记录和占用在 -store，开关在 -mode。
 * 底线：办不成就退回老路（act=legacy）；但已经有对外动作做成了就不退回重做（会重复发），照实告诉他做到哪。
 */

import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { execAiExecutor } from './lark-ai-executor.mjs'
import { isTaskIdShape } from './lark-message.mjs'
import { listOutboxAll } from './lark-outbox.mjs'
import { consumerRoot } from './lark-paths.mjs'
import { collectSessionContext, defaultScripts, sessionPermissions } from './lark-principal-session-context.mjs'
import { buildPrincipalSessionPrompt } from './lark-principal-session-prompt.mjs'
import { PRINCIPAL_SESSION_LEGACY } from './lark-principal-session-mode.mjs'
import { loadSessions, markSessionBusy, PRINCIPAL_SESSIONS_PATH, releaseSession, rememberSession, SESSION_KEEP_MS } from './lark-principal-session-store.mjs'
import { BOT_SELF_PROJECT } from './lark-principal-session-land.mjs'
import { createSessionTracker } from './lark-principal-session-track.mjs'
import { safeProject } from './lark-project-id.mjs'

export { buildPrincipalSessionPrompt } from './lark-principal-session-prompt.mjs'
export { principalSessionEnabled, takesPrincipalSession } from './lark-principal-session-mode.mjs'

const ACTS = ['done', 'change', 'ship', 'ask', PRINCIPAL_SESSION_LEGACY]
const SHIP_ENVS = ['dev', 'test', 'pre', 'online']
const SUMMARY_MAX = 60

// ── 接哪段会话 ──────────────────────────────────────────

const latest = (sessions) => [...sessions].sort((a, b) => Date.parse(a.lastAt || 0) - Date.parse(b.lastAt || 0)).at(-1) || null

/**
 * 这条接着哪段会话（纯函数，只看结构）：
 *   1. 本条任务自己已经在某段里：他补了话，单子并回来重跑 → 续那段；
 *   2. 他引用了一条：那条是某段会话发的，或属于某段会话办过的单（发件簿里记着它的 taskId）→ 续那段；
 *   3. 都不是 → 新开。没引用的接续不按时间猜，会话自己读最近的私信就认得出来。
 * 返回 { session, via: 'task' | 'quote' | null, quoted: { messageId, taskId, text } | null }。
 */
export const pickSession = ({ task, sessions = [], outbox = [], now = Date.now() }) => {
  const live = sessions.filter((item) => item?.sessionId && !item.scope && now - Date.parse(item.lastAt || item.startedAt || '') < SESSION_KEEP_MS)
  const messageId = task?.replyToDirect || null
  const entry = messageId ? outbox.find((item) => item.messageId === messageId) || null : null
  const byTask = (id) => (id ? live.filter((item) => item.taskIds?.includes(id)) : [])
  const bySaid = messageId ? live.filter((item) => item.messageIds?.includes(messageId)) : []
  const quotedTaskId = entry?.taskId || (byTask(messageId).length ? messageId : null)
  const quoted = messageId ? { messageId, taskId: quotedTaskId, text: entry?.text || null } : null
  const own = latest(byTask(task?.id))
  if (own) return { session: own, via: 'task', quoted }
  const said = latest([...bySaid, ...byTask(messageId), ...byTask(entry?.taskId)])
  return { session: said, via: said ? 'quote' : null, quoted }
}

// ── 读结果 ──────────────────────────────────────────────

const parseLoose = (raw) => {
  if (raw && typeof raw === 'object') return raw
  const text = String(raw || '')
  const end = text.lastIndexOf('}')
  for (let start = text.indexOf('{'); start >= 0 && start < end; start = text.indexOf('{', start + 1)) {
    try {
      const value = JSON.parse(text.slice(start, end + 1))
      if (value && typeof value === 'object' && 'act' in value) return value
    } catch { /* 前面带了话 / 代码围栏：从下一个 { 再试 */ }
  }
  return null
}
const textOr = (value) => (typeof value === 'string' && value.trim() && value.trim() !== 'null' ? value.trim() : null)
const legacyOutcome = (reason, extra = {}) => ({ act: PRINCIPAL_SESSION_LEGACY, reply: null, project: null, summary: null, env: null, continues: null, did: [], reason, ...extra })

/**
 * 会话最后交的 JSON → 结果（纯函数）。读不出来、字段不全的按 legacy：ship 没写清环境、ask 没有问句、change 没说要改什么。
 * reply 可以是 null（act=done 只贴表情就够）。unreadable=true 只在整份读不出 JSON 时给（调用方据此补问一次）。
 */
export const readSessionOutcome = (raw) => {
  const value = parseLoose(raw)
  if (!value) return legacyOutcome('会话没交出约定的 JSON', { unreadable: true })
  const act = textOr(value.act)?.toLowerCase()
  if (!ACTS.includes(act)) return legacyOutcome(`会话交的 act 不认识：${String(value.act).slice(0, 40)}`)
  const envText = textOr(value.env)?.toLowerCase()
  const env = envText === 'ol' ? 'online' : envText
  const reply = textOr(value.reply)
  const continues = textOr(value.continues)
  const out = {
    act,
    reply,
    // 改 bot 自己（不进 acme-web）时填 lark-bot，落地走自修工单
    project: textOr(value.project)?.toLowerCase() === BOT_SELF_PROJECT ? BOT_SELF_PROJECT : safeProject(textOr(value.project) || '') || null,
    bug: act === 'change' && value.bug === true,
    summary: textOr(value.summary)?.slice(0, SUMMARY_MAX) || null,
    env: act === 'ship' ? env : null,
    continues: isTaskIdShape(continues) ? continues : null,
    did: (Array.isArray(value.did) ? value.did : []).map((item) => ({ what: textOr(item?.what), evidence: textOr(item?.evidence) })).filter((item) => item.what && item.evidence),
    reason: textOr(value.reason),
  }
  if (act === PRINCIPAL_SESSION_LEGACY) return legacyOutcome(out.reason || '会话说办不了', { project: out.project, summary: out.summary })
  if (act === 'ship' && !SHIP_ENVS.includes(env)) return legacyOutcome(`要发环境但没写清发哪个（${envText || '空'}）`, { project: out.project, summary: out.summary })
  if (act === 'ask' && !reply) return legacyOutcome('要问他但没写问句', { project: out.project, summary: out.summary })
  if (act === 'change' && !reply && !out.summary) return legacyOutcome('要改码但没说改什么', { project: out.project })
  return out
}

// 已经动过手又没收住：不退回重做，照实说做成了什么、哪些没等到结果。
const partialOutcome = ({ acted, reason, outcome = null }) => {
  const line = (item) => `- ${item.what}`
  const sure = acted.filter((item) => !item.uncertain).map(line)
  const unsure = acted.filter((item) => item.uncertain).map(line)
  return {
    ...legacyOutcome(reason),
    act: 'done',
    partial: true,
    project: outcome?.project || null,
    summary: outcome?.summary || null,
    did: acted.filter((item) => !item.uncertain).map((item) => ({ what: item.what, evidence: item.messageId || item.kind })),
    reply: [
      '这件事我做到一半停了，剩下的没做。',
      sure.length ? `已经做成的（不会重来）：\n${sure.join('\n')}` : '',
      unsure.length ? `这几步没等到结果，可能已经做成，你看一眼：\n${unsure.join('\n')}` : '',
      '要我接着弄，回我这条就行。',
    ].filter(Boolean).join('\n'),
  }
}

// ── 跑一趟 ──────────────────────────────────────────────

const ASK_JSON_AGAIN = '上一条没有交出约定的 JSON。别再查、别再动手，只把这一趟的结果按约定的那份 JSON 重新交一次：前后不带别的字，没做成的不写进 did。'
const draftDirOf = (taskId) => {
  const dir = join(tmpdir(), 'lark-principal-session', String(taskId).replace(/[^\w-]/g, '_'))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/**
 * 跑这条私信。返回 { outcome, sessionId, resumed, usd, ms, turns, usage, acted, contextTokens, forkedFrom, heldBy }。
 *   resumed：续上的那段会话 id（新开 / 续不上新开的为 null）；acted：[{ kind, what, messageId, outward, uncertain }]，只认工具调用的返回。
 * 被叫停（signal）原样抛出，不算失败：单子会重新排队，重跑时按任务 id 续回这段（会话 id、做成的动作都是当场记的）。
 * deps（单测 / 真跑注入）：exec、storePath、sessions、outbox、scripts、cwd、draftDir、mirrorDir、tasksDir、rules、alive、now。
 */
export const runPrincipalSession = async ({ task, localConfig = {}, signal = null, auditLogPath = null, deps = {} }) => {
  const now = deps.now || Date.now
  const startedAt = now()
  const path = deps.storePath || PRINCIPAL_SESSIONS_PATH
  const exec = deps.exec || execAiExecutor
  const cwd = deps.cwd || consumerRoot
  const scripts = deps.scripts || defaultScripts()
  const draftDir = deps.draftDir || draftDirOf(task.id)
  const alive = deps.alive ? { alive: deps.alive } : {}
  const sessions = deps.sessions || loadSessions({ path })
  const outbox = deps.outbox || (task.replyToDirect ? listOutboxAll({ sinceMs: startedAt - SESSION_KEEP_MS }) : [])
  const picked = pickSession({ task, sessions, outbox, now: startedAt })
  const marked = new Set()
  const acted = []
  const total = { usd: 0, turns: 0, contextTokens: null, usage: {} }
  const last = { sessionId: null, replies: 0 }
  let forkedFrom = null

  // 会话 id 一知道就记（不等跑完）：他中途补话时这一轮作废、单子重新领，要认得回来；做成的动作也当场记，重跑时告诉它别再做。
  const rememberStart = ({ sessionId, context }) => {
    rememberSession({ sessionId, cwd, project: task.project || null, taskIds: [task.id], forkedFrom: sessionId === forkedFrom ? null : forkedFrom, seenMs: context.atMs ?? undefined, now: now(), path })
    if (markSessionBusy({ sessionId, taskId: task.id, now: now(), path, ...alive }).ok) marked.add(sessionId)
  }
  const call = async ({ promptText, systemPromptText, resume = null, fork = false, context }) => {
    const tracker = createSessionTracker({
      onSession: (sessionId) => {
        last.sessionId = sessionId
        rememberStart({ sessionId, context })
      },
      onActed: (found) => {
        const item = { ...found, at: new Date(now()).toISOString() }
        acted.push(item)
        if (last.sessionId) rememberSession({ sessionId: last.sessionId, acted: [{ ...item, taskId: task.id }], messageIds: [item.messageId], now: now(), path })
      },
    })
    try {
      const { result } = await exec({
        executor: 'claude', resultKind: 'principal', cwd, promptText, systemPromptText, localConfig, signal, auditLogPath, egressScope: 'verification',
        resumeSessionId: resume, forkSession: fork, principal: sessionPermissions({ scripts, draftDir, dmChatId: task.chatId }), attachments: task.attachments || [], onStdout: tracker.feed,
      })
      return result
    } finally {
      tracker.finish()
      const { state } = tracker
      last.replies = state.replies
      total.usd += state.usd
      total.turns += state.turns
      total.contextTokens = state.contextTokens ?? total.contextTokens
      for (const [key, value] of Object.entries(state.usage)) total.usage[key] = (total.usage[key] || 0) + value
      total.firstUsage ||= state.firstUsage
      if (last.sessionId) rememberSession({ sessionId: last.sessionId, usd: state.usd, turns: state.turns, contextTokens: state.contextTokens ?? undefined, now: now(), path })
    }
  }
  const promptFor = ({ session = null, held = null }) => {
    const rerun = picked.via === 'task'
    const before = rerun ? (picked.session.acted || []).filter((item) => item.taskId === task.id) : []
    const context = {
      ...collectSessionContext({
        task, quoted: picked.quoted, localConfig, scripts, draftDir, sinceMs: session?.seenMs || 0, exclude: session ? [...(session.messageIds || []), ...(session.taskIds || [])] : [],
        ...(deps.rules ? { rules: deps.rules } : {}), ...(deps.mirrorDir ? { mirrorDir: deps.mirrorDir } : {}), ...(deps.tasksDir ? { tasksDir: deps.tasksDir } : {}),
      }),
      rerun, acted: before, heldBy: held?.taskId || null,
    }
    const { system, user } = buildPrincipalSessionPrompt({ task, resumed: Boolean(session), context })
    return { promptText: user, systemPromptText: system, context }
  }

  let resumed = null
  let heldBy = null
  let outcome = null
  try {
    let raw = null
    if (picked.session) {
      const { sessionId } = picked.session
      const mark = markSessionBusy({ sessionId, taskId: task.id, now: now(), path, ...alive })
      if (mark.ok) marked.add(sessionId)
      else {
        heldBy = mark.held.taskId
        forkedFrom = sessionId
      }
      try {
        raw = await call({ ...promptFor({ session: picked.session, held: mark.held }), resume: sessionId, fork: !mark.ok })
        resumed = sessionId
      } catch (error) {
        // 一句都没说就退了 = 这段续不上（存档清了、上下文坏了）：带全部材料新开一段。说过话 / 动过手才失败的不重来。
        if (signal?.aborted || last.replies || acted.length) throw error
        console.warn(`[lark-worker] 私信会话 ${sessionId} 续不上，新开一段：${String(error?.message || error).slice(0, 160)}`)
        forkedFrom = null
        raw = await call(promptFor({ held: mark.held }))
      }
    } else raw = await call(promptFor({}))
    outcome = readSessionOutcome(raw)
    if (outcome.unreadable && last.sessionId) {
      outcome = readSessionOutcome(await call({ promptText: ASK_JSON_AGAIN, context: { atMs: null }, resume: last.sessionId }))
    }
  } catch (error) {
    if (signal?.aborted) throw error
    outcome = legacyOutcome(`会话没跑完：${String(error?.message || error).slice(0, 300)}`, { failed: true })
  } finally {
    for (const sessionId of marked) releaseSession({ sessionId, taskId: task.id, path })
  }
  if (!deps.draftDir) rmSync(draftDir, { recursive: true, force: true }) // 草稿是聊天内容，办完就删；被叫停的留着给重跑那轮用
  // 上一轮（被作废的）做成的也算：重跑这轮办不了时同样不能退回重做。
  const before = picked.via === 'task' ? (picked.session.acted || []).filter((item) => item.taskId === task.id) : []
  const outward = [...before, ...acted].filter((item) => item.outward)
  if (outcome.act === PRINCIPAL_SESSION_LEGACY && outward.length) outcome = partialOutcome({ acted: outward, reason: outcome.reason, outcome })
  if (last.sessionId && outcome.project) rememberSession({ sessionId: last.sessionId, project: outcome.project, now: now(), path })
  return { outcome, sessionId: last.sessionId, resumed, forkedFrom: resumed ? forkedFrom : null, heldBy, usd: Math.round(total.usd * 10_000) / 10_000, ms: now() - startedAt, turns: total.turns, usage: total.usage, firstUsage: total.firstUsage || null, contextTokens: total.contextTokens, acted }
}
