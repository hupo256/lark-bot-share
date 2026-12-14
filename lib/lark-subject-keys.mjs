/**
 * 事项键（aven 12-09，docs/plan/plan-subject-waits-2026-12-09.md 2.2）：许了下文的事按「等的是哪件事」认，不按在哪个群。
 * 代码只认固定格式、只查存不存在，摆出候选（每个带来源），不定这件事等的是哪几个——由判的那一方（前台 / 分身判断）从候选里挑，
 * 写进工作单 owes.waitFor.subjects（同需求候选 lib/lark-project-candidates 的做法，四条不变式第 1 条：不解释人话）。
 *
 * 键的种类只在 SUBJECT_TYPES 一张表里：格式、精确还是宽。要加种类（MR 号、发版单号）只加一行。
 *   bug     BUG-8370                         精确
 *   i18n    文案 key（trade.order.cancel）    精确，只认 acme-web 语言包里真有的 key（lib/lark-i18n-keys）
 *   api     接口路径 /api/… 或 /v1/…          精确
 *   doc     飞书文档 / Figma 链接的 token      精确
 *   task    在等单 / 任务 id（sw- / wa- …）    精确，只在登记时由代码写（链：子单 → 父单），不从正文收
 *   project PR- / TR- / PM- 需求号            宽：只在这条冲着 aven 时才拿去认单（E4）
 * 纯函数（语言包查询由调用方注入）。
 */
import { ANY_ID, isBugId, matchBugIds, matchProjectIds, safeProject } from './lark-project-id.mjs'

export const SUBJECT_TYPES = Object.freeze({
  bug: { precise: true, label: 'bug' },
  i18n: { precise: true, label: '文案 key' },
  api: { precise: true, label: '接口' },
  doc: { precise: true, label: '文档' },
  task: { precise: true, label: '单' },
  project: { precise: false, label: '需求' },
})
export const MAX_SUBJECTS = 6

// 文案 key 候选里长得像编号开头的（PR-02374.x）不当文案 key
const ID_HEAD_RE = new RegExp(`^${ANY_ID}`, 'i')
// 接口路径：以 /api/ 或 /v<数字>/ 开头（可带一个前缀段，如 /futures/v1/…），至少两段；本机文件路径、带扩展名的不算。
const API_RE = /(?<![\w./:-])(\/(?:[a-z][\w-]*\/)?(?:api|v\d+)(?:\/[\w{}:.-]+)+)/gi
const LOCAL_PATH_RE = /^\/(?:Users|private|tmp|var|opt|home|etc|usr|Volumes)\//i
const LARK_DOC_RE = /https?:\/\/[\w.-]+\.(?:larksuite|feishu)\.(?:com|cn)\/(?:docx|docs|wiki|sheets|base|file|mindnotes|slides)\/([A-Za-z0-9]{10,})/g
const FIGMA_RE = /https?:\/\/(?:www\.)?figma\.com\/(?:design|file|proto|board)\/([A-Za-z0-9]{10,})/g
// 文案 key 的长相：字母开头、点或冒号分段、至少两段；只是候选，存在性由语言包定。
const I18N_RE = /(?<![\w./@-])([A-Za-z][\w-]*(?:[.:][A-Za-z0-9_-]+){1,6})(?![\w-]*\/)/g

const all = (re, text) => [...String(text || '').matchAll(re)]

/** 一个键的规范写法（大小写、去尾标点）；格式不对返回 null。 */
export const normalizeSubject = (raw) => {
  const parsed = typeof raw === 'string' ? (() => {
    const at = raw.indexOf(':')
    return at > 0 ? { type: raw.slice(0, at).trim(), key: raw.slice(at + 1).trim() } : null
  })() : raw
  const type = String(parsed?.type || '').trim()
  let key = String(parsed?.key || '').trim().replace(/[，。,.;；)）]+$/, '')
  if (!Object.hasOwn(SUBJECT_TYPES, type) || !key || key.length > 160) return null
  if (type === 'bug') {
    key = key.toUpperCase()
    if (!isBugId(key)) return null
  }
  if (type === 'project') {
    key = safeProject(key)
    if (!key) return null
  }
  if (type === 'api' && (!key.startsWith('/') || LOCAL_PATH_RE.test(key))) return null
  return { type, key }
}

export const subjectId = (subject) => (subject ? `${subject.type}:${subject.key}` : '')
export const isPreciseSubject = (subject) => Boolean(SUBJECT_TYPES[subject?.type]?.precise)

/**
 * 从几段文字里收事项键候选：texts = [{ text, from }]（from：text 本条 / quote 引用 / thread 话题 / file 附件名 / context 上下文）。
 * isI18nKey(key) → 语言包里有没有（没注入就不收文案 key）。返回 [{ type, key, from }]，同一个键只留第一个来源。
 */
export const subjectCandidatesOf = ({ texts = [], isI18nKey = null } = {}) => {
  const out = new Map()
  const add = (subject, from) => {
    const normalized = normalizeSubject(subject)
    if (normalized && !out.has(subjectId(normalized))) out.set(subjectId(normalized), { ...normalized, from })
  }
  for (const item of texts) {
    const text = String(item?.text || '')
    const from = item?.from || 'text'
    if (!text) continue
    for (const key of matchBugIds(text)) add({ type: 'bug', key }, from)
    for (const m of all(LARK_DOC_RE, text)) add({ type: 'doc', key: m[1] }, from)
    for (const m of all(FIGMA_RE, text)) add({ type: 'doc', key: `figma:${m[1]}` }, from)
    // 链接里的路径不当接口：先把链接去掉再找。
    const noUrls = text.replace(/https?:\/\/\S+/g, ' ')
    for (const m of all(API_RE, noUrls)) if (!/\.\w{1,5}$/.test(m[1])) add({ type: 'api', key: m[1].replace(/[)）,，。]+$/, '') }, from)
    for (const id of matchProjectIds(text)) add({ type: 'project', key: id }, from)
    if (typeof isI18nKey === 'function') {
      for (const m of all(I18N_RE, noUrls)) {
        const key = m[1].replace(/[.:]+$/, '')
        if (ID_HEAD_RE.test(key) || !isI18nKey(key)) continue
        add({ type: 'i18n', key }, from)
      }
    }
  }
  return [...out.values()]
}

/**
 * 模型挑的键 → 规范的键列表：只留候选里的（给了 candidates 才核；没给只核格式），去重，最多 MAX_SUBJECTS 个。
 * raw：[{ type, key }] 或 ['bug:BUG-8370', …]。
 */
export const pickSubjects = (raw, candidates = null) => {
  const allowed = Array.isArray(candidates) ? new Set(candidates.map((c) => subjectId(normalizeSubject(c)))) : null
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(raw) ? raw : []) {
    const subject = normalizeSubject(item)
    const id = subjectId(subject)
    if (!subject || seen.has(id) || (allowed && !allowed.has(id))) continue
    seen.add(id)
    out.push(subject)
    if (out.length >= MAX_SUBJECTS) break
  }
  return out
}

/** 候选给模型看的一行：「bug:BUG-8370（本条）、i18n:trade.x（引用）」。 */
const FROM_LABEL = { text: '本条', quote: '引用', thread: '话题', file: '附件', context: '上下文', ask: '登记的问' }
export const renderSubjectCandidates = (candidates = []) => candidates.map((c) => `${subjectId(c)}（${FROM_LABEL[c.from] || c.from || '本条'}）`).join('、')
