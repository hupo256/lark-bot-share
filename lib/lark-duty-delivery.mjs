/**
 * 线上值班单提交之后（aven 12-04）：改到了别人最近提交的代码，就从他的账号私聊那位同事一句，私信他的那条末尾补一行谁收到了 / 谁没发成。
 * 谁的代码由 worker 在提交后按 origin/online 算好放在 outcome.dutyAuthors（lib/lark-duty-authors otherAuthorsOf：[{ name, email, files }]），
 * 这里只认人、找私聊会话、走出口发（phase=duty_author，lib/lark-group-phases；从他的账号发，主动发的那一格按降级规则管）。
 * 认人：作者名交 lib/lark-people resolvePerson（名录 / 通讯录），再试邮箱 @ 前面那段；认不出不猜，只在私信他那条里写出来让他转告。
 * 私聊会话：用他的身份按 open_id 列一条私聊消息拿 chat_id（lark-cli im +chat-messages-list --user-id）；没私聊过拿不到，也只写出来。
 * gateway 侧（lib/lark-delivery deliverOutcome 调）：异步 lark-cli + 出口。
 */
import { runLarkCli } from './lark-cli.mjs'
import { sendChatNote } from './lark-group-exit.mjs'
import { resolvePerson } from './lark-people.mjs'
import { isDone } from './lark-task-status.mjs'

const clip = (text, max) => {
  const flat = String(text || '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}
const fileNames = (files = [], max = 4) => `${files.slice(0, max).map((file) => file.split('/').pop()).join('、')}${files.length > max ? ` 等 ${files.length} 个文件` : ''}`

// 他和这个人的私聊会话 id（他的身份，只读）；没私聊过 / 读不到返回 null。
export const p2pChatOf = async ({ openId, run = runLarkCli }) => {
  if (!String(openId || '').startsWith('ou_')) return null
  const result = await run(['im', '+chat-messages-list', '--user-id', openId, '--page-size', '1', '--format', 'json'], { identity: 'user' })
  if (result?.code !== 0) return null
  try {
    const chatId = JSON.parse(result.stdout || '{}')?.data?.messages?.[0]?.chat_id || null
    return String(chatId || '').startsWith('oc_') ? chatId : null
  } catch {
    return null
  }
}

// 私聊同事那句（固定格式：事实按提交拼，原样发）。
export const dutyAuthorText = ({ task, author }) => {
  const what = clip(task?.summary || task?.text || '', 60)
  return [
    `线上 bug 群今天我值前端，有个问题改到了你最近提交的 ${fileNames(author.files)}${what ? `：${what}` : ''}。`,
    `改动在本地分支 ${task?.branch || '（本单分支）'}，还没发任何环境；你有空看一眼会不会影响你那边。`,
  ].join('\n')
}

// 作者 → { openId, name }：名字先过名录 / 通讯录，认不出再试邮箱 @ 前面那段（louis@corp.example.com → louis）。都不行 openId 为 null。
export const resolveAuthor = async ({ author, config, task, deps = {} }) => {
  const resolve = deps.resolvePerson || resolvePerson
  for (const label of [author.name, String(author.email || '').split('@')[0]].filter(Boolean)) {
    const person = await resolve(label, { config, task })
    if (person?.openId) return { openId: person.openId, name: person.name || author.name }
  }
  return { openId: null, name: author.name || author.email }
}

/**
 * 发给每一位作者，返回补在私信他那条末尾的一行（没有要说的返回 null）。只在值班单、做完、真提交了、有别人的文件时动。
 * deps：resolvePerson / p2pChatOf / send（测试替身）。
 */
export const notifyDutyAuthors = async ({ config, store, task, status, outcome, deps = {} }) => {
  const authors = Array.isArray(outcome?.dutyAuthors) ? outcome.dutyAuthors : []
  if (!task?.duty || !isDone(status) || outcome?.change?.committed !== true || !authors.length) return null
  const sentTo = []
  const missed = []
  for (const author of authors) {
    const person = await resolveAuthor({ author, config, task, deps })
    const files = fileNames(author.files, 3)
    if (!person.openId) {
      missed.push(`${person.name}（${files}）认不出是谁`)
      continue
    }
    const chatId = await (deps.p2pChatOf || p2pChatOf)({ openId: person.openId })
    if (!chatId) {
      missed.push(`${person.name}（${files}）你们没私聊过、找不到会话`)
      continue
    }
    const sent = await (deps.send || sendChatNote)({
      config, store, phase: 'duty_author', text: dutyAuthorText({ task, author }), idempotencyKey: `duty-author-${String(task.id).slice(-20)}-${person.openId.slice(-12)}`, onHeld: 'return',
      chat: { taskId: task.id, chatId, chatType: 'p2p', operator: person.openId, onBehalf: 'principal', twinLane: 'auto', twinVenue: 'p2p', operatorName: person.name, twinOutside: true },
    })
    if (sent?.ok && !sent.heldTwin && sent.held !== 'twin') sentTo.push(`${person.name}（${files}）`)
    else missed.push(`${person.name}（${files}）没发出去：${sent?.reason || (sent?.held ? '分身停着 / 演练中' : '发送失败')}`)
  }
  return [
    sentTo.length ? `改到了别人最近提交的代码，已从你的账号私聊：${sentTo.join('、')}。` : '',
    missed.length ? `${sentTo.length ? '另外' : '改到了别人最近提交的代码，'}没私聊成的要你转告：${missed.join('；')}。群里发回话时可以顺手 @ 一下。` : '',
  ].filter(Boolean).join('\n') || null
}

// 做完、真提交了的值班单，私信他那条末尾的发版 / 上线一行（口令都紧跟「回我」，出口改写时原样保留，lib/lark-voice；固定口令：「发 <环境> <分支>」是发版固定命令，lib/lark-ship parseShipCommand 认 hotfix/ 分支）。
// 上线不代办（OL 上线申请 → OPS）：合进 origin/online 之后由 lib/lark-duty-online 核到了再私信他。纯函数。
export const dutyShipLine = ({ task, status, outcome }) => {
  if (!task?.duty || !isDone(status) || outcome?.change?.committed !== true || !task.branch) return null
  return `线上值班修复在 ${task.branch}（基于 origin/online），还没发任何环境。要发 test 回我「发 test ${task.branch}」，发 pre 回我「发 pre ${task.branch}」；上线走 OL 上线申请，合进 online 后我核到了再告诉你。`
}

// 私信他那条末尾要补的（通知作者的结果 + 发版那行），没有返回 null。gateway 侧 lib/lark-delivery 调。
export const dutyDoneNote = async ({ config, store, task, status, outcome, deps = {} }) => {
  const authors = await notifyDutyAuthors({ config, store, task, status, outcome, deps })
  return [authors, dutyShipLine({ task, status, outcome })].filter(Boolean).join('\n') || null
}

// 交付私信（lib/lark-delivery deliverOutcome）那条末尾补值班那几行；没有要补的原样返回。私聊作者失败只记日志，不挡交付。
export const withDutyNote = async ({ note, deps = {}, ...args }) => {
  const line = await (deps.dutyDoneNote || dutyDoneNote)({ ...args, deps }).catch((error) => {
    console.warn(`[lark-gateway] ${args.task?.id} 值班单私聊作者失败（忽略）：${String(error?.message || error).slice(0, 200)}`)
    return null
  })
  if (!line) return note
  return note ? { ...note, text: `${note.text}\n${line}` } : { text: line, kind: 'done', voiced: true }
}
