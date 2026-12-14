#!/usr/bin/env node
/**
 * 回放台的假 lark-cli（docs/plan/plan-bug-replay-2026-11-28.md 第 2 节）：沙盒里的 gateway / worker / poller 和它们起的 AI 会话经 LARK_CLI_BIN 调它。
 * 状态都在 REPLAY_FAKE_DIR：
 *   table.json        沙盒 bug 表 { appToken, tableId, records: [{ record_id, fields }] }：读按真 CLI 的列式信封回，写（+record-batch-update）落回这里
 *   attachments.json  { file_token: 本地文件 }：下载附件按 token 拷过去
 *   notify.json       { chatId, messages }：bug 通知私聊里的消息（回放台放「新 bug」卡片）
 *   comments.json     bot 发的评论 { record_id: [...] }
 *   outbox.jsonl      每一次「外发 / 写」（消息、评论、建文档、写表）的完整参数——回放判分看这里
 *   calls.log         每次调用的参数（排错）
 * 外发一律只记账、不发；读群消息一律空（不让提 bug 之后的讨论漏进来）；读文档 / 查人 / 登录状态照真的读（REPLAY_REAL_LARK_CLI，真 HOME）。
 * 认不出的子命令回 ok:false 并记 unknown（fail-closed）。
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const dir = process.env.REPLAY_FAKE_DIR
const out = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`)
if (!dir) {
  out({ ok: false, error: { type: 'replay', message: 'REPLAY_FAKE_DIR 未设置' } })
  process.exit(1)
}

let argv = process.argv.slice(2)
let identity = 'bot'
while (argv[0] === '--as') {
  identity = argv[1]
  argv = argv.slice(2)
}
const stamp = () => new Date().toISOString()
appendFileSync(join(dir, 'calls.log'), `${stamp()} [${identity}] ${argv.map((a) => (a.length > 160 ? `${a.slice(0, 160)}…` : a)).join(' ')}\n`)

const opt = (name) => {
  const at = argv.indexOf(name)
  return at >= 0 ? argv[at + 1] : null
}
const opts = (name) => argv.flatMap((a, i) => (a === name && argv[i + 1] != null ? [argv[i + 1]] : []))
const [domain, command] = argv
const readJson = (name, fallback) => {
  try {
    return JSON.parse(readFileSync(join(dir, name), 'utf8'))
  } catch {
    return fallback
  }
}
const writeJson = (name, value) => {
  const tmp = join(dir, `.${name}.${process.pid}.tmp`)
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(tmp, join(dir, name))
}
// 读改写串行：mkdir 锁（同一沙盒里 gateway / worker / poller 会同时写表）
const withLock = (fn) => {
  const lock = join(dir, '.lock')
  for (let i = 0; i < 400; i += 1) {
    try {
      mkdirSync(lock)
      try {
        return fn()
      } finally {
        rmdirSync(lock)
      }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      spawnSync('sleep', ['0.05'])
    }
  }
  throw new Error('fake lark-cli: 锁等太久')
}
const record = (kind, detail) => appendFileSync(join(dir, 'outbox.jsonl'), `${JSON.stringify({ at: stamp(), kind, identity, argv, ...detail })}\n`)
let seq = 0
const fakeId = (prefix) => `${prefix}_replay_${process.pid}_${Date.now().toString(36)}_${(seq += 1)}`

const passthrough = () => {
  const real = process.env.REPLAY_REAL_LARK_CLI
  if (!real) return out({ ok: false, error: { type: 'replay', message: '没配 REPLAY_REAL_LARK_CLI' } })
  const env = { ...process.env, HOME: process.env.REPLAY_REAL_HOME || process.env.HOME }
  const result = spawnSync(real, ['--as', identity, ...argv], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024, timeout: 90_000 })
  process.stdout.write(result.stdout || '')
  process.stderr.write(result.stderr || '')
  process.exit(result.status ?? 1)
}

// ── bug 表 ─────────────────────────────────────────────
const columnar = (records, fieldIds) => {
  const fields = fieldIds.length ? fieldIds : [...new Set(records.flatMap((r) => Object.keys(r.fields)))]
  return { fields, data: records.map((r) => fields.map((f) => r.fields[f] ?? null)), record_id_list: records.map((r) => r.record_id), has_more: false, total: records.length }
}
const tableHit = () => {
  const table = readJson('table.json', null)
  return table && opt('--table-id') === table.tableId ? table : null
}
// 只认回放台会用到的条件：== / != / contains / is；认不出的条件不筛（沙盒表里只有这一条 bug）
const cellText = (value) => (Array.isArray(value) ? value.map((v) => (typeof v === 'string' ? v : v?.text || v?.name || v?.id || '')).join(',') : value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value))
const matches = (fields, filter) => {
  const conditions = Array.isArray(filter?.conditions) ? filter.conditions : []
  const test = ([field, op, value]) => {
    const text = cellText(fields[field])
    const values = Array.isArray(value) ? value.map(String) : [String(value ?? '')]
    if (op === '==' || op === 'is') return values.some((v) => text === v || text.split(',').includes(v))
    if (op === '!=' || op === 'isNot') return values.every((v) => text !== v)
    if (op === 'contains') return values.some((v) => text.includes(v))
    return true
  }
  if (!conditions.length) return true
  return filter.logic === 'or' ? conditions.some(test) : conditions.every(test)
}

const handlers = {
  'base +record-list': () => {
    const table = tableHit()
    if (!table) return out({ ok: true, identity, data: columnar([], opts('--field-id')) })
    let filter = null
    try {
      filter = JSON.parse(opt('--filter-json') || 'null')
    } catch {}
    const offset = Number(opt('--offset') || 0)
    const rows = table.records.filter((r) => matches(r.fields, filter)).slice(offset)
    return out({ ok: true, identity, data: columnar(rows, opts('--field-id')) })
  },
  'base +record-get': () => {
    const table = tableHit()
    const row = table?.records.find((r) => r.record_id === opt('--record-id'))
    if (!row) return out({ ok: false, error: { type: 'api', message: 'record not found (replay)' } })
    return out({ ok: true, identity, data: columnar([row], opts('--field-id')) })
  },
  'base +record-batch-update': () => {
    let body = {}
    try {
      body = JSON.parse(opt('--json') || '{}')
    } catch {}
    const ids = body.record_id_list || []
    withLock(() => {
      const table = readJson('table.json', null)
      if (!table || opt('--table-id') !== table.tableId) return
      for (const row of table.records) if (ids.includes(row.record_id)) Object.assign(row.fields, body.patch || {})
      writeJson('table.json', table)
    })
    record('table-write', { recordIds: ids, patch: body.patch || {} })
    return out({ ok: true, identity, data: { records: ids.map((id) => ({ record_id: id })) } })
  },
  'base +record-share-link-create': () => out({ ok: true, identity, data: { link: `https://replay.invalid/record/${opt('--record-id') || 'x'}` } }),
  'base +record-download-attachment': () => {
    const source = readJson('attachments.json', {})[opt('--file-token')]
    if (!source || !existsSync(source)) return out({ ok: false, error: { type: 'replay', message: `沙盒里没有附件 ${opt('--file-token')}` } })
    const target = resolve(process.cwd(), opt('--output') || opt('--file-token'))
    copyFileSync(source, target)
    return out({ ok: true, identity, data: { saved_path: target, size_bytes: readFileSync(target).length } })
  },
  // ── 评论 ──
  'drive +list-comments': () => {
    const all = readJson('comments.json', {})
    const items = Object.values(all).flat()
    return out({ ok: true, identity, data: { items, has_more: false } })
  },
  'drive +add-comment': () => {
    const block = opt('--block-id') || ''
    const recordId = block.split('!')[1] || null
    const commentId = fakeId('cmt')
    withLock(() => {
      const all = readJson('comments.json', {})
      ;(all[recordId] ||= []).push({ comment_id: commentId, reply_list: { replies: [{ reply_id: fakeId('rpl'), user_id: 'bot', create_time: Math.floor(Date.now() / 1000), content: { elements: JSON.parse(opt('--content') || '[]') }, extra: { notify_extra: { record: recordId } } }] } })
      writeJson('comments.json', all)
    })
    record('comment', { recordId, content: opt('--content') })
    return out({ ok: true, identity, data: { comment_id: commentId } })
  },
  'drive +add-reply': () => {
    record('comment-reply', { commentId: opt('--comment-id'), content: opt('--content') })
    return out({ ok: true, identity, data: { reply_id: fakeId('rpl') } })
  },
  'drive permission.public': () => (record('doc-permission', {}), out({ ok: true, identity, data: {} })),
  // ── 文档：读照真的，建只记账 ──
  'docs +fetch': passthrough,
  'docs +search': passthrough,
  'docs +create': () => {
    const token = fakeId('doc')
    record('doc-create', { title: opt('--title'), markdown: opt('--markdown') })
    return out({ ok: true, identity, data: { doc_id: token, document_id: token, doc_url: `https://replay.invalid/docx/${token}`, url: `https://replay.invalid/docx/${token}` } })
  },
  'docs +update': () => (record('doc-update', {}), out({ ok: true, identity, data: {} })),
  // ── 消息：发只记账；读一律空，只有 bug 通知私聊回放台放的卡片 ──
  'im +messages-send': () => {
    const id = fakeId('om')
    record('message-send', { chatId: opt('--chat-id'), userId: opt('--user-id'), content: opt('--content') || opt('--markdown') || opt('--text') })
    return out({ ok: true, identity, data: { message_id: id, chat_id: opt('--chat-id') || 'oc_replay' } })
  },
  'im +messages-reply': () => {
    const id = fakeId('om')
    record('message-reply', { to: opt('--message-id'), content: opt('--content') || opt('--markdown') || opt('--text') })
    return out({ ok: true, identity, data: { message_id: id } })
  },
  'im +messages-edit': () => (record('message-edit', {}), out({ ok: true, identity, data: {} })),
  'im reactions': () => (record('reaction', {}), out({ ok: true, identity, data: { reaction_id: fakeId('rx') } })),
  'im +chat-messages-list': () => {
    const notify = readJson('notify.json', { chatId: null, messages: [] })
    const messages = opt('--chat-id') === notify.chatId ? [...notify.messages] : []
    if (opt('--order') === 'desc') messages.reverse()
    return out({ ok: true, identity, data: { messages: messages.slice(0, Number(opt('--page-size') || 50)), has_more: false } })
  },
  'im +messages-mget': () => out({ ok: true, identity, data: { messages: [] } }),
  'im +threads-messages-list': () => out({ ok: true, identity, data: { messages: [], has_more: false } }),
  'im +messages-search': () => out({ ok: true, identity, data: { messages: [], has_more: false } }),
  'im +messages-resources-download': () => out({ ok: false, error: { type: 'replay', message: '回放不下载群消息附件' } }),
  'im +chat-list': passthrough,
  'im chats': passthrough,
  'im chat.members': passthrough,
  'contact +search-user': passthrough,
  'auth status': passthrough,
  'auth check': passthrough,
  // 长连接：不推任何事件，挂着直到被杀
  'event consume': () => {
    process.stderr.write('[replay] event consume: 不推事件\n')
    setInterval(() => {}, 1 << 30)
  },
}

const key = `${domain} ${command}`
if (key === 'api GET') {
  const path = argv[2] || ''
  const media = /\/drive\/v1\/medias\/([^/]+)\/download/.exec(path)
  if (media) {
    const source = readJson('attachments.json', {})[decodeURIComponent(media[1])]
    if (!source) out({ ok: false, error: { type: 'replay', message: '沙盒里没有这个素材' } })
    else {
      copyFileSync(source, resolve(process.cwd(), opt('--output') || media[1]))
      out({ ok: true, identity, data: {} })
    }
  } else passthrough()
} else if (handlers[key]) handlers[key]()
else {
  record('unknown', {})
  out({ ok: false, error: { type: 'replay', message: `回放台不支持 ${key}（fail-closed）` } })
  process.exitCode = 1
}
