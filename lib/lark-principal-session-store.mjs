/**
 * 负责人私信会话的记录（docs/plan/plan-principal-session-2026-12-10.md）：runtime/lark-principal-sessions.json，一段会话一条
 *   { sessionId, cwd, project, taskIds, messageIds, startedAt, lastAt, turns, usd, contextTokens,  acted, seenMs, forkedFrom?, busy?, scope? }
 * scope：群里 / 分身的会话记着是哪个聊天的（`chat:<会话 id>`，lib/lark-group-session），只有同一个聊天的消息能续它；aven 私信的没有这项，两边不互相续。
 * acted 是这段会话做成的对外动作（带 taskId，重跑时告诉它别再做）；seenMs 是它看到哪条私信为止（续的时候只带之后的）。
 * 用来回答「他这句接的是哪段会话」（lib/lark-principal-session pickSession）和「这段现在有没有人占着」。
 * 会话多长该换新的没有数据：turns / usd / contextTokens 只记，不设上限。
 *
 * 占用（busy）：同一段会话同时只能有一个 claude 进程续（改码单在 worktree 里续着它跑，他又来一条私信；两条私信并行）——两个进程写同一份
 * 记录会写乱。占着的记 { taskId, pid, at }，进程没了就算没占用；占不到的调用方改用 --fork-session 分一段出来。
 * gateway / worker / 命令行都会读写，一律在文件锁里改（lib/lark-fs updateJsonLocked）。
 */

import { appendFileSync, readFileSync } from 'node:fs'

import { pidAlive, updateJsonLocked } from './lark-fs.mjs'
import { larkPrincipalSessionRunsPath, larkPrincipalSessionsPath } from './lark-paths.mjs'

export const PRINCIPAL_SESSIONS_PATH = larkPrincipalSessionsPath
// 会话存档跟着审计清（约 7 天没动，lib/lark-claude-sessions）；记录多留几天，续不上时自动新开，留着只为看花费和长度。
export const SESSION_KEEP_MS = 15 * 24 * 3_600_000
const IDS_MAX = 40
const ACTED_MAX = 20

/** 一趟会话 → 试运行台账的一行（纯函数，字段见 lib/lark-principal-session-metrics RUN_FIELDS）。第一句：中途先私信他的那句，没有就是收尾的回话。 */
export const sessionRunRow = ({ task, run, fellBack = false, at = new Date().toISOString() }) => {
  const messageAt = task.messageCreatedAt || task.createdAt || null
  const said = (run.acted || []).find((item) => !item.outward && item.kind === 'say:say')?.at || (!fellBack && run.outcome?.reply ? at : null)
  const firstSayMs = Date.parse(said || '') - Date.parse(messageAt || '')
  const failed = run.outcome?.failed === true
  return {
    ...(run.scope ? { scope: run.scope } : {}), at, messageAt, taskId: task.id, messageId: task.messageId || task.id, sessionId: run.sessionId || null, resumed: Boolean(run.resumed), act: run.outcome?.act || null,
    ms: run.ms ?? null, firstSayMs: Number.isFinite(firstSayMs) ? firstSayMs : null, usd: run.usd ?? null, contextTokens: run.contextTokens ?? null, turns: run.turns ?? null,
    fellBack, acted: (run.acted || []).filter((item) => item.outward).length, reason: run.outcome?.reason || null, error: failed ? run.outcome.reason : null,
  }
}
export const appendSessionRun = (args, { path = larkPrincipalSessionRunsPath } = {}) => {
  if (process.env.NODE_TEST_CONTEXT && path === larkPrincipalSessionRunsPath) return
  try {
    appendFileSync(path, `${JSON.stringify(sessionRunRow(args))}\n`, { mode: 0o600 })
  } catch (error) {
    console.warn(`[lark-worker] 私信会话台账没写上（忽略）：${String(error?.message || error).slice(0, 120)}`)
  }
}

const listOf = (data) => (Array.isArray(data?.sessions) ? data.sessions.filter((item) => item?.sessionId) : [])
const union = (a, b, max = IDS_MAX) => [...new Set([...(a || []), ...(b || [])].filter(Boolean))].slice(-max)

/** 全部会话记录，旧 → 新。读不到当空。 */
export const loadSessions = ({ path = PRINCIPAL_SESSIONS_PATH } = {}) => {
  try {
    return listOf(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return []
  }
}

const update = (path, mutate) => {
  let out = null
  updateJsonLocked(path, (data) => {
    const sessions = listOf(data)
    out = mutate(sessions)
    return out?.sessions ? { version: 1, sessions: out.sessions } : undefined
  }, { mode: 0o600 })
  return out
}

/**
 * 记一笔（有就并、没有就建）：taskIds / messageIds / acted 取并集，turns / usd 累加（传这一趟的数），cwd / project / contextTokens / forkedFrom 给了就换。
 * 拿到会话 id 就先记一次（不等跑完：中途被作废重领时要认得回来），跑完再记花费。返回记下的那条。
 */
export const rememberSession = ({ sessionId, cwd, project, taskIds = [], messageIds = [], turns = 0, usd = 0, contextTokens, acted = [], forkedFrom, seenMs, scope, now = Date.now(), path = PRINCIPAL_SESSIONS_PATH } = {}) => {
  if (!sessionId) return null
  const at = new Date(now).toISOString()
  return update(path, (sessions) => {
    const prev = sessions.find((item) => item.sessionId === sessionId) || { sessionId, startedAt: at, turns: 0, usd: 0 }
    const next = {
      ...prev,
      cwd: cwd ?? prev.cwd ?? null,
      project: project ?? prev.project ?? null,
      taskIds: union(prev.taskIds, taskIds),
      messageIds: union(prev.messageIds, messageIds),
      lastAt: at,
      turns: (prev.turns || 0) + (Number(turns) || 0),
      usd: Math.round(((prev.usd || 0) + (Number(usd) || 0)) * 10_000) / 10_000,
      contextTokens: contextTokens ?? prev.contextTokens ?? null,
      acted: [...(prev.acted || []), ...acted].slice(-ACTED_MAX),
      seenMs: seenMs ?? prev.seenMs ?? null,
      ...(forkedFrom ? { forkedFrom } : {}),
      ...(scope ? { scope } : {}),
    }
    const kept = sessions.filter((item) => item.sessionId !== sessionId && now - Date.parse(item.lastAt || item.startedAt || '') < SESSION_KEEP_MS)
    return { sessions: [...kept, next], saved: next }
  }).saved
}

/** 这段会话被别的单占着就返回 { taskId, pid, at }，没占 / 占的进程没了 / 就是这张单自己占的返回 null。纯函数（alive 可注入）。 */
export const sessionHolder = (session, { taskId = null, alive = pidAlive } = {}) => {
  const busy = session?.busy
  return busy?.taskId && busy.taskId !== taskId && alive(busy.pid) ? busy : null
}

/** 占住：{ ok: true }；被别的单占着 { ok: false, held }（调用方改用 --fork-session）。没有这段会话的记录也算占到（没什么可冲突的）。 */
export const markSessionBusy = ({ sessionId, taskId, pid = process.pid, now = Date.now(), alive = pidAlive, path = PRINCIPAL_SESSIONS_PATH }) => {
  const out = update(path, (sessions) => {
    const found = sessions.find((item) => item.sessionId === sessionId)
    const held = sessionHolder(found, { taskId, alive })
    if (!found || held) return { held: held || null }
    return { sessions: sessions.map((item) => (item === found ? { ...item, busy: { taskId, pid, at: new Date(now).toISOString() } } : item)), held: null }
  })
  return out?.held ? { ok: false, held: out.held } : { ok: true }
}

/** 放开：只放自己占的那一笔。 */
export const releaseSession = ({ sessionId, taskId, path = PRINCIPAL_SESSIONS_PATH }) => {
  const out = update(path, (sessions) => {
    const found = sessions.find((item) => item.sessionId === sessionId && item.busy?.taskId === taskId)
    if (!found) return {}
    const { busy: _busy, ...rest } = found
    return { sessions: sessions.map((item) => (item === found ? rest : item)), released: true }
  })
  return Boolean(out?.released)
}
