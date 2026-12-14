/**
 * 负责人私信会话能自己动的手（aven 12-10，docs/plan/plan-principal-session-2026-12-10.md「接口约定」B）：
 * 看开着的草稿 / 放行 / 结掉、看没结的单 / 结单、改 bug 状态。原来只有网关收到固定口令或分类字段才办得了。
 *
 * 这里只认「说的是哪一条」、调现成的那一份、把结果照实翻成 JSON，不另写一份逻辑：
 *   · 分身草稿：lib/lark-twin-label releaseDraftAndFollowUp / applyTwinLabel（口令「发」「不用回」走的同一份）；
 *   · 扣在单上的草稿：lib/lark-delivery deliverHeldGroupReply / dropHeldGroupReply（「就这样回」走的同一份）；
 *   · 结单：lib/lark-close-say closeFromCli（lark-bot close 同一份）；改 bug 状态：lib/lark-bug-status-command applyBugStatusCommand。
 * 话都从出口出去，去重、署名、他本人已回就不发、分身停着就扣下照旧；出口没真发的一律 ok=false、带原因。
 * 跑在 gateway 进程里（标注 / 断点 / 任务库只有它写）；谁能进来由 lib/lark-routes-principal 核。没有发环境的口子（aven 12-10 定：发环境走老路）。
 *
 * 每个动作返回 { ok: true, what, … } 或 { ok: false, code, reason, … }。code：bad_request / forbidden / not_found / settled（已经了结）/ not_sent（没发出去）/ failed。
 */
import { BUG_STATUS_COMMAND_KEYS } from './lark-ai-result.mjs'
import { bugNoIn, bugNoOfTask } from './lark-bug-record.mjs'
import { readBugStatusByNo } from './lark-bug-record-watch.mjs'
import { applyBugStatusCommand, bugStatusValueOf } from './lark-bug-status-command.mjs'
import { closeFromCli } from './lark-close-say.mjs'
import { isAwaitingPrincipal } from './lark-daily-digest.mjs'
import { deliverHeldGroupReply, dropHeldGroupReply } from './lark-delivery.mjs'
import { appendDecision, decisionRecordOf } from './lark-feedback-log.mjs'
import { canTrigger } from './lark-grants.mjs'
import { chatLabel, headline } from './lark-human-text.mjs'
import { mirrorLookup } from './lark-msg-mirror.mjs'
import { nameOfOpenId } from './lark-people.mjs'
import { heldDraftFor, obligationIdFor } from './lark-reply-obligation.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'
import { isControlActiveStatus } from './lark-task-status.mjs'
import { DRAFT_WINDOW_MS, openDraftsOf, releaseNoteText } from './lark-twin-draft.mjs'
import { applyTwinLabel, releaseDraftAndFollowUp } from './lark-twin-label.mjs'
import { readTwinObservations } from './lark-twin-ledger.mjs'
import { owesOfDrafted } from './lark-twin-owes.mjs'
import { TWIN_COMMAND_TYPE, noteIdOf, readShadowEvents, readTwinLabels, reduceShadow, stateOfNote } from './lark-twin-shadow-state.mjs'

const refuse = (code, reason, extra = {}) => ({ ok: false, code, reason, ...extra })
const clip = (text, max) => String(text || '').trim().slice(0, max)
const ASKED_MAX = 1500

// ── 草稿 ────────────────────────────────────────────────

const statesOf = (deps) => reduceShadow((deps.readEvents || readShadowEvents)())
// 一条草稿了结没有只看三样：放行过 / 结掉了 / 被连发并进后面那条（同 lib/lark-twin-draft openDraftsOf）。
const settledWhy = (state) => (state.released?.held ? '放行过，但当时没真发出去（分身停着 / 演练），已经了结' : state.released ? '已经放行过了' : state.dismissed ? '已经结掉了' : state.merged ? '被他后面那条并掉了' : null)

// 扣在单上、还能放的草稿：窗口内扣下的，或单子还开着、仍在等他的。单子已经被结 / 并走 / 判不处理的不列；一条群消息只列一次（义务是按消息记的）。
const heldRowsOf = ({ store, now }) => {
  const rows = new Map()
  for (const task of store.list()) {
    const held = heldDraftFor(task)
    if (!held || task.status === 'superseded' || task.status === 'ignored') continue
    if (now - Date.parse(held.at || '') > DRAFT_WINDOW_MS && isAwaitingPrincipal(task) !== 'held') continue
    const key = `${task.chatId}:${obligationIdFor(task)}`
    if (!rows.has(key) || task.id === held.taskId) rows.set(key, { task, held })
  }
  return [...rows.values()]
}

const drafts = ({ config, store, now, deps }) => {
  const states = statesOf(deps)
  const open = openDraftsOf({ states, now, needText: false })
  // 对方原话：群里的按观察账，私聊正文不存档，给判断时写的那句大意（askedIsGist）。
  const asks = new Map(open.length ? (deps.readObservations || readTwinObservations)().map((record) => [record.messageId, record.text]) : [])
  const twin = open.map((event) => {
    const gist = event.source === 'p2p' || !asks.get(event.id)
    return {
      id: event.id, kind: 'twin', to: event.senderName || null, chat: event.source === 'p2p' ? '私聊' : event.chatName || null, chatId: event.chatId,
      asked: clip(gist ? states.get(event.id)?.judged?.verdict?.gist : asks.get(event.id), ASKED_MAX) || null, ...(gist ? { askedIsGist: true } : {}), askedAt: event.askedAt || null,
      draft: event.draft || null, ...(event.emoji ? { emoji: event.emoji } : {}), ...(event.ask ? { ask: event.ask } : {}),
      // posted：那句已经从他账号回出去了，放行 = 接着去做 then；external：外部群他的账号发不了，只能他自己贴。
      ...(event.posted ? { posted: true } : {}), ...(event.external ? { external: true } : {}), ...(owesOfDrafted(event) ? { then: owesOfDrafted(event).todo } : {}),
      at: event.at, noteId: noteIdOf(event),
    }
  })
  const textOf = deps.messageText || (({ chatId, messageId }) => mirrorLookup({ chatId, now })(messageId)?.content)
  const held = heldRowsOf({ store, now }).map(({ task, held: draft }) => ({
    id: task.id, kind: 'held', to: task.operatorName || nameOfOpenId({ openId: task.operator, task, config }) || task.operator || null, chat: chatLabel(task), chatId: task.chatId,
    asked: clip(textOf({ chatId: task.chatId, messageId: obligationIdFor(task) }) || task.privateOrigin?.anchorHead || task.summary, ASKED_MAX) || null, askedAt: task.replyTargetAt || task.messageCreatedAt || task.createdAt || null,
    draft: draft.text, ...(draft.reason ? { heldBecause: draft.reason } : {}), at: draft.at, taskStatus: task.status,
  }))
  const rows = [...twin, ...held].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  return { ok: true, what: `${rows.length} 条草稿开着`, drafts: rows }
}

// 说的是哪条：草稿的 id（原消息 / 单 id），或私信他那条的 id（他引用的就是那条）。还开着的分身草稿优先，其次扣在单上的。
const findDraft = ({ id, store, deps }) => {
  const states = statesOf(deps)
  const state = [states.get(id), stateOfNote(states, id)].find((item) => item?.drafted && item.drafted.via !== 'held') || null
  if (state && !settledWhy(state)) return { drafted: state.drafted, states }
  const task = store.get(id) || store.findTaskByAnyReceipt?.(id) || null
  if (task && heldDraftFor(task)) return { task, states }
  if (state) return { missing: refuse('settled', `这条草稿${settledWhy(state)}，没动`) }
  return { missing: refuse('not_found', task ? '这张单上没有扣着的草稿（发过 / 结掉了，或之后发了更新的结论）' : `没有 ${id} 这条草稿`) }
}

const releaseTwin = async ({ config, store, drafted, text, now, deps }) => {
  if (drafted.external) return refuse('not_sent', '外部群他的账号发不了，这句要他自己贴过去')
  if (!text && drafted.posted && !owesOfDrafted(drafted)) return refuse('settled', '那句之前已经回过对方，没有要接着做的；要补一句带上改过的话，不管了就结掉')
  if (!text && !drafted.draft && !drafted.emoji) return refuse('bad_request', '这条没拟回话（要他本人定），放行要带上回什么')
  // 带了改过的话：照这句发（已经回过一句的 posted 也是再发这句），其余规则不变。
  const { sent, owes, followUp } = await (deps.releaseDraft || releaseDraftAndFollowUp)({ config, store, drafted: text ? { ...drafted, draft: text, posted: null } : drafted, now, deps: deps.twin || {} })
  if (!sent?.ok || sent.heldTwin) return refuse('not_sent', releaseNoteText({ sent, drafted: text ? { ...drafted, draft: text } : drafted }))
  // 下文建单在 release 这一步就等它的结果（口令那条路是后台跑、没接上另私信他）：没接上要让会话知道。
  const next = followUp ? await followUp.catch((error) => ({ ok: false, reason: String(error?.message || error).slice(0, 160) })) : null
  return {
    ok: true, what: sent.reacted ? `贴了 [${sent.reacted}]` : sent.posted ? '那句之前已经回过，接着去做下文' : '发出去了',
    messageId: sent.messageId || null, to: drafted.senderName || null, text: sent.reacted || sent.posted ? null : sent.refreshed?.text || text || drafted.draft,
    // 起草后那边又有人说了话：按新情况改过才发的 / 没改成照原句发的，要跟他照实说。
    ...(sent.refreshed?.lines?.length ? { rewritten: Boolean(sent.refreshed.rewritten), newLines: sent.refreshed.lines } : {}),
    ...(next ? { followUp: { todo: owes.todo, when: owes.when, ok: Boolean(next.ok), ...(next.waitId ? { waitId: next.waitId } : {}), ...(next.ok ? {} : { reason: next.reason || '?' }) } } : {}),
  }
}

const releaseHeld = async ({ config, store, task, asTask, text, now, deps }) => {
  const draft = heldDraftFor(task).text
  const sent = await (deps.deliverHeldGroupReply || deliverHeldGroupReply)({ config, store, task, text, ...(deps.exit ? { deps: deps.exit } : {}) })
  if (!sent.ok) return refuse('not_sent', sent.reason || '没发出去')
  // 拍板记录和「就这样回」同一本账：原样放行 / 改了再发（直接采纳率按它算）。
  ;(deps.appendDecision || appendDecision)(decisionRecordOf({ kind: text && text !== draft ? 'revise' : 'release', msg: { messageId: asTask.id, text: asTask.summary }, task, draft, now }))
  return { ok: true, what: '发出去了', messageId: sent.messageId || null, to: task.operatorName || null, text: text || draft }
}

const release = async ({ config, store, asTask, body, now, deps }) => {
  const found = findDraft({ id: body.id, store, deps })
  if (found.missing) return found.missing
  const text = String(body.text || '').trim() || null
  return found.drafted ? releaseTwin({ config, store, drafted: found.drafted, text, now, deps }) : releaseHeld({ config, store, task: found.task, asTask, text, now, deps })
}

// 结掉 = 他说「不用回」：分身草稿记标注 + 结掉；扣在单上的清掉草稿，单子还开着的照实带回（要结另走 close）。
const drop = ({ store, body, now, deps }) => {
  const found = findDraft({ id: body.id, store, deps })
  if (found.missing) return found.missing
  if (found.drafted) {
    ;(deps.applyLabel || applyTwinLabel)({ target: found.drafted.id, label: 'should_silent', states: found.states, labels: (deps.readLabels || readTwinLabels)(), now, deps: deps.twin || {} })
    return { ok: true, what: '结掉了，没发', id: found.drafted.id, to: found.drafted.senderName || null }
  }
  const { task } = found
  const out = (deps.dropHeldGroupReply || dropHeldGroupReply)({ task })
  if (!out.ok) return refuse('failed', out.reason)
  return { ok: true, what: '结掉了，没发', id: task.id, to: task.operatorName || null, ...(isControlActiveStatus(task.status) ? { taskStillOpen: task.status } : {}) }
}

// ── 单子 ────────────────────────────────────────────────

const tasks = ({ config, store, asTask }) => {
  // 没结的 = 控制通道能结的那几种（lib/lark-task-status）；本条自己、分身旁观打分的系统单不列。
  const rows = store.list()
    .filter((task) => isControlActiveStatus(task.status) && task.id !== asTask.id && task.commandType !== TWIN_COMMAND_TYPE)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .map((task) => ({
      id: task.id, status: task.status, title: headline(task) || null, project: task.project || null, chat: chatLabel(task),
      from: task.operatorName || nameOfOpenId({ openId: task.operator, task, config }) || null, at: task.createdAt || null,
      ...(task.suspected ? { suspected: true } : {}), ...(heldDraftFor(task) ? { heldDraft: true } : {}),
      ...(task.waits?.length ? { waitingFor: task.waits.map((wait) => wait.name || wait.openId).filter(Boolean) } : {}),
    }))
  return { ok: true, what: `${rows.length} 张单没结`, tasks: rows }
}

const close = async ({ config, store, asTask, body, deps }) => {
  const target = store.get(body.id)
  if (!target) return refuse('not_found', `没有 ${body.id} 这张单`)
  if (target.id === asTask.id) return refuse('bad_request', '这是本条私信自己的单，会话收尾时会结，不在这里结')
  const title = headline(target) || target.id
  const { status } = target
  const out = await (deps.closeFromCli || closeFromCli)({ config, store, id: target.id, body: { operator: asTask.operator, ...(body.closureReason ? { closureReason: body.closureReason } : {}) } })
  if (!out.body.ok) return refuse('settled', `「${title}」现在是 ${status}，不用再结`)
  return { ok: true, what: `结了「${title}」`, id: target.id, previousStatus: out.body.previousStatus || status, closureReason: out.body.closureReason || null, ...(out.body.owes ? { owes: out.body.owes.map((item) => item.name || item.openId), hint: out.body.hint } : {}) }
}

// ── bug 状态 ─────────────────────────────────────────────

const unquote = (text) => String(text || '').trim().replace(/^「|」$/g, '')
// 他说的状态（表里的叫法，或流转键）→ 能改成的那一档。认不出返回 null，由调用方列出能改的。
export const bugStatusKeyOf = ({ config = {}, text }) => BUG_STATUS_COMMAND_KEYS.find((key) => key === unquote(text) || bugStatusValueOf({ config, status: key }) === unquote(text)) || null

// 编号 → 那条 bug 的单；单子没有 / 清掉了就去表里按编号找记录（不止一条不猜）。
const bugTargetByNo = async ({ config, store, bugNo, deps }) => {
  const own = store.list().filter((task) => isBugTableTask(task) && bugNoOfTask(task) === bugNo)
  const task = own.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0]
  if (task) return { target: task.recordId ? task : { ...task, recordId: task.id } }
  const found = await (deps.readBugStatusByNo || readBugStatusByNo)({ bug: config.bugTable || {}, bugNo })
  if (!found.ok) return { reason: found.reason }
  return { target: store.get(found.recordId) || { id: found.recordId, recordId: found.recordId, text: bugNo } }
}

const bugStatus = async ({ config, store, asTask, body, deps }) => {
  const bugNo = bugNoIn(body.id)
  if (!bugNo) return refuse('bad_request', `认不出 bug 编号：${body.id}`)
  const status = bugStatusKeyOf({ config, text: body.status })
  if (!status) return refuse('bad_request', `表里改不了「${unquote(body.status)}」，能改成：${BUG_STATUS_COMMAND_KEYS.map((key) => bugStatusValueOf({ config, status: key })).filter(Boolean).join(' / ') || '（bug 表没配）'}`)
  const { target, reason } = await bugTargetByNo({ config, store, bugNo, deps })
  if (!target) return refuse('not_found', `没找到 ${bugNo}：${reason}`)
  const before = store.get(target.id)?.status || null
  // 原来私信他的那句收回来当结果：由会话自己跟他说，不另发一条。
  const told = []
  const out = await (deps.applyBugStatusCommand || applyBugStatusCommand)({
    config, store, task: asTask, command: { kind: 'bug_status', status }, target,
    say: { principal: async ({ text }) => { told.push(text); return { ok: true } } }, log: (line) => console.log(`[lark-gateway] ${line}`),
  })
  const said = told.join('\n')
  if (!out?.status) return refuse('failed', said || '没改成')
  const after = store.get(target.id)?.status || null
  return { ok: true, what: said, bugNo, recordId: out.recordId, status: out.status, ...(before !== after ? { closedTask: target.id } : {}) }
}

// ── 分派 ────────────────────────────────────────────────

// grant：每个动作按授权表哪一行核（lib/lark-grants），用的都是口令 / 分类那条路原来的行，不另开权限。needs：必填的入参。
export const PRINCIPAL_ACTIONS = Object.freeze({
  drafts: { run: drafts, grant: 'see_all_tasks', needs: [] },
  release: { run: release, grant: 'twin_label', needs: ['id'] },
  drop: { run: drop, grant: 'twin_label', needs: ['id'] },
  tasks: { run: tasks, grant: 'see_all_tasks', needs: [] },
  close: { run: close, grant: 'close_task', needs: ['id'] },
  'bug-status': { run: bugStatus, grant: 'principal_command', needs: ['id', 'status'] },
})

/** 做一个动作。asTask：会话正在办的那条私信的单（已由 lib/lark-routes-principal 核过）；身份按它的发话人重新问授权表，不认单上写的 fromPrincipal。 */
export const runPrincipalAction = async ({ action, config = {}, store, asTask, body = {}, now = Date.now(), deps = {} }) => {
  const spec = Object.hasOwn(PRINCIPAL_ACTIONS, action) ? PRINCIPAL_ACTIONS[action] : null
  if (!spec) return refuse('bad_request', `没有「${action}」这个动作`)
  if (!canTrigger({ action: spec.grant, config, sender: asTask?.operator, chatType: asTask?.chatType })) return refuse('forbidden', '不是负责人本人的私信')
  const missing = spec.needs.filter((key) => !String(body[key] || '').trim())
  if (missing.length) return refuse('bad_request', `缺 ${missing.join(' / ')}`)
  const out = await spec.run({ config, store, asTask, body: { ...body, ...(body.id ? { id: String(body.id).trim() } : {}) }, now, deps })
  console.log(`[lark-gateway] 负责人会话 ${asTask.id} ${action}${body.id ? ` ${body.id}` : ''}：${out.ok ? out.what : `没成（${out.code}：${out.reason}）`}`)
  return out
}
