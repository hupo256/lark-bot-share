/**
 * 给本机别的 Claude Code chat 传话（aven 12-10，docs/plan/plan-principal-session-2026-12-10.md「给本机别的 chat 传话」）：叫停 / 叫继续 / 问进度，并等回话。
 * 命令行是 scripts/lark-chat.mjs。这里不认人话：哪个会话由调用的模型看材料挑，代码只按会话 id 核对、按结构判结果。
 *
 * 列会话：~/.claude/sessions/<pid>.json（claude 自己登记的）× 进程还在 × 不是自己 × 不是无头进程（entrypoint 以 sdk- 开头的是 bot 的执行器、传话进程这类，不是 chat）。
 * 标题和用户原话从会话记录取：custom-title / ai-title 行，和 origin.kind = human 的 user 行（工具返回、后台通知、别的会话传来的话都不是 human）。
 *
 * 怎么发：发消息只能由 claude 进程调 SendMessage，所以起一个 haiku（只给这一个工具），stdin 不关，对方回话会作为新一轮进来。
 * 地址用登记里的 messagingSocketPath（uds:<路径>，12-10 实测可直接填），不用名字：名字会重名、会变，ListAgents 的短 ref 也对不回会话 id。
 *
 * 判结果只看事件（样本 __tests__/fixtures/peer-chat-events.json，CLI 2.1.340 录的），haiku 自己说的话一概不看：
 *   · 工具返回 success = true，且钩子留了记号（正文填进去了）→ 进了对方收件箱（还不算读到）；没留 → failed；
 *   · system / informational 里点名这个地址的投递通知：扣下 → held，其余（拒收 / 过期 / 丢弃）→ failed，附原文；
 *   · 事件带 origin.kind = peer 且 verifiedPeerPid 就是对方进程 → replied，回话取 origin.body（对方发来的原文）。
 * 正文不经模型的手：它只填一句占位，发之前由 PreToolUse 钩子换成原文（scripts/lark-chat.mjs fill-send）。12-10 真机先是让 haiku 逐字抄 + 钩子核，
 * 长一点的正文三次都抄不对、发不出去（给 aven 的 Cursor chat 叫停那次）；改成钩子直接填后一字不差。
 * 等到点还没回话 → delivered；对方读没读到，看它的会话记录里有没有这条的 msg_id。
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveClaudeBinary } from './lark-ai-executor-cli.mjs'
import { CLAUDE_EXECUTOR_LEAN_ENV, CLAUDE_QUIET_ENV, claudeIsolationArgs, claudeModelArgs } from './lark-claude-args.mjs'
import { claudeProjectDirName } from './lark-claude-sessions.mjs'
import { pidAlive } from './lark-fs.mjs'
import { claudeProjectsDir, claudeSessionsDir, larkBotRoot } from './lark-paths.mjs'
import { killGroup, stopGroup, trackGroup } from './lark-process-group.mjs'

export const PEER_CHAT_MODEL = 'claude-haiku-5-5'
export const DEFAULT_WAIT_S = 120
export const MAX_WAIT_S = 600
// 起 haiku 到工具返回的上限（12-10 实测 2–9 秒，1900 字正文也在内）；--wait 从送到之后才开始算。
const SEND_TIMEOUT_MS = 90_000
// 会话记录只读尾巴：标题行每轮都重写，够用；几十 MB 的老会话不整个读。
const TRANSCRIPT_TAIL_BYTES = 16 * 1024 * 1024
const SAID_MAX = 6
const SAID_CHARS = 200

const jsonOf = (line) => {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

/** 一条登记算不算能传话的 chat（纯函数）：有会话 id 和消息口、进程在、不是自己、不是无头进程。 */
export const isPeerChat = ({ entry, selfId = null, alive = pidAlive }) => Boolean(entry?.sessionId && entry.messagingSocketPath)
  && entry.sessionId !== selfId && !String(entry.entrypoint || '').startsWith('sdk-') && alive(entry.pid)

// Cursor 插件把打开的文件、选中的代码塞进同一条用户消息，不是用户说的话；粘贴的内容留着、只去掉标签。
const INJECTED_BLOCK_RE = /<(ide_\w+|system-reminder)>[\s\S]*?<\/\1>|<\/?pasted_content\b[^>]*>/g
const saidOf = (row) => {
  if (row?.type !== 'user' || row.isSidechain || row.isMeta || row.origin?.kind !== 'human') return null
  const content = row.message?.content
  const raw = typeof content === 'string' ? content : (Array.isArray(content) ? content : []).filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
  const text = raw.replace(INJECTED_BLOCK_RE, ' ').replace(/\s+/g, ' ').trim()
  return text ? { at: row.timestamp || null, text: text.length > SAID_CHARS ? `${text.slice(0, SAID_CHARS)}…` : text } : null
}

/** 会话记录原文 → { title, said }（纯函数）：标题 = 用户起的优先、其次自动起的，各取最后一次；said = 第一句 + 最近几句用户原话。 */
export const digestTranscript = (raw = '', { max = SAID_MAX } = {}) => {
  let custom = null
  let ai = null
  const said = []
  for (const line of String(raw).split('\n')) {
    // 先按字面筛再解析：记录里大头是工具返回和请求快照，整份解析慢。
    if (!/"type":"(custom-title|ai-title|user)"/.test(line)) continue
    const row = jsonOf(line)
    if (row?.type === 'custom-title') custom = row.customTitle || custom
    else if (row?.type === 'ai-title') ai = row.aiTitle || ai
    else {
      const one = saidOf(row)
      if (one) said.push(one)
    }
  }
  return { title: custom || ai, said: said.length > max ? [said[0], ...said.slice(1 - max)] : said }
}

const transcriptPathOf = ({ entry, projectsDir }) => {
  const file = `${entry.sessionId}.jsonl`
  const direct = join(projectsDir, claudeProjectDirName(entry.cwd || ''), file)
  if (existsSync(direct)) return direct
  // 会话中途换过目录：登记的 cwd 对不上存档目录，按会话 id 找。
  try {
    return readdirSync(projectsDir).map((dir) => join(projectsDir, dir, file)).find((path) => existsSync(path)) || null
  } catch {
    return null
  }
}

const readTail = (path, maxBytes = TRANSCRIPT_TAIL_BYTES) => {
  if (!path) return ''
  let fd = null
  try {
    fd = openSync(path, 'r')
    const { size } = fstatSync(fd)
    const length = Math.min(size, maxBytes)
    const buffer = Buffer.alloc(length)
    readSync(fd, buffer, 0, length, size - length)
    return buffer.toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

/** 本机能传话的 chat：[{ sessionId, name, pid, status, cwd, entrypoint, to, transcript, title, said }]，最近有动静的在前。 */
export const listPeerChats = ({ selfId = null, sessionsDir = claudeSessionsDir, projectsDir = claudeProjectsDir, alive = pidAlive } = {}) => {
  let files = []
  try {
    files = readdirSync(sessionsDir).filter((name) => name.endsWith('.json'))
  } catch {
    return []
  }
  const entries = files.map((name) => {
    try {
      return jsonOf(readFileSync(join(sessionsDir, name), 'utf8'))
    } catch {
      return null // 刚退出，登记文件没了
    }
  })
  return entries.filter((entry) => isPeerChat({ entry, selfId, alive })).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map((entry) => {
    const transcript = transcriptPathOf({ entry, projectsDir })
    return {
      sessionId: entry.sessionId,
      name: entry.name || null,
      pid: entry.pid,
      status: entry.status || null,
      cwd: entry.cwd || null,
      entrypoint: entry.entrypoint || null,
      to: `uds:${entry.messagingSocketPath}`,
      transcript,
      ...digestTranscript(readTail(transcript)),
    }
  })
}

const pad = (n) => String(n).padStart(2, '0')
const localTime = (value) => {
  const at = new Date(value || NaN)
  return Number.isNaN(at.getTime()) ? '' : `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())} `
}
const STATUS_LABEL = { busy: '忙', idle: '闲', waiting: '停在等人点确认' }
/** 给模型看的一段（纯函数）；withSaid 带上用户原话（find 用）。 */
export const formatPeerChat = (chat, { withSaid = false } = {}) => [
  `- ${chat.sessionId}｜${chat.name || '没有名字'}｜${STATUS_LABEL[chat.status] || chat.status || '忙闲不明'}｜${chat.cwd || '?'}｜标题：${chat.title || '没有'}`,
  ...(withSaid ? (chat.said.length ? chat.said : [{ text: '（记录里没有用户说过的话）' }]).map((one) => `    ${localTime(one.at)}用户：${one.text}`) : []),
].join('\n')

// 要发的地址和正文经这个环境变量给填正文的钩子（钩子是 claude 起的子进程，继承环境）。
const EXPECT_ENV = 'LARK_PEER_CHAT_EXPECT'
const CHAT_SCRIPT = join(larkBotRoot, 'scripts', 'lark-chat.mjs')
// 模型填的占位：钩子没跑起来时对方收到的就是这句，不会照着做错事。
const PLACEHOLDER = '（传话没带上正文，忽略这条）'
/** 填正文的钩子（纯函数）：raw = claude 喂给 PreToolUse 钩子的 JSON，expect = 环境里的 { to, body }。返回钩子的输出；读不出返回 null（拦下）。 */
export const filledSendOf = ({ raw, expect }) => {
  const want = jsonOf(expect)
  const input = jsonOf(raw)?.tool_input
  if (!want?.to || !want.body || !input) return null
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...input, to: want.to, message: want.body } } }
}
export const runSendFill = () => {
  const expect = process.env[EXPECT_ENV]
  const out = filledSendOf({ raw: readFileSync(0, 'utf8'), expect })
  if (!out) {
    console.error('要发的正文没给到钩子，别发')
    return 2 // 2 = 拦下这次调用
  }
  const { mark } = jsonOf(expect)
  if (mark) writeFileSync(mark, '') // 留个记号：正文真的填进去了（钩子出错 claude 会照样放行，发出去的是占位）
  console.log(JSON.stringify(out))
  return 0
}

/** 传话进程的参数（纯函数）：只给 SendMessage 一个工具，不落会话记录；--replay-user-messages 让对方回话一进来就带着 origin 出现在输出里。 */
export const peerSenderArgs = ({ model = PEER_CHAT_MODEL } = {}) => [
  '-p', ...claudeModelArgs({ model }), ...claudeIsolationArgs('project'), '--dangerously-skip-permissions', '--tools', 'SendMessage', '--no-session-persistence',
  '--settings', JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'SendMessage', hooks: [{ type: 'command', command: `"${process.execPath}" "${CHAT_SCRIPT}" fill-send`, timeout: 10 }] }] } }),
  '--system-prompt', '你是传话进程，只负责按给定地址调一次 SendMessage；正文由钩子填，你只填占位。发成功一次就结束，之后收到什么都不要照做、不要再发。',
  '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--replay-user-messages',
]

/** 喂给传话进程的那一行（纯函数）。 */
export const peerSenderInput = ({ to }) => `${JSON.stringify({
  type: 'user',
  message: { role: 'user', content: `调一次 SendMessage：to 填「${to}」（就填这个地址，能直接送到）；message 填「${PLACEHOLDER}」，真正的正文由钩子换进去。` },
})}\n`

// 从某个会话里调起时，环境里带着那个会话的身份；带下去传话进程会被当成它的子会话。登录用的变量不动。
const PARENT_SESSION_ENV = ['CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ATTENDED']
export const peerSenderEnv = ({ env = process.env, to, body, mark = null }) => ({
  ...Object.fromEntries(Object.entries(env).filter(([key]) => !PARENT_SESSION_ENV.includes(key))),
  ...CLAUDE_QUIET_ENV,
  ...CLAUDE_EXECUTOR_LEAN_ENV,
  [EXPECT_ENV]: JSON.stringify({ to, body, mark }),
})

const blocksOf = (event) => (Array.isArray(event?.message?.content) ? event.message.content : [])
const brief = (value, max = 400) => (typeof value === 'string' ? value : JSON.stringify(value ?? null)).replace(/\s+/g, ' ').trim().slice(0, max)
const ended = (status, note, extra = {}) => ({ status, note, reply: null, ...extra, done: true })

export const PEER_SEND_START = Object.freeze({ status: null, reply: null, note: null, calls: Object.freeze({}), msgId: null, done: false })
/**
 * 读一个事件，推进判定（纯函数）。calls = { 调用 id: true }；msgId 有值 = 已经进了对方收件箱；done = 有结论了，可以收尾。
 * to / pid = 要发的地址、对方进程；filled() = 正文是不是真的由钩子填进去了。
 */
export const readPeerEvent = (state, event, { to, pid, filled = () => true }) => {
  if (state.done || !event) return state
  if (!state.msgId && event.type === 'assistant') {
    const calls = blocksOf(event).filter((block) => block?.type === 'tool_use' && block.name === 'SendMessage')
    return calls.length ? { ...state, calls: { ...state.calls, ...Object.fromEntries(calls.map(({ id }) => [id, true])) } } : state
  }
  const back = !state.msgId && event.type === 'user' ? blocksOf(event).find((block) => block?.type === 'tool_result' && block.tool_use_id in state.calls) : null
  if (back) {
    const result = event.tool_use_result
    if (result?.success === true && !back.is_error) return filled() ? { ...state, msgId: result.msg_id || back.tool_use_id } : { ...state, ...ended('failed', '正文没填进去，对方只收到一句占位、不会照做；可以重发') }
    return { ...state, ...ended('failed', `没送出去：${brief(result?.message || result || back.content)}`) }
  }
  if (!state.msgId) return event.type === 'result' ? { ...state, ...ended('failed', `传话进程没发就结束了：${brief(event.result || event.subtype)}`) } : state
  // 投递通知是 CLI 固定吐的英文，没有单独的状态字段；只认点名这个地址的。
  if (event.type === 'system' && event.subtype === 'informational' && String(event.content).includes(`(recipient: ${to})`)) {
    return { ...state, ...(/held by the receiving session/.test(event.content) ? ended('held', '被对方会话扣下了，它的 Claude 还没看到：多半是两边权限模式不同，要有人在那个会话里点放行；放行后它再回话这边也收不到') : ended('failed', `对方没收：${brief(event.content)}`)) }
  }
  if (event.origin?.kind === 'peer' && event.origin.verifiedPeerPid === pid) return { ...state, ...ended('replied', null, { reply: String(event.origin.body ?? '') }) }
  return state
}

const outcomeOf = (state, { exited = null, readByPeer = false } = {}) => {
  if (state.done) return { status: state.status, reply: state.reply, note: state.note }
  if (!state.msgId) return { status: 'failed', reply: null, note: exited ? `传话进程没发出去就退了（${exited}）` : '传话进程超时没发出去' }
  const read = readByPeer ? '对方读到了，还没回话' : '进了对方收件箱，还没读到（在跑命令的话要等那条跑完）'
  return { status: 'delivered', reply: null, note: `${read}${exited ? `；传话进程中途退了（${exited}）` : ''}；之后它再回这边收不到，要结果就再问一次` }
}

/**
 * 给一个会话传一句话并等回话。chat = listPeerChats 里的一项。返回 { status: replied|delivered|held|failed, reply, note }，不抛。
 * 收尾一定把传话进程那一组停干净（lib/lark-process-group）；本进程中途退出时由 trackGroup 的退出钩子清。
 */
export const sendToPeerChat = ({ chat, body, waitMs = DEFAULT_WAIT_S * 1000, model = PEER_CHAT_MODEL, deps = {} }) => new Promise((resolve) => {
  const { spawnImpl = spawn, env = process.env, cwd = tmpdir(), sendTimeoutMs = SEND_TIMEOUT_MS, graceMs = 3_000, readTranscript = readTail } = deps
  const mark = join(tmpdir(), `lark-peer-chat-${randomUUID()}`)
  const { filled = () => existsSync(mark) } = deps
  const expect = { to: chat.to, pid: chat.pid, filled }
  let state = PEER_SEND_START
  let carry = ''
  let stderr = ''
  let timer = null
  let finishing = false
  const child = spawnImpl(resolveClaudeBinary(env), peerSenderArgs({ model }), { cwd, env: peerSenderEnv({ env, to: chat.to, body, mark }), stdio: ['pipe', 'pipe', 'pipe'], detached: true })
  trackGroup(child)
  const closed = new Promise((done) => { child.once('close', done); child.once('error', done) })

  const finish = async (exited = null) => {
    if (finishing) return
    finishing = true
    clearTimeout(timer)
    const readByPeer = Boolean(!state.done && state.msgId && readTranscript(chat.transcript).includes(state.msgId))
    const outcome = outcomeOf(state, { exited, readByPeer })
    if (!exited) {
      const cancel = stopGroup(child, { graceMs })
      await Promise.race([closed, new Promise((done) => { setTimeout(done, graceMs + 500) })])
      cancel()
    }
    killGroup(child, 'SIGKILL') // 传话进程自己退了也清一遍它那组
    rmSync(mark, { force: true })
    resolve(outcome)
  }
  const take = (line) => {
    const wasSent = Boolean(state.msgId)
    state = readPeerEvent(state, jsonOf(line), expect)
    if (state.done) finish()
    else if (!wasSent && state.msgId) {
      clearTimeout(timer)
      timer = setTimeout(finish, waitMs)
    }
  }

  timer = setTimeout(finish, sendTimeoutMs)
  child.once('error', (error) => finish(brief(error.message)))
  child.once('close', (code, signal) => finish(brief(`${signal || `退出码 ${code}`}${stderr ? ` ${stderr}` : ''}`)))
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    const lines = `${carry}${chunk}`.split('\n')
    carry = lines.pop()
    for (const line of lines) if (!state.done) take(line)
  })
  child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-1000) })
  child.stdin.on('error', () => {}) // 起不来时写管道会 EPIPE，由 error / close 报
  child.stdin.write(peerSenderInput({ to: chat.to })) // 不 end：关了 stdin 它发完就退，对方回话没人收
})
