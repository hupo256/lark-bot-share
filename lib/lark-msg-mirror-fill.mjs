/**
 * 缺哪条补哪条（aven 11-23，docs/plan/plan-context-2026-11-23.md A1）：接口名单里有、本机镜像里没有正文（或编辑过而本机是旧的）的那几条，
 * 一次批量取回渲染好的正文、写进镜像，不再为了几条把整路上下文回落 lark-cli。取上下文（lib/lark-context-fetch）和停机补拉
 *（lib/lark-msg-mirror-backfill）共用这一份。
 *
 * 先在进程里渲染（aven 11-23「热路径不起子进程」）：调用方手上已经有接口给的那条（列消息 / mget 的 item，带原始 body），文字 / 富文本 / 图片 / 文件
 * 按 lark-cli 的格式直接渲染（lib/lark-msg-render，11-23 对过 888 条全一致），不另调接口；渲染不了的（卡片、合并转发…）和没给 item 的，
 * 才起一次 `lark-cli im +messages-mget`（约 1–2 秒）。mget 取到话题里的消息时会把整个话题带在 thread_replies 里，一并写进镜像。
 * 11-23 线上第一条：PR-02736 话题首条本机有，但 bot 在它下面回了一句后接口把它的 update_time 改到了那一刻（建话题也算「更新」），
 * 被当成编辑过、旧了，两路各起一次 lark-cli 补同一条，各 1.9 秒。
 */

import { runLarkCli } from './lark-cli.mjs'
import { toEpochMs } from './lark-message.mjs'
import { mirrorRecordOfListed, recordMirrorListed } from './lark-msg-mirror.mjs'
import { renderMessageBody } from './lark-msg-render.mjs'

// 一次最多补这么多条：再多就不值得逐条补了（话题一页 50 条全缺 = 镜像上线前的老话题），整路回落一次列完。
export const FILL_MAX_IDS = 20

// 名单里这条要不要正文：系统消息（挑选时本来就丢）、已撤回的（不进上下文）不要。
export const needsMirrorBody = (item) => item?.msg_type !== 'system' && !item?.deleted
// 镜像里这条的正文还能不能用：没有 = null；编辑过而镜像那条比编辑早 = 旧的，当没有。lookup 见 lib/lark-msg-mirror mirrorLookup。
export const freshMirrorRecord = (lookup) => (item) => {
  const record = lookup(item.message_id, toEpochMs(item.create_time) || null)
  if (!record) return null
  if (item.updated && !record.recalled && toEpochMs(item.update_time) > (record.at ?? 0)) return null
  return record
}

// 批量取渲染好的消息（lark-cli mget，逗号分隔）。返回消息数组；调用失败 / 解析不了返回 null。
export const fetchRenderedMessages = async (ids = [], { run = runLarkCli } = {}) => {
  if (!ids.length) return []
  const result = await run(['im', '+messages-mget', '--message-ids', ids.join(','), '--no-reactions', '--format', 'json'])
  if (result.code !== 0) return null
  try {
    return JSON.parse(result.stdout).data?.messages || []
  } catch {
    return null
  }
}

// 接口的一条（开放平台列消息 / mget）+ 渲染好的正文 → lark-cli 拉回来的同一形状（镜像按它记）。话题里的：没有 root_id 的是首条（tpos -1），
// 有 root_id 的是回复（tpos 0；只用来分首条 / 回复）。纯函数。
export const listedOfApiItem = (item, content) => ({
  message_id: item.message_id,
  chat_id: item.chat_id || null,
  msg_type: item.msg_type,
  content,
  create_time: String(toEpochMs(item.create_time) || ''),
  deleted: Boolean(item.deleted),
  sender: { id: item.sender?.id || '', name: item.sender?.sender_name || '', sender_type: item.sender?.sender_type || '' },
  mentions: (item.mentions || []).map((m) => ({ id: m?.id || null, key: m?.key || null, name: m?.name || null })),
  parent_id: item.parent_id || null,
  root_id: item.root_id || null,
  thread_id: item.thread_id || null,
  ...(item.thread_id ? { thread_message_position: item.root_id ? '0' : '-1' } : {}),
})

/**
 * 把 ids 这几条的正文补进镜像。返回 Map<message_id, 镜像行>（只含补回来的；一条都没补回来是空 Map），Map 上 viaCli = 起 lark-cli 补的条数。
 * items：调用方手上的接口 item（有就先在进程里渲染）。force：同样的内容也重写一行，让记录时刻更新（编辑后内容没变的下次不再当旧的）。
 * 失败只返回空，不抛。
 */
export const fillMirrorBodies = async ({ ids = [], items = [], chatId, dir, now = Date.now(), fetchRendered = fetchRenderedMessages, log = console.warn } = {}) => {
  const want = [...new Set([...ids, ...items.map((item) => item?.message_id)].filter(Boolean))]
  const out = new Map()
  out.viaCli = 0
  if (!want.length || !dir) return out
  // 进程里能渲染的直接写进镜像
  const byId = new Map(items.filter((item) => item?.message_id).map((item) => [item.message_id, item]))
  const rendered = want.map((id) => byId.get(id)).filter(Boolean).flatMap((item) => {
    const content = renderMessageBody(item)
    return content == null ? [] : [listedOfApiItem(item, content)]
  })
  recordMirrorListed(rendered, { chatId, dir, now, force: true, log })
  for (const message of rendered) {
    const record = mirrorRecordOfListed(message, { chatId: message.chat_id || chatId, now })
    if (record) out.set(record.id, record)
  }
  const rest = want.filter((id) => !out.has(id))
  if (!rest.length) return out
  out.viaCli = rest.length
  let messages = null
  try {
    messages = await fetchRendered(rest)
  } catch (error) {
    log(`[lark-gateway] 补正文失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
  }
  if (!messages?.length) return out
  // mget 取到话题里的消息会把整个话题带在 thread_replies 里：拍平，顺带写进镜像；只有点名要的那几条强制重写（更新记录时刻），其余照常去重。
  const flat = messages.flatMap((m) => [m, ...(Array.isArray(m?.thread_replies) ? m.thread_replies.map((reply) => ({ ...reply, chat_id: reply.chat_id || m.chat_id, thread_id: reply.thread_id || m.thread_id || null })) : [])])
    .filter((m) => m?.message_id)
    .map(({ thread_replies: _replies, ...rest }) => rest)
  const wanted = new Set(rest)
  recordMirrorListed(flat.filter((m) => !wanted.has(m.message_id)), { chatId, dir, now, log })
  const hits = flat.filter((m) => wanted.has(m.message_id) && !out.has(m.message_id) && out.set(m.message_id, null))
  recordMirrorListed(hits, { chatId, dir, now, force: true, log })
  for (const message of hits) {
    const record = mirrorRecordOfListed(message, { chatId: message.chat_id || chatId, now })
    if (record) out.set(record.id, record)
    else out.delete(message.message_id)
  }
  return out
}
