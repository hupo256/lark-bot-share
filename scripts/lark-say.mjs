#!/usr/bin/env node
// 会话手发入口（aven 12-01「分身上线，出口应该都是分身，关掉 bot 发信息、回群」）：Claude Code / Codex / PTC 会话往群里说话、发文件 / 截图不再手拼 lark-cli，
// 一律走出口（lib/lark-group-exit），身份由去向表 senderIdentityOf 定——群里从 aven 的账号发、文字结尾带「（Aven.bot）」，发件簿照记（撤回走 lark-recall.mjs），
// 分身停着就扣下改投他私信（出口自然处理），本脚本非零退出。
//
//   node scripts/lark-say.mjs --chat <oc_…> [--reply <om_…>] [--to <ou_…>] [--task <taskId>] --file <markdown 文件>   群里说一句（--reply 给了就在那条下开话题回，没给直发）
//   node scripts/lark-say.mjs --chat <oc_…> [--task <taskId>] --attach <文件>                                      单独一条文件消息（对接 md），打印 message_id
//   node scripts/lark-say.mjs --chat <oc_…> [--task <taskId>] --image <图片>                                       单独一条图片消息（联调阻塞截图），打印 message_id
//   node scripts/lark-say.mjs --principal --file <md> | --attach <文件> | --image <图片>                                               私信负责人（bot 身份，他的账号不能私信自己）
//   node scripts/lark-say.mjs --chat <oc_…> --reply <om_…> --file <md> --ask "<问的事，一句>" [--on <ou_…>[,…]] [--kind decision|api_doc|api_blocker|backend_deploy|await] [--then principal|ack] [--project PR-xxxx] [--until "<跟到什么为止>"]
//                                                                            在话题里问人并登记这个问（aven 12-02）：话题里有人回 bot 当场读，有结论接住回一句、默认再私信 aven；
//                                                                            没人回按时催。问必须带 --reply（发在话题里）；--on 不给就用正文里 <at> 的人，一个都没有也行（话题里谁答都算）。
//                                                                            顺带记下发起会话（aven 12-04，lib/lark-session-inbox：--session > LARK_SESSION_ID > CLAUDE_CODE_SESSION_ID），
//                                                                            话题里有人回就往 runtime/lark-session-inbox/<会话 id>.jsonl 投一行；会话挂 Monitor 跟：node scripts/lark-inbox.mjs --follow。
//                                                                            认出会话且知道需求号时顺手接管那个需求（lib/lark-session-claim，scripts/lark-claim.mjs release 交回）。
//
// 正文里的 `<at user_id="ou_…">名字</at>` 原样生效；正文原样发（阶段表 session_say：voice=keep，不改写）。退出码：发成 0，没发成（扣下 / 拦下 / 失败）1，参数错 2，--ask 发成了但没登记上 3。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadConfig } from '../lib/lark-config.mjs'
import { defaultGatewayUrl } from '../lib/lark-constants.mjs'
import { postWait } from '../lib/lark-session-wait.mjs'
import { monitorCommandOf, sessionOfEnv } from '../lib/lark-session-inbox.mjs'
import { acquireClaim, touchClaims } from '../lib/lark-session-claim.mjs'
import { CLAUDE_AT_RUN_ENV, runTagOf } from '../lib/lark-claude-at.mjs'
import { conversationModeOf, sendChatNote, sendFileReply, sendPrincipalNote } from '../lib/lark-group-exit.mjs'
import { larkLocalConfigPath, worktreesDir } from '../lib/lark-paths.mjs'
import { projectOfCwd } from '../lib/lark-project-id.mjs'
import { RELEASED_LANE } from '../lib/lark-twin-lanes.mjs'

export const SAY_USAGE = [
  'usage: lark-say.mjs --chat <oc_…> [--reply <om_…>] [--to <ou_…>] [--task <taskId>] --file <markdown 文件>',
  '       lark-say.mjs --chat <oc_…> [--task <taskId>] --attach <文件> | --image <图片>',
  '       lark-say.mjs --principal --file <markdown 文件> | --attach <文件> | --image <图片> [--task <taskId>]',
  '       lark-say.mjs --chat <oc_…> --reply <om_…> --file <md> --ask "<问的事>" [--on <ou_…>] [--kind …] [--then principal|ack] [--project PR-xxxx] [--until "<跟到什么为止>"] [--session <会话 id>]',
].join('\n')

const VALUE_FLAGS = ['--chat', '--reply', '--to', '--task', '--file', '--attach', '--image', '--ask', '--on', '--kind', '--then', '--project', '--session', '--until']
const ASK_ONLY = ['on', 'kind', 'then', 'project', 'session', 'until']

// 参数 → { mode: text / attach / image / principal, chatId, replyTo, to, taskId, path } 或 { error }。纯函数。
export const parseSayArgs = (argv = []) => {
  const opts = {}
  let principal = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--principal') principal = true
    else if (VALUE_FLAGS.includes(arg)) {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) return { error: `${arg} 后面要跟值` }
      opts[arg.slice(2)] = value
      i += 1
    } else return { error: `不认识的参数：${arg}` }
  }
  const bodies = ['file', 'attach', 'image'].filter((key) => opts[key])
  if (bodies.length !== 1) return { error: '--file / --attach / --image 只能给一个，且必须给一个' }
  if (principal) {
    if (opts.chat || opts.reply || opts.to) return { error: '--principal 不带 --chat / --reply / --to（只发负责人私信）' }
    return { mode: 'principal', path: opts.file || opts.attach || opts.image, taskId: opts.task || null, ...(opts.file ? {} : { as: opts.image ? 'image' : 'attach' }) }
  }
  if (!String(opts.chat || '').startsWith('oc_')) return { error: '--chat 要给群的 chat_id（oc_ 开头）；私信负责人用 --principal' }
  if (opts.reply && !opts.reply.startsWith('om_')) return { error: '--reply 要给消息 id（om_ 开头）' }
  if (opts.to && !opts.to.startsWith('ou_')) return { error: '--to 要给 open_id（ou_ 开头）' }
  if (!opts.file && (opts.reply || opts.to)) return { error: '文件 / 图片单发成一条，不带 --reply / --to（拿打印的 message_id 再 --reply 开话题回一句）' }
  const strayAsk = ASK_ONLY.filter((key) => opts[key] && !opts.ask)
  if (strayAsk.length) return { error: `${strayAsk.map((key) => `--${key}`).join(' / ')} 只跟 --ask 一起用` }
  // 问一律发在话题里（aven 12-02）：主楼直发的问，别人不引用地回了 bot 连不上。
  if (opts.ask && (!opts.file || !opts.reply)) return { error: '--ask 要发文字（--file）且带 --reply <相关消息的 om_>：问一律回在相关消息下开话题' }
  const mode = opts.file ? 'text' : opts.attach ? 'attach' : 'image'
  const ask = opts.ask ? { item: opts.ask, on: opts.on ? opts.on.split(',').map((id) => id.trim()).filter(Boolean) : null, kind: opts.kind || 'decision', then: opts.then || null, project: opts.project || null, session: opts.session || null, until: opts.until || null } : null
  return { mode, chatId: opts.chat, replyTo: opts.reply || null, to: opts.to || null, taskId: opts.task || null, path: opts.file || opts.attach || opts.image, ...(ask ? { ask } : {}) }
}

const contentKey = (prefix, data) => `${prefix}-${createHash('sha1').update(data).digest('hex').slice(0, 16)}`

// 按解析好的参数发一次。deps 透传给出口（单测桩 lark-cli / twinOpen）；read 可注入。返回出口的结果（{ ok, messageId, held, gated, reason… }）。
export const say = async ({ parsed, config = {}, deps = {}, read = readFileSync }) => {
  if (parsed.mode === 'principal') {
    // 文件 / 截图（他私信要「截个图给我看看」，lib/lark-principal-session）：幂等键带单号——同一张图他隔一会儿再要一次，是另一张单，要真的再发。
    if (parsed.as) {
      const filePath = resolve(parsed.path)
      const image = parsed.as === 'image'
      const key = contentKey(image ? 'say-pn-img' : 'say-pn-file', Buffer.concat([Buffer.from(`${parsed.taskId || ''}\n`), Buffer.from(read(filePath))]))
      return sendPrincipalNote({ config, store: null, text: `[${image ? '图片' : '文件'}] ${basename(filePath)}`, kind: 'private', idempotencyKey: key, file: { path: filePath, image }, deps })
    }
    const text = String(read(parsed.path, 'utf8')).trim()
    if (!text) return { ok: false, messageId: null, reason: '正文是空的' }
    // claude-at 起的会话发的：发件簿记上运行标，claude-at 跑完据此不再补发「跑完了」（lib/lark-claude-at selfNotifiedOf，aven 12-06）。
    const runId = (deps.env || process.env)[CLAUDE_AT_RUN_ENV]
    return sendPrincipalNote({ config, store: null, text, kind: 'private', idempotencyKey: contentKey('say-pn', text).slice(0, 50), voiced: true, ...(runId ? { about: [runTagOf(runId)] } : {}), deps })
  }
  if (parsed.mode === 'text') {
    const text = String(read(parsed.path, 'utf8')).trim()
    if (!text) return { ok: false, messageId: null, reason: '正文是空的' }
    // 私聊也是 oc_：先用他的账号问会话形态（aven 12-02 Nora）。别人和他的私聊按分身代答发——他的账号、会话手发等于他点了头（released）、
    // bot 不在这个会话（outside）；私信形态回字不开话题（出口 repliesInThread）。查不到（bot 自己的私聊 / 查询失败）按原来的群处理。
    const p2p = (await (deps.conversationModeOf || conversationModeOf)({ chatId: parsed.chatId, deps })) === 'p2p'
    const chat = { chatId: parsed.chatId, chatType: p2p ? 'p2p' : 'group', messageId: parsed.replyTo, inThread: !p2p && Boolean(parsed.replyTo), operator: parsed.to, taskId: parsed.taskId, ...(p2p ? { onBehalf: 'principal', twinLane: RELEASED_LANE, twinOutside: true } : {}) }
    return sendChatNote({ config, store: null, chat, phase: 'session_say', text, idempotencyKey: contentKey('say', `${parsed.chatId}\n${parsed.replyTo || ''}\n${text}`).slice(0, 50), deps })
  }
  const filePath = resolve(parsed.path)
  const task = { id: parsed.taskId, source: 'lark', chatId: parsed.chatId, chatType: 'group', operator: null, messageId: null }
  const image = parsed.mode === 'image'
  const res = await sendFileReply({ config, store: null, task, phase: image ? 'session_image' : 'session_file', filePath, image, idempotencyKey: contentKey(image ? 'say-img' : 'say-file', read(filePath)).slice(0, 50), deps })
  // 分身停着：出口把文件改投进了负责人私信（没进群），对会话来说就是没发成——别拿这个 message_id 去群里开话题。
  return res.heldTwin ? { ...res, ok: false, held: 'twin', reason: `没进群：${res.heldTwin === 'paused' ? '分身停着' : res.heldTwin}，文件改投了负责人私信` } : res
}

// 正文里 <at user_id="ou_…"> 的人（负责人本人去掉：他看私信，不在群里催他）——--ask 没给 --on 时就问他们。纯函数。
export const atIdsOf = ({ text, principal = null }) => [...new Set([...String(text || '').matchAll(/<at user_id="(ou_[^"]+)"/g)].map((m) => m[1]))].filter((id) => id !== principal)

// --ask：发成了再登记这个问（网关 /lark/waits），带上发起会话（认不出就不带：问照常登记，只是回复不转回会话）。
// 返回 { ok, error, out, session }；post / env / cwd 可注入（单测）。
export const registerAsk = async ({ parsed, messageId, text, config = {}, post = postWait, env = process.env, cwd = process.cwd() }) => {
  const { ask } = parsed
  const session = sessionOfEnv({ env, cwd, flag: ask.session })
  const body = { chatId: parsed.chatId, messageId, item: ask.item, kind: ask.kind, on: ask.on || atIdsOf({ text, principal: config.notifyOpenId || null }), ...(ask.then ? { then: ask.then } : {}), ...(ask.project ? { project: ask.project } : {}), ...(ask.until ? { until: ask.until } : {}), ...(session ? { session } : {}) }
  return { ...(await post({ body, url: defaultGatewayUrl })), session }
}

// 发群消息时要不要顺手接管（纯函数）：认得出会话、发的是群（不是私信负责人）、当前目录在某个需求的 worktree 里（lib/lark-project-id projectOfCwd）。
export const autoClaimOf = ({ parsed, session, cwd = process.cwd(), root = worktreesDir }) => {
  if (!session || parsed?.mode === 'principal') return null
  const project = projectOfCwd({ cwd, root })
  return project ? { project } : null
}

const describe = (res) => (res.ok ? `✓ 已发${res.repeated ? '（之前发过，复用那条）' : ''}：${res.messageId || '(无 message_id)'}` : `✗ 没发出去：${res.reason || (res.held ? '扣下了，已私信负责人' : '原因不明')}${res.held ? '（分身没开 / 扣下）' : ''}`)

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parseSayArgs(process.argv.slice(2))
  if (parsed.error) {
    console.error(`${parsed.error}\n${SAY_USAGE}`)
    process.exit(2)
  }
  const config = (() => { try { return loadConfig(larkLocalConfigPath) } catch { return {} } })()
  const res = await say({ parsed, config })
  console.log(describe(res))
  if (res.ok && res.messageId) console.log(res.messageId)
  if (res.ok && res.messageId && parsed.ask) {
    const reg = await registerAsk({ parsed, messageId: res.messageId, text: readFileSync(parsed.path, 'utf8'), config })
    // 发在私聊里（lib/lark-session-wait P2P_ASK）：不登记不算失败，对方回了由分身私聊那条接。
    if (!reg.ok && reg.out?.p2p) {
      console.error(`• 没登记成在等单：${reg.error}`)
      process.exit(0)
    }
    if (!reg.ok) {
      // 消息已经发出去了：别重发，按提示补登记（lark-bot wait --message <上面那个 om_> …）。退出码 3 跟「没发出去」分开。
      console.error(`✗ 已发出，但问没登记上：${reg.error}。别重发，用 lark-bot wait --chat ${parsed.chatId} --message ${res.messageId} --item "…" 补登记`)
      process.exit(3)
    }
    const task = reg.out?.task || {}
    console.error(`• 问已登记 ${task.id}${(task.waits || []).length ? `（问的是 ${task.waits.map((wait) => wait.name || wait.openId).join('、')}）` : '（没 @ 谁，话题里谁答都算）'}：话题里有人回 bot 当场读`)
    const session = reg.out?.existing ? task.sessionWait?.session : reg.session
    console.error(session
      ? `• 有人回会投到会话 ${session.id} 的收件箱；在会话里挂 Monitor 收：${monitorCommandOf({ scriptPath: fileURLToPath(new URL('./lark-inbox.mjs', import.meta.url)), sessionId: session.id })}`
      : '• 没认出发起会话（没有 CLAUDE_CODE_SESSION_ID / LARK_SESSION_ID，也没给 --session）：回复只私信 aven，不转回会话')
    // 会话出面问了某个需求的事 = 它在盯这个需求（lib/lark-session-claim，aven 12-04）：顺手接管，期间这个需求的改码单交给会话、bot 不开工不私信。
    const project = task.project || parsed.ask.project || null
    if (session && project) {
      const got = acquireClaim({ project, session, note: parsed.ask.item })
      console.error(got.ok
        ? `• 已接管 ${got.claim.project}：这个需求的改码单 bot 不开工、不私信 aven，交给这个会话；做完 node ${fileURLToPath(new URL('./lark-claim.mjs', import.meta.url))} release --project ${got.claim.project} --done "<做完了什么>"`
        : `• 没接管 ${project}：${got.error || `会话 ${got.held?.session?.id} 在盯`}`)
    }
  }
  // 会话还在说话 = 还在盯：它接管着的需求续一次心跳；在 ~/github/<需求号> 里发群消息 = 在盯这个需求，顺手接管（aven 12-09：期间 bot 在这个需求上不出声）。
  if (res.ok) {
    const session = sessionOfEnv({ flag: parsed.ask?.session || null })
    if (session) touchClaims({ sessionId: session.id })
    const auto = autoClaimOf({ parsed, session })
    if (auto) {
      const got = acquireClaim({ project: auto.project, session, note: 'lark-say' })
      if (!got.ok) console.error(`• 没接管 ${auto.project}：${got.error || `会话 ${got.held?.session?.id} 在盯`}`)
    }
  }
  process.exit(res.ok ? 0 : 1)
}
