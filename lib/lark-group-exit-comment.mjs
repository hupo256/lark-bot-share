/**
 * 出口的一部分：bug 表记录下的评论（aven 12-01「表评论算对人说的话，最好以 bot 身份发」；体量预算从 lib/lark-group-exit 拆出，由它再导出，调用方从那里取）。
 * 原来 lib/lark-bug-comment postBugComment / lib/lark-bug-mention-reply 直接调 drive +add-comment / +add-reply：不进阶段表、发件簿，撤不了。
 * 现在只从这里出：
 *   · 哪种按阶段表（lib/lark-group-phases：bug_comment 记录下新发 / bug_comment_reply 回在评论楼里），表外的拒发；
 *   · 身份问去向表 senderIdentityOf（评论一律 bot，lib/lark-outbound-routes BUG_COMMENT_CHANNEL）——这里不另判；
 *   · 发成了记发件簿（会话 = bugCommentChatOf，每张表一个；message_id 记 reply_id、comment 记评论 id；不是 IM 消息，不写消息镜像），
 *     按阶段表 commit 列记回复义务（两行现在都是 none）；
 *   · 撤回走 lib/lark-group-exit recallSent（drive +delete-reply）。
 * 发不出去不抛，返回 { ok: false, reason }（调用方都是 best-effort）。
 */

import { runLarkCli, runLarkCliWithRetry } from './lark-cli.mjs'
import { bugViewIdOf } from './lark-bug-comment.mjs'
import { groupPhasePolicy } from './lark-group-phases.mjs'
import { gateOf, noteCommitment, safeRecord } from './lark-group-exit-ledger.mjs'
import { BUG_COMMENT_CHANNEL, BUG_COMMENT_PHASES, bugCommentChatOf, senderIdentityOf } from './lark-outbound-routes.mjs'

// 纯函数：评论正文（发件簿里记的那句；@ 的人记成 @open_id）。
export const bugCommentTextOf = (elements = []) => elements.map((el) => (el?.type === 'mention_user' ? `@${el.mention_user}` : el?.type === 'text' ? el.text : '')).join('').trim()

// 纯函数：lark-cli 参数。新评论锚到记录要 <表>!<记录>!<视图>；回评论楼要评论 id。缺东西返回 { reason }。
export const bugCommentArgs = ({ bug = {}, phase, recordId = null, commentId = null, elements = [] }) => {
  const content = JSON.stringify(elements)
  if (phase === 'bug_comment_reply') {
    if (!bug.appToken || !commentId) return { reason: '回评论楼缺表 token 或评论 id' }
    return { args: ['drive', '+add-reply', '--type', 'bitable', '--token', bug.appToken, '--comment-id', String(commentId), '--content', content] }
  }
  const viewId = bugViewIdOf(bug)
  if (!bug.appToken || !bug.tableId || !recordId || !viewId) return { reason: 'bug 表没配齐（缺视图 ID）' }
  return { args: ['drive', '+add-comment', '--type', 'bitable', '--doc', bug.appToken, '--block-id', `${bug.tableId}!${recordId}!${viewId}`, '--content', content] }
}

// 撤回用的参数（lib/lark-group-exit recallSent）：发件簿里一条 bug 评论 → drive +delete-reply；不是评论 / 没记评论 id 返回 { reason }。纯函数。
export const bugCommentRecallArgs = (entry = {}) => {
  if (!BUG_COMMENT_PHASES.has(entry.phase)) return { reason: '不是 bug 表评论' }
  const token = String(entry.chatId || '').replace(/^bitable:/, '')
  if (!token || !entry.comment || !entry.messageId) return { reason: '发件簿里这条评论没记全评论 id / reply_id，撤不了' }
  return { args: ['drive', '+delete-reply', '--type', 'bitable', '--token', token, '--comment-id', entry.comment, '--reply-id', entry.messageId, '--yes'] }
}

const parseCommentIds = (stdout) => {
  try {
    const data = JSON.parse(String(stdout || '')).data || {}
    return { commentId: data.comment_id ? String(data.comment_id) : null, replyId: data.reply_id ? String(data.reply_id) : null }
  } catch {
    return { commentId: null, replyId: null }
  }
}

const refused = (reason) => ({ ok: false, reason, commentId: null, replyId: null, gated: false })

/**
 * 在一条 bug 记录下评论（phase=bug_comment，要 recordId）或回在某条评论楼里（phase=bug_comment_reply，要 commentId）。
 * task：这条评论是哪张单的（记进发件簿、回复义务）；idempotencyKey：同一件事重试不发第二遍（没带不拦）。
 * deps.run 可注入（单测桩 lark-cli）。返回 { ok, reason, commentId, replyId, gated, repeated? }。
 */
export const sendBugComment = async ({ config = {}, task = null, recordId = null, elements = [], phase = 'bug_comment', commentId = null, idempotencyKey = null, deps = {} }) => {
  const policy = groupPhasePolicy(phase)
  if (!policy || !BUG_COMMENT_PHASES.has(phase)) {
    const reason = `评论类型 ${phase} 不在出口规则表的 bug 评论那几行（lib/lark-group-phases.mjs），拒发`
    console.error(`[lark-gateway] ${task?.id || recordId || '?'}：${reason}`)
    return refused(reason)
  }
  if (!elements?.length) return refused('没有内容')
  const bug = config.bugTable || {}
  const built = bugCommentArgs({ bug, phase, recordId, commentId, elements })
  if (!built.args) return refused(built.reason)
  // 用他的账号调 lark-cli 只许 lib/lark-group-exit（principalRun）；评论按去向表本来就是 bot，万一不是就不发，不在这里另开一条用户身份的路。
  const identity = senderIdentityOf({ channel: BUG_COMMENT_CHANNEL })
  if (identity !== 'bot') return refused(`去向表给 bug 评论的身份是 ${identity}，评论只用 bot 发`)
  const mentions = elements.filter((el) => el?.type === 'mention_user' && el.mention_user).map((el) => el.mention_user)
  const entry = {
    chatId: bugCommentChatOf(bug), taskId: task?.id || null, topic: task?.topic || null, phase, to: mentions[0] || null, mentions,
    text: bugCommentTextOf(elements), anchor: phase === 'bug_comment_reply' ? String(commentId) : recordId, key: idempotencyKey || null,
  }
  const gate = gateOf({ ...entry, dedupe: policy.dedupe })
  if (!gate.send) return { ok: true, reason: null, commentId: gate.entry?.comment || null, replyId: gate.entry?.messageId || null, gated: false, repeated: true }
  const outcome = await runLarkCliWithRetry(built.args, { logPrefix: `${phase} ${recordId || commentId}`, run: deps.run || runLarkCli })
  if (!outcome.ok) return refused(outcome.reason)
  const ids = parseCommentIds(outcome.result?.stdout)
  const sentComment = ids.commentId || (phase === 'bug_comment_reply' ? String(commentId) : null)
  safeRecord({ ...entry, messageId: ids.replyId, comment: sentComment, mirror: false })
  if (task) noteCommitment({ task, phase, commit: policy.commit, text: entry.text })
  return { ok: true, reason: null, commentId: sentComment, replyId: ids.replyId, gated: false }
}
