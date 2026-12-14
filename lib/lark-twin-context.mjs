/**
 * 分身旁观判断吃的材料（B4，aven 11-23，docs/plan/plan-context-2026-11-23.md 2.1 / 第 8 节）：和 bot 自己接 @ 时同一份——
 * 「它引用的那条 + 它所在那一串最近 20 条 + 我们最后一次说话之后的全部（上限 60）+ 话题短时从群里补」，规则只在
 * lib/lark-context-stream / lib/lark-context-fetch 一处，这里不另写挑选。分身这里「我们」= aven 本人和他的机器人。
 *   · bot 在的群（含听群）：读本机存档（名单问接口、正文读本机，同 bot），只读不写——覆盖记录是 gateway 一家写的（readOnlyMirror）；
 *   · bot 不在的群、私聊：只能用 aven 的身份拉，拉回来同样交给那套挑选（fetchConversationContext 的 lark-cli 那一路换成用户身份）。
 * 原来是用 aven 身份拉「之前 6 小时 + 之后」拍平成行（lib/lark-twin-shadow fetchChatWindow），对分那一步仍用它（要看之后发生了什么）。
 *
 * 取不到时分三种（只看结构：lark-cli 退出码、错误信封里的错误码），调用方据此记账（lib/lark-twin-shadow）：
 *   transient：断网 / 用户身份调用前探测不通 / 限流——不算一次失败，下一趟再试；
 *   permanent：aven 在这个会话里读不到（飞书 230002 / 230006 / 230013 / 230027：不在群、没权限）——直接记跳过，不白跑三次；
 *   其它：照旧算一次失败（三次后不再试）。
 *
 * 分身代答的「外场」（批 2 / 批 3，aven 11-28）也从这里取：别人私聊 aven、bot 不在的群里点名他——bot 读不到这个会话，
 * 入口（lib/lark-ingest）建单时的上下文包、发出前核「他回了没有」都只能用 aven 的身份读——
 *   · twinEventOf：接口原样的一条消息 → 入口吃的事件（私聊 p2p / 群 group，都不加假 @bot）；
 *   · userContextDeps：给 buildConversationBundle 的一组 deps（引用的那条 / 所在话题 / 最近的消息 / 附件 / 群名都用他的身份取，
 *     不读也不写本机镜像）；
 *   · listChatSince：这个会话某一刻之后的消息（毫秒级时间；lark-cli 的 +chat-messages-list 时间只到分钟，这里走原始接口）。
 * 判断在 worker 侧；这三个网关侧也用（代答 lib/lark-twin-takeover、出口）。
 */
import { fetchConversationContext } from './lark-context-fetch.mjs'
import { itemAt, quotedIdOf } from './lark-context-stream.mjs'
import { downloadAttachments, fetchRecentChatContext, fetchReferencedContext, fetchThreadContext, isChatMember, isTransientLarkError, LARK_DENIED_CODES, larkCallFailed, listChatMessages, runLarkCli } from './lark-cli.mjs'
import { normalizeMessage } from './lark-message.mjs'
import { renderMessageBody } from './lark-msg-render.mjs'
import { openApi as defaultOpenApi } from './lark-openapi.mjs'
import { RATE_LIMIT_CODES, cliErrorEnvelope } from './lark-user-call-budget.mjs'
import { fetchChatInfo } from './lark-twin-listen.mjs'
import { chatListMessageToEvent } from './lark-wake-catchup.mjs'

// aven 在这个会话里读不到（同 lib/lark-wake-catchup 认的权限类错误码）。
export const PERMANENT_CODES = LARK_DENIED_CODES

// 一次失败的 lark-cli 调用归哪类（纯函数）：transient / permanent / error。
export const failureKindOf = (result) => {
  const envelope = cliErrorEnvelope(result)
  const code = Number(envelope?.code)
  if (isTransientLarkError(result) || RATE_LIMIT_CODES.has(code) || envelope?.subtype === 'rate_limit') return 'transient'
  if (PERMANENT_CODES.has(code)) return 'permanent'
  return 'error'
}
// 几次失败合起来：有一次读不到就是读不到；全是瞬时的才算瞬时。
export const worstFailure = (kinds = []) => (kinds.includes('permanent') ? 'permanent' : kinds.length && kinds.every((kind) => kind === 'transient') ? 'transient' : 'error')

export const contextError = (message, kind) => Object.assign(new Error(message), { ...(kind === 'transient' ? { transient: true } : {}), ...(kind === 'permanent' ? { permanent: true } : {}) })

// 接口原样的一条消息（mget：body.content、parent_id / root_id / thread_id、毫秒时间）→ 和长连接事件同一个 msg（lib/lark-message normalizeMessage）。
// 正文按本机镜像同一个渲染（lib/lark-msg-render）：接口给的富文本没有语言那一层，直接交给 normalizeMessage 会读成空（11-24 对比时 post 全空）。
const eventOf = (item, { chatType }) => chatListMessageToEvent({ ...item, content: (item?.body ? renderMessageBody(item) : null) ?? item?.body?.content ?? item?.content }, { chatId: item?.chat_id, chatType })
export const askMsgOf = (item, { chatType = 'group' } = {}) => normalizeMessage(eventOf(item, { chatType }))
// 外场的一条原消息（fetchAskMessage 取回来的 item）→ 入口 ingestLarkEvent 吃的事件：@ 了谁照原样——不加假 @bot
//（bot 不在这个会话里；入口按 onBehalf + contextDeps 认这是替他接的，不靠 @）。
// 会话形态：mget 的返回里没有 chat_type（11-28 实测；列消息的返回里有），所以调用方按观察账给（chatType: 'p2p' | 'group'）；
// 消息自己带着的也认。两头都没有就返回 null，不猜——私聊猜成群，正文就不打码了。
const CHAT_TYPE_OF = { p2p: 'p2p', group: 'group', topic: 'group', topic_group: 'group' }
export const twinEventOf = (message, { chatType = null } = {}) => {
  const type = CHAT_TYPE_OF[chatType || message?.chat_type] || null
  return message?.message_id && type ? eventOf(message, { chatType: type }) : null
}

// 把一个 lark-cli 调用器固定成 aven 的身份（别的选项——下载附件要的 cwd——照传）。
export const asUser = (run = runLarkCli) => (args, options = {}) => run(args, { ...options, identity: 'user' })

// 用 aven 的身份读一个会话的三路（引用的那条 / 话题 / 最近的消息）：bot 不在的群、私聊都是它。不读也不写本机镜像（mirrorDir: null）。
const viaUserOf = (userRun) => ({
  mirrorDir: null,
  fetchReferencedContext: (id, options) => fetchReferencedContext(id, { ...options, run: userRun }),
  fetchThreadContext: (anchor, options) => fetchThreadContext(anchor, { ...options, run: userRun }),
  fetchRecentChatContext: (options) => fetchRecentChatContext({ ...options, list: (page) => listChatMessages({ ...page, run: userRun }) }),
})

// 群名（用他的身份读群信息，lib/lark-twin-listen fetchChatInfo）：一个群 6 小时问一次；读不到返回空串（项目号 / 称呼就按没有群名走）。
const CHAT_NAME_TTL_MS = 6 * 3_600_000
const chatNames = new Map()
const userChatName = async ({ chatId, run, now = Date.now() }) => {
  const cached = chatNames.get(chatId)
  if (cached && now - cached.at < CHAT_NAME_TTL_MS) return cached.name
  const info = await fetchChatInfo({ chatId, run })
  if (!info?.ok) return ''
  chatNames.set(chatId, { at: now, name: info.name || '' })
  return info.name || ''
}

/**
 * 外场代答建单时给 buildConversationBundle 的 deps（lib/lark-conversation-bundle、lib/lark-context-fetch 原样吃；私聊、bot 不在的群都用它）：
 * 引用的那条、所在话题、这个会话最近的消息、附件都用 aven 的身份取（和旁观判断读 bot 不在的群同一套，viaUserOf）；他本人在这里说的话
 * 算「我们说过的」（ownSenderIds，「我们最后一次说话起的全部」按它算）。resolveChatName 给入口查群名用（bot 的群列表里没有这个群）。
 * 和 bot 自己读一样：哪一路取不到就当空，不挡建单。run 可注入（单测）。
 */
export const userContextDeps = ({ config = {}, run = runLarkCli } = {}) => {
  const userRun = asUser(run)
  return {
    ...viaUserOf(userRun),
    ownSenderIds: [config?.notifyOpenId].filter(Boolean),
    downloadAttachments: (input) => downloadAttachments({ ...input, run: userRun }),
    resolveChatName: (chatId) => userChatName({ chatId, run }),
  }
}

// 这条 @ 本身：bot 在的群先进程内问（应用身份，不起子进程），不行再用 aven 的身份 mget。返回 { ok, item } / { ok:false, result }。
// 私聊（bot 不在）直接 fetchAskMessage({ messageId, run })：run 是 lark-cli 调用器（默认 runLarkCli），这里固定成他的身份。
export const fetchAskMessage = async ({ messageId, inBot = false, api = defaultOpenApi, run = runLarkCli, userRun = asUser(run) }) => {
  if (inBot && api?.enabled?.()) {
    try {
      const got = await api.mgetMessages([messageId])
      const item = got.items?.get(messageId)
      if (item) return { ok: true, item }
    } catch {
      // 进程内问不到：下面用 aven 的身份再问一次
    }
  }
  const result = await userRun(['api', 'GET', '/open-apis/im/v1/messages/mget', '--params', JSON.stringify({ message_ids: [messageId] }), '--format', 'json'])
  if (larkCallFailed(result)) return { ok: false, result }
  try {
    const item = (JSON.parse(result.stdout).data?.items || []).find((entry) => entry?.message_id === messageId)
    return item ? { ok: true, item } : { ok: false, result: { ...result, code: 1 } }
  } catch {
    return { ok: false, result: { ...result, code: 1 } }
  }
}

// 问一条消息所在的话题、接口答「这条没有话题」：是正常的空（引用回复了一条不在话题里的消息），不算这一路取失败。
// 有人引用回复 aven 主楼的一条：被引用的那条没有话题，整份上下文被判成「没拉全」、判了三次都失败。
const noThreadOf = (args, result) => args.includes('+threads-messages-list') && /thread ID not found/i.test(`${result?.stdout || ''}${result?.stderr || ''}`)

/**
 * 一条观察账记录的判断材料：{ msg, inBot, refCtx, threadCtx, recentCtx, stream }（形状同 fetchConversationContext）。
 * 取不到抛 contextError（transient / permanent 见文件头）。deps 可注入：isMember / openApi / run（lark-cli）/ fetchContext。
 */
export const fetchJudgeContext = async ({ record, config = {}, deps = {} }) => {
  const principal = config.notifyOpenId || null
  const chatType = record.source === 'p2p' || record.chatType === 'p2p' ? 'p2p' : 'group'
  const inBot = chatType !== 'p2p' && Boolean(await (deps.isMember || isChatMember)(record.chatId))
  const run = deps.run || runLarkCli
  const failures = []
  const userRun = async (args) => {
    const result = await run(args, { identity: 'user' })
    if (larkCallFailed(result) && !noThreadOf(args, result)) failures.push(failureKindOf(result))
    return result
  }
  const ask = await fetchAskMessage({ messageId: record.messageId, inBot, api: deps.openApi || defaultOpenApi, userRun })
  if (!ask.ok) {
    const kind = failureKindOf(ask.result)
    throw contextError(kind === 'permanent' ? 'aven 读不到这个会话（不在群 / 没权限）' : `这条消息取不到（${kind === 'transient' ? '网络 / 限流' : '接口出错'}）`, kind)
  }
  const asked = askMsgOf(ask.item, { chatType })
  if (!asked) throw contextError('这条消息读不懂', 'error')
  // 这条是话题的根（有 thread_id、没有 root_id：后来有人回在它下面开了话题）：它本身在主消息流里，按主消息流取「这条之前」——
  // aven 12-02：会话回在 Nora 连发的最后一条下面开了话题，判断把它当成话题里的消息，前面连发的几条没并进来、拆成了两张草稿。
  const msg = asked.threadId && (!asked.rootId || asked.rootId === asked.messageId) ? { ...asked, threadId: null } : asked
  const askSenderName = ask.item?.sender?.sender_name || ask.item?.sender?.name || null
  const own = { ownSenderIds: [principal].filter(Boolean), onlyBefore: true }
  const viaUser = viaUserOf(userRun)
  const ctx = await (deps.fetchContext || fetchConversationContext)({ msg, config, deps: inBot ? { ...own, readOnlyMirror: true, ...(deps.botDeps || {}) } : { ...own, ...viaUser } })
  // 用 aven 身份拉的那几路是「取不到就当空」的（bot 那边建任务不能被挡）；分身判断材料缺一路就不判，按结构归类后交调用方。
  if (failures.length) {
    const kind = worstFailure(failures)
    throw contextError(kind === 'permanent' ? 'aven 读不到这个会话（不在群 / 没权限）' : `上下文没拉全（${kind === 'transient' ? '网络 / 限流' : '接口出错'}）`, kind)
  }
  const images = await judgeImagesOf({ msg, refCtx: ctx.refCtx, download: deps.downloadImages || ((input) => downloadAttachments({ ...input, run: asUser(run) })) })
  return { msg, inBot, askSenderName, ...ctx, images }
}

// 这条和它引用的那条带的图，用 aven 的身份下到本地（有人私聊发一张群截图问进度：判断只看到「[图]」，
// 反问了需求号——图上就写着）。判断那趟 claude 开只读 Read 看图（lib/lark-claude-json readDirs）。
// 只下图片（文件不看）；下不到的跳过，不挡判断。返回本地路径数组，最多 JUDGE_IMAGE_MAX 张（这条的在前）。
export const JUDGE_IMAGE_MAX = 4
export const judgeImagesOf = async ({ msg, refCtx = null, download }) => {
  const sources = [
    { messageId: msg?.messageId, attachments: msg?.attachments || [] },
    { messageId: refCtx ? quotedIdOf(msg) : null, attachments: refCtx?.attachments || [] },
  ]
  const paths = []
  for (const { messageId, attachments } of sources) {
    const pics = attachments.filter((item) => item?.type === 'image' && item.imageKey)
    if (!messageId || !pics.length || paths.length >= JUDGE_IMAGE_MAX) continue
    try {
      const got = await download({ project: '_twin', messageId, attachments: pics.slice(0, JUDGE_IMAGE_MAX - paths.length) })
      paths.push(...got.map((item) => item?.localPath).filter(Boolean))
    } catch {
      // 图下不到：照旧只按文字判
    }
  }
  return paths
}

// ── 一个会话某一刻之后的消息（用 aven 的身份）──────────────────────

export const CHAT_LIST_PAGE = 50
export const CHAT_LIST_MAX_PAGES = 4
const rowOf = (item) => ({
  id: item.message_id,
  senderId: item.sender?.id || null,
  senderType: item.sender?.sender_type || null,
  atMs: Number(item.create_time),
  text: (item.body ? renderMessageBody(item) : null) ?? '',
  threadId: item.thread_id || null,
  replyTo: item.parent_id || null,
  rootId: item.root_id || null,
  msgType: item.msg_type || null,
})
/**
 * 这个会话里 sinceMs 之后（严格晚于）的消息，旧 → 新：[{ id, senderId, senderType, atMs, text, threadId, replyTo, rootId, msgType }]。私聊、群都能列。
 * 走原始接口 GET im/v1/messages（11-28 用 aven 的身份实测；lark-cli 的 +chat-messages-list 入参出参的时间都只到分钟，核「这条之后他回了没有」不够细）：
 *   · 不给 threadId：列会话的主消息流（container_id_type=chat）。start_time 只收秒（含这一秒），返回的 create_time 是毫秒，所以按秒列、再按毫秒筛。
 *     **话题里的回复不在这份列表里**（实测：一条话题回复，按它的时刻列主消息流是空的）——原消息在话题里就要给 threadId 另列一次；
 *   · 给了 threadId（omt_…）：列这个话题（container_id_type=thread）。话题容器不收时间范围，从新往旧翻到 sinceMs 为止。
 * senderType：user / app；text 是渲染后的正文（同本机镜像，结尾的分身标记原样在；卡片这类渲染不了的是空串）；撤回的不带。
 * sinceMs 来自观察账时注意：没补到毫秒的（record.exactAt 不为真，群里搜索来的都是）是那一分钟的开头，原消息自己也会在结果里，调用方按 id 剔。
 * 取不到抛 contextError（transient / permanent 同文件头）——「没取到」不能当成「之后没人说话」。翻满 maxPages 还没翻完也抛（宁可不发）。run 可注入（单测）。
 */
export const listChatSince = async ({ chatId, sinceMs, threadId = null, run = runLarkCli, maxPages = CHAT_LIST_MAX_PAGES }) => {
  if (!(threadId || chatId) || !Number.isFinite(sinceMs)) throw contextError('列消息缺会话 id / 起始时刻', 'error')
  const userRun = asUser(run)
  const base = threadId
    ? { container_id_type: 'thread', container_id: threadId, sort_type: 'ByCreateTimeDesc' }
    : { container_id_type: 'chat', container_id: chatId, start_time: String(Math.floor(sinceMs / 1000)), sort_type: 'ByCreateTimeAsc' }
  const rows = []
  let pageToken = null
  for (let page = 0; ; page += 1) {
    if (page >= maxPages) throw contextError(`这个会话之后的消息太多，翻了 ${maxPages} 页没翻完`, 'error')
    const result = await userRun(['api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify({ ...base, page_size: CHAT_LIST_PAGE, ...(pageToken ? { page_token: pageToken } : {}) }), '--format', 'json'])
    if (larkCallFailed(result)) {
      const kind = failureKindOf(result)
      throw contextError(kind === 'permanent' ? 'aven 读不到这个会话（不在 / 没权限）' : `这个会话的消息没列到（${kind === 'transient' ? '网络 / 限流' : '接口出错'}）`, kind)
    }
    let data
    try {
      data = JSON.parse(result.stdout).data || {}
    } catch {
      throw contextError('消息列回来读不懂', 'error')
    }
    const items = (data.items || []).filter((item) => item?.message_id)
    rows.push(...items.filter((item) => !item.deleted && Number(item.create_time) > sinceMs).map(rowOf))
    // 话题从新往旧翻：这一页里已经有不晚于 sinceMs 的，更早的不用再翻。
    const reachedSince = Boolean(threadId) && items.some((item) => !(Number(item.create_time) > sinceMs))
    if (reachedSince || !data.has_more || !data.page_token) break
    pageToken = data.page_token
  }
  return rows.sort((a, b) => a.atMs - b.atMs)
}

// ── 材料 → 判断提示用的行（lib/lark-twin-prompts shadowLine：{ at, who, text }）────────────────

const atOf = (item) => (Number.isFinite(item?.at) ? new Date(item.at).toISOString() : (() => {
  const raw = String(item?.createTime || item?.time || '')
  if (/^\d{10,13}$/.test(raw)) return new Date(Number(raw.length === 10 ? `${raw}000` : raw)).toISOString()
  return /^\d{4}-\d{2}-\d{2}/.test(raw) ? `${raw.slice(0, 10)}T${raw.slice(11, 16)}` : ''
})())
// 谁说的：aven 本人标 aven；我们的机器人标出来（免得把它的话当成 aven 的）；分身用他的账号代发的（上下文读的时候按 lib/lark-outbox isTwinSent
// 标了 origin=twin，lib/lark-context-fetch）也标出来、不算他本人说的；别人用名字。
export const TWIN_WHO = 'aven 的分身（用他的账号代发，不是他本人说的）'
export const whoOf = (item, { principal }) => {
  if (item?.ownBot) return `${String(item.sender || 'Aven.bot').replace(/（bot，我们自己）$/, '')}（aven 自己的机器人，替他干活）`
  if (item?.origin === 'twin') return TWIN_WHO
  if (principal && item?.senderOpenId === principal) return 'aven'
  return item?.sender || '?'
}
// 给模型看的正文：镜像渲染出来的图片占位 / html 标签收成文字（同 lib/lark-twin-shadow 对分那边的写法），只是排版。
export const plainText = (text) => String(text || '').replace(/!\[Image\]\([^)]*\)|\[Image:\s*[^\]]*\]/g, '[图]').replace(/<file\b[^>]*\/>/g, '[文件]').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
export const lineOf = (item, { principal }) => ({ id: item?.messageId || null, at: atOf(item), who: whoOf(item, { principal }), senderId: item?.senderOpenId || (item?.ownBot ? 'own-bot' : null), text: plainText(item?.text) })

// 判断提示的几块（纯函数）：引用的那条、这一串（话题 / 群 / 私聊）、话题太短从群里补的几条；burst 用这一串（旧 → 新，含本条）。
// fallbackName：观察账和接口都没给发送人名字时用的（人员画像里的名字）。
export const judgeMaterialOf = ({ ctx, record, principal, fallbackName = null }) => {
  const line = (item) => lineOf(item, { principal })
  const inThread = ctx.stream?.kind === 'thread'
  const streamItems = (inThread ? ctx.threadCtx : ctx.recentCtx) || []
  const ask = { id: record.messageId, at: ctx.msg?.createTimeMs ? new Date(ctx.msg.createTimeMs).toISOString() : record.at, who: record.senderName || ctx.askSenderName || fallbackName || '?', senderId: ctx.msg?.senderOpenId || record.sender || null, text: plainText(ctx.msg?.text ?? record.text ?? '') }
  // 引用的那条是同一个人紧挨着发的（这一串最后一条不晚于它）：它也是连发的一条，补进 stream 给 burst 看（对方私聊先转发会话记录、
  // 半秒后引用它问；这一串拉的时候引用的那条被去重掉了，前一条没并进后一条、又单独判了一次）。提示里它照旧只在「引用的那条」一块。
  const quotedId = quotedIdOf(ctx.msg)
  const tailAt = itemAt(streamItems.at(-1))
  const quotedTail = ctx.refCtx && quotedId && ask.senderId && ctx.refCtx.senderOpenId === ask.senderId && !streamItems.some((item) => item.messageId === quotedId) && !(tailAt > (itemAt(ctx.refCtx) ?? -Infinity))
    ? [lineOf({ ...ctx.refCtx, messageId: quotedId }, { principal })]
    : []
  return {
    quoted: ctx.refCtx ? [{ at: atOf(ctx.refCtx), who: whoOf({ ...ctx.refCtx, ownBot: false }, { principal }), text: [plainText(ctx.refCtx.text), ...(ctx.refCtx.attachments?.length ? [`（附 ${ctx.refCtx.attachments.length} 个图片 / 文件）`] : [])].filter(Boolean).join(' ') }] : [],
    before: streamItems.map(line),
    fill: inThread ? (ctx.recentCtx || []).map(line) : [],
    streamKind: inThread ? 'thread' : 'main',
    omitted: ctx.stream?.omitted || 0,
    ask,
    stream: [...streamItems.map(line), ...quotedTail, ask],
    images: ctx.images || [],
  }
}
