/**
 * 修改范围契约的卡片段落与阻断文案（从 lark-scope-contract 拆出，12-10 体量预算）。纯函数；核对本身在 lib/lark-scope-contract.mjs。
 */

import { WORK_KIND_LABELS } from './lark-work-policy.mjs'
import { taskLine } from './lark-worker-results.mjs'
import { normalizeScope } from './lark-scope-normalize.mjs'

export const MAX_LIST_ITEMS = 8
const MAX_REASON_CHARS = 60
export const clip = (text, max = MAX_REASON_CHARS) => (text.length > max ? `${text.slice(0, max)}…` : text)

// 列表超过 8 项截断，末行注明「另 N 项」，控制卡片长度。
const listLines = (items, render) => {
  const lines = items.slice(0, MAX_LIST_ITEMS).map((item) => `  - ${render(item)}`)
  if (items.length > MAX_LIST_ITEMS) lines.push(`  - …另 ${items.length - MAX_LIST_ITEMS} 项`)
  return lines
}
const withReason = (path, reason) => (reason ? `${path}：${clip(reason)}` : path)
export const kindLabel = (workKind) => WORK_KIND_LABELS[workKind] || workKind || '本类任务'

/**
 * 卡片用的范围契约段落（纯文本）：契约目标、同因搜索词、纳入 / 排除的兄弟位置（附理由），
 * 以及核对结果（自动放行、实测越界、禁区、超行数、集合型缺清单、疑似漏改）。check 可省略
 * （只展示契约本身）。纯函数便于单测。
 */
export const formatScopeSection = ({ scope, check = null } = {}) => {
  const normalized = normalizeScope(scope)
  const lines = []
  if (normalized.missing) {
    lines.push(`修改范围契约：未给出（${normalized.reason}）`)
  } else {
    const { targets, siblings } = normalized
    lines.push('修改范围契约：')
    lines.push(`· 契约目标（${targets.length}）：${targets.length ? '' : '无'}`)
    lines.push(...listLines(targets, (target) => withReason(
      target.symbols.length ? `${target.path}〔${clip(target.symbols.join('、'), 40)}〕` : target.path,
      target.reason,
    )))
    lines.push(`· 同因搜索词：${siblings.searchQueries.length ? clip(siblings.searchQueries.map((query) => `\`${query}\``).join('、'), 160) : '未给出'}`)
    const included = siblings.items.filter((item) => item.include)
    const excluded = siblings.items.filter((item) => !item.include)
    if (!siblings.items.length) lines.push('· 兄弟位置：未给出')
    if (included.length) {
      lines.push(`· 纳入的兄弟位置（${included.length}）：`)
      lines.push(...listLines(included, (item) => withReason(item.path, item.reason)))
    }
    if (excluded.length) {
      lines.push(`· 排除的兄弟位置（${excluded.length}）：`)
      lines.push(...listLines(excluded, (item) => withReason(item.path, item.reason)))
    }
  }
  if (!check) return lines.join('\n')

  if (check.autoAllowed?.length) {
    lines.push(`· 自动放行（${check.autoAllowed.length}）：`)
    lines.push(...listLines(check.autoAllowed, (item) => withReason(item.path, item.reason)))
  }
  if (check.approved?.length) {
    lines.push(`· 人工确认扩大范围（${check.approved.length}）：`)
    lines.push(...listLines(check.approved, (path) => path))
  }
  if (check.outOfScope?.length) {
    lines.push(`· 实测越界（${check.outOfScope.length}）：`)
    lines.push(...listLines(check.outOfScope, (path) => path))
  }
  if (check.forbiddenTouched?.length) {
    lines.push(`· 禁区改动（${check.forbiddenTouched.length}，须人工确认）：`)
    lines.push(...listLines(check.forbiddenTouched, (item) => withReason(item.path, item.reason)))
  }
  if (check.overBudget) {
    lines.push(`· 改动行数：${check.overBudget.actual} 行，超出${kindLabel(check.workKind)}参考规模 ${check.overBudget.limit} 行（不拦，请重点复核）`)
  }
  if (check.siblingsRequired) {
    lines.push(`· 集合型任务（命中「${check.setOperationCue}」）但未给出同因搜索的兄弟位置清单`)
  }
  if (check.missingIncludedSiblings?.length) {
    lines.push(`· 声明纳入但实测未改（${check.missingIncludedSiblings.length}，疑似漏改，请复核）：`)
    lines.push(...listLines(check.missingIncludedSiblings, (path) => path))
  }
  return lines.join('\n')
}

// 不通过项逐条成句，供阻断文案复用。
export const describeViolations = (check) => {
  const items = []
  if (check.missingScope) items.push(`分析阶段没有给出可用的修改范围（${check.missingScopeReason || 'scope 缺失'}），改动无从核对`)
  if (check.outOfScope?.length) {
    const shown = check.outOfScope.slice(0, MAX_LIST_ITEMS).join('、')
    const more = check.outOfScope.length > MAX_LIST_ITEMS ? ` 等 ${check.outOfScope.length} 个` : ''
    items.push(`改了契约外的文件：${shown}${more}`)
  }
  if (check.forbiddenTouched?.length) {
    items.push(`改了禁区文件（即使已声明也须人工确认）：${check.forbiddenTouched.map((item) => `${item.path}（${item.reason}）`).join('、')}`)
  }
  if (check.siblingsRequired) {
    items.push(`这是集合型任务（命中「${check.setOperationCue}」），但分析阶段没有给出同因搜索的兄弟位置清单，无法确认是否漏改`)
  }
  return items
}

/**
 * 范围契约拦下（碰了禁区）→ 降级人工复核的结果文案：先给结论，再逐条列事实与出口。
 * 出口复用控制通道的「续跑」：任务以 waiting_confirmation 挂起，人回复本卡片即续跑原任务（复用原分支 / 现场）；
 * 回复含「确认扩大范围」话术时，gateway 把上面的越界 / 禁区文件（及回复里点名的文件）记入 task.scopeApprovals，
 * 重跑的分析阶段与收尾核对都把它们并入允许集合（见 resolveScopeApproval / applyScopeApprovals）。
 */
export const buildScopeBlockedResult = (task, check) => {
  const violations = describeViolations(check || {})
  const resumeHint = task?.id ? `；若关联失败，发送 \`继续任务 ${task.id} 确认扩大范围\`` : ''
  return [
    '需人工复核：改动碰了禁区文件（依赖 / 构建 / 提交钩子配置），未提交。',
    `1. 任务：${taskLine(task?.summary || task?.text || '', '群内反馈的问题')}；`,
    `2. 不通过项：\n${violations.map((item) => `   - ${item}`).join('\n') || '   - （无明细）'}`,
    '3. 改动保留在任务工作区，未提交、未回滚；',
    `4. 处理方式：
   - 确属本次范围 → 回复本卡片「确认扩大范围」（可附上还要一并放行的文件路径），Bot 会把上面列出的文件并入修改范围后续跑原任务${resumeHint}；
   - 不该改 → 回复本卡片说明正确范围（如「不要改 X，只改 Y」），Bot 按补充说明续跑并撤回契约外改动；
   - 不再需要 → 回复「取消任务」。`,
  ].join('\n')
}
