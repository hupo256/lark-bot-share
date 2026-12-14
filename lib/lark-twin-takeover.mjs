/**
 * 数字分身代答（aven 11-16 立；11-28 改成按道放，docs/plan/plan-twin-week-2026-11-28.md；12-09 收窄成只扣两样，docs/plan/plan-bot-finish-work-2026-12-09.md R1）。
 * 找 aven 的消息判完（lib/lark-twin-shadow 的判断：类别 + 五选一），这里按道（lib/lark-twin-lanes laneOf）决定怎么接：
 *   · 自动：判成回一句、凭现有材料答得上的（repliesDirectly：handling 是直接答 / 反问，或没写）→ 判断拟的那句直接从他的账号回，不建单（aven 12-02：分身代收不是工作，不生成 task）；
 *     判成去干活、或要先查 / 找人才答得上的，把原消息当成「也 @ 了 bot」送进现有的 @bot 链路（分类 → 答疑 / 改码 / 发环境 → 回话），
 *     建出来的单带 onBehalf=principal 和场所 / 这份判断（twin），定成自动道的出口才从他的账号回、结尾带标记（lib/lark-outbound-routes senderIdentityOf）；
 *     私聊里让动手的同样照常建单做、结果回对方（aven 12-09 撤了「私聊 act 先给他看」）；
 *     判成「贴个表情」的（公告型、不成活）用他的账号在原消息上贴判断时挑好的 Get / OK / 赞 / 双手合十，不进链路、不回字；
 *   · 要他拍板的（escalate，aven 12-09）：接话那句（不表态、不应承）先从他的账号回，再私信他一句要定什么（lib/lark-twin-ops-ack replyBeforeShip + lib/lark-twin-draft）；
 *     要发环境的照旧等他回「发」才去发；有人要他发 OL（handling=ship_online，aven 12-04）：贴 Get、话题里回「好的，稍等…」、私信他回「发 OL <需求号>」（lib/lark-twin-ship-online）；
 *   · 草稿：只剩演练中的场所（twin.rehearse）要动手的——马上私信他原消息 + 要回的那句，他回「发」才发（lib/lark-twin-draft）；
 *   · 只看：不出声。
 * 外部群（你的账号发不了，飞书 230027）：不出「放行就发」的草稿，私信他一次「外部群我发不了，这句你贴一下」（lib/lark-twin-draft draftNoteText external）。
 * 11-16 的做法是「某类旁观打分一周过线才接」，12 天一条没接过，11-28 换掉；12-09 撤了只出草稿名单（上级 / 排期 / twin.draftOnly）、一条纠正整格退回、升级问询：
 *   纠正率只在日报里看（连续一周 > 5% 提一句，lib/lark-twin-tally weeklyCorrectionRate），不再自动退回草稿道。
 * 只接判完 30 分钟内、发出 2 小时内的；外部联系人的私聊、排除名单里的群（twin.listenExclude / listenExcludeNames：Livesite / Partnerim 相关、研发群）不接；
 * 外场（aven 11-28，批 2 私聊 + 批 3 bot 不在的群，同一条路）：bot 读不到这个会话——原消息、上下文都用他的身份读（lib/lark-twin-context），
 *   送进入口时不加假 @bot、带 onBehalf=principal 和读上下文用的 contextDeps；私聊的试点名单 twin.onlyPeers 在 laneOf 里判。
 *   外场发现得晚（私聊轮询 30 秒、群里搜索 5 分钟）：送进入口 / 发草稿之前先核「他已回」（这条之后他本人在这一串里说过话，或在这条上贴了表情）→ 跳过，记「aven 已回」。
 * 听群（拉应用进去只听不说的）算场所 group_out（批 3 一起开），但 bot 在群里、读得到推送和镜像：走群内那条路（加假 @bot、不用 contextDeps）。
 * 停：aven 私信「分身停」（lib/lark-twin-label 写断点 takeoverPaused）或 config.twin.takeover === false。
 * 纠错台账：他截图私信 bot「纠错」或在会话里跟 Claude 说（scripts/lark-twin-correct.mjs 记进同一本），日报按它算纠正率。
 * gateway 侧：读本机文件 + 异步 lark-cli。
 */
import { listenChatIds } from './lark-chat-activity.mjs'
import { isChatMember, runLarkCli } from './lark-cli.mjs'
import { reactAsPrincipal } from './lark-group-exit.mjs'
import { nameOfOpenId } from './lark-people.mjs'
import { isOwnSentMessage, isTwinSent } from './lark-outbox.mjs'
import { larkTwinWatchStatePath } from './lark-paths.mjs'
import { failureKindOf, fetchAskMessage, listChatSince, twinEventOf, userContextDeps } from './lark-twin-context.mjs'
import { principalAnswered } from './lark-principal-answered.mjs'
import { draftOutside, sendTwinDraft, sendTwinReply } from './lark-twin-draft.mjs'
import { owesOfDrafted, registerWorkAfter } from './lark-twin-owes.mjs'
import { actOnSubjectResults, appendWaitLog, isPromiseWait } from './lark-subject-waits.mjs'
import { isParked } from './lark-task-status.mjs'
import { TWIN_TAKE_MAX_AGE_MS, laneOf, openVenuesOf, readTwinSwitch, twinEnabled, venueOf } from './lark-twin-lanes.mjs'
import { excludedNameOf, fetchChatInfo, listenSettings } from './lark-twin-listen.mjs'
import { appendShadow, readShadowEvents, reduceShadow } from './lark-twin-shadow-state.mjs'
import { askShipOnline, isShipOnlineVerdict } from './lark-twin-ship-online.mjs'
import { replyBeforeShip } from './lark-twin-ops-ack.mjs'
import { chatListMessageToEvent } from './lark-wake-catchup.mjs'
import { mapGrouped } from './lark-concurrency.mjs'

export const TAKEOVER_FRESH_MS = 30 * 60_000
// 一轮挑选最多几个会话同时接（同一个会话的照旧按先后）。
export const TAKEOVER_CONCURRENCY = 4
export const TAKEOVER_MAX_AGE_MS = TWIN_TAKE_MAX_AGE_MS

// 该看的：已判、没接过也没发过草稿、没被连发并掉、判完 30 分钟内、@ 发出 2 小时内。落哪条道在 runTakeovers 里逐条问道表
//（私聊、听群、bot 不在的群都照挑：场所开没开由道表按 twin.batches 判）。
// 连发并进后面那条的（state.merged）不单独接：接最新那条，前面的在它的上下文里。
// 这条消息已经建过任务的不接（hasTask：任务库按消息 id 查，11-29 复查）：回分身那句又 @ 了他的，长连接那边已按「回 bot」建了单在走，
// 这里再接一遍就是两条路各回一次（一边自动回、一边私信草稿 / 贴表情）。
// 没判过的不挑（aven 12-02：「分身代收，不是工作，不生成 task」）：12-01 的前台直接接（没判过就送进前台、在单子里读）删了——
// 私聊、群里点名都先过旁观判断，只有判成去干活（act）、或要查要找人才答得上的，才送进入口建单；回一句 / 贴表情 / 给草稿都在这里办、不进任务库。
// 2 小时一律从原消息发出时算，挂起过也一样（aven 12-06：「之前没回的，现在不要回了」——额度停十几个小时恢复后，
// 补判照做（判断 / 资料包要用），但超过 2 小时的不再替他出声，草稿也不出）。
export const pickTakeovers = ({ observations = [], states = new Map(), now = Date.now(), hasTask = () => false }) => observations.filter((record) => {
  const state = states.get(record.messageId)
  if (record.kind !== 'asked' || state?.takeover || state?.drafted || state?.merged || state?.skipped || hasTask(record.messageId) || now - (Date.parse(record.at || '') || 0) > TAKEOVER_MAX_AGE_MS) return false
  return Boolean(state?.judged?.verdict) && now - Date.parse(state.judged.at || '') <= TAKEOVER_FRESH_MS
})
// 判成说一句、且凭现有材料就答得上的：判断拟的那句直接从他的账号回，不建单。handling 是直接答 / 反问一句，或没写 / none
//（aven 12-09 撤了 K2「没写怎么办就先给他看」：拟了回话就是答得上）。要先查（investigate）、要 @ 后端 / 问产品 / 要文档、要发环境的，
// 回之前得有人去做事，照旧送进入口建单；没拟出那句的也送进入口，由前台写。
export const DIRECT_REPLY_HANDLING = Object.freeze(['answer', 'clarify', 'none'])
export const repliesDirectly = (verdict) => verdict?.action === 'reply' && (!verdict.handling || DIRECT_REPLY_HANDLING.includes(verdict.handling)) && Boolean(String(verdict.draft || '').trim())

// bot 在的群（含听群）里的原消息 → 长连接事件同形、多一个 @bot（ingest 按「直接 @bot」处理）。外场的不走这里（不加假 @bot，lib/lark-twin-context twinEventOf）。
export const takeoverEvent = (message, { botOpenId, botName = 'Aven.bot' }) => {
  const event = chatListMessageToEvent(message, { chatId: message.chat_id, chatType: 'group' })
  return { ...event, mentions: [...event.mentions, { id: botOpenId, key: '@_twin', name: botName }] }
}

export const fetchMessageById = async ({ messageId, run = runLarkCli }) => {
  const result = await run(['im', '+messages-mget', '--message-ids', messageId, '--format', 'json'])
  if (result.code !== 0) return null
  try {
    return (JSON.parse(result.stdout).data?.messages || [])[0] || null
  } catch {
    return null
  }
}

// 这个群能不能替他出声：外部群默认不接（twin.externalGroups=true 照接）；排除名单里的（群 id / 群名，和听群同一份配置）不接。群信息用他的身份读，一个群一天问一次。
// 私聊（p2p）同一个接口读得到会话信息（external = 对方是外部联系人）：外部联系人的私聊不接；私聊没有群名，不做群名排除；读不到同样不接。
const chatGate = new Map()
const CHAT_GATE_MS = 24 * 3_600_000
export const chatBlockedReason = async ({ config, chatId, p2p = false, now = Date.now(), deps = {} }) => {
  const cached = chatGate.get(chatId)
  if (cached && now - cached.at < CHAT_GATE_MS && !deps.chatInfo) return cached.reason
  const settings = listenSettings(config)
  let reason = null
  if (settings.exclude.includes(chatId)) reason = p2p ? '会话在排除名单里' : '群在排除名单里'
  else {
    const info = await (deps.chatInfo || fetchChatInfo)({ chatId })
    if (!info?.ok) return p2p ? '会话信息读不到' : '群信息读不到'
    const word = p2p ? null : excludedNameOf(info.name, settings)
    // 外部群（aven 11-28）：内部群只要进了一个别的事业部的同事就成了外部群，里面大多还是同事、点名他照样是要接的活——
    // 配了 twin.externalGroups=true 就照接（群名排除名单照旧挡 Livesite / Partnerim / 研发群）。外部联系人的私聊仍不接。
    const externalBlocked = info.external && (p2p || config?.twin?.externalGroups !== true)
    reason = externalBlocked ? (p2p ? '外部联系人' : '外部群') : word ? `群名在排除名单里（${word}）` : null
  }
  chatGate.set(chatId, { at: now, reason })
  return reason
}

// 外场里他是不是已经回了：算不算回过只在 lib/lark-twin-lines principalAnswered 判（K1，和旁观提醒同一处），这里只负责列消息 + 查表情。
// 代他发的（发件簿里记着的、结尾带标记的：分身 / 会话代发）按 isTwinSent 现核。用他的身份现列（lib/lark-twin-context listChatSince：毫秒时间、严格晚于、取不到会抛）。
// 话题里的回复不在主消息流列表里：
//   · 这条本身是话题里的回复（观察账记了 thread，或原消息带 thread_id 又带 root_id）：只列那个话题；
//   · 这条在主消息流：列主消息流；它下面已经被开了话题（原消息带 thread_id、没有 root_id）就把那个话题也列上。
// item：刚取回来的原消息（mget：看它现在挂没挂话题；「这条之后」按它的毫秒时间算，观察账里群消息的时间只到分钟）。
// 返回 true / false；核不了（列消息失败）返回 null，调用方这一轮不接。
export const principalRepliedOutside = async ({ record, item = null, config = {}, now = Date.now(), deps = {} }) => {
  const principal = config.notifyOpenId || null
  const sinceMs = Number(item?.create_time) || Date.parse(record?.at || '')
  if (!principal || !(sinceMs > 0)) return null
  const list = deps.listChatSince || listChatSince
  const inThread = record.thread || (item?.thread_id && item?.root_id ? item.thread_id : null)
  const opened = inThread ? null : item?.thread_id || null
  let rows = null
  try {
    rows = inThread
      ? await list({ chatId: record.chatId, sinceMs, threadId: inThread })
      : [...(await list({ chatId: record.chatId, sinceMs })), ...(opened ? await list({ chatId: record.chatId, sinceMs, threadId: opened }) : [])]
  } catch {
    return null
  }
  if (!Array.isArray(rows)) return null
  const isOwn = deps.isOwn || isOwnSentMessage
  const onBehalf = (row) => isTwinSent({ chatId: record.chatId, messageId: row.id, senderId: row.senderId, text: row.text, principal, now, isOwn })
  if (principalAnswered({ rows: rows.filter((row) => row?.atMs > sinceMs), askId: record.messageId, asker: record.sender || null, principal, inThread, p2p: record.source === 'p2p', onBehalf })) return true
  const reacted = await (deps.reacted || (await import('./lark-twin-shadow.mjs')).fetchPrincipalReacted)({ messageId: record.messageId, principal })
  return Array.isArray(reacted) ? reacted.length > 0 : Boolean(reacted)
}

// 外场的原消息（用他的身份 mget）。返回 { item } / { item: null, transient }（transient：断网 / 限流，这一轮不接、下一轮再来）。
const fetchOutsideAsk = async ({ messageId, deps = {} }) => {
  const got = await (deps.fetchAsk || fetchAskMessage)({ messageId })
  if (got?.ok && got.item) return { item: got.item }
  return { item: null, transient: Boolean(got?.result) && failureKindOf(got.result) === 'transient' }
}

// 草稿私信要写清谁、在哪、点哪儿去看：推送记进观察账的只有发送人 id（lib/lark-twin-ledger），原来私信写成「有人 在「群」HH:MM 找你」、没有链接
//（aven 11-28 全链路回放：14 天 144 条推送记录全是这样，批 1 线上正在发生）。名字问人员名录，群名用他的身份读一次群信息，链接按会话拼（私聊记录本来就带）。
// 补不到的照旧留空，不猜。
export const chatOpenLink = (chatId) => `https://applink.larksuite.com/client/chat/open?openChatId=${chatId}`
// 名录里没有的人（Vector 这类没登记过的同事）：用他的身份查一次通讯录（只读，contact +get-user）。查不到 / 出错返回 null。
export const contactNameOf = async ({ openId, deps = {} }) => {
  if (!String(openId || '').startsWith('ou_')) return null
  try {
    const result = await (deps.run || runLarkCli)(['contact', '+get-user', '--user-id', openId, '--format', 'json'], { identity: 'user' })
    if (result?.code !== 0) return null
    const data = JSON.parse(result.stdout || '{}')?.data || {}
    return String((data.user || data).name || '').trim() || null
  } catch {
    return null
  }
}
export const namedRecord = async ({ record, config = {}, p2p = record?.source === 'p2p', deps = {} }) => {
  const senderName = record.senderName || (deps.nameOf || ((openId) => nameOfOpenId({ openId, config })))(record.sender) || await contactNameOf({ openId: record.sender, deps })
  let chatName = record.chatName || null
  if (!chatName && !p2p) {
    try {
      const info = await (deps.chatInfo || fetchChatInfo)({ chatId: record.chatId })
      chatName = info?.ok ? info.name || null : null
    } catch {
      chatName = null
    }
  }
  return { ...record, senderName, chatName, link: record.link || (String(record.chatId || '').startsWith('oc_') ? chatOpenLink(record.chatId) : null) }
}


// 送进入口的 twin：场所 + 旁观判断（落地按前台的读法再问一次道表，取更严的）。判断读出的 handling / gist / reason 一起交过去，
// 前台当现成材料用、不从头再读（aven 12-02，lib/lark-twin-prompts twinHandoffBlock）；拟的回话不交（回话由前台写）。
// duty：线上 bug 群值班收进来的（观察账 record.duty），建单带上（lib/lark-ingest 落到 task.duty）。
// workOrder：判断给的工作单（lib/lark-work-order，by=twin；分身的不带 project），原样转交，前台 / 交付按它定谁办、何时、等谁、欠什么。
export const twinOf = ({ venue, verdict, duty = null }) => ({ venue, ...(duty ? { duty } : {}), verdict: { category: verdict.category, action: verdict.action, ...(verdict.handling ? { handling: verdict.handling } : {}), ...(verdict.gist ? { gist: verdict.gist } : {}), ...(verdict.reason ? { reason: verdict.reason } : {}), ...(verdict.workOrder ? { workOrder: verdict.workOrder } : {}) } })

/**
 * 分身判出「这条接了在等单」（旁观账 wait_heard，lib/lark-twin-prompts waitHeardEventOf；逐条判 / 私聊 / 资料包都记这一行）→ 落账（aven 12-09，
 * docs/plan/plan-subject-waits-2026-12-09.md ②）：attachTo 里、确实给模型看过（offered）、还挂着的按事项认的在等单，各记一笔 log（from=message、source=twin、
 * 凭据、ref = 那条消息、eta）再 upsert，然后一次 actOnSubjectResults——done 开下文单回原话题、progress 带了时间的回一句新进展（lib/lark-subject-waits）。
 * 这条消息本身的回话照原样判、原样走（runTakeovers 下面那段），两件事不互相替代。同一条消息记过的（log 里有同一个 ref）不重记；判出满 24 小时的不再落。
 * 返回 actOnSubjectResults 的结果（没有要落的返回 []）。
 */
export const WAIT_HEARD_FRESH_MS = 24 * 3_600_000
export const attachHeardWaits = async ({ config, store, states = new Map(), ingest = null, now = Date.now(), deps = {} }) => {
  if (typeof store?.get !== 'function') return []
  const results = []
  for (const state of states.values()) {
    const heard = state?.wait_heard
    if (!heard?.attachTo?.length || !['done', 'progress'].includes(heard.reply) || now - (Date.parse(heard.at || '') || 0) > WAIT_HEARD_FRESH_MS) continue
    for (const id of heard.attachTo) {
      const wait = (heard.offered || []).includes(id) ? store.get(id) : null
      if (!wait || !isPromiseWait(wait) || !isParked(wait.status) || (wait.sessionWait?.log || []).some((item) => item.ref === heard.ref)) continue
      const entry = { at: heard.at, from: 'message', source: 'twin', verdict: heard.reply, evidence: heard.evidence || '', ref: heard.ref || null, ...(heard.eta ? { eta: heard.eta } : {}) }
      appendWaitLog(wait, entry)
      store.upsert(wait)
      results.push({ wait, entry })
      console.log(`[lark-gateway] 分身判出 ${heard.ref} 接了在等 ${id}（${heard.reply}）：${entry.evidence}`)
    }
  }
  if (!results.length) return []
  return (deps.actOnSubjectResults || actOnSubjectResults)({ config, store, results, now, deps: { openFollowUp: (args) => openDraftFollowUp({ ...args, ingest, deps }) } })
}

// 自动道直接回了一句、判断的工作单里还欠下文（owes）：照草稿的形状造一份 drafted 交给 openDraftFollowUp（when=now 开单接着做；when=after 登记在等，
// 带事项键就按事项认），和放行草稿那条路同一处接（aven 12-09；原来只有放行草稿会接 owes，自动道回了「我去跟一下」没人接着跟）。
export const draftedOfAutoReply = ({ record, verdict, venue, outside }) => ({
  id: record.messageId, chatId: record.chatId, thread: record.thread || null, source: record.source || null, venue, outside,
  sender: record.sender || null, senderName: record.senderName || null, chatName: record.chatName || null, category: verdict.category || 'other',
  draft: String(verdict.draft || '').trim(), owes: verdict.workOrder.owes, workOrder: verdict.workOrder, ...(record.duty ? { duty: record.duty } : {}),
})

export const runTakeovers = async ({ config, store, ingest, observations = [], now = Date.now(), statePath = larkTwinWatchStatePath, deps = {} }) => {
  // 总开关（分身停 / 用户授权掉了）一次读齐：lib/lark-twin-lanes readTwinSwitch。
  const state = (deps.readSwitch || readTwinSwitch)({ path: statePath })
  if (!config?.botOpenId || !twinEnabled(config, state)) return { taken: 0, drafted: 0 }
  const states = reduceShadow((deps.readEvents || readShadowEvents)())
  // 判出接了在等单的先落账（不看场所开没开：在等单也可能是会话登记的；分身停着上面已经返回了）。失败只记日志，不挡代答。
  await attachHeardWaits({ config, store, states, ingest, now, deps }).catch((error) => console.warn(`[lark-gateway] 分身：在等单落账失败（忽略）：${String(error?.message || error).slice(0, 160)}`))
  if (!openVenuesOf(config).length) return { taken: 0, drafted: 0 }
  const append = deps.appendEvent || ((record) => appendShadow(record))
  let taken = 0
  let drafted = 0
  const listenIds = (deps.listenIds || listenChatIds)()
  // 不同会话的同时接（aven 12-02「能并行的尽可能并行」），同一个会话的照旧按先后一条一条接（回话顺序不乱）。
  await mapGrouped({ items: pickTakeovers({ observations, states, now, hasTask: (id) => Boolean(store?.has?.(id)) }), limit: TAKEOVER_CONCURRENCY, keyOf: (record) => record.chatId || record.messageId, fn: async (record) => {
    const at = new Date(now).toISOString()
    const verdict = states.get(record.messageId).judged.verdict
    const { category = null, action = null, emoji = null } = verdict
    const skip = (reason, extra = {}) => append({ kind: 'takeover', id: record.messageId, at, category, skipped: reason, ...extra })
    const p2p = record.source === 'p2p'
    const botInChat = p2p ? false : await (deps.isMember || isChatMember)(record.chatId)
    // 外场：bot 读不到这个会话（私聊、bot 不在的群）。听群场所算 group_out，但 bot 在群里，不是外场。
    const outside = p2p || !botInChat
    const venue = venueOf({ source: record.source, botInChat, listening: listenIds.has(record.chatId) })
    // 先问一次道；只看的到这里就结束，不去读上下文。
    const laneArgs = { action, venue, chatId: record.chatId, sender: record.sender || null, config, state }
    const lane = laneOf(laneArgs)
    if (lane === 'watch') {
      skip('只看')
      return
    }
    // 群能不能接、外场的原消息两样互不依赖，一起查（aven 12-02：能并行的并行）。
    const [blocked, fetchedAsk] = await Promise.all([chatBlockedReason({ config, chatId: record.chatId, p2p, now, deps }), outside ? fetchOutsideAsk({ messageId: record.messageId, deps }) : null])
    if (blocked) {
      skip(blocked)
      return
    }
    // 外场：先用他的身份取原消息（看它现在挂没挂话题；自动道还要拿它送进入口），草稿、自动两条道都先核「他已回」。
    // 断网 / 限流取不到、列不到的这一轮不接也不记（下一轮再核，过了 30 分钟的窗口就不接了）。bot 在的群（含听群）不在这里核：有本机镜像，出口发出前核。
    let ask = null
    if (outside) {
      ask = fetchedAsk
      if (!ask.item && !ask.transient) {
        skip('原消息拉不到')
        return
      }
      const replied = ask.item ? await principalRepliedOutside({ record, item: ask.item, config, now, deps }) : null
      if (replied === null) {
        console.warn(`[lark-gateway] 分身代答：${record.messageId} 核不了他回没回（原消息 / 这一串的消息没取到），这一轮不接`)
        return
      }
      if (replied) {
        skip('aven 已回', { answered: true }) // answered：他回过了，这条不再提醒（lib/lark-twin-shadow-state pendingShadowWork，aven 12-09 R4）
        return
      }
    }
    // 群里有人要发 OL（判断读成 handling=ship_online，aven 12-04）：不出草稿，贴 Get、话题里回一句、私信他回「发 OL <需求号>」（lib/lark-twin-ship-online）。
    // 判成要他本人定（escalate）的才走这里；私聊里的走下面拍板那条。
    if (!p2p && isShipOnlineVerdict(verdict)) {
      const done = await (deps.shipOnline || askShipOnline)({ config, store, record: await namedRecord({ record, config, p2p, deps }), verdict, venue, outside, now, deps: { ...deps, appendEvent: append } })
      if (done?.ok) taken += 1
      else console.warn(`[lark-gateway] 分身接发 OL：${record.messageId} 表情 / 回话 / 私信都没发出去`)
      return
    }
    // 要他拍板的（escalate，aven 12-09）和演练中的草稿道：接话那句能先回的先从他的账号回（lib/lark-twin-ops-ack；演练 / 下班时段发环境的不回），
    // 再私信他要定什么 / 草稿；他的账号发不了的（外部群）私信里让他贴过去。
    if (lane === 'draft' || action === 'escalate') {
      const named = await namedRecord({ record, config, p2p, deps })
      const first = await (deps.replyBeforeShip || replyBeforeShip)({ config, store, record: named, verdict, venue, outside, now, deps })
      const sent = await (deps.draft || sendTwinDraft)({ config, store, record: named, verdict, venue, outside, now, ...(first?.posted ? { posted: first.posted } : {}), ...(first?.denied ? { external: true } : {}), deps: { appendEvent: append } })
      if (sent?.ok) drafted += 1
      else console.warn(`[lark-gateway] 分身私信没发出去（下轮再试）：${record.messageId} ${sent?.reason || ''}`)
      return
    }
    // 自动道。
    // 资料包判出的贴表情（aven 12-04）：上线头一天（twin.packReactDraftUntil 之前）先私信给他看，回「发」才贴；一天里没贴错再恢复直接贴。
    if (action === 'ack' && states.get(record.messageId)?.judged?.pack && now < (Date.parse(config.twin?.packReactDraftUntil || '') || 0)) {
      const sent = await (deps.draft || sendTwinDraft)({ config, store, record: await namedRecord({ record, config, p2p, deps }), verdict, venue, outside, now, deps: { appendEvent: append } })
      if (sent?.ok) drafted += 1
      return
    }
    if (action === 'ack') {
      const sent = await (deps.react || reactAsPrincipal)({ config, messageId: record.messageId, chatId: record.chatId, emoji: emoji || 'Get', venue })
      append({ kind: 'takeover', id: record.messageId, at, category, venue, ...(sent?.ok ? { reacted: sent.emoji || emoji } : { skipped: sent?.reason || '表情没贴上' }) })
      if (sent?.ok) taken += 1
      return
    }
    // 判成说一句、凭现有材料就答得上的：判断拟的那句直接从他的账号回在原消息下（群里开话题回），不建单（aven 12-02：分身代收不是工作）。
    // 他的账号发不了（外部群，飞书拒了 / 已知外部群）：私信他一次让他贴过去，不当没发成重试。要做事才答得上的、判成去干活的才往下送进入口建单。
    if (repliesDirectly(verdict)) {
      const named = await namedRecord({ record, config, p2p, deps })
      const sent = await (deps.reply || sendTwinReply)({ config, store, record: named, verdict, venue, outside, now, deps: { appendEvent: append } })
      if (sent?.heldTwin === 'denied') {
        const pasted = await (deps.draft || sendTwinDraft)({ config, store, record: named, verdict, venue, outside, now, external: true, deps: { appendEvent: append } })
        if (pasted?.ok) drafted += 1
        return
      }
      if (sent?.ok) taken += 1
      else console.warn(`[lark-gateway] 分身代答：${record.messageId} 回话没发出去：${sent?.reason || '?'}`)
      // 真发出去了、还欠下文：接着做 / 登记在等（出口扣下没真发的 heldTwin 不接）。
      if (sent?.ok && !sent.heldTwin && verdict.workOrder?.owes) {
        const followed = await openDraftFollowUp({ config, store, drafted: draftedOfAutoReply({ record: named, verdict, venue, outside }), ingest, deps }).catch((error) => ({ ok: false, reason: String(error?.message || error).slice(0, 120) }))
        console.log(`[lark-gateway] 分身代答 ${record.messageId} 还欠下文（${verdict.workOrder.owes.when}）：${followed?.ok ? (followed.waitId ? `登记在等 ${followed.waitId}` : '开单接着做') : `没接上（${followed?.reason || '?'}）`}`)
      }
      return
    }
    if (outside) {
      // bot 不在这个会话里：原消息、上下文都用他的身份读（contextDeps 交给入口建上下文包用，入口按它认外场、建单写 twinOutside）。
      // 会话形态按观察账给（mget 的返回里没有 chat_type）；转不出事件（消息缺 id）不猜，跳过。
      const raw = (deps.twinEvent || twinEventOf)(ask.item, { chatType: p2p ? 'p2p' : 'group' })
      if (!raw) {
        skip('原消息读不懂')
        return
      }
      append({ kind: 'takeover', id: record.messageId, at, category, venue })
      await ingest({ raw, config, store, onBehalf: 'principal', twin: twinOf({ venue, verdict, duty: record.duty || null }), contextDeps: (deps.contextDeps || userContextDeps)({ config }) })
      taken += 1
      console.log(`[lark-gateway] 分身代答：${record.messageId}（${category}）替 aven 接（${p2p ? '私聊' : 'bot 不在的群'}），交给入口`)
      return
    }
    const message = await (deps.fetchMessage || fetchMessageById)({ messageId: record.messageId })
    if (!message) {
      skip('原消息拉不到')
      return
    }
    append({ kind: 'takeover', id: record.messageId, at, category, venue })
    await ingest({ raw: takeoverEvent(message, { botOpenId: config.botOpenId }), config, store, onBehalf: 'principal', twin: twinOf({ venue, verdict, duty: record.duty || null }) })
    taken += 1
    console.log(`[lark-gateway] 分身代答：${record.messageId}（${category}）替 aven 接，交给 @bot 链路`)
    } })
  return { taken, drafted }
}

// 放行了许下文的草稿（aven 12-02「我看下」之后没人接着看）：按判的那一方写下的 owes 走（lib/lark-twin-owes，aven 12-09 判断标准收口）——
//   · when=now：把原消息当成要做事的代答单送进入口，入口建单时就排上队、不过前台（followUpIntakeOf），判断那份读法写清「已经回过对方什么、还欠什么」，
//     执行器照这个接着做（lib/lark-worker-modes twinFollowUpNote），做完按道表回结果；
//   · when=after：不建单，登记在等（registerWorkAfter）；等到了由落地带着同一份 owes 再调这里（resumed=true，按现在做）。
// 原消息用他的身份取（bot 不在的会话）或 bot 取（bot 在的群）；取不到不建，返回原因。工作单（草稿上带着的）原样带过去，不另判。
// ingest：lark-gateway 的摄入链路（不传就现取 lib/lark-ingest，避开循环依赖）。noteMessageId：放行后回他的那条私信（他引用它说「东西来了」也算等到）。
// 返回 { ok, reason?, waitId? }。
export const openDraftFollowUp = async ({ config, store, drafted, noteMessageId = null, resumed = false, ingest = null, deps = {} }) => {
  const owes = owesOfDrafted(drafted)
  if (!owes || !drafted?.id) return { ok: false, reason: '没有欠的下文' }
  if (owes.when === 'after' && !resumed) return (deps.registerWorkAfter || registerWorkAfter)({ config, store, drafted, owes, noteMessageId })
  const p2p = drafted.source === 'p2p'
  const outside = draftOutside(drafted)
  const verdict = { category: drafted.category || 'other', action: 'act', handling: 'investigate', gist: owes.todo, reason: drafted.draft ? `已经从 aven 的账号回了对方「${drafted.draft}」，这单要把许下的下文做完、回对方结果` : '这单要把 aven 许下的下文做完、回对方结果' }
  // 值班群的草稿（drafted.duty，aven 12-04）：下文单照样是值班单（分支 / 提示 / 跟到上线，lib/lark-duty-*）。
  const twin = {
    venue: drafted.venue || (p2p ? 'p2p' : 'group'), verdict, followUp: { draft: drafted.draft || null, gist: owes.todo, owes },
    ...(drafted.workOrder ? { workOrder: drafted.workOrder } : {}), ...(drafted.duty ? { duty: drafted.duty } : {}),
  }
  const send = ingest || deps.ingest || (await import('./lark-ingest.mjs')).ingestLarkEvent
  if (outside) {
    const ask = await fetchOutsideAsk({ messageId: drafted.id, deps })
    const raw = ask.item ? (deps.twinEvent || twinEventOf)(ask.item, { chatType: p2p ? 'p2p' : 'group' }) : null
    if (!raw) return { ok: false, reason: '原消息取不到' }
    await send({ raw, config, store, onBehalf: 'principal', twin, contextDeps: (deps.contextDeps || userContextDeps)({ config }) })
    return { ok: true }
  }
  const message = await (deps.fetchMessage || fetchMessageById)({ messageId: drafted.id })
  if (!message) return { ok: false, reason: '原消息取不到' }
  await send({ raw: takeoverEvent(message, { botOpenId: config.botOpenId }), config, store, onBehalf: 'principal', twin })
  return { ok: true }
}
