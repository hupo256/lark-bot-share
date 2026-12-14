/**
 * markdown → 飞书 post 富文本（从 lib/lark-cli.mjs 拆出来，11-19：加表情码转换后 lark-cli 超了体量线）。
 * lark-cli 照旧转出 leadPostContent / headlinePostContent，调用方不用改。
 */

// 话题里收起的回复、话题群收起的话题只显示一行摘要，而摘要不取 post 的 md 段——整条都在 md 里（lark-cli --markdown 就是这样）
// 群里只剩一个「Aven.bot」、没有内容（aven 11-03 审批转发群真机对照：text 段 / 标题能显示；11-19 PR-02698 话题里 bot 连着三条都只剩名字）。
// 所以 markdown 一律自己拼 post：首个非空行转成原生元素（<at> → at、[文字](链接) / 裸链接 → a、**粗体** 保留加粗、`代码` 去反引号），
// 其余行照旧放 md 段，按 lark-cli --markdown 的规整（h1 → ####、h2~h6 → #####、连续空行并成一个）处理，展开后样子不变。
// headline：首行整行加粗（接口对接 / 联调阻塞的话题主题「@人 联调阻塞：…」aven 11-13、审批转发的标题）。
// 首行是代码块 / 表格、或正文带图片（--markdown 会自动上传图片）时不拼，退回 --markdown。
const LEAD_INLINE_RE = /(<at user_id="[^"]*">[^<]*<\/at>|\[[^\]]+\]\([^)\s]+\)|https?:\/\/[^\s<>()\u3000-\u303f\uff00-\uffef]+|\*\*[^*]+\*\*|`[^`]+`)/
const MD_IMAGE_RE = /!\[[^\]]*\]\([^)]+\)/
// 飞书表情码（aven 打字时的 [双手合十] [赞] …）：text 消息里客户端会渲染，post 的 text 段里只会原样显示方括号，得换成 emotion 元素
//（11-19 测试群实发核对过这几个 emoji_type 都合法；他 post 里最常用的 THANKS 136 次就是双手合十）。不认识的码原样留着。
export const LARK_EMOJI = Object.freeze({ 双手合十: 'THANKS', 赞: 'THUMBSUP', 捂脸: 'FACEPALM', 抱拳: 'SALUTE', 碰拳: 'FISTBUMP', 机智: 'WITTY', 泣不成声: 'SOB', 看: 'GLANCE' })
// Unicode 的点赞也换成飞书自带的「赞」（aven 11-26：「这个图标要用 lark 自己的图标」）：模型照范例写出 👍 时，首行里统一转成 emotion 元素。
export const UNICODE_LARK_EMOJI = Object.freeze({ '👍': 'THUMBSUP' })
const EMOJI_RE = new RegExp(`(\\[(?:${Object.keys(LARK_EMOJI).join('|')})\\]|${Object.keys(UNICODE_LARK_EMOJI).join('|')})`, 'u')
const withEmotions = (elements) => elements.flatMap((el) => (el.tag !== 'text' ? [el] : el.text.split(EMOJI_RE).filter((part) => part !== '').map((part) => {
  const code = part.match(/^\[(.+)\]$/)
  if (UNICODE_LARK_EMOJI[part]) return { tag: 'emotion', emoji_type: UNICODE_LARK_EMOJI[part] }
  return code && LARK_EMOJI[code[1]] ? { tag: 'emotion', emoji_type: LARK_EMOJI[code[1]] } : { ...el, text: part }
})))
// 正文没有 markdown 语法（标题 / 列表 / 引用 / 表格 / 代码块 / 粗体 / 链接写法）时，每行都拼成原生元素——表情才显示得出来，旧版手机也认（md 段是新元素，
// aven 12-02 Nora 手机端看不了分身的消息）；有就整段照旧进 md 段。
const MD_SYNTAX_RE = /^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||```)|\*\*|\[[^\]]+\]\(/m
const leadElements = (line, bold) => withEmotions(rawLeadElements(line, bold))
const rawLeadElements = (line, bold) => line.split(LEAD_INLINE_RE).filter((part) => part !== '').map((part) => {
  const at = part.match(/^<at user_id="([^"]*)">/)
  if (at) return { tag: 'at', user_id: at[1] }
  const link = part.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/)
  if (link) return { tag: 'a', text: link[1], href: link[2] }
  if (/^https?:\/\//.test(part)) return { tag: 'a', text: part, href: part }
  const strong = part.match(/^\*\*([^*]+)\*\*$/)
  const code = part.match(/^`([^`]+)`$/)
  return { tag: 'text', text: strong?.[1] ?? code?.[1] ?? part, style: bold || strong ? ['bold'] : [] }
})
const normalizeMdBody = (body) => {
  let fenced = false
  return body.split('\n').map((line) => {
    if (/^\s*```/.test(line)) fenced = !fenced
    const heading = !fenced && line.match(/^(#{1,6})\s+(.*)$/)
    return heading ? `${heading[1].length === 1 ? '####' : '#####'} ${heading[2]}` : line
  }).join('\n').replace(/\n{3,}/g, '\n\n')
}
export const leadPostContent = (markdown, { bold = false } = {}) => {
  const text = String(markdown || '')
  const lines = text.split('\n')
  const start = bold ? 0 : lines.findIndex((line) => line.trim() !== '')
  if (start < 0) return null
  const first = lines[start]
  if (!bold && (/^\s*(```|\|)/.test(first) || MD_IMAGE_RE.test(text))) return null
  const heading = first.match(/^#{1,6}\s+(.*)$/)
  const line = (heading ? heading[1] : first).replace(/^>\s?/, '').replace(/^[-*]\s+/, '• ')
  const head = leadElements(bold ? line.replace(/\*\*/g, '') : line, bold || Boolean(heading))
  const body = normalizeMdBody(lines.slice(start + 1).join('\n').trim())
  const plainBody = body && !MD_SYNTAX_RE.test(body)
  const bodyRows = !body ? [] : plainBody ? body.split('\n').map((row) => (row.trim() ? leadElements(row, false) : [{ tag: 'text', text: '' }])) : [[{ tag: 'md', text: body }]]
  const rows = [head.length ? head : [{ tag: 'text', text: '', style: ['bold'] }], ...bodyRows]
  return JSON.stringify({ zh_cn: { content: rows } })
}
export const headlinePostContent = (markdown) => leadPostContent(markdown, { bold: true })
