/**
 * 消息正文渲染（进程内）：开放平台接口给的原始 body（JSON 字符串）→ 和 lark-cli 渲染的一样的正文（本地消息镜像存的就是这个形状）。
 * 用在补正文：本机缺正文 / 正文旧了的那几条，原来起一个 lark-cli mget 子进程渲染（约 1–2 秒），现在直接用列消息 / mget 已经拿到的 body
 * 在进程里渲染（aven 11-23，方案「热路径不起子进程」）。渲染不了的类型（卡片 interactive、合并转发、系统消息…）返回 null，调用方回落 lark-cli。
 *
 * 规则照 lark-cli 1.0.x 的输出逐条对过（11-23 用镜像里 957 条消息比，见 __tests__/lark-msg-render.test.mjs）：
 *   · text：「@_user_N」换成「@名字」，「@_all」换成 <at user_id="all"></at>；
 *   · post：有 content_v2 用它（bot 发的 md 段原样），没有用 content；段落之间换行；text 段按 style 加粗（**…**）/ 斜体 / 删除线 / 下划线；
 *     at → @名字（@_all → <at user_id="all"></at>）；a → [文字](链接)；img → ![Image](key)；emotion → :类型:；md → 原文；有标题时标题单独一行在前；
 *     整段去首尾空白；
 *   · image → [Image: key]；file → <file key="…" name="…"/>。
 */

const ALL = '<at user_id="all"></at>'
const nameOf = (mentions = []) => {
  const names = new Map((mentions || []).map((m) => [m?.key, m?.name]))
  return (key, fallback = '') => (key === '@_all' ? null : names.get(key) ?? fallback)
}

const STYLE_WRAP = [['bold', '**'], ['italic', '*'], ['lineThrough', '~~'], ['underline', '<u>', '</u>']]
const styled = (text, style = []) => {
  if (!text || !Array.isArray(style) || !style.length) return text || ''
  let out = text
  for (const [name, open, close = open] of STYLE_WRAP) if (style.includes(name)) out = `${open}${out}${close}`
  return out
}

const renderElement = (el, name) => {
  switch (el?.tag) {
    case 'text': return styled(el.text, el.style)
    case 'md': return el.text || ''
    case 'at': return el.user_id === '@_all' || el.user_id === 'all' ? ALL : `@${name(el.user_id, el.user_name || '')}`
    case 'a': return `[${el.text || el.href || ''}](${el.href || ''})`
    case 'img': return el.image_key ? `![Image](${el.image_key})` : ''
    case 'emotion': return el.emoji_type ? `:${el.emoji_type}:` : ''
    default: return undefined
  }
}

const renderPost = (body, name) => {
  const paragraphs = Array.isArray(body?.content_v2) ? body.content_v2 : Array.isArray(body?.content) ? body.content : null
  if (!paragraphs) return null
  const lines = []
  for (const paragraph of paragraphs) {
    const parts = []
    for (const el of Array.isArray(paragraph) ? paragraph : []) {
      const text = renderElement(el, name)
      if (text === undefined) return null // 认不得的元素（视频 / 代码块…）：整条交 lark-cli
      parts.push(text)
    }
    lines.push(parts.join(''))
  }
  const title = typeof body.title === 'string' && body.title.trim() ? body.title : null
  return [...(title ? [title] : []), ...lines].join('\n').trim() // lark-cli 整段去首尾空白
}

// item：开放平台列消息 / mget 的一条（msg_type、body.content、mentions）。渲染不了返回 null。
export const renderMessageBody = (item) => {
  let body
  try {
    body = JSON.parse(item?.body?.content ?? 'null')
  } catch {
    return null
  }
  if (!body || typeof body !== 'object') return null
  const name = nameOf(item.mentions)
  switch (item.msg_type) {
    case 'text': return typeof body.text === 'string' ? body.text.replace(/@_all\b/g, ALL).replace(/@_user_\d+/g, (key) => `@${name(key, key.slice(1))}`) : null
    case 'post': return renderPost(body, name)
    case 'image': return body.image_key ? `[Image: ${body.image_key}]` : null
    case 'file': return body.file_key ? `<file key="${body.file_key}" name="${body.file_name || ''}"/>` : null
    default: return null
  }
}
