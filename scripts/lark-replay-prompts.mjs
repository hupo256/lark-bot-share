#!/usr/bin/env node
/**
 * 提示词回放（docs/plan/upgrade-plan-context-layers-2026-11-01.md S7）：拿真实审计里的任务，用「基线版本」和「当前工作区」两版
 * buildTaskPrompt 各生成一遍，核三件事：
 *   1. 规则不丢：基线提示的每一行（去空白后）都还在当前版本的「系统层 + user」里（已知改写见 REWRITES）；
 *   2. 体积：基线整份 vs 当前系统层 / user / 续会话 user；
 *   3. 系统层跨任务逐字相同（能命中提示缓存的前提）：改码单的驾驶规则一种、只读单趟的口吻层（11-21，「对人说的话」+ 说话方式）一种，各自应为 1。
 * 当前版本带上本机的口吻（runtime/persona，lib/lark-voice loadExecutorVoice），和 worker 起会话时一样；没有 persona 文件就不带。
 *   node scripts/lark-replay-prompts.mjs --audits <审计目录> [--base <git ref，默认 HEAD>] [--verify] [--json]
 * 基线用 git worktree 临时检出（结束删除），只读审计，不写任何运行态文件。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url))).replace(/\/$/, '')
const argv = process.argv.slice(2)
const option = (name, fallback) => {
  const at = argv.indexOf(name)
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback
}
const auditsDir = option('--audits', join(root, 'runtime/lark-audits'))
const baseRef = option('--base', 'HEAD')
const verify = argv.includes('--verify') ? { localDev: ['pnpm', 'dev'], compareBase: 'https://pre.example.com' } : null

// 有意改写的行：基线原文 → 当前版本里对应的说法（正则匹配当前全文）。其余行必须原样在。
// 12-07 执行器提示整体重排（合并重复 / 单一状态表 / 删 G2·docs-tdd·边界文档）时 198 行逐条核过、去向记在
// docs/notes/executor-prompt-rewrite-2026-12-07.md；之前各次的改写条目基线已不含，随这次清空。往后小改照旧一条条加。
const REWRITES = [
  // 12-09 一事一份：验证分级 / 手装依赖 / 手跑 biome·tsc·vitest 的几行收成一句「worker 自己跑、依赖它装」（lib/lark-final-verification，判法同 PTC check.mjs）
  [/^### 验证（按最终 diff 的风险选一级/, /### 验证\s*改完不用自己跑整套检查/],
  [/^先看 `git diff --name-only` \/ `git diff`，只选一级/, /worker 自己跑/],
  [/^- L[123] /, /worker 自己跑（触达文件 Biome、改动相关的单测、新增类型报错/],
  [/^依赖：新 worktree 不预装/, /依赖也由它按需装[^]*不软链别的 worktree 的 node_modules/],
  [/^- done：做完了，风险分级要求的检查都过了/, /- done：做完了，自己跑过的检查都过了（整套检查 worker 收尾后跑）/],
  [/^同一检查只跑一次/, /不跑全仓 lint \/ type-check \/ test \/ build[^]*token \/ preset 有没有用 rg 或读源文件确认/],
  // 12-09 执行器读共用规则（feat/one-rule-1209）：路径改从 lark-paths 取；PRD 优先的覆盖句删掉，按 lark-outbound「接口对接」一节办；
  // 后端根因第 3 步改指向注入的 backend-root-cause 原文；编码规范复述删掉，L1 + 工程规则由 TRUSTED_RULE_CONTEXT 注入
  [/^- Acme 口径（细则 `~\/\.ai-rules\/rules\/acme-local\.md`/, /Acme 口径（细则 `[^`]*rules\/acme-local\.md`/],
  [/^接口和 PRD 对不上以 PRD 为准/, /接口对接 \/ 联调阻塞：.*lark-outbound\.md/],
  [/^3\. 根因在后端（字段本身错/, /3\. 根因在后端：照下面「后端根因」原文办.*<<<BACKEND_ROOT_CAUSE/],
  [/^### 编码规范（改代码前读|^1\. user 里的 TRUSTED_RULE_CONTEXT 是 Worker|^2\. 最常踩的：$|^- 不用 arbitrary value：|^- class 必须在所改工程的 token 来源里|^- 2 个以上入参（含回调）定义 `XxxProps`|^3\. 改完自审 `git diff`/, /<<<TRUSTED_RULE_CONTEXT|规则原文：(已在本会话的分析阶段给出|分析阶段给过的照旧沿用)/],
]
const norm = (line) => line.replace(/\s+/g, ' ').trim()

const listAudits = (dir) => readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory())
  .flatMap((d) => readdirSync(join(dir, d.name)).filter((n) => n.endsWith('.json')).map((n) => join(dir, d.name, n)))

const baseDir = mkdtempSync(join(tmpdir(), 'lark-replay-base-'))
execFileSync('git', ['worktree', 'add', '--detach', baseDir, baseRef], { cwd: root, stdio: 'pipe' })
try {
  const realBaseDir = realpathSync(baseDir)
  const oldPrompts = await import(join(baseDir, 'lib/lark-worker-prompts.mjs'))
  const newPrompts = await import(join(root, 'lib/lark-worker-prompts.mjs'))
  const { appEvidenceOf, buildFocusedRuleContext, stripAutoLoadedRules, userClaudeMdHasHardRules } = await import(join(root, 'lib/lark-rule-context.mjs'))
  // 和 worker 同一口径：本机 ~/.claude/CLAUDE.md 带着 L1 就由 claude 自己加载，提示里剔掉
  const globalAutoLoaded = userClaudeMdHasHardRules()
  const { existsSync } = await import('node:fs')
  const voice = (await import(join(root, 'lib/lark-voice.mjs'))).loadExecutorVoice?.() || null
  const rows = []
  const missing = new Map()
  const systems = { 驾驶规则: new Set(), 口吻层: new Set() }
  for (const path of listAudits(auditsDir)) {
    let audit
    try {
      audit = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      continue
    }
    if (!audit?.task?.text) continue
    const task = { id: audit.taskId || 't', project: audit.project, ...audit.task, attachments: audit.attachments || [] }
    const wc = audit.workContext || {}
    const ctx = { projectId: audit.project, projectName: audit.project, projectDocs: [], cwd: wc.cwd || '/repo', hotfixBranch: wc.hotfixBranch || null, baseRef: wc.baseRef || null, sourceBranch: wc.sourceBranch || null, sourceWorktree: wc.sourceWorktree || null }
    // 工程类型按开工时就有的结构证据判（正文 / 附件 / 任务字段里的路径），worktree 还在就读里面的仓库规范；不回看本单最后改了哪些文件
    const ruleContext = stripAutoLoadedRules(buildFocusedRuleContext({ taskText: task.text, hasImage: task.attachments.some((a) => a?.type === 'image'), appEvidence: appEvidenceOf({ text: task.text, task }), repoRoot: wc.cwd && existsSync(wc.cwd) ? wc.cwd : null }), { globalAutoLoaded })
    const analysis = audit.analysis?.status === 'ready' && Array.isArray(audit.analysis.requirements) ? { ...audit.analysis, applicableRules: audit.analysis.applicableRules || [] } : null
    const variants = [['首轮', { ruleContext, verify }], ...(analysis ? [['分析后', { ruleContext, analysis, verify }], ['续会话', { ruleContext, analysis, verify, followUp: true }]] : [])]
    for (const [variant, options] of variants) {
      // 基线从临时 worktree 加载，提示里 bot 自身路径（边界文档 / 读记录工具）指向那个目录：换回本仓路径再比
      const before = oldPrompts.buildTaskPrompt(ctx, task, 'claude', options).split(realBaseDir).join(root).split(baseDir).join(root)
      const parts = newPrompts.buildTaskPromptParts(ctx, task, 'claude', { ...options, voice })
      const after = norm([parts.system, parts.user].filter(Boolean).join('\n'))
      if (parts.system) systems[parts.system.includes('lark-bot 驾驶规则') ? '驾驶规则' : '口吻层'].add(parts.system)
      const lost = before.split('\n').map(norm).filter(Boolean).filter((line) => !after.includes(line))
        .filter((line) => !REWRITES.some(([from, to]) => from.test(line) && to.test(after)))
      for (const line of lost) missing.set(line, (missing.get(line) || 0) + 1)
      rows.push({ id: `${audit.taskId}-${audit.epoch ?? ''}`, variant, before: before.length, system: parts.system?.length || 0, user: parts.user.length, lost: lost.length })
    }
  }
  const sum = (key, filter = () => true) => rows.filter(filter).reduce((n, row) => n + row[key], 0)
  const avg = (key, filter) => {
    const picked = rows.filter(filter)
    return picked.length ? Math.round(sum(key, filter) / picked.length) : 0
  }
  const report = {
    audits: auditsDir,
    base: baseRef,
    prompts: rows.length,
    tasks: new Set(rows.map((r) => r.id)).size,
    linesLost: [...missing.entries()].map(([line, count]) => ({ count, line: line.slice(0, 160) })),
    distinctSystemLayers: Object.fromEntries(Object.entries(systems).map(([kind, set]) => [kind, set.size])),
    voice: Boolean(voice),
    avgChars: Object.fromEntries(['首轮', '分析后', '续会话'].map((v) => [v, { before: avg('before', (r) => r.variant === v), system: avg('system', (r) => r.variant === v), user: avg('user', (r) => r.variant === v) }])),
  }
  if (argv.includes('--json')) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(`回放 ${report.tasks} 条真实任务、${report.prompts} 份提示（基线 ${baseRef}${verify ? '，配页面工具' : ''}）`)
    console.log(`规则不丢：${report.linesLost.length ? `✖ ${report.linesLost.length} 行在新版里找不到` : '✓ 基线每一行都在新版（系统层 + user）里'}`)
    for (const item of report.linesLost.slice(0, 20)) console.log(`  ×${item.count} ${item.line}`)
    console.log(`系统层（${report.voice ? '带本机口吻' : '没有 persona 文件，不带口吻'}）：${Object.entries(report.distinctSystemLayers).map(([kind, n]) => `${kind} ${n} 种`).join('，')}（每种应 ≤ 1：跨任务逐字相同）`)
    for (const [variant, v] of Object.entries(report.avgChars)) if (v.before) console.log(`${variant}：基线整份 ${v.before} 字 → 系统层 ${v.system} + user ${v.user}（user 降 ${Math.round((1 - v.user / v.before) * 100)}%）`)
  }
  process.exitCode = report.linesLost.length || Object.values(report.distinctSystemLayers).some((n) => n > 1) ? 1 : 0
} finally {
  execFileSync('git', ['worktree', 'remove', '--force', baseDir], { cwd: root, stdio: 'pipe' })
  if (existsSync(baseDir)) rmSync(baseDir, { recursive: true, force: true })
}
