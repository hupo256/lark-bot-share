/**
 * 分身用 aven 的身份搜群消息的两件小工具（12-04 从 lib/lark-twin-watch、lib/lark-twin-followup 挪来，资料包 lib/lark-twin-pack-feed 也用，免得互相 import 成环）。
 *   · searchTimeMs：搜索结果的 create_time（本机时区的「2026-12-04 14:21」，只到分钟）→ 毫秒；
 *   · searchChatsSince：按群搜那几个群里人发的话（只读）；
 *   · fetchExactCreateTimes：批量 mget 补毫秒级 create_time（私聊轮询记观察账时、日报算「第一句多快」时用，12-06 从 lib/lark-twin-dm 挪来）。
 */
import { runLarkCli } from './lark-cli.mjs'
import { isRateLimited } from './lark-user-call-budget.mjs'

export const searchTimeMs = (value) => {
  const text = String(value || '')
  const parsed = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(text) ? Date.parse(text.replace(' ', 'T')) : Date.parse(text)
  return Number.isFinite(parsed) ? parsed : null
}

// 按群搜那几个群里人发的话（他的身份、只读）。返回 { ok, messages, limited?, reason? }。
// pageLimit：最多翻几页（每页 50 条）；值班窗口刚打开时要补拉 10:00 以来的，lib/lark-duty-watch 给得大一些。
// senderType：默认只搜人说的（外部群追问那一路）；传 null 不限（资料包）。
export const searchChatsSince = async ({ chatIds = [], startMs, pageLimit = 2, senderType = 'user', run = runLarkCli }) => {
  if (!chatIds.length) return { ok: true, messages: [] }
  const args = ['im', '+messages-search', '--chat-id', chatIds.join(','), ...(senderType ? ['--sender-type', senderType] : []), '--start', new Date(startMs).toISOString().replace(/\.\d+Z$/, 'Z'), '--page-size', '50', '--page-all', '--page-limit', String(pageLimit), '--no-reactions', '--format', 'json']
  const result = await run(args, { identity: 'user' })
  if (result.code !== 0) return { ok: false, messages: [], limited: isRateLimited(result), reason: String(result.stderr || result.stdout || '').trim().slice(-200) }
  try {
    return { ok: true, messages: JSON.parse(result.stdout).data?.messages || [] }
  } catch (error) {
    return { ok: false, messages: [], reason: `解析失败：${error.message}` }
  }
}

// 搜索结果的时间只到分钟：新记的几条批量 mget 一次拿毫秒级 create_time（{ id → ms }）。失败返回空 Map（用分钟级的），限流照样报出来。
export const fetchExactCreateTimes = async ({ ids = [], run = runLarkCli }) => {
  if (!ids.length) return { times: new Map(), limited: false }
  const result = await run(['api', 'GET', '/open-apis/im/v1/messages/mget', '--params', JSON.stringify({ message_ids: ids.slice(0, 50) }), '--format', 'json'], { identity: 'user' })
  if (result.code !== 0) return { times: new Map(), limited: isRateLimited(result) }
  try {
    const items = JSON.parse(result.stdout).data?.items || []
    return { times: new Map(items.filter((item) => item?.message_id && Number(item.create_time) > 0).map((item) => [item.message_id, Number(item.create_time)])), limited: false }
  } catch {
    return { times: new Map(), limited: false }
  }
}
