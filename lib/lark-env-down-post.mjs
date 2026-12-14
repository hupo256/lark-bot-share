/**
 * 环境接口报错：回群 @ 后端、登记在等、后端说好了只重跑没跑成的那一步——一处共用（aven 11-30「统一，bug 撞上环境挂了也回群」；
 * 规则 ~/.ai-rules/rules/lark-outbound.md「环境接口报错：回群 @ 后端」）。什么时候发、话怎么写在 lib/lark-env-down-ask.mjs（纯函数）。
 *
 * 三处调它（raiseEnvDown，ctx 由调用方拼）：
 *   · 部署后核对 / 补验（lib/lark-archive-retest envDownAiResult 把 envDown 写进结论）、bug 的自测闸（lib/lark-bug-selftest-gate applyGateFailed 同样写）——
 *     两种都在网关交付那张单时由 deliverEnvDownAsk 接（lib/lark-delivery，bug 单「群里静默」在这件事上例外，去向表那一格不动、这里直接走出口）；
 *   · 需求的发版前自测（lib/lark-wave 收口 env-down，worker 进程）：没有任务，按 worker 的 deps（列任务 / 登记在等走网关）调。
 *
 *   · 发到哪：问去向表 envDownAskChatOf——这次是从群里某条话题来的就回在那条话题里，否则项目群单发一条。
 *   · @ 谁：这个需求登记的后端（lib/lark-people holdersOf，不猜）；没登记就问负责人（lib/lark-ask role_holder，有单可挂时答了接着发），否则私信一句。
 *   · 在等谁：发成了登记一张会话登记那种在等单（lib/lark-session-wait，kind = env_down）。这条 @ 就是提醒（aven 12-08：follow=remind），不再催、不私信；
 *     由 lib/lark-wait-watch 每 30 分钟（上班时段）探一次环境，通了就走 resumeEnvDown 重跑；again 那条（之前说过、再跑还不行）只记一笔、不再盯；
 *     这一步「后端好了要重跑什么」记在它的 sessionWait.resumes 上。同需求同环境还挂着一张就不重复发，只把这一步挂上去。
 *   · 后端回话：入口认出他在回这张在等单（lib/lark-wait-reply），模型读成 progress（在看 / 启服务…）就接着等、不测不回；
 *     读成 done 就由 resumeEnvDown 把挂着的每一步各重跑一次（部署复测单 / bug 单按原单续跑，需求的发版前自测记一次重跑请求）。
 *   · 重跑通了：那张单交付时在原话题回「上面的问题已解决[赞]」（resolvedDueOf，每条在等单一次）；还不通就在同一个话题里再说一句（again）。
 *   · 下班时段（晚上 / 周末）群里不发：只私信负责人一句，不排程补发。
 */

import { ask } from './lark-ask.mjs'
import { ENV_DOWN_RESOLVED_TEXT, ENV_DOWN_WAIT_KIND, envDownAskText, envDownNoteText, envDownWaitItem, isQuietHour, lastEnvDownWaitOf, normalizeEnvDown, openEnvDownWaitOf, planEnvDownAsk, resolvedDueOf } from './lark-env-down-ask.mjs'
import { replyKeyFor, sendChatNote, sendPrincipalNote } from './lark-group-exit.mjs'
import { envDownAskChatOf } from './lark-outbound-routes.mjs'
import { mirrorRowsOf, settleSessionWait } from './lark-parked-reminder.mjs'
import { holdersOf, mentionOf } from './lark-people.mjs'
import { loadProjectChats, projectChatFor } from './lark-project-chats.mjs'
import { matchBugId } from './lark-project-id.mjs'
import { registerSessionWait } from './lark-session-wait.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'

export const ENV_DOWN_PHASE = 'env_down_ask'
// 后端说好了要重跑的步骤（sessionWait.resumes 每项的 kind）：task = 按原单续跑（部署复测 / bug 单），wave = 需求的发版前自测再跑一轮
export const RESUME_TASK = 'task'
export const RESUME_WAVE = 'wave'

const resumeKey = (resume) => `${resume?.kind}:${resume?.taskId || ''}:${resume?.project || ''}:${resume?.env || ''}`

/**
 * 发群 + 登记在等（三处共用）。ctx：{ project, env, envDown, stage, subject?, held?, taskId?, thread?: { chatId, messageId }, resume: { kind, taskId?, project, env }, key? }
 *   thread：这次是从群里哪条话题来的（回在那条下）；taskId：回执 / 问负责人挂在哪张单上；key：幂等键（同一件事回执重试不重发）。
 * deps（可注入，单测 / worker）：listTasks / registerWait / settleWait / holdersOf / loadProjectChats / sendChatNote / sendPrincipalNote / ask / isQuietHour / fillMirror / mirrorDir。
 * 返回 { ok, did（none / skip / note / post）, reason, messageId, mentions, item, waitId, chatId }。
 */
export const raiseEnvDown = async ({ config = {}, store = null, ctx, now = Date.now(), deps = {} }) => {
  const envDown = normalizeEnvDown(ctx?.envDown)
  if (!envDown) return { ok: false, did: 'none', reason: '环境没挂' }
  const tasks = await (deps.listTasks || (async () => store?.list?.() || []))()
  // 同需求同环境挂着的那张：后端已经回了的先结掉（和挂起催办同一个判法），结掉了才算没在等
  let openWait = openEnvDownWaitOf({ tasks, project: ctx.project, env: envDown.env })
  const settle = deps.settleWait || ((args) => settleSessionWait({ ...args, rows: mirrorRowsOf({ task: args.task, config: args.config, now: args.now }) }))
  if (openWait && store && settle({ task: openWait, store, config, now })) openWait = null
  const holders = ctx.project ? await (deps.holdersOf || holdersOf)({ project: ctx.project, role: '后端', config }) : []
  const mentions = holders.map((holder) => mentionOf(holder.id, { config, name: holder.name || null })).filter(Boolean)
  const projectChatId = ctx.project ? projectChatFor((deps.loadProjectChats || loadProjectChats)(), ctx.project) || null : null
  const chatId = envDownAskChatOf({ thread: ctx.thread || null, projectChatId })
  const lastWait = openWait ? null : lastEnvDownWaitOf({ tasks, project: ctx.project, env: envDown.env, now })
  const plan = planEnvDownAsk({ ctx, openWait, lastWait, backends: mentions, chatId, quiet: (deps.isQuietHour || isQuietHour)(now) })
  const names = mentions.map((m) => m.name).filter(Boolean)
  if (plan.kind === 'skip') {
    // 这一步挂到那张在等单上：后端说好了一起重跑
    if (store && ctx.resume && !(openWait.sessionWait?.resumes || []).some((r) => resumeKey(r) === resumeKey(ctx.resume))) {
      openWait.sessionWait = { ...openWait.sessionWait, resumes: [...(openWait.sessionWait?.resumes || []), ctx.resume] }
      store.upsert(openWait)
    }
    return { ok: false, did: 'skip', reason: plan.reason, waitId: openWait.id, chatId: openWait.chatId, messageId: openWait.messageId }
  }
  if (plan.kind === 'note') {
    if (plan.reason === 'no_backend' && ctx.taskId && store?.get?.(ctx.taskId)) {
      const asked = await (deps.ask || ask)({ config, store, task: store.get(ctx.taskId), question: 'role_holder', params: { project: ctx.project, role: '后端' }, reason: `${ctx.env} 环境接口报错，要回群 @ 后端`, action: 'env-down-post', now })
      if (asked?.ok) return { ok: false, did: 'note', reason: plan.reason, noted: 'asked' }
    }
    const sent = await (deps.sendPrincipalNote || sendPrincipalNote)({ config, store, text: envDownNoteText({ envDown, project: ctx.project, reason: plan.reason, names, subject: ctx.subject || null }), taskId: ctx.taskId || null, kind: ENV_DOWN_PHASE, idempotencyKey: `${ctx.key || `edn-${ctx.project}-${envDown.env}`}-${plan.reason.slice(0, 4)}`.slice(0, 50), deps })
    return { ok: false, did: 'note', reason: plan.reason, noted: sent?.ok ? 'principal' : null }
  }
  const chat = plan.again
    ? { chatId: lastWait.chatId, chatType: 'group', messageId: lastWait.messageId, inThread: true, taskId: ctx.taskId || null }
    : { chatId, chatType: 'group', messageId: ctx.thread?.chatId === chatId ? ctx.thread.messageId || null : null, inThread: Boolean(ctx.thread?.messageId), taskId: ctx.taskId || null }
  const text = envDownAskText({ envDown, again: plan.again, stage: ctx.stage, subject: ctx.subject || null, held: ctx.held || null })
  const sent = await (deps.sendChatNote || sendChatNote)({ config, store, chat, phase: ENV_DOWN_PHASE, text, mentions, idempotencyKey: (ctx.key || `edn-${ctx.project}-${envDown.env}-${now}`).slice(0, 50), deps })
  if (!sent?.ok) return { ok: false, did: 'post', reason: sent?.reason || '发送失败' }
  const item = envDownWaitItem(envDown)
  const body = { chatId: chat.chatId, messageId: sent.messageId, on: mentions.map((m) => m.openId), item, kind: ENV_DOWN_WAIT_KIND, project: ctx.project, env: envDown.env, title: `${ctx.project} ${envDown.env} 环境接口报错`, stage: ctx.stage || null, resumes: ctx.resume ? [ctx.resume] : [], ...(plan.again ? { watch: false } : {}) }
  const register = deps.registerWait || ((args) => registerSessionWait({ config, store, body: args.body, now, internal: true, deps: { fill: deps.fillMirror, dir: deps.mirrorDir } }))
  const wait = await Promise.resolve(register({ body })).catch((error) => ({ body: { ok: false, error: String(error?.message || error) } }))
  const waitTask = wait?.body?.task || null
  if (!wait?.body?.ok) console.warn(`[lark-gateway] ${ctx.project} ${envDown.env} 回群 @ 后端发出去了，登记在等没成（不会催）：${wait?.body?.error || '?'}`)
  return { ok: true, did: 'post', messageId: sent.messageId, chatId: chat.chatId, mentions, item, waitId: waitTask?.id || null, reason: null }
}

// 网关交付一张单时（lib/lark-delivery）：部署复测 / bug 单结论里带 envDown → 发群 + 登记；这单之前说过、这轮跑通了 → 话题里说已解决。
// ctx 怎么拼：部署复测是 post_deploy，从发版那句的话题来就回那条（shipTask）；bug 单是 pre_ship，没有群话题，发项目群。
const ctxOfTask = ({ task, store, envDown }) => {
  const shipTask = task.deployRetest?.watchId ? store?.get?.(task.deployRetest.watchId) || null : null
  const bug = isBugTableTask(task)
  return {
    project: task.project || null, env: envDown.env, envDown, stage: task.deployRetest ? 'post_deploy' : 'pre_ship',
    subject: bug ? task.bugNo || matchBugId(task.summary || task.text) : null,
    held: task.deployRetest ? null : bug ? '先没合进去' : '先没发',
    taskId: task.id, thread: shipTask && shipTask.chatType !== 'p2p' ? { chatId: shipTask.chatId, messageId: shipTask.messageId || shipTask.id } : null,
    resume: { kind: RESUME_TASK, taskId: task.id, project: task.project || null, env: envDown.env },
    key: replyKeyFor(task, 'edn'),
  }
}

export const deliverEnvDownAsk = async ({ config = {}, store, task, outcome, status, now = Date.now(), deps = {} }) => {
  const envDown = normalizeEnvDown(outcome?.envDown)
  if (!envDown) {
    const wait = task?.envDownPost?.waitId ? store?.get?.(task.envDownPost.waitId) || null : null
    if (!resolvedDueOf({ task, outcome, status, wait })) return null
    wait.envDownResolvedAt = new Date(now).toISOString()
    store.upsert(wait)
    if ((deps.isQuietHour || isQuietHour)(now)) return { ok: false, resolved: true, reason: '下班时段，没在群里说已解决' }
    const sent = await (deps.sendChatNote || sendChatNote)({ config, store, chat: { chatId: wait.chatId, chatType: 'group', messageId: wait.messageId, inThread: true, taskId: task.id }, phase: ENV_DOWN_PHASE, text: ENV_DOWN_RESOLVED_TEXT, idempotencyKey: replyKeyFor(task, 'edr'), deps })
    return { ok: Boolean(sent?.ok), resolved: true, messageId: sent?.messageId || null, reason: sent?.reason || null }
  }
  if (task.envDownPost?.epoch === (task.epoch || 0)) return null
  const out = await raiseEnvDown({ config, store, ctx: ctxOfTask({ task, store, envDown }), now, deps })
  if (out.waitId) {
    task.envDownPost = { waitId: out.waitId, epoch: task.epoch || 0, env: envDown.env, at: new Date(now).toISOString() }
    store?.upsert?.(task)
  }
  return out
}

// 负责人答了这个需求的后端是谁（lib/lark-ask 挂着的动作 env-down-post）：这单还停在环境挂了的那份结论上、这一代还没发过，就照常发。
export const repostEnvDownAsk = async ({ config = {}, store, task, now = Date.now(), deps = {} }) => {
  if (!normalizeEnvDown(task?.outcome?.envDown) || task.envDownPost?.epoch === (task.epoch || 0)) return { ok: false, reason: '不用再发' }
  const out = await deliverEnvDownAsk({ config, store, task, outcome: task.outcome, status: task.status, now, deps })
  return { ok: Boolean(out?.ok), reason: out?.reason || null }
}

/**
 * 后端说好了（lib/lark-wait-reply 读成 done，落地时调）：把这张在等单上挂着的每一步各重跑一次。reply = 他那条消息建的单（续跑时当补料并进去）。
 *   task：第一张按原单续跑（store.mergeIntoTask：done 的重开、挂起的续跑，这条并进去当补料）；之后几张挂起的续跑（resumeWithSupplement），已了结的不动；
 *   wave：需求的发版前自测记一次重跑请求（deps.requestWaveRerun → lib/lark-wave-store requestWaveRerun），worker 下一拍在同一个提交上再跑一轮。
 * 返回 [{ kind, taskId?, ok, how }]。
 */
export const resumeEnvDown = ({ store, wait, reply, deps = {} }) => {
  const done = []
  let merged = false
  for (const resume of wait?.sessionWait?.resumes || []) {
    if (resume.kind === RESUME_WAVE) {
      const ok = Boolean(deps.requestWaveRerun?.({ project: resume.project, env: resume.env, why: `后端说 ${resume.env} 好了（${reply?.id || '?'}）` }))
      done.push({ kind: RESUME_WAVE, project: resume.project, env: resume.env, ok, how: ok ? 'rerun_requested' : 'no_runner' })
      continue
    }
    const target = resume.taskId ? store.get(resume.taskId) : null
    if (!target) {
      done.push({ kind: resume.kind, taskId: resume.taskId, ok: false, how: 'missing' })
      continue
    }
    if (!merged && reply?.id && store.get(reply.id)) {
      const out = store.mergeIntoTask({ fromId: reply.id, intoId: target.id })
      merged = Boolean(out)
      done.push({ kind: RESUME_TASK, taskId: target.id, ok: merged, how: out?.mode || 'merge_refused' })
      continue
    }
    const parked = target.status === 'waiting_confirmation' || target.status === 'blocked'
    const out = parked ? store.resumeWithSupplement({ id: target.id, supplementText: `后端说 ${resume.env} 好了，重跑刚才没跑成的那一步`, operator: reply?.operator || null }) : null
    done.push({ kind: RESUME_TASK, taskId: target.id, ok: Boolean(out), how: out ? 'resumed' : `skip_${target.status}` })
  }
  return done
}

/**
 * 需求的发版前自测（lib/lark-wave，worker 进程）碰上环境挂了：没有任务、手里没有任务库，列任务 / 登记在等都走网关（gateway：listTasks / registerWait）。
 * 收口挂了不拦发版（降级、部署后补验），所以话里不说「先没发」；后端说好了在同一个提交上再跑一轮（resume kind = wave）。
 * worker 这边改不了网关的任务库：同需求同环境已经在等时只跳过，这一轮的重跑挂不上那张在等单（那张单自己的那一步照样会重跑）。
 */
export const raiseWaveEnvDown = ({ config = {}, gateway, project, env, envDown, head = null, now = Date.now(), deps = {} }) => raiseEnvDown({
  config,
  store: null,
  ctx: { project, env, envDown: { env, ...envDown }, stage: 'pre_ship', resume: { kind: RESUME_WAVE, project, env }, key: `edn-${project}-${env}-${String(head || '').slice(0, 8)}` },
  now,
  deps: { listTasks: () => gateway.listTasks(), registerWait: ({ body }) => gateway.registerWait({ ...body, internal: true }).then((res) => ({ body: res })), ...deps },
})
