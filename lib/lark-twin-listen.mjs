/**
 * 听群（aven 11-23，docs/plan/plan-context-2026-11-23.md 第 6 节）：把应用（Aven.bot）拉进 aven 的内部工作群，只听不说——
 * 群里的消息实时推进本地存档和分身观察账（不用再靠 5 分钟一次的搜索），bot 不因为进了群说任何话；群里有人 @bot 照常处理。
 *
 * 「听群」是我们拉它进去时记的一笔（群活跃账 lib/lark-chat-activity 每个群那行的 listen = { since, by }）：飞书的群字段里没有
 * 「这个机器人是来听的还是来干活的」，只有拉的那一刻知道；记了这一笔之后——
 *   · 自动退群按群死没死算：30 天没人说话、或 aven 自己已不在群里才退（aven 12-08，lib/lark-chat-retention）；
 *   · 不按群名自动绑项目群（lib/lark-project-chat-sync）：绑了以后那个需求别处来的活会改投到这个群，bot 就在听群里说话了；
 *   · 进群事件不同步绑定、不打招呼。
 *
 * 拉群用 aven 的用户身份加群成员（im chat.members create，member_id_type=app_id，要 im:chat 或 im:chat.members:write_only；
 * 群里会出现一条「aven 邀请 Aven.bot 入群」的系统提示），不发任何消息。只拉内部群（群信息 external=false）、不在排除名单里的。
 * 排除名单两份（运行配置）：twin.listenExclude 按群 id；twin.listenExcludeNames 按群名——群名里含其中任一个就不拉，不分大小写
 *（aven 11-23：Livesite 相关的群都不拉，以后新建的群按 id 挡不住，配 ["livesite", "partnerim"]）。手动 join 同样拦。
 * 飞书的错误码：232011 操作人不在群里、232017 只有群主 / 管理员能加成员、232033 没有管理外部群的权限、232025 / 232034 应用没开机器人能力 / 没在租户启用；
 * 要群主批准的不报错，成员在返回的 pending_approval_id_list 里。
 *
 * 自动拉（默认关，config.twin.listenAutoJoin === true 才开；分身停着 / 用户授权掉了不拉）：5 分钟一轮的群搜索新记了一条「有人直接 @aven」（@所有人不记，
 * lib/lark-twin-watch observationFromSearch），那个群应用不在 → 拉进去，私信 aven 一次（出口 kind=twin_listen）。
 * 每个群的结论记在旁观断点 listen[chatId]（拉进了 / 本来就在 / 外部群 / 排除了：7 天内不再看；没拉进去：隔天再试，同一个原因只私信一次）。
 * gateway 侧：异步 lark-cli + 读写本机状态文件。
 */
import { existsSync, readFileSync } from 'node:fs'

import { markListenChat, unmarkListenChat } from './lark-chat-activity.mjs'
import { isChatMember, runLarkCli } from './lark-cli.mjs'
import { writeJsonAtomic } from './lark-fs.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { larkTwinWatchStatePath } from './lark-paths.mjs'
import { twinOpen } from './lark-twin-lanes.mjs'

const DAY_MS = 24 * 3_600_000
export const LISTEN_RECHECK = Object.freeze({ settledMs: 7 * DAY_MS, failedMs: DAY_MS })
const SETTLED = new Set(['joined', 'already_in', 'external', 'excluded'])

export const listenSettings = (config) => ({
  autoJoin: config?.twin?.listenAutoJoin === true,
  exclude: Array.isArray(config?.twin?.listenExclude) ? config.twin.listenExclude.filter((id) => typeof id === 'string' && id) : [],
  excludeNames: Array.isArray(config?.twin?.listenExcludeNames) ? config.twin.listenExcludeNames.filter((word) => typeof word === 'string' && word.trim()).map((word) => word.trim().toLowerCase()) : [],
})

// 群名撞上了按群名排除的哪一个（不分大小写的包含）；没撞上 / 没有群名返回 null。纯函数。
export const excludedNameOf = (name, settings) => {
  const lower = String(name || '').toLowerCase()
  return lower ? (settings?.excludeNames || []).find((word) => lower.includes(word)) || null : null
}
export const excludedByNameText = (word) => `群名在排除名单里（${word}）`

const parseJson = (text) => {
  const value = String(text || '')
  const start = value.indexOf('{')
  if (start < 0) return null
  try {
    return JSON.parse(value.slice(start, value.lastIndexOf('}') + 1))
  } catch {
    return null
  }
}
// lark-cli 的返回 → { ok, data, code, message }（失败时错误信封在 stderr 或 stdout）。
const cliOutcome = (result) => {
  const body = parseJson(result?.stdout) || parseJson(result?.stderr) || {}
  const error = body.error && typeof body.error === 'object' ? body.error : null
  const ok = result?.code === 0 && body.ok !== false && !error
  return { ok, data: body.data || {}, code: error?.code ?? (ok ? 0 : body.code ?? null), message: String(error?.message || body.msg || result?.stderr || '').trim().slice(0, 200) }
}

// 群信息（用户身份，只读）：{ ok, external, name }；读不到 ok=false。
export const fetchChatInfo = async ({ chatId, run = runLarkCli }) => {
  const out = cliOutcome(await run(['im', 'chats', 'get', '--chat-id', chatId, '--format', 'json'], { identity: 'user' }))
  return out.ok ? { ok: true, external: out.data.external === true, name: out.data.name || '' } : { ok: false, code: out.code, reason: out.message }
}

// 用 aven 的身份把应用加进群。succeed_type=2：有一个 id 不可用就整个失败，不半成功。
export const addBotToChat = async ({ config, chatId, run = runLarkCli }) => {
  if (!config?.botAppId) return { code: -1, stdout: '', stderr: '没配 botAppId（cli_ 开头），不知道把谁拉进群' }
  return run(['im', 'chat.members', 'create', '--params', JSON.stringify({ chat_id: chatId, member_id_type: 'app_id', succeed_type: 2 }), '--data', JSON.stringify({ id_list: [config.botAppId] }), '--format', 'json'], { identity: 'user' })
}

const FAILURE_TEXT = {
  232011: '你不在这个群里',
  232017: '这个群只有群主 / 管理员能加成员',
  232033: '没有管理外部群的权限',
  232025: '应用没开机器人能力',
  232034: '应用没在这个租户启用',
}
// 加群的返回 → { ok } / { ok:false, key, reason }。key 用来判断「是不是同一个原因」（同一个原因只私信一次）。纯函数。
export const joinOutcomeOf = (result) => {
  const out = cliOutcome(result)
  if (!out.ok) return { ok: false, key: `code:${out.code ?? 'unknown'}`, reason: FAILURE_TEXT[out.code] || out.message || '飞书没说原因' }
  if ((out.data.pending_approval_id_list || []).length) return { ok: false, key: 'pending', reason: '要等群主 / 管理员批准' }
  if ((out.data.invalid_id_list || []).length || (out.data.not_existed_id_list || []).length) return { ok: false, key: 'invalid', reason: '飞书说这个应用 id 不可用' }
  return { ok: true }
}

/**
 * 把应用拉进一个群听（自动的和手动的都走这里）。顺序：排除名单 → 应用是不是已经在 → 群是不是外部群 → 先记「听群」再加成员（进群事件马上就到，
 * 那时要已经认得出它是听群）→ 没加进去就把那一笔撤掉。返回 { status, name, key?, reason? }：
 *   joined / already_in（本来就在，不标听群——那是别人拉它去干活的）/ external / excluded / failed。
 * 按群名排除看两次、都不多打接口：调用方给的群名（搜索结果带的）先看一眼，撞上就什么都不查；再按读回来的群信息里的群名看一次（以它为准）。
 */
export const joinListenChat = async ({ config, chatId, name = '', by = 'auto', now = Date.now(), deps = {} }) => {
  const settings = listenSettings(config)
  if (settings.exclude.includes(chatId)) return { status: 'excluded', name, reason: '群 id 在排除名单里' }
  const givenHit = excludedNameOf(name, settings)
  if (givenHit) return { status: 'excluded', name, reason: excludedByNameText(givenHit) }
  if (await (deps.isMember || isChatMember)(chatId)) return { status: 'already_in', name }
  const info = await (deps.chatInfo || fetchChatInfo)({ chatId })
  if (!info.ok) return { status: 'failed', name, key: `info:${info.code ?? 'unknown'}`, reason: `群信息读不到（${info.reason || info.code || '?'}）` }
  const chatName = info.name || name
  if (info.external) return { status: 'external', name: chatName }
  const nameHit = excludedNameOf(chatName, settings)
  if (nameHit) return { status: 'excluded', name: chatName, reason: excludedByNameText(nameHit) }
  const mark = deps.mark || markListenChat
  const unmark = deps.unmark || unmarkListenChat
  mark({ chatId, by, now })
  const outcome = joinOutcomeOf(await (deps.add || addBotToChat)({ config, chatId }))
  if (!outcome.ok) {
    unmark({ chatId })
    return { status: 'failed', name: chatName, key: outcome.key, reason: outcome.reason }
  }
  return { status: 'joined', name: chatName }
}

export const joinedText = ({ name, chatId, senderName }) => [
  `Aven.bot 进了「${name || chatId}」听群：${senderName || '有人'}在里面直接 @了你，它之前不在这个群。`,
  '它在群里不主动说话，只是让找你的消息马上被看到；群里有人 @它照常干活。群里 30 天没人说话、或你退了群，它会自己退。',
  `不想让它待在这个群：把 ${chatId} 加进配置 twin.listenExclude，再把它移出群。`,
].join('\n')
export const joinFailedText = ({ name, chatId, reason }) => `想把 Aven.bot 拉进「${name || chatId}」听群（有人在里面直接 @了你），没拉进去：${reason}。明天会再试一次，同样的原因不再提醒。`

const readState = (path) => {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) || {} : {}
  } catch {
    return {}
  }
}

// 这一轮要看哪些群（纯函数）：新记的、群搜索来的「直接 @aven」所在的群，去重；看过且没到再看时间的跳过。
export const listenCandidates = ({ records = [], checked = {}, now = Date.now(), recheck = LISTEN_RECHECK }) => {
  const seen = new Map()
  for (const record of records) {
    if (record?.kind !== 'asked' || record.source !== 'search' || !record.chatId || seen.has(record.chatId)) continue
    const last = checked[record.chatId]
    const wait = last ? (SETTLED.has(last.status) ? recheck.settledMs : recheck.failedMs) : 0
    if (last && now - Date.parse(last.at || '') < wait) continue
    seen.set(record.chatId, record)
  }
  return [...seen.values()]
}

/**
 * 自动拉群的一轮（lib/lark-twin-watch 每轮搜索记完账后调；没开 twin.listenAutoJoin 什么都不做）。
 * 拉进去了私信 aven 一次；没拉进去同一个原因只私信一次。结论落旁观断点的 listen[chatId]（现读现写，别的键不动）。
 */
export const runListenJoins = async ({ config, store = null, records = [], now = Date.now(), statePath = larkTwinWatchStatePath, deps = {} }) => {
  if (!listenSettings(config).autoJoin || !records.length) return { checked: 0, joined: [] }
  // 拉群是用他的账号做的、群里人人看得见（「aven 邀请 Aven.bot 入群」）：分身停着 / 他的用户授权掉了就不拉（总开关只问 lib/lark-twin-lanes twinOpen）。
  if (!(deps.twinOpen || twinOpen)(config, { path: statePath })) {
    console.log(`[lark-gateway] 听群：分身停着（或用户授权掉了），这轮 ${records.length} 条新 @ 所在的群不拉`)
    return { checked: 0, joined: [], paused: true }
  }
  const candidates = listenCandidates({ records, checked: readState(statePath).listen || {}, now })
  const joined = []
  for (const record of candidates) {
    const result = await (deps.join || joinListenChat)({ config, chatId: record.chatId, name: record.chatName || '', by: 'auto', now, deps })
    const name = result.name || record.chatName || ''
    const state = readState(statePath)
    const before = state.listen?.[record.chatId]
    ;(deps.save || writeJsonAtomic)(statePath, { ...state, listen: { ...(state.listen || {}), [record.chatId]: { at: new Date(now).toISOString(), status: result.status, ...(result.key ? { key: result.key } : {}) } } })
    console.log(`[lark-gateway] 听群：「${name || record.chatId}」${record.chatId} → ${result.status}${result.reason ? `（${result.reason}）` : ''}`)
    const send = deps.send || sendPrincipalNote
    if (result.status === 'joined') {
      joined.push(record.chatId)
      await send({ config, store, text: joinedText({ name, chatId: record.chatId, senderName: record.senderName }), kind: 'twin_listen', idempotencyKey: `twin-listen-${record.chatId.slice(-20)}` })
    } else if (result.status === 'failed' && before?.key !== result.key) {
      await send({ config, store, text: joinFailedText({ name, chatId: record.chatId, reason: result.reason }), kind: 'twin_listen', idempotencyKey: `twin-listen-fail-${record.chatId.slice(-16)}-${new Date(now).toISOString().slice(0, 10)}` })
    }
  }
  return { checked: candidates.length, joined }
}
