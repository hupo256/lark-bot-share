/**
 * 代答单落哪条道，在分类落地那一刻定一次（11-29 复查盘分身越权，docs/plan/plan-twin-week-2026-11-28.md 第 2 节）。
 *
 * 原来道只在代答挑选时按旁观判断定一次，之后都只继承 onBehalf：
 *   · 接着分身那句往下说的单（回分身的话 / 同话题前一单是代答单，lib/lark-ingest）不再问道表——twin.batches、分身停了全绕过去；
 *   · 旁观判断读成「回一句」、前台 / 分类器再读成要改 bug 的，照样真开工——演练的场所（twin.rehearse）也真改了代码、在本机提交。
 * 现在每张要以他的身份说话 / 干活的单（代答送进来的、接着代答单往下说的），在分类落地前按前台 / 分类器最后那份读法
 * （落地成什么动作，只看结构字段）加上入口写在单上的场所，问 lib/lark-twin-lanes laneOf。结果写在单上（task.twinLane / twinVenue），
 * 之后落地（lib/lark-intake-resolve twinHoldOf）和出口（lib/lark-outbound-routes senderIdentityOf）只认它。他本人的话、他私聊下的指示不走这里（那是他自己在说）。
 * aven 12-09（docs/plan/plan-bot-finish-work-2026-12-09.md R1）：只出草稿名单、永不自动的类别、降级、私聊动手先给他看都撤了，
 * 旁观判断那份不再拿来「取更严」——要他拍板的由判断的工作单（handler=principal）交给他，接话照常回。
 */
import { chatLabel, headline } from './lark-human-text.mjs'
import { applyIntakeClassification } from './lark-intake-resolve.mjs'
import { listenChatIds } from './lark-chat-activity.mjs'
import { isOnBehalfTask, isTwinDmTask, isTwinFollowUp } from './lark-outbound-routes.mjs'
import { RELEASED_LANE, laneOf, readLaneState, rehearsing, taskVenueOf, twinEnabled } from './lark-twin-lanes.mjs'

// 前台 / 分类器的落地动作 → 分身的五选一（lib/lark-twin-shadow-state SHADOW_ACTIONS）。在副本上跑一遍落地规则（同 lib/lark-front-desk intakeActionOf），
// 不读正文：开工 / 管单（结单、暂停、重开…）→ act；问进度 → reply；拿不准（疑似）→ escalate；自答 / 追问 / 有话的记下了 → reply；只贴表情 → ack；都没有 → silent。纯函数。
export const twinActionOf = (task, cls) => {
  if (!cls) return 'silent'
  const copy = JSON.parse(JSON.stringify({ ...(task || {}), twinLane: null }))
  const out = applyIntakeClassification(copy, { classification: cls, lookup: () => null })
  if (out.actionable || out.ops || out.qaCases || (out.control && out.control !== 'progress')) return 'act'
  if (out.suspected) return 'escalate'
  if (out.selfAnswer || out.askBack || out.control || cls.reply) return 'reply'
  return cls.emoji || cls.social === true ? 'ack' : 'silent'
}
// 记在单上的那一类（日报 / 纠正率按格子数）：只看分类结果的结构字段（decision / command），认不出的按 other。
const CATEGORY_OF_DECISION = Object.freeze({ bug: 'bug', requirement: 'change', api_reply: 'api', question: 'status' })
export const twinCategoryOf = (cls) => (cls?.command ? 'ops' : CATEGORY_OF_DECISION[cls?.decision] || 'other')

// 这张代答单落哪条道。state：分身断点（lib/lark-twin-lanes readLaneState）；listening：补算场所时查听群名单（单上写了 twinVenue 就不调）。
// 返回 { lane, venue, action, category }（category：代答挑选时旁观判断给的那一类，没有按这份读法）。纯函数。
export const intakeTwinLane = ({ task, cls, config = {}, state = {}, listening = () => false }) => {
  const venue = taskVenueOf({ task, dm: isTwinDmTask(task), listening })
  const action = twinActionOf(task, cls)
  const category = task?.twinVerdict?.category || twinCategoryOf(cls)
  // 放行草稿后接着做的单：他回「发」已经点了头（lib/lark-outbound-routes isTwinFollowUp），道记 released，不再按这份读法重判道。
  // 下文单建单时就排上队、道已写好（lib/lark-twin-owes followUpIntakeOf）；这里只兜重新分类的那一下，道照旧 released。
  // 分身停了照旧只看（他的账号不出声）；演练 / 停着时放行本来就没真发，不会有这种单。
  if (isTwinFollowUp(task)) return { lane: twinEnabled(config, state) ? RELEASED_LANE : 'watch', venue, action, category }
  // 前台判不回字、也不挑表情（silent）= 这条转他本人：落地时唯一以他身份做的是贴个 OK 表示看到了（lib/lark-routes-intake seen），按「贴表情」问道。
  const lane = laneOf({ venue, chatId: task?.chatId || null, sender: task?.operator || null, action: action === 'silent' ? 'ack' : action, config, state })
  return { lane, venue, action, category }
}

// 为什么没放到自动道（私信他草稿时说一句；不另做判断，照 laneOf 的先后描述）。
export const laneWhyOf = ({ config = {}, venue, action }) => (rehearsing(config, venue) && action === 'act' ? '这个场所在演练，要动手的先不真开工' : '按道表先给你看')

// 分类落地前定道、写在单上（lib/lark-routes-intake 调；同一张单重判时重新定）。不是代答单 / 他本人的话 / 他私聊下的指示返回 null。
// 返回写上的 { lane, venue, action, category }。deps：readLaneState / listenIds 可注入。
export const stampTwinLane = ({ task, cls, config = {}, store = null, deps = {} }) => {
  if (!task || !cls || !isOnBehalfTask(task) || task.fromPrincipal === true || task.privateOrigin) return null
  const state = (deps.readLaneState || readLaneState)()
  const picked = intakeTwinLane({ task, cls, config, state, listening: () => (deps.listenIds || listenChatIds)().has(task.chatId) })
  const speaks = picked.lane === 'auto' || picked.lane === RELEASED_LANE
  Object.assign(task, { twinLane: picked.lane, twinVenue: picked.venue, twinAction: picked.action, twinCategory: picked.category, ...(speaks ? {} : { twinWhy: laneWhyOf({ config, ...picked }) }) })
  if (speaks) delete task.twinWhy
  store?.upsert?.(task)
  console.log(`[lark-gateway] 代答单 ${task.id} 定道：${picked.venue}·${picked.category}·${picked.action} → ${picked.lane}${task.twinWhy ? `（${task.twinWhy}）` : ''}`)
  return picked
}

// 草稿道的私信（固定格式，他回「就这样回」放那句、回「继续任务 <id> 做」开工）。纯函数。
export const sayTwinLaneHeld = ({ task, where, draft = null }) => [
  `⏸ ${isTwinDmTask(task) ? where : `${task?.operatorName || '有人'}在${where}`}找你：「${headline(task)}」——分身没自动接（${task?.twinWhy || '按道表先给你看'}）。`,
  draft ? `想替你回的这句（没问题回「就这样回」原样从你的账号发；要改直接告诉我怎么回）：\n${draft}` : null,
  task?.twinAction === 'act' ? `要我接着做回「继续任务 ${task.id} 做」，不用管回「取消任务 ${task.id}」。` : null,
].filter(Boolean).join('\n')

// 落地：道表给的不是自动道（lib/lark-intake-resolve 已把单挂成待放行 / 静默结掉，返回 twinHold）。挂着的「收到」撤掉不发；
// 草稿道把前台写的那句记成扣下的草稿（「就这样回」放它，回复义务不算答过）、私信他一条；只看道什么都不说。say：lib/lark-routes-intake 那组出口。
export const landTwinHold = async ({ config = {}, store, task, say, log = () => {} }) => {
  await say.flush({ config, store, task, reply: null, send: false, reason: `twin_${task.twinLane}` })
  if (task.twinLane !== 'draft') {
    log(`代答单按道表只看，不出声（${task.twinVenue || '-'}）`)
    return { ignored: true, twinLane: task.twinLane }
  }
  const draft = task.intake?.classification?.reply || null
  // 有草稿的由出口记成扣下的草稿（私信 kind=held 的 commit=hold，12-01 C5）。
  const sent = await say.principal({ config, store, text: sayTwinLaneHeld({ task, where: chatLabel(task, { chatNames: config.chatNames || {} }), draft }), taskId: task.id, kind: 'held', voiced: true, ...(draft ? { held: { task, text: draft, reason: `分身道表：${task.twinWhy || '草稿道'}` } } : {}) })
  log(`代答单按道表走草稿道（${task.twinWhy || '-'}），私信负责人${sent?.ok ? '' : '（没发出去）'}${draft ? `：${draft.slice(0, 60)}` : ''}`)
  return { held: true, twinLane: 'draft' }
}
