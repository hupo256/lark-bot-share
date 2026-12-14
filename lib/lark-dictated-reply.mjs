/**
 * 负责人私聊指示里口述了回群的话（分类器读出的 reply，并单时记在目标单的 directiveReply 上，lib/lark-task-merge）：
 * 并单那一刻就从出口代他回在目标那条群消息下，不挂在工单上等执行器。
 * aven 12-09 TR-02342：「不用排期，直接开工」「回群」两条私信里都读出了回话，只记在改码单上没人发；单子没做成，群里一直没下文，
 * 第二条还被记成「跑完再重跑一轮」，又白跑了一趟执行器。
 *
 * 发出去记成目标的 ackReply：执行器的「群里已先回了一句」只读它（lib/lark-worker-modes），不会再说一遍；directiveReply.sentAt 防重发。
 * 只口述了回话、没要做别的（分类器 deliverable 为空）的那条：话发了就不欠一轮重跑（从 rerunFor 里去掉它）。
 * 目标不在群里（私聊单）不发：私聊里他的话就是对 bot 说的。
 */

import { sendReply as realSendReply } from './lark-group-exit.mjs'
import { mentionOf } from './lark-people.mjs'

/** 这次并单要代发的那句：私信指示、目标是群里的单、本代口述了、还没发过。返回 directiveReply 或 null。纯函数。 */
export const dictatedReplyOf = ({ from, into }) => {
  const dictated = into?.directiveReply
  if (!from?.privateOrigin || into?.chatType !== 'group' || !dictated?.text || dictated.sentAt) return null
  return (dictated.epoch || 0) === (into.epoch || 0) ? dictated : null
}

/** 话发出去之后：记 ackReply / sentAt；只口述了回话的那条不再欠重跑。就地改 into。纯函数。 */
export const markDictatedSent = ({ from, into, messageId = null, at = new Date().toISOString() }) => {
  into.ackReply = into.directiveReply.text
  into.directiveReply = { ...into.directiveReply, sentAt: at, messageId }
  if (from?.intake?.classification?.deliverable || !into.rerunAfterDone) return into
  const owed = (into.rerunFor || []).filter((id) => id !== (from.messageId || from.id))
  if (owed.length) into.rerunFor = owed
  else for (const key of ['rerunAfterDone', 'rerunFor', 'rerunReplyTo']) delete into[key]
  return into
}

export const sendDictatedReply = async ({ config = {}, store, from, into, deps = {} }) => {
  const dictated = dictatedReplyOf({ from, into })
  if (!dictated) return null
  const mentions = [mentionOf(into.operator, { task: into, config, name: into.operatorName || null })].filter(Boolean)
  const sent = await (deps.sendReply || realSendReply)({ config, store, task: into, phase: 'dictated_reply', text: dictated.text, mentions, idempotencyKey: `${into.id}-e${into.epoch || 0}-dictated`, voiced: true, deps: deps.exitDeps || {} })
  if (sent?.ok) store.upsert(markDictatedSent({ from, into, messageId: sent.messageId || null }))
  console.log(`[lark-gateway] ${into.id} 负责人口述的回群那句：${sent?.ok ? 'ok' : sent?.reason || 'skipped'}`)
  return sent
}
