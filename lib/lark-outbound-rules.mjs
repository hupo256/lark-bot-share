/**
 * 往飞书发消息的形式只有一份：~/.ai-rules/rules/lark-outbound.md（人、PTC、bot 共用；aven 11-14，docs/plan/plan-hardening-2026-11-14.md 5.3 ④）。
 * 回不回、回什么（§6）也只有那一份（12-09 收口）：前台 / 分身 / 执行器 / 口吻改写按「### §6 核心」「### §6 细节」逐字抽原文拼进提示（loadReplyRules），
 * 本仓提示文件只留字段定义和机制，不再手抄回话口径（以前 SAY_RULES、分身判断规则、执行器 say 规则各抄一份，抄着抄着就打架）。
 * 标题或话术行找不到（或写法变了拆不出来）就是「规则缺失」：调用方停下、私信负责人，不拿旧口径硬发
 *（与解冲突规则 lib/lark-ship extractMergeConflictRules 同一机制）。规则文件每次用时现读，改了不用重启。
 */

import { readFileSync } from 'node:fs'

import { LARK_OUTBOUND_RULES } from './lark-paths.mjs'

// 节标题（逐字，对应规则文件里的二级标题）。改这里要和规则文件一起改。
export const OUTBOUND_HEADINGS = Object.freeze({
  apiDoc: '## 接口对接：md 对 md',
  apiBlocker: '## 接口联调阻塞：截图 + 话题',
  // 系统层指针用（lark-worker-prompts DIRECT_ASK_POINTER），不抽固定话术：bot 照 followUps 发，话术由 AI 按这一节写。
  directAsk: '## 等后端 / 等拍板：直接问到人',
})
// 提示词里指给 AI 的节名（不带 #）。
export const headingTitle = (heading) => String(heading).replace(/^#+\s*/, '')

// 一节的原文：标题行逐字匹配，到下一个标题为止（去掉 HTML 注释）；找不到返回 null。
export const extractRuleSection = (markdown, heading) => {
  const lines = String(markdown || '').split('\n')
  const start = lines.findIndex((line) => line.trim() === heading)
  if (start < 0) return null
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^#{1,6}\s/.test(line))
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').replace(/<!--[\s\S]*?-->/g, '').trim() || null
}

// 规则原文里 bot 要用的两节在不在（纯函数）。两节都没有固定话术（aven 11-27：发群的话要讲人话、不套模板，由 AI 按这一节的写法写），
// 只核这一节还在——提示词指给 AI 读的就是它；标题被改 / 被删就是「规则缺失」。
export const outboundPhrasesOf = (markdown, path = LARK_OUTBOUND_RULES) => ({
  path,
  apiDocSection: Boolean(extractRuleSection(markdown, OUTBOUND_HEADINGS.apiDoc)),
  apiBlockerSection: Boolean(extractRuleSection(markdown, OUTBOUND_HEADINGS.apiBlocker)),
})

// 现读规则文件（读不到按空文件算：那一节不在、话术是 null）。
export const loadOutboundPhrases = ({ path = LARK_OUTBOUND_RULES, read = readFileSync } = {}) => {
  let markdown = ''
  try {
    markdown = read(path, 'utf8')
  } catch {
    markdown = ''
  }
  return outboundPhrasesOf(markdown, path)
}

// 这一轮要用到的话术缺哪节：返回「读不到 <路径> 的「<标题>」固定话术」，不缺返回 null。
export const outboundRuleGap = (phrases, { apiDoc = false, apiBlocker = false } = {}) => {
  const lost = [
    apiDoc && !phrases?.apiDocSection && `「${OUTBOUND_HEADINGS.apiDoc}」这一节`,
    apiBlocker && !phrases?.apiBlockerSection && `「${OUTBOUND_HEADINGS.apiBlocker}」这一节`,
  ].filter(Boolean)
  return lost.length ? `读不到 ${phrases?.path || LARK_OUTBOUND_RULES} 的${lost.join('、')}` : null
}

// ── 回不回、回什么（§6）：唯一一份在规则文件，按标题逐字抽（共用清单 lark-outbound-s6 / -s6-detail / -s6-onbehalf，契约是这三个标题）──
// core 每趟都拼（前台、分身、执行器、口吻改写）；detail 拼进要写回话的前台 / 分身；onBehalf 只在分身替 aven 接的单上拼（同判断标准「核心 + 场景细节」的分法）。
export const REPLY_HEADINGS = Object.freeze({ core: '### §6 核心', detail: '### §6 细节', onBehalf: '### §6 代答' })
export const REPLY_RULES_HEAD = '【回话规则】（和别处说法不同以这里为准）'
export const REPLY_ON_BEHALF_HEAD = '【回话规则·代答】'

/** 抽回话规则的几段（parts 取 core / detail / onBehalf）。返回 { text, missing }：missing 是抽不到的标题。纯函数（markdown 注入）。 */
export const replyRulesOf = (markdown, { parts = ['core'] } = {}) => {
  const missing = []
  const text = parts.map((part) => {
    const body = extractRuleSection(markdown, REPLY_HEADINGS[part])
    if (!body) missing.push(REPLY_HEADINGS[part])
    return body
  }).filter(Boolean).join('\n')
  return { text, missing }
}

/** 现读规则文件后抽原文；带上路径，规则缺失时调用方好报。每次用时现读：规则改了下一条就用新的。 */
export const loadReplyRules = ({ parts = ['core'], path = LARK_OUTBOUND_RULES, read = readFileSync } = {}) => {
  let markdown = ''
  try {
    markdown = read(path, 'utf8')
  } catch {
    markdown = ''
  }
  return { path, ...replyRulesOf(markdown, { parts }) }
}

/** 规则缺失的说法（missing 为空返回 null）。 */
export const replyRuleGap = ({ path, missing }) => (missing?.length ? `读不到 ${path || LARK_OUTBOUND_RULES} 的${missing.map((heading) => `「${heading}」`).join('、')}` : null)

/** 提示里那一块：rules 没传就现读；规则缺失直接抛（调用方这一趟失败、不出声，不拿旧口径顶——同判断标准）。 */
export const replyRulesBlock = ({ parts = ['core'], rules, head = REPLY_RULES_HEAD } = {}) => {
  const loaded = rules || loadReplyRules({ parts })
  const gap = replyRuleGap(loaded)
  if (gap || !loaded.text) throw new Error(`回话规则缺失：${gap || `${loaded.path || LARK_OUTBOUND_RULES} 是空的`}`)
  return `${head}\n${loaded.text}`
}
