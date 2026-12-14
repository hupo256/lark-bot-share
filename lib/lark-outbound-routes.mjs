/**
 * 任务消息去向表（加固计划 2026-11-14 第六节 D）：任务类型 × 状态 → 发到哪、能用哪些形式。「发不发、发到哪」只在这里声明，
 * lark-delivery / lark-group-exit / lark-status / lark-deploy-watch / lark-api-doc / lark-api-blocker 都查它，不各写各的判断。
 * 11-13 的漏：部署复测建单时 chatId 设成了负责人私信，状态回写又按项目号把它改投回项目群，6 条复测结论进了群——规则散在七个文件，改一处漏一处。
 *
 * 和 lib/lark-group-phases.mjs 的分工（两张表不重叠，本表引用阶段表）：
 *   · 本表管「哪类任务、在哪个状态，消息去哪、能用哪些形式」；
 *   · 阶段表管「每种消息（phase）怎么发」：超长转不转文档、出口闸怎么去重、回复原消息还是直发、登不登记回执。
 *   本表每种形式用阶段表的哪个 phase 见 FORM_PHASES，加载时对一遍：phase 在阶段表里、是回复原消息的；有格子允许带细节文档时，结论的 phase 必须是超长转文档的。
 *
 * 不按任务类型 × 状态、但同样是「发到哪」的几条，写在本文件末尾「表外的去向」一段（11-21 计划第 6 步：33 处定去向的判断逐一核过，
 * 能问本模块的都改问本模块，调用方不再各写 if）：按交付物定的（日报 / 分身不说话、运维只私信）、负责人私聊指示、过程中的话、控制通道回话、
 * 文件后面那一句、日报 / 部署进展回到哪、外部投进来的单落哪、私信负责人落哪（含 bug 表轮询进程的告警）。
 * 「收到」「记下了」、疑似、催办这些不是任务结束的消息走 sendReply / sendPrincipalNote（阶段表 + 出口最后一道防线照管），去不去原会话同样问本模块。
 *
 * 约束同阶段表：每一格每一列必填、没有默认值；加载时校验，缺行 / 缺格 / 缺列 / 值不合法直接抛错（bot 起不来、单测红）。
 * 纯数据 + 纯函数，不碰 IO。
 */

import { GROUP_PHASES } from './lark-group-phases.mjs'
import { RELEASED_LANE, TWIN_SPEAK_LANES } from './lark-twin-lanes.mjs'
import { OUTBOUND_END_STATUSES } from './lark-task-status.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'

// ── 行：任务类型 ──────────────────────────────────────────

// bug 表来的单只在 lib/lark-task-kind 判一次（12-01 C2），这里转出口，旧引用不变。
export { isBugTableTask }
// bug 单群里静默，只有这两种能进项目群：等别人给信息时的待确认文档 + 话题里 @ 人（lib/lark-bug-confirm-doc，aven 11-24）。
export const BUG_GROUP_PHASES = Object.freeze(new Set(['bug_confirm_file', 'bug_confirm']))
// 另有一种回话（aven 11-28）：这一轮是群里某个人一句话续起来的（task.roundAsk）、bot 对那句话回过字许了下文——结论除了写表，回一两句到那句话下面。
// 轮询建的、没人在群里等的、对方拍板 bot 只贴了表情的照旧静默。够不够格由出口判（lib/lark-group-exit bugRoundAskOf，要读发件簿），只许回在那句话下面。
export const BUG_ROUND_PHASE = 'round_answer'
// bug 表记录下的评论（lib/lark-group-exit sendBugComment）：不是群消息，是 bug 单在表里对人说的话（叫测试复验、分诊结论 @ 人、评论 @bot 的回话）。
// bug_comment 在记录下新发一条；bug_comment_reply 回在某条评论楼里。去向就是那条记录，会话在发件簿里记成 bugCommentChatOf（每张表一个）。
export const BUG_COMMENT_PHASES = Object.freeze(new Set(['bug_comment', 'bug_comment_reply']))
export const BUG_COMMENT_CHANNEL = 'bug_comment'
export const bugCommentChatOf = (bug = {}) => (bug?.appToken ? `bitable:${bug.appToken}` : null)
// 私信形态：p2p 会话（chat_id 是 oc_ 的 p2p 群，老任务 / 手工投递的是 ou_）或入口是私信。
export const isDmOriginTask = (task) => task?.chatType === 'p2p' || task?.intake?.trigger === 'dm' || String(task?.chatId || '').startsWith('ou_')
// 私信形态有两种，别混（aven 11-28 批 2）：
//   · 负责人自己私信 bot 发起的（isOwnDmTask）：原会话就是他的私信、他本人在等结论——「私信发起的不扣草稿 / 不催 / 不算群里的事」说的都是它；
//   · 别人私聊负责人、分身替他接的（isTwinDmTask，task.onBehalf 见文件末「用谁的账号发」）：对方在等，bot 不在那个会话里，话从他的账号发——按群任务对待。
// 各处要问「是不是他自己发起的」用 isOwnDmTask，不要直接用 isDmOriginTask（它只说会话形态：不开话题、不 @ 人）。
export const isOnBehalfTask = (task) => task?.onBehalf === 'principal'
export const isTwinDmTask = (task) => isDmOriginTask(task) && isOnBehalfTask(task)
export const isOwnDmTask = (task) => isDmOriginTask(task) && !isOnBehalfTask(task)

// 这条消息是不是发在群里（不是私信形态的 oc_ 会话）：「群里回人一律开话题回」「群里才 @ 当事人 / 被等的人」都按它，只有出口和催办问。
export const isGroupConversation = (task) => String(task?.chatId || '').startsWith('oc_') && !isDmOriginTask(task)

// 回复要不要开话题（--reply-in-thread）：群里一律开；私信形态一律不开——哪怕原消息带着话题标记（有过一次：私聊里分身回在话题里，
// 对方手机端版本旧，通知只剩「The current version doesn't support viewing this message」）。出口回字 / 回图都只问它。
export const repliesInThread = (task) => isGroupConversation(task) || (!isDmOriginTask(task) && Boolean(task?.replyTarget?.inThread))

// 会话手发后登记的「在等别人回」单（建单在 lib/lark-session-wait）：任务库、控制通道、催办都按它认，只在这里定一次。
export const SESSION_WAIT_SOURCE = 'session-wait'
export const isSessionWaitTask = (task) => task?.source === SESSION_WAIT_SOURCE

// 先命中先算：bug 表 > 会话登记的在等 > 部署复测 > QA 实跑 > 代答的私聊 > 来源是不是 Lark 消息 × 会话是不是私信形态。
export const taskKindOf = (task) => {
  if (isBugTableTask(task)) return 'bug'
  if (isSessionWaitTask(task)) return 'session_wait'
  if (task?.deployRetest) return 'retest'
  if (task?.qaRun) return 'qa_run'
  if (isTwinDmTask(task)) return 'twin_dm'
  const dm = isDmOriginTask(task)
  if (task?.source === 'lark') return dm ? 'dm' : 'group'
  // 系统 / CLI 建的单（写明了 source）把去处定成私信的：按私信任务留在这个私信，带项目号也不改道进项目群
  //（aven 11-14 收表时盘出的漏，和 11-13 复测结论进群同一类）。只有没写 source 的旧任务才按回落私信改道。
  if (dm && task?.source) return 'dm'
  return dm ? 'external_dm' : 'external'
}

// 状态（列）：开始回执 + 五种会发消息的结束 / 挂起状态。
// 结束 / 挂起态的定义在 lib/lark-task-status；这里加上开始回执 start（它不是任务状态）。
export const OUTBOUND_STATES = Object.freeze(['start', ...OUTBOUND_END_STATUSES])
export const OUTBOUND_END_STATES = OUTBOUND_END_STATUSES

// 行头 home——这类任务的「原会话」在哪：
//   source     来源会话（人说话的群 / 话题 / 私信）；chatId 不改道（正文带别的项目号也不改）。
//   project    没有来源会话：发之前按项目号改道到项目群，解析不到留在建单时的 chatId。
//   principal  负责人私信：建单就落在私信；之后 chatId 被改投成群，出口也拉回私信（没配负责人就不发）。
export const HOME_VALUES = Object.freeze(['source', 'project', 'principal'])

// 格子的列 → 合法取值。
//   to          origin 发原会话（回原消息 / 原话题；内容上判了不该发的——没写回复、没做成的草稿、执行侧判无事可说——改私信负责人）；
//               principal 只私信负责人，原会话一条不发；none 哪都不发。开始回执只有 principal / none。
//   hold        没做成 / 没提交的回答先扣下：草稿私信负责人，他回「就这样回」再发原会话。false = 不扣，直接发。
//   copy        原会话发完，另私信负责人一句（✅ 群里已回 / 替你答了 / 你的事项 / 接着做的有结论了）。
//   doc         结论可以带细节文档（「摘要 + 飞书文档链接」）。
//   apiDoc      接口对接文档形式：md 文件单发，再在文件的话题里回一句。
//   apiBlocker  接口联调阻塞形式：报错截图单发，再在截图的话题里回加粗首行 + 说明。
//   ask         在原会话 @ 责任人要材料。
export const ROUTE_COLUMNS = Object.freeze({
  to: ['origin', 'principal', 'none'],
  hold: [true, false],
  copy: [true, false],
  doc: [true, false],
  apiDoc: [true, false],
  apiBlocker: [true, false],
  ask: [true, false],
})

// 形式 → 阶段表里的 phase（怎么发看 lib/lark-group-phases.mjs）。
export const FORM_PHASES = Object.freeze({ conclusion: 'done', ask: 'blocked_ask', apiDoc: 'api_doc', apiBlocker: 'api_blocker' })

const NONE = { to: 'none', hold: false, copy: false, doc: false, apiDoc: false, apiBlocker: false, ask: false }
// 只私信负责人一句（开始了 / 没做成 / 卡住要什么）。
const NOTE = { ...NONE, to: 'principal' }

const TABLE = {
  // Lark 群里 @bot / 回复 bot 发起的：结果回原群 / 原话题；报告类（做完、不用改、代答）可转「摘要 + 文档链接」。
  group: {
    label: '普通群任务',
    home: 'source',
    cells: {
      start: NOTE,
      done: { to: 'origin', hold: false, copy: true, doc: true, apiDoc: true, apiBlocker: false, ask: false },
      no_change_needed: { to: 'origin', hold: false, copy: true, doc: true, apiDoc: true, apiBlocker: false, ask: false },
      failed: { to: 'origin', hold: true, copy: true, doc: true, apiDoc: true, apiBlocker: false, ask: false },
      blocked: { to: 'origin', hold: true, copy: true, doc: true, apiDoc: true, apiBlocker: true, ask: true },
      waiting_confirmation: { to: 'origin', hold: true, copy: true, doc: true, apiDoc: true, apiBlocker: true, ask: true },
    },
  },
  // 负责人自己私信 bot 发起的（isOwnDmTask）：回私信。「原会话」就是他的私信，不扣草稿、不另发一条、不 @ 人要材料；开始不知会（他在等结论）。
  dm: {
    label: '私信任务',
    home: 'source',
    cells: {
      start: NONE,
      done: { to: 'origin', hold: false, copy: false, doc: true, apiDoc: true, apiBlocker: false, ask: false },
      no_change_needed: { to: 'origin', hold: false, copy: false, doc: true, apiDoc: true, apiBlocker: false, ask: false },
      failed: { to: 'origin', hold: false, copy: false, doc: true, apiDoc: true, apiBlocker: false, ask: false },
      blocked: { to: 'origin', hold: false, copy: false, doc: true, apiDoc: true, apiBlocker: false, ask: false },
      waiting_confirmation: { to: 'origin', hold: false, copy: false, doc: true, apiDoc: true, apiBlocker: false, ask: false },
    },
  },
  // 别人私聊负责人、分身替他接的（aven 11-28 批 2）：对方在等、话从他的账号发，所以同普通群任务——没做成 / 卡住的先扣草稿私信他，他回「就这样回」
  // 才从他的账号发回那个私聊；发完另私信他一句。私聊里不 @ 人要材料、不发对接文档 / 联调阻塞（那是项目群里的形式）。
  // 原来落在上面「私信任务」一行：没做成的话直接从他的账号发给对方，他本人不知道。
  twin_dm: {
    label: '代答的私聊（别人私聊负责人）',
    home: 'source',
    cells: {
      start: NOTE,
      done: { to: 'origin', hold: false, copy: true, doc: true, apiDoc: false, apiBlocker: false, ask: false },
      no_change_needed: { to: 'origin', hold: false, copy: true, doc: true, apiDoc: false, apiBlocker: false, ask: false },
      failed: { to: 'origin', hold: true, copy: true, doc: true, apiDoc: false, apiBlocker: false, ask: false },
      blocked: { to: 'origin', hold: true, copy: true, doc: true, apiDoc: false, apiBlocker: false, ask: false },
      waiting_confirmation: { to: 'origin', hold: true, copy: true, doc: true, apiDoc: false, apiBlocker: false, ask: false },
    },
  },
  // bug 表来的（aven 11-13「BUG 的处理工作流尽量静默处理」）：群里一条不发；做完 / 不用改不说话（不归前端的由 lib/lark-bug-handoff
  // 改负责RD + 备注）；没做成 / 卡住只私信负责人。P0 的「修好—部署—复测通过」由部署复测那一行报。
  // 表外的两种进群：待确认文档（BUG_GROUP_PHASES）、群里一句话续起来又许过下文的那一轮的回话（BUG_ROUND_PHASE）。
  bug: {
    label: 'bug 表任务',
    home: 'project',
    cells: { start: NONE, done: NONE, no_change_needed: NONE, failed: NOTE, blocked: NOTE, waiting_confirmation: NOTE },
  },
  // 部署 dev / test / pre 后的复测（lib/lark-deploy-watch buildRetestTask；aven 11-13「部署后跑测试的结果不要发群了」）：
  // 结论只私信负责人，不建细节文档；开始不知会（「部署好了，开始复测」已由部署等待说过）。
  retest: {
    label: '部署复测',
    home: 'principal',
    cells: {
      start: NONE,
      done: { to: 'principal', hold: false, copy: false, doc: false, apiDoc: true, apiBlocker: false, ask: false },
      no_change_needed: { to: 'principal', hold: false, copy: false, doc: false, apiDoc: true, apiBlocker: false, ask: false },
      failed: { to: 'principal', hold: false, copy: false, doc: false, apiDoc: true, apiBlocker: false, ask: false },
      blocked: { to: 'principal', hold: false, copy: false, doc: false, apiDoc: true, apiBlocker: false, ask: false },
      waiting_confirmation: { to: 'principal', hold: false, copy: false, doc: false, apiDoc: true, apiBlocker: false, ask: false },
    },
  },
  // QA 用例实跑（lib/lark-qa-run.mjs，aven 11-16「报告跑的结果私发我，我决定要不要发群」）：准备活动 / 用例检查 / 各执行批都是系统单，
  // 一条都不发——结论由编排器收齐后汇总成一份报告私信负责人；没做成的批也由编排器记成「没跑通」写进报告。
  qa_run: {
    label: 'QA 用例实跑',
    home: 'principal',
    cells: { start: NONE, done: NONE, no_change_needed: NONE, failed: NONE, blocked: NONE, waiting_confirmation: NONE },
  },
  // 会话手发的对接文档 / 联调阻塞登记的「在等别人回」（lib/lark-session-wait，aven 11-28 批 3）：没有活要跑，只等被 @ 的人在话题里回。
  // 挂起那两格许在原会话 @ 人——挂起催办据此第 1 轮回到原话题催他、第 2 轮私信负责人（reminderTargetFor）；不扣草稿、不另私信、不发文档。
  // 其余格子都不发：它不会开跑、不会出结论，结掉（他回了 / 催满了）不说话。
  session_wait: {
    label: '会话登记的在等别人回',
    home: 'source',
    cells: {
      start: NONE,
      done: NONE,
      no_change_needed: NONE,
      failed: NONE,
      blocked: { ...NONE, to: 'origin', ask: true },
      waiting_confirmation: { ...NONE, to: 'origin', ask: true },
    },
  },
  // 不是 Lark 消息发起的（定时、CLI、系统建的单、没 source 的旧任务），落在群里：先改道到项目群，之后同普通群任务。
  external: {
    label: '非 lark 来源任务（群）',
    home: 'project',
    cells: {
      start: NOTE,
      done: { to: 'origin', hold: false, copy: true, doc: true, apiDoc: true, apiBlocker: false, ask: false },
      no_change_needed: { to: 'origin', hold: false, copy: true, doc: true, apiDoc: true, apiBlocker: false, ask: false },
      failed: { to: 'origin', hold: true, copy: true, doc: true, apiDoc: true, apiBlocker: false, ask: false },
      blocked: { to: 'origin', hold: true, copy: true, doc: true, apiDoc: true, apiBlocker: true, ask: true },
      waiting_confirmation: { to: 'origin', hold: true, copy: true, doc: true, apiDoc: true, apiBlocker: true, ask: true },
    },
  },
  // 没写 source 的旧任务、会话是私信形态（chatId 是 ou_：入队时 bot 没进群、冻结成了 operator 私聊）：带项目号的照样先改道，之后同私信任务。
  // 写明了 source 的系统 / CLI 单落在私信的不算这一行，按私信任务留在原私信（见 taskKindOf）。
  external_dm: {
    label: '没 source 的旧任务（私信形态）',
    home: 'project',
    cells: {
      start: NONE,
      done: { to: 'origin', hold: false, copy: false, doc: true, apiDoc: true, apiBlocker: false, ask: false },
      no_change_needed: { to: 'origin', hold: false, copy: false, doc: true, apiDoc: true, apiBlocker: false, ask: false },
      failed: { to: 'origin', hold: false, copy: false, doc: true, apiDoc: true, apiBlocker: false, ask: false },
      blocked: { to: 'origin', hold: false, copy: false, doc: true, apiDoc: true, apiBlocker: false, ask: false },
      waiting_confirmation: { to: 'origin', hold: false, copy: false, doc: true, apiDoc: true, apiBlocker: false, ask: false },
    },
  },
}

const FLAGS = Object.keys(ROUTE_COLUMNS).filter((column) => column !== 'to')

// 校验整张表（纯函数，单测直接喂坏表）：行头合法、每个状态一格、每格每列合法、不许多出表外的列；不发的格子不能带形式；
// 开始回执不发原会话；用到的形式在阶段表里都有对应 phase。
export const validateRouteTable = (table, phases = GROUP_PHASES) => {
  const errors = []
  for (const [kind, row] of Object.entries(table)) {
    if (!HOME_VALUES.includes(row?.home)) errors.push(`${kind}.home = ${row?.home} 不合法（合法值：${HOME_VALUES.join(' / ')}）`)
    for (const state of Object.keys(row?.cells || {})) if (!OUTBOUND_STATES.includes(state)) errors.push(`${kind} 多了表外的状态 ${state}：先在 OUTBOUND_STATES 登记`)
    for (const state of OUTBOUND_STATES) {
      const cell = row?.cells?.[state]
      if (!cell) {
        errors.push(`${kind} 缺格 ${state}`)
        continue
      }
      for (const [column, allowed] of Object.entries(ROUTE_COLUMNS)) {
        if (!(column in cell)) errors.push(`${kind}.${state} 缺列 ${column}（合法值：${allowed.join(' / ')}）`)
        else if (!allowed.includes(cell[column])) errors.push(`${kind}.${state}.${column} = ${cell[column]} 不合法（合法值：${allowed.join(' / ')}）`)
      }
      for (const column of Object.keys(cell)) if (!(column in ROUTE_COLUMNS)) errors.push(`${kind}.${state} 多了表外的列 ${column}：先在 ROUTE_COLUMNS 登记`)
      const forms = FLAGS.filter((column) => cell[column] === true)
      if (cell.to === 'none' && forms.length) errors.push(`${kind}.${state} 不发（none）却开了 ${forms.join(' / ')}`)
      if (state === 'start' && cell.to === 'origin') errors.push(`${kind}.start 开始回执不发原会话（只能 principal / none）`)
    }
  }
  const cells = Object.values(table).flatMap((row) => Object.values(row?.cells || {}))
  for (const [form, phase] of Object.entries(FORM_PHASES)) {
    if (!phases[phase]) errors.push(`形式 ${form} 的 phase ${phase} 不在阶段表（lib/lark-group-phases.mjs）`)
    else if (phases[phase].anchor !== 'reply_origin') errors.push(`形式 ${form} 的 phase ${phase} 不是回复原消息（anchor = ${phases[phase].anchor}）`)
  }
  if (cells.some((cell) => cell?.doc === true) && phases[FORM_PHASES.conclusion]?.overflow !== 'to_doc') errors.push(`有格子允许带细节文档，但结论的 phase ${FORM_PHASES.conclusion} 在阶段表里不是超长转文档`)
  return errors
}

const tableErrors = validateRouteTable(TABLE)
if (tableErrors.length) throw new Error(`消息去向表不完整：${tableErrors.join('；')}`)

const freezeRow = (row) => Object.freeze({ ...row, cells: Object.freeze(Object.fromEntries(Object.entries(row.cells).map(([state, cell]) => [state, Object.freeze({ ...cell })]))) })
export const OUTBOUND_ROUTES = Object.freeze(Object.fromEntries(Object.entries(TABLE).map(([kind, row]) => [kind, freezeRow(row)])))
export const TASK_KINDS = Object.freeze(Object.keys(OUTBOUND_ROUTES))

// ── 查表 ──────────────────────────────────────────────────

// 这个任务在这个状态的那一格；表里没有的状态返回 null（调用方拒发）。
export const outboundRouteFor = (task, state) => OUTBOUND_ROUTES[taskKindOf(task)].cells[state] || null

export const homeOf = (task) => OUTBOUND_ROUTES[taskKindOf(task)].home

// 整行有没有哪一格允许这种形式（不看状态的调用方用：lark-api-doc / lark-api-blocker 被直接调用时）。
export const kindAllowsForm = (task, form) => Object.values(OUTBOUND_ROUTES[taskKindOf(task)].cells).some((cell) => cell[form] === true)

// 原会话出口（sendReply 的最后一道防线，不看状态）：整行有一格发原会话 → open；
// 一格都没有、原会话就是负责人私信 → principal（拉回私信再发）；一格都没有、原会话在别处 → closed（拒发，bug 表静默）。
export const originExitOf = (task) => {
  const row = OUTBOUND_ROUTES[taskKindOf(task)]
  if (Object.values(row.cells).some((cell) => cell.to === 'origin')) return 'open'
  return row.home === 'principal' ? 'principal' : 'closed'
}

// 私信负责人落哪（lib/lark-group-exit sendPrincipalNote 与下面的「只私信」，网关 / worker / bug 表轮询三个进程共用）：只落 config.notifyOpenId。
// 不往群里回落：bug 表轮询原来按「myOpenId → bugTable.chatId → allowedChatIds[0]」找告警的收信方，后两个是群，没配负责人时告警会发进群；
// 现在没配 notifyOpenId 就不发（出口打一行日志），和 worker 的自愈私信同一口径（11-21 第 6 步）。
export const principalChatOf = (config = {}) => config?.notifyOpenId || null

// 只私信负责人的任务落到他的私信：chatId 被改投成群（或存的就是群）也拉回来，不回复群消息、不挂话题；没配负责人返回 null（宁可不发也不进群）。
export const principalOnlyTarget = (task, config = {}) => {
  const to = principalChatOf(config)
  if (!to) return null
  if (task.chatId === to) return task
  return { ...task, chatId: to, chatType: 'p2p', messageId: null, replyTarget: null, threadRootId: null }
}

// 真正发出去时用的任务（sendReply 与文件 / 图片这类不经 sendReply 的出口共用）：只私信的拉回私信，其余原样；null = 不许发。
export const exitTaskFor = (task, config = {}) => (originExitOf(task) === 'principal' ? principalOnlyTarget(task, config) : task)

// 建单时这类任务的会话落在哪（lark-deploy-watch 建复测单）：home=principal 的落负责人私信，没配负责人才退回来源会话。
export const homeChatIdFor = ({ kind, config = {}, sourceChatId = null }) => (OUTBOUND_ROUTES[kind].home === 'principal' ? config.notifyOpenId || sourceChatId : sourceChatId)

// 挂起催办发到哪（lib/lark-parked-reminder，按任务当前的挂起状态那一格）：许在原会话 @ 人要材料的格子（ask）→ 第 1 轮在原会话催、之后私信负责人；
// 只私信负责人的格子（bug 表：群里静默）→ 每轮都私信他；其余（私信发起的：他自己在等；哪都不发的）不催。返回 origin / principal / none。
// 会话是私信形态的（chatId 是 ou_ / p2p，含建单时回落到负责人私聊的 bug 表单、部署复测）和负责人私聊指示一律不催：原来写在催办那边的
// isNeverNagged 里，11-21 收进这里（口径不变）。代答的私聊同样不催：不在别人的私聊里催，停下来时草稿 / 原因已经私信过他。
export const reminderTargetFor = (task, round) => {
  if (isDmOriginTask(task) || isPrivateInstruction(task)) return 'none'
  const cell = outboundRouteFor(task, task?.status)
  if (!cell) return 'none'
  if (cell.ask) return round === 1 ? 'origin' : 'principal'
  return cell.to === 'principal' ? 'principal' : 'none'
}

// ── 表外的去向（不按任务类型 × 状态；调用方只问这里，不自己判群 / 私信）──────────────

// 按交付物定、压过任务类型那一行的（lib/lark-delivery deliverOutcome，不看状态）：
//   silent     日报（daily）worker 自己私发、分身旁观打分（twin）worker 自己私信提醒、读 aven 亲口说的那句（said_promise，lib/lark-said-promise）只登记不说话，出口不说话；
//   principal  运维（ops，发环境 / 发 pre 邮件）的结果只私信负责人。
// 先后照旧：silent 先于去向表那一格看；principal 在那一格判过「哪都不发 / bug 表只私信」之后才看。
export const DELIVERABLE_EXITS = Object.freeze({ daily: 'silent', twin: 'silent', said_promise: 'silent', ops: 'principal' })
export const deliverableExitOf = (deliverable) => (Object.hasOwn(DELIVERABLE_EXITS, deliverable || '') ? DELIVERABLE_EXITS[deliverable] : null)

// 负责人私信里对一条群任务说的话（task.privateOrigin，lib/lark-principal-channel）：单子落在被锚的那条群消息上，但群里没人在等这一句——
//   · 「收到」「记下了」不回群（intakeReplyTargetFor）；他明说了怎么回群的，那句按他的话回到被锚的群消息下（principalRelayOf）——
//     这句就是那条群消息的下文：带上 answerFor，发成了出口把那条消息的回复义务一并结掉（原来只记在私信那条的 id 上，
//     群里那条一直停在「许诺了没下文」，lib/lark-close-say 会当它还欠着）；
//   · 变成运维单（发 pre 邮件）时整单归回他那条私信：发令人是他、回执 / 结果在私信（privateInstructionHomeOf）。
export const isPrivateInstruction = (task) => Boolean(task?.privateOrigin)
export const intakeReplyTargetFor = (task) => (isPrivateInstruction(task) ? 'none' : 'origin')
export const principalRelayOf = (task) => {
  const answers = [...new Set([...(task.answerFor || []), task.privateOrigin?.anchorId, task.replyTarget?.messageId].filter(Boolean))]
  return { ...task, privateOrigin: null, ...(answers.length ? { answerFor: answers } : {}) }
}
// 归回他的私信后是 bot 对他说：锚点是分身接的单时带过来的 onBehalf 一并去掉（不然会从他的账号发进他和 bot 的私信）。
export const privateInstructionHomeOf = (task) => ({ chatId: task.privateOrigin.chatId, chatType: 'p2p', operator: task.privateOrigin.senderOpenId, replyTarget: { messageId: task.id, inThread: false }, threadRootId: null, onBehalf: null })

// 过程中的话（缺陷单「原因 + 正在修复」，lib/lark-runner-steps causeNotifier，aven 11-18）：只给发原会话的、有别人在等的单（群里的、代答的私聊）；
// 负责人自己私信发起的（他在等结论）、只私信负责人的（部署复测）、bug 表静默的都不发。返回 origin / none。
export const progressTargetFor = (task) => (!isOwnDmTask(task) && originExitOf(task) === 'open' ? 'origin' : 'none')

// 单发的文件 / 截图后面那一句（lib/lark-api-doc、lib/lark-api-blocker）：回在文件那条的话题里，会话跟着文件落到的那个走
//（出口可能把文件拉回了负责人私信，这一句也跟过去）。sent = sendFileReply 的返回（chatId / messageId）。
export const threadUnderSent = (task, sent) => ({ ...task, chatId: sent.chatId, replyTarget: { messageId: sent.messageId, inThread: true } })

// 控制通道的回话（lib/lark-control-channel talk：结单 / 续跑 / 找不到任务…）：回在这条消息所在的会话、回这条消息；锚到的任务只带内容
//（id / 主题 / 代次 / 原文 / 解读，回这句还能锚回任务）。会话形态取消息本身（chatType）——原来带着锚到的任务的 chatType，
// 负责人私信里说「继续任务 <群里的单>」时这句被当成群消息：私信里开话题回、按群里的口吻重写（11-21 第 6 步盘出）。
// 用谁的账号回同样跟着这条消息走（onBehalf 由 replyBehalfOf 给），不跟锚到的任务——原来把任务的 onBehalf 一起带了过来：
// 负责人在自己私信里说「继续任务 <分身接的单>」，那句回话会从他的账号发进他和 bot 的私信。
export const replyInPlace = ({ task = null, msg, onBehalf = null }) => ({
  ...(task || {}), id: task?.id || null, chatId: msg.chatId, chatType: msg.chatType || null, messageId: msg.messageId, operator: msg.senderOpenId,
  topic: task?.topic || null, epoch: task?.epoch || 0, replyTarget: { messageId: msg.messageId, inThread: Boolean(msg.threadId) }, onBehalf,
})
// 回这条消息替不替负责人说（只看结构）：别人在分身代答的那个会话里接着这张单说（没 @bot）→ 替他说（私聊里 bot 根本不在）；
// 负责人本人说的、明着 @ 了 bot 的、发在别的会话的（他私信里点名这张单）→ bot 自己说。返回 'principal' / null。
export const replyBehalfOf = ({ task = null, msg, fromPrincipal = false, mentionedBot = false }) =>
  (isOnBehalfTask(task) && Boolean(msg?.chatId) && msg.chatId === task.chatId && !fromPrincipal && !mentionedBot ? task.onBehalf : null)

// 点名的任务认不出时追问发到哪（lib/lark-control-channel askBackDirective）：负责人在群里下的指令私信问他，不在群里为一个猜不出的目标说话
//（11-04 b3 ep-1021-193c03）；其余回在原消息下。fromOwner：发话人是不是负责人（权限在调用方判）。返回 principal / origin。
export const askBackTargetFor = ({ msg, fromOwner }) => (msg?.chatType !== 'p2p' && fromOwner ? 'principal' : 'origin')

// 负责人要的日报发到哪（lib/lark-daily-schedule buildDailyTask → lib/lark-daily-report）：群里 @bot 要的回那条群消息（只带这个群的任务，11-05）；
// 私信要的、定时的私信负责人。返回 { chatId, messageId, inThread }（回群）或 null（私信负责人）。
export const dailyPostToFor = (msg) => (msg?.chatType && msg.chatType !== 'p2p' ? { chatId: msg.chatId, messageId: msg.messageId, inThread: Boolean(msg.threadId) } : null)

// 部署等待 / 发 pre 的进展回到哪：登记时（lib/lark-ship）负责人自己私信里下的记下那条「部署 X」，群里下的不挂群消息（之后的部署进展、草稿预览、OPS 回信
// 都只私信负责人，aven 11-16）；发时（lib/lark-deploy-watch sendWatchNote）回在记下的那条下，没记会话的直发负责人私信。
// 代答的私聊和群里一样不挂：部署进展是给负责人看的，不进别人的私聊（bot 也不在那个会话里）。
export const deployWatchOriginOf = (task) => (isOwnDmTask(task) ? { chatId: task.chatId, messageId: task.messageId || null } : { chatId: null, messageId: null })
// taskId：这条说的是哪张单（「部署好了，开始复测」= 刚开的复测单）——出口按阶段表把回执记到它上面，他回这条私信能锚回那张单（aven 11-27）。
export const deployNoteChatFor = ({ config = {}, chatId = null, messageId = null, taskId = null }) => ({ chatId: chatId || principalChatOf(config), chatType: 'p2p', messageId, ...(taskId ? { taskId } : {}) })

// 用谁的账号发（aven 11-28「找谁谁回」，docs/plan/plan-twin-week-2026-11-28.md 第 2 节）：这张单是分身替负责人接的——别人点名他 / 私聊他的消息
//（task.onBehalf === 'principal'，只在入口 lib/lark-ingest 建单时写：分身代答送进来的，和接着这种单往下说的）——而且单上写着能说话的道
//（task.twinLane ∈ TWIN_SPEAK_LANES：分类落地时 lib/lark-twin-intake 按道表定的 auto，或他点过头的 released）——才从他的账号回，文字结尾带 TWIN_TAG；
// 光有 onBehalf 不算（11-29 复查：原来接着分身那句往下说的单只继承 onBehalf，上级回分身一句也被自动从他账号回了）。其余单见下面 senderIdentityOf（aven 12-01 起群里也走分身）。发消息的身份只在这里定，出口（lib/lark-group-exit）照它传给 lark-cli；别处不许自己选身份（__tests__/lark-exit-policy.test.mjs）。
// 分身停了（私信「分身停」/ config.twin.takeover=false）时出口把这种单的话改投负责人私信、用 bot 身份（principalOnlyTarget），不在群里出声。
// aven 11-29：标记从「（Aven AI）」改成「（Aven.bot）」。11-28 发出去的还带旧标记：认「是不是分身发的」两种都认（LEGACY_TWIN_TAGS），新发的只用新的。
export const TWIN_TAG = '（Aven.bot）'
export const LEGACY_TWIN_TAGS = Object.freeze(['（Aven AI）'])
export const mayTwinSpeak = (task) => isOnBehalfTask(task) && TWIN_SPEAK_LANES.includes(task?.twinLane)
// aven 12-01 改口「分身上线后出口统一是分身，关掉 bot 发信息、回群」：不是代答单的也一样——发到群里的（isGroupConversation：有人 @bot、bug 单回项目群、
// 会话手发 scripts/lark-say.mjs…）一律从他的账号发、带标记；分身停了出口改投他私信（lib/lark-group-exit exitHome），不回落成 bot 发群。
// bot 身份只剩两处：私信负责人（改投他私信的 chatId=notifyOpenId，他的账号不能私信自己）和 bot 自己的私聊会话（他 / 别人私信 bot，他的账号不在那个 p2p 里）。
// 代答单照旧：单上写着能说话的道才从他的账号发，不能说的在出口被扣下改投私信。
// bug 表评论（channel = BUG_COMMENT_CHANNEL）一律 bot：评论不是群消息，aven 12-01「表评论算对人说的话，最好以 bot 身份发」——和上面「群里从他账号发」分开。
export const senderIdentityOf = (task) => (task?.channel === BUG_COMMENT_CHANNEL ? 'bot'
  : isOnBehalfTask(task) ? (mayTwinSpeak(task) ? 'user' : 'bot') : isGroupConversation(task) ? 'user' : 'bot')
// 他本人点过头的代答单（「就这样回」放行草稿、「继续任务 <id> 做」、私聊里对这张单下指示）：道记成 released，之后以他的身份说。不是代答单 / 已经能说的原样返回。
// 这条的话是不是从 aven 本人账号说出去（提示里怎么称呼 aven 都问它）：代答单不管落哪条道，最后都从他账号发（草稿道放行后也是），一律算他本人；
// 其余照 senderIdentityOf（群里 aven 12-01 起都从他账号发）。前台说话身份块、等回话那块共用。
export const speaksAsPrincipal = (task) => isOnBehalfTask(task) || senderIdentityOf(task) === 'user'
export const twinApproved = (task) => (isOnBehalfTask(task) && !mayTwinSpeak(task) ? { ...task, twinLane: RELEASED_LANE } : task)
// 他放行了许下文的草稿、接着做的那张单（lib/lark-twin-takeover openDraftFollowUp 送进来、入口写上 task.twinFollowUp）：他回「发」时看过
// 「发出去之后我接着去：X，做完回对方结果」，和「继续任务 <id> 做」一样是点了头——道记 released、不再按道表重判（aven 12-04
// PR-02653：Wendy 催联调，放行「我看下进度」后接着做的单又按「排期要你本人定」挂成草稿，许的下文没人做、群里没回）。
// 现在做还是等东西来了再做由判的那一方写在工作单 owes 上（lib/lark-twin-owes，aven 12-09）：入口建单即排队、不过前台，不在下游重判。
export const isTwinFollowUp = (task) => isOnBehalfTask(task) && Boolean(task?.twinFollowUp)
// 结尾带标记：已经带了不重复；末行是链接（细节文档）时另起一行，免得把标记粘进链接里。
export const withTwinTag = (text) => {
  const body = String(text || '').trimEnd()
  if (!body || body.endsWith(TWIN_TAG)) return body
  const lastLine = body.slice(body.lastIndexOf('\n') + 1)
  return /https?:\/\/\S+$/.test(lastLine) ? `${body}\n${TWIN_TAG}` : `${body}${TWIN_TAG}`
}
// 这条是不是分身用负责人账号发出去的（入口认自己发的消息时的第二道：发件簿还没来得及记上、推送先到了的那一瞬）。只看结构：发送人是负责人、结尾是我们的标记。
export const carriesTwinTag = (text) => [TWIN_TAG, ...LEGACY_TWIN_TAGS].some((tag) => String(text || '').trimEnd().endsWith(tag))

// 外部投进来的单（bug 表轮询 / CLI 往网关 POST /lark/tasks）没给会话时落哪：bugTable.chatId，再没有落 allowedChatIds 的第一个群。
// 只是建单时的落脚点：bug 表那一行原会话一条不发、发前按项目号改道（home=project）。allowedChatIds 可以是字符串 'auto'（自动认群），
// 原来照样取 [0] 取出了字符 'a' 当 chat_id（11-21 第 6 步盘出），只认数组。
export const enqueuedChatIdFor = (config = {}, chatId = null) => chatId || config?.bugTable?.chatId || (Array.isArray(config?.allowedChatIds) ? config.allowedChatIds[0] : undefined) || null
// bug 表的单建在哪（lark-bugtable-poller enqueueTask）：项目自己的群 > 负责人私聊（bot 不在项目群 / 项目号缺）> 上面那条。
export const bugTaskChatIdFor = ({ config = {}, projectChatId = null, ownerOpenId = null }) => projectChatId || ownerOpenId || enqueuedChatIdFor(config)

// 环境接口报错、回群 @ 后端（lib/lark-env-down-post，aven 11-30）发到哪个群：这次是从群里某条话题来的（thread = 那条消息所在的群和 id，私信来的不算）就回那条所在的群
//（出口回在那条的话题里），否则项目群单发一条；都没有 null（不发、私信负责人）。后端在哪一串里回都认得出（lib/lark-wait-reply 按在等单认，不靠锚点）。
export const envDownAskChatOf = ({ thread = null, projectChatId = null }) => (String(thread?.chatId || '').startsWith('oc_') ? thread.chatId : projectChatId || null)
