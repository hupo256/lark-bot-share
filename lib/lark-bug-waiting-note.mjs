/**
 * bug 表来源的单停在待确认 / 阻塞时回写 bug 表（aven 11-23 PR-02374 BUG-8382 / 8385 / 8378，11-24 改状态口径、加群里待确认文档）：
 *   · 备注：原有备注（去掉「需求文档：」行）后追加「【mm-dd hh:mm aven.bot】待 X 定：结论」+ 逐条待定项；每轮新结论再往后加，同一段不重复写。
 *   · 负责RD：结论里点名的人加进去（owner、待定项开头的「名字：」、followUps 的 owner）。
 *       - 找人只走 lib/lark-people resolvePerson（上下文 / 名录 / 需求里担该角色的人 / 通讯录），认不出的不加、不猜；
 *       - 「产品 / PM」是这个需求的产品，不是固定某个人（aven：「当需求产品是谁就写谁，如果不清楚产品是谁，可以问我」）：
 *         名录里这个需求登记的产品 > PRD 版本记录里的「名字 / 产品」（都在 lib/lark-people holdersOf）> 都没有就私信问负责人；
 *   · 三种情形（aven 11-24：「需要产品与后台改的，负责RD 改成对应的人、把我去掉、注明原因；需要产品给信息的，群里出对接文档 @ 相关的人」，
 *     「按流程逻辑，这两个 bug 状态应该改为修复中」）：
 *       - 要别人改、前端不用改（找到了别人且 webChangeAfter=false）→ 转交：负责RD 顺序、涉及端口、状态、备注尾巴走 lib/lark-bug-reassign（去掉我，「待处理」）；
 *       - 要别人先给信息、前端还要改（点名了别人，webChangeAfter 不是 false）→ 留着我，状态「修复中」（askInfo，单还在前端手里），
 *         往项目群发一份只含这单的待确认文档、话题里 @ 他们（lib/lark-bug-confirm-doc）；他们在话题里回就续跑这单；
 *       - 只等我这边补东西 →「修复中」（selfWait），问的话由出口私信负责人（lib/lark-outbound-routes bug 行）。
 *   · 前两种写上之后在记录下评论 @ 他们，带结论和待定项（lib/lark-bug-triage-comment，aven 11-28：备注没人收到提醒）；只等我的不发。
 * best-effort：读写失败只记日志，不改任务态、不阻塞续跑。
 */

import { writeBugRecord } from './lark-bug-record-io.mjs'
import { sendBugConfirmDoc } from './lark-bug-confirm-doc.mjs'
import { ask } from './lark-ask.mjs'
import { assigneesWith, botHead, isQaReturnTask, mmdd } from './lark-bug-remark.mjs'
import { planReassign } from './lark-bug-reassign.mjs'
import { postTriageComment } from './lark-bug-triage-comment.mjs'
import { BUGTABLE_FIELD_DEFAULTS, readOptionNames } from './lark-bugtable-parse.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { resolvePerson, splitPersonLabel } from './lark-people.mjs'
import { personName, roleOfPerson, rolesOf } from './lark-people-directory.mjs'

// 待定项开头点名的人：「Lena：…」「后端（oakley）：…」→ 冒号前那段（太长的不是点名）。
const leadingLabel = (line) => String(line || '').match(/^\s*([^：:\n]{1,20})[：:]/)?.[1]?.trim() || null

// 纯函数：结论里点了谁（原样的名字 / 角色串，去重）。
export const namedLabelsOf = (outcome = {}, task = {}) => {
  const labels = [
    outcome.owner || task.owner,
    ...(Array.isArray(outcome.blockers) ? outcome.blockers.map(leadingLabel) : []),
    ...(Array.isArray(outcome.followUps) ? outcome.followUps.map((f) => f?.owner) : []),
  ].map((label) => String(label || '').trim()).filter(Boolean)
  return [...new Set(labels)]
}

// 纯函数：要追加的那段备注。
export const waitingRemarkEntry = ({ outcome = {}, who = '', qaReturn = false, now = Date.now() }) => {
  const blockers = (Array.isArray(outcome.blockers) ? outcome.blockers : []).map((b) => String(b || '').trim()).filter(Boolean)
  const head = `${botHead(now)}${qaReturn ? '验退：' : ''}${who ? `待 ${who} 定` : '待确认'}：${String(outcome.summary || '').trim()}`
  return [head, ...blockers.map((b, i) => `${i + 1}. ${b}`)].join('\n')
}

// 点名 → { add: 负责RD 要加的人 [{ id, name, role }], productUnknown }。都走 resolvePerson（纯角色按需求认人）；我自己不加。
// productUnknown：点了纯角色「产品」却认不出这个需求的产品（要问负责人）。
export const resolveAssigneesToAdd = async ({ labels = [], task = null, config = {}, lookup, readPrd, people } = {}) => {
  const me = config.bugTable?.myOpenId || config.notifyOpenId
  const project = task?.project || null
  const found = []
  let productUnknown = false
  for (const label of labels) {
    const { names, roles } = splitPersonLabel(label)
    const person = await resolvePerson(label, { task, config, lookup, readPrd, people })
    if (!names.length && roles.includes('产品') && !person?.openId) productUnknown = true
    if (person?.openId && person.openId !== me) found.push({ id: person.openId, name: person.name || label, role: roles[0] || roleOfPerson({ openId: person.openId, project, config, people }) })
  }
  return { add: [...new Map(found.map((p) => [p.id, p])).values()], productUnknown }
}

// 返回 { ok, added, handedOver, confirmDoc, reason }。handedOver = 转交（要别人改、前端不用改），状态改「待处理」；confirmDoc = 群里待确认文档发送结果。
// deps：run（lark-cli）、lookup（通讯录）、readPrd、notify（私信）、now，均可注入（单测）。
export const noteBugRecordWaiting = async ({ config = {}, store, task, run, lookup, readPrd, people, notify = sendPrincipalNote, askOwner = ask, sendConfirmDoc = sendBugConfirmDoc, comment, now = Date.now() }) => {
  const none = (reason) => ({ ok: false, added: [], handedOver: false, reason })
  if (!run && process.env.NODE_TEST_CONTEXT) return none('test')
  const bug = config.bugTable
  const outcome = task?.outcome || {}
  if (!bug?.appToken || !bug?.tableId || !task?.recordId) return none('bug 表没配齐')
  if (!outcome.summary && !outcome.blockers?.length) return none('没有结论可写')
  const resolved = await resolveAssigneesToAdd({ labels: namedLabelsOf(outcome, task), task, config, lookup, readPrd, people })
  // 表里刚被人从负责RD 去掉的（poller 续跑 / 重开时带过来，lib/lark-routes rememberRemovedAssignees）：不加回去、不 @（aven 11-24 BUG-8378）。
  const removed = new Set(task.bugRemovedAssignees || [])
  const add = resolved.add.filter((p) => !removed.has(p.id))
  const { productUnknown } = resolved
  if (productUnknown) {
    // 问负责人「这个需求的产品是谁」（lib/lark-ask：同一需求只问一次，答了记进名录、这张单重跑这一步把他拉进负责RD）；没有需求号才退回老私信。
    const bugNo = String(task.text || '').match(/bug 编号：(\S+)/)?.[1] || task.recordId
    const asked = task.project
      ? await askOwner({ config, store, task, question: 'role_holder', params: { project: task.project, role: '产品' }, reason: `${bugNo} 要产品定，PRD 里没查到产品`, action: 'bug-waiting' }).catch(() => null)
      : null
    if (!asked?.ok) await notify({ config, store, text: `${task.project || '这个需求'} 的产品是谁？${bugNo} 要产品定，PRD 里没查到产品，回我名字我拉进负责RD。`, taskId: task.id, kind: 'product-ask', idempotencyKey: `product-ask-${task.recordId}-${mmdd(now)}` }).catch(() => {})
  }
  const me = bug.myOpenId || config.notifyOpenId
  const others = add.length > 0 || productUnknown
  // 前端不用改（webChangeAfter=false）就转交；交给谁（点名的 + 负责RD 里原有的别人）读到记录才知道，在 plan 里由 lib/lark-bug-reassign 定。
  // 一个可交的人都没有就留在我手里（修复中）——写「待处理」又留着我，poller 会当新单重开（11-26 BUG-8441）。
  const handover = outcome.webChangeAfter === false
  let handedOver = false
  let handedTo = []
  const portField = bug.portField || BUGTABLE_FIELD_DEFAULTS.portField
  const who = add.map((p) => p.name).join('、') || String(outcome.owner || task.owner || '').trim()
  // 要别人给信息、前端还要改：群里发待确认文档 @ 他们（发成这单的回执，话题里回就续跑）。发不出去不挡写表。
  const confirmDoc = !handover && add.length ? await sendConfirmDoc({ config, store, task, outcome, people: add }).catch((error) => ({ ok: false, reason: String(error?.message || error) })) : null
  if (confirmDoc && !confirmDoc.ok) console.warn(`[lark-gateway] ${task.id} 待确认文档没发到群（不阻塞）：${confirmDoc.reason}`)
  // 话题记到任务上，开盖 / 重启补拉按它补对方的回复（lib/lark-catchup-threads）；调用方 lib/lark-status 负责持久化。
  if (confirmDoc?.threadId) task.bugConfirmThreadId = confirmDoc.threadId
  const docLine = confirmDoc?.ok ? `已在项目群发待确认文档并 @${add.map((p) => p.name).join(' @')}，在话题里回我接着改。` : ''
  let had = new Set()
  // 状态按流转表：转交 → 待处理（handover，lib/lark-bug-reassign 定）；等别人给信息 → 修复中（askInfo）；只等我 → 修复中（selfWait）。表里已被人改走就不盖。
  const written = await writeBugRecord({
    config,
    recordId: task.recordId,
    transition: others ? 'askInfo' : 'selfWait',
    readFields: handover ? [portField] : [],
    task,
    run,
    logLabel: `waiting${add.length ? ` +${add.map((p) => p.name).join(',')}` : ''}`,
    plan: (values) => {
      const original = (Array.isArray(values[bug.assigneeField]) ? values[bug.assigneeField] : []).filter((p) => p?.id)
      had = new Set(original.map((p) => p.id))
      const entry = waitingRemarkEntry({ outcome, who, qaReturn: isQaReturnTask(task), now })
      if (handover) {
        // 交给点名的人（主责在前），负责RD 里原有的别人排在后面
        const kept = original.filter((p) => p.id !== me).map((p) => ({ id: p.id, name: p.name || '', role: roleOfPerson({ openId: p.id, project: task.project || null, config, people }) }))
        const plan = planReassign({ myOpenId: me, myName: personName(me, { config, people }) || 'Aven', parties: [...add, ...kept], roles: rolesOf(outcome.owner || ''), ports: readOptionNames(values[portField]), webFollowUp: false })
        if (plan.to) {
          handedOver = true
          handedTo = plan.to
          return { entry: `${entry}\n${plan.tail}`, assignees: bug.assigneeField ? plan.assignees : null, transition: plan.transition, ...(plan.ports ? { patch: { [portField]: plan.ports } } : {}) }
        }
      }
      const assignees = assigneesWith({ assignees: original, add }) || original.map((p) => ({ id: p.id }))
      return { entry: docLine ? `${entry}\n${docLine}` : entry, assignees: bug.assigneeField ? assignees : null }
    },
  })
  if (!written.ok) {
    console.warn(`[lark-gateway] ${task.id} 待确认写备注没写上（不阻塞）：${written.reason}`)
    return none(written.reason)
  }
  // 评论叫人：转走的 @ 接手的人，等别人给信息的 @ 点名的人；只等我的不发。
  const callees = handedOver ? handedTo : add
  if (callees.length) await postTriageComment({ config, task, triage: handedOver ? 'handover' : 'ask', people: callees, myOpenId: me, outcome, owner: handedOver ? String(outcome.owner || task.owner || '').trim() : '', written, run, ...(comment ? { comment } : {}) })
  return { ok: true, added: add.filter((p) => !had.has(p.id)), handedOver, confirmDoc, reason: null }
}
