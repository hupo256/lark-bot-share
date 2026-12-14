/**
 * 被 bug 评论 @ 叫醒的那一轮，结论回到那条评论下 @ 发评论的人（aven 11-26：「要」——处理完在评论里回对方，原来只写备注、私信我，oakley 看不到）。
 * 叫醒时正文 / 补料里有回话标记（lib/lark-bug-mention mentionMarkLine）；这一轮停下来（做完 / 不用改 / 待确认 / 阻塞）时，
 * 网关（lib/lark-status）把执行器写的回话（say.text，没有就 groupReply）回到那条评论楼里（出口 sendBugComment phase=bug_comment_reply，bot 身份，aven 12-01），
 * 楼回不了（已解决 / 整篇评论 / 没有 comment_id）就新发一条评论 @ 他。同一条评论只回一次（task.commentReplied）。
 * 同一轮的转交评论并进这里（lib/lark-bug-triage-comment 把要 @ 的人记在 task.mentionReplyCc）：回话一并 @ 他们，用完清掉。
 * 回话是给人看的：带提交号 / 分支 / 文件名的句子去掉（aven 11-25：回话不写内部过程），去完没东西就不回、记日志。
 */

import { sendBugComment } from './lark-group-exit.mjs'
import { isParked, isSucceeded } from './lark-task-status.mjs'

// 回评论的时机：落成功终态（有结论可说）或挂起（要找他补料 / 确认）。
export const isMentionReplyStatus = (status) => isSucceeded(status) || isParked(status)
const MARK_RE = /【评论回话】comment_id=(\d*)；reply_id=(\d+)；回给=(ou_[A-Za-z0-9]+)（([^）\n]*)）/g
const INTERNAL_RE = /\b[0-9a-f]{7,40}\b|\b(?:feature|hotfix|fix|release)\/[\w.-]+|\b[\w.-]+\.(?:mjs|cjs|tsx?|jsx?|json)\b/i

/** 纯函数：正文里还没回过的回话标记 → [{ commentId, replyId, authorId, authorName }]（同一 reply_id 只留一个）。 */
export const pendingMentionReplies = (task = {}) => {
  const done = new Set(task.commentReplied || [])
  const seen = new Map()
  for (const m of String(task.text || '').matchAll(MARK_RE)) {
    if (done.has(m[2]) || seen.has(m[2])) continue
    seen.set(m[2], { commentId: m[1] || null, replyId: m[2], authorId: m[3], authorName: m[4] || null })
  }
  return [...seen.values()]
}

/**
 * 纯函数：回话正文（say.text > groupReply > summary），去掉带内部信息的句子；没有返回 null。
 * summary 兜底：11-26 BUG-8432 oakley @ 后第一次真触发，执行器只写了结论没写 groupReply，评论下没回（结论本身就是给人看的话）。
 */
export const mentionReplyText = (outcome = {}) => {
  const raw = String(outcome?.say?.text || outcome?.groupReply || outcome?.summary || '').trim()
  if (!raw) return null
  const kept = raw.split(/(?<=[。！？；\n])/).filter((part) => part.trim() && !INTERNAL_RE.test(part))
  return kept.join('').trim() || null
}

/** 纯函数：回话的 reply_elements——先 @ 发评论的人，再 @ 这一轮转交要叫的人（去重），后接正文。 */
export const mentionReplyElements = ({ authorId, cc = [], text }) => [
  ...[...new Set([authorId, ...cc])].filter((id) => /^ou_/.test(String(id || ''))).map((id) => ({ type: 'mention_user', mention_user: id })),
  { type: 'text', text: ` ${text}` },
]

/** 网关调：回到评论下。返回 [{ replyId, ok, via }]。run 可注入（单测）；单测进程没注入不发。 */
export const replyBugMention = async ({ config = {}, task, run, log = console.log }) => {
  if (!run && process.env.NODE_TEST_CONTEXT) return []
  const pending = pendingMentionReplies(task)
  if (!pending.length) {
    delete task.mentionReplyCc
    return []
  }
  const text = mentionReplyText(task.outcome)
  if (!text) {
    delete task.mentionReplyCc
    log(`[lark-gateway] ${task.id} 被评论 @ 的这一轮没写回话（或只剩内部信息），评论下没回`)
    return []
  }
  const bug = config.bugTable || {}
  const cc = task.mentionReplyCc || []
  delete task.mentionReplyCc
  const results = []
  for (const p of pending) {
    const elements = mentionReplyElements({ authorId: p.authorId, cc, text })
    let via = null
    if (p.commentId && bug.appToken) {
      const out = await sendBugComment({ config, task, phase: 'bug_comment_reply', commentId: p.commentId, elements, idempotencyKey: `${task.id}-mr-${p.replyId}`, deps: { run } })
      if (out.ok) via = 'reply'
    }
    if (!via) {
      const posted = await sendBugComment({ config, task, recordId: task.recordId || task.id, elements, idempotencyKey: `${task.id}-mc-${p.replyId}`, deps: { run } })
      if (posted.ok) via = 'comment'
      else log(`[lark-gateway] ${task.id} 评论下回话没发出去（不阻塞）：${posted.reason}`)
    }
    if (via) task.commentReplied = [...(task.commentReplied || []), p.replyId].slice(-50)
    results.push({ replyId: p.replyId, ok: Boolean(via), via })
  }
  return results
}
