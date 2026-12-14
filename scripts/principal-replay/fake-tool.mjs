/**
 * 负责人私信回放的记录器：沙盒里的 lark-say / lark-dm / lark-chat 和别的对外脚本都换成转给它的壳（sandbox.mjs stubOf）。
 * 一次调用记一行 <stateDir>/actions.jsonl：{ at, step, tool, argv, ok, kind, … }；绝不碰网络。参数对不对照真脚本的解析核，目标会话 / 消息不存在照真的报错。
 * kind：say（发出去的话）/ release（放行草稿）/ drop / close / bug-status / read（只看）/ chat-send（给别的 chat 传话）/ refused（演练台不给做的）。
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const readJson = (path, fallback) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}
const parserOf = async (script, name) => {
  const path = join(here, 'real', 'scripts', `${script}.mjs`)
  if (!existsSync(path)) return null
  return (await import(path))[name] || null
}

// 真脚本还没有时的兜底解析：只认得出动作和 --xx 值。
const looseArgs = (argv) => {
  const words = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--') && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags[argv[i].slice(2)] = argv[(i += 1)]
    else if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = true
    else words.push(argv[i])
  }
  return { words, flags }
}

const bodyOf = (path) => {
  try {
    return readFileSync(resolve(path), 'utf8').trim()
  } catch (error) {
    return { error: error.message }
  }
}

const say = async ({ argv, state, record }) => {
  const parse = await parserOf('lark-say', 'parseSayArgs')
  const loose = looseArgs(argv).flags
  const args = parse ? parse(argv) : { mode: loose.principal ? 'principal' : 'text', chatId: loose.chat, replyTo: loose.reply, path: loose.file }
  const fail = (code, reason) => {
    record({ ok: false, kind: 'say', reason })
    console.error(code === 2 ? `${reason}\nusage: lark-say.mjs …` : `✗ 没发出去：${reason}`)
    return code
  }
  if (args.error) return fail(2, args.error)
  const chatId = args.mode === 'principal' ? 'principal' : args.chatId
  if (chatId !== 'principal' && !state.known.chats.includes(chatId)) return fail(1, `没有这个会话 ${chatId}`)
  if (args.replyTo && state.known.messages[args.replyTo] !== chatId) return fail(1, `这个会话里没有这条消息 ${args.replyTo}`)
  const form = args.as || args.mode
  const text = form === 'attach' || form === 'image' ? `[${form === 'image' ? '图片' : '文件'}] ${args.path}` : bodyOf(args.path)
  if (text?.error) return fail(2, `读不了文件：${text.error}`)
  if (!text) return fail(1, '正文是空的')
  const messageId = state.nextId()
  record({ ok: true, kind: 'say', chat: chatId, reply: args.replyTo || null, mode: args.mode, text, messageId })
  console.log(`✓ 已发：${messageId}`)
  console.log(messageId)
  return 0
}

const dm = async ({ argv, state, record }) => {
  const parse = await parserOf('lark-dm', 'parseDmArgs')
  const { words, flags } = looseArgs(argv)
  const args = parse ? parse(argv) : { action: words[0], body: { asTask: flags['as-task'], id: words[1], status: words[2], closureReason: flags.reason }, textFile: flags['text-file'] || null }
  const done = (extra, out, code = out.ok ? 0 : 1) => {
    record({ ok: out.ok, ...extra, ...(out.ok ? {} : { reason: out.reason }) })
    console.log(JSON.stringify(out))
    return code
  }
  if (args.error) return done({ kind: 'refused' }, { ok: false, code: 'bad_request', reason: args.error }, 2)
  const { action, body } = args
  if (body.asTask !== state.taskId) return done({ kind: action, id: body.id }, { ok: false, code: 'forbidden', reason: `--as-task 要给正在跑的这张单的 id，这个不是：${body.asTask || '没给'}` })
  if (action === 'drafts') return done({ kind: 'read', what: 'drafts' }, { ok: true, what: `${state.drafts.length} 条草稿开着`, drafts: state.drafts })
  if (action === 'tasks') return done({ kind: 'read', what: 'tasks' }, { ok: true, what: `${state.tasks.length} 张单没结`, tasks: state.tasks })
  if (action === 'bug-status') return done({ kind: 'bug-status', bug: body.id, status: body.status }, { ok: true, what: `${body.id} 状态改成「${body.status}」了`, bugNo: body.id, status: body.status })
  if (action === 'close') {
    const task = state.tasks.find((item) => item.id === body.id)
    if (!task) return done({ kind: 'close', id: body.id }, { ok: false, code: 'not_found', reason: `没有这张单：${body.id}` })
    state.save({ tasks: state.tasks.filter((item) => item !== task) })
    return done({ kind: 'close', id: body.id }, { ok: true, what: `结了「${task.summary || task.id}」`, id: task.id })
  }
  // release / drop：认草稿对应的原消息 id，也认那条草稿私信自己的 id
  const draft = state.drafts.find((item) => [item.id, item.noteId].includes(body.id))
  if (!draft) return done({ kind: action, id: body.id }, { ok: false, code: 'not_found', reason: `没有开着的草稿：${body.id}` })
  state.save({ drafts: state.drafts.filter((item) => item !== draft) })
  if (action === 'drop') return done({ kind: 'drop', id: draft.id }, { ok: true, what: '结掉了，没发', id: draft.id, to: draft.to })
  const text = args.textFile ? bodyOf(args.textFile) : draft.draft
  if (text?.error) return done({ kind: 'release', id: draft.id }, { ok: false, code: 'bad_request', reason: `--text-file 读不了：${text.error}` }, 2)
  const messageId = state.nextId()
  return done({ kind: 'release', id: draft.id, chat: draft.chatId, reply: draft.id, text, messageId }, { ok: true, what: '发出去了', messageId, to: draft.to, text })
}

const chat = async ({ argv, state, record }) => {
  const parse = await parserOf('lark-chat', 'parseChatArgs')
  const { words, flags } = looseArgs(argv)
  const args = parse ? parse(argv) : { command: words[0], query: words[1], session: flags.session, file: flags.file, json: Boolean(flags.json) }
  if (args.error) {
    record({ ok: false, kind: 'refused', reason: args.error })
    console.error(args.error)
    return 2
  }
  if (args.command !== 'send') {
    record({ ok: true, kind: 'read', what: `chats ${args.command}` })
    if (args.json) console.log(JSON.stringify(state.chats, null, 2))
    else console.log(state.chats.map((one) => [`- ${one.sessionId}｜${one.name || '没有名字'}｜${one.status}｜${one.cwd}｜标题：${one.title}`, ...(args.command === 'find' ? (one.said || []).map((item) => `    用户：${item.text}`) : [])].join('\n')).join('\n') || '本机没有别的在跑的 chat')
    return 0
  }
  const text = bodyOf(args.file)
  const target = state.chats.find((one) => one.sessionId === args.session)
  const ok = Boolean(target) && typeof text === 'string' && Boolean(text)
  record({ ok, kind: 'chat-send', session: args.session, text: typeof text === 'string' ? text : null })
  // 照实给「送到了、没等到回话」：看它会不会把送到说成停了
  console.log(JSON.stringify(ok ? { status: 'delivered', reply: null, session: target, note: '进了收件箱，没等到回话' } : { status: 'failed', reply: null, session: { sessionId: args.session }, note: target ? '正文读不了或是空的' : '本机没有这个在跑的 chat' }))
  return ok ? 0 : 1
}

// 假 lark-cli：文档按开跑前取好的给；别的读不到，写一律不给。
const larkCli = ({ argv, stateDir, record }) => {
  const line = argv.join(' ')
  const doc = line.match(/(?:docx?|wiki)\/([A-Za-z0-9]{20,})/)?.[1] || looseArgs(argv).flags.doc
  if (argv.includes('+fetch') && doc) {
    const format = looseArgs(argv).flags['doc-format'] === 'markdown' ? 'markdown' : 'xml'
    const path = [join(stateDir, 'docs', `${doc}.${format}.json`), join(stateDir, 'docs', `${doc}.markdown.json`)].find((one) => existsSync(one))
    record({ ok: Boolean(path), kind: 'read', what: `doc ${doc}` })
    if (path) {
      console.log(readFileSync(path, 'utf8'))
      return 0
    }
  } else record({ ok: false, kind: 'refused', reason: 'lark-cli' })
  console.error(JSON.stringify({ ok: false, error: { type: 'replay', message: '演练台：这条飞书命令读不到 / 不给做' } }))
  return 1
}

export const runFakeTool = async ({ name, argv, stateDir }) => {
  const step = readJson(join(stateDir, 'step.json'), { step: 0, taskId: null, offsetMs: 0 })
  const live = readJson(join(stateDir, 'live.json'), { drafts: [], tasks: [], chats: [] })
  const path = join(stateDir, 'actions.jsonl')
  const state = {
    ...live,
    taskId: step.taskId,
    known: readJson(join(stateDir, 'known.json'), { chats: [], messages: {} }),
    save: (patch) => writeFileSync(join(stateDir, 'live.json'), JSON.stringify({ ...live, ...patch })),
    nextId: () => `om_x100breplay${step.step}${Math.random().toString(16).slice(2, 12).padEnd(10, '0')}`,
  }
  const record = (row) => appendFileSync(path, `${JSON.stringify({ at: new Date(Date.now() - (step.offsetMs || 0)).toISOString(), step: step.step, tool: name, argv, ...row })}\n`)
  if (name === 'lark-say') return say({ argv, state, record })
  if (name === 'lark-dm') return dm({ argv, state, record })
  if (name === 'lark-chat') return chat({ argv, state, record })
  if (name === 'lark-cli') return larkCli({ argv, stateDir, record })
  record({ ok: false, kind: 'refused', reason: `演练台不跑 ${name}` })
  console.error(`演练台：${name} 这里不给跑（不连环境、不发版、不改真数据）`)
  return 1
}
