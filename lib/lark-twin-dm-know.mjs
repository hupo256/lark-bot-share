/**
 * 私聊判断时「aven 知道的事」（aven 12-06 私聊草稿改进 A：放行率低不在语气长短，在草稿看不到他知道的事）。
 * 三块，都按结构取（会话 id、发送人、时间窗、发件簿的身份），不读人话、不加词表：
 *   ① 他怎么说话：runtime/persona/aven-voice.md 整份（跨任务不变，判断提示放在前段）+ 例子库 aven-examples.jsonl 里同一个私聊会话的往来（按会话 id，挑最近 n 段）；
 *   ② 他近几小时在别的会话说过的话（跨会话、去掉这段私聊本身）：观察账里他本人的发言（群里的带正文；私聊的只存结构，用他的身份取回正文、打码），
 *      加发件簿里从他账号发出去的（分身代答、他放行的草稿、会话代发）；
 *   ③ 对方是谁：人员名录（常任角色 / 部门 / 各需求里担过的角色），没登记的照实说没登记，不猜。
 * 判断（lib/lark-twin-shadow）和回放（scripts/lark-twin-dm-replay.mjs 新链路）用同一个 dmKnowledgeOf，回放把 untilMs 设成问话那一刻。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { runLarkCli, larkCallFailed } from './lark-cli.mjs'
import { renderMessageBody } from './lark-msg-render.mjs'
import { listOutboxAll } from './lark-outbox.mjs'
import { carriesTwinTag } from './lark-outbound-routes.mjs'
import { larkRuntimeDir } from './lark-paths.mjs'
import { learnedRolesOf, personByOpenId } from './lark-people-directory.mjs'

export const KNOW_LIMITS = Object.freeze({ windowMs: 6 * 3_600_000, recent: 24, examples: 10, lineChars: 160 })
export const VOICE_PATH = join(larkRuntimeDir, 'persona', 'aven-voice.md')
export const EXAMPLES_PATH = join(larkRuntimeDir, 'persona', 'aven-examples.jsonl')

const flat = (text) => String(text || '').replace(/<at\b[^>]*>([^<]*)<\/at>/g, '@$1').replace(/!\[Image\]\([^)]*\)|\[Image:\s*[^\]]*\]|\[图片\]/g, '[图]').replace(/<file\b[^>]*\/>/g, '[文件]').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text)
// 结尾的分身标记（lib/lark-outbound-routes withTwinTag）给模型看没用，去掉；是不是我们代发的另有来源标注。
const untag = (text) => flat(text).replace(/\s*[（(]Aven\.bot[）)]\s*$/, '')

// 读文件按修改时间缓存（例子库 1.7MB，每判一条都整份读不划算）。
const cache = new Map()
const readCached = (path, parse) => {
  try {
    if (!existsSync(path)) return null
    const mtime = statSync(path).mtimeMs
    const hit = cache.get(path)
    if (hit && hit.mtime === mtime) return hit.value
    const value = parse(readFileSync(path, 'utf8'))
    cache.set(path, { mtime, value })
    return value
  } catch {
    return null
  }
}
export const readVoiceGuide = ({ path = VOICE_PATH } = {}) => readCached(path, (text) => text.trim() || null)
export const readExampleRows = ({ path = EXAMPLES_PATH } = {}) => readCached(path, (text) => text.split('\n').filter(Boolean).flatMap((line) => {
  try { return [JSON.parse(line)] } catch { return [] }
})) || []

// ① 例子库里同一个会话的往来：最近 limit 段，旧 → 新，每段「之前说的 → aven 回的」。纯函数。
export const examplesWith = ({ rows = [], chatId, limit = KNOW_LIMITS.examples, chars = KNOW_LIMITS.lineChars }) => (chatId ? rows.filter((row) => row?.chat === chatId && row.reply)
  .sort((a, b) => String(a.t).localeCompare(String(b.t)))
  .slice(-limit)
  .map((row) => `${String(row.t || '').slice(0, 16)} ${clip(flat(String(row.ctx || '').split(' / ').slice(-2).join(' / ')), chars)}\n  → aven：${clip(flat(row.reply), chars)}`) : [])

// ② 时间窗里他在别的会话说过的话（纯函数，正文补取在 dmKnowledgeOf）：观察账 said（他本人）+ 发件簿 as=user（我们用他账号发的）。
// 同一条消息两边都有的（群里分身代发的也会记成 said）按发件簿那条算（标代发）。返回旧 → 新：{ atMs, chatId, messageId, p2p, by: 'aven' | 'twin', text | null }。
export const recentRowsOf = ({ observations = [], outbox = [], sinceMs, untilMs, excludeChatId = null }) => {
  const inWindow = (atMs) => atMs >= sinceMs && atMs < untilMs
  const sent = outbox.filter((entry) => entry?.as === 'user' && entry.chatId !== excludeChatId && !entry.recalled && inWindow(Date.parse(entry.at || '')))
    .map((entry) => ({ atMs: Date.parse(entry.at), chatId: entry.chatId, messageId: entry.messageId || null, p2p: null, by: 'twin', text: untag(entry.text) }))
  const sentIds = new Set(sent.map((row) => row.messageId).filter(Boolean))
  const said = observations.filter((row) => row?.kind === 'said' && row.chatId !== excludeChatId && !sentIds.has(row.messageId) && inWindow(Date.parse(row.at || '')))
    // 群里转发的邮件卡片（正文以 <card 开头的是卡片消息，整封邮件）不是他说的话。
    .filter((row) => row.source === 'p2p' || (row.text && !String(row.text).startsWith('<card')))
    .map((row) => ({ atMs: Date.parse(row.at), chatId: row.chatId, messageId: row.messageId || null, p2p: row.source === 'p2p', by: carriesTwinTag(row.text) ? 'twin' : 'aven', text: row.source === 'p2p' ? null : untag(row.text) }))
  return [...said, ...sent].sort((a, b) => a.atMs - b.atMs)
}

// 私聊会话 → 对方名字：观察账里这个会话别人找他的那几行（kind=asked）记着发送人；名录有名字的用名录的。
export const peerOfChat = ({ chatId, observations = [], config = {}, people } = {}) => {
  const asked = [...observations].reverse().find((row) => row?.kind === 'asked' && row.chatId === chatId && row.sender)
  if (!asked) return null
  return personByOpenId(asked.sender, { config, people })?.name || asked.senderName || null
}

// ③ 对方是谁（纯函数）：名字、常任角色、部门、各需求里担过的角色；都没有就照实说没登记。
export const senderProfileOf = ({ openId, name = null, config = {}, people } = {}) => {
  const entry = openId ? personByOpenId(openId, { config, people }) : null
  const shown = entry?.name || name || '?'
  const learned = entry ? learnedRolesOf(entry) : []
  const parts = [entry?.role, entry?.dept, learned.length ? `需求里担过：${learned.join(' / ')}` : null].filter(Boolean)
  return parts.length ? `${shown}（${parts.join('，')}）` : `${shown}（名录里没登记角色）`
}

// 用他的身份批量取消息正文（mget 一次最多 50 条）：返回 Map(messageId → 正文)，取不到的不在里面。
export const fetchMessageTexts = async ({ messageIds = [], run = runLarkCli }) => {
  const out = new Map()
  for (let index = 0; index < messageIds.length; index += 50) {
    const ids = messageIds.slice(index, index + 50)
    const result = await run(['api', 'GET', '/open-apis/im/v1/messages/mget', '--params', JSON.stringify({ message_ids: ids }), '--format', 'json'], { identity: 'user' })
    if (larkCallFailed(result)) continue
    try {
      for (const item of JSON.parse(result.stdout).data?.items || []) {
        if (item?.message_id && !item.deleted) out.set(item.message_id, (item.body ? renderMessageBody(item) : null) ?? item.body?.content ?? '')
      }
    } catch {
      // 读不懂的这一批当没取到
    }
  }
  return out
}

/**
 * 一条私聊的「aven 知道的事」：{ voice, examples: [段], recent: [行], who }。
 * record：观察账那一行（chatId / sender / senderName）；untilMs：只取这一刻之前的（线上 = 判断这一刻，回放 = 问话那一刻）。
 * fmtAt(ms)：行首时间怎么写（和「之前的消息」同一种写法，免得模型看到两种时区）。取不到的块就空着，不挡判断。
 * deps：observations / outbox / people / texts（取私聊发言正文）/ chatName（群名）/ redact / examples / voice，单测和回放注入。
 */
// 行首时间默认和判断提示里「之前的消息」同一种写法（lib/lark-twin-prompts shadowLine 取 ISO 的 MM-DDTHH:mm）。
export const fmtShadowAt = (ms) => new Date(ms).toISOString().slice(5, 16)
export const dmKnowledgeOf = async ({ record, untilMs = Date.now(), config = {}, fmtAt = fmtShadowAt, limits = KNOW_LIMITS, deps = {} }) => {
  const observations = deps.observations ? deps.observations() : []
  const people = deps.people ? deps.people() : undefined
  const sinceMs = untilMs - limits.windowMs
  const outbox = (deps.outbox || listOutboxAll)({ sinceMs, untilMs, as: 'user' })
  const rows = recentRowsOf({ observations, outbox, sinceMs, untilMs, excludeChatId: record?.chatId }).slice(-limits.recent)
  const missing = rows.filter((row) => row.text === null && row.messageId).map((row) => row.messageId)
  const texts = missing.length ? await (deps.texts || ((ids) => fetchMessageTexts({ messageIds: ids })))(missing).catch(() => new Map()) : new Map()
  const redact = deps.redact || ((text) => text)
  // 发件簿那几行没记会话形态：观察账里这个会话有私聊行就是私聊，否则按群。
  const p2pChats = new Set(observations.filter((row) => row?.source === 'p2p').map((row) => row.chatId))
  const names = new Map()
  const whereOf = async (row) => {
    if (names.has(row.chatId)) return names.get(row.chatId)
    const p2p = row.p2p ?? p2pChats.has(row.chatId)
    const peer = p2p ? peerOfChat({ chatId: row.chatId, observations, config, people }) : null
    const name = p2p ? null : await Promise.resolve(deps.chatName ? deps.chatName(row.chatId) : '').catch(() => '')
    const where = p2p ? `私聊 ${peer || '某人'}` : `群「${name || '?'}」`
    names.set(row.chatId, where)
    return where
  }
  const recent = []
  for (const row of rows) {
    const text = row.text ?? flat(texts.get(row.messageId) || '')
    if (!text) continue
    const by = row.by === 'twin' ? 'aven 的账号代发（分身 / 他的会话）' : 'aven'
    recent.push(`${fmtAt(row.atMs)} ${await whereOf(row)} ${by}：${clip(redact(text), limits.lineChars)}`)
  }
  return {
    voice: deps.voice ? deps.voice() : readVoiceGuide(),
    // 例子库是他以前的私聊原文，进提示前同样打码。
    examples: examplesWith({ rows: deps.examples ? deps.examples() : readExampleRows(), chatId: record?.chatId, limit: limits.examples, chars: limits.lineChars }).map(redact),
    recent,
    who: senderProfileOf({ openId: record?.sender || null, name: record?.senderName || null, config, people }),
  }
}
