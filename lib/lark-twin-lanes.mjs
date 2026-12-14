/**
 * 分身的三条道（aven 11-28 立，docs/plan/plan-twin-week-2026-11-28.md 第 2 节；12-09 收窄，docs/plan/plan-bot-finish-work-2026-12-09.md R1）：
 *   auto   自动：直接回、直接干活，从他的账号发（lib/lark-outbound-routes senderIdentityOf）；
 *   draft  草稿：马上私信他「原消息 + 要回的话」，他回「发」才从他的账号发出去，回「不用回」结掉；
 *   watch  只看：不出声，只记账（旁观打分照常）。
 *
 * aven 12-09 拍板（D1–D3）：分身只扣两样——① 会从他嘴里说出去的承诺 / 拍板（判断判成 escalate：接话那句照常从他账号回，要定的那件事私信他，
 * lib/lark-twin-takeover）；② 不可逆动作（发环境 / 合 online 等他说「发」，lib/lark-twin-ops-ack / lark-twin-ship-online）。其余一律直接出手。
 * 撤掉的：escalate 整条落草稿、只出草稿名单（twin.draftOnly）和永不自动的类别（排期 / 上级）、私聊里要动手一律草稿（安全交给执行器权限层，12-07 已开）、
 * 一条纠正整格退回草稿道和它的恢复 / 升级（纠正当场修规则，纠正率连续一周 > 5% 只在日报提一句，lib/lark-twin-daily）。
 * 依据：放行的 30 张草稿全是原样放行、中位 1.8 分钟（runtime/finish-work-1209/twin-holds.md）——这道闸没挡下任何东西，只加延迟和打扰。
 *
 * 一格落在哪条道，先后只在 laneOf 定：
 *   1. 分身停了（私信「分身停」/ twin.takeover=false / 他的用户授权掉了）→ watch；
 *   2. 这个场所还没开（twin.batches 里没有）或不在试点名单里（群：配了 twin.onlyChats 时看会话；私聊：配了 twin.onlyPeers 时看对方是谁）→ watch；
 *   3. 判成不用管（silent）→ watch；
 *   4. 演练中的场所判成去干活（act）→ draft（演练不真开工）；
 *   5. 其余 → auto（escalate 也是：接话从他账号回、拍板的事私信他，由代答挑选 / 落地按动作办，不靠道表）。
 * 演练档（twin.rehearse：场所名数组，aven 11-28 批 2）不改落哪条道：照常判、照常干活，只是出口（lib/lark-group-exit）把要从他账号发出去的话
 * 改投他的私信、表情不贴——上线前先看一轮它会怎么回。出口问 rehearsing。
 * 纯数据 + 纯函数；读断点文件的只有 readLaneState / readTwinSwitch / twinOpen。
 */
import { existsSync, readFileSync } from 'node:fs'

import { larkTwinWatchStatePath } from './lark-paths.mjs'
import { userAuthLost } from './lark-user-call-budget.mjs'

export const LANES = Object.freeze(['auto', 'draft', 'watch'])
// 场所：group = bot 在的群里点名他；p2p = 别人私聊他；group_out = bot 不在的群里点名他，听群（我们把应用拉进去只听不说的群）也算这一类
//（aven 11-28：代答从他的账号说，「bot 不能在那里说话」不再是不接的理由）。分三批开（twin.batches），没开的一律 watch。
export const VENUES = Object.freeze(['group', 'p2p', 'group_out'])
// 类别对人怎么叫（日报清单共用这一份）。
export const CATEGORY_TEXT = Object.freeze({ api: '接口对接', bug: '报 bug', change: '改需求 / UI / 文案', status: '问进度 / 环境 / 版本', ops: '发环境 / 合并', other: '其它', notice: '通知', schedule: '排期', leader: '上级', personal: '私事' })

// 从他账号发出去的话除了代答格子（「场所:类别」）还有两格（日报按格子数代发和纠正，lib/lark-twin-tally）：
//   proactive 主动发的——对接档和它的文件、联调阻塞、催办、按时提醒、值班私聊作者、发到环境后回原话题（按阶段表的 phase 认，结构判断）；
//   unknown   其它——不是分身代答也不是主动发的（12-01 起出口统一走分身后，@bot 的单的结论、bug 单回项目群这类普通回话都在这里）。
// 这两个名字不带冒号，和代答格子（场所:类别）不会撞。
export const UNKNOWN_CELL = 'unknown'
export const PROACTIVE_CELL = 'proactive'
export const PROACTIVE_PHASES = Object.freeze(['api_doc', 'api_doc_file', 'api_blocker', 'reminder', 'timed_reminder', 'duty_author', 'shipped'])
export const SEND_CELLS = Object.freeze([PROACTIVE_CELL, UNKNOWN_CELL])
// 一格对人怎么叫（日报清单共用这一份）：「私聊·其它」。merged：计条数的格子（tallyCellOf，群里含 bot 不在的群）。
const VENUE_TEXT = Object.freeze({ group: '群里', p2p: '私聊', group_out: 'bot 不在的群' })
const SEND_CELL_TEXT = Object.freeze({ [PROACTIVE_CELL]: '主动发的（对接档 / 催办）', [UNKNOWN_CELL]: '其它从你账号发的回话' })
export const cellText = (cell, { merged = false } = {}) => {
  if (!cell || SEND_CELL_TEXT[cell]) return SEND_CELL_TEXT[cell || UNKNOWN_CELL]
  const [venue, category] = cell.split(':')
  return `${merged && venue === 'group' ? '群里（含 bot 不在的群）' : VENUE_TEXT[venue] || venue}·${CATEGORY_TEXT[category] || category}`
}

export const venueOf = ({ source = null, botInChat = true, listening = false } = {}) => (source === 'p2p' ? 'p2p' : botInChat && !listening ? 'group' : 'group_out')
// 一张代答单的场所只算一次（11-29 复查收口：原来代答挑选、出口各算各的，听群名单一变，演练中的 group_out 单到出口成了 group、那句真发了出去）：
// 入口建单 / 分类落地时写在 task.twinVenue（lib/lark-ingest、lib/lark-twin-intake），这里只读它；老单没写的按结构补算——
// dm：这张单是不是私聊形态（调用方按去向表 isTwinDmTask 给）；bot 不在的会话入口写了 twinOutside；listening：现查听群名单（只在补算时调）。
export const taskVenueOf = ({ task, dm = false, listening = () => false }) => (VENUES.includes(task?.twinVenue) ? task.twinVenue
  : venueOf({ source: dm ? 'p2p' : 'group', botInChat: task?.twinOutside !== true, listening: !dm && task?.twinOutside !== true && listening() }))
// 出口能以他的身份说话的道（lib/lark-outbound-routes senderIdentityOf 只认这两种）：auto 道表放到自动道的；released 他本人点过头的
//（放行草稿、「继续任务 <id> 做」、私聊里对这张单下的指示）。没写道（老单 / 漏写）的一律不以他的身份说。
export const RELEASED_LANE = 'released'
export const TWIN_SPEAK_LANES = Object.freeze(['auto', RELEASED_LANE])
export const cellKey = (venue, category) => `${venue}:${category}`
// 计条数的格子（日报纠正率共用，aven 12-02）：同一类别 group 和 group_out 合并算（都是群里点名他），私聊单算；主动发的、其它两格原样。
export const tallyCellOf = (cell) => (!cell ? UNKNOWN_CELL : cell.startsWith('group_out:') ? `group:${cell.slice('group_out:'.length)}` : cell)
// 开了哪几个场所：运行配置 twin.batches（数组，默认一个都没开）。试点名单 twin.onlyChats（会话 id 数组）：配了就只有这些会话算开着——
// 上线前在测试群真发、周一早上去掉它放开全部。它只管群；私聊的试点名单单独一份 twin.onlyPeers（对方的 open_id 数组）：配了就只接这些人的私聊。
export const openVenuesOf = (config = {}) => (Array.isArray(config?.twin?.batches) ? config.twin.batches.filter((venue) => VENUES.includes(venue)) : [])
export const chatOpen = (config = {}, chatId = null) => {
  const only = config?.twin?.onlyChats
  return !Array.isArray(only) || only.length === 0 || only.includes(chatId)
}
export const peerOpen = (config = {}, sender = null) => {
  const only = config?.twin?.onlyPeers
  return !Array.isArray(only) || only.length === 0 || only.includes(sender)
}
// 这个场所是不是在演练（twin.rehearse：场所名数组）：出口据此把代答要发的话改投负责人私信、不贴表情。
export const rehearsing = (config = {}, venue = null) => Array.isArray(config?.twin?.rehearse) && VENUES.includes(venue) && config.twin.rehearse.includes(venue)

export const readLaneState = (path = larkTwinWatchStatePath) => {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) || {} : {}
  } catch {
    return {}
  }
}
// 分身开着没有（代发的总开关）：配置没关、他没说「分身停」、他的用户授权没掉（authLost，lib/lark-user-call-budget：掉了就停发、等他重新扫码，
// 不改用 bot 身份硬发——方案第 5 节）。出口发话前、代答挑选前、自动拉群前都问它。
export const twinEnabled = (config = {}, state = {}) => config?.twin?.takeover !== false && !state?.takeoverPaused && !state?.authLost
// 总开关要看的两份状态一次读齐：断点文件 + 用户身份授权。别处不另读。
export const readTwinSwitch = ({ path = larkTwinWatchStatePath, authPath = undefined } = {}) => {
  const state = readLaneState(path)
  return userAuthLost(authPath === undefined ? {} : { path: authPath }) ? { ...state, authLost: true } : state
}
// 你的账号发不了的外部群（aven 12-01：公司为了安全禁了应用「对外共享」，自建应用在外部群里替人发 / 回消息一律被飞书拒（230027），读和贴表情不受影响）。
// 哪些是外部群只认听群那步记在旁观断点的结论 listen[chatId].status === 'external'（lib/lark-twin-listen，按群信息 external 判，不猜）；读不到当没有。
export const externalChatIds = ({ path = larkTwinWatchStatePath } = {}) => {
  try {
    const listen = (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {})?.listen || {}
    return new Set(Object.entries(listen).filter(([, entry]) => entry?.status === 'external').map(([chatId]) => chatId))
  } catch {
    return new Set()
  }
}
export const twinOpen = (config = {}, { path = larkTwinWatchStatePath } = {}) => twinEnabled(config, readTwinSwitch({ path }))
// 代答挑选只看点名 / 私聊发出后这么久以内的（lib/lark-twin-takeover）。12-01 的「前台直接接」（twinFrontMode / frontWorkOf）12-02 删了：
// 找他的消息一律先过旁观判断，只有判成去干活的才建单（aven 12-02：分身代收不是工作，不生成 task）。
export const TWIN_TAKE_MAX_AGE_MS = 2 * 3_600_000

// 这一条落在哪条道。state = 断点文件（takeoverPaused / authLost）。sender：发这条消息的人（open_id）——私聊的试点名单按它认。
export const laneOf = ({ action, venue, chatId = null, sender = null, config = {}, state = {} }) => {
  if (!twinEnabled(config, state)) return 'watch'
  // 试点名单（onlyChats 管群、onlyPeers 管私聊）只管真发的；演练中的场所不看它——演练什么都不发给对方（说一句的改投他私信、去干活的走草稿道），
  // 要的就是全量真实消息（aven 11-28「现在就开演练档」：onlyChats 还钉着测试群，bot 不在的群一条都进不来）。
  const piloted = rehearsing(config, venue) || (venue === 'p2p' ? peerOpen(config, sender) : chatOpen(config, chatId))
  if (!openVenuesOf(config).includes(venue) || !piloted) return 'watch'
  if (!action || action === 'silent') return 'watch'
  // 演练中的场所，判成去干活（act）的不真开工、走草稿道：自动道会真改代码、在本机提交，dev 有常驻自动发，演练出来的改动可能被顺带发出去（11-28 合并时补）。
  // 说一句 / 贴表情的照走自动道，出口改投他的私信（演练那句）。
  if (rehearsing(config, venue) && action === 'act') return 'draft'
  // 其余直接出手（aven 12-09 D1 / D2）：要他拍板的（escalate）接话照常从他账号回、要定的事私信他（lib/lark-twin-takeover / lark-routes-intake）；
  // 私聊里别人让动手的照常建单做，安全由执行器权限层兜（12-07）。
  return 'auto'
}
