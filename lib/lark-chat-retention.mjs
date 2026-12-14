/**
 * 自动退死群（aven 11-02 起；12-08 改口径：留不留看群本身死没死，不看多久没人 @）。gateway 侧，纯轻量：
 *   · 为什么改（aven 12-08）：分身要接住所有 @aven，bot 在群里走推送是实时的（中位 0.6 秒），不在只能靠搜（中位 63 秒）；
 *     原来 14 天没人 @ 就退，常被 @ 的群会「退 → 下条 @ 靠搜慢一分钟 → 再拉进去 → 14 天后又退」来回转，每次群里多一条系统提示、镜像清空。
 *   · 每天本地 config.chatRetention.at（默认 09:35）查一次 bot 所在群（listBotChats，读失败本轮整个跳过，不把「读不到」当「没群」）；
 *   · 退的条件（满足一条就退，退了合并私信负责人一条「已退出」，不再提前提醒）：
 *       ① 群里 idleDays（默认 30）天没有任何人说话——「最后有人说话」取本地消息镜像里这个群最后一天的文件（lib/lark-msg-mirror，
 *          每天巡检时抄进群活跃账 lastMessageDay，镜像只留 15 天、账里不过期）、最后一次有人找 bot、最后一次直接 @负责人、拉进听群那一刻，
 *          四个里最晚的；都没有就从 quietSince（这套口径第一次跑的时刻）起算，不回填历史；
 *       ② 听群（lib/lark-twin-listen，我们替负责人拉进去的）里负责人自己已经不在了（用户身份 +chat-list 列他的群，读不到这条整个不判）。
 *     群解散 / bot 被移出：群列表里就没了，账里那行直接删。
 *   · 退了之后又有人在里面 @负责人：听群自动拉回（twin.listenAutoJoin），不用这边管。
 *   · 退群缺权限（飞书 99991672「has not applied for the required scope(s)」）：私信负责人一次要开哪个权限，群留在待退列表，
 *     之后每天静默再试，错误不变不再私信（scopeNotifiedFor 记上次私信过的错误）；
 *   · 永远不退：config.chatRetention.keep、审批邮件转发群（mailRelay 启用路由的 chatId，bot 只回卡片不记活跃）、bug 表群（bugTable.chatId / bugTable.watch.notifyChatId）、负责人私信「留下 关键字」标过的。
 *   · 体检看量（chatLoadCheck，lib/lark-chat-activity）：巡检把 bot 所在群数记进账（chatCount），体检再数昨天镜像记了多少条。
 * 负责人私信指令（整句前缀，只认私聊）：「留下 群名里的几个字」标为不退；「退群列表」看快到点 / 不退的群。
 * 退群用异步 runLarkCliRetrying（gateway 纯度闸：闭包里不许同步子进程）。
 */

import { formatLarkCliError, larkCallFailed, listBotChats, runLarkCli, runLarkCliRetrying } from './lark-cli.mjs'
import { ensureStarted, fileActivityIo, updateActivity } from './lark-chat-activity.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { relayChatIds } from './lark-mail-relay-routes.mjs'
import { canTrigger } from './lark-grants.mjs'
import { dropMirrorChat, mirrorLatestDay } from './lark-msg-mirror.mjs'

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
// 群列表读失败后隔多久再试（不每分钟打飞书接口，11-02 限流教训）。
export const RETRY_GAP_MS = 30 * 60_000
// 「退群列表」里提前多少天列出快到点的群。
export const SOON_DAYS = 7
const KIND = 'chat_retention'

const pad = (n) => String(n).padStart(2, '0')
const localDateKey = (ms) => new Date(ms).toLocaleDateString('sv-SE')
const localHHMM = (ms) => `${pad(new Date(ms).getHours())}:${pad(new Date(ms).getMinutes())}`
// 'YYYY-MM-DD' → 那天结束（次日本地零点）的毫秒：只知道哪天有人说过话，按那天最晚算，只会退得更晚。
const dayEndMs = (day) => {
  const [y, m, d] = String(day || '').split('-').map(Number)
  return y && m && d ? new Date(y, m - 1, d + 1).getTime() : Number.NaN
}

// 配置缺省：开、30 天、09:35、不额外留（形状由 lark-config validateConfig 把关）。
export const retentionSettings = (config) => {
  const raw = config?.chatRetention || {}
  return { enabled: raw.enabled !== false, idleDays: raw.idleDays ?? 30, at: raw.at || '09:35', keep: raw.keep || [] }
}

// 不退的理由（null = 可以退）。
export const exemptReason = ({ config, state, chatId, name }) => {
  if (retentionSettings(config).keep.includes(chatId)) return '配置里留着'
  if (relayChatIds(config.mailRelay).includes(chatId)) return '审批邮件转发群'
  if (state.chats[chatId]?.keep) return '你说留下的'
  if (chatId === config?.bugTable?.chatId || chatId === config?.bugTable?.watch?.notifyChatId) return 'bug 表的群'
  return null
}

// 一个群「最后有动静」的时刻（毫秒）：镜像里最后有消息那天（按那天结束算）/ 最后有人找 bot / 最后直接 @负责人 / 拉进听群那一刻 / quietSince，取最晚。
// quietSince 是下限：镜像只留 15 天，新口径刚上线时更早的「有没有人说话」不知道，从上线那刻起算，不回填历史。没有 quietSince = NaN，不判。
export const lastAliveMs = ({ entry = {}, quietSince = null }) => {
  const floor = Date.parse(quietSince || '')
  if (!Number.isFinite(floor)) return Number.NaN
  const times = [dayEndMs(entry.lastMessageDay), ...[entry.lastActiveAt, entry.lastPrincipalMentionAt, entry.listen?.since].map((value) => Date.parse(value || ''))].filter(Number.isFinite)
  return Math.max(floor, ...times)
}

// 纯函数：把 bot 当前所在群分成 该退 leave（带 why：quiet / gone）/ 快到点 soon / 不退 exempt。
// principalChats：负责人所在群的 Set（null = 读不到，不判「他已经不在」）。
export const classifyChats = ({ config, state, chats, now, principalChats = null }) => {
  const { idleDays } = retentionSettings(config)
  const out = { leave: [], soon: [], exempt: [] }
  for (const [chatId, rawName] of chats) {
    const name = rawName || chatId
    const reason = exemptReason({ config, state, chatId, name: rawName })
    if (reason) {
      out.exempt.push({ chatId, name, reason })
      continue
    }
    const entry = state.chats[chatId] || {}
    if (entry.listen && principalChats && !principalChats.has(chatId)) {
      out.leave.push({ chatId, name, why: 'gone' })
      continue
    }
    const quietDays = Math.floor((now - lastAliveMs({ entry, quietSince: state.quietSince })) / DAY_MS)
    if (!Number.isFinite(quietDays)) continue
    if (quietDays >= idleDays) out.leave.push({ chatId, name, why: 'quiet', quietDays })
    else if (quietDays >= idleDays - SOON_DAYS) out.soon.push({ chatId, name, quietDays, leftDays: idleDays - quietDays })
  }
  return out
}

const WHY_TEXT = { quiet: (item) => `${item.quietDays} 天没人说话`, gone: () => '你已经不在这个群了' }
const bullets = (items) => items.map((item) => `- ${item.name}${item.why ? `（${WHY_TEXT[item.why](item)}）` : ''}`).join('\n')

export const sayLeft = (items) => `已退出：\n${bullets(items)}\n之后有人在里面 @你，我会再自动进去听。`
export const sayLeaveFailed = ({ failure, pending }) => (failure.scopes
  ? `到点该退的群我退不了：应用还没开通 ${failure.scopes.length ? `${failure.scopes.join('、')} 权限` : '退群要的权限'}，去飞书开发者后台给应用加上、发个版就行。我每天会自己再试，这事不再提醒。还没退的：\n${bullets(pending)}`
  : `到点该退的群退失败了（${failure.reason}）。我每天会自己再试，同样的错不再提醒。还没退的：\n${bullets(pending)}`)

// 退群失败归类：缺权限（带要开的 scope）/ 其它。key 用来判断「错误变了没有」，变了才再私信。
const SCOPE_RE = /required scope\(s\):\s*([a-z][\w.]*:[\w:.]*\w(?:\s*,\s*[a-z][\w.]*:[\w:.]*\w)*)/i
export const leaveFailureOf = (result) => {
  const text = `${result?.stdout || ''} ${result?.stderr || ''}`
  const scopes = text.match(SCOPE_RE)?.[1]
  if (scopes || /99991672/.test(text)) return { key: `scope:${scopes || ''}`, scopes: scopes ? scopes.split(/\s*,\s*/) : [] }
  const reason = formatLarkCliError(result)
  return { key: `error:${reason.replace(/\d+/g, '#').slice(0, 80)}`, reason }
}

// bot 自己退群：把应用（app_id）从群成员里删掉。没配 botAppId 当失败返回（不发请求）。
export const leaveChat = async ({ config, chatId, run = runLarkCliRetrying }) => {
  if (!config?.botAppId) return { code: -1, stdout: '', stderr: '没配 botAppId（cli_ 开头），不知道把谁移出群' }
  return run(['im', 'chat.members', 'delete', '--yes', '--params', JSON.stringify({ chat_id: chatId, member_id_type: 'app_id' }), '--data', JSON.stringify({ id_list: [config.botAppId] })])
}

// 负责人所在的群（用户身份 +chat-list 翻页拉全，只读）→ Set；任何一步失败 = null（这一轮不判「他已经不在」）。
export const listPrincipalChats = async ({ run = runLarkCli } = {}) => {
  const result = await run(['im', '+chat-list', '--page-all', '--format', 'json'], { identity: 'user' })
  if (result?.code !== 0) return null
  try {
    const body = JSON.parse(result.stdout)
    if (body?.ok === false || body?.data?.has_more) return null // 没拉全不算：少一个群就会被当成「他不在了」
    const list = body?.data?.chats || body?.data?.items
    return Array.isArray(list) ? new Set(list.map((chat) => chat?.chat_id).filter(Boolean)) : null
  } catch {
    return null
  }
}

// 每天跑一次：把镜像里每个群最后有消息那天抄进账，按口径退该退的。返回本轮结果（日志 / 单测用）。
export const runChatRetention = async ({ config, now = Date.now(), io = fileActivityIo(), listChats = listBotChats, listPrincipal = listPrincipalChats, latestDay = mirrorLatestDay, send = sendPrincipalNote, leave = leaveChat, dropMirror = dropMirrorChat }) => {
  const settings = retentionSettings(config)
  if (!settings.enabled) return { skipped: 'disabled' }
  const chats = await listChats()
  if (!chats) return { skipped: 'list failed' }
  const today = localDateKey(now)
  const state = updateActivity((s) => {
    ensureStarted(s, now)
    if (!s.quietSince) s.quietSince = new Date(now).toISOString() // 新口径的时钟：从这一刻起，不回填历史
    for (const chatId of Object.keys(s.chats)) if (!chats.has(chatId)) delete s.chats[chatId] // 已不在的群（被移出 / 解散）不再记
    for (const [chatId] of chats) {
      const entry = s.chats[chatId] || {}
      delete entry.warnedAt // 旧口径的提前提醒（12-08 前）不再用
      const day = latestDay({ chatId })
      if (day && !(entry.lastMessageDay >= day)) entry.lastMessageDay = day
      if (Object.keys(entry).length) s.chats[chatId] = entry
    }
    s.chatCount = chats.size
    s.lastRunDate = today
  }, io)
  // 只有账里有听群在 bot 所在群里才去列负责人的群（多一次用户身份调用）。
  const hasListen = [...chats.keys()].some((chatId) => state.chats[chatId]?.listen)
  const principalChats = hasListen ? await listPrincipal() : null
  const plan = classifyChats({ config, state, chats, now, principalChats })
  const left = []
  let failure = null
  for (const item of plan.leave) {
    const result = await leave({ config, chatId: item.chatId })
    if (larkCallFailed(result)) {
      failure = leaveFailureOf(result)
      break // 缺权限之类，后面的也一样会失败，不白打接口
    }
    left.push(item)
  }
  // 退成功的群：本地消息镜像整个删掉（lib/lark-msg-mirror；再进群从头记）。
  for (const item of left) dropMirror({ chatId: item.chatId })
  if (left.length) {
    updateActivity((s) => {
      for (const item of left) delete s.chats[item.chatId]
      s.chatCount = Math.max(0, (s.chatCount || 0) - left.length)
      delete s.scopeNotifiedFor // 退成功过，之后再失败要重新说
    }, io)
    await send({ config, text: sayLeft(left), kind: KIND, idempotencyKey: `chat-left-${today}` })
  }
  if (failure && io.read().scopeNotifiedFor !== failure.key) {
    const sent = await send({ config, text: sayLeaveFailed({ failure, pending: plan.leave.slice(left.length) }), kind: KIND, idempotencyKey: `chat-leave-fail-${today}` })
    if (sent?.ok) updateActivity((s) => { s.scopeNotifiedFor = failure.key }, io)
  }
  const result = { left: left.map((item) => item.chatId), failed: failure?.key || null, principalChecked: Boolean(principalChats) }
  console.log(`[lark-gateway] 死群巡检：${chats.size} 个群，退出 ${left.length} 个${failure ? `、退群失败 ${failure.key}` : ''}${hasListen && !principalChats ? '、你的群列表读不到（这轮不判听群里你在不在）' : ''}`)
  return result
}

// 「退群列表」的回复（不列负责人在不在：那要多一次用户身份调用，等每天巡检判）。
export const sayRetentionList = ({ config, state, chats, now }) => {
  const plan = classifyChats({ config, state, chats, now })
  const { idleDays } = retentionSettings(config)
  const lines = []
  if (plan.leave.length) lines.push('下次巡检会退的：', bullets(plan.leave))
  if (plan.soon.length) lines.push(`快到 ${idleDays} 天没人说话的：`, ...plan.soon.map((item) => `- ${item.name}（${item.quietDays} 天，再 ${item.leftDays} 天退）`))
  if (!lines.length) lines.push('现在没有要退的群。')
  if (plan.exempt.length) lines.push('不退的：', ...plan.exempt.map((item) => `- ${item.name}（${item.reason}）`))
  return lines.join('\n')
}

// 负责人私信指令：「退群列表」整句；「留下 关键字」前缀（留下后面要有空格或冒号，免得「留下来」之类误认）。
export const parseRetentionDirective = (text) => {
  const bare = String(text || '').trim()
  if (/^退群列表[。.!！]?$/.test(bare)) return { kind: 'list' }
  const keyword = bare.match(/^留下[\s:：]+(.+)$/)?.[1].replace(/^[「“"']+|[」”"']+$/g, '').trim()
  return keyword ? { kind: 'keep', keyword } : null
}

// ingest 在分类之前调：只认负责人本人私聊。认出来就回一句，返回 true（不再往下走分类）。
export const maybeHandleRetentionDirective = async ({ msg, config, now = Date.now(), io = fileActivityIo(), listChats = listBotChats, send = sendPrincipalNote }) => {
  if (!canTrigger({ action: 'chat_retention', config, sender: msg?.senderOpenId, chatType: msg?.chatType })) return false
  const directive = parseRetentionDirective(msg.text)
  if (!directive) return false
  const reply = (text) => send({ config, text, kind: KIND, idempotencyKey: `${msg.messageId}-rt`.slice(0, 50) })
  const chats = await listChats()
  if (!chats) {
    await reply('群列表这会儿读不到，过会儿再试。')
    return true
  }
  if (directive.kind === 'list') {
    await reply(sayRetentionList({ config, state: io.read(), chats, now }))
    return true
  }
  const needle = directive.keyword.toLowerCase()
  const hits = [...chats].filter(([, name]) => String(name || '').toLowerCase().includes(needle)).map(([chatId, name]) => ({ chatId, name }))
  if (hits.length === 1) {
    updateActivity((s) => {
      ensureStarted(s, now)
      s.chats[hits[0].chatId] = { ...s.chats[hits[0].chatId], keep: true }
    }, io)
    await reply(`好，「${hits[0].name}」不退了。`)
  } else if (hits.length) {
    await reply(`名字里带「${directive.keyword}」的群有 ${hits.length} 个：\n${bullets(hits)}\n多给几个字，我好分清是哪个。`)
  } else {
    await reply(`没找到名字里带「${directive.keyword}」的群。`)
  }
  return true
}

// 每分钟看一眼：到了当天的点、今天还没成功查过、离上次尝试超过 30 分钟、上一轮没在跑 → 跑一次。enabled=false 整个不起（私信指令照样能用）。
export const startChatRetention = ({ config, run = runChatRetention, io = fileActivityIo(), intervalMs = 60_000, clock = Date.now }) => {
  const settings = retentionSettings(config)
  if (!settings.enabled) return { stop: () => {}, tick: async () => null }
  try {
    updateActivity((s) => (s.startedAt ? false : Boolean(ensureStarted(s, clock()))), io) // 时钟从上线这一刻起，不回填历史
  } catch (error) {
    console.warn(`[lark-gateway] 群活跃记账初始化失败：${String(error?.message || error).slice(0, 120)}`)
  }
  let running = false
  let lastAttemptAt = -Infinity
  const tick = async () => {
    const now = clock()
    if (running || localHHMM(now) < settings.at || now - lastAttemptAt < RETRY_GAP_MS) return null
    if (io.read().lastRunDate === localDateKey(now)) return null
    running = true
    lastAttemptAt = now
    try {
      return await run({ config, now, io })
    } catch (error) {
      console.error(`[lark-gateway] 死群巡检异常：${String(error?.message || error).slice(0, 160)}`)
      return null
    } finally {
      running = false
    }
  }
  const timer = setInterval(tick, intervalMs)
  timer.unref?.()
  return { stop: () => clearInterval(timer), tick }
}
