/**
 * 放行了草稿、许了下文（工作单 owes，aven 12-09 判断标准收口第 5 / 7 步，docs/plan/exec-single-judgment-2026-12-09.md W7）：
 * 判的那一方（分身判断）已经定了还欠什么、什么时候做，下游照着走，不让前台再读一遍（12-08 TR-02342：放行「文档出来我看下」后立刻开单，
 * 前台判「文档还没出」，原来另写了 twinFollowUpIdle 拦；12-04 PR-02653 前台判 ignore 又另写了「照开工」——两处都是在下游重判）。
 *   · owes.when = now：建单时就是分好类、排上队的单（followUpIntakeOf），不过前台；
 *   · owes.when = after：不建单，登记一张在等单（kind work_after，复用 lib/lark-session-wait 的单形和 lib/lark-wait-reply 的认回复）：
 *     被等的人在那个会话 / 话题里说话（没有话题时整个群里他说的都算），或 aven 引用放行那条私信回一句，进前台读 waitReply；
 *     读成 done 就把原来那份 owes 带着开下文单（lib/lark-routes-intake → lib/lark-twin-takeover openDraftFollowUp），这张在等单结掉；
 *     许给对方的下文：对方没给时间等 3 个工作日，到期不私信 aven、静默结掉，日报列一行（lib/lark-parked-reminder expireAwait，aven 12-09 统一：带不带事项键一样）。
 * 草稿上没有工作单（W6 之前的判断只写 followUp）按 { todo: followUp, when: now } 读，不另造字段。
 */

import { isPrincipal } from './lark-grants.mjs'
import { isSessionWaitTask } from './lark-outbound-routes.mjs'
import { resolvePerson, waitsFrom } from './lark-people.mjs'
import { buildSessionWaitTask } from './lark-session-wait.mjs'
import { claimBlocking, deliverClaimedTask, holdForSessionClaim } from './lark-session-claim.mjs'
import { deriveContract } from './lark-task-contract.mjs'
import { isParked } from './lark-task-status.mjs'
import { RELEASED_LANE } from './lark-twin-lanes.mjs'
import { SUBJECT_DUE_WORKDAYS, WORK_AFTER_KIND, isPromiseWait, subjectWaitFields } from './lark-subject-waits.mjs'
import { addWorkdays } from './lark-wait-watch.mjs'
import { owesOf } from './lark-work-order.mjs'

export { WORK_AFTER_KIND, isPromiseWait }
const iso = (ms) => new Date(ms).toISOString()
const oneLine = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

/** 草稿上记的还欠的下文：工作单的 owes 优先，没有按 followUp 读成现在就做。纯函数。 */
export const owesOfDrafted = (drafted) => owesOf(drafted?.owes) || owesOf(drafted?.workOrder?.owes) || owesOf({ todo: drafted?.followUp, when: 'now' })

export const isWorkAfter = (task) => isSessionWaitTask(task) && task.sessionWait?.kind === WORK_AFTER_KIND
export const workAfterIdOf = (draftedId) => `wa-${draftedId}`

/**
 * 下文单建单时就带上的分类结果（纯函数，lib/lark-ingest createReceivedTask 合进单里）：排上队、不过前台。
 * 交付按契约（lib/lark-task-contract：twinFollowUp → 答案、只读）；道记 released（他回「发」已经点了头；分身停了只看，同 lib/lark-twin-intake）。
 */
export const followUpIntakeOf = ({ owes, verdict = null, enabled = true, now = Date.now() }) => ({
  status: 'queued',
  summary: oneLine(owes.todo, 80),
  commandType: 'status',
  commandTypeSource: 'explicit',
  twinLane: enabled ? RELEASED_LANE : 'watch',
  twinAction: 'act',
  twinCategory: verdict?.category || 'other',
  intake: { required: false, trigger: 'twin_followup', classification: { decision: 'question', deliverable: 'answer', forMe: true, confidence: 'high', summary: oneLine(owes.todo, 80), reply: null }, resolvedAt: iso(now) },
})

/**
 * 下文单排上队之后（同一个同步段里，再 await 一下 worker 就可能领走）：算契约；这个需求有会话盯着就挂成交给会话、投进它的收件箱（分身不再出声）。
 * 改的是传进来的单，持久化在这里。返回 { held }。
 */
export const landFollowUpTask = ({ task, store, deps = {} }) => {
  const contract = deriveContract(task)
  if (contract) task.contract = contract
  const claim = (deps.claimBlocking || claimBlocking)(task)
  const held = Boolean(claim) && holdForSessionClaim(task, { claim })
  store.upsert(task)
  if (held) (deps.deliverClaimedTask || deliverClaimedTask)({ claim, task })
  console.log(`[lark-gateway] 放行草稿的下文 ${task.id}：工作单 owes=now，直接排队不过前台${held ? `；${claim.project} 由会话接管着，交给会话` : ''}：${task.summary}`)
  return { held }
}

// 要等的人（owes.waitFor.who）→ 在等的人；认不出就不填（没人可等：只认 aven 引用放行私信回的那句，到点收）。
const waitedOf = async ({ who, project, config, deps }) => {
  if (!who) return []
  const person = await (deps.resolvePerson || resolvePerson)(who, { task: { project }, config }).catch(() => null)
  return person?.openId && !isPrincipal(config, person.openId) ? [{ openId: person.openId, name: person.name || who, items: [] }] : []
}

/** 在等单（纯函数）：单形同会话登记的问（lib/lark-session-wait buildSessionWaitTask），下文、范围、到期写在 sessionWait 上。 */
export const buildWorkAfterTask = ({ drafted, owes, mentions = [], noteMessageId = null, project = null, now = Date.now() }) => {
  const subjects = Array.isArray(owes.waitFor?.subjects) ? owes.waitFor.subjects : []
  const item = `${owes.waitFor?.who ? `等${owes.waitFor.who}` : '等'}${owes.waitFor?.what ? `给${owes.waitFor.what}` : '那边的东西'}，再去${owes.todo}`
  const built = buildSessionWaitTask({ value: { chatId: drafted.chatId, messageId: drafted.id, mentions: [], item, kind: WORK_AFTER_KIND, then: 'resume', project, title: `${project ? `${project} ` : ''}等着接着做：${oneLine(owes.todo, 40)}`, threadId: drafted.thread || null }, askedAtMs: now, now })
  return {
    ...built,
    id: workAfterIdOf(drafted.id),
    chatType: drafted.source === 'p2p' ? 'p2p' : 'group',
    chatName: drafted.chatName || null,
    ...(drafted.source === 'p2p' ? { operator: drafted.sender || null, operatorName: drafted.senderName || null } : {}),
    waits: waitsFrom({ mentions, item, messageId: drafted.id, now }),
    sessionWait: {
      ...built.sessionWait,
      follow: 'expire',
      // 没有话题：整个群里被等的人说的都算（有话题按话题，同会话登记的问）。
      scope: drafted.thread ? 'thread' : 'chat',
      noteMessageId,
      // 对方没给时间等 3 个工作日（aven 12-09 E3，带不带事项键一样：到期不私信，日报列一行）。
      expireAt: iso(addWorkdays(now, SUBJECT_DUE_WORKDAYS)),
      resume: { drafted, owes },
      // 等的事有事项键（owes.waitFor.subjects，aven 12-09）：按事项认、不限群（lib/lark-subject-waits），回原消息下面。
      ...(subjects.length ? subjectWaitFields({ subjects, origin: { chatId: drafted.chatId, messageId: drafted.id, threadId: drafted.thread || null, askerId: drafted.sender || null } }) : {}),
    },
  }
}

/** 登记（放行那一刻调，lib/lark-twin-takeover openDraftFollowUp）。同一条草稿再放行命中同一个 id，不重复建。返回 { ok, waitId, existing? }。 */
export const registerWorkAfter = async ({ config = {}, store, drafted, owes, noteMessageId = null, now = Date.now(), deps = {} }) => {
  const id = workAfterIdOf(drafted.id)
  if (store.has(id)) return { ok: true, waitId: id, existing: true }
  const project = /^[A-Z]{2,4}-\d{5}$/.test(drafted.workOrder?.project || '') ? drafted.workOrder.project : null
  const mentions = await waitedOf({ who: owes.waitFor?.who || null, project, config, deps })
  const task = store.upsert(buildWorkAfterTask({ drafted, owes, mentions, noteMessageId, project, now }))
  console.log(`[lark-gateway] 放行草稿的下文要等（${drafted.id}）：登记在等 ${task.id}，${mentions.length ? `等 ${mentions.map((m) => m.name || m.openId).join('、')}` : '没认出等谁，只认 aven 引用放行私信回的话'}，${task.sessionWait.expireAt} 前没等到静默结掉、日报列一行：${task.sessionWait.item}`)
  return { ok: true, waitId: task.id }
}

/** aven 引用了哪张在等单的放行私信（结构：回的那条就是登记时记的 noteMessageId）。 */
export const workAfterOfNote = ({ store, noteId }) => (noteId
  ? (store?.list?.() || []).find((task) => isWorkAfter(task) && isParked(task.status) && task.sessionWait?.noteMessageId === noteId) || null
  : null)

/** 读成 done 之后接着做的那份（lib/lark-wait-reply noteWaitReply 返回给落地）：原来的草稿 + owes。 */
export const resumeOfWait = (wait) => (wait?.sessionWait?.resume?.drafted && wait.sessionWait.resume.owes ? { drafted: wait.sessionWait.resume.drafted, owes: wait.sessionWait.resume.owes, waitId: wait.id } : null)

