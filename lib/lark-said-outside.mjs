/**
 * 他在 bot 不在的群里说的话（aven 12-09：「外部群很多要接活、bot 不在；今天国际化那个群 bot 就不在」）。
 * bot 在的群靠推送记 said（lib/lark-ingest observeForTwin）；bot 不在的群（外部群、没拉 bot 的内部群）没有推送，只能用他的身份搜他自己发的。
 * 挂在 @aven 搜索那一轮里（lib/lark-twin-watch），每 SAID_SCAN_MS 搜一次，同一份用户身份额度。
 *   · 搜「发送人 = 他、群聊」自游标往前多搜 10 分钟（索引延迟），观察账里已有的（推送记过的 = bot 在的群）去掉，分身代发的去掉，跳过的群去掉；
 *   · 剩下的批量 mget 一次补 parent_id / root_id / 毫秒时间（搜索结果没有），被回的那条再 mget 一次拿原文（读法要看他回的是谁、说了什么）；
 *   · 记成观察账的 said（source=search），交给亲口许诺那条路（lib/lark-said-promise-flow noteSaidPromise）：许了下文的登记在等、@ 人催开着的单的挂上被等的人。
 * 只按结构挑，不判话的意思；判交给读法任务（worker）。
 */
import { runLarkCli } from './lark-cli.mjs'
import { isTwinSent as defaultIsTwinSent } from './lark-outbox.mjs'
import { searchTimeMs } from './lark-twin-search.mjs'
import { isRateLimited } from './lark-user-call-budget.mjs'

export const SAID_SCAN_MS = 60_000
export const SAID_OVERLAP_MS = 10 * 60_000
const SAID_PAGE_LIMIT = 3

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z')
const clip = (text, max = 1500) => {
  const value = String(text || '').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

export const searchSaidSince = async ({ principal, startMs, run = runLarkCli }) => {
  const args = ['im', '+messages-search', '--sender', principal, '--chat-type', 'group', '--start', iso(startMs), '--page-size', '50', '--page-all', '--page-limit', String(SAID_PAGE_LIMIT), '--no-reactions', '--format', 'json']
  const result = await run(args, { identity: 'user' })
  if (result.code !== 0) return { ok: false, messages: [], limited: isRateLimited(result), reason: String(result.stderr || result.stdout || '').trim().slice(-200) }
  try {
    return { ok: true, messages: JSON.parse(result.stdout).data?.messages || [] }
  } catch (error) {
    return { ok: false, messages: [], reason: `解析失败：${error.message}` }
  }
}

// mget（他的身份）→ { id → item }。失败返回空 Map，限流照样报出来。
export const mgetMessages = async ({ ids = [], run = runLarkCli }) => {
  if (!ids.length) return { items: new Map(), limited: false }
  const result = await run(['api', 'GET', '/open-apis/im/v1/messages/mget', '--params', JSON.stringify({ message_ids: ids.slice(0, 50) }), '--format', 'json'], { identity: 'user' })
  if (result.code !== 0) return { items: new Map(), limited: isRateLimited(result) }
  try {
    const items = JSON.parse(result.stdout).data?.items || []
    return { items: new Map(items.filter((item) => item?.message_id).map((item) => [item.message_id, item])), limited: false }
  } catch {
    return { items: new Map(), limited: false }
  }
}

/** 搜索结果里该补记的（纯函数）：他发的、群里的、没删、观察账没有、不是分身代发、不在跳过的群。 */
export const saidCandidatesOf = ({ messages = [], principal, seen = new Set(), skipChatRe = null, isTwinSent = defaultIsTwinSent }) => messages.filter((message) =>
  message?.message_id && message.chat_id && !message.deleted && !seen.has(message.message_id)
  && ['group', 'topic'].includes(message.chat_type) && message.sender?.id === principal
  && !(skipChatRe && skipChatRe.test(message.chat_name || ''))
  && !isTwinSent({ chatId: message.chat_id, messageId: message.message_id, senderId: principal, text: String(message.content || ''), principal }))

/** 搜索结果 + mget 那条 → 观察账 said 一行（纯函数）。字段同推送那份（lib/lark-twin-ledger twinObservationOf），外加 chatName / source。 */
export const saidRecordOf = ({ message, item = null }) => {
  const atMs = Number(item?.create_time) > 0 ? Number(item.create_time) : searchTimeMs(message.create_time)
  if (!atMs) return null
  const root = item?.root_id || null
  return {
    at: new Date(atMs).toISOString(),
    kind: 'said',
    chatId: message.chat_id,
    messageId: message.message_id,
    sender: message.sender?.id || null,
    replyTo: item?.parent_id || null,
    thread: message.thread_id || item?.thread_id || null,
    ...(root ? { root } : {}),
    mentions: (message.mentions || []).filter((mention) => mention?.id).map((mention) => ({ id: mention.id, name: mention.name || null })),
    text: clip(message.content),
    chatName: message.chat_name || null,
    link: message.message_app_link || null,
    source: 'search',
  }
}

/** mget 的一条 → 消息镜像那种行（lib/lark-said-promise saidTargetOfMirror 读的形状）。 */
export const mirrorRowOfItem = (item) => (item ? {
  id: item.message_id,
  sid: item.sender?.id || null,
  st: item.sender?.sender_type || null,
  content: item.body?.content || '',
  ct: Number(item.create_time) || null,
  recalled: Boolean(item.deleted),
} : null)

/**
 * 一轮：搜 → 挑 → 补 → 返回 { ok, records, targets: Map<id, row>, limited?, reason? }。不写账、不建任务（调用方做）。
 */
export const collectSaidOutside = async ({ principal, startMs, seen = new Set(), skipChatRe = null, deps = {} }) => {
  const found = await (deps.search || searchSaidSince)({ principal, startMs })
  if (!found.ok) return { ok: false, records: [], targets: new Map(), limited: found.limited, reason: found.reason }
  const picked = saidCandidatesOf({ messages: found.messages, principal, seen, skipChatRe, isTwinSent: deps.isTwinSent || defaultIsTwinSent })
  if (!picked.length) return { ok: true, records: [], targets: new Map() }
  const mget = deps.mget || mgetMessages
  const own = await mget({ ids: picked.map((message) => message.message_id) })
  const records = picked.map((message) => saidRecordOf({ message, item: own.items.get(message.message_id) || null })).filter(Boolean)
  const targetIds = [...new Set(records.map((record) => record.replyTo || record.root).filter(Boolean))]
  const fetched = targetIds.length ? await mget({ ids: targetIds }) : { items: new Map() }
  const targets = new Map([...fetched.items].map(([id, item]) => [id, mirrorRowOfItem(item)]))
  return { ok: true, records, targets, limited: Boolean(own.limited || fetched.limited) }
}
