/**
 * 他回过这条没有（K1，aven 12-08，judgment.md §1）：只看结构，代答、旁观提醒、出口发前复核（lib/lark-context-local freshInStream）共用这一处。
 * 算回过 = 他本人在这一串里接着说了话；或代他发的（分身 / 会话用他账号代发、他自己的机器人）直接回在这条上（引用它、或开在它下面的话题里）。
 * 代发的不回在这条上的不算（分身给上一条的回复可能晚于这条才发出）。贴表情由调用方另查。
 * 回在同一个人这条之后接着补的那条上也算回在这条上（对方私聊先转发会话记录、半秒后引用它问一句，
 * 分身回在后一条上，前一条到点又提醒他「还没回」）：那条补话本身就在 rows 里（这条之后）、是 asker 发的。
 * rows：这条之后的消息（调用方已切好「之后」），每行 { id, senderId, replyTo?, rootId?, threadId?, ownBot?, onBehalf? }。
 * 「这一串」：私聊 = 整段；这条在话题里 = 那个话题；在主消息流 = 主消息流（没挂话题的，或本身是话题的开头）。
 * onBehalf(row)：这行是不是代他发的（默认读 row.onBehalf；代答那边按发件簿现核）。asker：这条的发送人 open_id（没给就不认补话）。
 */
export const principalAnswered = ({ rows = [], askId, asker = null, principal, inThread = null, p2p = false, onBehalf = (row) => Boolean(row.onBehalf) }) => {
  if (!principal) return false
  const onAsk = (row) => Boolean(askId) && (row.replyTo === askId || row.rootId === askId)
  const inStream = (row) => p2p || onAsk(row) || (inThread ? row.threadId === inThread : !row.threadId || !row.rootId)
  const followUps = new Set(asker ? rows.filter((row) => row?.id && row.id !== askId && row.senderId === asker && inStream(row)).map((row) => row.id) : [])
  return rows.some((row) => {
    if (!row?.id || row.id === askId) return false
    const direct = onAsk(row) || followUps.has(row.replyTo) || followUps.has(row.rootId)
    if (!direct && !inStream(row)) return false
    const mine = row.senderId === principal
    if (mine && !onBehalf(row)) return true
    return direct && (mine || Boolean(row.ownBot))
  })
}
