/**
 * 数字分身：别人私聊 aven 的消息（aven 11-23「私聊算 @分身」，docs/plan/plan-twin-takeover-2026-11-16.md）。
 *
 * 飞书收消息事件只能用应用身份订阅、只推 bot 所在的会话（用户身份订阅只支持云文档 / 日历 / 邮箱），别人私聊 aven 的消息只能轮询：
 * 网关里每 30 秒用 aven 的用户身份搜一次「私聊里人发的消息」（+messages-search --chat-type p2p --sender-type user），
 * 记进观察账（kind=asked、source=p2p），之后判断 / 兜底提醒 / 对分和群里点名 @aven 的同一条路（worker 侧 lib/lark-twin-shadow）。
 *
 * 排除全凭结构、不读正文：aven 自己发的（sender = notifyOpenId；不算别人找他，另记成 said，见下）、我们发出去的（发件簿 lib/lark-outbox isOwnSentMessage）、
 * bot 的私聊会话（会话对方是 bot；aven 私信 bot 的那个会话走 bot 自己的推送）、删了的、不是 p2p 的。
 * 他本人在别人私聊里说的话也记一行（kind=said、source=p2p，aven 11-28）：分身替他回了之后他有没有又接话（日报 lib/lark-twin-daily）、
 * 群里量得到（长连接推的），私聊里只有这一路看得见。只存结构（会话、消息 id、回的哪条、时间），不存正文、不触发判断（判断只看 asked）；
 * 我们用他的账号发出去的（发件簿里有的、结尾带分身标记的）不记——那不是他本人说的。
 * 游标：每轮从上次成功那轮的时刻往前多搜 5 分钟（搜索索引有延迟），按 message_id 去重（state.seen + 观察账）。
 * 搜索结果的时间只到分钟，新记的那几条再用一次批量 mget 取毫秒级 create_time（发现延迟要算到秒）；取不到就用分钟级的。
 * 每条记 foundAt（第一次看到它的时刻），`node scripts/lark-metrics.mjs --twin-latency` 按来源出发现延迟。
 *
 * 限流（aven 11-23：30 秒一轮，被限流就改 35 秒）：和 @aven 搜索、出口现拉这一串共用一份用户身份额度，档位只在 lib/lark-user-call-budget 记
 *（所有用户身份调用过 lib/lark-cli runAsUser 时按错误信封的结构化字段认限流；35 秒 → 60 秒 → 2 分钟 → 5 分钟，不再被限流每 10 分钟退一级）。
 * 这里每轮问 userPollDelay 定下一轮隔多久；退到 60 秒以上私信负责人一次（takeLimitNotice，几路里只有这里发）。
 * 用户身份调用走 lib/lark-cli runLarkCli（identity=user）自带的护栏（lib/lark-user-auth-guard：断网不调、限流误删的凭证放回）。
 * 私聊正文不进观察账（aven 11-23 定：键值正则盖不住「账号 ⏎ xxx ⏎ 密码 ⏎ xxx」这类自由排版的账号密码）：私聊行只存结构——发送人、会话、时间、
 * 链接、消息 id、foundAt，外加落盘前从正文里算好的需求号（requirements，对分时找相关提交用）。判断 / 对分读的是当场拉的私聊，不落盘。
 * 判断时模型写一句「对方要什么」（verdict.gist，不带账号 / 密码 / token），存进判断事件前再过一遍 redactDmText（已有的两件：
 * lib/lark-report-render redactSecrets 认键值形状 + 本机已知的密钥原值整段换掉）；兜底提醒里引用的是这句，不是正文。
 * 关：config.twin.dm === false 或 LARK_TWIN_DM=0（旁观整体关了也不跑）；间隔 config.twin.dmPollMs（默认 30000）。
 */
import { existsSync, readFileSync } from 'node:fs'

import { writeJsonAtomic } from './lark-fs.mjs'
import { runLarkCli } from './lark-cli.mjs'
import { redactSecrets as redactKnownValues } from './lark-env-login.mjs'
import { append } from './lark-feedback-log.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { isOwnSentMessage, isTwinSent } from './lark-outbox.mjs'
import { larkTwinDmStatePath, larkTwinObservationsPath } from './lark-paths.mjs'
import { loadKnownSecrets } from './lark-prd-cache-secret-scan.mjs'
import { redactSecrets as redactSecretShapes } from './lark-report-render.mjs'
import { readTwinObservations } from './lark-twin-ledger.mjs'
import { requirementIds } from './lark-twin-prompts.mjs'
import { cliErrorEnvelope, isRateLimited, limitNoticeText, releaseLimitNotice, takeLimitNotice, userPollDelay } from './lark-user-call-budget.mjs'
import { scheduleTwinWork, searchTimeMs, twinShadowEnabled } from './lark-twin-watch.mjs'
import { fetchExactCreateTimes } from './lark-twin-search.mjs'

export const DM_TIMING = Object.freeze({
  pollMs: 30_000, // aven 11-23 定
  minMs: 10_000, // 配置再小也不低于这个
  overlapMs: 5 * 60_000,
  firstLookbackMs: 10 * 60_000,
  recentCalls: 120, // state 里留最近多少次调用（30 秒一轮约 1 小时）
  summaryEveryMs: 60 * 60_000, // 每小时打一行汇总日志
})

export const twinDmEnabled = (config, env = process.env) => twinShadowEnabled(config, env) && config?.twin?.dm !== false && env.LARK_TWIN_DM !== '0'

export const configuredPollMs = (config) => {
  const value = Number(config?.twin?.dmPollMs)
  return Number.isFinite(value) && value > 0 ? Math.max(DM_TIMING.minMs, value) : DM_TIMING.pollMs
}

// 断点里 11-29 之前自己记的限流档位（intervalMs 等）不再用：档位只在 lib/lark-user-call-budget 记一份，这几个键读到就丢掉。
const LEGACY_RATE_KEYS = ['intervalMs', 'limitedCount', 'lastLimitedAt', 'notifiedAt']
const withoutLegacyRate = (state = {}) => Object.fromEntries(Object.entries(state).filter(([key]) => !LEGACY_RATE_KEYS.includes(key)))

// 这一轮从哪搜：上次成功那轮的时刻往前多搜 overlap；第一次从 now 往前 firstLookback 起。
export const dmSearchStartMs = ({ cursor, now, timing = DM_TIMING }) => (Date.parse(cursor || '') || now - timing.firstLookbackMs) - timing.overlapMs

// seen（{ messageId: 消息时刻 ms }）只留这一轮还搜得到的：比搜索起点再早一个 overlap 的丢掉。
export const pruneSeen = ({ seen = {}, startMs, timing = DM_TIMING }) => Object.fromEntries(Object.entries(seen).filter(([, atMs]) => Number(atMs) >= startMs - timing.overlapMs))

// 打码（纯函数，给判断事件里模型写的那几句用：gist / draft / reason / 对分的 note）：先按形状（已有的 redactSecrets），再把本机已知的密钥原值整段换掉。
// known = [{ value }]（loadKnownSecrets 的返回）。
// 私聊里常见、按形状那套认不出的写法（aven 11-28 定私聊正文打码后落盘，代答的私聊任务要存上下文）：中文键（密码 / 口令 / 验证码 / 密钥 / 私钥 / 助记词，
// 后面跟冒号、「是」或换行再写值）、不在形状表里的英文键（secret / api_key / client_secret / private_key …）。只换值、键留着（读的人知道这里原来有个密码）。
// 这是打码，不是解读人话：只认「键 + 值」的写法，认不出的照样留着——账号本身（邮箱 / 手机号）不打码，代答要用它认人。
const DM_SECRET_KEY = '(?:密码|口令|验证码|校验码|动态码|密钥|私钥|助记词|secret|client[_-]?secret|api[_-]?key|apikey|private[_-]?key|access[_-]?key)'
// 键和值之间要有分隔（冒号 / 等号 / 「是」「为」/ 空格 / 换行），「这个密码的规则」这种紧挨着字的不算。
const DM_KEY_VALUE = new RegExp(`(${DM_SECRET_KEY}(?:[ \\t]*[:：=][ \\t]*|[ \\t]*(?:是|为)[ \\t]*|[ \\t]*\\r?\\n[ \\t]*|[ \\t]+))([^\\s，,；;。]{3,})`, 'gi')
// 账号后面紧跟着一个字母数字混排的串、不写「密码」两个字（形如「a@b.c Xx00000aa」）：按形状当成账号 + 密码，账号留着、后面那串换掉。
// 账号认邮箱（含飞书把它渲染成的 [x](mailto:x) 链接）；后面那串要同时有字母和数字、6 位以上（「另一个帐号」「ok」这类不动）。
const DM_ACCOUNT_PAIR = /((?:\[[^\]\s]+@[^\]\s]+\]\(mailto:[^)\s]+\)|[\w.+-]+@[\w-]+(?:\.[\w-]+)+)[ \t]*(?:[\/|,，][ \t]*|[ \t]))(?=[^\s，,；;。]*[A-Za-z])(?=[^\s，,；;。]*\d)([^\s，,；;。]{6,})/g
export const redactDmFreeform = (text) => String(text ?? '').replace(DM_KEY_VALUE, (_, head) => `${head}***`).replace(DM_ACCOUNT_PAIR, (_, head) => `${head}***`)
export const redactDmText = (text, { known = [] } = {}) => redactKnownValues(redactDmFreeform(redactSecretShapes(text)), known.map((item) => item?.value))
// 已知密钥原值读两个本机文件：10 分钟读一次（账号文件改了最多晚 10 分钟生效）；读不到就只按形状打码。
const KNOWN_TTL_MS = 10 * 60_000
// node --test 下不给 load 就不读本机的账号 / 配置文件。
export const knownSecretsCache = ({ load = process.env.NODE_TEST_CONTEXT ? () => [] : loadKnownSecrets, ttlMs = KNOWN_TTL_MS, now = Date.now } = {}) => {
  let at = 0
  let known = []
  return () => {
    if (now() - at >= ttlMs || !at) {
      at = now()
      try { known = load() } catch { known = [] }
    }
    return known
  }
}

// 一条搜索结果 → 观察账的一行（kind=asked、source=p2p）；不该记的返回 null。只看结构：会话类型、发送人、会话对方、发件簿。
// 正文不落盘（没有 text 字段）；只从正文里取需求号存成 requirements（没有就不带这个字段）。
export const observationFromDm = (message, { principal, botIds = [], skipChatIds = [], isOwn = () => false, foundAt }) => {
  const sender = message?.sender || {}
  const at = searchTimeMs(message?.create_time)
  if (!principal || !message?.message_id || !message.chat_id || !at || message.deleted) return null
  if (message.chat_type !== 'p2p' || sender.sender_type !== 'user' || !sender.id || sender.id === principal) return null
  const partner = message.chat_partner?.open_id || null
  if (skipChatIds.includes(message.chat_id) || (partner && botIds.includes(partner))) return null
  if (isOwn({ chatId: message.chat_id, messageId: message.message_id })) return null
  const requirements = requirementIds(String(message.content || ''))
  return {
    at: new Date(at).toISOString(),
    foundAt: new Date(foundAt).toISOString(),
    kind: 'asked',
    chatId: message.chat_id,
    chatType: 'p2p',
    messageId: message.message_id,
    sender: sender.id,
    replyTo: message.reply_to || message.parent_id || null,
    thread: message.thread_id || null,
    mentions: [],
    ...(requirements.length ? { requirements } : {}),
    chatName: null,
    senderName: sender.name || null,
    link: message.message_app_link || null,
    source: 'p2p',
  }
}

// 他本人在别人私聊里发的一条 → 观察账的一行（kind=said、source=p2p）；不该记的返回 null。和上面同一套结构排除（bot 的私聊会话、跳过的会话、删了的），
// 另剔掉我们用他的账号发的（lib/lark-outbox isTwinSent：发件簿里有的，或结尾带分身标记；正文只在这里看一眼结尾、不落盘）。
// 只存结构，没有 text / foundAt（发现延迟只量别人找他的）。
export const saidFromDm = (message, { principal, botIds = [], skipChatIds = [], isOwn = () => false }) => {
  const sender = message?.sender || {}
  const at = searchTimeMs(message?.create_time)
  if (!principal || !message?.message_id || !message.chat_id || !at || message.deleted) return null
  if (message.chat_type !== 'p2p' || sender.sender_type !== 'user' || sender.id !== principal) return null
  const partner = message.chat_partner?.open_id || null
  if (skipChatIds.includes(message.chat_id) || (partner && botIds.includes(partner))) return null
  if (isTwinSent({ chatId: message.chat_id, messageId: message.message_id, senderId: sender.id, text: message.content, principal, isOwn })) return null
  return {
    at: new Date(at).toISOString(),
    kind: 'said',
    chatId: message.chat_id,
    chatType: 'p2p',
    messageId: message.message_id,
    sender: principal,
    replyTo: message.reply_to || message.parent_id || null,
    thread: message.thread_id || null,
    mentions: [],
    source: 'p2p',
  }
}

const isoSeconds = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z')

export const searchDms = async ({ startMs, run = runLarkCli }) => {
  const args = ['im', '+messages-search', '--chat-type', 'p2p', '--sender-type', 'user', '--start', isoSeconds(startMs), '--page-size', '50', '--page-all', '--page-limit', '4', '--no-reactions', '--format', 'json']
  const result = await run(args, { identity: 'user' })
  if (result.code !== 0) return { ok: false, messages: [], limited: isRateLimited(result), reason: String(cliErrorEnvelope(result)?.message || result.stderr || result.stdout || '').trim().slice(-200) }
  try {
    return { ok: true, messages: JSON.parse(result.stdout).data?.messages || [], limited: false }
  } catch (error) {
    return { ok: false, messages: [], limited: false, reason: `解析失败：${error.message}` }
  }
}

// 搜索结果补毫秒级时间（fetchExactCreateTimes）挪到 lib/lark-twin-search（12-06，日报算第一句多快也要用；daily 不能 import 这里，会成环）。
export { fetchExactCreateTimes }

const readState = (path) => {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) || {} : {}
  } catch {
    return {}
  }
}

const quantile = (values, q) => {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))] : null
}

// 最近调用的汇总（日志 / 体检看）：次数、耗时中位 / 最慢、命中、新记、被限流、失败。
export const summarizeCalls = (calls = []) => ({
  calls: calls.length,
  p50Ms: quantile(calls.map((call) => call.ms), 0.5),
  maxMs: calls.length ? Math.max(...calls.map((call) => call.ms || 0)) : null,
  hits: calls.reduce((sum, call) => sum + (call.hits || 0), 0),
  added: calls.reduce((sum, call) => sum + (call.added || 0), 0),
  limited: calls.filter((call) => call.limited).length,
  failed: calls.filter((call) => !call.ok).length,
})

/**
 * 一轮（deps 全可注入，单测不碰网络和文件）：搜 → 按结构挑 → 去重 → 补毫秒时间 → 追加观察账 → 换挡。返回新 state 和这轮的情况。
 * deps：search / exactTimes / isOwn / ledgerIds（观察账里已有的 id 集合，只在有新候选时读）/ appendRecord。
 * added 只是别人找他的那些（调用方据此起判断）；他本人说的记在 said 里，不起判断。两种的毫秒时间同一次 mget 补。
 */
export const pollDmOnce = async ({ config, state = {}, now, deps, timing = DM_TIMING }) => {
  const principal = config.notifyOpenId
  const botIds = [config.botOpenId, config.botAppId].filter(Boolean)
  const skipChatIds = Array.isArray(config.twin?.dmSkipChatIds) ? config.twin.dmSkipChatIds : []
  const startMs = dmSearchStartMs({ cursor: state.cursor, now, timing })
  const startedAt = deps.clock ? deps.clock() : now
  const found = await deps.search({ startMs })
  const finishedAt = deps.clock ? deps.clock() : now
  let next = withoutLegacyRate(state)
  const added = []
  const said = []
  let limited = Boolean(found.limited)
  if (found.ok) {
    const seen = pruneSeen({ seen: state.seen || {}, startMs, timing })
    const candidates = []
    for (const message of found.messages) {
      if (seen[message?.message_id]) continue
      const record = observationFromDm(message, { principal, botIds, skipChatIds, isOwn: deps.isOwn, foundAt: finishedAt })
        || saidFromDm(message, { principal, botIds, skipChatIds, isOwn: deps.isOwn })
      if (record && !candidates.some((item) => item.messageId === record.messageId)) candidates.push(record)
    }
    const inLedger = candidates.length ? deps.ledgerIds() : new Set()
    const fresh = candidates.filter((record) => !inLedger.has(record.messageId))
    const exact = await deps.exactTimes({ ids: fresh.map((record) => record.messageId) })
    limited ||= Boolean(exact.limited)
    for (const record of fresh) {
      const exactMs = exact.times.get(record.messageId)
      const final = exactMs ? { ...record, at: new Date(exactMs).toISOString(), exactAt: true } : record
      if (deps.appendRecord(final)) (final.kind === 'said' ? said : added).push(final)
    }
    // 记进去了的、本来就在账里的才算看过；追加失败的下轮再来。
    for (const record of [...candidates.filter((item) => inLedger.has(item.messageId)), ...added, ...said]) seen[record.messageId] = Date.parse(record.at)
    next = { ...next, cursor: new Date(now).toISOString(), seen }
  }
  const call = { at: new Date(now).toISOString(), ms: finishedAt - startedAt, hits: found.messages.length, added: added.length, ok: found.ok, ...(limited ? { limited: true } : {}) }
  next = { ...next, lastCall: call, recent: [...(next.recent || []), call].slice(-timing.recentCalls) }
  return { state: next, call, added, said, reason: found.ok ? null : found.reason }
}

const ledgerIdsOf = (path) => () => new Set(readTwinObservations({ path }).map((record) => record.messageId))

// 网关里起一路：setTimeout 链（间隔随限流换挡变），上一轮没跑完不叠。
export const startTwinDmPoll = ({ config, store = null, statePath = larkTwinDmStatePath, ledgerPath = larkTwinObservationsPath, deps = {} }) => {
  if (!twinDmEnabled(config)) return { stop: () => {}, tick: async () => null }
  const now = deps.now || Date.now
  const save = deps.save || writeJsonAtomic
  const run = deps.run || runLarkCli
  const log = deps.log || console.log
  const warn = deps.warn || console.warn
  const base = configuredPollMs(config)
  // 下一轮隔多久：配置的间隔和用户身份调用的限流档位取大的（lib/lark-user-call-budget，和 @aven 搜索同一份）。
  const pollDelay = () => (deps.pollDelay || userPollDelay)({ base })
  const pollDeps = {
    search: deps.search || ((input) => searchDms({ ...input, run })),
    exactTimes: deps.exactTimes || ((input) => fetchExactCreateTimes({ ...input, run })),
    isOwn: deps.isOwn || ((input) => isOwnSentMessage(input)),
    ledgerIds: deps.ledgerIds || ledgerIdsOf(ledgerPath),
    appendRecord: deps.appendRecord || ((record) => append(ledgerPath, record, warn)),
    clock: now,
  }
  let timer = null
  let stopped = false
  let running = false
  const tick = async () => {
    if (running) return null
    running = true
    try {
      const state = readState(statePath)
      const result = await pollDmOnce({ config, state, now: now(), deps: pollDeps })
      let next = result.state
      // 用户身份调用的限流档位退到 60 秒以上：私信他一次（几路共用一份额度，只有这里发；没发出去撤回「告诉过」，下轮再说）。
      const notice = (deps.takeLimitNotice || takeLimitNotice)()
      if (notice) {
        const sent = await (deps.send || sendPrincipalNote)({ config, store, text: limitNoticeText(notice), kind: 'twin_dm_limited', idempotencyKey: `twin-dm-limited-${notice}-${new Date(now()).toISOString().slice(0, 10)}` })
        if (!sent?.ok) (deps.releaseLimitNotice || releaseLimitNotice)()
      }
      const interval = pollDelay() / 1000
      if (result.reason) warn(`[lark-gateway] 分身私聊轮询：搜索失败（${result.call.limited ? `被限流，当前 ${interval} 秒一轮` : '下轮重试'}）：${result.reason}`)
      if (result.added.length) log(`[lark-gateway] 分身私聊轮询：新记 ${result.added.length} 条私聊（本次 ${result.call.ms}ms、命中 ${result.call.hits}，当前 ${interval} 秒一轮）`)
      const summaryDue = now() - (Date.parse(next.lastSummaryAt || '') || 0) >= DM_TIMING.summaryEveryMs
      if (summaryDue && next.recent?.length) {
        const s = summarizeCalls(next.recent)
        log(`[lark-gateway] 分身私聊轮询：近 ${s.calls} 次耗时中位 ${s.p50Ms}ms、最慢 ${s.maxMs}ms，命中 ${s.hits}、新记 ${s.added}、被限流 ${s.limited}、失败 ${s.failed}；当前 ${interval} 秒一轮`)
        next = { ...next, lastSummaryAt: new Date(now()).toISOString() }
      }
      save(statePath, next)
      // 新记了私聊：当场建旁观任务去判（aven 11-23：到了就判；没有任何攒着等的窗口）。
      if (result.added.length) (deps.schedule || scheduleTwinWork)({ config, store, now: now(), ledgerPath, why: '私聊新消息' })
      return result
    } catch (error) {
      warn(`[lark-gateway] 分身私聊轮询异常（忽略）：${String(error?.message || error).slice(0, 200)}`)
      return null
    } finally {
      running = false
    }
  }
  const schedule = () => {
    if (stopped) return
    timer = setTimeout(async () => {
      await tick()
      schedule()
    }, pollDelay())
    timer.unref?.()
  }
  schedule()
  return { stop: () => { stopped = true; clearTimeout(timer) }, tick }
}
