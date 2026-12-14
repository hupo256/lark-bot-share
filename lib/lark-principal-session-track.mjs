/**
 * 从 claude 事件流（stream-json）里认负责人私信会话做了什么（docs/plan/plan-principal-session-2026-12-10.md）：
 * 会话 id、花费 / 轮数 / 上下文长度、做成了哪些对外动作。动作只认工具调用记录 + 那条命令自己的返回，不听模型说做没做：
 *   · done：返回里有脚本自己的成功标记（lark-say「✓ 已发…：om_…」、lark-dm 的 ok=true、lark-chat 的 replied / delivered）；
 *   · uncertain：调了但没等到返回，或返回说「可能已经做成」（超时、断开、放进了后台）——当做过算，宁可不重做；
 *   · 明说没做成的（✗ / ok=false / failed / held / 权限拒绝）不算。
 * 退出码不作数：一条命令里接了两句时，后一句失败不代表前一句没发出去。
 */

const RUN_RE = /(?:^|[;&|\n(]\s*)(?:[A-Z_]+=\S+\s+)*node\s+["']?(?:[^\s"']*\/)?(lark-say|lark-dm|lark-chat)\.mjs["']?((?:"[^"]*"|'[^']*'|[^\n;&|"'])*)/g
const DM_ACTIONS = new Set(['release', 'drop', 'close', 'bug-status'])
const MAYBE_DONE_RE = /"code"\s*:\s*"unknown"|可能已经(?:送出|做成|发出)/
const DENIED_RE = /permission to use|has been denied|denied by|requested permissions/i
const head = (text, max = 60) => {
  const flat = String(text || '').replace(/<at [^>]*>([^<]*)<\/at>/g, '@$1').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}
const flagOf = (args, name) => args.match(new RegExp(`${name}\\s+(?:"([^"]+)"|'([^']+)'|(\\S+))`))?.slice(1).find(Boolean) || null

/** 一条 Bash 命令里的对外动作（纯函数）：[{ script, action, principal, file, chatId, target }]。只看命令行结构，查看类的（drafts / list / find …）不算。 */
export const actionsInCommand = (command) => [...String(command || '').matchAll(RUN_RE)].flatMap(([, script, args]) => {
  const words = args.trim().split(/\s+/)
  if (script === 'lark-say') {
    const file = flagOf(args, '--file') || flagOf(args, '--attach') || flagOf(args, '--image')
    return file ? [{ script, action: 'say', principal: /(?:^|\s)--principal(?:\s|$)/.test(args), file, chatId: flagOf(args, '--chat') }] : []
  }
  if (script === 'lark-dm') return DM_ACTIONS.has(words[0]) ? [{ script, action: words[0], target: words[1] || null }] : []
  return words[0] === 'send' ? [{ script, action: 'send', target: flagOf(args, '--session'), file: flagOf(args, '--file') }] : []
})

const jsonLines = (output) => String(output || '').split('\n').flatMap((line) => {
  try {
    const value = JSON.parse(line.trim())
    return value && typeof value === 'object' ? [value] : []
  } catch {
    return []
  }
})

const DM_WORDS = { release: '放行了草稿', drop: '结掉了草稿', close: '结了单', 'bug-status': '改了 bug 状态' }
const CHAT_WORDS = { say: '发了', send: '给本机的 chat 传了话' }
const wordsOf = (item, text) => {
  if (item.script === 'lark-dm') return `${DM_WORDS[item.action]}（${item.target || '?'}）`
  const what = item.principal ? '先私信你说了' : CHAT_WORDS[item.action]
  return text ? `${what}「${head(text)}」` : what
}

/**
 * 一次 Bash 调用做成了什么（纯函数）。output=null 是没等到返回。textOf(path) 取要发的那份草稿正文（会话自己写的 md），拿不到就不引原话。
 * 返回 [{ kind, what, messageId, outward, uncertain }]；outward=false 的只有私信 aven 自己（重说一遍不算发重）。
 */
export const actedOf = ({ command, output = null, textOf = () => null }) => {
  const items = actionsInCommand(command)
  if (!items.length) return []
  const text = String(output ?? '')
  const said = [...text.matchAll(/✓ 已发[^\n]*?：\s*(om_[\w-]+)?/g)].map((m) => m[1] || null)
  const replies = jsonLines(text)
  const dm = replies.filter((value) => typeof value.ok === 'boolean')
  const chat = replies.filter((value) => typeof value.status === 'string' && !('ok' in value))
  return items.flatMap((item) => {
    const base = { kind: `${item.script.slice(5)}:${item.action}`, what: wordsOf(item, item.file ? textOf(item.file) : null), messageId: null, outward: !item.principal }
    const maybe = [{ ...base, uncertain: true }]
    if (output === null) return maybe
    if (item.script === 'lark-say') {
      if (said.length) return [{ ...base, messageId: said.shift() }]
      return /✗|usage:/.test(text) || DENIED_RE.test(text) ? [] : maybe
    }
    const got = item.script === 'lark-dm' ? dm.shift() : chat.shift()
    const ok = got && (item.script === 'lark-dm' ? got.ok : ['replied', 'delivered'].includes(got.status))
    if (ok) return [{ ...base, what: item.script === 'lark-dm' && got.what ? [got.what, got.to && `给 ${got.to}`].filter(Boolean).join('，') : base.what, messageId: got.messageId || null }]
    if (MAYBE_DONE_RE.test(text)) return maybe
    return got || /usage:/.test(text) || DENIED_RE.test(text) ? [] : maybe
  })
}

const resultText = (content) => (Array.isArray(content) ? content.map((part) => part?.text || '').join('\n') : String(content ?? ''))
const contextOf = (usage) => (usage ? (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0) : null)
// 这一趟的花费：续会话时 total_cost_usd 是整段会话累计的（12-10 真跑：第二趟报 1.22、其中 0.70 是上一趟的），增量在 model_usage_since_last_result 里。
const runUsdOf = (event) => {
  const models = Object.values(event.model_usage_since_last_result || {})
  return models.length ? models.reduce((sum, item) => sum + (Number(item?.costUSD) || 0), 0) : Number(event.total_cost_usd) || 0
}
const USAGE_KEYS = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens']

/**
 * 边跑边认：feed(stdout 原文) 可多次、可跨重试。onSession(id) 每见到一个新会话 id 回调一次；onActed(item) 每做成一个动作回调一次——
 * 都当场落盘用（进程半路被作废 / 杀掉时，重跑要知道续哪段、做过什么）。
 */
export const createSessionTracker = ({ onSession = () => {}, onActed = () => {} } = {}) => {
  let buffer = ''
  const pending = new Map()
  const drafts = new Map()
  const acted = []
  const state = { sessionId: null, replies: 0, usd: 0, turns: 0, contextTokens: null, usage: Object.fromEntries(USAGE_KEYS.map((key) => [key, 0])), firstUsage: null }
  const add = (items) => {
    for (const item of items) {
      acted.push(item)
      onActed(item)
    }
  }
  const textOf = (path) => drafts.get(path) || [...drafts].find(([key]) => key.endsWith(`/${path}`))?.[1] || null
  const onEvent = (event) => {
    if (event.session_id && event.type === 'system' && event.subtype === 'init' && event.session_id !== state.sessionId) {
      state.sessionId = event.session_id
      onSession(event.session_id)
    }
    if (event.type === 'assistant') {
      state.replies += 1
      const usage = event.message?.usage
      if (!event.parent_tool_use_id && contextOf(usage)) {
        state.contextTokens = contextOf(usage)
        state.firstUsage ||= usage
      }
    }
    for (const part of Array.isArray(event.message?.content) ? event.message.content : []) {
      if (part?.type === 'tool_use' && part.name === 'Write' && part.input?.file_path) drafts.set(part.input.file_path, String(part.input.content || ''))
      if (part?.type === 'tool_use' && part.name === 'Bash' && actionsInCommand(part.input?.command).length) pending.set(part.id, part.input.command)
      if (part?.type === 'tool_result' && pending.has(part.tool_use_id)) {
        const command = pending.get(part.tool_use_id)
        pending.delete(part.tool_use_id)
        add(actedOf({ command, output: resultText(part.content), textOf }))
      }
    }
    if (event.type === 'result') {
      state.usd += runUsdOf(event)
      state.turns += Number(event.num_turns) || 0
      for (const key of USAGE_KEYS) state.usage[key] += Number(event.usage?.[key]) || 0
    }
  }
  return {
    feed: (text) => {
      buffer += text
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        // 半截消息（stream_event）占绝大多数行，不解析。不按行首认类型：result 行的 type 不在最前（12-10 真跑，花费全记成 0）。
        if (!line.startsWith('{') || line.includes('"type":"stream_event"')) continue
        let event = null
        try { event = JSON.parse(line) } catch { continue }
        onEvent(event)
      }
    },
    // 收尾：还没等到返回的动作按「可能做成了」算。
    finish: () => {
      for (const command of pending.values()) add(actedOf({ command, textOf }))
      pending.clear()
      return acted
    },
    acted,
    state,
  }
}
