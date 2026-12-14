/**
 * 要他拍板的消息（判断 escalate，aven 12-09 R1，docs/plan/plan-bot-finish-work-2026-12-09.md）：判断拟的接话那句（draft，不表态、不应承，
 * 如「收到，我确认下排期再回你」「好的，第三方登录 toast 这就发 test」）直接从他的账号回在原消息下，再私信他一句要定什么（lib/lark-twin-draft posted）；
 * 要发环境的真去发（草稿的下文 owes）照旧等他回「发」（aven 12-09：先回一句确认的话多余，直接回草稿那句、然后私信我）。
 * 草稿账上记 posted（回出去那条的 id）：他回「发」时不再发一遍那句、只接着去做（lib/lark-twin-draft releaseTwinDraft）。
 * 发环境的下班时段（同 lib/lark-env-down-ask isQuietHour）不回群；没拟出 draft 的、出口没真发的（演练 / 分身停着）、回话没发出去的：照旧只出私信。
 * 他的账号在这个会话发不了（外部群，出口给 denied）：返回 denied，私信里让他贴过去。发 OL（handling=ship_online）有自己的接法，不走这里。
 * 只认判断的结构化结果（action / handling / draft），不认词。
 */
import { isQuietHour } from './lark-env-down-ask.mjs'
import { sendTwinReply } from './lark-twin-draft.mjs'

export const repliesBeforeShip = ({ verdict }) =>
  verdict?.action === 'escalate' && verdict?.handling !== 'ship_online' && Boolean(String(verdict?.draft || '').trim())

/** 私信之前调：该先回就把 draft 回在原消息下。返回 { posted: 回出去那条的 id } / { denied: true }（他账号发不了）/ null（没回）。回话不记旁观事件：这条照草稿记账。 */
export const replyBeforeShip = async ({ config, store, record, verdict, venue = 'group', outside = false, now = Date.now(), deps = {} }) => {
  if (!repliesBeforeShip({ verdict })) return null
  const group = !(record?.source === 'p2p' || venue === 'p2p')
  if (group && verdict.handling === 'do_ops' && (deps.isQuietHour || isQuietHour)(now)) return null
  const sent = await (deps.reply || sendTwinReply)({ config, store, record, verdict, venue, outside, now, deps: { appendEvent: () => {} } })
  if (sent?.heldTwin === 'denied') return { denied: true }
  if (!sent?.ok || sent.heldTwin) {
    if (sent && !sent.ok) console.warn(`[lark-gateway] 分身拍板前先回那句没发出去（照旧只出私信）：${record.messageId} ${sent.reason || ''}`)
    return null
  }
  return sent.messageId ? { posted: sent.messageId } : null
}
