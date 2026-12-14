/**
 * 对接答复写回 bug 表（aven 11-26 BUG-8441）：bug 表来源的单已经收尾（无需改动 / 做完 / 失败…），后端在群话题里 @bot 答复，
 * 分类器判「只记一笔」（api_reply、前端不用动，continues / 锚点指着那张单）。原来只回一句群话、bug 记录一个字没动——poller 只看
 * bug 表，这句答复从此接不到。现在：
 *   · 备注追加一段「【11-26 oakley 答复】<分类器的 summary>」（不贴原话、不贴 at 标签）；
 *   · 那张单判归后端（结论归属含后端）、负责RD 里还挂着前端的：按 lib/lark-bug-reassign 转交（去掉前端，负责RD 顺序、端口、状态、
 *     备注尾巴都由它定，这里不另写）；没有别的人可交就只写备注；
 *   · 挂起的单（待确认 / 阻塞）不走这里：归 lib/lark-routes-intake recordOnlyClosesParked（提单人 / 负责人说的结单，别人说的照旧等）；
 *     在跑 / 排队的也不走：那一轮收尾自己写表；
 *   · 写完回读的快照记回那张单（bugRecordSnapshot），poller 不把这次写当成「有人改了」去重开（前端不用动，重开白跑一轮）；
 *   · 谁说的算只问 lib/lark-grants（bug_reply_note）。
 * planBugReplyNote / bugReplyWritePlan 纯函数；noteBugReply 读写表只走 lib/lark-bug-record-io writeBugRecord，失败只记日志，不影响群回话。
 */

import { writeBugRecord } from './lark-bug-record-io.mjs'
import { partiesForOwner, planReassign } from './lark-bug-reassign.mjs'
import { stamp } from './lark-bug-remark.mjs'
import { BUGTABLE_FIELD_DEFAULTS, readOptionNames } from './lark-bugtable-parse.mjs'
import { canTrigger } from './lark-grants.mjs'
import { personName, rolesOf } from './lark-people-directory.mjs'
import { isParked, isSettled } from './lark-task-status.mjs'
import { isRecordOnly } from './lark-task-contract.mjs'

const SURE = new Set(['high', 'medium'])
const AT_TAG_RE = /<at\b[^>]*>.*?<\/at>|@_user_\d+/g
const clean = (text) => String(text || '').replace(AT_TAG_RE, '').replace(/\s+/g, ' ').trim()

/**
 * 这条只记一笔的答复要不要写回 bug 表 → { targetId, recordId, entry, handOver } | null。纯函数。
 * 条件：只记一笔（api_reply、交付 null）；continues（没写就是锚点）指着一张有 recordId 的单，且那单已收尾、不是挂起；说话人按授权表放行；有话可写。
 * handOver：那单判归后端（结论归属含后端）——前端不用改，负责RD 里的前端可以去掉（真去不去看记录，bugReplyWritePlan）。
 */
export const planBugReplyNote = ({ task, store, config = {}, people, now = Date.now() }) => {
  const cls = task?.intake?.classification || null
  if (!cls || !isRecordOnly(task, cls)) return null
  const id = cls.continues || task.intake?.anchorTaskId || null
  const target = id && id !== task.id ? store?.get?.(id) || null : null
  if (!target?.recordId || isParked(target.status) || !isSettled(target)) return null
  if (!canTrigger({ action: 'bug_reply_note', config, sender: task.operator || null, fromPrincipal: task.fromPrincipal === true, sure: SURE.has(cls.confidence) })) return null
  const body = clean(cls.summary) || clean(cls.reading?.state) || clean(cls.reading?.wants)
  if (!body) return null
  const who = clean(task.operatorName) || personName(task.operator, { config, people }) || ''
  return {
    targetId: target.id,
    recordId: target.recordId,
    entry: `【${stamp(now)} ${who ? `${who} ` : ''}答复】${body}`,
    handOver: rolesOf(target.outcome?.owner || target.owner || '').includes('后端'),
  }
}

const myOpenIdOf = (config = {}) => config.bugTable?.myOpenId || config.notifyOpenId || null

/** 读到记录后要不要转交（要的话调用方才去找人）：判归后端、负责RD 里有我。纯函数。 */
export const shouldHandOver = ({ note, values = {}, config = {} }) => {
  const bug = config.bugTable || {}
  const me = myOpenIdOf(config)
  return Boolean(note?.handOver && bug.assigneeField && me) && (Array.isArray(values[bug.assigneeField]) ? values[bug.assigneeField] : []).some((p) => p?.id === me)
}

/**
 * 读到记录后写什么（writeBugRecord 的 plan 返回值，外加 handedTo 给调用方记）。纯函数。
 * parties：按归属找到的人（lib/lark-bug-reassign partiesForOwner），前端的不算（前端不用改）；转交按后端定端口，不留我。
 */
export const bugReplyWritePlan = ({ note, values = {}, parties = [], config = {}, people }) => {
  const plain = { entry: note.entry, handedTo: null }
  if (!shouldHandOver({ note, values, config })) return plain
  const bug = config.bugTable || {}
  const me = myOpenIdOf(config)
  const portField = bug.portField || BUGTABLE_FIELD_DEFAULTS.portField
  const plan = planReassign({ myOpenId: me, myName: personName(me, { config, people }) || 'Aven', parties: parties.filter((p) => p?.role !== '前端'), roles: ['后端'], ports: readOptionNames(values[portField]), webFollowUp: false })
  if (!plan.to) return plain
  return {
    entry: `${note.entry} ${plan.tail}`,
    assignees: plan.assignees,
    transition: plan.transition,
    ...(plan.ports ? { patch: { [portField]: plan.ports } } : {}),
    handedTo: plan.to,
  }
}

/**
 * 写回（网关调，不等它）：返回 { ok, reason, handedTo }。写成了把快照（和转交）记回那张单。
 * deps：run / wait（lark-cli 与退避）、lookup / readPrd / people（找人），单测注入；单测进程没注入 run 不碰真表。
 */
export const noteBugReply = async ({ config = {}, store, note, run, wait, lookup, readPrd, people }) => {
  if (!run && process.env.NODE_TEST_CONTEXT) return { ok: false, reason: 'test', handedTo: null }
  const bug = config.bugTable || {}
  if (!bug.appToken || !bug.tableId || !note?.recordId) return { ok: false, reason: 'bug 表没配齐', handedTo: null }
  const target = store?.get?.(note.targetId) || null
  const holder = { epoch: target?.epoch || 0 }
  let handedTo = null
  const written = await writeBugRecord({
    config,
    recordId: note.recordId,
    transition: 'remark',
    readFields: [bug.portField || BUGTABLE_FIELD_DEFAULTS.portField],
    task: holder,
    run,
    wait,
    logLabel: 'reply-note',
    plan: async (values) => {
      const parties = shouldHandOver({ note, values, config })
        ? (await partiesForOwner({ owner: target?.outcome?.owner || target?.owner || '', assignees: values[bug.assigneeField], myOpenId: myOpenIdOf(config), project: target?.project || null, task: target, config, lookup, readPrd, people })).parties
        : []
      const plan = bugReplyWritePlan({ note, values, parties, config, people })
      handedTo = plan.handedTo
      return plan
    },
  })
  if (!written.ok) {
    console.warn(`[lark-gateway] ${note.targetId} 对接答复没写进 bug 表（不影响群回话）：${written.reason}`)
    return { ok: false, reason: written.reason, handedTo: null }
  }
  const fresh = store?.get?.(note.targetId) || null
  if (fresh && holder.bugRecordSnapshot) {
    fresh.bugRecordSnapshot = holder.bugRecordSnapshot
    if (handedTo?.length) fresh.bugHandoff = { to: handedTo, at: new Date().toISOString() }
    store.upsert(fresh)
  }
  return { ok: true, reason: null, handedTo }
}
