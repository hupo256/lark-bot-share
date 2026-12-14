/**
 * 迟到的消息先看一眼原话题：已经有人回过就不再回（aven 11-18，PR-02418）。
 *
 * 事故：Toby.c 11-18 04:45 在对接话题里 @bot 回「biz_type: 23」，那会儿长连接断着、推送没送到；08:34 aven 在会话里用 bot 身份
 * 回了「收到，已改好」（不经过 bot 的任务库）。11:50 飞书按事件重推节奏（15 秒 / 5 分 / 1 小时 / 6 小时）把这条又推了过来，
 * 摄入层只按任务库去重（store.has），认成新消息：11:51 回「收到」、11:54 又回一段结论，话题里一句话答了三遍。
 * 开盖 / 重启补拉送进来的消息同理——补拉也只靠 store.has，会话里手动回过、负责人本人回过的都看不见。
 *
 * 做法：发出时间离现在超过 LATE_DELIVERY_MS 的（实时推送几秒内就到，超过这个数只可能是重推 / 补拉），在要处理之前
 * 重新取一次这条消息（拿到它现在所在的话题，bot 回复时才建出来的话题也算；已撤回的直接不处理），按话题倒序列到这条为止，
 * 中间有本 bot 或负责人说过话 = 已经有人接了，不再处理。查不到（接口失败）就照常处理：宁可多回一次，也不丢人家的话。
 */

import { formatLarkCliError, larkCallFailed, runLarkCli } from './lark-cli.mjs'

export const LATE_DELIVERY_MS = 2 * 60_000
const MAX_THREAD_PAGES = 4

export const isLateDelivery = ({ msg, now = Date.now(), lateMs = LATE_DELIVERY_MS }) =>
  Boolean(msg?.createTimeMs) && now - msg.createTimeMs > lateMs

// 话题消息新的在前：走到 messageId 之前遇到的第一条本 bot / 负责人的话。走完都没遇到这条（列表没翻到）也照样算——
// 列出来的都是比它晚的。纯函数。
export const laterAnswer = ({ newestFirst = [], messageId, botIds = [], isPrincipalId = () => false }) => {
  const bots = new Set(botIds.filter(Boolean))
  for (const message of newestFirst) {
    if (message?.message_id === messageId) return null
    if (message?.deleted) continue
    const type = message?.sender?.sender_type
    const id = message?.sender?.id
    if (type === 'app' && (bots.has(id) || bots.has(message?.sender?.open_bot_id))) return message
    if (type === 'user' && isPrincipalId(id)) return message
  }
  return null
}

const parseData = (result) => {
  try {
    return JSON.parse(result.stdout).data || {}
  } catch {
    return null
  }
}

/**
 * 迟到消息是否已经有人接了。返回 { late, skip, reason }：skip=true 时调用方不处理这条。
 * run 可注入（单测）。
 */
export const checkLateDelivery = async ({ msg, config, now = Date.now(), lateMs = LATE_DELIVERY_MS, isPrincipalId = () => false, run = runLarkCli }) => {
  if (!isLateDelivery({ msg, now, lateMs })) return { late: false, skip: false }
  const mget = await run(['im', '+messages-mget', '--as', 'bot', '--message-ids', msg.messageId, '--no-reactions', '--format', 'json'])
  if (larkCallFailed(mget)) return { late: true, skip: false, reason: `重新取消息失败，照常处理：${formatLarkCliError(mget).slice(0, 120)}` }
  const fresh = (parseData(mget)?.messages || []).find((item) => item?.message_id === msg.messageId)
  if (fresh?.deleted) return { late: true, skip: true, reason: '消息已撤回' }
  const threadId = fresh?.thread_id || msg.threadId
  if (!threadId) return { late: true, skip: false, reason: '不在话题里、没人回过' }
  const newestFirst = []
  let pageToken = null
  for (let page = 0; page < MAX_THREAD_PAGES; page += 1) {
    const args = ['im', '+threads-messages-list', '--as', 'bot', '--thread', threadId, '--order', 'desc', '--page-size', '50', '--no-reactions', '--format', 'json']
    if (pageToken) args.push('--page-token', pageToken)
    const result = await run(args)
    if (larkCallFailed(result)) return { late: true, skip: false, reason: `列话题失败，照常处理：${formatLarkCliError(result).slice(0, 120)}` }
    const data = parseData(result)
    if (!data) return { late: true, skip: false, reason: '列话题解析失败，照常处理' }
    newestFirst.push(...(data.messages || data.items || []))
    if (newestFirst.some((item) => item?.message_id === msg.messageId) || !data.has_more || !data.page_token) break
    pageToken = data.page_token
  }
  const answer = laterAnswer({ newestFirst, messageId: msg.messageId, botIds: [config?.botAppId, config?.botOpenId], isPrincipalId })
  if (!answer) return { late: true, skip: false, reason: '话题里之后没有 bot / 负责人的话' }
  const who = answer.sender?.sender_type === 'app' ? 'bot ' : '负责人'
  return { late: true, skip: true, reason: `${who}已在话题里回过（${answer.message_id}${answer.create_time ? ` ${answer.create_time}` : ''}）` }
}
