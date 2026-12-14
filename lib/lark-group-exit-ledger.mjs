/**
 * 出口的三样记账（从 lib/lark-group-exit 拆出，12-01 体量预算；出口两个文件共用：lark-group-exit、lark-group-exit-comment）。
 * 只给出口用：发件簿记一笔、出口闸、回复义务——别处发消息不走这里，走出口。
 */

import { recordOutbox, shouldSend } from './lark-outbox.mjs'
import { noteAnswer, noteHeld, notePromise } from './lark-reply-obligation.mjs'

// 发件簿记一笔（lib/lark-outbox recordOutbox）；记账失败不影响已经发出去的那条。
export const safeRecord = (entry) => {
  try {
    recordOutbox(entry)
  } catch (error) {
    console.warn(`[lark-gateway] 发件簿记账失败（${entry.phase} ${entry.taskId || entry.chatId}）：${String(error?.message || error).slice(0, 120)}`)
  }
}

// 出口闸（lib/lark-outbox shouldSend）；闸出错不拦。
export const gateOf = (args) => {
  try {
    return shouldSend(args)
  } catch {
    return { send: true }
  }
}

// 承诺台账（lib/lark-reply-obligation）：这句话是许诺（之后给结果）就开 / 续任务的回复义务，是下文本身就结掉——只在发成功时、只在出口记
//（哪种消息算哪样看阶段表 commit 列）。原来靠各调用方发完自己记，漏记的要巡检翻发件簿补；代码里插的许诺（「做完在这里回你结果」「正在修复」）一条都没记。
// commit=hold（私信负责人 held 那一行）：群里那句没发、草稿扣下给他看——held = { text, mentions, reason } 记成这条义务扣下的草稿。
// 不挂任务的那句（分身自动回 / 放行的草稿，阶段 twin_release，aven 12-09 R4 Helen）：答的就是它回的那条消息，结掉那条消息的义务——
// 之后提醒 / 巡检问账本就知道这条回过了，不再催 aven。
const answeredMessageOf = (task) => (task?.id || task?.privateOrigin?.anchorId || !task?.replyTarget?.messageId ? task : { ...task, privateOrigin: { anchorId: task.replyTarget.messageId } })
export const noteCommitment = ({ task, phase, commit, text, held = null }) => {
  try {
    if (commit === 'promise') notePromise({ task, text, kind: phase })
    else if (commit === 'conclude') noteAnswer({ task: answeredMessageOf(task), text })
    else if (commit === 'hold' && held) noteHeld({ task, text: held.text, mentions: held.mentions || [], reason: held.reason || null })
  } catch (error) {
    console.warn(`[lark-gateway] 回复义务记账失败（${phase} ${task?.id || ''}）：${String(error?.message || error).slice(0, 120)}`)
  }
}
