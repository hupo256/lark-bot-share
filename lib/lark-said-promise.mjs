/**
 * aven 亲口许的下文也登记（aven 12-09 E1，docs/plan/plan-subject-waits-2026-12-09.md 第 2.3 节 ① 第 3 处、第 7 节 E1）：
 * 他本人在群里回在别人话下面说「我去跟一下 BUG-8370」，和分身从他账号说的一样登记一张按事项认的在等单（lib/lark-twin-owes registerWorkAfter），
 * 等到了从他的账号回在被回的那条下面。三段，按进程拆成三个文件（模型调用不进 gateway，__tests__/lark-gateway-purity）：
 *   · 本文件（纯函数，gateway / worker / 出口规整都引）：结构预筛、建读法任务、读法提示、模型结果收口；
 *   · lib/lark-said-promise-flow.mjs（gateway）：观察账记下 said 后预筛、建一条系统任务交 worker；worker 回写 done 后照读法登记；
 *   · lib/lark-said-promise-read.mjs（worker）：读一次（分身判断那一档模型）。
 *
 * 预筛只看结构、不认字（四条不变式第 1 条：不许「跟一下 / 问下」词表）：
 *   这句是他自己说的、没叫 bot、在群里；回在别人的一条消息下（引用 / 话题里回的那条），那条不是他自己、不是机器人；
 *   他这句 + 被回的那条里收得到事项键候选（lib/lark-subject-keys）。过了才交给模型读一次。
 * 读法：许没许下文、下文要不要等别人 / 别的事，判断依据是 ~/.ai-rules/rules/judgment.md §5（按标题抽原文，lib/lark-judgment-rules），本仓不另写口径。
 * 只有许了下文、要等（when = after）、且挑出了事项键的才登记；自己就能做完的（when = now）他自己会做，不登记。
 * 同一条 said 只读一次：读法任务 id = said-<他那条的 id>（任务库去重）；登记那步 registerWorkAfter 按被回那条的 id 再去重一次。
 *
 * 去催人（aven 12-09 B，今天国际化那串：13:24 在需求群许「我去跟一下」，13:27 去「WEB多语言同步」@molly 加急）：他这句 @ 了别人、
 * 他手上又有还开着的许诺单（lib/lark-subject-waits openWaitMatches），也交给模型读一次——是不是在找这个人要其中某张单等的东西（chase = 单 id）。
 * 是就把被 @ 的人记进那张单的被等的人（落地在 lib/lark-said-promise-flow），对方回了（冲着他）按「被等的人说的」认到那张单。
 * 来源：bot 在的群走推送（lib/lark-ingest observeForTwin），bot 不在的群（外部群、WEB多语言同步）走他身份的搜索（lib/lark-said-outside）。
 */
import { renderSubjectCandidates, subjectCandidatesOf } from './lark-subject-keys.mjs'
import { owesOf } from './lark-work-order.mjs'

export const SAID_PROMISE_COMMAND_TYPE = 'said_promise'
// 他这句说完多久之内还读（网关重启后补推 / 重推的老消息不读：许的下文早过了时候）。
export const SAID_MAX_AGE_MS = 6 * 3_600_000
export const saidPromiseTaskId = (messageId) => `said-${messageId}`

const oneLine = (value, max = 200) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

/** 开关：配了负责人才有「他本人」；twin.saidPromise=false 或 LARK_SAID_PROMISE=0 关。 */
export const saidPromiseEnabled = (config, env = process.env) => Boolean(config?.notifyOpenId) && config?.twin?.saidPromise !== false && env.LARK_SAID_PROMISE !== '0'

/** 他这句回的是哪条（结构）：直接引用的那条，没有就话题根。都没有 = 不是回在别人话下面。 */
export const saidTargetIdOf = (record) => record?.replyTo || record?.root || null

// 镜像里的正文：事件那路是渲染好的文本，偶有包着 {"text": …} 的原样 JSON。
const contentText = (content) => {
  const value = String(content ?? '')
  if (!value.startsWith('{')) return value
  try {
    const parsed = JSON.parse(value)
    return typeof parsed?.text === 'string' ? parsed.text : value
  } catch {
    return value
  }
}

/** 本地消息镜像的一行（lib/lark-msg-mirror）→ 被回的那条：{ id, sender, senderType, senderName, text, at }。撤回的 / 没有的返回 null。 */
export const saidTargetOfMirror = (row) => (row && !row.recalled ? {
  id: row.id,
  sender: row.sid || null,
  senderType: row.st || null,
  senderName: row.sname || null,
  text: contentText(row.content),
  at: Number.isFinite(row.ct) ? new Date(row.ct).toISOString() : null,
} : null)

const isMachine = (target, botOpenId) => ['bot', 'app'].includes(String(target?.senderType || '').toLowerCase()) || /^cli_/.test(target?.sender || '') || (botOpenId && target?.sender === botOpenId)

/** 他这句 @ 了谁（不算他自己、不算机器人）：[{ id, name }]。纯函数。 */
export const chasedOf = (record, { principal = null, botOpenId = null } = {}) => (Array.isArray(record?.mentions) ? record.mentions : [])
  .filter((m) => m?.id && m.id !== principal && m.id !== botOpenId && !/^cli_/.test(m.id))
  .map((m) => ({ id: m.id, name: m.name || null }))

// 许下文那条路（回在别人话下面、带事项键）：过了返回 { candidates }，没过返回 { reason }。
const promiseRoute = ({ record, target, principal, botOpenId, isI18nKey }) => {
  if (!saidTargetIdOf(record)) return { reason: 'no_target' }
  if (!target?.id) return { reason: 'target_missing' }
  if (target.sender === principal) return { reason: 'target_self' }
  if (!target.sender || isMachine(target, botOpenId)) return { reason: 'target_bot' }
  const candidates = subjectCandidatesOf({ texts: [{ text: record.text, from: 'text' }, { text: target.text, from: 'quote' }], isI18nKey })
  return candidates.length ? { candidates } : { reason: 'no_subject' }
}

/**
 * 结构预筛（纯函数）。record：观察账 said 那一行（推送 lib/lark-twin-ledger twinObservationOf / 搜索 lib/lark-said-outside）；target：被回的那条（saidTargetOfMirror）。
 * isI18nKey：语言包查询（lib/lark-i18n-keys i18nKeyChecker，不给就不收文案 key）。
 * openWaits：他还开着的许诺单（摘要，lib/lark-said-promise-flow openWaitsBrief）——有它、这句又 @ 了别人，走「去催人」那条路。
 * 返回 { pass, reason, candidates, chased, promise }：reason 是没过的那一项（过了为 null），candidates 是这句 + 被回那条的事项键候选，promise = 许下文那条路过了（才有被回的那条、才可能登记新单）。
 */
export const prefilterSaid = ({ record, target = null, principal = null, botOpenId = null, isI18nKey = null, openWaits = [], now = Date.now() }) => {
  const no = (reason) => ({ pass: false, reason, candidates: [], chased: [], promise: false })
  if (record?.kind !== 'said' || !principal || record.sender !== principal) return no('not_said')
  if (record.toBot) return no('to_bot')
  if (record.source === 'p2p' || !String(record.chatId || '').startsWith('oc_')) return no('not_group')
  const atMs = Date.parse(record.at || '')
  if (Number.isFinite(atMs) && now - atMs > SAID_MAX_AGE_MS) return no('stale')
  const routed = promiseRoute({ record, target, principal, botOpenId, isI18nKey })
  const chased = openWaits.length ? chasedOf(record, { principal, botOpenId }) : []
  if (!routed.candidates && !chased.length) return no(routed.reason)
  return { pass: true, reason: null, candidates: routed.candidates || [], chased, promise: Boolean(routed.candidates) }
}

/**
 * 被回的那条 → registerWorkAfter 认的 drafted（形状同 lib/lark-twin-draft sendTwinDraft 记的 drafted 事件）：
 * id = 被回的那条（等到了回在它下面），sender = 提问的人，draft = 他自己说的那句；venue = group，搜索那路来的（bot 不在的群）记外场。
 */
export const draftedOfSaid = ({ record, target, chatName = null, now = Date.now() }) => ({
  id: target.id,
  at: new Date(now).toISOString(),
  category: 'other',
  venue: 'group',
  draft: oneLine(record.text, 500),
  chatId: record.chatId,
  source: null,
  thread: record.thread || null,
  sender: target.sender || null,
  senderName: target.senderName || null,
  chatName,
  outside: record.source === 'search',
  ...(target.at ? { askedAt: target.at } : {}),
  // 不是草稿放行来的：他本人亲口说的（这条的 id 留着，查账 / 回放用）。
  saidBy: 'principal',
  saidMessageId: record.messageId,
})

/** 读法任务（纯函数）：系统任务交 worker 读一次，跑完出口不说话（lib/lark-outbound-routes DELIVERABLE_EXITS）。 */
export const buildSaidPromiseTask = ({ config, record, target = null, candidates = [], chased = [], openWaits = [], promise = true, chatName = null, now = Date.now() }) => ({
  id: saidPromiseTaskId(record.messageId),
  source: 'system',
  chatId: config.notifyOpenId,
  chatType: 'p2p',
  messageId: null,
  operator: config.notifyOpenId,
  project: null,
  commandType: SAID_PROMISE_COMMAND_TYPE,
  commandTypeSource: 'explicit',
  text: '读 aven 在群里亲口说的这句是不是许了要等的下文',
  summary: `读 aven ${target ? `回${target.senderName || '别人'}` : `找${chased.map((m) => m.name).filter(Boolean).join('、') || '别人'}`}的一句：${oneLine(record.text, 40)}`,
  attachments: [],
  addressedToBot: true,
  fromPrincipal: true,
  status: 'queued',
  intake: null,
  contract: { deliverable: SAID_PROMISE_COMMAND_TYPE, source: SAID_PROMISE_COMMAND_TYPE },
  saidPromise: {
    said: { messageId: record.messageId, chatId: record.chatId, chatName, thread: record.thread || null, at: record.at || null, text: oneLine(record.text, 1500) },
    target: target ? { id: target.id, sender: target.sender || null, senderName: target.senderName || null, at: target.at || null, text: oneLine(target.text, 1500) } : null,
    candidates,
    ...(chased.length ? { chased, openWaits } : {}),
    // 只有许下文那条路过了才可能登记新单（要回在被回的那条下面）；只是去催人的没有 drafted。
    ...(promise && target ? { drafted: draftedOfSaid({ record, target, chatName, now }) } : {}),
  },
  createdAt: new Date(now).toISOString(),
})

/** 读法提示（纯函数）：rule = judgment.md §5 原文（lib/lark-judgment-rules loadJudgmentText），这里只给材料、字段和输出格式。 */
const openWaitLine = (wait) => `- ${wait.id}：许给 ${wait.asker || '对方'}（${wait.chatName || '?'}）——${wait.todo || ''}${wait.what ? `；等 ${wait.what}` : ''}${wait.subjects?.length ? `（${wait.subjects.join('、')}）` : ''}`

export const buildSaidPromisePrompt = ({ said, target = null, candidates = [], chased = [], openWaits = [], rule }) => [
  '你在看 aven 本人在飞书群里亲口说的一句话（不是机器人替他说的），判断这句有没有许下文、要不要登记成「在等」。判断依据只有下面这段规则原文：',
  '',
  `【判断规则原文】\n${rule}`,
  '',
  target ? `【被回的那条】${target.senderName || '同事'}：${target.text || '（读不到正文）'}` : '【被回的那条】（没有回在别人话下面）',
  `【aven 说的这句】${said.text}${said.chatName ? `（在「${said.chatName}」）` : ''}`,
  `【事项键候选】${renderSubjectCandidates(candidates) || '（无）'}`,
  ...(chased.length ? [
    `【这句 @ 了】${chased.map((m) => m.name || m.id).join('、')}`,
    `【aven 还没兑现的下文】（他之前许给别人、正在等的）\n${openWaits.map(openWaitLine).join('\n')}`,
  ] : []),
  '',
  '只输出一个 JSON，不要别的：',
  `{"promise": true|false, "owes": {"todo": "许的下文是什么（一句）", "when": "now|after", "waitFor": {"who": "等谁（名字或角色，认不出写 null）", "what": "等什么", "subjects": ["type:key"]}} 或 null,${chased.length ? ' "chase": "单 id 或 null",' : ''} "why": "一句理由"}`,
  ...(chased.length ? ['- chase：这句是在找被 @ 的人要【aven 还没兑现的下文】里某张单等的那件东西（催、加急、问进度），填那张单的 id；不是在说其中哪件、或拿不准，填 null。和 promise 是两件事，可以都有。'] : []),
  '- promise：这句是不是许了下文（之后还要给对方一个结果 / 进展）。只是答完了、只是表态、只是转述，都是 false，owes 给 null。',
  '- owes.when：按规则，下文自己现在就能做完的是 now；确实要等别人手里的东西 / 别的事才有的是 after。',
  '- owes.waitFor.subjects：只从【事项键候选】里挑这件下文等的是哪几个，原样抄写（如 bug:BUG-8370），不在候选里的不写；挑不出写 []。',
].join('\n')

/**
 * 模型给的结果 → 读法（纯函数）：owes 用工作单的收口（lib/lark-work-order owesOf，事项键只留候选里的）。
 * register：许了下文、要等、挑出了事项键——只有这种登记按事项认的在等单（E1：只挑带事项键的）。
 */
export const saidReadingOf = (raw, { candidates = [], openWaitIds = [] } = {}) => {
  const promise = raw?.promise === true
  const owes = promise ? owesOf(raw?.owes, { subjectCandidates: candidates }) : null
  const register = Boolean(owes && owes.when === 'after' && owes.waitFor?.subjects?.length)
  // chase 只认摆给它看过的那几张（模型不许自己编单号）。
  const chase = typeof raw?.chase === 'string' && openWaitIds.includes(raw.chase) ? raw.chase : null
  return { promise, owes, register, ...(chase ? { chase } : {}), why: oneLine(raw?.why, 200) || null }
}

/** worker 回写的 outcome.saidPromise → 规整（lib/lark-report-render normalizeOutcome 调）；非法整体 null。纯函数。 */
export const saidOutcomeOf = (raw) => {
  if (!raw || typeof raw !== 'object') return null
  const owes = owesOf(raw.owes)
  const chase = typeof raw.chase === 'string' && /^(?:sw|wa)-[\w-]+$/.test(raw.chase) ? raw.chase : null
  return { promise: raw.promise === true, owes, register: raw.register === true && Boolean(owes), ...(chase ? { chase } : {}), why: oneLine(raw.why, 200) || null }
}

/** 读法的一行人话（任务结论 / 日志）。纯函数。 */
export const saidReadingText = (reading) => [reading?.chase ? `在催 ${reading.chase} 等的东西` : '', promiseReadingText(reading)].filter(Boolean).join('；')
const promiseReadingText = (reading) => {
  if (!reading?.promise) return reading?.chase ? '' : '没许下文，不登记'
  if (!reading.owes) return '许了下文但没说清是什么，不登记'
  if (reading.owes.when !== 'after') return `许的下文自己就能做（${reading.owes.todo}），不登记`
  if (!reading.register) return `许了要等的下文（${reading.owes.todo}），但没挑出事项键，不登记`
  return `许了要等的下文：${reading.owes.todo}，等${reading.owes.waitFor?.who || '对方'}（${reading.owes.waitFor.subjects.map((s) => `${s.type}:${s.key}`).join('、')}）`
}
