/**
 * bug 记录的评论（aven 11-25：备注没人收到提醒，评论 @ 人会推「评论提及」通知）。
 * 分工：备注仍是机器读写的唯一来源（deploy-ledger / handoff / record-watch 都读它），评论只做「叫人」——
 * 部署核对通过、改成「已推版」时，以 bot 身份在这条记录下评论 @ 测试人员，请他复验。
 * 分诊出结论（转走 / 等人拍板 / 设计如此）时评论 @ 接手的人 / 要定的人 / 测试人员（lib/lark-bug-triage-comment，aven 11-28）。
 * best-effort：发不出去只记日志，不影响状态回写。
 * 这里只放评论的内容 / 对象（纯函数）；发评论只走出口 lib/lark-group-exit sendBugComment（aven 12-01：表评论算对人说的话，bot 身份）。
 */

import { BUGTABLE_FIELD_DEFAULTS } from './lark-bugtable-parse.mjs'
import { portOfRole, roleOfPerson } from './lark-people-directory.mjs'

export const testerFieldOf = (bug = {}) => bug.testerField || BUGTABLE_FIELD_DEFAULTS.testerField

// 评论锚到记录要 <表>!<记录>!<视图>：视图取 config.bugTable.viewId，没配就从表链接的 view= 取。纯函数。
export const bugViewIdOf = (bug = {}) => bug.viewId || String(bug.url || '').match(/[?&]view=([A-Za-z0-9]+)/)?.[1] || null

// 纯函数：人员字段 → [{ id }]（只要 open_id 像样的）。
export const peopleOf = (value) => (Array.isArray(value) ? value : []).filter((p) => /^ou_/.test(String(p?.id || ''))).map((p) => ({ id: p.id }))

// 「Web 端已改完」评论叫谁（lib/lark-bug-other-ports webDoneComment）：@ 测试人员，cc 负责RD 里别的端的负责人（aven 11-26「另外几端的责任人」）。
// 除我、测试人员；名录里角色对不上端的（产品 / 项管…，lib/lark-people-directory ROLES）不 cc，角色不知道的照 cc（宁可多抄不漏）。
// values = 读到的记录字段（要含测试人员、负责RD 两列）；project 按需求认角色。
export const webDoneAudience = ({ values = {}, bug = {}, myOpenId = null, config = {}, project = null, people }) => {
  const testers = peopleOf(values[testerFieldOf(bug)])
  const skip = new Set([myOpenId, ...testers.map((p) => p.id)].filter(Boolean))
  const onSomePort = (p) => {
    const role = roleOfPerson({ openId: p.id, project, config, people })
    return !role || Boolean(portOfRole(role))
  }
  const cc = [...new Map(peopleOf(values[bug.assigneeField]).filter((p) => !skip.has(p.id) && onSomePort(p)).map((p) => [p.id, p])).values()]
  return { testers, cc }
}

// 纯函数：「可以复验了」那条评论的 reply_elements。没有测试人员就不发（不 @ 人的评论没人看）。
// 不写提交号 / 版本号（aven 11-25：回话不写内部过程）。
export const retestReadyComment = ({ env, testers = [] }) => {
  if (!testers.length || !env) return null
  return [...testers.map((p) => ({ type: 'mention_user', mention_user: p.id })), { type: 'text', text: ` 已修复并部署到 ${env}，核对过了，可以复验了` }]
}
