/**
 * bug 记录评论里 @ 我 / @ bot → 接进 bug 工作流（aven 11-26：「当 bug 里有评论 @我 或 @bot 时，我会收到一条信息，bot 轮询这里面的信息，
 * 拿到信息后再去做同步处理，接到 bug 工作流里」；BUG-8366 oakley「拒绝原因字段和文档中不一致」、BUG-8443「前端配置什么后端就传什么」都是这么来的）。
 *   · @ 我：多维表格把「评论提及」卡片发到我和它的私聊——就是读新 bug 通知的那个会话（lib/lark-bug-watch-round 按断点读），这里认卡片；
 *   · @ bot：提醒卡片只发给真人，bot 收不到；改从评论缓存（lib/lark-bug-comments-read）里认「提到 bot 的回复」。
 * 处理（lib/lark-bug-watch-round → poller wakeForMention）：按 bug 编号找到记录，
 *   · 单子已推版 / 已结 / 不是问题：只记日志不重跑（多是 QA「复验通过」这类告知，重跑会把已过的单搅乱）；
 *   · 这单的任务正在跑：先挂着，跑完下一轮再接；
 *   · 任务待确认 / 阻塞：续跑，补料就是这条评论；其余（做完 / 无需改动 / 失败 / 没有任务）：重开 / 新建，正文自带全部评论（lib/lark-bug-comments-context）
 *     和「这次为什么接」一句。同一条评论（reply_id）只接一次。
 * 纯函数在前。
 */

import { BUG_COMMENT_WAKE_KEYS, bugStatusValuesOf } from './lark-bug-flow.mjs'
import { canTrigger } from './lark-grants.mjs'
import { BUG_ID } from './lark-project-id.mjs'
import { isInFlight, isParked, isWrappingUp } from './lark-task-status.mjs'

// 卡片：<card title="评论提及">\n@oakley(ou_xxx) 在记录 [BUG-8366](…) 的评论中提及了你： 正文…\n[回复](…reply_id%3D…) [查看评论](…)
const MENTION_CARD_RE = /<card\s+title="评论提及">/
const MENTION_HEAD_RE = new RegExp(`@([^(\\n]+)\\((ou_[A-Za-z0-9]+)\\)\\s*在记录\\s*\\[(${BUG_ID})\\]`)

/** 一条私聊消息 → { kind:'mention', messageId, position, bugNo, authorName, authorId, text, commentId, replyId, createTime }；不是评论提及返回 null。纯函数。 */
export const parseCommentMention = (message) => {
  const content = String(message?.content || '')
  if (!MENTION_CARD_RE.test(content)) return null
  const head = MENTION_HEAD_RE.exec(content)
  if (!head) return null
  const body = /的评论中提及了你[：:]\s*([^]*?)\n\[回复\]/.exec(content)?.[1]?.trim() || ''
  const position = Number(message.message_position)
  return {
    kind: 'mention',
    messageId: message.message_id || '',
    position: Number.isFinite(position) ? position : null,
    bugNo: head[3].toUpperCase(),
    authorName: head[1].trim(),
    authorId: head[2],
    text: body.slice(0, 600),
    commentId: /comment_id%3D(\d+)/.exec(content)?.[1] || null,
    replyId: /reply_id%3D(\d+)/.exec(content)?.[1] || null,
    createTime: message.create_time || '',
  }
}

// 哪些状态的单因评论接进来：只问 lib/lark-bug-flow BUG_COMMENT_WAKE_KEYS（开着的 + 暂缓处理 + 待推版，为什么比「开着的」宽写在那边）；
// 已推版 / 已完成 / 不是问题，及配置外的已关闭类不重跑（12-01 C9：原来这里自己列一份）。

/** 纯函数：→ 'skip'（单子已结）/ 'pending'（任务正在跑）/ 'resume'（待确认 / 阻塞，续跑）/ 'reopen'（有任务、已停）/ 'enqueue'（没任务）。 */
export const planMention = ({ recordStatus, taskStatus = null, bug = {} }) => {
  const open = bugStatusValuesOf({ keys: BUG_COMMENT_WAKE_KEYS, bug })
  if (!open.includes(recordStatus)) return 'skip'
  if (!taskStatus) return 'enqueue'
  // 收尾中（回写挂起 / 回执没送达）同在飞：结论还没落定
  if (isInFlight(taskStatus) || isWrappingUp(taskStatus)) return 'pending'
  return isParked(taskStatus) ? 'resume' : 'reopen'
}

/** 纯函数：「这次为什么接」那一段（进正文 / 续跑补料）。末行是回话标记（lib/lark-bug-mention-reply 认它，这一轮结束把 groupReply 回到那条评论下）。 */
export const mentionNote = ({ mention, target = '你' }) => [
  `【这次为什么接】${mention.authorName || '有人'}${mention.createTime ? ` ${mention.createTime}` : ''} 在这单的评论里 @ 了${target}：「${mention.text || '（只有图）'}」。`,
  '先看这条评论要前端做什么（全部评论和评论里的图在【记录评论】和附件里）：要改就按它改、改好照常回写；只是告知 / 已经处理过 / 是后端自己的事，不改代码，结论里写清怎么回应对方（后端的问题照 bug-triage 规则判给后端，不兜底）。',
  `groupReply 写给${mention.authorName || '对方'}的回话，一两句人话：改了什么 / 为什么不用改 / 要他做什么；不写提交号、分支、文件名、版本号。bot 会把它回到那条评论下并 @ 他。`,
  mentionMarkLine(mention),
].filter(Boolean).join('\n')

// 纯函数：回话标记（回哪条评论、回给谁）。缺 reply_id / 发评论的人不出。
export const mentionMarkLine = ({ commentId = null, replyId = null, authorId = null, authorName = null }) => (replyId && authorId
  ? `【评论回话】comment_id=${commentId || ''}；reply_id=${replyId}；回给=${authorId}（${authorName || ''}）`
  : null)

/**
 * 纯函数：评论缓存里提到 bot 的新回复 → mention 同形对象（kind 'mention-bot'）。
 * byRecord：{ 记录 ID: [{ id, user, at, text, mentions? }] }；since 秒级时间戳，只要之后的；handled：已接过的 reply_id。
 */
export const botMentionsOf = ({ byRecord = {}, botOpenId, since = 0, handled = new Set() }) => {
  if (!botOpenId) return []
  const out = []
  for (const [recordId, list] of Object.entries(byRecord)) {
    for (const c of list || []) {
      if (c.at <= since || handled.has(c.id) || c.user === botOpenId || !(c.mentions || []).includes(botOpenId)) continue
      out.push({ kind: 'mention-bot', recordId, authorId: c.user, authorName: null, text: c.text, commentId: c.comment || null, replyId: c.id, at: c.at })
    }
  }
  return out.sort((a, b) => a.at - b.at)
}

// 已接过的 reply_id 只留最近这么多（状态文件不无限长）
export const HANDLED_MENTIONS_MAX = 300
export const rememberHandled = (list = [], replyId) => (replyId ? [...list.filter((id) => id !== replyId), replyId].slice(-HANDLED_MENTIONS_MAX) : list)

const DAY_MS = 24 * 3600_000

/**
 * 一轮里处理评论提及（卡片的 + 评论缓存里 @ bot 的）和上一轮挂着的（任务当时正在跑）。返回 { state, outcomes }。
 * deps：listTasks() → Map、recordByBugNo(bugNo) → record | null、recordById(recordId) → record | null、isMine?(record) → 负责 RD 有没有我、
 *       wakeForMention({ record, action, note })（poller：续跑 / 重开 / 新建）、log?(line)。
 * 挂着超过一天的丢掉（那单早跑过好几轮了）；叫醒失败的留到下一轮。
 */
export const handleMentions = async ({ mentions = [], state, bug = {}, deps, now = Date.now(), readStatus }) => {
  const queue = [...(state.pendingMentions || []).filter((item) => now - item.queuedAt < DAY_MS), ...mentions.map((mention) => ({ mention, queuedAt: now }))]
  if (!queue.length) return { state, outcomes: [] }
  const log = deps.log || (() => {})
  const taskById = await deps.listTasks()
  let handled = state.handledMentions || []
  const pending = []
  const outcomes = []
  for (const item of queue) {
    const m = item.mention
    if (m.replyId && handled.includes(m.replyId)) continue
    const label = `${m.bugNo || m.recordId}（${m.authorName || m.authorId || '?'}：${String(m.text || '').slice(0, 30)}）`
    try {
      const record = m.recordId ? await deps.recordById(m.recordId) : await deps.recordByBugNo(m.bugNo)
      if (!record) {
        log(`[bugtable-poller] 评论 @ 了我，但表里没找到这单：${label}`)
        handled = rememberHandled(handled, m.replyId)
        outcomes.push('unlocated')
        continue
      }
      // 负责 RD 里没有我：这单不归我，评论 @ 我也不接（aven 12-06：BUG-8432 / 8370 / 8402 已转给后端 oakley，他在评论里 @ 一下，
      // 老任务被重开、又转到接管 PR-02374 的会话）。不配 isMine（老调用方）照旧都接。
      if (deps.isMine && !deps.isMine(record)) {
        log(`[bugtable-poller] 评论 @ 了我：${label} → 负责 RD 不是我，不接`)
        handled = rememberHandled(handled, m.replyId)
        outcomes.push('not-mine')
        continue
      }
      const action = planMention({ recordStatus: readStatus(record), taskStatus: taskById.get(record.record_id)?.status || null, bug })
      if (action === 'pending') {
        pending.push(item)
        outcomes.push('pending')
        continue
      }
      // 谁的评论能叫醒：授权表 bug_comment_wake（12-01 B5 补登记，维持原范围：评论人是谁都接）
      if (action !== 'skip' && !canTrigger({ action: 'bug_comment_wake', sender: m.authorId || null })) {
        log(`[bugtable-poller] 评论 @ 了我：${label} → 授权表不放行，不接`)
        handled = rememberHandled(handled, m.replyId)
        outcomes.push('denied')
        continue
      }
      if (action !== 'skip') await deps.wakeForMention({ record, action, note: mentionNote({ mention: m, target: m.kind === 'mention-bot' ? 'bot' : '你' }) })
      log(`[bugtable-poller] 评论 @ ${m.kind === 'mention-bot' ? 'bot' : '我'}：${label} → ${action === 'skip' ? '单子已结，不重跑' : action}`)
      handled = rememberHandled(handled, m.replyId)
      outcomes.push(action)
    } catch (error) {
      log(`[bugtable-poller] 评论 @ 了我，接进工作流没成（下一轮再试）：${label}：${String(error?.message || error).slice(0, 160)}`)
      pending.push(item)
      outcomes.push('retry')
    }
  }
  return { state: { ...state, handledMentions: handled, pendingMentions: pending }, outcomes }
}
