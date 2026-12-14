/**
 * 一单里要回应的几件事（aven 12-07 PR-02679：gloria 16:00「去掉 pending」、16:01 补「右侧对齐」，两条并成一单，
 * 开工时只贴了个 OK，看不出补的那句接到没有；结论也只保证回主请求）。纯函数，零 IO。
 *
 *   · requestItemsOf(text)：原请求（正文第一段的首行）+ 每条【话题补充 HH:MM】的内容，按出现顺序；图片 / 附件标记剥掉，空的不算。
 *   · uncoveredItems({ items, text })：结论里一个字也没对上的那几件（按两字片段粗对，只当兜底提醒，不拦发）。
 */

const SUPPLEMENT_RE = /^【话题补充 [^】]*】\s*(.*)$/
const IMAGE_RE = /!?\[Image[^\]]*\]\([^)]*\)|\[Image:[^\]]*\]|（附件）|（发了 \d+ 张图）/g
const MENTION_NOTE_RE = /（同时 @ 了[^）]*）/g
const ITEM_MAX = 24

const clean = (line) => String(line || '').replace(IMAGE_RE, '').replace(MENTION_NOTE_RE, '').replace(/\s+/g, ' ').trim()
// 话题补充有时带发言人前缀（lib/lark-intake-retry：「gloria：右侧对齐」），去掉人名只留话
const dropSender = (line) => line.replace(/^[A-Za-z0-9_.\u4e00-\u9fa5]{1,16}[：:]\s*(?=\S)/, '')
const cut = (text) => (text.length > ITEM_MAX ? `${text.slice(0, ITEM_MAX)}…` : text)

/** 正文 → 要回应的几件事（原请求 + 每条话题补充）。 */
export const requestItemsOf = (text) => {
  const lines = String(text || '').split('\n')
  const head = clean(lines.find((line) => line.trim() && !line.startsWith('【')) || '')
  const supplements = lines.map((line) => SUPPLEMENT_RE.exec(line.trim())?.[1]).filter((v) => v != null).map((v) => dropSender(clean(v))).filter(Boolean)
  return [head, ...supplements].filter(Boolean).map(cut)
}

const bigrams = (text) => {
  const plain = String(text || '').toLowerCase().replace(/[\s，。、；：:,.;!?！？「」“”"'（）()…-]/g, '')
  const out = new Set()
  for (let i = 0; i < plain.length - 1; i++) out.add(plain.slice(i, i + 2))
  for (const word of String(text || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []) out.add(word)
  return out
}

/** 结论里对不上的那几件（一个两字片段 / 英文词都没出现）。 */
export const uncoveredItems = ({ items, text }) => {
  const said = String(text || '').toLowerCase()
  return items.filter((item) => ![...bigrams(item)].some((gram) => said.includes(gram)))
}
