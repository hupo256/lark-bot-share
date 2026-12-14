/**
 * 数字分身的观察账（aven 11-16「数字分身一定要落实下去，不能停」；docs/plan/plan-iteration-2026-11-05.md 批 4.1 改口径）。
 *
 * 为什么要它：原来的「直接采纳率」只数被扣下的草稿（改码没做成那种），bot 平时直接在群里答、不经过负责人，11-05 ~ 11-16 一条数据都没有；
 * 而别人找负责人的事多数是直接 @ 他（11-02 起这类消息 bot 不处理），分身「该接而没接」的那部分完全看不见。
 * 这里只记账、不处理：不送分类、不建任务、不回话、不调接口、不花 token（同步追加 jsonl，gateway 纯度闸放行）。
 *   asked：群里别人 @ 了负责人、没叫 bot 的消息——本该分身接的事；
 *   said ：负责人自己在群里说的话（没叫 bot 的）——他实际怎么回的，是学口吻 / 取舍的语料，也用来判 bot 替他答完他有没有又接话。
 * 由此算分身的两个数（summarizeTwin，进 19:00 日报「线上指标」）：
 *   代答覆盖率 = bot 替他答了别人的 ÷（bot 答的 + 别人直接 @ 他的）；站住率 = bot 答完他没再接话的 ÷ bot 答的。
 * runtime/lark-twin-observations.jsonl（gitignore、0600），留 90 天（网关每天追加第一条时顺手清，同进程不抢写）。
 * node --test 下没指定路径不落盘（同决策日志口径）。记账失败只记日志，绝不挡消息处理。
 */
import { existsSync, readFileSync } from 'node:fs'

import { append, readJsonl, resolvePath } from './lark-feedback-log.mjs'
import { larkTwinObservationsPath } from './lark-paths.mjs'
import { writeFileAtomic } from './lark-fs.mjs'

const ENV_KEY = 'LARK_TWIN_OBSERVATIONS_PATH'
export const TWIN_KEEP_MS = 90 * 86_400_000
// replyMs：别人 @ 他之后多久内他的回话还算在回这条；nearbyMs：没引用、没 @ 回去时，同群紧跟着说的话也算；stepInMs：bot 答完多久内他接话算「又接话」。
export const TWIN_WINDOWS = Object.freeze({ replyMs: 24 * 3_600_000, nearbyMs: 30 * 60_000, stepInMs: 2 * 3_600_000 })

const clip = (text, max) => {
  const value = String(text || '').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}
const pathOf = (path) => resolvePath(path, larkTwinObservationsPath, ENV_KEY)

// 这条群消息要不要记、记成哪种。toBot = 本条是对 bot 说的（@bot / 回复 bot 回执）：bot 自己会处理，回复义务另有账，不重复记。
// foundAt：网关第一次看到它的时刻（推送到达）；回填脚本传 null 不记（回填时刻不是发现时刻）。
// followUp：没 @ 他、但接着他的事说的（回在分身那条下面 / @ 过他的人接着说，lib/lark-twin-followup followUpOfPush，调用方查好传进来 { messageId, via? }）——也记成 asked、followUpOf 指那条。
export const twinObservationOf = ({ msg, config, toBot = false, now = Date.now(), foundAt = now, followUp = null }) => {
  const principal = config?.notifyOpenId
  if (!principal || !msg?.messageId || !msg.chatId || msg.chatType === 'p2p' || msg.senderType === 'bot') return null
  const mine = msg.senderOpenId === principal
  // 别人对 bot 说的不记（bot 自己处理）；负责人自己 @bot 的要记——那是他把别人 @ 他的事转给 bot（「cc @Aven.bot api 好了，开始吧」），
  // 就是他对那条的回应（aven 11-18：别人 @ 他的多半是活，他直接转 bot 或确认后再转；不记就被算成「没见你回」）。
  if (toBot && !mine) return null
  const mentions = (msg.mentions || []).filter((mention) => mention?.id).map((mention) => ({ id: mention.id, name: mention.name || null }))
  const atHim = mentions.some((mention) => mention.id === principal)
  const kind = mine ? 'said' : atHim || followUp?.messageId ? 'asked' : null
  if (!kind) return null
  const following = !mine && !atHim && followUp?.messageId
  return {
    ...(mine && toBot ? { toBot: true } : {}),
    at: new Date(msg.createTimeMs || now).toISOString(),
    ...(kind === 'asked' && foundAt ? { foundAt: new Date(foundAt).toISOString() } : {}),
    kind,
    chatId: msg.chatId,
    messageId: msg.messageId,
    sender: msg.senderOpenId || null,
    replyTo: msg.replyToDirect || null,
    thread: msg.threadRootId || null,
    ...(msg.rootId ? { root: msg.rootId } : {}),
    mentions,
    text: clip(msg.text, 1500),
    ...(following ? { followUpOf: followUp.messageId, ...(followUp.via ? { via: followUp.via } : {}) } : {}),
  }
}

// 超过 keepMs 的行清掉（原子写）；没有可清的不动文件。返回清了几行。
export const pruneTwinObservations = ({ path = null, now = Date.now(), keepMs = TWIN_KEEP_MS } = {}) => {
  const file = pathOf(path)
  if (!file || !existsSync(file)) return 0
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
  const kept = lines.filter((line) => {
    try {
      return Date.parse(JSON.parse(line).at || '') >= now - keepMs
    } catch {
      return false
    }
  })
  if (kept.length === lines.length) return 0
  writeFileAtomic(file, kept.length ? `${kept.join('\n')}\n` : '')
  return lines.length - kept.length
}

let lastPruneDay = null
// 网关每条群消息调一次：该记的追加一行，返回记下的那条（没记返回 null）。任何异常都吞掉。
export const noteTwinObservation = ({ msg, config, toBot = false, path = null, now = Date.now(), foundAt = now, followUp = null, log = console.warn } = {}) => {
  try {
    const record = twinObservationOf({ msg, config, toBot, now, foundAt, followUp })
    const file = pathOf(path)
    if (!record || !file) return null
    const day = new Date(now).toISOString().slice(0, 10)
    if (day !== lastPruneDay) {
      lastPruneDay = day
      pruneTwinObservations({ path: file, now })
    }
    return append(file, record, log) ? record : null
  } catch (error) {
    log(`[lark-twin] 观察账记账失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
    return null
  }
}

// 同一条消息只算一次（lark-cli 可能把同一事件投两次；开盖补拉也会再来一遍）。
export const readTwinObservations = ({ path = null, sinceMs = 0 } = {}) => {
  const seen = new Set()
  return readJsonl(pathOf(path), sinceMs).filter((record) => record?.messageId && !seen.has(record.messageId) && seen.add(record.messageId))
}

// ── 统计 ───────────────────────────────────────────────────

const ms = (record) => Date.parse(record?.at || '')
const within = (range, record) => ms(record) >= range.fromMs && ms(record) < range.toMs
const mentionsOf = (record, openId) => (record.mentions || []).some((mention) => mention.id === openId)
// 负责人这句是不是冲着那条 @ 他的消息说的：引用了它 / 在它的回复串或同一个话题里 / @ 回了发问的人。
const answersAsk = (said, ask) => said.replyTo === ask.messageId || said.thread === ask.messageId || Boolean(ask.thread && said.thread === ask.thread) || mentionsOf(said, ask.sender)
const median = (values) => {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  return sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length / 2) - 1)] : null
}

// 每条「别人 @ 他」配上他后来的回话：先找明确冲着它说的（via=reply，replyMs 内），没有再认同群紧跟着的一句（via=nearby，nearbyMs 内）。
export const pairAsks = ({ observations = [], range, windows = TWIN_WINDOWS }) => {
  const said = observations.filter((record) => record.kind === 'said').sort((a, b) => ms(a) - ms(b))
  // 私聊（source=p2p，lib/lark-twin-dm）不进这里：观察账不记他私聊里说的话，配不上回话会全算成「没回」；私聊回没回由旁观对分读那段私聊判。
  // @ 过他的人没 @ 他接着说的（followUpOf、不是回分身那条）也不进：多半不是在跟他说，算进来全成「没回」。
  return observations.filter((record) => record.kind === 'asked' && record.source !== 'p2p' && (!record.followUpOf || record.via === 'twin_thread') && within(range, record)).map((ask) => {
    const later = said.filter((record) => record.chatId === ask.chatId && ms(record) > ms(ask) && ms(record) - ms(ask) <= windows.replyMs)
    const direct = later.find((record) => answersAsk(record, ask)) || null
    const reply = direct || later.find((record) => ms(record) - ms(ask) <= windows.nearbyMs) || null
    return { ask, reply, via: reply ? (direct ? 'reply' : 'nearby') : null, waitMs: reply ? ms(reply) - ms(ask) : null }
  })
}

// bot 答完之后负责人又接话的那些结论。引用了被答的那条 / 在它的回复串里：明确冲着它，都算。只是 @ 回了那个人：只算在这句之前最近的那条结论上
// ——11-16 实数：aven 一句「@Marcus 50 or 100 …」（另一件事）被记成对之前 2 小时里 bot 回 Marcus 的 7 条结论都接了话，站住率算成 46%，实际 13 条里最多 1 条。
const steppedInOf = ({ forOthers, said, windows }) => {
  const stepped = new Set()
  for (const record of said) {
    const before = forOthers.filter((entry) => entry.chatId === record.chatId && ms(record) > ms(entry) && ms(record) - ms(entry) <= windows.stepInMs)
    for (const entry of before) if (entry.anchor && (record.replyTo === entry.anchor || record.thread === entry.anchor)) stepped.add(entry)
    const latest = before.filter((entry) => mentionsOf(record, entry.to)).sort((a, b) => ms(b) - ms(a))[0]
    if (latest) stepped.add(latest)
  }
  return stepped
}

// conclusions：发件簿里 bot 给出的实质结论（调用方按阶段筛好）。只看群里（oc_）、回给负责人以外的人的那些。
// principalOpenId 没传时取观察账里 said 的发送人（就是负责人）；两头都没有就分不出「回给别人」，bot 那半按 0。
// respondedIds：旁观对分 / 兜底提醒核实过他回应了的 @（贴了 Get / OK、私聊回的、直接改代码发环境的）——观察账只看得到群里说的话，
// 这些配不上回话但确实回应了，算「回了」，不进回话时长中位数（aven 11-18）。
export const summarizeTwin = ({ observations = [], conclusions = [], range, principalOpenId = null, windows = TWIN_WINDOWS, respondedIds = new Set() }) => {
  const said = observations.filter((record) => record.kind === 'said')
  const principal = principalOpenId || said[0]?.sender || null
  const pairs = pairAsks({ observations, range, windows }).map((pair) => (pair.reply || !respondedIds.has(pair.ask.messageId) ? pair : { ...pair, via: 'shadow' }))
  const replied = pairs.filter((pair) => pair.reply || pair.via === 'shadow')
  const forOthers = principal
    ? conclusions.filter((entry) => String(entry.chatId || '').startsWith('oc_') && entry.to && entry.to !== principal && within(range, entry))
    : []
  // 转给 bot 的那句不算「bot 答完他又接话」。
  const steppedIn = steppedInOf({ forOthers, said: said.filter((record) => !record.toBot), windows })
  const total = forOthers.length + pairs.length
  return {
    recorded: observations.length,
    asked: pairs.length,
    replied: replied.length,
    noReply: pairs.length - replied.length,
    replyP50Ms: median(replied.map((pair) => pair.waitMs)),
    forwarded: replied.filter((pair) => pair.reply?.toBot).length,
    // 「记下你在群里说的 N 句」：私聊里他说的（source=p2p，11-28 起记，只存结构）不算群里的。
    said: said.filter((record) => record.source !== 'p2p' && within(range, record)).length,
    botForOthers: forOthers.length,
    steppedIn: steppedIn.size,
    coverage: total ? forOthers.length / total : null,
    standRate: forOthers.length ? (forOthers.length - steppedIn.size) / forOthers.length : null,
    unanswered: pairs.filter((pair) => !pair.reply && pair.via !== 'shadow').map((pair) => ({ chatId: pair.ask.chatId, messageId: pair.ask.messageId, text: clip(pair.ask.text, 60) })),
  }
}

// ── 发现延迟（aven 11-23）─────────────────────────────────────

// 观察账一行来自哪：p2p（私聊轮询）/ search（群里 @aven 的搜索）/ push（bot 在的群，长连接推送）。
export const observationSource = (record) => record?.source || 'push'
const quantileOf = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))] : null)

// 按来源统计 foundAt − at（消息发出到我们第一次看到）的中位 / p90 / 最大，单位毫秒。没有 foundAt 的（老记录、回填的）不算。
// 搜索那路的 at 只到分钟（实际偏大 0–60 秒），私聊那路补过毫秒级时间（exactAt）。
export const summarizeDiscovery = ({ observations = [], range = null }) => {
  const groups = {}
  for (const record of observations) {
    if (record?.kind !== 'asked' || !record.foundAt) continue
    if (range && !(ms(record) >= range.fromMs && ms(record) < range.toMs)) continue
    const lag = Date.parse(record.foundAt) - ms(record)
    if (!Number.isFinite(lag)) continue
    ;(groups[observationSource(record)] ||= []).push(Math.max(0, lag))
  }
  return Object.fromEntries(Object.entries(groups).sort(([a], [b]) => a.localeCompare(b)).map(([source, lags]) => {
    const sorted = lags.sort((a, b) => a - b)
    return [source, { n: sorted.length, p50Ms: quantileOf(sorted, 0.5), p90Ms: quantileOf(sorted, 0.9), maxMs: sorted.at(-1) }]
  }))
}

const SOURCE_TEXT = { p2p: '私聊轮询', search: '群 @aven 搜索', push: '推送（bot 在的群）' }
const secs = (value) => (value === null ? '--' : value < 120_000 ? `${Math.round(value / 1000)} 秒` : `${Math.round(value / 60_000)} 分钟`)
export const renderDiscovery = (summary) => {
  const rows = Object.entries(summary)
  if (!rows.length) return ['还没有带 foundAt 的记录']
  return rows.map(([source, row]) => `${SOURCE_TEXT[source] || source}：${row.n} 条，中位 ${secs(row.p50Ms)}、p90 ${secs(row.p90Ms)}、最慢 ${secs(row.maxMs)}`)
}
