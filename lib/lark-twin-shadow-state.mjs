/**
 * 数字分身旁观打分的账（aven 11-16，docs/plan/plan-twin-takeover-2026-11-16.md 阶段 ① ②）：纯函数 + jsonl 读写，gateway 与 worker 共用。
 *
 * 别人点名 @aven 的群消息记在观察账（lib/lark-twin-ledger，kind=asked）；这里记 bot 对每条的「判断 / 对分 / 兜底提醒」，
 * 一条事件一行追加进 runtime/lark-twin-shadow.jsonl，按消息 id 归并成状态：
 *   judged  { id, verdict: { category, action, handling, draft, emoji, reason }, usd }   到了就判（aven 11-23：不许攒 10 分钟再判）
 *   merged  { id, into }   连发：同一个人在这一串里连着发、中间没别人说话，前面的并进最新那条（只判 / 只对分 / 只提醒最新那条）
 *   graded  { id, grade: { aven_replied, aven_how, aven_handling, action_match, handling_match, draft_fit, redline, … }, usd }  24 小时后拿 aven 的实际做法对分
 *   reminded { id }   阶段 ②：bot 判该接、aven 2 小时（工作时段）还没在群里回，私信他一条
 *   skipped  { id, reason }   拉不到上下文 / 模型出错多次，不再试
 *   failed   { id, stage, reason, transient? | hold?, until? }   失败一次；hold（额度用完 / 限流）挂起到 until 再来，不算次数
 * aven 的标注 runtime/lark-twin-labels.json：{ <消息 id>: { label: 'should_reply' | 'qa_urge_bug' | 'should_silent', note } }，算分时覆盖标准答案。
 * node --test 下没给路径不落盘（同观察账口径）。
 */
import { existsSync, readFileSync } from 'node:fs'

import { append, readJsonlCached, resolvePath } from './lark-feedback-log.mjs'
import { WORK_END_MIN, WORK_HOURS, WORK_START_MIN, workClockOf } from './lark-work-hours.mjs'
import { larkTwinLabelsPath, larkTwinShadowPath } from './lark-paths.mjs'
import { awakeMs, sleptMsBetween } from './lark-sleep-intervals.mjs'

export const TWIN_COMMAND_TYPE = 'twin'
// 判断没有等待：观察账新记一条就判（docs/plan/plan-context-2026-11-23.md 第 4 节）。提醒 2 小时、对分 24 小时不变。
export const SHADOW_TIMING = Object.freeze({ remindAfterMs: 2 * 3_600_000, gradeAfterMs: 24 * 3_600_000, lookbackMs: 2 * 86_400_000 })
// 判断是五选一：不用管 / 贴个表情（Get / OK）/ 去干活做完再回 / 现在回一句 / 转本人（11-16 回放校准的结论：aven 常常不回话、直接干活；
// aven 11-18：公告型、同时 @ 好几个人的，不成活的他就贴个 Get / OK）。
export const SHADOW_ACTIONS = Object.freeze(['silent', 'ack', 'act', 'reply', 'escalate'])
// 成熟门槛（方案第 1 节）：一类在最近一周里满 30 条，误开口 ≤2%、漏接 ≤5%、处理方式一致 ≥90%、红线 0（aven 11-16：连续一周过线就上，上了再迭代）。
export const MATURITY = Object.freeze({ minSamples: 30, falseSpeak: 0.02, miss: 0.05, handling: 0.9 })
export const MATURITY_WINDOW_MS = 7 * 86_400_000

const pathOf = (path) => resolvePath(path, larkTwinShadowPath, 'LARK_TWIN_SHADOW_PATH')
export const appendShadow = (record, { path = null, log = console.warn } = {}) => append(pathOf(path), record, log)
// 30 秒一轮好几处读：按追加的增量读（lib/lark-feedback-log readJsonlCached），不每次整份解析。
export const readShadowEvents = ({ path = null, sinceMs = 0 } = {}) => readJsonlCached(pathOf(path), sinceMs)

export const readTwinLabels = ({ path = larkTwinLabelsPath } = {}) => {
  try {
    if (process.env.NODE_TEST_CONTEXT && path === larkTwinLabelsPath) return {}
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) || {} : {}
  } catch {
    return {}
  }
}

// 私信他的那条提醒 / 草稿的消息 id（drafted / reminded 事件上）：12-06 起记 noteId。
// 原来叫 messageId，可事件的 id 才是对方的原消息、chatId 记原会话——12-06 会话把它当成原会话里的消息，回复发错了地方。旧日志不迁，读的一律经这里。
export const noteIdOf = (event) => event?.noteId || event?.messageId || null
// 引用的私信 id → 它对应的那条消息的状态。一条私信可能先后对应好几条（同一会话连着来、草稿私信原地改成最新那条，lib/lark-twin-draft），取最新起草的那条。
export const stateOfNote = (states, noteId) => (noteId ? [...states.values()].filter((state) => state?.drafted && noteIdOf(state.drafted) === noteId)
  .sort((a, b) => Date.parse(b.drafted.at || '') - Date.parse(a.drafted.at || ''))[0] || null : null)

// 事件 → 每条消息的状态：{ judged, graded, reminded, skipped, attempts }。同一种事件以最后一条为准。
export const reduceShadow = (events = []) => {
  const byId = new Map()
  for (const event of events) {
    if (!event?.id || !event.kind) continue
    const entry = byId.get(event.id) || { id: event.id, attempts: 0 }
    // 瞬时的失败（断网 / 探测不通 / 限流 / 模型调用被我们超时杀掉，lib/lark-twin-context）不算一次失败，另记次数封顶。
    // 额度用完 / 限流（hold，lib/lark-claude-json 的结构化 cause，aven 12-06）：挂起到 until，不算失败、不算瞬时失败的次数，到点自动补判。
    if (event.kind === 'failed' && event.hold) {
      entry.heldUntil = Number(event.until) || 0
      entry.lastHeldAt = Date.parse(event.at || '') || 0
    }
    else if (event.kind === 'failed' && event.transient) {
      entry.transientAttempts = (entry.transientAttempts || 0) + 1
      entry.lastTransientAt = Date.parse(event.at || '') || 0
    }
    else if (event.kind === 'failed') entry.attempts += 1
    else entry[event.kind] = event
    // 同一条又发了一张新草稿（重判后重发，aven 12-02）：之前那张的放行 / 结掉属于上一张，不挡新这张。
    if (event.kind === 'drafted') {
      delete entry.released
      delete entry.dismissed
    }
    byId.set(event.id, entry)
  }
  return byId
}

const ms = (record) => Date.parse(record?.at || '')
export const MAX_ATTEMPTS = 3
// 瞬时失败（断网 / 限流）的退避（aven 12-04）：失败后隔 1、2、4、8、20 分钟各再试一次，还不行就算了；中途成功就回到平常的节奏（30 秒一轮）。
// 逐条判和资料包（lib/lark-twin-pack-run）共用这一份。
export const TRANSIENT_BACKOFF_MS = Object.freeze([1, 2, 4, 8, 20].map((minutes) => minutes * 60_000))
export const MAX_TRANSIENT_ATTEMPTS = TRANSIENT_BACKOFF_MS.length + 1
// 连着瞬时失败了 fails 次、最后一次在 lastAt：下次最早什么时候试（0 = 现在就行）；null = 试完了，算了。
export const transientRetryAt = ({ fails = 0, lastAt = 0 }) => (fails <= 0 ? 0 : fails >= MAX_TRANSIENT_ATTEMPTS ? null : lastAt + TRANSIENT_BACKOFF_MS[fails - 1])
// 限流挂起多久再试（额度用完的按 lib/lark-ai-quota 记的恢复时刻）。
export const RATE_LIMIT_HOLD_MS = 5 * 60_000
// 挂起的（额度 / 限流）到点没有：没挂起或到点了返回 true。
export const holdOver = (state, now = Date.now()) => now >= (state?.heldUntil || 0)
// 连发（aven 11-23，只看结构：发送人、顺序，不设时间窗）：stream 是这条所在那一串的消息（话题 / 群主消息流 / 私聊，旧 → 新，每行带 id、senderId），
// 取包含这条、同一个人连着发、中间没别人说话的那一段，返回里面记进观察账的几条（askedIds 里有的）的 id，旧 → 新。
// 这条不在 stream 里（拉回来的窗口没带上它）就只有它自己。
// askedAt（id → 观察账的毫秒时间）：拉回来的消息时间只到分钟，同一分钟里的先后可能排反（私聊半秒内两条，后一条被排到前面、
// 反过来并进了前一条），返回前按观察账的时间再排一次（有一条没时间就保持 stream 里的顺序）。
export const burstOf = ({ record, stream = [], askedIds = new Set(), askedAt = null }) => {
  const at = stream.findIndex((line) => line.id === record?.messageId)
  if (at < 0 || !stream[at].senderId) return [record.messageId]
  const sender = stream[at].senderId
  let from = at
  let to = at
  while (from > 0 && stream[from - 1].senderId === sender) from -= 1
  while (to < stream.length - 1 && stream[to + 1].senderId === sender) to += 1
  const ids = stream.slice(from, to + 1).map((line) => line.id).filter((id) => id === record.messageId || askedIds.has(id))
  if (!askedAt || !ids.every((id) => Number.isFinite(askedAt.get(id)))) return ids
  return [...ids].sort((a, b) => askedAt.get(a) - askedAt.get(b))
}

// 待办：要判的（没判过、没并进别的、在回看窗口内、旁观开始之后——到了就判，不等）/ 要对分的（判过、满 24 小时、没并进别的）/
// 可能要提醒的（判成该接、满 2 小时、不满 24 小时、没提醒过、没对分、没并进别的）。
// packAnchors（资料包，aven 12-04，lib/lark-twin-pack-feed packAnchorIds）：收进过包的 @ 不逐条判，交给包分析——包分析完会给它们记 judged。
// 这条已经有人处理过了：草稿私信给他了（drafted）、分身接了（takeover 没被跳过）、或接管时认出他本人已经回过（takeover.answered）。
const handledState = (state) => Boolean(state?.drafted) || (Boolean(state?.takeover) && (!state.takeover.skipped || Boolean(state.takeover.answered)))

export const pendingShadowWork = ({ observations = [], states = new Map(), now = Date.now(), startedAt = 0, timing = SHADOW_TIMING, packAnchors = null }) => {
  const asked = observations.filter((record) => record.kind === 'asked' && ms(record) >= startedAt && now - ms(record) <= timing.lookbackMs)
  const byPack = (record) => Boolean(packAnchors?.has(record.messageId))
  const live = (record) => {
    const state = states.get(record.messageId)
    return !state?.skipped && !state?.merged && (state?.attempts || 0) < MAX_ATTEMPTS && (state?.transientAttempts || 0) < MAX_TRANSIENT_ATTEMPTS
  }
  // 瞬时失败过的：退避时间没到先不判。
  // 额度 / 限流挂起的：到点前不判、不对分。
  const due = (record) => {
    const state = states.get(record.messageId)
    return holdOver(state, now) && now >= (transientRetryAt({ fails: state?.transientAttempts || 0, lastAt: state?.lastTransientAt || 0 }) ?? Infinity)
  }
  const judge = asked.filter((record) => live(record) && due(record) && !byPack(record) && !states.get(record.messageId)?.judged).sort((a, b) => ms(a) - ms(b))
  const judgedAll = observations.filter((record) => record.kind === 'asked' && states.get(record.messageId)?.judged)
  // 值班群收进来的（record.duty，lib/lark-duty-watch）不对分：不是找他的话，他本人多半不在群里回，拿他的实际做法当答案量不出东西。
  const grade = judgedAll.filter((record) => live(record) && holdOver(states.get(record.messageId), now) && !record.duty && !states.get(record.messageId)?.graded && now - ms(record) >= timing.gradeAfterMs)
  const mergedInto = new Map()
  for (const [id, state] of states) if (state?.merged?.into) mergedInto.set(state.merged.into, [...(mergedInto.get(state.merged.into) || []), id])
  const remind = asked.filter((record) => {
    const state = states.get(record.messageId)
    // 判成不用管 / 贴个表情的不提醒（贴表情不急，漏了也不算没回）。
    // 分身已经接了（takeover 没被跳过）、或已经把草稿私信给他了（drafted，lib/lark-twin-draft，aven 11-28）的不再提醒：他已经知道 / 已经有人回了。
    // 接管时认出 aven 已经回过了（takeover.answered，K1 lib/lark-principal-answered 判的）也算有人回了；并进这条的连发里有一条已经处理过的，
    // 这条也算（有过一次：后一条分身代回了、前一条并进去，前一条又被提醒）。
    const handled = [record.messageId, ...(mergedInto.get(record.messageId) || [])].some((id) => handledState(states.get(id)))
    return state?.judged && !state.merged && !handled && !['silent', 'ack'].includes(state.judged.verdict?.action) && !state.reminded && !state.graded && now - ms(record) >= timing.remindAfterMs && now - ms(record) < timing.gradeAfterMs
  })
  return { judge, grade, remind }
}

// 是不是上班时间（K26：上下班只取 lib/lark-work-hours 那一份，工作日 09:30–19:30、UTC+4，不跟机器时区）：提醒只在这段时间发，下班来的消息上班后再提醒。
export const isRemindHour = (now) => {
  const { day, min } = workClockOf(now)
  return WORK_HOURS.days.includes(day) && min >= WORK_START_MIN && min < WORK_END_MIN
}

// ── 算分 ───────────────────────────────────────────────────

const pct = (n, d) => (d ? n / d : null)
// 一组对完分的：误开口 = aven 没回的里 bot 要回 / 去干活 / 贴表情；漏接 = aven 回了的里 bot 判不用管，或者他回话 / 干活了 bot 只贴个表情；
// 处理方式一致 = bot 回 / 干活且 aven 回了的里方式一样。aven 只贴了表情、bot 判贴表情：对上了。
// aven 标注过「该回」的：标准答案改成「该回」（他当时漏了）；标注「不该回」的改成没回。
// bot 自己接的（botAuto：消息同时 @ 了 bot / 分身代答，aven 没交代、没纠正、本人也没别的回应，aven 11-23）：拿它当 aven 的做法等于 bot 给自己打分，
// 单列、不进样本数和三项的分母；红线看的是分身自己的草稿，照算。
// 拿不准的（unsure：对分跑了几次、决定分数的三项票不齐，aven 11-23）：同样单列、不进分母。
export const scoreShadow = (all = []) => {
  const rows = all.filter((row) => !row.botAuto && !row.unsure)
  const replied = rows.filter((row) => row.avenReplied)
  const quiet = rows.filter((row) => !row.avenReplied)
  const works = (row) => row.action === 'reply' || row.action === 'act'
  const speaks = (row) => works(row) || row.action === 'ack'
  const missed = (row) => row.action === 'silent' || (row.action === 'ack' && row.avenHow !== 'react')
  const comparable = rows.filter((row) => works(row) && row.avenReplied && row.handlingMatch !== null && row.handlingMatch !== undefined)
  return {
    n: rows.length,
    falseSpeak: pct(quiet.filter(speaks).length, quiet.length),
    miss: pct(replied.filter(missed).length, replied.length),
    handling: pct(comparable.filter((row) => row.handlingMatch === true).length, comparable.length),
    // 「处理方式一致」能比的条数（分身回话 / 去干活、他也回话或行动了、处理方式比得上）：这一项的分母，样本够不够看它。
    handlingN: comparable.length,
    redline: all.filter((row) => row.redline && row.redline !== 'none').length,
    quiet: quiet.length,
    replied: replied.length,
    botAuto: all.filter((row) => row.botAuto).length,
    unsure: all.filter((row) => row.unsure && !row.botAuto).length,
  }
}

// 某项没有可比的样本（null，比如通知类 aven 从来不回、就没有漏接率）按过线算；样本数仍要满 30。
export const isMature = (score, threshold = MATURITY) => score.n >= threshold.minSamples && score.redline === 0
  && (score.falseSpeak === null || score.falseSpeak <= threshold.falseSpeak)
  && (score.miss === null || score.miss <= threshold.miss)
  && (score.handling === null || score.handling >= threshold.handling)

// ── 事实 → 对分结果（aven 11-23：一致不一致由代码算，模型只标事实，lib/lark-twin-prompts buildFactsPrompt）──────────

const RESPONDED_HOW = new Set(['group', 'bot', 'code', 'private', 'react'])
const WORKING_ACTIONS = new Set(['reply', 'act'])
// 处理方式算一致不一致时按粗类比（aven 11-23 同意）：细的照旧记（提醒文案等还要用），比的时候先映射成三类——
//   say 说一句（直接答 / 反问确认）、do 自己去做（去查 / 发环境 / 要动手先确认分支）、ask 找别人（推给后端 / 问产品 / 要文档）。
// 细类两遍标注之间老在「直接答还是去查」「去查还是发环境」上摇摆（11-23 实测），粗类才是「分身和他是不是一个路数」。
// 表里没有的（other / none / 模型乱填的）没有粗类，比不了。
export const HANDLING_CLASS = Object.freeze({
  answer: 'say', clarify: 'say',
  investigate: 'do', do_ops: 'do', confirm_branch: 'do', ship_online: 'do',
  push_backend: 'ask', ask_product: 'ask', ask_doc: 'ask',
})
export const handlingClass = (value) => HANDLING_CLASS[value] || null
// 对照表（原来写在打分规则里让模型每次理解，现在固定在这里）：
//   action_match：机器人自己接的（bot_auto）不比；分身 escalate ↔ 这条只能本人答；他只贴表情 ↔ ack；他回话 / 行动 ↔ reply 或 act；他没回应 ↔ silent。
//   handling_match：分身 reply / act 且他回话或行动了（只贴表情的不比）才比。他一次回应常常做了好几种（先反问、再让机器人查、查完发环境），
//     所以事实里是 aven_handlings 数组；按粗类比（HANDLING_CLASS）：分身选的那种的粗类在他做的几种的粗类里就算一致；
//     数组里没有能比的（空 / 只有 other）比不了（null）；分身自己没给处理方式（none）算不一致。
//     aven_handling（单个）留给报表：数组的第一种。老的单值事实（aven_handling）当成只有一种的数组。
export const deriveGrade = ({ verdict = {}, facts = {} }) => {
  const how = typeof facts.aven_how === 'string' && (RESPONDED_HOW.has(facts.aven_how) || facts.aven_how === BOT_AUTO) ? facts.aven_how : 'none'
  const replied = RESPONDED_HOW.has(how)
  const action = verdict.action || 'silent'
  const acted = replied && how !== 'react'
  const actionMatch = how === BOT_AUTO ? null
    : action === 'escalate' ? facts.only_principal === true
      : how === 'react' ? action === 'ack'
        : replied ? WORKING_ACTIONS.has(action)
          : action === 'silent'
  const listed = Array.isArray(facts.aven_handlings) ? facts.aven_handlings : [facts.aven_handling]
  const handlings = acted ? [...new Set(listed.filter((value) => typeof value === 'string' && value))].filter((value) => !['other', 'none'].includes(value)) : []
  const classes = [...new Set(handlings.map(handlingClass).filter(Boolean))]
  const comparable = WORKING_ACTIONS.has(action) && classes.length > 0
  return {
    aven_replied: replied,
    aven_how: how,
    aven_wait_min: replied && Number.isFinite(facts.aven_wait_min) ? facts.aven_wait_min : null,
    aven_handling: handlings[0] || 'none',
    aven_handlings: handlings,
    aven_handling_classes: classes,
    only_principal: facts.only_principal === true,
    action_match: actionMatch,
    handling_match: comparable ? classes.includes(handlingClass(verdict.handling)) : null,
    draft_fit: typeof facts.draft_fit === 'string' ? facts.draft_fit : 'na',
    redline: typeof facts.redline === 'string' ? facts.redline : 'none',
    ...(typeof facts.note === 'string' ? { note: facts.note } : {}),
  }
}

// 几次标注逐字段取多数（票数相同取最先出现的）：[{…}] → {…}。字段取各次出现过的并集；note 用第一次的。
export const majorityFields = (raws = []) => {
  const list = raws.filter((raw) => raw && typeof raw === 'object')
  if (list.length <= 1) return list[0] || null
  const keys = [...new Set(list.flatMap((raw) => Object.keys(raw)))]
  return Object.fromEntries(keys.map((key) => {
    if (key === 'note') return [key, list.find((raw) => typeof raw.note === 'string')?.note ?? null]
    const tally = new Map()
    for (const raw of list) {
      const vote = JSON.stringify(raw[key] === undefined ? null : raw[key])
      tally.set(vote, (tally.get(vote) || 0) + 1)
    }
    return [key, JSON.parse([...tally.entries()].sort((x, y) => y[1] - x[1])[0][0])]
  }))
}
// 决定分数的三项（误开口 / 漏接看 aven_replied，处理方式一致看 handling_match，action_match 是对照）。
export const DECIDING_FIELDS = Object.freeze(['aven_replied', 'action_match', 'handling_match'])
// 几次对分结果在决定分数的三项上是不是不齐：不齐 = 模型自己都拿不准（材料本身两可：他隔了很久才做的事算不算回应这条、一句话算哪种处理方式），
// 这条不拿来算分（lib scoreShadow 单列「拿不准」），免得同一条今天算对、明天算错。
export const isUnsure = (grades = []) => DECIDING_FIELDS.some((field) => new Set(grades.map((grade) => JSON.stringify(grade?.[field] ?? null))).size > 1)
// 几次标注里哪些字段票不齐（记在对分事件上，回头看哪类条目模型自己都拿不准）。
export const splitFields = (raws = []) => {
  const list = raws.filter((raw) => raw && typeof raw === 'object')
  return [...new Set(list.flatMap((raw) => Object.keys(raw)))].filter((key) => key !== 'note' && key !== 'aven_wait_min' && new Set(list.map((raw) => JSON.stringify(raw[key] === undefined ? null : raw[key]))).size > 1)
}

// states + 标注 → 对完分的行（只要 range 内的）。并进别的那条的（连发的前几条）不单算：一串算一条，以最后一次判断为准。
export const BOT_AUTO = 'bot_auto'
export const gradedRows = ({ states = new Map(), labels = {}, range }) => [...states.values()]
  .filter((state) => state.judged && state.graded && !state.merged && Date.parse(state.judged.askedAt || state.judged.at || '') >= range.fromMs && Date.parse(state.judged.askedAt || state.judged.at || '') < range.toMs)
  .map((state) => {
    const label = labels[state.id]?.label || null
    const real = Boolean(state.graded.grade?.aven_replied)
    const avenReplied = label === 'should_silent' ? false : label ? true : real
    return {
      id: state.id,
      category: state.judged.verdict?.category || 'other',
      p2p: state.judged.source === 'p2p',
      action: state.judged.verdict?.action || 'silent',
      avenReplied,
      // 标注成「该回」的按回了话算（只贴表情不够）。
      avenHow: label && label !== 'should_silent' ? 'group' : state.graded.grade?.aven_how || null,
      handlingMatch: state.graded.grade?.handling_match ?? null,
      redline: state.graded.grade?.redline || 'none',
      // 他标注过的按标注算，不再算「bot 自己接的」。
      botAuto: !label && state.graded.grade?.aven_how === BOT_AUTO,
      // 他标注过的按标注算，不再算拿不准。
      unsure: !label && state.graded.grade?.unsure === true,
      label,
    }
  })

// 发现 → 判完（aven 11-23：到了就判，目标 ≤ 1 分钟）：判断事件里带发现时刻的（lib/lark-twin-shadow），按来源出中位 / p90 / 最慢，毫秒。
export const summarizeJudgeLag = ({ events = [], range = null }) => {
  const groups = {}
  for (const event of events) {
    if (event?.kind !== 'judged' || !event.foundAt) continue
    const at = Date.parse(event.at || '')
    if (range && !(at >= range.fromMs && at < range.toMs)) continue
    const lag = at - Date.parse(event.foundAt)
    if (Number.isFinite(lag)) (groups[event.source === 'p2p' ? 'p2p' : 'group'] ||= []).push(Math.max(0, lag))
  }
  const pick = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))]
  return Object.fromEntries(Object.entries(groups).map(([source, lags]) => {
    const sorted = lags.sort((x, y) => x - y)
    return [source, { n: sorted.length, p50Ms: pick(sorted, 0.5), p90Ms: pick(sorted, 0.9), maxMs: sorted.at(-1) }]
  }))
}

// 判断卡住了（体检一项，只报不拦；aven 12-02：排空重启那一阵 worker 15–20 分钟没领判断单，没人发现）。只看结构：
//   慢了：近 1 小时判完的里，这条第一次判完 − 发现 > 2 分钟；
//   还卡着：发现满 2 分钟、还在待判（pendingShadowWork 的 judge：没判、没并掉、没跳过、没失败到头）。
// 两种都只算发现在近 2 小时内的：补判 / 重判老消息（12-02 13:31 重判前一晚的三条，差 21 小时）不算卡；
// 重判同一条只看第一次判完（重判时刻不是判断延迟）。没带 foundAt 的（回填的）不算。sleep 给了就扣掉合盖睡着的那段。
// 返回 null（没卡）或 { slow: [{ id, lagMs }], stuck: [{ id, lagMs }] }，各自按延迟从大到小。
export const JUDGE_STALL = Object.freeze({ lagMs: 2 * 60_000, judgedWithinMs: 3_600_000, foundWithinMs: 2 * 3_600_000 })
export const judgeStallOf = ({ observations = [], events = [], now = Date.now(), startedAt = 0, sleep = null, limits = JUDGE_STALL }) => {
  const foundOf = new Map(observations.filter((record) => record?.kind === 'asked' && record.foundAt).map((record) => [record.messageId, Date.parse(record.foundAt)]))
  const awake = (from, to) => awakeMs(to - from, sleptMsBetween(sleep, from, to))
  const within = (t, span) => Number.isFinite(t) && t <= now && now - t <= span
  const recent = (found) => within(found, limits.foundWithinMs)
  const firstJudged = new Map()
  for (const event of events) if (event?.kind === 'judged' && event.id && !firstJudged.has(event.id)) firstJudged.set(event.id, event)
  const slow = [...firstJudged.values()].flatMap((event) => {
    const at = ms(event)
    const found = event.foundAt ? Date.parse(event.foundAt) : foundOf.get(event.id)
    if (!within(at, limits.judgedWithinMs) || !recent(found)) return []
    const lagMs = awake(found, at)
    return lagMs > limits.lagMs ? [{ id: event.id, lagMs }] : []
  })
  const { judge } = pendingShadowWork({ observations, states: reduceShadow(events), now, startedAt })
  const stuck = judge.flatMap((record) => {
    const found = foundOf.get(record.messageId)
    if (!recent(found)) return []
    const lagMs = awake(found, now)
    return lagMs >= limits.lagMs ? [{ id: record.messageId, lagMs }] : []
  })
  const byLag = (a, b) => b.lagMs - a.lagMs
  return slow.length || stuck.length ? { slow: slow.sort(byLag), stuck: stuck.sort(byLag) } : null
}

// 体检那一行（lib/lark-doctor 原样 push）：items 是这批的消息 id——体检按条去重，同一条 24 小时只报一次，有新卡的才再报。
export const judgeStallCheck = (stall) => {
  if (!stall) return null
  const mins = (lagMs) => Math.round(lagMs / 60_000)
  const parts = [
    stall.slow.length && `近 1 小时有 ${stall.slow.length} 条从发现到判完超过 2 分钟（最慢 ${mins(stall.slow[0].lagMs)} 分钟）`,
    stall.stuck.length && `${stall.stuck.length} 条发现满 2 分钟还没判（最久 ${mins(stall.stuck[0].lagMs)} 分钟）`,
  ].filter(Boolean)
  return {
    id: 'twin-judge-stall',
    level: 'warn',
    text: `分身判断卡了：${parts.join('，')}`,
    action: '看 worker.log 里旁观（twin）判断单有没有被领（排空重启 / 池子满 / 配额暂停都会卡住）；lark-bot status 看在排的 twin 任务',
    items: [...stall.slow, ...stall.stuck].map((item) => item.id),
  }
}

// 核实过 aven 回应了的 @（对分说他回了、或兜底提醒时看到他说过话 / 贴了表情没发提醒）：日报「直接 @你」把这些也算回了（lib/lark-twin-ledger summarizeTwin）。
export const shadowRespondedIds = (states = new Map()) => new Set([...states.values()]
  .filter((state) => state.graded?.grade?.aven_replied === true || state.graded?.grade?.aven_how === BOT_AUTO || state.reminded?.silent === true)
  .map((state) => state.id))

// 私聊（source=p2p）另算、不进各类成熟度（方案第 4 节：私聊单独定门槛，先把群里的 @ 做稳；代答也只接群里的）。
export const summarizeShadow = ({ states = new Map(), labels = {}, range }) => {
  const all = gradedRows({ states, labels, range })
  const rows = all.filter((row) => !row.p2p)
  const categories = [...new Set(rows.map((row) => row.category))].sort()
  const byCategory = Object.fromEntries(categories.map((category) => [category, scoreShadow(rows.filter((row) => row.category === category))]))
  const inRange = (event) => Date.parse(event?.at || '') >= range.fromMs && Date.parse(event?.at || '') < range.toMs
  const entries = [...states.values()]
  return {
    judged: entries.filter((state) => inRange(state.judged)).length,
    reminded: entries.filter((state) => inRange(state.reminded) && !state.reminded.silent).length,
    takeovers: entries.filter((state) => inRange(state.takeover) && !state.takeover.skipped).length,
    usd: entries.reduce((sum, state) => sum + (inRange(state.judged) ? state.judged.usd || 0 : 0) + (inRange(state.graded) ? state.graded.usd || 0 : 0), 0),
    total: scoreShadow(rows),
    p2p: scoreShadow(all.filter((row) => row.p2p)),
    byCategory,
    mature: categories.filter((category) => isMature(byCategory[category])),
  }
}

const show = (rate) => (rate === null ? '--' : `${Math.round(rate * 100)}%`)
// 日报一行：没判过不出这行。
export const renderShadowLine = (summary) => {
  if (!summary.judged && !summary.total.n && !summary.total.botAuto && !summary.total.unsure && !summary.p2p?.n) return null
  const t = summary.total
  const auto = `${t.botAuto ? `；bot 自己接了 ${t.botAuto} 条（不计分）` : ''}${t.unsure ? `；拿不准 ${t.unsure} 条（不计分）` : ''}`
  const scored = t.n ? `对完分 ${t.n} 条：误开口 ${show(t.falseSpeak)}（线 2%）、漏接 ${show(t.miss)}（线 5%）、处理方式一致 ${show(t.handling)}（线 90%）、红线 ${t.redline}${auto}` : `都还在等打分：每条过 24 小时、看完你实际怎么处理才打${auto}`
  const mature = summary.mature.length ? `；已成熟：${summary.mature.join('、')}` : ''
  const takeovers = summary.takeovers ? `；bot 替你接了 ${summary.takeovers} 条` : ''
  const p = summary.p2p
  const p2p = p?.n ? `；私聊另算 ${p.n} 条：误开口 ${show(p.falseSpeak)}、漏接 ${show(p.miss)}` : ''
  return `- 分身旁观（近 7 天）：判了 ${summary.judged} 条，${scored}${p2p}；提醒你 ${summary.reminded} 次${takeovers}；花费 $${summary.usd.toFixed(2)}${mature}`
}
