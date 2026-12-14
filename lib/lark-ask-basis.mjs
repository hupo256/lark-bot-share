/**
 * 回我们的问时带上这个问的依据（aven 12-05 PR-02653：oakley 说「产品只有全部和单选」，读回复的那一步手里没有 PRD，
 * 我们顺着回了「多选这条不算了」，和 PRD「产品，下拉多选」冲突；aven：分身就是 aven 本人，要自己判外界说的和 PRD 符不符）。
 *
 * 依据只取现成的、我们自己写的两处，不另整理：
 *   · 最近一份对接档 ~/.prd-cache/<需求号>/对接-<需求号>-<日期>.md（PTC api-evidence render 生成）：每条加粗的问题 + 「PRD：」「产品结论（…）：」两行；
 *   · ~/.prd-cache/<需求号>/archive/decisions.jsonl 里还有效的决定（没被后来的 supersedes 推翻的）。
 * 读不到 / 没有就返回 null（照旧只带问了什么）。截到 BASIS_MAX 字，只在有在等的问时带。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { prdCacheRoot } from './lark-paths.mjs'
import { safeProject } from './lark-project-id.mjs'

export const BASIS_MAX = 1200
// 决定只带最近几条（新的在前）：老决定多半已体现在对接档里，全带会把最近那条截掉
const DECISIONS_MAX = 3

/** 对接档正文 → 每条 { title, prd, decision }（纯函数）。 */
export const basisItemsOfDoc = (markdown) => {
  const items = []
  for (const line of String(markdown || '').split('\n')) {
    const title = /^\d+\.\s+\*\*(.+?)\*\*/.exec(line)
    if (title) { items.push({ title: title[1].trim(), prd: null, decision: null }); continue }
    const last = items[items.length - 1]
    if (!last) continue
    const prd = /^-\s*PRD：(.+)$/.exec(line)
    if (prd) last.prd = prd[1].trim()
    const decision = /^-\s*产品结论[（(]?([^）)]*)[）)]?：(.+)$/.exec(line)
    if (decision) last.decision = `${decision[1] ? `${decision[1].trim()}：` : ''}${decision[2].trim()}`
  }
  return items
}

/** decisions.jsonl 正文 → 还有效的最近几条决定 { key, text, by }，新的在前（纯函数）：被后来某条 supersedes 的去掉。 */
export const liveDecisionRowsOf = (jsonl) => {
  const rows = String(jsonl || '').split('\n').map((line) => { try { return JSON.parse(line) } catch { return null } }).filter((row) => row?.key && row?.text)
  const superseded = new Set(rows.flatMap((row) => [row.supersedes].flat().filter(Boolean)))
  return rows.filter((row) => !superseded.has(row.key)).slice(-DECISIONS_MAX).reverse().map((row) => ({ key: row.key, text: row.text, by: row.by || null }))
}

/** 同上，只要原文（带上谁定的）。 */
export const liveDecisionsOf = (jsonl) => liveDecisionRowsOf(jsonl).map((row) => `${row.by ? `${row.by}：` : ''}${row.text}`)

/** 依据块正文（纯函数）：没有任何依据返回 null。 */
export const renderAskBasis = ({ items = [], decisions = [] }) => {
  const lines = [
    ...items.filter((item) => item.prd || item.decision).map((item) => `- ${item.title}${item.prd ? `｜PRD：${item.prd}` : ''}${item.decision ? `｜已定：${item.decision}` : ''}`),
    ...items.filter((item) => !item.prd && !item.decision).map((item) => `- ${item.title}｜PRD 没写，是请对方查 / 确认的`),
    ...decisions.map((text) => `- 已定：${text}`),
  ]
  return lines.length ? lines.join('\n').slice(0, BASIS_MAX) : null
}

/**
 * 读消息时当场记口径（aven 12-05 PR-02653：Quinn 说「跟着筛选走」、aven 说「按 PRD」，原先要等每日归纳才进档案，期间分身用旧口径判断）：
 * 本条所在需求和它还有效的几条决定（带 key），给模型判本条是不是在定口径、推翻的是哪条（填 archiveDecision.supersedes）。
 */
export const readLiveDecisions = ({ project, root = prdCacheRoot } = {}) => {
  if (!project || safeProject(project) !== project || !root) return null
  const path = join(root, project, 'archive', 'decisions.jsonl')
  return { project, items: existsSync(path) ? liveDecisionRowsOf(readFileSync(path, 'utf8')) : [] }
}

/** 【本条所在需求】块（纯函数）：没有需求返回 null；还没记下的口径也照样给需求号（模型要据它填 project）。 */
export const renderLiveDecisionsBlock = (decisions) => {
  if (!decisions?.project) return null
  const items = decisions.items || []
  return `【本条所在需求】${decisions.project}\n已定的口径（新的在前，方括号里是 key）：${items.length ? `\n${items.map((row) => `- [${row.key}] ${row.by ? `${row.by}：` : ''}${row.text}`).join('\n')}` : '还没有记下的'}`
}

/** 读这个需求的依据（读盘）：→ 依据块正文或 null。 */
export const readAskBasis = ({ project, root = prdCacheRoot } = {}) => {
  if (!project || safeProject(project) !== project || !root) return null
  const dir = join(root, project)
  if (!existsSync(dir)) return null
  const docs = readdirSync(dir).filter((name) => name.startsWith(`对接-${project}-`) && name.endsWith('.md')).sort()
  const items = docs.length ? basisItemsOfDoc(readFileSync(join(dir, docs[docs.length - 1]), 'utf8')) : []
  const decisionsPath = join(dir, 'archive', 'decisions.jsonl')
  const decisions = existsSync(decisionsPath) ? liveDecisionsOf(readFileSync(decisionsPath, 'utf8')) : []
  return renderAskBasis({ items, decisions })
}
