/**
 * 会话登记的「在等别人回」（aven 11-28 分身批 3「到期跟进」，docs/plan/plan-twin-week-2026-11-28.md）：
 * 近 14 天 bot 账号发出的 18 份对接文档，17 份是 Claude Code / PTC 会话按 ~/.ai-rules/rules/lark-outbound.md 手发的（lark-cli --as bot），
 * 没有任务、没记在等谁，13 份 4 小时内被 @ 的后端没在话题里回，都是 aven 自己去话题里催。
 *
 * 不另写一套催办：会话发完对接 md / 联调阻塞后调一次 `lark-bot wait …`（网关 POST /lark/waits），这里在任务库建一张「在等别人」的单，
 * 交给现有的挂起催办（lib/lark-parked-reminder）：4 小时在原话题 @ 他、8 小时私信负责人，催之前核他回没回（本机镜像）。
 *
 * 这张单就是一个「问」（aven 12-02 PR-02374：oakley 在话题里答了，入口不认、催办核到「回了」就静默结掉，答复没人接，第二天才有人回他）：
 *   · 问一律发在话题里（登记时核 askNotInThread；会话用 `lark-say --ask` 发问顺手登记）；范围 = 那个话题（或直接引用它的回复），
 *     范围里谁说的都算（@ 谁只决定没人答时催谁，--on 可以不给）；
 *   · 范围里有人说话，入口当场读（lib/lark-ingest ask_reply 触发、lib/lark-wait-reply）：一段讨论并进一张单读、只回一次；
 *     有结论了记 answeredAt、按登记的 then 往下（默认再私信负责人谁回了什么），问不关，范围里安静满 24 小时才结；
 *   · 「说过话」不等于有结论：催办不再凭这个结单；范围里有话入口没读到的，私信负责人一次（missedAskReplies 兜底）。
 *
 * 这张单长什么样（buildSessionWaitTask）：
 *   · source = 'session-wait'，id = `sw-<要他东西的那条 om_>`——同一条消息重复登记命中同一个 id，不重复建；id 不等于任何消息 id，
 *     「回复的就是任务原消息」那条锚定（lib/lark-control-channel resolveResumeTarget 的 store.get(root)）不会把话题里的回复认成续跑；
 *   · status = waiting_confirmation、parkedAt = 那条消息发出的时刻、waits 写好（谁、等他答什么、要他东西的那条）；threadRootId 留空（不进同话题归并）；
 *   · 契约 deliverable = 'wait'：不在「永不催」的那几类里（会被催），也不是 change（每日汇总「等材料」不列它）。
 * 为什么不会被 worker 领去跑：worker 只领 queued / received（store claimable），这张单一直是 waiting_confirmation；
 * 把挂起单放回队列的几条路（补料续跑 resumeWithSupplement、主题归并 mergeIntoTask、人工 retry、误结单重开 reopenClosed）在任务库里对它一律不放行，
 * claimable 也把它排除（第二道）；控制通道的续跑锚定、同话题挂起归并不认它。它从头到尾只有「挂着（可带 answeredAt）→ 结掉」两态。
 * 去向表（lib/lark-outbound-routes）单独一行 session_wait：挂起那两格许在原会话 @ 人（第 1 轮原话题催、之后私信负责人），其余格子都不发。
 */

import { readFileSync } from 'node:fs'

import { conversationModeOf } from './lark-group-exit.mjs'
import { fillMirrorBodies } from './lark-msg-mirror-fill.mjs'
import { larkGatewaySecretPath } from './lark-paths.mjs'
import { mirrorDir } from './lark-msg-mirror.mjs'
import { SESSION_WAIT_SOURCE, isSessionWaitTask } from './lark-outbound-routes.mjs'
import { keepRole, mentionOf, waitsFrom } from './lark-people.mjs'
import { readSessionField } from './lark-session-inbox.mjs'
import { isParked } from './lark-task-status.mjs'
import { nextWorkdayAt } from './lark-work-hours.mjs'
import { SUBJECT_TYPES, normalizeSubject, pickSubjects } from './lark-subject-keys.mjs'
import { SUBJECT_DUE_WORKDAYS, subjectWaitFields } from './lark-subject-waits.mjs'
import { addWorkdays } from './lark-wait-watch.mjs'

export { SESSION_WAIT_SOURCE, isSessionWaitTask } from './lark-outbound-routes.mjs'
// 登记的是哪种发出去的东西：只决定单子的标题叫法。api_doc / api_blocker / backend_deploy / decision 是会话手发的
//（lark-outbound.md 的三节，lark-bot wait；backend_deploy / decision 是「等后端 / 等拍板：直接问到人」那一节的①②，aven 11-28 接上）。
// await = 对方已经许了下文（「有了同步你」「周五给」）、我们只是顺手问个时间：不追，到期私信负责人一次（judgment.md §5.4，aven 12-09 PR-02418 oakley）。
export const SESSION_WAIT_KINDS = Object.freeze({ api_doc: '接口对接', api_blocker: '联调阻塞', backend_deploy: '等后端部署', decision: '等拍板', await: '等对方给' })
// bot 自己发、进程内登记的（不开放给 lark-bot wait 命令行）：env_down = 部署复测碰上环境接口报错、回群 @ 后端那条（lib/lark-env-down-post，aven 11-30）。
// work_after = 放行草稿后许的下文要等别人的东西（工作单 owes.when=after，lib/lark-twin-owes，aven 12-09）：等到了接着做，下一个工作日 18:00 没等到私信 aven、结掉。
export const BOT_WAIT_KINDS = Object.freeze({ env_down: '环境接口报错', work_after: '等着接着做' })
// 等的是后端的几种（readWaitBody 只收后端，lib/lark-people keepRole）。
const BACKEND_WAIT_KINDS = new Set(['api_doc', 'api_blocker', 'backend_deploy', 'env_down'])
// 等对方给的东西，没等到就收的钟点：那天 / 下一个工作日 18:00（工作时区，judgment.md §5.3）。
export const AWAIT_DUE_MIN = 18 * 60
const kindLabel = (kind) => SESSION_WAIT_KINDS[kind] || BOT_WAIT_KINDS[kind]

// 问出去以后跟不跟（aven 12-08 PR-02875，docs/plan/plan-backend-wait-style-2026-12-08.md）：
//   remind = 提醒一次就算尽责——问题在别人那（环境接口报错 / 后端还没部署 / 联调卡在后端），发出那条 @ 他的就是提醒，
//            之后不在群里追、不私信负责人「没人回」；后端接住了（「明天」）交给 bot 到点去环境上验一次（lib/lark-wait-watch），验完 / 说一句就收；
//   chase  = 现在的催法（4 小时原话题追、8 小时私信负责人）：卡的是前端自己还没写完的活（对接、拍板），或负责人明说「跟到 XX 为止」（until）；
//   expire = 不催、也不验：到期私信负责人一次、结掉（work_after / await；到期时刻只在 lib/lark-parked-reminder awaitDueOf 定）。
//            要追的问（chase）被等的人接了话没给（入口读成 progress：「在弄」「有了同步你」「周五给」）= 他许了下文，同样按 expire 走，
//            不另存字段、由 awaitDueOf 从话题里那句现算（aven 12-09：oakley 说了「有了同步你」，bot 第二天还在群里追「给个时间呗」）。
// 判跟不跟只问 followOf，别处不按 kind 另写分支。
export const FOLLOW_BY_KIND = Object.freeze({ env_down: 'remind', backend_deploy: 'remind', api_blocker: 'remind', api_doc: 'chase', decision: 'chase', work_after: 'expire', await: 'expire' })
export const followOf = (task) => (isSessionWaitTask(task) ? task.sessionWait?.follow || FOLLOW_BY_KIND[task.sessionWait?.kind] || 'chase' : 'chase')
// 负责人说「跟到 XX 为止」（command=follow，lib/lark-follow-command；或会话登记时 --until）：改成 chase、记下跟到什么为止。纯函数，改的是传进来的单。
export const markFollowUntil = (task, { until, by = null, now = Date.now() } = {}) => {
  task.sessionWait = { ...(task.sessionWait || {}), follow: 'chase', until: String(until || '').trim().slice(0, 120) || null, untilBy: by, untilAt: new Date(now).toISOString() }
  return task
}
export const sessionWaitIdOf = (messageId) => `sw-${messageId}`

const text = (value) => String(value ?? '').trim()
const listOf = (value) => [...new Set((Array.isArray(value) ? value : String(value ?? '').split(',')).map(text).filter(Boolean))]

// 网关收到的登记（纯函数）：{ chatId, messageId, on, item, kind?, project?, title?, env? } → { ok, value } / { ok: false, error }。
// on 里的负责人本人去掉（他看私信，不在群里 @ 他催：lib/lark-people mentionOf）；只剩他一个就不收。internal：bot 进程内登记（才认 BOT_WAIT_KINDS）。
export const readWaitBody = (body = {}, { config = {}, internal = false } = {}) => {
  const chatId = text(body.chatId)
  const messageId = text(body.messageId)
  const on = listOf(body.on)
  const item = text(body.item)
  const kind = text(body.kind) || 'api_doc'
  const errors = []
  if (!chatId.startsWith('oc_')) errors.push('--chat 要群的 oc_ id')
  if (!messageId.startsWith('om_')) errors.push('--message 要 om_ 开头的消息 id（话题里 @ 后端的那条）')
  const notOpenId = on.filter((id) => !id.startsWith('ou_'))
  // --on 可以不给（aven 12-02：问给整个话题、没 @ 谁的也登记——范围里谁答都算，只是没人可催，到点只私信负责人）。
  if (notOpenId.length) errors.push(`--on 要 ou_ 开头的 open_id，逗号隔开（${notOpenId.join('、')} 不是）`)
  if (!item) errors.push('--item 要写等他答的事，一句')
  const then = text(body.then) || 'principal'
  if (!ASK_THEN.includes(then)) errors.push(`--then 只能是 ${ASK_THEN.join(' / ')}`)
  if (!Object.hasOwn(SESSION_WAIT_KINDS, kind) && !(internal && Object.hasOwn(BOT_WAIT_KINDS, kind))) errors.push(`--kind 只能是 ${Object.keys(SESSION_WAIT_KINDS).join(' / ')}`)
  // 等后端的几种（对接 / 联调阻塞 / 等部署 / 环境报错）只 @ 后端：名录里角色认得出、不是后端的拒收并点名（aven 12-01 PR-02875：会话把 App 端的 Conrad 当后端登记）。
  const all = on.map((openId) => mentionOf(openId, { config })).filter(Boolean)
  const { kept: mentions, dropped } = BACKEND_WAIT_KINDS.has(kind) ? keepRole({ mentions: all, role: '后端', project: text(body.project) || null, config }) : { kept: all, dropped: [] }
  if (dropped.length) errors.push(`--on 里 ${dropped.map((d) => `${d.name}（${d.role}）`).join('、')} 不是后端，${kindLabel(kind) || kind}不等他；改成后端的 open_id 再登记`)
  if (!errors.length && on.length && !mentions.length) errors.push('--on 里只有负责人本人：他看私信，不在群里催他')
  if (errors.length) return { ok: false, error: errors.join('；') }
  // 按事项认（aven 12-09，lib/lark-subject-waits）：--subject <type:key>（可重复）、--origin <许下文给的那条 om_>、--parent <父在等单 id>。
  const subjects = pickSubjects(listOf(body.subject ?? body.subjects))
  const badSubjects = listOf(body.subject ?? body.subjects).filter((raw) => !normalizeSubject(raw))
  if (badSubjects.length) errors.push(`--subject 写成 type:key（type 只能是 ${Object.keys(SUBJECT_TYPES).join(' / ')}）：${badSubjects.join('、')} 不对`)
  const origin = text(body.origin)
  if (origin && !origin.startsWith('om_')) errors.push('--origin 要 om_ 开头的消息 id（许下文给对方的那条，进展回它下面）')
  if (errors.length) return { ok: false, error: errors.join('；') }
  return { ok: true, value: { chatId, messageId, mentions, item: item.slice(0, 300), kind, then, ...(subjects.length ? { subjects, origin: origin || null } : {}), ...(text(body.parent) ? { parent: text(body.parent).slice(0, 120) } : {}), project: text(body.project) || null, title: text(body.title).slice(0, 80) || null, env: text(body.env).slice(0, 20) || null, until: text(body.until).slice(0, 120) || null, session: readSessionField(body.session), ...(internal ? internalOf(body) : {}) } }
}

// 问有了结论之后的下文（aven 12-02，登记时会话说清问这个是为了什么——会话多半早就结束了，答复要有人接）：
//   principal（默认）= 群里照常回对方一句接住，再私信负责人「谁回了什么」，要接着做他回那条就行；ack = 只在群里接住，不私信。
export const ASK_THEN = Object.freeze(['principal', 'ack'])

// 问一律发在话题里（aven 12-02「问一律发成话题，主楼里不引用的回答不接」）：要他东西的那条读得到、却不在任何话题里（主楼直发）就不收，
// 让会话改成回在相关消息下开话题再登记。读不到那条（镜像没补上）照收——核不了不拦。bot 进程内登记的（环境报错那条）自己就是话题里回的，不核。
export const askNotInThread = (record) => Boolean(record) && !record.thread_id
const NOT_IN_THREAD = '问要发在话题里：用 lark-say --reply <相关消息的 om_> 回在那条下面开话题再登记（主楼直发的问，别人不引用地回了 bot 连不上）'
// 私聊里的问不登记（有过一次：会话在私聊里问了一句，对方 5 分钟后就回了，分身私聊那条也处理了；
// 在等单这边范围按话题算、入口不收私聊、镜像里也没有对方的私聊消息，一直当没回，4 小时起草「还等你回」、8 小时私信说没人回）。
// 私聊的回复归分身私聊那条（lib/lark-twin-shadow：对方一说话当场判、起草回话私信 aven 放行），在等单只管群话题。
export const P2P_ASK = '私聊里的问不登记：对方在私聊里回了，分身私聊那条当场读、起草回话私信 aven 放行；在等单只管群话题里的问'

// bot 进程内登记才收的两项（lib/lark-env-down-post）：卡在哪一步、后端说好了要重跑什么（每项 { kind: task | wave, taskId?, project, env }）。
// watch=false：同一件事说过一次还不行（环境报错的 again，lib/lark-env-down-post）——这张只是记一笔，不再盯、不再验（R2 说一句就停）。
const internalOf = (body) => ({
  ...(body.watch === false ? { watch: false } : {}),
  stage: text(body.stage).slice(0, 20) || null,
  resumes: (Array.isArray(body.resumes) ? body.resumes : []).filter((r) => ['task', 'wave'].includes(r?.kind)).slice(0, 5).map((r) => ({ kind: r.kind, taskId: text(r.taskId) || null, project: text(r.project) || null, env: text(r.env) || null })),
})
const iso = (ms) => new Date(ms).toISOString()

// 建单（纯函数）。askedAtMs：要他东西的那条发出的时刻（镜像里补到了用它，补不到用登记时刻）——催办从这一刻起算 4 / 8 小时。
export const buildSessionWaitTask = ({ value, askedAtMs, now = Date.now(), mirrored = false }) => {
  const { chatId, messageId, mentions, item, kind, then = 'principal', project, title, env = null, stage = null, resumes = null, threadId = null, session = null, until = null, watch = true, subjects = [], origin = null, parent = null } = value
  // 按事项认（会话登记的许下文）：等到了走「接着做」那条路，回 origin 下面（lib/lark-subject-waits resumeWithEvidence）。
  const originId = origin || messageId
  const subjectFields = subjects.length ? {
    ...subjectWaitFields({ subjects, origin: { chatId, messageId: originId, threadId }, parent }),
    expireAt: iso(addWorkdays(askedAtMs, SUBJECT_DUE_WORKDAYS)),
    resume: { drafted: { id: originId, chatId, thread: threadId || null, source: 'group', venue: 'group', draft: null }, owes: { todo: item, when: 'after', waitFor: { who: null, what: item, subjects } } },
  } : (parent ? { parent } : {})
  const label = kindLabel(kind)
  return {
    id: sessionWaitIdOf(messageId),
    source: SESSION_WAIT_SOURCE,
    chatId,
    chatType: 'group',
    messageId,
    replyTarget: { messageId, inThread: true },
    threadRootId: null,
    project,
    operator: null,
    text: `${label}：${item}`,
    summary: title || `${project ? `${project} ` : ''}${label}`,
    status: 'waiting_confirmation',
    parkedAt: iso(askedAtMs),
    createdAt: iso(now),
    epoch: 0,
    contract: { v: 1, deliverable: 'wait', source: SESSION_WAIT_SOURCE, readOnly: true, expectsCode: false, emptyDiffOk: true, docsOnlyOk: true, api: true },
    waits: waitsFrom({ mentions, item, messageId, now: askedAtMs }),
    waitsEpoch: 0,
    sessionWait: { kind, item, then, follow: until ? 'chase' : FOLLOW_BY_KIND[kind] || 'chase', ...(until ? { until } : {}), ...(watch === false ? { watch: false } : {}), registeredAt: iso(now), mirrored, ...(threadId ? { threadId } : {}), ...(env ? { env } : {}), ...(stage ? { stage } : {}), ...(resumes?.length ? { resumes } : {}), ...(session ? { session } : {}), ...(kind === 'await' && !until ? { expireAt: iso(nextWorkdayAt(askedAtMs, AWAIT_DUE_MIN)) } : {}), ...subjectFields },
  }
}

// 一个话题同时只有一个问（aven 12-07 PR-02374：同一话题先后登记了 4 张都等 oakley，入口认回复只挂到最早那张，
// 后面几张一直当没回、照催「8 小时没人回」）。同话题再登记：话题里还开着的旧问结掉、并进新的；旧问还没结论的，被问的人和它上面记过的读法带进新单（carryAskState）。
export const olderAsksInThread = ({ store, chatId, threadId }) => (threadId
  ? (store?.list?.() || []).filter((task) => isSessionWaitTask(task) && isParked(task.status) && task.chatId === chatId && task.sessionWait?.threadId === threadId)
  : [])
// 并进新的问时带上旧问里「他回应过没有」记下的东西（aven 12-09 PR-02418 原样：16:33 问 oakley，16:36 他在话题里说「有接口文档了我同步你」、
// 入口读成 progress 记在旧问上；16:43 会话在同一话题又问「大概哪天能出」，新单只带了人、没带那句读法，被当成没回，第二天 09:47 又在群里追）。
// 这里只搬数据，回没回、还等不等只在 lib/lark-parked-reminder 判（owedWaits / awaitDueOf / settleSessionWait）。只搬还没结论的旧问（有结论的那件已经了了，新问是新的事）：
//   waits：它们等的人（同一个人以新的为准）；waitReplies / parkedRemindSkipped / missedNotified：旧问上记过的读法、核到回了的人、私信过的漏读；
//   eta：报过的最晚那个日子；scopeSince / mergedAsks：问的范围从最早那个旧问算起（他在旧问下说过的话照样算在这个问下面），旧问那几条本身不算谁说的话。
export const carryAskState = ({ task, older = [] }) => {
  const open = older.filter((item) => !item.sessionWait?.answeredAt)
  if (!open.length) return task
  const seen = new Set((task.waits || []).map((wait) => wait.openId))
  const carried = open.flatMap((item) => item.waits || []).filter((wait) => wait?.openId && !seen.has(wait.openId) && seen.add(wait.openId))
  const sw = task.sessionWait || {}
  const etas = [sw, ...open.map((item) => item.sessionWait || {})].filter((item) => Number.isFinite(Date.parse(item.eta || '')))
  const latest = etas.sort((a, b) => Date.parse(b.eta) - Date.parse(a.eta))[0] || null
  const since = Math.min(...open.map((item) => Math.min(Date.parse(item.sessionWait?.scopeSince || '') || Infinity, Date.parse(item.parkedAt || '') || Infinity)))
  const skipped = open.flatMap((item) => item.parkedRemindSkipped || []).filter((skip) => seen.has(skip.openId))
  const missed = [...new Set([...open.flatMap((item) => item.sessionWait?.missedNotified || []), ...(sw.missedNotified || [])])].slice(-50)
  const mergedAsks = [...new Set([...open.flatMap((item) => [item.messageId, ...(item.sessionWait?.mergedAsks || [])]), ...(sw.mergedAsks || [])].filter(Boolean))]
  return {
    ...task,
    waits: [...(task.waits || []), ...carried],
    ...(open.some((item) => item.waitReplies) ? { waitReplies: Object.assign({}, ...open.map((item) => item.waitReplies || {}), task.waitReplies || {}) } : {}),
    ...(skipped.length ? { parkedRemindSkipped: [...(task.parkedRemindSkipped || []), ...skipped] } : {}),
    sessionWait: {
      ...sw,
      ...(latest ? { eta: latest.eta, etaFrom: latest.etaFrom || null } : {}),
      ...(Number.isFinite(since) && since < (Date.parse(task.parkedAt || '') || Infinity) ? { scopeSince: new Date(since).toISOString() } : {}),
      ...(missed.length ? { missedNotified: missed } : {}),
      mergedAsks,
    },
  }
}

// 先许了下文、会话后才第一次登记的问（aven 12-09 定：登记时就转成等他、不催）。对方开口在先（「有了同步你」），当时还没有在等单，
// 入口读他那句时没有【我们在等回话】、不会记 progress；会话随后在同一话题问「大概哪天能出」、登记成要追的对接，满 4 个工作小时照追一次。
// 这里不另读人话：入口当时已经读过他那句、写了工作单（lib/lark-work-order）——when=after = 我们在等他的东西（或入口在别的在等单下读成 progress，
// 没读成 done），就是他许了下文。登记时把那句记成这张问的 progress、问的范围从它算起（scopeSince），往后转不转成等、到期怎么收只在
// lib/lark-parked-reminder awaitDueOf / expireAwait 判（和问之后才许的同一条路），这里只搬数据。
// 只认：同一个话题（入口任务的 threadRootId 就是话题号）、被等的人说的（没 @ 谁的问：负责人以外谁说的都算）、问之前 PRIOR_PROMISE_WORKDAYS 个工作日内；取最近那句。
export const PRIOR_PROMISE_WORKDAYS = 3
export const priorPromiseOf = ({ task, tasks = [], principal = null }) => {
  const threadId = task?.sessionWait?.threadId
  const askedAt = Date.parse(task?.parkedAt || '')
  if (!threadId || !Number.isFinite(askedAt) || followOf(task) !== 'chase' || task.sessionWait?.until) return null
  const waited = new Set((task.waits || []).map((wait) => wait.openId).filter(Boolean))
  const promised = (item) => item.intake?.waitReply !== 'done' && (item.workOrder?.when === 'after' || item.intake?.waitReply === 'progress')
  const atOf = (item) => Date.parse(item.messageCreatedAt || item.createdAt || '')
  const hit = tasks.filter((item) => item && item.id !== task.id && !isSessionWaitTask(item) && item.chatId === task.chatId && item.threadRootId === threadId &&
    item.messageId && item.operator && !item.fromPrincipal && item.operator !== principal && (!waited.size || waited.has(item.operator)) && promised(item) &&
    atOf(item) < askedAt && addWorkdays(atOf(item), PRIOR_PROMISE_WORKDAYS) >= askedAt).sort((a, b) => atOf(a) - atOf(b)).at(-1)
  if (!hit) return null
  const eta = Date.parse(hit.intake?.classification?.waitEta || '')
  return { messageId: hit.messageId, at: new Date(atOf(hit)).toISOString(), operator: hit.operator, ...(Number.isFinite(eta) ? { eta: new Date(eta).toISOString() } : {}) }
}
// 记到问上（纯函数）：那句算这个问的 progress，范围从那句算起；他报过日子、比问上记的晚就以它为准。
export const withPriorPromise = (task, prior) => {
  if (!prior) return task
  const sw = task.sessionWait || {}
  const since = Math.min(Date.parse(sw.scopeSince || '') || Infinity, Date.parse(prior.at))
  const laterEta = prior.eta && !(Date.parse(sw.eta || '') >= Date.parse(prior.eta))
  return {
    ...task,
    waitReplies: { ...(task.waitReplies || {}), [prior.messageId]: 'progress' },
    sessionWait: { ...sw, priorPromise: prior.messageId, scopeSince: new Date(since).toISOString(), ...(laterEta ? { eta: prior.eta, etaFrom: prior.messageId } : {}) },
  }
}

/**
 * 登记一次（网关 POST /lark/waits）。返回 { status, body }。
 * 先把要他东西的那条补进本机镜像（会话手发的不经发件簿，镜像里没有；催办核「他回了没有」要从它算起）：用 bot 身份读一次（lark-cli mget，
 * 话题里的会把整个话题一并带回）。补不到照样建单（催办核不了时照旧用 bot 身份催），返回里 mirrored=false。
 * deps.fill 可注入（单测）；dir 默认本机镜像目录（node --test 里默认关）。
 */
export const registerSessionWait = async ({ config = {}, store, body, now = Date.now(), internal = false, deps = {} }) => {
  const read = readWaitBody(body, { config, internal })
  if (!read.ok) return { status: 400, body: { ok: false, error: read.error } }
  const { value } = read
  const id = sessionWaitIdOf(value.messageId)
  if (store.has(id)) return { status: 200, body: { ok: true, existing: true, task: store.get(id) } }
  // 私聊和群的 chat_id 都是 oc_：用他的账号问一次会话形态（bot 不在别人和他的私聊里，补镜像那一步也读不到）；查不到按群收。
  if (!internal && (await (deps.chatMode || conversationModeOf)({ chatId: value.chatId })) === 'p2p') return { status: 400, body: { ok: false, p2p: true, error: P2P_ASK } }
  let record = null
  try {
    const got = await (deps.fill || fillMirrorBodies)({ ids: [value.messageId], chatId: value.chatId, dir: deps.dir === undefined ? mirrorDir() : deps.dir })
    record = got?.get?.(value.messageId) || null
  } catch (error) {
    console.warn(`[lark-gateway] 登记在等 ${id}：补那条消息进镜像失败（照样建单）：${String(error?.message || error).slice(0, 120)}`)
  }
  if (record?.chat && record.chat !== value.chatId) return { status: 400, body: { ok: false, error: `${value.messageId} 不在 ${value.chatId} 这个群里（在 ${record.chat}）` } }
  if (!internal && askNotInThread(record)) return { status: 400, body: { ok: false, error: NOT_IN_THREAD } }
  if (store.has(id)) return { status: 200, body: { ok: true, existing: true, task: store.get(id) } }
  const built = buildSessionWaitTask({ value: { ...value, threadId: record?.thread_id || null }, askedAtMs: Number.isFinite(record?.ct) ? record.ct : now, now, mirrored: Boolean(record) })
  const older = olderAsksInThread({ store, chatId: value.chatId, threadId: record?.thread_id || null })
  const carried = carryAskState({ task: built, older })
  const prior = priorPromiseOf({ task: carried, tasks: store.list?.() || [], principal: config.notifyOpenId || null })
  const task = store.upsert(withPriorPromise(carried, prior))
  for (const old of older) store.supersede({ id: old.id, bySiblingId: task.id, note: `同一话题又问了一句（${task.id}），并进新的问。` })
  console.log(`[lark-gateway] 登记在等 ${id}（${kindLabel(value.kind)}，${value.chatId}${record?.thread_id ? `，话题 ${record.thread_id}` : ''}）：${task.waits.length ? `等 ${task.waits.map((wait) => wait.openId).join('、')}` : '没 @ 谁，话题里谁答都算'}${record ? '' : '；那条没补进镜像，催之前核不了他回没回'}${prior ? `；他问之前在话题里许过下文（${prior.messageId}），按等他、不追` : ''}`)
  return { status: 200, body: { ok: true, task, mirrored: Boolean(record) } }
}

// 命令行参数（scripts/lark-wait.mjs，纯函数）：--chat --message --on（可重复 / 逗号隔开）--item [--kind] [--project] [--title]。
const FLAG_KEYS = { '--chat': 'chatId', '--message': 'messageId', '--on': 'on', '--item': 'item', '--kind': 'kind', '--project': 'project', '--title': 'title', '--then': 'then', '--until': 'until', '--subject': 'subject', '--origin': 'origin', '--parent': 'parent' }
export const WAIT_USAGE = 'usage: lark-bot wait --chat <oc_群> --message <话题里问的那条 om_> [--on <ou_被问的人>[,<ou_…>]] --item "<问的事，一句>" [--kind api_doc|api_blocker|backend_deploy|decision|await] [--then principal|ack] [--project PR-xxxx] [--title "<标题>"] [--until "<负责人说跟到什么为止>"] [--subject <bug:BUG-8370|i18n:<key>|api:/v1/…|project:PR-xxxx>（可重复，按事项认、不限群）] [--origin <许下文给对方的那条 om_>] [--parent <父在等单 id>]'
export const parseWaitArgs = (argv = []) => {
  const body = { on: [], subject: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, inline] = String(argv[i]).split(/=(.*)/s, 2)
    const key = FLAG_KEYS[flag]
    if (!key) return { ok: false, error: `不认识的参数 ${argv[i]}` }
    const val = inline ?? argv[(i += 1)]
    if (val === undefined || (inline === undefined && String(val).startsWith('--'))) return { ok: false, error: `${flag} 后面要跟值` }
    if (key === 'on') body.on.push(...listOf(val))
    else if (key === 'subject') body.subject.push(...listOf(val))
    else body[key] = val
  }
  if (!body.subject.length) delete body.subject
  return { ok: true, body }
}

// 网关写接口的密钥：进程环境里有用环境的，没有读密钥文件（scripts/lark-bot 的 SECRET_FILE 同一份）——会话直接 node scripts/lark-say.mjs 起，
// 环境里没有 LARK_GATEWAY_SECRET（12-02 测试群真机：--ask 发出去了、登记回 unauthorized）。读不到给空串（网关会拒，报出来）。
export const gatewaySecretOf = ({ env = process.env, read = () => readFileSync(larkGatewaySecretPath, 'utf8') } = {}) => {
  if (env.LARK_GATEWAY_SECRET) return env.LARK_GATEWAY_SECRET
  try {
    return String(read()).trim()
  } catch {
    return ''
  }
}

// 会话那边登记一次（scripts/lark-wait.mjs、scripts/lark-say.mjs --ask 共用）：POST 网关 /lark/waits。
// 返回 { ok, out（网关返回的 JSON）, raw, error }；连不上 / 网关拒绝都是 ok=false，不抛。fetchImpl 可注入（单测）。
export const postWait = async ({ body, url, secret = gatewaySecretOf(), fetchImpl = fetch } = {}) => {
  let response
  try {
    response = await fetchImpl(`${url}/lark/waits`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(secret ? { 'x-lark-gateway-secret': secret } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    })
  } catch (error) {
    return { ok: false, out: null, raw: '', error: `没连上网关（${url}）：${String(error?.message || error).slice(0, 120)}` }
  }
  const raw = await response.text()
  let out = null
  try {
    out = JSON.parse(raw)
  } catch {
    out = null
  }
  return response.ok && out?.ok ? { ok: true, out, raw, error: null } : { ok: false, out, raw, error: out?.error || `HTTP ${response.status}` }
}
