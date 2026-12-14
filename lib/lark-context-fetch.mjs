/**
 * 取一条 @bot 的上下文（被引用 / 话题 / 群里之前的消息），三路同时取（aven 11-21 快准省第 1 步：原来三路串行、每路一个 lark-cli 子进程，
 * 光这三路就 5–15 秒，ingest 中位 20 秒）。只换取法，不改挑选口径：拼出来的消息和 lark-cli 拉回来的同一形状，交给同一套
 * pickThreadContext / pickRecentContext。
 *
 * 每一路的取法（aven 11-23，docs/plan/plan-context-2026-11-23.md A1「读得快」）：
 *   1. 名单问接口：「有哪些消息」当场用进程内列消息 / mget 问（lib/lark-openapi，约 0.5 秒，带发送人名字、撤回、编辑、话题归属）——这份名单是全的，
 *      所以不再另查「这段时间长连接在不在线」。原来多这一道闸：bot 一天重启十几次、每次十几秒空档，时间窗一跨过空档整路就回 lark-cli
 *     （11-23 实测 11 条里话题那路 9 条这样回落）；而空档里真有消息的话，名单里有它、镜像里没它的正文，下面第 2 步本来就拦得住。
 *   2. 正文读本机：按 id 到本地消息镜像（lib/lark-msg-mirror，长连接里 lark-cli 渲染好的；bot 自己的话发送时写进去）找；
 *      缺的（镜像上线前、停机那十几秒、负责人在会话里用 bot 身份手发的、别家机器人的）或编辑过而镜像是旧的，缺哪条补哪条
 *     （lib/lark-msg-mirror-fill，一次批量取回、写进镜像）；缺得太多（> FILL_MAX_IDS）或补不回来，这一路才回落 lark-cli。
 *   3. 名单限时 LIST_DEADLINE_MS：超时的那一路只凭本机镜像拼（lib/lark-context-local），要覆盖记录（lib/lark-msg-mirror-coverage）
 *      说这段镜像是全的、每条都认得清才用；不然回落 lark-cli。覆盖记录现在只管这一处。
 *   4. 回落 lark-cli 就是原来的调用（输出一模一样），拉回来的补进镜像、记一段 patch。名单 + 正文都对上的读也记一段 patch（接口核实过这段是全的）。
 *   · 列到已撤回的：上下文里不带它，镜像里那条正文抹掉、留标记。
 * timing 每路记 { ms, src, filled?, listTimeout? }：src = mirror（名单接口 + 正文本机）/ local（名单超时，只凭本机）/ api（回落 lark-cli）/ none。
 *
 * 读哪些（aven 11-23，方案 2.1，A2；规则在 lib/lark-context-stream，这里只管取）：
 *   · refCtx：本条真点了「回复」的那条才取；在话题里直接说话不算引用，话题第一条不单取。
 *   · 本条所在的那一串——在话题里是这个话题（threadCtx），不在是群主消息流（recentCtx）：最近 20 条 + 我们最后一次说话起的全部，上限 60 条。
 *     「我们说没说过话、在哪」先看本机镜像（lastOwnAt），说过才往回多翻名单去找那句。
 *   · 在话题里而话题不满 20 条：recentCtx 装群主消息流里的几条（补满 20）——本条之前几小时内的 + 话题开头之前几小时内的
 *    （几小时 = config.recentContextHours，aven 11-02）；话题够 20 条就不带群里的。
 *   返回里的 stream 记这一串是哪种、各带了多少、没带多少。
 *   deps.readOnlyMirror：只读本机镜像、不往里写（不补正文、不记覆盖、不标撤回）——别的进程（worker 里的分身旁观）读的时候用：
 *     覆盖记录是 gateway 一家写的（各进程有自己的缓存，别的进程写会把它的新记录盖掉）。缺正文的那一路照旧回落 lark-cli。
 *   deps.onlyBefore：话题那一串也只要本条之前的（bot 接 @ 时读的就是那一刻，后面没有消息；分身旁观晚一点才判、回放隔几小时判，
 *     话题里本条之后的话——尤其 aven 后来的回应——不能当成判断时已经有的）。bot 自己读时不传，行为不变。
 *   deps.ownSenderIds：另认的「我们」（分身旁观用同一套读法，aven 本人说的也算「我们说过话」，lib/lark-twin-context；bot 自己读时不传，行为不变）。
 */

import { fetchRecentChatContext, fetchReferencedContext, fetchThreadContext } from './lark-cli.mjs'
import { parseFetchedMessage, pickRecentContext, pickThreadContext } from './lark-chat-context.mjs'
import { lastOwnAt, localRecent, localRef, localThread, namesOf } from './lark-context-local.mjs'
import { RECENT_CONTEXT_HOURS } from './lark-chat-context.mjs'
import { STREAM_RECENT, fillFromGroup, itemAt, markOwnSenders, markTwinLines, quotedIdOf, selectStream, streamEnough } from './lark-context-stream.mjs'
import { isTwinSent, ownSentLookup } from './lark-outbox.mjs'
import { toEpochMs } from './lark-message.mjs'
import { markMirrorRecalled, mirrorDir, mirrorLookup, readMirrorChat, recordMirrorListed } from './lark-msg-mirror.mjs'
import { chatPatchKey, isMirrorCovered, noteMirrorPatch, threadPatchKey } from './lark-msg-mirror-coverage.mjs'
import { FILL_MAX_IDS, fillMirrorBodies, freshMirrorRecord, needsMirrorBody } from './lark-msg-mirror-fill.mjs'
import { openApi as defaultOpenApi } from './lark-openapi.mjs'

export const RECENT_LOOKBACK_MS = 7 * 24 * 3600_000
export const RECENT_MAX_PAGES = 4
export const THREAD_PAGE = 50
export const THREAD_MAX_PAGES = 3
// 候选上限：名单最多翻这么多页，挑出来的候选不会比它多；默认带哪些由 selectStream 再截。
const RECENT_CANDIDATES = RECENT_MAX_PAGES * 50
const THREAD_CANDIDATES = THREAD_MAX_PAGES * THREAD_PAGE
// 名单接口（进程内列消息 / mget）一次调用等多久：平时约 0.5 秒；超过这个数那一路改成只凭本机读。
export const LIST_DEADLINE_MS = Number(process.env.LARK_CONTEXT_LIST_DEADLINE_MS || 1500)
const TIMED_OUT = Symbol('list-timeout')
const withDeadline = (promise, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => resolve(TIMED_OUT), ms)
  promise.then((value) => { clearTimeout(timer); resolve(value) }, (error) => { clearTimeout(timer); reject(error) })
})
// 进程内接口的一条（结构、名字、撤回）+ 镜像里的正文 → lark-cli 拉回来的同一形状。
const shapeOf = (item, record) => ({
  message_id: item.message_id,
  msg_type: item.msg_type,
  content: item.deleted || record?.recalled ? '' : record?.content ?? '',
  create_time: String(toEpochMs(item.create_time) || ''),
  deleted: Boolean(item.deleted),
  sender: { id: item.sender?.id || '', name: item.sender?.sender_name || '', sender_type: item.sender?.sender_type || '' },
  mentions: Array.isArray(item.mentions) ? item.mentions : record?.mentions || [],
  thread_id: item.thread_id || null,
  root_id: item.root_id || null,
  parent_id: item.parent_id || null,
})

/**
 * 默认上下文：名单问接口 + 正文读本机（缺的补），名单超时只凭本机，都不行的那一路回落 lark-cli。
 * 返回 { refCtx, threadCtx, recentCtx, stream, timing }。任何一路失败退成空，绝不挡建任务。
 */
export const fetchConversationContext = async ({ msg, config, deps = {} }) => {
  const started = Date.now()
  const now = deps.now?.() ?? Date.now()
  const botOpenIds = [config?.botOpenId, config?.botAppId].filter(Boolean)
  const dir = deps.mirrorDir !== undefined ? deps.mirrorDir : mirrorDir()
  const api = deps.openApi || defaultOpenApi
  const fetchRef = deps.fetchReferencedContext || fetchReferencedContext
  const fetchThread = deps.fetchThreadContext || fetchThreadContext
  const fetchRecent = deps.fetchRecentChatContext || fetchRecentChatContext
  const fill = deps.readOnlyMirror === true ? async () => new Map() : deps.fillMirrorBodies || fillMirrorBodies
  const listDeadlineMs = deps.listDeadlineMs ?? LIST_DEADLINE_MS
  const ownSenderIds = Array.isArray(deps.ownSenderIds) ? deps.ownSenderIds.filter(Boolean) : []
  const readOnly = deps.readOnlyMirror === true
  // 另认的「我们」标上、（要的话）本条之后的去掉：话题那一串的三条取法都过这一处。
  const cutAt = deps.onlyBefore === true && msg.createTimeMs ? msg.createTimeMs : null
  const finishThread = (items) => markOwnSenders(cutAt ? items.filter((item) => !(itemAt(item) >= cutAt)) : items, ownSenderIds)
  const safe = async (run, fallback) => {
    try {
      return await run()
    } catch (error) {
      console.warn(`[lark-gateway] ${msg.messageId} 上下文拉取失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
      return fallback
    }
  }
  const mirrorOn = Boolean(dir && msg.chatId && api?.enabled?.())
  const timing = { mirror: dir ? (mirrorOn ? 'on' : 'no-api') : 'off' }
  const record = (messages) => dir && !readOnly && recordMirrorListed(messages, { chatId: msg.chatId, dir, now })
  const lookup = mirrorOn ? mirrorLookup({ chatId: msg.chatId, dir, now }) : null
  const fresh = mirrorOn ? freshMirrorRecord(lookup) : null
  const covered = (key, from, to) => isMirrorCovered({ dir, key, from, to, now })
  const patch = (key, from, to) => dir && !readOnly && Number.isFinite(from) && noteMirrorPatch({ dir, key, from, to, now })
  // 接口核实过这段是全的（名单 + 正文都对上）：没记过才记，免得每条消息都写一次覆盖记录。
  const verified = (key, from, to) => Number.isFinite(from) && to > from && !covered(key, from, to) && patch(key, from, to)
  const listed = (args) => withDeadline(api.listMessages(args), listDeadlineMs)
  // 名单里的一批消息配上正文：本机有的直接用，缺的 / 旧的一次补回来；缺太多或补不回来返回 null（这一路回落）。撤回的同步抹掉镜像正文。
  // 同一条两路都要补（话题首条既在话题里也在群主消息流里）：只补一次，两路等同一个结果。
  const filling = new Map()
  let viaCli = 0
  const fillOnce = async (missing) => {
    const todo = missing.filter((item) => !filling.has(item.message_id))
    if (todo.length) {
      const batch = fill({ items: todo, chatId: msg.chatId, dir, now }).then((got) => (viaCli += got.viaCli || 0, got), () => new Map())
      for (const item of todo) filling.set(item.message_id, batch.then((got) => got.get(item.message_id) || null))
    }
    const records = await Promise.all(missing.map((item) => filling.get(item.message_id)))
    return new Map(missing.map((item, index) => [item.message_id, records[index]]).filter(([, record]) => record))
  }
  const withBodies = async (items) => {
    const missing = items.filter((item) => needsMirrorBody(item) && !fresh(item))
    if (missing.length > FILL_MAX_IDS) return null
    const filled = missing.length ? await fillOnce(missing) : new Map()
    if (missing.some((item) => !filled.has(item.message_id))) return null
    const shaped = items.map((item) => {
      const found = filled.get(item.message_id) || fresh(item)
      if (item.deleted && found && !found.recalled && !readOnly) markMirrorRecalled({ chatId: msg.chatId, messageId: item.message_id, ct: found.ct, dir, now })
      return shapeOf(item, found)
    })
    return { shaped, filled: missing.length }
  }
  // 本机镜像里这个会话的行（读一次）：找「我们最后一次说话」、名单超时只凭本机读，都用它。
  let localRows = null
  const local = () => {
    localRows ||= dir && msg.chatId ? readMirrorChat({ chatId: msg.chatId, beforeMs: now + 1, dir }) : []
    return { rows: localRows, names: namesOf(localRows), botId: config?.botAppId || config?.botOpenId || '' }
  }
  // 一路：名单接口 + 本机正文（返回 undefined = 答不了；TIMED_OUT = 名单超时 → 只凭本机试一次），再不行回落 lark-cli；记下走的哪条、花了多久
  //（同一路取了两次——话题短、回头去群里补前因——耗时累加）。
  // 同一路可能取两次（话题短、回头去群里补，两次还可能并发）：ms 记这一路从第一次开始到最后一次结束的墙钟跨度，不累加——单路不会比整条长。
  const spans = {}
  const piece = async (name, fromList, fromLocal, viaCli, fallback) => {
    const t0 = Date.now()
    spans[name] = Math.min(spans[name] ?? t0, t0)
    let got = mirrorOn ? await safe(fromList, undefined) : undefined
    let src = 'mirror'
    const listTimeout = got === TIMED_OUT
    if (listTimeout) {
      const value = await safe(fromLocal, null)
      got = value == null ? undefined : { value }
      src = 'local'
    }
    const out = got !== undefined ? got.value : await safe(viaCli, fallback)
    const filled = (timing[name]?.filled || 0) + (got?.filled || 0)
    timing[name] = { ms: Date.now() - spans[name], src: got !== undefined ? src : 'api', ...(filled ? { filled } : {}), ...(listTimeout || timing[name]?.listTimeout ? { listTimeout: true } : {}) }
    return out
  }

  // 本条真引用的那条（点了「回复」的）。在话题里直接说话不算：话题第一条不单取。
  const quotedId = quotedIdOf(msg)
  const excludes = [msg.messageId, quotedId].filter(Boolean)
  // 被引用的那条在接口里的样子（话题那路也要它：本条自己不带 thread_id 时，那条在哪个话题只有接口知道）。只问一次。
  const refInfo = quotedId && mirrorOn
    ? withDeadline(api.mgetMessages([quotedId]), listDeadlineMs).then((got) => (got === TIMED_OUT ? TIMED_OUT : got.failed ? null : { item: got.items.get(quotedId) || null }))
    : Promise.resolve(null)
  // 话题首条的 id（只用来记覆盖记录的键）：本条在话题里看本条的 root_id；不在话题里看被引用那条（它自己就是首条时没有 root_id）。
  const threadRootOf = async () => {
    if (msg.threadId) return msg.rootId || null
    const info = await refInfo
    const item = info === TIMED_OUT ? null : info?.item
    return item?.thread_id ? item.root_id || quotedId : null
  }
  // 我们在这一串里说过话没有（本机镜像知道就往回翻到那句，不知道不多翻）。
  const ownHint = (thread) => (dir ? lastOwnAt({ rows: local().rows, msg, thread, botIds: botOpenIds, ownSenderIds }) != null : false)
  const wantOwnThread = msg.threadId ? ownHint({ threadId: msg.threadId, rootId: msg.rootId || null }) : false
  const wantOwnMain = msg.threadId ? false : ownHint(null)

  const refPiece = async () => {
    if (!quotedId) return (timing.ref = { ms: 0, src: 'none' }, null)
    return piece('ref', async () => {
      const info = await refInfo
      if (info === TIMED_OUT) return TIMED_OUT
      if (!info?.item) return undefined
      const found = fresh(info.item)
      if (!found && needsMirrorBody(info.item)) return undefined // 单条：回落就是一次 mget，和补一条一样快
      if (info.item.deleted && found && !found.recalled && !readOnly) markMirrorRecalled({ chatId: msg.chatId, messageId: info.item.message_id, ct: found.ct, dir, now })
      const m = shapeOf(info.item, found)
      return { value: { ...parseFetchedMessage(m.msg_type, m.content), sender: m.sender.name || '', senderOpenId: m.sender.id || '', createTime: m.create_time } }
    }, () => localRef({ ...local(), msg: { ...msg, replyTo: quotedId } }),
    () => (dir ? fetchRef(quotedId, { onRaw: (raw) => record([raw]) }) : fetchRef(quotedId)), null)
  }

  // 话题那一串：{ items（旧 → 新的候选）, rootAt（话题第一条的时刻）, exhausted（整个话题都列到了）, notThread }。
  // 锚点：本条的 thread_id；本条不带时看被引用的那条在不在话题里。
  const threadAnchor = quotedId || msg.threadId || msg.replyTo || null
  const pickThread = (newestFirst) => finishThread(pickThreadContext([...newestFirst].reverse(), { excludeIds: excludes, botOpenIds, limit: THREAD_CANDIDATES }))
  const threadPiece = async () => {
    if (!threadAnchor) return (timing.thread = { ms: 0, src: 'none' }, { items: [], notThread: true })
    return piece('thread', async () => {
      let threadId = msg.threadId || null
      if (!threadId) {
        const info = await refInfo
        if (info === TIMED_OUT) return TIMED_OUT
        if (!info?.item) return undefined
        if (!info.item.thread_id) return { value: { items: [], notThread: true } } // 引用的那条不在话题里
        threadId = info.item.thread_id
      }
      const newestFirst = []
      let filled = 0
      let pageToken = null
      let exhausted = false
      let oldest = null
      for (let index = 0; index < THREAD_MAX_PAGES; index += 1) {
        const page = await listed({ container: 'thread', containerId: threadId, pageSize: THREAD_PAGE, pageToken })
        if (page === TIMED_OUT) return TIMED_OUT
        if (!page.ok) return undefined
        const got = await withBodies(page.items)
        if (!got) return undefined
        newestFirst.push(...got.shaped)
        filled += got.filled
        oldest = page.items.at(-1) || oldest
        exhausted = !page.hasMore || !page.pageToken
        if (exhausted || streamEnough(pickThread(newestFirst), { wantOwn: wantOwnThread })) break
        pageToken = page.pageToken
      }
      // 列出来的最老那条（列到头 = 首条）→ 现在：接口核实过，记一段。
      const rootId = (await threadRootOf()) || (exhausted ? oldest?.message_id : null)
      if (rootId && oldest) verified(threadPatchKey(msg.chatId, rootId), toEpochMs(oldest.create_time), now)
      return { value: { items: pickThread(newestFirst), rootAt: exhausted ? toEpochMs(oldest?.create_time) || null : null, exhausted }, filled }
    }, () => {
      const got = localThread({ ...local(), msg: { ...msg, replyTo: quotedId || msg.replyTo }, excludeIds: excludes, botOpenIds, covered: (rootId, from) => covered(threadPatchKey(msg.chatId, rootId), from, now) })
      return got ? { ...got, items: finishThread(got.items) } : got
    },
    async () => {
      // 回落 lark-cli：一页（最新 50 条），拉回来的补进镜像、记 patch。没列到头的话题不满 20 条不会发生，rootAt 只在列到头时给。
      const meta = { rootAt: null, exhausted: null }
      const fetched = await fetchThread(threadAnchor, { excludeIds: excludes, botOpenIds, limit: THREAD_CANDIDATES, onRaw: async (newestFirst, { hasMore }) => {
        meta.exhausted = !hasMore
        const oldest = toEpochMs(newestFirst.at(-1)?.create_time)
        if (!hasMore) meta.rootAt = oldest || null
        if (!dir) return
        record(newestFirst)
        const rootId = (await threadRootOf()) || (!hasMore ? newestFirst.at(-1)?.message_id : null)
        if (rootId) patch(threadPatchKey(msg.chatId, rootId), oldest, now)
      } })
      const items = finishThread(fetched || [])
      return { items, ...meta, notThread: !msg.threadId && !(fetched || []).length }
    }, { items: [], notThread: !msg.threadId })
  }

  // 群主消息流里 beforeMs 之前的那一串：{ items（旧 → 新的候选）, oldestAt, exhausted }。recent / wantOwn：翻到够这么多条、
  //（我们说过话的话）翻到我们最后那句为止。
  // sinceMs：只要这个时刻之后的（话题太短从群里补时用）——翻到比它更早的就不再翻。
  const mainPiece = async ({ beforeMs, wantOwn = false, recent = STREAM_RECENT, sinceMs = null }) => {
    if (!beforeMs) return (timing.recent ||= { ms: 0, src: 'none' }, { items: [] })
    const windowFrom = beforeMs - RECENT_LOOKBACK_MS
    const pick = (newestFirst) => markOwnSenders(pickRecentContext([...newestFirst].reverse(), { beforeMs, excludeIds: excludes, botOpenIds, limit: RECENT_CANDIDATES }), ownSenderIds)
    const enough = (picked) => streamEnough(picked, { wantOwn, recent }) || Boolean(sinceMs && picked.length && (itemAt(picked[0]) || Infinity) < sinceMs)
    return piece('recent', async () => {
      // 从 beforeMs 往前一页页列（7 天内），翻够了或翻满 RECENT_MAX_PAGES 页为止。
      const newestFirst = []
      let pageToken = null
      let filled = 0
      let from = windowFrom
      let exhausted = false
      for (let index = 0; index < RECENT_MAX_PAGES; index += 1) {
        const page = await listed({ container: 'chat', containerId: msg.chatId, startMs: windowFrom, endMs: beforeMs, pageToken })
        if (page === TIMED_OUT) return TIMED_OUT
        if (!page.ok) return undefined
        const got = await withBodies(page.items)
        if (!got) return undefined
        newestFirst.push(...got.shaped)
        filled += got.filled
        exhausted = !page.hasMore || !page.pageToken
        from = exhausted ? windowFrom : toEpochMs(page.items.at(-1)?.create_time) || windowFrom
        if (exhausted || enough(pick(newestFirst))) break
        pageToken = page.pageToken
      }
      verified(chatPatchKey(msg.chatId), from, beforeMs)
      return { value: { items: pick(newestFirst), oldestAt: from, exhausted }, filled }
    }, () => {
      const raw = localRecent({ ...local(), msg, beforeMs, windowFrom, excludeIds: excludes, botOpenIds, wantOwn, recent, covered: (from) => covered(chatPatchKey(msg.chatId), from, beforeMs) })
      const items = raw ? markOwnSenders(raw, ownSenderIds) : null
      return items ? { items, oldestAt: itemAt(items[0]) ?? windowFrom, exhausted: false } : null
    }, () => {
      // 回接口：拉回来的补进镜像，记 patch（翻完了是整个回看窗口，没翻完从最老那条起）。
      let oldest = Infinity
      let hasMore = false
      let pages = 0
      const onPage = (page) => {
        pages += 1
        record(page.messages)
        for (const m of page.messages) oldest = Math.min(oldest, toEpochMs(m.create_time) || Infinity)
        hasMore = page.hasMore
      }
      return fetchRecent({ chatId: msg.chatId, beforeMs, excludeIds: excludes, botOpenIds, limit: RECENT_CANDIDATES, enough: (picked) => enough(markOwnSenders(picked, ownSenderIds)), onPage }).then((fetched) => {
        const items = markOwnSenders(fetched || [], ownSenderIds)
        // lark-cli 的时间只到分钟，patch 起点会比最老那条早几十秒：那几十秒里要是有没拉到的，读的时候正文对不上，照样补。
        if (dir && pages) patch(chatPatchKey(msg.chatId), hasMore ? oldest : windowFrom, beforeMs)
        return { items: items || [], oldestAt: pages && hasMore ? oldest : windowFrom, exhausted: pages ? !hasMore : true }
      })
    }, { items: [] })
  }

  // 本条在话题里：群主消息流只在话题不满 20 条时拿来补——本条之前几小时内的、话题开头之前几小时内的各取一次。
  // 话题短不短要列完才知道：本机镜像里这个话题还不到 20 条就先同时取着（首条的时刻本机知道才能同时取第二次），列完发现不用补就丢掉。
  const windowMs = Number(config?.recentContextHours ?? RECENT_CONTEXT_HOURS) * 3_600_000
  const sinceOf = (endMs) => (windowMs > 0 ? endMs - windowMs : null)
  const groupNear = (endMs) => mainPiece({ beforeMs: endMs, sinceMs: sinceOf(endMs) })
  const rootAtHint = msg.threadId && msg.rootId && lookup ? lookup(msg.rootId)?.ct || null : null
  const speculate = Boolean(msg.threadId && msg.createTimeMs) && !(dir && local().rows.filter((row) => row.thread_id === msg.threadId).length >= STREAM_RECENT)
  // 话题就是这几小时内开的（两段时间挨着）：一次取到「话题开头之前几小时」为止；隔得远才分两次取。
  const adjacent = Boolean(rootAtHint && windowMs > 0 && msg.createTimeMs - rootAtHint <= windowMs)
  const started4 = [
    refPiece(),
    threadPiece(),
    msg.threadId
      ? (speculate ? mainPiece({ beforeMs: msg.createTimeMs, sinceMs: adjacent ? rootAtHint - windowMs : sinceOf(msg.createTimeMs) }) : Promise.resolve(null))
      : mainPiece({ beforeMs: msg.createTimeMs, wantOwn: wantOwnMain }),
    speculate && rootAtHint && windowMs > 0 && !adjacent ? groupNear(rootAtHint) : Promise.resolve(null),
  ]
  const [refCtx, thread, mainNow, mainRootEarly] = await Promise.all(started4)
  const inThread = Boolean(msg.threadId) || !thread.notThread
  let threadCtx = []
  let recentCtx = []
  const stream = { kind: inThread ? 'thread' : 'main', omitted: 0, filled: 0 }
  if (inThread) {
    // 本机说我们在这说过话、候选里却没有那句：只有名单没列到头才当它「比列到的还早」；列到头了就是本机记错了，按最近 20 条。
    const selected = selectStream(thread.items, { wantOwn: wantOwnThread && thread.exhausted === false })
    threadCtx = selected.items
    stream.omitted = selected.omitted
    if (selected.atLeast) stream.atLeast = true
    // 话题不满 20 条（整个话题都在这了）：从群里补满（范围见 lib/lark-context-stream fillFromGroup）。
    const need = thread.exhausted === false ? 0 : STREAM_RECENT - thread.items.length
    if (need > 0 && msg.createTimeMs) {
      const rootAt = thread.rootAt ?? rootAtHint ?? itemAt(thread.items[0]) ?? null
      // 话题第一条本身也在群主消息流里：话题那一串已经带了的不重复带。
      const inThreadIds = new Set(thread.items.map((item) => item.messageId))
      const fillOf = (...lists) => fillFromGroup(lists.flatMap((list) => list?.items || []).filter((item) => !inThreadIds.has(item.messageId) && item.messageId !== msg.rootId), { beforeMs: msg.createTimeMs, rootAt, windowMs, need })
      const nearNow = mainNow || await groupNear(msg.createTimeMs)
      recentCtx = fillOf(nearNow)
      // 本条之前那一段不够补满，才看话题开头之前那一段；上面那次已经翻到那么早了就不再取。
      const reached = !(windowMs > 0) || !rootAt || nearNow.exhausted === true || (nearNow.oldestAt ?? Infinity) <= rootAt - windowMs
      if (recentCtx.length < need && !reached) recentCtx = fillOf(mainRootEarly || await groupNear(rootAt), nearNow)
      stream.filled = recentCtx.length
    }
    timing.recent ||= { ms: 0, src: 'none' }
  } else {
    const selected = selectStream(mainNow?.items || [], { wantOwn: wantOwnMain && mainNow?.exhausted === false })
    recentCtx = selected.items
    stream.omitted = selected.omitted
    if (selected.atLeast) stream.atLeast = true
  }
  if (viaCli) timing.filledViaCli = viaCli
  timing.contextMs = Date.now() - started
  timing.stream = stream
  // 分身用他的账号说过的（lib/lark-outbox isTwinSent）在上下文里标出来，不当成他本人说的。发件簿这个会话只读一次。
  const principal = config?.notifyOpenId || null
  const isOwn = ownSentLookup({ chatId: msg.chatId, now })
  const isTwin = (item) => isTwinSent({ chatId: msg.chatId, messageId: item.messageId, senderId: item.senderOpenId, text: item.text, principal, now, isOwn })
  return { refCtx: refCtx ? markTwinLines([refCtx], isTwin)[0] : refCtx, threadCtx: markTwinLines(threadCtx, isTwin), recentCtx: markTwinLines(recentCtx, isTwin), stream, timing }
}
