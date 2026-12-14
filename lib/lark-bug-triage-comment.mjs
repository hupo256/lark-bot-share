/**
 * 分诊结论发评论叫人（aven 11-28：「这步要在评论中写好相关信息，@相关的人」）。
 * 原来分诊的三种结论只写备注、改负责RD——备注没人收到提醒（lib/lark-bug-comment 头注释），bug 表来源的单群里又是静默的，
 * 被转到的人、要拍板的人、提单的测试都不知道单到了自己手里。三处写表（lib/lark-bug-handoff / lark-bug-waiting-note / lark-bug-as-designed）
 * 写上之后都走这里发一条评论：
 *   · handover 转走（不归前端 / 要别人改、前端不用改）：@ 接手的人，写结论和待定项；
 *   · ask 要别人拍板 / 给信息（前端还要改）：@ 要定的人，写结论 + 逐条待定项；他在评论里 @ bot 回，这单就续跑（lib/lark-bug-mention）；
 *   · designed 设计如此：@ 测试人员，写结论 + 依据原文。
 * 不发的：只等我这边补东西的（问的话已私信负责人）；一个要 @ 的人都没有的（不 @ 人的评论没人看，定不到人那边另有私信）。
 * 不 @ 我自己（myOpenId）：评论 @ 我会被当成「评论提及」把这单又叫醒一轮（lib/lark-bug-mention）。
 * 不重复发，只看结构：
 *   · 备注那一步判了「没有新内容」（lib/lark-bug-remark-delta mode = skip）且负责RD 没变 → 不发；
 *   · 同一段话、同一批人在这张单上发过（task.triageComments 记指纹）→ 不发。
 *   · 转走（handover）且这一轮是被评论 @ 叫醒的、评论楼里有回话要回（lib/lark-bug-mention-reply）→ 不另发，要 @ 的人记在 task.mentionReplyCc，
 *     并进那条回话一起 @（BUG-8370 12-01：同一轮记录下一条转交评论 + 评论楼一条回话，意思一样，oakley 那边每轮看到两条）。
 *     ask / designed 不并：正文带待定项 / 依据原文，和回话不是一回事。
 * 评论只叫人，机器读的仍是备注。best-effort：发不出去只记日志，不影响写表。
 */

import { createHash } from 'node:crypto'

import { mentionReplyText, pendingMentionReplies } from './lark-bug-mention-reply.mjs'
import { sendBugComment } from './lark-group-exit.mjs'

const TEXT_MAX = 900
const KEYS_MAX = 12

const clean = (value) => String(value || '').trim()
const itemsOf = (outcome = {}) => (Array.isArray(outcome.blockers) ? outcome.blockers : []).map(clean).filter(Boolean)

/** 纯函数：评论正文。triage：handover | ask | designed；没有可写的返回 ''。（参数不叫 kind：私信负责人的文件里 kind 字面量归阶段表管。） */
export const triageCommentText = ({ triage, outcome = {}, owner = '' }) => {
  const summary = clean(outcome.summary)
  const list = itemsOf(outcome).map((item, i) => `${i + 1}. ${item}`)
  if (triage === 'designed') return summary && clean(outcome.basis) ? `设计如此：${summary} 依据：${clean(outcome.basis)}`.slice(0, TEXT_MAX) : ''
  if (!summary && !list.length) return ''
  // 结论本身就说了归谁（「前端不用改，问题在后端…」），不再套一句「不是前端问题，归后端：」（11-28 回放台 BUG-8413 评论读着重复）
  if (triage === 'handover') return [summary || `不是前端问题${clean(owner) ? `，归${clean(owner)}` : ''}`, ...list].join('\n').slice(0, TEXT_MAX)
  if (triage === 'ask') return [[summary, ...list].filter(Boolean).join('\n').slice(0, TEXT_MAX), '定了在这条评论下回，@ 我一下，我接着改。'].join('\n')
  return ''
}

/** 纯函数：reply_elements（先 @ 人再正文）。没人可 @ 或没正文返回 null。 */
export const triageCommentElements = ({ people = [], text = '' }) => {
  const ids = [...new Set((people || []).map((p) => p?.id).filter((id) => /^ou_/.test(String(id || ''))))]
  if (!ids.length || !clean(text)) return null
  return [...ids.map((id) => ({ type: 'mention_user', mention_user: id })), { type: 'text', text: ` ${clean(text)}` }]
}

/** 纯函数：这一轮的转交评论并进评论楼回话（被评论 @ 叫醒、还有没回的楼、执行器写了能回的话）。 */
export const foldsIntoMentionReply = (task = {}) => pendingMentionReplies(task).length > 0 && Boolean(mentionReplyText(task.outcome || {}))

const keyOf = ({ triage, people, text }) => createHash('sha1').update(`${triage}|${[...new Set(people.map((p) => p.id))].sort().join(',')}|${clean(text)}`).digest('hex').slice(0, 16)

/**
 * 纯函数：这条发不发 → { post, reason, key }。
 * written = writeBugRecord 的返回（remarkMode：备注那步的结论；assigneesChanged：负责RD 这次有没有改）。
 */
export const planTriageComment = ({ task = {}, triage, people = [], text = '', written = {} }) => {
  const elements = triageCommentElements({ people, text })
  if (!elements) return { post: false, reason: people?.length ? '没有可写的结论' : '没有要 @ 的人', key: null, elements: null }
  if (written.remarkMode === 'skip' && !written.assigneesChanged) return { post: false, reason: '备注没有新内容、负责RD 也没变', key: null, elements: null }
  const key = keyOf({ triage, people: people.filter((p) => p?.id), text })
  if ((task.triageComments || []).includes(key)) return { post: false, reason: '同一段话已经发过', key, elements: null }
  return { post: true, reason: null, key, elements }
}

/**
 * 发分诊评论 → { ok, posted, reason }。发成了把指纹记在任务上（调用方照常持久化任务）。
 * deps：run（lark-cli，单测桩）、comment（发评论，默认走出口 sendBugComment；单测桩）。
 */
export const postTriageComment = async ({ config = {}, task, triage, people = [], myOpenId = null, outcome = null, owner = '', written = {}, run, comment = sendBugComment }) => {
  if (!task?.recordId) return { ok: false, posted: false, reason: '没有记录' }
  // 单测进程里没注入 run / comment 就不碰真表（同三处写表的口径）。
  if (!run && comment === sendBugComment && process.env.NODE_TEST_CONTEXT) return { ok: false, posted: false, reason: 'test' }
  people = (people || []).filter((p) => p?.id && p.id !== myOpenId)
  const text = triageCommentText({ triage, outcome: outcome || task.outcome || {}, owner })
  const plan = planTriageComment({ task, triage, people, text, written })
  if (!plan.post) return { ok: true, posted: false, reason: plan.reason }
  if (triage === 'handover' && foldsIntoMentionReply(task)) {
    task.mentionReplyCc = [...new Set(people.map((p) => p.id))]
    return { ok: true, posted: false, reason: '这一轮回在评论楼里，要 @ 的人并进那条回话' }
  }
  const sent = await comment({ config, task, recordId: task.recordId, elements: plan.elements, deps: { run } }).catch((error) => ({ ok: false, reason: String(error?.message || error) }))
  if (!sent.ok) {
    console.warn(`[lark-gateway] ${task.id} 分诊评论没发出去（不阻塞）：${sent.reason}`)
    return { ok: false, posted: false, reason: sent.reason }
  }
  task.triageComments = [...(task.triageComments || []), plan.key].slice(-KEYS_MAX)
  return { ok: true, posted: true, reason: null }
}
