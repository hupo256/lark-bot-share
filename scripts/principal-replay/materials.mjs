/**
 * 负责人私信回放的材料：把线上运行目录还原成「那条消息刚到」的样子（scripts/lark-principal-session-replay.mjs）。全部只读线上数据。
 * 纯函数（mirrorAsOf / cutByAt / taskOf / draftsOf / dropOldReplies）带单测；其余是 IO。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { openDraftsOf } from '../../lib/lark-twin-draft.mjs'
import { reduceShadow } from '../../lib/lark-twin-shadow-state.mjs'

export const HISTORY_LINES = 12
const HISTORY_MS = 36 * 3_600_000
const QUOTE_MAX = 4000

export const readJsonl = (path) => {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').flatMap((line) => {
    try {
      return line ? [JSON.parse(line)] : []
    } catch {
      return []
    }
  })
}

/** 消息镜像全部行，带上原来在哪个会话目录、哪个文件（aven 和 bot 的私信分在 oc_ / ou_ 两个目录里）。 */
export const readMirrorRows = (dir) => readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).flatMap(({ name }) => readdirSync(join(dir, name))
  .filter((file) => file.endsWith('.jsonl'))
  .flatMap((file) => readJsonl(join(dir, name, file)).map((row) => ({ ...row, dir: name, file }))))

/**
 * t 那一刻看得到的消息：发出时间在 t 之前；同一条有几行（改过 / 补拉过）取 t 之前记的最后一版，都是之后补拉的取最早一版。
 * 引用关系只在别的行里有时补上。按时间排。
 */
export const mirrorAsOf = (rows, t) => {
  const byId = new Map()
  for (const row of rows) {
    if (!row.id || !(row.ct < t)) continue
    byId.set(row.id, [...(byId.get(row.id) || []), row])
  }
  return [...byId.values()].map((versions) => {
    const sorted = [...versions].sort((a, b) => (a.at || a.ct) - (b.at || b.ct))
    const seen = sorted.filter((row) => row.content && (row.at || row.ct) < t)
    const base = seen.at(-1) || sorted.find((row) => row.content) || sorted[0]
    const link = (key) => base[key] || sorted.find((row) => row[key])?.[key] || null
    return { ...base, reply_to: link('reply_to'), root_id: link('root_id') }
  }).sort((a, b) => a.ct - b.ct)
}

/** 带 at 的账本只留 t 之前的行；没有时间的行留不住来历，一律不要。 */
export const cutByAt = (rows, t) => rows.filter((row) => Date.parse(row.at || '') < t)

/**
 * 连着说的题：前一句交给了新会话，老路当时回的话就不该在材料里——除非他后一句正引用着它。
 * stepIds = 已经回放过的那几句；quotedIds = 这一串里他引用过的消息。
 */
export const dropOldReplies = ({ mirror, outbox, stepIds, quotedIds }) => {
  const steps = new Set(stepIds)
  const keep = new Set(quotedIds)
  const gone = new Set([
    ...mirror.filter((row) => row.st === 'app' && steps.has(row.reply_to)).map((row) => row.id),
    ...outbox.filter((row) => steps.has(row.taskId) && row.messageId).map((row) => row.messageId),
  ].filter((id) => !keep.has(id)))
  return {
    mirror: mirror.filter((row) => !gone.has(row.id)),
    outbox: outbox.filter((row) => !gone.has(row.messageId) && !(steps.has(row.taskId) && !keep.has(row.messageId))),
  }
}

const clock = (ms) => {
  const date = new Date(ms)
  const two = (value) => String(value).padStart(2, '0')
  return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`
}
const oneLine = (text) => String(text || '').replace(/\s*\n\s*/g, ' ')
const projectsIn = (...texts) => [...new Set(texts.flatMap((text) => String(text || '').match(/\b(?:PR|TR)-\d{5}\b/g) || []))]

/** 这条私信的任务，照网关建单的样子拼：正文 = 被引用消息 + 本条 + 这条之前的私信。分类字段都空着（还没分类）。 */
export const taskOf = ({ message, quoted = null, history = [], principalId, chatId }) => {
  const quoteText = quoted ? String(quoted.content || '').slice(0, QUOTE_MAX) : ''
  const said = String(message.content || '')
  const before = history.filter((row) => row.ct < message.ct && row.ct > message.ct - HISTORY_MS).slice(-HISTORY_LINES)
    .map((row) => `${row.st === 'app' ? 'Aven.bot（bot，我们自己）' : 'Aven.t'}（${clock(row.ct)}）：${oneLine(row.content).slice(0, 600)}`)
  const text = [
    quoted ? `【被引用消息】（${quoted.st === 'app' ? 'Aven.bot' : 'Aven.t'} ${clock(quoted.ct)}）\n${quoteText}\n\n【本条 @】${said}` : said,
    before.length ? `【群里这条之前的消息】\n${before.join('\n')}` : '',
  ].filter(Boolean).join('\n\n')
  const projects = projectsIn(said, quoteText)
  const at = new Date(message.ct).toISOString()
  return {
    id: message.id, source: 'lark', chatId, chatType: 'p2p', messageId: message.id,
    replyTarget: { messageId: message.id, inThread: false }, threadRootId: message.root_id || null, replyToDirect: message.reply_to || null,
    operator: principalId, operatorName: 'Aven.t', project: projects.length === 1 ? projects[0] : null,
    projectCandidates: projects.map((id) => ({ id, from: [projectsIn(said).includes(id) ? 'text' : 'quote'] })),
    commandType: null, commandTypeSource: null, chatName: null, text, summary: oneLine(said).slice(0, 60), attachments: [],
    conversation: { anchor: null, activity: { outbox: [], tasks: [] }, candidates: [] },
    addressedToBot: true, fromPrincipal: true, quotedOwnCard: false, aiExecutor: 'claude', status: 'queued',
    intake: { required: true, trigger: 'dm', mentionedBot: false, mentionedOpenIds: [], lane: 'fast', notBefore: at, receivedAt: at },
    messageCreatedAt: at, createdAt: at, updatedAt: at,
  }
}

/** t 那一刻开着的草稿，照 lark-dm drafts 的样子（超过 12 小时的、已经放行 / 结掉的不列）。extra = 账本里没存下来、答案里补的。 */
export const draftsOf = ({ events, t, extra = [], askedOf = () => '' }) => [
  ...openDraftsOf({ states: reduceShadow(cutByAt(events, t)), now: t }).map((draft) => ({
    id: draft.id, kind: 'twin', to: draft.senderName || null, chat: draft.chatName || (draft.source === 'p2p' ? '私聊' : null), chatId: draft.chatId,
    asked: askedOf(draft.id), draft: draft.draft || '', emoji: draft.emoji || null, at: draft.at, noteId: draft.messageId || null,
  })),
  ...extra,
]

/** 把材料写进沙盒的运行目录（每一步重写一遍：一步比一步晚）。 */
export const writeRuntime = ({ runtime, mirror, outbox, ledgers }) => {
  const put = (path, rows) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, rows.length ? `${rows.map((row) => JSON.stringify(row)).join('\n')}\n` : '')
  }
  const group = (rows, keyOf) => rows.reduce((map, row) => map.set(keyOf(row), [...(map.get(keyOf(row)) || []), row]), new Map())
  for (const [key, rows] of group(mirror, (row) => `${row.dir}/${row.file}`)) put(join(runtime, 'lark-msg-mirror', key), rows.map(({ dir: _dir, file: _file, ...row }) => row))
  for (const [chat, rows] of group(outbox, (row) => row.chatId)) put(join(runtime, 'lark-outbox', `${chat}.jsonl`), rows)
  for (const [name, rows] of Object.entries(ledgers)) put(join(runtime, name), rows)
}
