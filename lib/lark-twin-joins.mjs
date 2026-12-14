/**
 * 分身资料包判「并进别条一起答」（joins，lib/lark-twin-pack-judge）的落地：把被并的那条挂到它并进的那条的单上（aven 12-07 PR-02653：
 * Wendy 问「联调好了吗」被并进 Glenn 问提测那条，答复只回了 Glenn 的话题、没人 @ 她，也没私信提到她）。
 *   · 来源只有旁观账的 joined 事件（lib/lark-twin-pack-run 记，states.get(id).joined = { into, sender, … }）；
 *   · 那条的单 id 就是那条消息 id（入口按 msg.messageId 建单）。单还没建（草稿等放行）就等下一轮；
 *   · 挂上 = task.joinedAsks 记 { messageId, operator, name } + answerFor 记这条（出结论时它的回复义务一并结）；
 *     出结论时 lib/lark-people mergedAskersOf 把这些人一并 @（正文没点名的 @ 补在行首，lib/lark-group-exit renderMentions）。
 *   · 那张单已经了结（isTerminal）或在收尾、结论已出（isWrappingUp）：晚了，不挂，返回 late；只看 JOIN_MAX_AGE_MS 内的。
 *     晚了的由 ccLateJoins 给那张单已发的结论补「cc @人」（aven 12-07）：bot 发的直接编辑追加；用他账号发的编辑接口不收，回在结论那条下面。
 * applyTwinJoins 只改 store 里的单；发消息 / 改消息只在 ccLateJoins，且只经出口（lib/lark-group-exit）。
 */
import { editSentAppend, sendReply } from './lark-group-exit.mjs'
import { SENT_LOOKBACK_MS, listOutbox } from './lark-outbox.mjs'
import { mentionOf } from './lark-people.mjs'
import { FORM_PHASES } from './lark-outbound-routes.mjs'
import { isTerminal, isWrappingUp } from './lark-task-status.mjs'

export const JOIN_MAX_AGE_MS = 24 * 3_600_000

/** 纯函数：states（reduceShadow 的结果）里要挂的 → [{ id, into, operator, name }]，按时间窗筛。 */
export const pendingJoins = ({ states = new Map(), now = Date.now() }) => {
  const out = []
  for (const [id, state] of states) {
    const joined = state?.joined
    if (!joined?.into || joined.into === id) continue
    const at = Date.parse(joined.at || '')
    if (!Number.isFinite(at) || now - at > JOIN_MAX_AGE_MS) continue
    out.push({ id, into: joined.into, operator: joined.sender || null, name: joined.senderName || '' })
  }
  return out
}

/** 挂单：返回 { attached: [id…], late: [{ id, into, status }] }。已挂过的不重复挂、也不再报 late。 */
export const applyTwinJoins = ({ store, states, now = Date.now() }) => {
  const attached = []
  const late = []
  for (const join of pendingJoins({ states, now })) {
    const task = store?.get?.(join.into)
    if (!task) continue
    if ((task.joinedAsks || []).some((ask) => ask.messageId === join.id)) continue
    if (isTerminal(task.status) || isWrappingUp(task.status)) {
      if (!(task.joinedLate || []).includes(join.id)) {
        task.joinedLate = [...(task.joinedLate || []), join.id].slice(-20)
        store.upsert(task)
        late.push({ id: join.id, into: join.into, status: task.status, operator: join.operator, name: join.name })
      }
      continue
    }
    task.joinedAsks = [...(task.joinedAsks || []), { messageId: join.id, operator: join.operator, name: join.name }].slice(-20)
    task.answerFor = [...new Set([...(task.answerFor || []), join.id])]
    store.upsert(task)
    attached.push(join.id)
  }
  return { attached, late }
}

// 那张单最后一条发出去、没撤回的结论（出口按 FORM_PHASES.conclusion 记的那行）。
export const conclusionEntryOf = ({ task, entries = [] }) => entries.filter((row) => row.taskId === task.id && row.phase === FORM_PHASES.conclusion && row.messageId && !row.recalled).at(-1) || null

/** 晚了的并入：给结论补「cc @人」。返回 [{ id, how: 'edited' | 'replied' | 'skipped', reason? }]。 */
export const ccLateJoins = async ({ config = {}, store, late = [], now = Date.now(), deps = {} }) => {
  const out = []
  for (const join of late) {
    const task = store?.get?.(join.into)
    const skip = (reason) => out.push({ id: join.id, how: 'skipped', reason })
    if (!task?.chatId || task.chatType === 'p2p') { skip('不在群里'); continue }
    const person = mentionOf(join.operator, { task, config })
    if (!person) { skip('提问人不用 @'); continue }
    const entry = conclusionEntryOf({ task, entries: (deps.listOutbox || listOutbox)({ chatId: task.chatId, sinceMs: now - SENT_LOOKBACK_MS }) })
    if (!entry) { skip('发件簿里没有那单的结论'); continue }
    const text = person.name ? `cc @${person.name}` : 'cc'
    const edited = await (deps.editSentAppend || editSentAppend)({ messageId: entry.messageId, chatId: task.chatId, text, mentions: [person], now, deps })
    if (edited.ok) { out.push({ id: join.id, how: 'edited' }); continue }
    if (!edited.asUser) { skip(edited.reason); continue }
    const sent = await (deps.sendReply || sendReply)({ config, store, task: { ...task, replyTarget: { messageId: entry.messageId, inThread: true } }, phase: 'joined_cc', text, mentions: [person], idempotencyKey: `jcc-${join.id}`.slice(0, 50), onHeld: 'return', deps })
    out.push(sent?.ok ? { id: join.id, how: 'replied' } : { id: join.id, how: 'skipped', reason: sent?.reason || '没发出去' })
  }
  return out
}
