/**
 * 补拉老话题里的回复（aven 11-18，PR-02418）：开盖 / 重启补拉按时间段列群消息，只返回这段时间里新发的主消息，
 * 话题回复跟着主消息一起展开（flattenThreadReplies）。主消息早于窗口的话题，里面的新回复永远列不到——
 * Toby.c 11-18 04:45 在 11-17 的对接话题里 @bot 回了 biz_type 23，那晚长连接一直断断续续、推送丢了，
 * 06:57 开盖补拉 24 个会话补送 0 条，这条直到 aven 看截图才发现。
 * 做法：bot 最近有任务的话题（任务 threadRootId 是 omt_ 的）记进「上次活着」状态文件（留 THREAD_KEEP_MS、最多 THREAD_MAX 个），
 * 补拉时每个话题按话题列一遍，只送窗口内的回复；去重靠 store.has 和同一轮里已送过的 id。
 */

import { formatLarkCliError, isTransientLarkError, larkCallFailed, runLarkCli } from './lark-cli.mjs'
import { toEpochMs } from './lark-message.mjs'

export const THREAD_KEEP_MS = 3 * 24 * 3600_000
export const THREAD_MAX = 30

// 合并要补拉的话题：原有的 + 任务库里群任务的话题（omt_ 话题 id，按 updatedAt / createdAt），去掉 keepMs 以前的，按最近排序留 max 个。
// 形状 { [omt_ 话题 id]: { chatId 话题所在群, at 最近见到的 ISO 时刻 } }。纯函数。
export const mergeCatchupThreads = ({ previous = {}, tasks = [], now = Date.now(), keepMs = THREAD_KEEP_MS, max = THREAD_MAX }) => {
  const seen = new Map(Object.entries(previous || {}).map(([id, entry]) => [id, { chatId: entry?.chatId, at: Date.parse(entry?.at || '') || 0 }]))
  for (const task of tasks) {
    if (task?.chatType === 'p2p' || !String(task?.chatId || '').startsWith('oc_')) continue
    const at = Date.parse(task.updatedAt || task.createdAt || '') || 0
    // 任务自己的话题 + bug 单发到群里的待确认话题（bug 单没有 threadRootId，aven 11-25 BUG-8382）
    for (const threadId of [task.threadRootId, task.bugConfirmThreadId].map((id) => String(id || ''))) {
      if (threadId.startsWith('omt_') && at > (seen.get(threadId)?.at || 0)) seen.set(threadId, { chatId: task.chatId, at })
    }
  }
  return Object.fromEntries([...seen.entries()]
    .filter(([id, entry]) => id.startsWith('omt_') && String(entry.chatId || '').startsWith('oc_') && entry.at && now - entry.at <= keepMs)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, max)
    .map(([id, entry]) => [id, { chatId: entry.chatId, at: new Date(entry.at).toISOString() }]))
}

// 按话题列消息（正序，第一页第一条是话题主消息）；与 listChatMessages 同形。
export const listThreadMessages = async ({ threadId, pageToken, pageSize = 50, run = runLarkCli }) => {
  const args = ['im', '+threads-messages-list', '--as', 'bot', '--thread', threadId, '--order', 'asc', '--page-size', String(pageSize), '--no-reactions', '--format', 'json']
  if (pageToken) args.push('--page-token', pageToken)
  const result = await run(args)
  if (larkCallFailed(result)) return { ok: false, messages: [], hasMore: false, pageToken: null, reason: formatLarkCliError(result), transient: isTransientLarkError(result) }
  try {
    const data = JSON.parse(result.stdout).data || {}
    return { ok: true, messages: data.messages || data.items || [], hasMore: Boolean(data.has_more), pageToken: data.page_token || null }
  } catch (error) {
    return { ok: false, messages: [], hasMore: false, pageToken: null, reason: `解析失败：${error.message}`, transient: false }
  }
}

// 话题里窗口内（create_time ≥ sinceMs）的回复：主消息本身不算；补上 root_id / parent_id 指回主消息（按话题列出来的不带这两个），
// 与 flattenThreadReplies 同一口径。rootId 取第一页第一条。纯函数。
export const threadRepliesInWindow = ({ messages = [], rootId, threadId, sinceMs }) => messages
  .filter((message) => message?.message_id && message.message_id !== rootId && toEpochMs(message.create_time) >= sinceMs)
  .map((message) => ({
    ...message,
    root_id: message.root_id || rootId,
    parent_id: message.parent_id || rootId,
    thread_id: message.thread_id || threadId,
  }))
