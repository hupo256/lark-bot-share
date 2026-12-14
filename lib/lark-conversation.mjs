/**
 * 对话包（从 livesite 阶段 4 搬来，11-01 对话层改）：@bot / 私信时机械地把「它在接谁的哪句话」拉齐，再让分类器判——
 *   · 默认锚点：同一个人 + bot 对他最后一句在 15 分钟内 + 本条短（≤ 20 字）且带指代（重跑 / 这个 / 可以了…）且没引用
 *     → 默认接那条，分类器只确认或否决（continues）。
 *   · 这个人正在进行的事：他 2 小时内的任务、bot 最近对他说的话（发件簿）。
 *   · 最近 7 天这个群里已有的任务：分类器判本条是延续（continues）、相关（relatedTaskId）还是新主题。
 * 多人同时聊时先在同一发送人的对话里找，再看引用 / 话题；不同人各自一条线，互不串。
 * livesite 2026-10-15 真机：Bruno「@Aven.Bot 重跑一次」，1 分钟前 bot 刚说「需要的话我重跑一次」，分类器答「没看出是哪条」。
 * 11-01 aven：「有哪些差别」丢上文判成新需求——非话题消息也要带前文，短指代句默认接 bot 上一句。
 *
 * 与 livesite 的差别：去台账、去 repo；buildConversationData 只产数据（存进 task.conversation、回放可用），文本块由 render* 纯函数渲染。
 */
import { clipText } from './lark-chat-context.mjs'
import { openAsks } from './lark-ask.mjs'
import { isOwnDmTask, isTwinDmTask } from './lark-outbound-routes.mjs'
import { listOutbox, localHHMM } from './lark-outbox.mjs'
import { isNoWork } from './lark-task-status.mjs'

export const ANCHOR_WINDOW_MS = 15 * 60_000
export const ACTIVITY_WINDOW_MS = 2 * 60 * 60_000
const CANDIDATE_WINDOW_MS = 7 * 24 * 60 * 60_000
// 候选里不放自己没有活的单，但分类器答完的（answered）留着：那是一轮对话，后来的话常接着它说。
const skipCandidate = (status) => isNoWork(status) && status !== 'answered'

// 给分类器看的时刻与群里人说的「几点那条」对齐，按本地时区（aven 2026-10-20 review：原来是 UTC）。
const hhmm = localHHMM
// 候选跨 7 天，「几点」要带日期（11-04 b3 11baac66：bot 把自己当天的结论说成 10-22 的）；解析不了回落 hhmm 的 --:--。
const dayHHMM = (value) => {
  const ms = Date.parse(value || '')
  if (!Number.isFinite(ms)) return hhmm(value)
  const d = new Date(ms)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hhmm(ms)}`
}
const flatten = (text) => String(text || '').replace(/<at id=ou_[^>]*><\/at>\s*/g, '').replace(/\s+/g, ' ').trim()
const oneLine = (text, max = 120) => clipText(flatten(text), max)

// 被出口闸拦下的发件簿条目（gated）人没看到：不算「bot 对他说过」，默认锚点与「正在进行的事」都不看（11-03 静态 review R10，botSaidByTask 同口径）。
const seen = (entry) => !entry.gated

// 默认锚点：没引用任何消息、bot 15 分钟内对他说过话 → 把那句带上，标「可能接着这句」。接不接由分类器判
//（11-20 起不再用指代词表判「是不是短指代句」才带——docs/plan/plan-next-2026-11-20.md 第 1 步）。
export const resolveDefaultAnchor = ({ replyTo = null, lastOutbox = null, nowMs = Date.now(), windowMs = ANCHOR_WINDOW_MS }) => {
  if (replyTo || !lastOutbox?.taskId || !seen(lastOutbox)) return null
  const at = Date.parse(lastOutbox.at || '')
  if (!Number.isFinite(at) || nowMs - at > windowMs || at > nowMs + 60_000) return null
  return { taskId: lastOutbox.taskId, topic: lastOutbox.topic || null, at: lastOutbox.at, phase: lastOutbox.phase || null, text: flatten(lastOutbox.text) } // bot 自己说的话本来就短，不截
}

const summaryOf = (task) => oneLine(task.summary || task.text, 80)
const newestFirst = (key) => (a, b) => (String(a[key] || '') < String(b[key] || '') ? 1 : -1)

// 没有 store.listRecentForChat 时（旧 store / 测试桩）按同样口径从 store.list() 算：同群、不是被归并 / 忽略 / 分类失败的、7 天内，新的在前。
const fallbackRecent = (store, { chatId, excludeId, sinceMs, limit }) => store.list()
  .filter((task) => task.chatId === chatId && task.id !== excludeId && !skipCandidate(task.status) && Date.parse(task.updatedAt || task.createdAt || '') >= sinceMs)
  .sort(newestFirst('updatedAt'))
  .slice(0, limit)

// 组对话包：从任务库 / 发件簿取材料（I/O 都在这里），返回纯数据：锚点、这个人正在进行的事、本群候选任务。
// 负责人私信、没引用哪条：最近 12 小时 bot 私信过他的群里的事（发件簿里发到这个私信会话、带任务的条目，每件取最后一句，最多 3 件）。
// 他这句是不是在说其中一件由分类器判（continues）；判到了落地时转成对那件事的指示（lib/lark-routes-intake）。
// 11-20 前这里靠一张指代词表判「短句才锚最近一条通知」（lark-principal-channel isShortDeictic）。
// 「群里的事」= 不是他自己私信 bot 发起的（去向表 isOwnDmTask）：别人私聊他、分身替他接的单也算（原来按 chatType=p2p 一律排掉，
// 扣下草稿私信他之后他不引用回一句，这张单不在候选里、认不回去——aven 11-28 批 2），候选上标明是谁的私聊（peer）。
export const NOTIFIED_WINDOW_MS = 12 * 60 * 60_000
export const notifiedCandidates = ({ store, msg, principalOpenId = null, nowMs = Date.now(), windowMs = NOTIFIED_WINDOW_MS }) => {
  if (msg?.chatType !== 'p2p' || !principalOpenId || msg.senderOpenId !== principalOpenId || msg.replyTo) return []
  const latest = new Map()
  for (const chatId of [...new Set([msg.chatId, principalOpenId].filter(Boolean))]) {
    for (const entry of listOutbox({ chatId, sinceMs: nowMs - windowMs })) if (entry.taskId && seen(entry)) latest.set(entry.taskId, entry)
  }
  return [...latest.values()]
    .map((entry) => ({ entry, task: store.get?.(entry.taskId) || null }))
    .filter(({ task }) => task && !task.privateOrigin && !isOwnDmTask(task) && String(task.chatId || '').startsWith('oc_') && task.chatId !== msg.chatId)
    .sort((a, b) => (String(a.entry.at) < String(b.entry.at) ? 1 : -1))
    .slice(0, 3)
    .map(({ entry, task }) => ({ id: task.id, summary: summaryOf(task), status: task.status, chatName: task.chatName || null, ...(isTwinDmTask(task) ? { peer: task.operatorName ? `${task.operatorName} ` : '有人' } : {}), botSaidAt: entry.at || null, botSaid: oneLine(entry.text, 160) }))
}

export const buildConversationData = ({ store, msg, nowMs = Date.now(), principalOpenId = null }) => {
  const operator = msg?.senderOpenId
  const chatId = msg?.chatId
  if (!operator || !chatId) return { anchor: null, activity: { outbox: [], tasks: [] }, candidates: [] }
  const sinceMs = nowMs - ACTIVITY_WINDOW_MS
  const weekOutbox = listOutbox({ chatId, sinceMs: nowMs - CANDIDATE_WINDOW_MS })
  const outbox = weekOutbox
    .filter((entry) => seen(entry) && Date.parse(entry.at || '') >= sinceMs && (entry.to === operator || (entry.mentions || []).includes(operator)))
    .slice(-3)
    .reverse()
  const tasks = store.list()
    .filter((task) => task.id !== msg.messageId && task.chatId === chatId && task.operator === operator && Date.parse(task.createdAt || '') >= sinceMs)
    .sort(newestFirst('createdAt'))
    .slice(0, 5)
  // bot 对每条任务最后说的一句（发件簿新的在后）：候选列表里带上，分类器才知道「那条任务 bot 答到哪了」；带上几点说的
  //（11-04 b3：「之前实测已通」「10-22 实测时…」——引用自己的结论要说清是几点的那次，lib/lark-classify-prompt reply）。
  const botSaidByTask = new Map()
  for (const entry of weekOutbox) if (entry.taskId && seen(entry)) botSaidByTask.set(entry.taskId, { text: oneLine(entry.text, 120), at: entry.at || null })
  const recent = typeof store.listRecentForChat === 'function'
    ? store.listRecentForChat(chatId, { excludeId: msg.messageId, days: 7, limit: 15 })
    : fallbackRecent(store, { chatId, excludeId: msg.messageId, sinceMs: nowMs - CANDIDATE_WINDOW_MS, limit: 15 })
  const candidates = recent.map((task) => ({
    id: task.id,
    summary: summaryOf(task),
    status: task.status,
    deliverable: task.contract?.deliverable ?? null,
    createdAt: task.createdAt || null,
    botSaid: botSaidByTask.get(task.id)?.text || null,
    botSaidAt: botSaidByTask.get(task.id)?.at || null,
  }))
  const anchor = resolveDefaultAnchor({ replyTo: msg.replyTo, lastOutbox: outbox[0] || null, nowMs })
  const notified = notifiedCandidates({ store, msg, principalOpenId, nowMs })
  // bot 在等负责人答的问题（lib/lark-ask）：只给负责人的私信；他回的正是某一问的私信时只给那一问。读消息的模型据此填 askAnswer（解析后叫 answer）。
  const awaiting = msg?.chatType === 'p2p' && principalOpenId && msg.senderOpenId === principalOpenId
    ? openAsks({ replyTo: msg.replyToDirect || msg.replyTo || null, now: nowMs }).map((item) => ({ id: item.id, question: item.text, expect: item.expect, ...(item.choices ? { choices: item.choices } : {}), askedAt: item.askedAt, replied: Boolean(item.replied) }))
    : []
  return {
    anchor,
    ...(notified.length ? { notified } : {}),
    ...(awaiting.length ? { awaiting } : {}),
    activity: {
      outbox: outbox.map((entry) => ({ at: entry.at, phase: entry.phase || null, topic: entry.topic || null, text: flatten(entry.text) })),
      tasks: tasks.map((task) => ({ id: task.id, summary: summaryOf(task), status: task.status, createdAt: task.createdAt || null })),
    },
    candidates,
  }
}

// —— 文本块（纯函数，给分类器提示用；没有材料返回空串）——

export const renderAnchorBlock = (anchor) => (anchor?.taskId
  ? `【可能接着 bot 上一句】bot ${hhmm(anchor.at)} 对他说（任务 ${anchor.taskId}${anchor.topic ? `，主题 ${anchor.topic}` : ''}）：${anchor.text}\n本条没引用别的消息、在这句之后 15 分钟内：是对这句的回应（答它 / 接着它说）就 continues 填该任务 id、topic 沿用；另起一事不填。`
  : '')

export const renderActivityBlock = ({ senderLabel = '发送人', activity } = {}) => {
  const outbox = activity?.outbox || []
  const tasks = activity?.tasks || []
  const lines = [
    ...outbox.map((entry) => `- ${hhmm(entry.at)} bot 对他说（${entry.phase || '-'}${entry.topic ? `，主题 ${entry.topic}` : ''}）：${flatten(entry.text)}`),
    ...tasks.map((task) => `- 他 ${hhmm(task.createdAt)} 的消息 id=${task.id} 状态=${task.status}：${oneLine(task.summary, 80)}`),
  ]
  return lines.length ? `【${senderLabel} 正在进行的事（任务 / bot 的话 2 小时内；新的在前）】\n${lines.join('\n')}` : ''
}

export const renderCandidateBlock = (candidates = []) => {
  if (!candidates?.length) return ''
  const lines = candidates.map((item) => `- id=${item.id} 状态=${item.status}${item.deliverable ? ` 交付=${item.deliverable}` : ''} 摘要=${oneLine(item.summary, 80)}${item.botSaid ? `｜bot ${item.botSaidAt ? `${dayHHMM(item.botSaidAt)} ` : ''}最后说：${oneLine(item.botSaid, 120)}` : ''}`)
  return `【最近 7 天这个群里已有的任务】（判断本条是不是其中某条的延续 / 补充 / 对它的答复）\n${lines.join('\n')}\n- 是延续（接着那条问 / 补料 / 答它）→ continues 填该 id，topic 沿用它的；相关但另一件事 → relatedTaskId 填该 id、continues=null；新主题 → 都为 null，topic 给一个短的稳定标识。`
}

// bot 在等负责人答的问题（lib/lark-ask）：怎么填 askAnswer 的说明跟着这块走——没有待答的问题就没有这段，不占每条消息的规则。
export const renderAwaitingBlock = (awaiting = []) => {
  if (!awaiting?.length) return ''
  const lines = awaiting.map((item) => `- ask=${item.id}${item.replied ? '（本条就是回这一问的私信）' : ''}｜bot ${dayHHMM(item.askedAt)} 问你：${oneLine(item.question, 160)}｜要的答案：${item.expect}${item.choices?.length ? `｜value 只能是其中之一：${item.choices.map((c) => `「${c}」`).join('')}` : ''}`)
  return `【bot 在等你答的问题】\n${lines.join('\n')}\n- 本条答了其中一问 → askAnswer 填 { ask: 那一问的 ask, value: 答案本身（如人名，只要答案、不要整句）}，reply 填 null（答案由代码记下并回你结果）；只说了归属 / 方向、没给出要的答案（如只说「转给后端同学」没说是谁）→ askAnswer 填 null，reply 照实追问要的那个答案；和这些问题无关 → askAnswer 填 null。`
}

export const renderNotifiedBlock = (notified = []) => {
  if (!notified?.length) return ''
  const where = (item) => (item.peer ? `（${item.peer}私聊你的）` : item.chatName ? `（群「${item.chatName}」）` : '')
  const lines = notified.map((item) => `- id=${item.id}${where(item)} 状态=${item.status} 摘要=${item.summary}｜bot ${dayHHMM(item.botSaidAt)} 私信你：${item.botSaid}`)
  return `【最近私信过你的群里的事】（本条是你私信说的、没引用哪条）\n${lines.join('\n')}\n- 本条是在说其中一件（答应 / 拒绝 / 告诉 bot 怎么回 / 补充 / 让它做）→ continues 填它的 id；和这些都无关的新问题、新交办 → 都不填。`
}
