/**
 * 执行器事件流落审计日志（从 lib/lark-ai-executor.mjs 拆出，体量预算，12-10）：按行攒、去掉图片 base64 和加密内容、截短超长单行。
 * Pi 的 user/agent_end 事件可能内嵌图片 base64；保留事件与工具轨迹，但不把图片正文重复灌入审计日志。
 * agent_end 会重复整个会话；工具读文件也可能产生超长单行。审计只需定位最后事件，不复制整份上下文。
 */

const sanitize = (line) => {
  const redacted = line.replace(
    /"(data|encrypted_content|thinkingSignature)":"(?:\\.|[^"\\])*"/g,
    '"$1":"[omitted]"',
  )
  return redacted.length > 20000
    ? `${redacted.slice(0, 16000)}...[event truncated ${redacted.length - 18000} chars]...${redacted.slice(-2000)}`
    : redacted
}

/** 一次子进程一个：返回 (text, { flush })；攒不满一行的留到下一段，flush 时一并写出。write 收到的每段都是整行。 */
export const createEventAudit = (write, { enabled = true } = {}) => {
  let buffer = ''
  return (text, { flush = false } = {}) => {
    if (!enabled) return
    buffer += text
    const parts = buffer.split('\n')
    buffer = flush ? '' : (parts.pop() || '')
    if (flush && buffer) parts.push(buffer)
    for (const line of parts) write(`${sanitize(line)}\n`)
  }
}
