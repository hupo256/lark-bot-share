/**
 * 运行中插话（aven 11-26，借鉴 multica server/pkg/agent/claude_supplement.go）：claude 任务 / 分析跑的期间，这一串里有人改口、补充、
 * 给了要的东西，不等跑完再续会话复核（lib/lark-late-messages），在下一个工具调用前后就塞进当前会话，模型接着干。
 *
 * 做法（Claude Agent SDK 的控制协议，11-26 用 2.1.322 真跑探针核过：工具后塞、停下时塞、--resume 续的会话里塞都生效，会话 id 不变）：
 *   · 命令加 --input-format stream-json，提示改从 stdin 喂一帧 user；stdin 一直开着，控制请求的应答也走它；
 *   · 先发 initialize 注册 PreToolUse / PostToolUse / Stop 三个 hook 回调，应答回来再发提示；
 *   · 每个 hook 回调都由我们应答：主循环的（不是子 agent 的）回调问一次 steer.poll()，有话就塞——工具前后用 additionalContext，
 *     停下时用 decision=block（reason 就是补充，模型接着干）；没话回空，不改变它的行为；
 *   · 收到 result 关 stdin，进程照常退出。
 * 补充从来不是一条新的用户提问，只是附加上下文。poll 读本机消息镜像（同步、几毫秒），工具前后最多每 POLL_MIN_MS 问一次，停下时必问。
 * 停下时拦（block）最多 STOP_BLOCK_MAX 次，防止消息不停地来、一直不收尾。
 * initialize 被拒 / 超时：不注册 hook 也照样发提示跑完，只是这一轮没有插话（审计记一行）。
 */

export const STEER_HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'Stop']
const INIT_ID = 'lark-steer-initialize'
const callbackIdOf = (event) => `lark-steer-${event}`
const POLL_MIN_MS = Math.max(0, Number(process.env.LARK_STEER_POLL_MIN_MS ?? 5000))
const INIT_TIMEOUT_MS = 60_000
export const STOP_BLOCK_MAX = 3

// 插话要改命令：事件流模式的 claude 命令末尾是提示（lib/lark-ai-executor buildAiExecutorCommand），拿出来改从 stdin 喂。
export const steerCommandOf = (args) => ({ args: [...args.slice(0, -1), '--input-format', 'stream-json'], prompt: args.at(-1) })

const userFrame = (text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })

// hook 回调的应答：有补充按事件放，没有回空（不改变 claude 的行为）。纯函数。
export const hookResponseOf = (event, text) => {
  if (!text) return {}
  return event === 'Stop' ? { decision: 'block', reason: text } : { hookSpecificOutput: { hookEventName: event, additionalContext: text } }
}

// child：stdio 全是 pipe 的 claude 子进程；steer：{ poll(): { text, ... } | null, delivered(got) }；feed(text) 喂 stdout 原文，close() 退出时调。
export const attachClaudeSteer = ({ child, prompt, steer, audit = () => {}, now = Date.now, pollMinMs = POLL_MIN_MS, initTimeoutMs = INIT_TIMEOUT_MS }) => {
  let closed = false
  let promptSent = false
  let lastPollAt = -Infinity
  let stopBlocks = 0
  let buffer = ''
  child.stdin.on('error', () => {}) // 进程先退了（EPIPE）：退出由执行器的 exit 处理，这里不另报
  const write = (frame) => {
    if (closed || child.stdin.destroyed || child.stdin.writableEnded) return
    child.stdin.write(`${JSON.stringify(frame)}\n`)
  }
  const sendPrompt = () => {
    if (promptSent) return
    promptSent = true
    write(userFrame(prompt))
  }
  const initTimer = setTimeout(() => {
    if (promptSent) return
    audit('[steer] initialize 没应答，这一轮不插话，照常跑\n')
    sendPrompt()
  }, initTimeoutMs)
  initTimer.unref?.()
  write({ type: 'control_request', request_id: INIT_ID, request: { subtype: 'initialize', hooks: Object.fromEntries(STEER_HOOK_EVENTS.map((event) => [event, [{ hookCallbackIds: [callbackIdOf(event)] }]])) } })

  const pollOnce = (event) => {
    if (event !== 'Stop' && now() - lastPollAt < pollMinMs) return null
    if (event === 'Stop' && stopBlocks >= STOP_BLOCK_MAX) return null
    lastPollAt = now()
    let got = null
    try {
      got = steer.poll()
    } catch (error) {
      audit(`[steer] 读这一串失败（这次不插话）：${String(error?.message || error).slice(0, 160)}\n`)
      return null
    }
    if (!got?.text) return null
    if (event === 'Stop') stopBlocks += 1
    try {
      steer.delivered?.(got)
    } catch {
      // 记账失败不影响这次插话
    }
    audit(`[steer] ${event} 时塞进 ${got.messages?.length || 0} 条新消息\n`)
    return got.text
  }

  const onControlRequest = (message) => {
    const request = message.request || {}
    if (request.subtype !== 'hook_callback') {
      // 我们没开权限提问（不传 --permission-prompt-tool），别的控制请求不该来；来了回错误，别让它干等应答。
      write({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: `lark-bot 不处理 ${request.subtype}` } })
      return
    }
    const event = request.input?.hook_event_name
    // hook 注册会被子 agent 继承：只有主循环（不带 agent_id、不在某个工具调用里）收补充。
    const main = request.callback_id === callbackIdOf(event) && !request.input?.agent_id && !message.parent_tool_use_id
    const text = main && STEER_HOOK_EVENTS.includes(event) ? pollOnce(event) : null
    write({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: hookResponseOf(event, text) } })
  }

  const onLine = (line) => {
    // 事件流里绝大多数是增量事件：只解析控制帧和 result。
    if (!line.includes('"type":"control_') && !line.includes('"type":"result"')) return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message.type === 'control_response' && message.response?.request_id === INIT_ID) {
      if (message.response.subtype !== 'success') audit(`[steer] initialize 被拒（这一轮不插话，照常跑）：${String(message.response.error || '').slice(0, 160)}\n`)
      clearTimeout(initTimer)
      sendPrompt()
    } else if (message.type === 'control_request') {
      onControlRequest(message)
    } else if (message.type === 'result') {
      // 一次性进程：拿到结果就关 stdin，claude 照常退出。
      closed = true
      child.stdin.end()
    }
  }

  return {
    feed(text) {
      buffer += text
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) if (line.trim()) onLine(line)
    },
    close() {
      clearTimeout(initTimer)
      closed = true
    },
  }
}
