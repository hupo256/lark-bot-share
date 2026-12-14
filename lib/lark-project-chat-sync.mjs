/**
 * gateway 定时同步项目群绑定表 + 负责人的绑定指令（aven 2026-11-01）：拉 bot 所在群 → syncProjectChats → 有变化落盘、私信负责人。
 * bot 被拉进新群 = chat-list 里第一次出现；靠定时拉（默认 5 分钟）而不是入群事件（应用不一定订阅了该事件）。
 * 拉群列表失败本轮跳过（不把「读失败」当「退群」）。
 */
import { listenChatIds } from './lark-chat-activity.mjs'
import { listBotChats, resolveChatName } from './lark-cli.mjs'
import { buildMissingRosters } from './lark-project-roster.mjs'
import { canTrigger } from './lark-grants.mjs'
import { sendChatNote, sendPrincipalNote } from './lark-group-exit.mjs'
import {
  bindProjectChat,
  projectsForChat,
  formatProjectChatEvents,
  formatProjectChatList,
  loadProjectChats,
  parseProjectChatDirective,
  saveProjectChats,
  syncProjectChats,
  unbindProjectChat,
} from './lark-project-chats.mjs'
import { parseWatchDirective, setWatchMode } from './lark-bug-watch.mjs'
import { loadWatchState, saveWatchState } from './lark-bug-watch-state.mjs'
import { CLAIM_BY_PRINCIPAL, claimProjects, listPrincipalClaims, parseClaimDirective, projectOfBug, readClaims, writeClaim } from './lark-bug-claims.mjs'

export const PROJECT_CHAT_SYNC_MS = Number(process.env.LARK_PROJECT_CHAT_SYNC_MS || 5 * 60 * 1000)

// 发消息都走出口（lib/lark-group-exit）：私信负责人 notify = sendPrincipalNote；回指令 say = sendChatNote。
export const runProjectChatSync = async ({
  notifyOpenId,
  list = listBotChats,
  load = loadProjectChats,
  save = saveProjectChats,
  notify = sendPrincipalNote,
  now = Date.now(),
  log = console.log,
  listenIds = listenChatIds,
  onBound = () => {},
}) => {
  const all = await list()
  if (!all) return { ok: false, events: [] }
  // 听群（lib/lark-twin-listen）不按群名自动绑项目：绑了以后那个需求别处来的活会改投到这个群，bot 就在只听不说的群里说话了。
  // 要绑由负责人明说（「绑定 PR-xxxxx oc_群id」照常能用）。
  const listen = listenIds()
  const chats = new Map([...all].filter(([chatId]) => !listen.has(chatId)))
  const before = load()
  const { state, events } = syncProjectChats({ state: before, chats, now })
  if (JSON.stringify(state) !== JSON.stringify(before)) save(state)
  const text = formatProjectChatEvents(events)
  if (text) {
    log(`[lark-gateway] 项目群绑定：${events.map((e) => `${e.type} ${e.project || ''} ${e.chatId || ''}`.trim()).join('；')}`)
    if (notifyOpenId) await notify({ config: { notifyOpenId }, text, kind: 'project_chat', idempotencyKey: `project-chat-sync-${now}` })
  }
  // 新绑了项目群：读一次这个需求的分工表（lib/lark-project-roster；已读过的跳过，后台跑）。
  if (events.length) onBound()
  return { ok: true, events }
}

// 入群事件 im.chat.member.bot.added_v1（11-01 对话层；后台没订阅时 consumer 自停、仍靠上面的定时拉）：
// 官方信封 event.chat_id / name / i18n_names / external / operator_id.open_id；lark-cli 可能拍平到顶层，两种都认。缺 chat_id 返回 null。
export const parseBotAddedEvent = (raw) => {
  const event = raw?.event || raw?.data?.event || raw
  const chatId = event?.chat_id || event?.chatId
  if (!chatId) return null
  return {
    chatId,
    name: event.name || event.i18n_names?.zh_cn || event.i18n_names?.en_us || '',
    operatorOpenId: event.operator_id?.open_id || event.operator_id?.openId || event.operator_open_id || null,
    external: event.external === true,
  }
}

// 进群 → 立刻跑一次绑定同步（按群名线索绑项目号、私信负责人）；外部群不绑。进群不在群里说话：分身上线后群里的话都从 aven 账号发，
// 「大家好，我是 bot」这种招呼不该由他说出口，joinGreeting 配了也不发（aven 12-01「进群打招呼禁用」；配置项保留校验，免得旧配置启动报错）。
export const handleBotAddedEvent = async ({ raw, config, sync, notify = sendPrincipalNote, log = console.log, listenIds = listenChatIds }) => {
  const joined = parseBotAddedEvent(raw)
  if (!joined) return null
  log(`[lark-gateway] 被拉进群「${joined.name || joined.chatId}」（${joined.chatId}${joined.external ? '，外部群' : ''}）${joined.operatorOpenId ? `，操作人 ${joined.operatorOpenId}` : ''}`)
  // 听群（我们自己拉它进去只听不说的，lib/lark-twin-listen 拉之前已记一笔）：不绑项目、不打招呼、不另发私信（拉的那一方自己说）。
  if (listenIds().has(joined.chatId)) {
    log(`[lark-gateway] 「${joined.name || joined.chatId}」是听群：只收消息，不绑项目、不说话`)
    return joined
  }
  if (joined.external) {
    if (config.notifyOpenId) await notify({ config, text: `👋 被拉进了外部群「${joined.name || joined.chatId}」，外部群不绑项目，先不处理。`, kind: 'joined_external', idempotencyKey: `join-${joined.chatId.slice(-12)}-ext` })
    return joined
  }
  await sync?.()
  return joined
}

export const startProjectChatSync = ({ config, intervalMs = PROJECT_CHAT_SYNC_MS, run = runProjectChatSync }) => {
  let running = null
  const tick = () => (running ||= run({ notifyOpenId: config.notifyOpenId, onBound: () => buildMissingRosters({ config }) })
    .catch((error) => console.error(`[lark-gateway] 项目群同步异常：${String(error?.message || error).slice(0, 160)}`))
    .finally(() => { running = null }))
  tick()
  const timer = setInterval(tick, intervalMs)
  timer.unref?.()
  return { tick, stop: () => clearInterval(timer) }
}

// 项目群绑定指令（aven 2026-11-01，lib/lark-project-chats.mjs）：负责人（notifyOpenId）私聊 bot 或在群里 @bot
// 「绑定 PR-xxxxx [oc_群id]」/「PR-xxxxx 群是 oc_xxx」/「解绑 PR-xxxxx」/「项目群」。群里不带群 id = 绑当前群。
// 不是负责人发的不接管（放行给原流程，当普通消息处理）。
// 认领记录的读写（共用库那一份，lib/lark-bug-claims）；单测注入
const defaultClaimsDeps = { projects: () => claimProjects(), read: ({ id }) => readClaims({ id }), write: (args) => writeClaim(args), list: ({ now }) => listPrincipalClaims({ now }) }
export const maybeHandleProjectChatDirective = async ({ msg, config, load = loadProjectChats, save = saveProjectChats, say = sendChatNote, chatNameOf = resolveChatName, watch = { load: loadWatchState, save: saveWatchState }, claims = defaultClaimsDeps, store = null, now = Date.now() }) => {
  const owner = canTrigger({ action: 'project_chat', config, sender: msg.senderOpenId })
  // 回话回在指令那条消息下（群里开话题回由出口定）。
  const answer = (text, code) => say({ config, chat: { chatId: msg.chatId, chatType: msg.chatType, messageId: msg.messageId, operator: msg.senderOpenId }, phase: 'directive_reply', text, idempotencyKey: `${msg.messageId}-${code}` })
  // 「我在修 / 修完了 BUG-x」「认领列表」：手动修的占用标记，poller 遇到就跳过（aven 11-01 B3）。
  // 12-01 C8：记进共用库那一份（~/.prd-cache/<需求号>/bugs/claims.jsonl，by = principal，7 天），PTC 会话和 bot 开修前都读它
  const claim = parseClaimDirective(msg.text)
  if (claim && owner) {
    if (claim.action === 'list') {
      await answer(await claims.list({ now }), 'bug-claim')
      return true
    }
    const projects = claims.projects()
    const claimsByProject = Object.fromEntries(await Promise.all(projects.map(async (id) => [id, await claims.read({ id })])))
    const id = projectOfBug({ bugNo: claim.bugNo, project: claim.project, tasks: store?.list?.() || [], claimsByProject })
    if (!id) {
      await answer(`${claim.bugNo} 记在哪个需求下我认不出来，带上需求号再说一次：「${claim.action === 'claim' ? '我在修' : '修完了'} PR-xxxxx ${claim.bugNo}」。`, 'bug-claim')
      return true
    }
    const written = await claims.write({ id, bug: claim.bugNo, by: CLAIM_BY_PRINCIPAL, released: claim.action === 'release', now })
    const text = !written.ok
      ? `${claim.bugNo} 没记上：本机没有 ${id} 的需求缓存目录（~/.prd-cache/${id}）。`
      : claim.action === 'claim'
        ? `好，${claim.bugNo}（${id}）你在修，bot 先跳过它。\n修完回我「修完了 ${claim.bugNo}」；7 天后标记自动失效。`
        : `${claim.bugNo} 已解除，bot 之后照常处理。`
    await answer(text, 'bug-claim')
    return true
  }
  // 「开始测试 / 结束测试」：切 bug 发现的档（写 poller 常驻进程每轮重读的状态文件）
  const mode = parseWatchDirective(msg.text)
  if (mode && owner) {
    watch.save(setWatchMode(watch.load(), mode))
    await answer(mode === 'testing' ? 'bug 发现已切到「测试中」：\n- 读通知：工作时间每 1 分钟，其他时间每 10 分钟\n- 对账：每 15 分钟' : 'bug 发现已切到「平时」：\n- 读通知：每 60 分钟\n- 对账：每 120 分钟', 'bug-watch')
    return true
  }
  const directive = parseProjectChatDirective(msg.text)
  if (!directive) return false
  if (!owner) return false
  const reply = (text) => answer(text, 'project-chat')
  const state = load()
  if (directive.action === 'list') {
    await reply(formatProjectChatList(state))
    return true
  }
  if (directive.action === 'unbind') {
    const { state: next, prev } = unbindProjectChat(state, directive.project)
    if (prev) save(next)
    await reply(prev ? `已解绑 ${directive.project}（原群「${prev.chatName || ''}」${prev.chatId}）。\n之后它的结果先私聊发你。` : `${directive.project} 本来就没有绑定群。`)
    return true
  }
  const chatId = directive.chatId || (msg.chatType === 'p2p' ? '' : msg.chatId)
  if (!chatId) {
    await reply(`要绑定的群 id 没给：在项目群里 @我「绑定 ${directive.project}」，或私聊我「绑定 ${directive.project} oc_xxx」。`)
    return true
  }
  const chatName = await chatNameOf(chatId)
  const { state: next, prev } = bindProjectChat(state, { project: directive.project, chatId, chatName })
  save(next)
  const others = projectsForChat(next, chatId).filter((project) => project !== directive.project)
  const sharing = others.length ? `\n这个群还绑着 ${others.join('、')}；正文没写需求号的消息按 ${directive.project} 处理（最近绑定的那个）` : ''
  await reply(`已把 ${directive.project} 绑定到群「${chatName || '(读不到群名)'}」（${chatId}）${prev && prev.chatId !== chatId ? `\n原来是「${prev.chatName || ''}」${prev.chatId}` : ''}${sharing}\n之后回群按群 id，群改名不影响。`)
  return true
}
