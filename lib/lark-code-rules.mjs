/**
 * Lark Worker 的 changed-file 静态尺子：bot 改完代码后在任务 worktree 根跑一次 PTC 的 `scripts/code-rules.mjs --json`
 * （只有 ~/.ai-rules 那一份，bot 直接调它；与人类走 PTC 时 check.mjs 调的是同一把尺子，aven 11-13 去掉了本仓副本），
 * 命中记成一道检查 code-rules、记进检查账（lib/lark-check-ledger）：只记不拦、结论里带一句（12-09 D4 起原来能拦的 8 条规则单子也撤了，
 * lib/lark-check-policy）。拦不拦只看检查表，这里和 task-runner 都不自己判。
 * 扫描器契约：`{ ok, changedFiles, findings:[{level|severity:'error'|'warn'|'note', ruleId, file, line, message}], baseResolved }`
 * （级别字段先认 level、再认 severity；认不出的级别按 note），退出码 0 无 error / 1 有 error（stdout 仍是完整 JSON）/ 2 工具自身失败；
 * 豁免只有行内或上一行 `code-rules-ignore <RULE-ID>: <理由>` 注释一种。
 * 只算文件落在 bot 本次实测改动清单里的命中（codeRuleHitsInDiff 求交，文件级归因）：分支旧提交、人类 WIP 的存量不归本次。
 * 扫描没跑成（ran:false）记 not-run。扫描详情不展示在普通群结果卡中。
 *
 * 拆仓前这里直接调 docs_tdd 引擎 `docs-tdd changed` 底下的 verify-code-rules.mjs 子检；该引擎已冻结，
 * 新扫描器零依赖、无编码会话与项目文档概念，所以不再传 `--project`。
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { checkNotesOf, withEnforce } from './lark-check-policy.mjs'
import { P2C_CODE_RULES_TOOL } from './lark-paths.mjs'
import { repoRoot } from './lark-worker-env.mjs'

// 扫描器是 PTC 的零依赖 code-rules.mjs（~/.ai-rules，唯一一份）。读不到时扫描降级为 ran:false（只记审计、不阻断）。
const SCAN_SCRIPT = P2C_CODE_RULES_TOOL

const LEVELS = new Set(['error', 'warn', 'note'])
// 级别归一：先认 level（A.4 契约）、再认旧的 severity；认不出的按 note（只记，不因为扫描器加了新档就拦）。
export const codeRuleLevelOf = (finding) => {
  const level = String(finding?.level ?? finding?.severity ?? '').toLowerCase()
  return LEVELS.has(level) ? level : 'note'
}
const MAX_FINDINGS = 200

// code-rules --json → 摘要（进审计）：各级计数（认不出的级别另计 other、按 note 处理）、点名的规则、逐条 { ruleId, file, line, level }。纯函数。
export const summarizeCodeRules = (payload) => {
  const raw = Array.isArray(payload?.findings) ? payload.findings : []
  const counts = { error: 0, warn: 0, note: 0, other: 0 }
  const ruleIds = []
  const findings = []
  for (const finding of raw) {
    const named = String(finding?.level ?? finding?.severity ?? '').toLowerCase()
    if (LEVELS.has(named)) counts[named] += 1
    else counts.other += 1
    const ruleId = String(finding?.ruleId || '').trim()
    if (ruleId && !ruleIds.includes(ruleId)) ruleIds.push(ruleId)
    if (findings.length < MAX_FINDINGS) findings.push({ ruleId, file: String(finding?.file || '').trim(), line: Number(finding?.line) || 0, level: codeRuleLevelOf(finding) })
  }
  return {
    ran: true,
    ok: counts.error === 0,
    changedFiles: Array.isArray(payload?.changedFiles) ? payload.changedFiles.length : 0,
    ...counts,
    ruleIds,
    findings,
    // base 解析不到（如临时仓库无 origin/online）时扫描器降级为只看工作区 + 暂存区 + untracked，审计里留痕
    ...(typeof payload?.baseResolved === 'boolean' ? { baseResolved: payload.baseResolved } : {}),
  }
}

// 文件级归因：只留文件落在 bot 本次实测改动清单里的命中（各级都留，分道由 codeRulesReceiptOf 按检查表定）。纯函数。
export const codeRuleHitsInDiff = ({ summary, changedFiles } = {}) => {
  if (!summary?.ran || !Array.isArray(summary.findings)) return []
  const touched = new Set(Array.isArray(changedFiles) ? changedFiles : [])
  return summary.findings.filter((finding) => finding.file && touched.has(finding.file))
}

const hitText = (hit) => `${hit.ruleId} ${hit.file}${hit.line ? `:${hit.line}` : ''}`

/**
 * 一次扫描 → 账上的一份回执（形状同终检回执，lib/lark-check-ledger ledgerRowsOf 直接吃）：一道检查 code-rules，
 * 带 status（passed / failed / not-run）、enforce（检查表）、rules（命中的规则 id）、hits；notes 是没过的那句（结论里带一句）。纯函数。
 */
export const codeRulesReceiptOf = ({ summary, changedFiles, diffHash = null, now = () => new Date() } = {}) => {
  const hits = codeRuleHitsInDiff({ summary, changedFiles })
  const rules = [...new Set(hits.map((hit) => hit.ruleId).filter(Boolean))]
  const reason = hits.length ? `本次改动命中 ${hits.length} 处：${hits.slice(0, 5).map(hitText).join('、')}${hits.length > 5 ? ' 等' : ''}` : ''
  const check = withEnforce(summary?.ran
    ? { id: 'code-rules', ok: !hits.length, status: hits.length ? 'failed' : 'passed', reason, rules, hits }
    : { id: 'code-rules', ok: true, status: 'not-run', reason: summary?.reason || '扫描没跑成', rules: [], hits: [] })
  return { generatedAt: now().toISOString(), fingerprint: { diffHash }, checks: [check], notes: checkNotesOf([check]) }
}

// 在任务 worktree 里实跑一次静态扫描。任何异常（脚本缺失、非法 JSON、超时）都收敛成 ran:false，
// 不抛、不改任务状态：扫描不可用只记审计和账（not-run）。
// base 不传时用扫描器默认 origin/online（与临时 worktree 的默认基线一致）；调用方多传的 projectId 等字段直接忽略。
export const runCodeRulesScan = ({ cwd, base, scanScript = SCAN_SCRIPT } = {}) => {
  if (!existsSync(scanScript)) return { ran: false, reason: `代码规则扫描器未安装（缺 ${scanScript}）` }
  const args = [scanScript, '--json']
  if (base) args.push('--base', base)
  const result = spawnSync(process.execPath, args, {
    cwd: cwd || repoRoot,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 120_000,
  })
  if (result.error) return { ran: false, reason: `扫描进程启动失败：${result.error.message}` }
  // 退出码 1 = 有 error 级 finding，stdout 仍是完整 JSON，属正常结论，不当失败处理；
  // 退出码 2 = 工具自身失败（非 git 仓库等），stdout 为空，落到下面的解析失败分支记 ran:false。
  try {
    return summarizeCodeRules(JSON.parse(result.stdout || ''))
  } catch {
    const tail = (result.stderr || result.stdout || '').trim().split('\n').slice(-2).join(' / ')
    return { ran: false, reason: `扫描输出无法解析（exit ${result.status ?? '?'}）：${tail || '无输出'}` }
  }
}
