/**
 * Lark 文档链接提取（纯函数）：从 lib/lark-doc.mjs 拆出来，网关闭包（QA 用例实跑指令，lib/lark-qa-run.mjs）也要用，
 * 而 lark-doc.mjs 带同步子进程、不能进网关闭包（__tests__/lark-gateway-purity）。lark-doc.mjs 照旧转出同名函数。
 * 正文按来源分段、链接能不能抓、本条引用的文档（11-30）也挪到这里：路由「哪些单走 PTC」（lib/lark-work-context isPtcTask）在网关闭包里要用。
 */

// 仅正文类文档：wiki / docx / docs / doc。刻意不含 /sheets/——PRD 内嵌的 <sheet> 是文档内引用而非正文
// URL，表格结构化抓取另议。host 段用 [^\s/]* 吃掉子域（如 your-tenant.sg.larksuite.com），收尾与 Figma
// 同口径：遇空白 / 方括号 / 圆括号 / 反斜杠 / 引号 / 尖括号即止——markdown 链接 [URL](URL) 与转义的 \]
// 不能被吞进地址（10-14 把 `URL](URL` 当一个链接去抓，读失败）。同时覆盖 larksuite.com 与 feishu.cn。
// 全角标点也截（11-16 QA 用例检查任务正文「…/wiki/OdQh…（160 条）。PRD」把「）。PRD」吞进链接，预取失败）：文档 token 只有字母数字。
export const LARK_DOC_URL_RE = /https?:\/\/[^\s/]*(?:larksuite\.com|feishu\.cn)\/(?:wiki|docx|docs|doc)\/[^\s()[\]\\"'`<>（）【】「」《》，。；：、！？]+/gi
// 任务正文里去重后的 Lark 文档链接。与 buildTaskPrompt 的引用判定同口径。纯函数。
// 末尾 URL 编码的括号（%5B %5D %28 %29）一并剥掉：Lark 渲染坏 markdown 链接时会把 ] 编码进地址。
export const extractLarkDocUrls = (text) => {
  const matches = String(text || '').match(LARK_DOC_URL_RE) || []
  return [...new Set(matches.map((u) => u.trim().replace(/(?:%5[BD]|%2[89])+$/i, '')))]
}

// 任务正文按来源分两份（10-22 Bug-4944：上下文里 bot 自己发过的云文档链接被截成半截，读不到就把整条任务停了，还去群里要）。
// primary = 本条 / 被引用消息 / 附件说明 / 负责人指示，这里引用的文档才是必读材料；
// context = 话题其它回复、群里之前的消息、默认锚点、「正在进行的事」，只是前文，里面的文档尽量读、读不到不拦。纯函数。
const CONTEXT_HEADER_RE = /^【(?:话题其它回复|群里这条之前的消息|可能接着 bot 上一句|复制了 bot 之前说的话)】|^【[^】\n]*正在进行的事/
export const splitTaskTextByOrigin = (text) => {
  const primary = []
  const context = []
  let inContext = false
  for (const line of String(text || '').split('\n')) {
    if (line.startsWith('【')) inContext = CONTEXT_HEADER_RE.test(line)
    ;(inContext ? context : primary).push(line)
  }
  return { primary: primary.join('\n'), context: context.join('\n') }
}

// 嵌在 wiki 里的多维表格（bug 表链接 wiki/…?table=…&view=…）不是文档，按文档读必失败；bug 内容已在任务正文里。纯函数。
export const isBitableUrl = (url) => /[?&]table=/.test(String(url || ''))

// Lark 文档 token 是 20 位以上的字母数字（docx / wiki 都是 27 位）；更短的是被截断的半截链接，抓了必失败，不去抓。纯函数。
export const isCompleteLarkDocUrl = (url) => /^[A-Za-z0-9]{20,}$/.test(String(url || '').split(/[?#]/)[0].split('/').filter(Boolean).pop() || '')

// 本条 / 被引用消息（不含群里之前的消息、话题其它回复）里链到的、能读的 Lark 文档链接（最多 3 个）。纯函数。
// 用处：需求号按文档标题补（lib/lark-intake-doc-project）、新需求有没有给 PRD（lib/lark-work-context isPtcTask）。
export const primaryDocUrlsOf = (text) =>
  extractLarkDocUrls(splitTaskTextByOrigin(text).primary).filter((url) => !isBitableUrl(url) && isCompleteLarkDocUrl(url)).slice(0, 3)
