/**
 * 分身旁观拉消息（从 lib/lark-twin-shadow 拆出，aven 12-02：判断改成补位后那边超 600 行）：群 / 话题 / 私聊 / 机器人私聊那段消息 → 统一的行，
 * 加上切「这条之前 / 之后」、合并主流与话题。只读飞书（aven 身份），不写账。lark-twin-shadow 原样再导出这些名字，调用方不用改。
 */
import { runLarkCli } from './lark-cli.mjs'
import { isTwinSent } from './lark-outbox.mjs'
import { TWIN_WHO } from './lark-twin-context.mjs'
import { searchTimeMs } from './lark-twin-search.mjs'

export const BEFORE_MS = 6 * 3_600_000

const cleanText = (message) => {
  if (message.msg_type === 'image') return '[图]'
  if (message.msg_type === 'file') return '[文件]'
  return String(message.content || '').replace(/!\[Image\]\([^)]*\)/g, '[图]').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

// aven 自己的机器人：按配置的 bot open_id / 应用 id 认，认不出时按名字（Aven.bot / Aven.Bot / Aven.t的Lark CLI，11-16 回放里出现过的几个身份）。
const OWN_BOT_NAME_RE = /aven\.?bot|aven\.tong的lark cli/i
// 列消息的一条 → 提示用的一行。own = aven 本人或他自己的机器人（判「他回没回」用）；分身用他的账号代发的（lib/lark-outbox isTwinSent）标成分身、不写成 aven。
export const toShadowLine = (message, { principal, botIds = [] }) => {
  const sender = message.sender || {}
  const at = searchTimeMs(message.create_time)
  const isBot = Boolean(sender.sender_type) && sender.sender_type !== 'user'
  const ownBot = isBot && (botIds.includes(sender.id) || botIds.includes(sender.open_bot_id) || OWN_BOT_NAME_RE.test(sender.name || ''))
  const who = sender.id === principal ? (isTwinSent({ chatId: message.chat_id, messageId: message.message_id, senderId: sender.id, text: message.content, principal }) ? TWIN_WHO : 'aven') : ownBot ? `${sender.name || 'Aven.bot'}（aven 自己的机器人，替他干活）` : isBot ? `${sender.name || 'bot'}（别的机器人）` : (sender.name || '?')
  const pos = Number(message.message_position)
  // replyTo / rootId / threadId / ownBot / onBehalf：判「他回没回」用（principalAnswered），只在有的时候带。
  // lark-cli 列消息给的是 reply_to、原始接口是 parent_id（12-09 实测：只读 parent_id，提醒前引用回复全读不到，分身回过了照样提醒「还没回」）。
  const replyTo = message.reply_to || message.parent_id || null
  const shape = { ...(replyTo ? { replyTo } : {}), ...(message.root_id ? { rootId: message.root_id } : {}), ...(message.thread_id ? { threadId: message.thread_id } : {}), ...(ownBot ? { ownBot: true } : {}), ...(who === TWIN_WHO ? { onBehalf: true } : {}) }
  return { id: message.message_id, at: at ? new Date(at).toISOString() : '', atMs: at, who, senderId: sender.id || null, own: sender.id === principal || ownBot, text: cleanText(message), ...shape, ...(message.message_position != null && Number.isFinite(pos) ? { pos } : {}) }
}

// 用 aven 的用户身份拉一段群消息（话题回复拍平），按时间排好；拉不到返回 null。
export const fetchChatWindow = async ({ chatId, startMs, endMs, principal, botIds = [], run = runLarkCli }) => {
  const args = ['im', '+chat-messages-list', '--chat-id', chatId, '--start', new Date(startMs).toISOString(), '--end', new Date(endMs).toISOString(), '--order', 'asc', '--page-all', '--page-limit', '6', '--no-reactions', '--format', 'json']
  const result = await run(args, { identity: 'user' })
  if (result.code !== 0) return null
  try {
    const list = JSON.parse(result.stdout).data?.messages || []
    // 话题里的回复带 top:false（连发只在同一串里认：主消息流 / 某个话题，见 lib/lark-twin-shadow-state burstOf）。
    return list.flatMap((item) => [{ item, top: true }, ...(item.thread_replies || []).map((reply) => ({ item: reply, top: false }))])
      .filter(({ item }) => !item.deleted && item.msg_type !== 'system')
      .map(({ item, top }) => {
        const { pos, ...line } = toShadowLine(item, { principal, botIds })
        // 会话内序号只在同一路里比（主消息流一套、话题一套）：话题回复拍平进来的不带。
        return top ? { ...line, ...(pos !== undefined ? { pos, seq: 'chat' } : {}) } : { ...line, top: false }
      })
      // 按时间段只筛主消息，带出来的话题回复是整串的：窗口之后的也一起来了，这里截掉（对分只看 24 小时内）。
      .filter((line) => Number.isFinite(line.atMs) && (line.top !== false || line.atMs < endMs))
      .sort((a, b) => a.atMs - b.atMs)
  } catch {
    return null
  }
}

// 话题里的回复（aven 11-18：oakley 13:02 在 12:29 起的话题里 @ 他，他 13:05 就在话题里回了，bot 13:03 也回了，还被提醒「还没回」）：
// 按时间列群消息只能带出窗口里那几条主消息的话题回复，主消息更早的话题里的回复列不到（和开盖补拉 70c717e 同一个盲区），
// 所以 @ 落在话题里时，话题按话题再拉一遍。拉不到返回 []（少一样证据，不挡）。
export const fetchThreadWindow = async ({ threadId, startMs, endMs = Infinity, principal, botIds = [], run = runLarkCli }) => {
  if (!threadId) return []
  const args = ['im', '+threads-messages-list', '--thread', threadId, '--order', 'asc', '--page-all', '--page-limit', '3', '--no-reactions', '--format', 'json']
  const result = await run(args, { identity: 'user' })
  if (result.code !== 0) return []
  try {
    const data = JSON.parse(result.stdout).data || {}
    return (data.messages || data.items || [])
      .filter((item) => !item.deleted && item.msg_type !== 'system')
      .map((item) => ({ ...toShadowLine(item, { principal, botIds }), seq: `thread:${threadId}` }))
      // 消息时间只到分钟：下界按分钟取整，和起点同一分钟的不丢（先后交给 splitAroundAsk）。
      .filter((line) => Number.isFinite(line.atMs) && line.atMs >= minuteOf(startMs) && line.atMs < endMs)
  } catch {
    return []
  }
}

// aven 在这条消息上贴过的表情（emoji_type 列表，aven 11-18：Wendy「本需求本周就要上线，免测…」他贴了个 Get，就是回过了）。读不到按没贴（[]）。
export const fetchPrincipalReacted = async ({ messageId, principal, run = runLarkCli }) => {
  if (!messageId || !principal) return []
  const result = await run(['im', 'reactions', 'list', '--message-id', messageId, '--format', 'json'], { identity: 'user' })
  if (result.code !== 0) return []
  try {
    return [...new Set((JSON.parse(result.stdout).data?.items || []).filter((item) => item.operator?.operator_id === principal).map((item) => item.reaction_type?.emoji_type || '表情'))]
  } catch {
    return []
  }
}
// deps.reacted 返回表情列表（测试替身可能给布尔）。
export const reactionsOf = (value) => (Array.isArray(value) ? value : value ? ['表情'] : [])

// 群消息窗口 + 这条 @ 所在话题里的回复，按 id 去重、按时间排。拉不到群消息返回 null（同 fetchChatWindow）。
export const mergeLines = (chat, thread) => {
  if (!chat) return null
  const seen = new Set(chat.map((line) => line.id))
  return [...chat, ...thread.filter((line) => !seen.has(line.id))].sort((a, b) => a.atMs - b.atMs)
}

const MINUTE_MS = 60_000
export const minuteOf = (ms) => Math.floor(ms / MINUTE_MS) * MINUTE_MS
/**
 * 一条话在问话之前还是之后，只在这里定（有过一次：私聊来一句，他同一分钟就回了，两小时后还被提醒「还没回」）。
 * 拉回来的消息时间只到分钟（create_time「2026-11-26 17:59」），观察账的 at 却可能到毫秒（私聊补过 exactAt、推送那路），
 * 直接 line.atMs >= askMs 比，同一分钟里的回话就成了「问之前」——提醒、对分、判断材料都看不到他回过。
 * 规则：分钟不同按分钟；同一分钟、和问话在同一路（主消息流 / 同一个话题）且两边都有会话内序号 message_position → 按序号；
 * 带秒的时间按精确时间；其余同一分钟的算之后（宁可少提醒一次，不把回过的当没回）。问话那条本身两边都不放。
 */
export const splitAroundAsk = (lines, { askId, askMs }) => {
  const askLine = lines.find((line) => line.id === askId)
  const askMinute = minuteOf(askMs)
  const isAfter = (line) => {
    if (line.atMs >= askMinute + MINUTE_MS) return true
    if (line.atMs < askMinute) return false
    if (line.atMs % MINUTE_MS) return line.atMs >= askMs
    if (askLine && line.seq && line.seq === askLine.seq && Number.isFinite(line.pos) && Number.isFinite(askLine.pos)) return line.pos > askLine.pos
    return true
  }
  const rest = lines.filter((line) => line.id !== askId && Number.isFinite(line.atMs))
  return { before: rest.filter((line) => !isAfter(line)), after: rest.filter(isAfter) }
}

// aven 在 [startMs, endMs) 里私聊某人说的话（用户身份按对方 open_id 找私聊会话）；拉不到返回 []（对分少一样证据，不挡）。
export const fetchDirectLines = async ({ peer, startMs, endMs, principal, run = runLarkCli }) => {
  if (!peer) return []
  const args = ['im', '+chat-messages-list', '--user-id', peer, '--start', new Date(startMs).toISOString(), '--end', new Date(endMs).toISOString(), '--order', 'asc', '--page-all', '--page-limit', '3', '--no-reactions', '--format', 'json']
  const result = await run(args, { identity: 'user' })
  if (result.code !== 0) return []
  try {
    return (JSON.parse(result.stdout).data?.messages || [])
      .filter((item) => item.sender?.id === principal && !item.deleted)
      .slice(0, 10)
      .map((item) => `${String(item.create_time || '').slice(5)} aven（私聊）: ${cleanText(item).slice(0, 200)}`)
  } catch {
    return []
  }
}

// aven 在 [startMs, endMs) 里私信自己机器人说的话（用户身份按机器人的 open_id 找那段私聊）：[{ id, at, atMs, text }]，最多 30 条。拉不到返回 []。
// 这是他「告诉 bot 怎么回」的原话（aven 11-23），对分时给打分模型；id 用来和发件簿里那张单的来源消息对上（单的 id 就是来源消息的 id）。
export const fetchBotDmLines = async ({ botOpenId, startMs, endMs, principal, run = runLarkCli }) => {
  if (!botOpenId) return []
  const args = ['im', '+chat-messages-list', '--user-id', botOpenId, '--start', new Date(startMs).toISOString(), '--end', new Date(endMs).toISOString(), '--order', 'asc', '--page-all', '--page-limit', '4', '--no-reactions', '--format', 'json']
  const result = await run(args, { identity: 'user' })
  if (result.code !== 0) return []
  try {
    return (JSON.parse(result.stdout).data?.messages || [])
      .filter((item) => item.sender?.id === principal && !item.deleted && item.message_id)
      .slice(0, 30)
      .map((item) => {
        const atMs = searchTimeMs(item.create_time)
        return { id: item.message_id, at: atMs ? new Date(atMs).toISOString() : '', atMs, text: cleanText(item).slice(0, 300) }
      })
  } catch {
    return []
  }
}
