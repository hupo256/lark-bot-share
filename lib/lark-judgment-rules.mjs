/**
 * 判断标准原文（aven 12-08：bot 和 chat 用同一个判断标准，标准只维护一份；方案 docs/plan/plan-single-judgment-2026-12-08.md 第 4 节）。
 * 原件 ~/.ai-rules/rules/judgment.md（共用清单 judgment-s1…s5，契约是「### §N 核心」标题），本仓不留副本：
 * 前台、分身判断、执行器按节标题逐字抽原文拼进提示（12-06 实测只给路径执行器 0/12 去读，所以拼原文不给路径）。
 * 标题找不到 = 规则缺失：抽不到的那节返回 null，调用方停下报「规则缺失」，不拿旧口径顶（同 lib/lark-outbound-rules）。
 * 每次用时现读（规则改了下一条就用新的，系统层缓存跟着换一次）。
 */

import { readFileSync } from 'node:fs'

import { JUDGMENT_RULES } from './lark-paths.mjs'
import { extractRuleSection } from './lark-outbound-rules.mjs'

export const JUDGMENT_SECTIONS = Object.freeze({ 1: '谁来接', 2: '归哪个需求', 3: '在哪做', 4: '做不做、做什么', 5: '什么时候做' })
export const judgmentCoreHeading = (n) => `### §${n} 核心`
export const judgmentDetailHeading = (n) => `### §${n} 细节`

const readMarkdown = ({ path = JUDGMENT_RULES, read = readFileSync } = {}) => {
  try {
    return read(path, 'utf8')
  } catch {
    return ''
  }
}

/** 抽某几节（核心，detail=true 再带细节）。返回 { text, missing }：text 是拼好的原文（每节带「§N 标题」小标），missing 是抽不到核心的节号。纯函数（markdown 注入）。 */
export const judgmentTextOf = (markdown, { sections = [1, 2, 3, 4, 5], detail = [] } = {}) => {
  const missing = []
  const parts = sections.map((n) => {
    const core = extractRuleSection(markdown, judgmentCoreHeading(n))
    if (!core) {
      missing.push(n)
      return ''
    }
    const more = detail.includes(n) ? extractRuleSection(markdown, judgmentDetailHeading(n)) : null
    return `§${n} ${JUDGMENT_SECTIONS[n]}\n${core}${more ? `\n${more}` : ''}`
  }).filter(Boolean)
  return { text: parts.join('\n\n'), missing }
}

/** 现读规则文件后抽原文；带上路径，规则缺失时调用方好报。 */
export const loadJudgmentText = ({ sections, detail, path = JUDGMENT_RULES, read } = {}) => ({ path, ...judgmentTextOf(readMarkdown({ path, read }), { sections, detail }) })

/** 规则缺失的说法（missing 为空返回 null）。 */
export const judgmentRuleGap = ({ path, missing }) => (missing?.length ? `读不到 ${path} 的${missing.map((n) => `「${judgmentCoreHeading(n)}」`).join('、')}` : null)
