/**
 * 资料包的「收消息」这一半（gateway 侧，aven 12-04，docs/plan/plan-twin-pack-2026-12-04.md 第 2.0 / 2.1 节）：只开包、往包里追加消息，不调模型。
 *   · 开包：观察账新记一条群里别人 @ aven 的（kind=asked，私聊、值班群除外）→ 这个群开一个包（开着就并进去、关包时间顺延），lib/lark-twin-pack openPack。
 *   · 内部群（bot 在群里，听群断点 listen[chatId] 是 joined / already_in）：推送一到就追加（ingest 调 notePushToPack），不调接口。
 *   · 其余（外部群、bot 不在的内部群）只能用 aven 的身份问：有这种包开着时，每轮把它们合成一次按群搜索（pollSearchPacks）；包都关了一次都不问。
 *   · 不空转：没追加出新消息就不写包、不建判断任务。
 * 判断（续会话分析）在 worker 侧 lib/lark-twin-pack-run。
 */
import { isTwinSent } from './lark-outbox.mjs'
import { larkTwinPacksDir } from './lark-paths.mjs'
import { PACK_WINDOW_MS, appendMessages, deltaOf, listOpenPacks, openPack, packMessageFromPush, packMessageFromSearch, writePack } from './lark-twin-pack.mjs'
import { searchChatsSince } from './lark-twin-search.mjs'
import { TRANSIENT_BACKOFF_MS } from './lark-twin-shadow-state.mjs'

// 包关了之后还留多久给最后一次分析（关包前最后几条刚到、分析还没跑）。
export const PACK_TAIL_MS = 10 * 60_000
// 搜索索引有延迟：每轮从上次收到的位置往前多搜 2 分钟，按 id 去重。不限发送人类型：机器人说的也收（资料包是群里所有人说的话）。
const SEARCH_OVERLAP_MS = 2 * 60_000

export const packEnabled = (config) => config?.twin?.pack !== false
// 我们自己的机器人（区别于群里别家的机器人）。
export const botIdsOf = (config) => [config?.botOpenId].filter(Boolean)

// 这个群的消息怎么来：bot 在群里（听群拉进去的 / 本来就在）靠推送，其余只能搜。
export const packSourceOf = ({ chatId, listen = {} }) => (['joined', 'already_in'].includes(listen?.[chatId]?.status) ? 'mirror' : 'search')

// 观察账一行（kind=asked）→ 包里的一条消息。观察账只有分钟 / 毫秒时间、没有群内序号，按推送的形状喂给 packMessageFromPush。
// from 记成 ledger：观察账里的时间只到分钟、没有群内位置，之后搜索 / 推送拿到同一条时以它们的为准（lib/lark-twin-pack appendMessages）。
export const anchorMessageOf = (record, { principal, people = {} }) => {
  const message = packMessageFromPush({
    messageId: record.messageId, chatId: record.chatId, chatType: 'group', senderType: 'user', senderOpenId: record.sender || null,
    mentions: record.mentions || [], text: record.text || '', attachments: [], replyToDirect: record.replyTo || null,
    threadId: record.thread || null, createTimeMs: Date.parse(record.at),
  }, { principal, people: record.senderName ? { ...people, [record.sender]: { name: record.senderName } } : people, isTwinSent: () => false, fetchedAt: Date.parse(record.foundAt || record.at) })
  return message && { ...message, from: 'ledger' }
}

// 没人 @ 他也开的包（@ 过他的人接着说的 / 那条话题里的，lib/lark-twin-followup）：读到跟他无关就放慢，消息照收、攒着隔一阵读一次。
// 12-04 AI API Key 群：@ 过他的人跟别人聊一下午，每来一句读一次要 54 次，放慢后 8 次（aven 12-10）。
// pack.quiet = { n：连着几次读到跟他无关, until：到这时再读 }；有人真找他 / 分身说话了就去掉，回到来了就读。
export const QUIET_GAPS_MS = [5, 15, 30, 60].map((minutes) => minutes * 60_000)
// 直接回分身那条的不算：就是在跟他说。话题里人人的回复都指着根，所以「回在 @ 他那条下」不能当成在跟他说。
const isLooseAnchor = (record) => Boolean(record?.followUpOf) && !(record.via === 'twin_thread' && record.replyTo === record.followUpOf)
const withoutQuiet = ({ quiet, ...pack }) => pack
// 读完一次（acted = 这次有要出手的）：跟他无关就隔更久再读，包至少开到那之后一分钟；有就回到来了就读。纯函数。
export const quietAfterTurn = (pack, { acted, now = Date.now() }) => {
  if (!pack.quiet) return pack
  if (acted) return withoutQuiet(pack)
  const until = now + QUIET_GAPS_MS[Math.min(pack.quiet.n, QUIET_GAPS_MS.length - 1)]
  return { ...pack, quiet: { n: pack.quiet.n + 1, until }, closesAt: Math.max(pack.closesAt, until + 60_000) }
}
// 新收的里有冲着他的：点名他、回在分身那条下面，或分身说话了。他本人在聊的不算：他自己在接，分身跟着每句读没用（aven 12-10 回放）。
const wakes = (pack, ids) => {
  const byId = new Map(pack.messages.map((message) => [message.id, message]))
  const twin = (message) => message?.sender?.role === 'twin'
  return ids.some((id) => { const message = byId.get(id); return twin(message) || message.mentions.some((item) => item.aven) || twin(byId.get(message.replyTo)) })
}

// 这几行观察里该开包的：群里别人 @ aven 的（私聊、值班群、包自己补记的不算）。
export const packAnchorRecords = (records = []) => records.filter((record) => record?.kind === 'asked' && record.source !== 'p2p' && !record.duty && record.source !== 'pack' && record.chatId && Number.isFinite(Date.parse(record.at)))

// 开包 / 并进开着的包。返回开动了的包。pushed = 这几条是推送来的（bot 在群里，靠推送就够，不用搜）。dir 给测试。
export const openPacksFor = ({ records = [], config, listen = {}, people = {}, now = Date.now(), dir = larkTwinPacksDir, pushed = false }) => {
  if (!packEnabled(config)) return []
  const touched = []
  for (const record of packAnchorRecords(records)) {
    // 发现时窗口已经过了（网关停过、补搜到的老消息）：不开包，交给逐条判（没进包的 @ 照旧逐条判）。
    if (now - Date.parse(record.at) > PACK_WINDOW_MS) continue
    const anchor = anchorMessageOf(record, { principal: config.notifyOpenId, people })
    const opened = openPack({ dir, chatId: record.chatId, chatName: record.chatName || null, external: listen?.[record.chatId]?.status === 'external', source: pushed ? 'mirror' : packSourceOf({ chatId: record.chatId, listen }), anchor, now })
    // 搜到时窗口快关了：至少留一分钟，让它分析一次。
    const kept = opened.pack.closesAt < now + 60_000 ? { ...opened.pack, closesAt: now + 60_000 } : opened.pack
    const pack = !isLooseAnchor(record) ? withoutQuiet(kept) : opened.created ? { ...kept, quiet: { n: 0, until: 0 } } : kept
    writePack(pack, { dir })
    touched.push(pack)
  }
  return touched
}

// 推送来的一条群消息：这个群有开着的包就追加。返回 true = 追加了新消息（调用方据此建判断任务）。
export const notePushToPack = ({ msg, config, people = {}, now = Date.now(), dir = larkTwinPacksDir, twinSent = isTwinSent }) => {
  if (!packEnabled(config) || !msg?.chatId || msg.chatType === 'p2p') return false
  const pack = listOpenPacks({ dir, now, chatId: msg.chatId })[0]
  if (!pack) return false
  const message = packMessageFromPush(msg, { principal: config.notifyOpenId, people, isTwinSent: twinSent, fetchedAt: now, botIds: botIdsOf(config) })
  if (!message) return false
  const { pack: next, added } = appendMessages(pack, [message], { now })
  // 推送到得了这个群：以后靠推送，不再用 aven 的身份搜。
  const awake = wakes(next, added) ? withoutQuiet(next) : next
  const upgraded = awake.source === 'mirror' ? awake : { ...awake, source: 'mirror' }
  if (added.length || upgraded !== next) writePack(upgraded, { dir })
  return added.length > 0
}

/**
 * 只能搜的那几个开着的包：合成一次按群搜索，追加新的、刷撤回。没有这种包就不调。
 * 返回 { ok, searched, changed: [packId…], limited?, reason? }。search 可注入。
 */
export const pollSearchPacks = async ({ config, now = Date.now(), dir = larkTwinPacksDir, search = searchChatsSince, twinSent = isTwinSent }) => {
  if (!packEnabled(config)) return { ok: true, searched: false, changed: [] }
  const packs = listOpenPacks({ dir, now }).filter((pack) => pack.source === 'search')
  if (!packs.length) return { ok: true, searched: false, changed: [] }
  const startMs = Math.min(...packs.map((pack) => pack.cursor?.atMs || pack.openedAt)) - SEARCH_OVERLAP_MS
  const found = await search({ chatIds: [...new Set(packs.map((pack) => pack.chatId))], startMs, senderType: null })
  if (!found.ok) return { ok: false, searched: true, changed: [], limited: found.limited, reason: found.reason }
  const changed = []
  for (const pack of packs) {
    const messages = found.messages.filter((message) => message?.chat_id === pack.chatId)
      .map((message) => packMessageFromSearch(message, { principal: config.notifyOpenId, isTwinSent: twinSent, fetchedAt: now, botIds: botIdsOf(config) }))
      .filter(Boolean)
    const { pack: next, added, recalled } = appendMessages(pack, messages, { now })
    if (!added.length && !recalled.length) continue
    writePack(wakes(next, added) ? withoutQuiet(next) : next, { dir })
    changed.push(pack.packId)
  }
  return { ok: true, searched: true, changed }
}

// 瞬时失败退避中的包（lib/lark-twin-shadow-state TRANSIENT_BACKOFF_MS：1/2/4/8/20 分钟，共 35 分钟）关了也接着试，试完算了。
const RETRY_SPAN_MS = TRANSIENT_BACKOFF_MS.reduce((sum, value) => sum + value, 0)
// 额度 / 限流挂起的（analysis.held，lib/lark-twin-pack-run）同样关了也接着试，到点就分析、不设上限。
const retrying = (pack) => ((pack.analysis?.transientFails || 0) > 0 || pack.analysis?.held === true) && !pack.analysis?.gaveUp
// 还能分析：没关过尾巴或还在退避里，没失败到头、没放弃。
const analyzable = (pack, now) => (pack.closesAt + PACK_TAIL_MS > now || retrying(pack)) && (pack.analysis?.failures || 0) < 3 && !pack.analysis?.gaveUp

// 要分析的包（纯函数，pack 列表外面读好）：还一次没分析过，或有没分析过的新消息 / 撤回。
// 失败满 3 次 / 瞬时失败试完放弃的不再分析；放慢的（quiet）没到点不读；退避时间（retryAt）没到不重试（12-04 断网 23 分钟，每 30 秒重试一次白跑 43 次）。
export const packsNeedingTurn = (packs = [], { now = Date.now() } = {}) => packs.filter((pack) => {
  if (!pack || (pack.analysis?.failures || 0) >= 3 || pack.analysis?.gaveUp || (pack.analysis?.retryAt || 0) > now || (pack.quiet?.until || 0) > now) return false
  if (!pack.analysis?.turns) return true
  const delta = deltaOf(pack)
  return delta.messages.length > 0 || delta.recalled.length > 0
})

// 交给包分析的 @（逐条判跳过这些）：包还能分析，或这条已经在一次成功的分析里看过（那次会给它记 judged）。
// 包关了还没分析成（窗口里一次没跑成、失败到头）的 @ 交回逐条判，不会漏判（12-04 19:03 那条卡了 94 分钟）；
// 瞬时失败试完放弃的，run 那边给 @ 记了 skipped，逐条判也不再试（算了）。
export const packAnchorIds = ({ dir = larkTwinPacksDir, now = Date.now() } = {}) => {
  const ids = new Set()
  for (const pack of listOpenPacks({ dir, now: now - 2 * 24 * 60 * 60_000 })) {
    const live = analyzable(pack, now)
    for (const id of pack.anchors || []) {
      if (live || (pack.messages || []).find((message) => message.id === id)?.analyzedTurn != null) ids.add(id)
    }
  }
  return ids
}

// 读要分析的包：开着的、刚关不到 PACK_TAIL_MS 的、还在退避里的、被额度 / 限流挂起的（挂起没有上限，额度一停可能十几个小时：往回看两天，同 packAnchorIds）。
// 网关建判断任务、worker 挑包都问它。
const HELD_LOOKBACK_MS = 2 * 24 * 60 * 60_000
export const readPacksNeedingTurn = ({ dir = larkTwinPacksDir, now = Date.now() } = {}) => packsNeedingTurn(listOpenPacks({ dir, now: now - Math.max(PACK_TAIL_MS + RETRY_SPAN_MS, HELD_LOOKBACK_MS) }).filter((pack) => analyzable(pack, now)), { now })
