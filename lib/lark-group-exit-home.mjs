/**
 * 出口的去向和放不放行（lib/lark-group-exit 按体量预算拆出，12-10）：这句真正发去哪（exitHome）、为什么不能从他的账号出声（twinHeldWhy / exitHeldWhy）、
 * bug 单这一轮欠群里的那句（bugRoundAskOf）。只判断、不发；发话仍只在 lib/lark-group-exit。
 */
import { listenChatIds } from './lark-chat-activity.mjs'
import { BUG_GROUP_PHASES, BUG_ROUND_PHASE, exitTaskFor, isBugTableTask, isGroupConversation, isOnBehalfTask, isTwinDmTask, mayTwinSpeak, originExitOf, principalOnlyTarget, senderIdentityOf } from './lark-outbound-routes.mjs'
import { SENT_LOOKBACK_MS, listOutbox } from './lark-outbox.mjs'
import { promisedRoundOf } from './lark-round-ask.mjs'
import { externalChatIds, rehearsing, taskVenueOf, twinOpen } from './lark-twin-lanes.mjs'
import { webSendOpen } from './lark-web-send.mjs'

// bug 单这一轮欠群里的那句话（去向表 BUG_ROUND_PHASE，aven 11-28）：项目群里的 bug 单、本代是别人一句话续起来的、bot 对那句话回过字许了下文
//（lib/lark-round-ask promisedRoundOf，读这个会话的发件簿）。返回那句话（roundAsk）或 null。交付（lib/lark-delivery）和下面的最后一道防线都问这里。
export const bugRoundAskOf = (task, { entries = null, now = Date.now() } = {}) => {
  if (!isBugTableTask(task) || !isGroupConversation(task) || !task?.roundAsk) return null
  try {
    return promisedRoundOf(task, entries || listOutbox({ chatId: task.chatId, sinceMs: now - SENT_LOOKBACK_MS }))
  } catch {
    return null
  }
}

// 别人私聊负责人、分身代答的单：去向表 isTwinDmTask（同一个判断只留那一份，这里是别名）。
export const twinDm = isTwinDmTask
// 外场的代答单：bot 读不到这个会话（私聊、bot 不在的群）——入口建单时写的结构字段 twinOutside（lib/lark-ingest）；代答的私聊单一定是外场。
// 代答单的场所：读入口写在单上的 twinVenue（lib/lark-twin-lanes taskVenueOf；老单没写的才按结构 + 听群名单补算）。
const twinVenueOf = (task, listenIds = listenChatIds) => taskVenueOf({ task, dm: twinDm(task), listening: () => listenIds().has(task?.chatId) })
// 这张代答单现在为什么不能从他的账号出声：'lane' 单上没写能说话的道（道表给的是草稿 / 只看，或老单没写道）/ 'paused' 分身停着 /
// 'rehearse' 这个场所在演练 / null 能发。表情（reactAsPrincipal / reactOnTask）同问。task：问的是一张单（看道、场所读单上的）；
// 不给 task 的（代答挑选贴表情：道表刚判过自动道）给 venue 函数。deps 可注入 twinOpen / listenIds。
export const twinHeldWhy = ({ config, task = null, venue = () => twinVenueOf(task, deps.listenIds), deps = {} }) => (task && !mayTwinSpeak(task) ? 'lane'
  : !(deps.twinOpen || twinOpen)(config) ? 'paused' : config?.twin?.rehearse?.length && rehearsing(config, venue()) ? 'rehearse' : null)
// 这句要以分身身份发到原会话、现在为什么不能发（exitHome 与 reactOnTask 共用）：代答单按 twinHeldWhy（道 / 停 / 演练）；
// 其余要从他账号发的群消息（aven 12-01「出口统一是分身，关掉 bot 发信息、回群」，去向表 senderIdentityOf）只看分身停没停——
// 不按道表（那是代答单「替他接的话该不该自动回」）、不按演练（演练按代答单的场所 twinVenue 判）。停着就扣下改投他私信，不退回 bot 发群。
// 已知的外部群（lib/lark-twin-lanes externalChatIds）从他账号发一定被拒：不去试，直接 'denied' 改投他私信让他复制过去——
// 放行（回了「发」/「就这样回」）也一样，飞书不认（aven 12-01：公司禁了对外共享）。没记成外部群的照常发，被拒了 sendReply 那里同样改投。
// 只拦发话（exitHome），不拦贴表情（reactOnTask）：外部群里他账号贴表情飞书是放行的。
// aven 12-09 撤了「被纠正一条整格退回草稿道」（docs/plan/plan-bot-finish-work-2026-12-09.md R1）：出口不再按纠正记录扣话，纠正率只在日报看。
// 例外：开了网页发送的（配置 twin.webSend，lib/lark-web-send，aven 12-10）不算发不了，话 / 图片 / 文件都从网页版发；网页也没发成的由发送处改投他私信。
const sendHeldWhy = ({ config, task, deps = {} }) => {
  if (senderIdentityOf(task) === 'user' && !webSendOpen({ config, chatId: task?.chatId }) && (deps.externalChatIds || externalChatIds)().has(task?.chatId)) return 'denied'
  return exitHeldWhy({ config, task, deps })
}
export const exitHeldWhy = ({ config, task, deps = {} }) => (isOnBehalfTask(task) ? twinHeldWhy({ config, task, deps })
  : senderIdentityOf(task) === 'user' && !(deps.twinOpen || twinOpen)(config) ? 'paused' : null)
// 他亲口放行的那几种：草稿放行（twin_release）、扣下的回话他说「就这样回」（held_release）。
export const APPROVED_PHASES = new Set(['twin_release', 'held_release'])
export const HELD_REASON = { lane: '按分身道表要你定，没放到自动道', paused: '分身停着', rehearse: '演练中，不从他的账号发', denied: '你的账号在这个会话里发不了（外部群等，飞书拒了）' }

// 去向表的最后一道防线（sendReply 与文件出口共用）：真正发出去时用哪个任务。返回 { task } 或 { task: null, refused }。
//   · 只私信负责人的任务（去向表整行没有一格发原会话、原会话就是负责人私信：部署复测，aven 11-13）：不管 chatId 现在指着哪，都落到他的私信；
//     没配负责人不发。11-13 PR-02374：复测单建时 chatId 已是私信，状态回写按项目号把它改投进了项目群，6 条结论发到了群里。
//   · bug 表工作流不往群里发（aven 11-13；去向表里它整行没有一格发原会话）：这里兜底，新出口漏判也发不出去。
export const exitHome = ({ task, config, what, deps = {} }) => {
  const exit = originExitOf(task)
  const refuse = (reason) => {
    console.log(`[lark-gateway] ${reason} ${what} ${task?.id || ''}`)
    return { task: null, refused: { ok: false, messageId: null, gated: true, reason, via: null } }
  }
  // bug 单群里静默；只放行两种，且只进项目群：等别人给信息时的待确认文档（BUG_GROUP_PHASES）、
  // 群里一句话续起来又许过下文的那一轮的回话（BUG_ROUND_PHASE，只许回在那句话下面）。
  if (exit === 'closed') {
    const open = isBugTableTask(task) && isGroupConversation(task) && (BUG_GROUP_PHASES.has(what) || (what === BUG_ROUND_PHASE && bugRoundAskOf(task)?.messageId === task.replyTarget?.messageId))
    return open ? { task } : refuse('bug 工作流静默，不发群')
  }
  // 分身替负责人接的单、分身却停了（他说了「分身停」/ 配置关了），或这张单的场所在演练（twin.rehearse）：这句不从他的账号发、也不进原会话，
  // 改投他的私信（bot 身份），由他自己定回不回。heldTwin = 为什么（paused / rehearse），文案按它分。
  // 单上没写能说话的道（'lane'：道表给的草稿 / 只看，老单没写道）同样不以他的身份出声，改投他私信（11-29 复查）。
  // 他亲口放行的（回了「发」/「就这样回」）不再按演练拦：演练是「自动发的话先给他看」，他看过、点了头就是他本人的决定
  //（aven 11-30 10:22 / 10:40：外部群两条草稿回了「发」，只回了「演练中，没真发」）。分身停着、单上没写能说话的道照旧拦。
  // aven 12-01：不是代答单、但要从他账号发到群里的（senderIdentityOf）也一样，分身停着就改投私信（exitHeldWhy）。
  const why = exit !== 'principal' ? sendHeldWhy({ config, task, deps }) : null
  const heldWhy = why === 'rehearse' && APPROVED_PHASES.has(what) ? null : why
  if (heldWhy) {
    const held = principalOnlyTarget({ ...task, onBehalf: null }, config)
    return held ? { task: held, heldTwin: heldWhy } : refuse({ denied: '外部群他账号发不了、没配 notifyOpenId，不发', rehearse: '演练中、没配 notifyOpenId，不发', lane: '代答单没放到自动道、没配 notifyOpenId，不发' }[heldWhy] || '分身停了、没配 notifyOpenId，不发')
  }
  if (exit !== 'principal') return { task: task || {} }
  const home = exitTaskFor(task, config)
  return home ? { task: home } : refuse('只私信负责人，没配 notifyOpenId，不发')
}
