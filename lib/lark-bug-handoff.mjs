/**
 * bug 表「不归前端」转交（aven 11-13 BUG-8254：bot 判了不改前端、群里说「要 产品 / 后端 看下」，表里负责RD 还挂着 aven、状态停在修复中，
 * 「是谁的问题，就将负责RD 改成谁，然后写好备注」；11-26 BUG-8441：「涉及端口也顺手改成对应的，多端要改则都加上，主责任人放在第一位」）。
 * bug 表来源的单以 no_change_needed + noChangeReason=not_frontend 结束时（lib/lark-status 调）：
 *   · 交给谁（lib/lark-bug-reassign partiesForOwner），按顺序取第一组有人的：结论归属（outcome.owner）里点了名的人 → 负责RD 里除我之外的人 → 这个需求担该角色的人
 *    （名录 lib/lark-people holdersOf：配置 people.projects / aven 答过的 / 产品看 PRD）。找人只走 lib/lark-people，这里不另找；
 *   · 负责RD 顺序、涉及端口、状态、备注尾巴：lib/lark-bug-reassign planReassign（对方改完前端还要跟进 webChangeAfter=true 时留我、修复中）；
 *   · 定不到人：只追加备注、负责RD 不动；知道需求和归属角色 → 问负责人「这个需求的 X 是谁」（lib/lark-ask，同一问题只问一次，答了记进名录、
 *     挂着的单重跑这一步转出去）；连需求 / 角色都没有才私信请他手动转。
 *   · 转成了：在记录下评论 @ 接手的人，写结论（lib/lark-bug-triage-comment，aven 11-28：备注没人收到提醒）；
 * best-effort：读写失败只记日志、私信，不改任务态。
 */

import { ask } from './lark-ask.mjs'
import { bugNoOfTask } from './lark-bug-record.mjs'
import { writeBugRecord } from './lark-bug-record-io.mjs'
import { partiesForOwner, planReassign } from './lark-bug-reassign.mjs'
import { BUGTABLE_FIELD_DEFAULTS, readOptionNames } from './lark-bugtable-parse.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { personName, rolesOf } from './lark-people-directory.mjs'
import { botHead, isQaReturnTask } from './lark-bug-remark.mjs'
import { postTriageComment } from './lark-bug-triage-comment.mjs'

const REMARK_MAX = 1500

// 追加的那段备注：结论 + 归属 + 转交尾巴（planReassign.tail）。纯函数。
export const handoffEntry = ({ summary = '', owner = '', tail = '', qaReturn = false, now = Date.now() }) =>
  `${botHead(now)}${qaReturn ? '验退：' : ''}不是前端问题${owner ? `，归${owner}` : ''}：${String(summary || '').trim()} ${tail}`.slice(0, REMARK_MAX)

// 对人说的这单叫什么：bug 编号（lib/lark-bug-record bugNoOfTask），没有就记录 id。
export const bugNoOf = (task) => bugNoOfTask(task) || task?.recordId

// 返回 { ok, to, reason }。deps：run / wait（lark-cli 与失败重试的退避，单测桩）、notify（私信，单测桩）、askOwner（问负责人，单测桩）、lookup / readPrd / people（找人，单测桩）、now。
export const handOffBugRecord = async ({ config = {}, store = null, task, run, wait, notify = sendPrincipalNote, askOwner = ask, lookup, readPrd, people, comment, now = Date.now() }) => {
  // 单测进程里（node --test 设 NODE_TEST_CONTEXT）没注入 run 就不碰真表。
  if (!run && process.env.NODE_TEST_CONTEXT) return { ok: false, to: null, reason: 'test' }
  const bug = config.bugTable
  if (!bug?.appToken || !bug?.tableId || !task?.recordId || !bug.assigneeField) return { ok: false, to: null, reason: 'bug 表没配齐' }
  const portField = bug.portField || BUGTABLE_FIELD_DEFAULTS.portField
  const outcome = task.outcome || {}
  const owner = outcome.owner || task.owner || ''
  const myOpenId = bug.myOpenId || config.notifyOpenId
  // 交给谁要看负责RD 原值（第二顺位）：在 writeBugRecord 读到记录后的 plan 里定（同记录串行，读写之间没人插进来）。
  let plan = null
  const webFollowUp = outcome.webChangeAfter === true
  const written = await writeBugRecord({
    config,
    recordId: task.recordId,
    transition: 'handover',
    readFields: [portField],
    task,
    run,
    wait,
    logLabel: 'handoff',
    plan: async (values) => {
      const found = await partiesForOwner({ owner, assignees: values[bug.assigneeField], myOpenId, project: task.project || null, task, config, lookup, readPrd, people })
      plan = planReassign({ myOpenId, myName: personName(myOpenId, { config, people }) || 'Aven', parties: found.parties, roles: found.roles, ports: readOptionNames(values[portField]), webFollowUp })
      const entry = handoffEntry({ summary: outcome.summary || '', owner, tail: plan.tail, qaReturn: isQaReturnTask(task), now })
      if (!plan.to) return { entry, keepStatus: true }
      return { entry, assignees: plan.assignees, transition: plan.transition, ...(plan.ports ? { patch: { [portField]: plan.ports } } : {}) }
    },
  })
  if (!written.ok) {
    console.warn(`[lark-gateway] ${task.id} 不归前端转交没写上（不阻塞）：${written.reason}`)
    await notify({ config, store, text: `⚠ ${bugNoOf(task)} 判了不归前端，但转交 / 备注没写进 bug 表，麻烦手动改。原因：${written.reason}`, taskId: task.id, kind: 'handoff-alert', idempotencyKey: `${task.recordId}-handoff-alert` }).catch(() => {})
    return { ok: false, to: plan?.to || null, reason: written.reason }
  }
  if (plan?.to) await postTriageComment({ config, task, triage: 'handover', people: plan.to, myOpenId, owner, written, run, ...(comment ? { comment } : {}) })
  if (!plan?.to) {
    const [role] = rolesOf(owner)
    const asked = role && task.project
      ? await askOwner({ config, store, task, question: 'role_holder', params: { project: task.project, role }, reason: `${bugNoOf(task)} 判了归${role}（${String(outcome.summary || '').slice(0, 60)}）`, action: 'bug-handoff' }).catch(() => null)
      : null
    if (!asked?.ok) {
      const text = `${bugNoOf(task)}：bug 不归前端，但负责RD 里只有你、结论也没点名具体的人（归属：${owner || '未写'}），我只写了备注，麻烦手动转给对应负责人。`
      await notify({ config, store, text, taskId: task.id, kind: 'handoff-ask', idempotencyKey: `${task.recordId}-handoff-ask` }).catch(() => {})
    }
  }
  return { ok: true, to: plan?.to || null, reason: null }
}
