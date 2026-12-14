/**
 * 执行器提示里要逐字带的共用规则段（12-09 统一审查：bot 执行器跟 chat / PTC 读同一份，本仓不留改写版）。
 * 原件在 ~/.ai-rules，路径按共用清单 id 从 lib/lark-paths 取，标题就是清单里登记的契约：
 *   · backend-root-cause：coding-quality api-schema-mapper.md「后端根因不在前端补」——执行器系统层（lib/lark-worker-prompts）；
 *   · ptc-bug-selftest：PTC selftest.md「bug 单改完的自测」——修 bug 单的实施提示（lib/lark-self-test-prompt）。
 * 标题找不到 = 规则缺失：requireRuleSection 抛错，这一单停下报出来，不拿旧口径顶（同 lib/lark-judgment-rules、lib/lark-ship-run 解冲突规则）。
 * 每次用时现读（规则改了下一单就用新的）。
 */

import { readFileSync } from 'node:fs'

import { extractRuleSection } from './lark-outbound-rules.mjs'
import { BACKEND_ROOT_CAUSE_RULES, PTC_BUG_SELFTEST_RULES } from './lark-paths.mjs'

export const BACKEND_ROOT_CAUSE_HEADING = '## Backend-Root-Cause: Do Not Compensate In The Frontend'
export const PTC_BUG_SELFTEST_HEADING = '## bug 单改完的自测'

/** 抽一节原文：{ path, heading, text, gap }；读不到文件或标题不在时 text=null、gap 是一句能报给人的原因。read 可注入（单测）。 */
export const loadRuleSection = ({ path, heading, read = readFileSync }) => {
  let markdown = ''
  try {
    markdown = read(path, 'utf8')
  } catch {
    markdown = ''
  }
  const text = extractRuleSection(markdown, heading)
  return { path, heading, text, gap: text ? null : `读不到 ${path} 的「${heading}」` }
}

/** 抽不到就抛（执行器这一单停下，错误里写清缺哪个文件的哪一节）。 */
export const requireRuleSection = (options) => {
  const section = loadRuleSection(options)
  if (section.gap) throw new Error(`执行器规则缺失：${section.gap}`)
  return section.text
}

export const backendRootCauseText = ({ path = BACKEND_ROOT_CAUSE_RULES, read } = {}) => requireRuleSection({ path, heading: BACKEND_ROOT_CAUSE_HEADING, read })
export const bugSelfTestText = ({ path = PTC_BUG_SELFTEST_RULES, read } = {}) => requireRuleSection({ path, heading: PTC_BUG_SELFTEST_HEADING, read })
