/**
 * 资料包给模型看的排版（lib/lark-twin-pack 转出）：一条一行，带包内编号（m12，收进包时定、排序不变），模型用编号点名要回哪条。
 * 主消息流一块，每个话题一块（头上写根的第一行）。时间按本机时区到分钟。只是排版，不判断。
 */

const pad = (n) => String(n).padStart(2, '0')
const timeOf = (atMs) => {
  const d = new Date(atMs)
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const ROLE_LABEL = { aven: 'aven本人', twin: 'aven的分身（用他账号代发）', bot: '我们的机器人' }
const whoOf = (m) => ROLE_LABEL[m.sender?.role] || (m.sender?.role === 'otherBot' ? `${m.sender?.name || '?'}（别的机器人）` : m.sender?.name || '?')
const firstLine = (m, max = 40) => {
  if (m.state === 'recalled') return '（已撤回）'
  const line = String(m.text || '').split('\n').find((item) => item.trim())?.trim() || (m.attachments?.length ? '[图 / 文件]' : '')
  return line.length > max ? `${line.slice(0, max)}…` : line
}

export const refOf = (pack, id) => pack?.messages?.find((m) => m.id === id)?.ref || null
export const idOfRef = (pack, ref) => pack?.messages?.find((m) => m.ref === String(ref || '').trim())?.id || null

// 一条消息一行：`12-04 14:21 Norman → @aven: 你用什么模型？（回复 m3 oakley）[图×2]`。给了 pack 时被回复的那条写成包内编号 + 谁。
export const packLine = (m, { pack = null } = {}) => {
  const mentions = (m.mentions || []).map((item) => `@${item.aven ? 'aven' : item.name || '?'}`)
  const parent = m.replyTo ? pack?.messages?.find((item) => item.id === m.replyTo) : null
  const images = (m.attachments || []).filter((item) => item.kind === 'image').length
  const files = (m.attachments || []).filter((item) => item.kind === 'file').map((item) => `[文件：${item.name || '未命名'}]`)
  const marks = [
    m.replyTo ? `（回复 ${parent ? `${parent.ref || ''} ${whoOf(parent)}`.trim() : `…${String(m.replyTo).slice(-6)}`}）` : '',
    images ? `[图×${images}]` : '',
    ...files,
    m.state === 'recalled' ? '（已撤回）' : '',
    m.truncated ? '（截断）' : '',
  ].filter(Boolean).join('')
  return `${timeOf(m.atMs)} ${whoOf(m)}${mentions.length ? ` → ${mentions.join(' ')}` : ''}: ${m.text || ''}${marks}`
}

// 一批消息排成主流一块 + 每个话题一块；每行前面是包内编号（给了 pack 从包里取，消息自带的 ref 优先）。
export const renderPack = (messages = [], { pack = null } = {}) => {
  const lineOf = (m) => `${m.ref || refOf(pack, m.id) || '?'} ${packLine(m, { pack })}`
  const main = messages.filter((m) => m.in === 'main')
  const threads = [...new Set(messages.filter((m) => m.in !== 'main').map((m) => m.in))]
  const pool = pack?.messages || messages
  const blocks = main.length ? [['【主消息流】', ...main.map(lineOf)].join('\n')] : []
  for (const threadId of threads) {
    const root = pool.find((m) => m.rootOf === threadId)
    // 根认不出（上下文行、推送都不一定带）就不写，免得模型以为话题和包里别的消息无关。
    const rootText = root ? `（根：${root.ref ? `${root.ref} ` : ''}${firstLine(root)}）` : ''
    blocks.push([`【话题 ${String(threadId).slice(0, 12)}…${rootText}】`, ...messages.filter((m) => m.in === threadId).map(lineOf)].join('\n'))
  }
  return blocks.join('\n\n')
}
