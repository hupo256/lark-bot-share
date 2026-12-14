/**
 * 涉及别的端的 bug（「涉及端口」除了 Web 还有 BE / App / H5…，aven 11-25）：
 *   · Web 改完、部署后：状态先不动，在记录评论里写明「Web 端已改完并部署到 <环境>」；
 *   · 备注 / 评论里能看出别的端都已经改完（Web 是最后一个）：顺手把状态改掉（已推版）。
 * 「别的端改完」只认人写的明确说法（「后端已部署」「App 已修复」这类：端名 + 已 / 已经 + 修复 / 改好 / 上线 / 部署 …），
 * bot 自己写的备注段和评论不算；每个别的端都要有一句才算都改完。拿不准就不改状态（宁可让人手动改，也不替人改错）。
 */

import { ROLES } from './lark-people-directory.mjs'

// 端名 → 人会怎么叫它：从名录的角色词表派生（lib/lark-people-directory ROLES，一份），比对不分大小写。没对应角色的端按端名本身认。
const PORT_ALIASES = Object.fromEntries(Object.entries(ROLES).filter(([, def]) => def.port).map(([role, def]) => [def.port.toLowerCase(), [def.port, role, ...def.aliases]]))
const DONE = '已(?:经)?\\s*(?:修复|修好|改好|改完|处理好|处理完|上线|部署|发版|发布|提测|完成|发到|发了)'
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const isWebPort = (port) => /^web$/i.test(String(port || '').trim())
// 前端的端（Web / 后台前端，都是我们改的）：「别的端」不算它们；转交时前端还要跟进，沿用记录里已有的那个，没有就 Web（lib/lark-bug-reassign）。
export const isFrontPort = (port) => isWebPort(port) || /^后台前端$/.test(String(port || '').trim())
export const frontPortOf = (ports = []) => ports.map((p) => String(p || '').trim()).find(isFrontPort) || 'Web'

// 纯函数：除前端的端（Web / 后台前端）以外的端。11-26 BUG-8366：「BE、后台前端」的单原来把后台前端也当别的端，永远等不到它改完的证据、状态不改。
export const otherPortsOf = (ports = []) => [...new Set(ports.map((p) => String(p || '').trim()).filter((p) => p && !isFrontPort(p)))]

// 纯函数：备注里人写的段（去掉「【mm-dd aven.bot …】」开头的 bot 段，到下一个【… 为止）。
export const humanRemarkTexts = (remark = '') => String(remark || '')
  .split(/\n(?=【)/)
  .map((seg) => seg.trim())
  .filter((seg) => seg && !/^【[^】]*aven\.bot/.test(seg))

// 纯函数：bot 自己发的评论（复验 / Web 已改完）不算证据。
export const isBotComment = (text = '') => /已修复并部署到 .+核对过了|Web 端已改完并部署到/.test(String(text))

// 纯函数：这个端有没有人说过改完了 → 命中的那句（截 80 字）或 null。
export const portDoneEvidence = ({ port, texts = [] }) => {
  const aliases = PORT_ALIASES[String(port).toLowerCase()] || [String(port)]
  // 英文别名（be / app / server）前后不能紧挨字母：「maybe」「application」不算。
  const alt = aliases.map((alias) => (/^[A-Za-z ]+$/.test(alias) ? `(?<![A-Za-z])${escape(alias)}(?![A-Za-z])` : escape(alias)))
  const re = new RegExp(`(?:${alt.join('|')})[^。；;！!？?\\n]{0,15}?${DONE}`, 'i')
  for (const text of texts) {
    const m = String(text || '').match(re)
    if (m) return m[0].slice(0, 80)
  }
  return null
}

/**
 * 纯函数：别的端是不是都改完了。
 * → { others: 别的端, allDone: 都有证据, evidence: [{ port, text }], missing: 没证据的端 }。没有别的端时 allDone=true、others=[]。
 */
export const otherPortsDone = ({ ports = [], remark = '', comments = [] }) => {
  const others = otherPortsOf(ports)
  const texts = [...humanRemarkTexts(remark), ...comments.map((c) => c?.text || '').filter((t) => !isBotComment(t))]
  const evidence = []
  const missing = []
  for (const port of others) {
    const text = portDoneEvidence({ port, texts })
    if (text) evidence.push({ port, text })
    else missing.push(port)
  }
  return { others, allDone: missing.length === 0, evidence, missing }
}

// 纯函数：Web 改完部署、别的端还没都改完时的那条评论：@ 测试人员，cc 其余负责RD（aven 11-26 BUG-8382：「这里要加上 @QA cc @另外几端的责任人」）。
// testers / cc = [{ id }]（lib/lark-bug-comment webDoneAudience）；都没有就只留文字。
export const webDoneComment = ({ env, missing = [], testers = [], cc = [] }) => {
  const at = (people) => people.map((p) => ({ type: 'mention_user', mention_user: p.id }))
  const text = `Web 端已改完并部署到 ${env}${missing.length ? `，${missing.join('、')} 那边改完后再一起复验` : ''}`
  return [
    ...at(testers),
    { type: 'text', text: testers.length ? ` ${text}` : text },
    ...(cc.length ? [{ type: 'text', text: ' cc ' }, ...at(cc)] : []),
  ]
}
