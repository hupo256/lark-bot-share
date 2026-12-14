/**
 * Lark Worker 的变更分级 + 规范闸层：改动分级（L1/L2）、AI 自报改动与真实 diff 的交叉校验、
 * done 结果可信度评估，以及无人值守规范闸（扫 diff 新增行的失效裸色类 / arbitrary value 等并定向纠正，残留按检查表出回执）。
 * 判定部分为纯函数便于单测；enforceCodeQuality 触碰 git 与 AI executor。
 */

import { checkNotesOf, isBlocking, qualityCheckIdOf, withEnforce } from './lark-check-policy.mjs'
import { captureWorkingTreeFingerprint } from './lark-final-verification.mjs'
import { formatViolations, scanDiffForViolations } from './lark-lint-diff.mjs'
import { createTokenResolver } from './lark-rule-routes.mjs'
import { execAiExecutor, resolveAiExecutor } from './lark-ai-executor.mjs'
import { gitAt } from './lark-worker-git.mjs'
import { repoRoot } from './lark-worker-env.mjs'

// 变更分级探测（L1/L2）：命中契约 / 共享 / 类型敏感路径即 L2+（需 type-check 兜底）。纯函数便于单测。
// L2+ 触发：schema 契约、mapper 映射、/api/ 层、.d.ts 声明、跨包 packages/ 改动。
const L2_PATH_RULES = [
  { re: /\.schema\./i, reason: 'schema 契约文件' },
  { re: /mapper/i, reason: 'mapper 映射层' },
  { re: /\/api\//i, reason: 'api 层' },
  { re: /\.d\.ts$/i, reason: '类型声明 .d.ts' },
  { re: /(?:^|\/)packages\//i, reason: '跨包 packages/ 共享改动' },
]
export const detectChangeTier = (files = []) => {
  const reasons = []
  for (const file of files) {
    for (const rule of L2_PATH_RULES) {
      if (rule.re.test(String(file || '')) && !reasons.includes(rule.reason)) reasons.push(rule.reason)
    }
  }
  return { tier: reasons.length ? 'L2' : 'L1', reasons }
}

// AI 自报 changedFiles 与真实 `git diff --name-only HEAD` 交叉校验：归一路径后比较，actual 为准
// （AI 可能漏报真改的文件，也可能虚报没改的文件）。纯函数便于单测。
export const crossCheckChangedFiles = ({ reported = [], actual = [] } = {}) => {
  const norm = (list) => new Set((list || []).map((f) => String(f || '').trim().replace(/^\.\//, '')).filter(Boolean))
  const reportedSet = norm(reported)
  const actualSet = norm(actual)
  const missingFromReport = [...actualSet].filter((f) => !reportedSet.has(f)) // 真改了但 AI 没报
  const notActuallyChanged = [...reportedSet].filter((f) => !actualSet.has(f)) // AI 报了但没真改
  return {
    actualEmpty: actualSet.size === 0,
    reportedEmpty: reportedSet.size === 0,
    missingFromReport,
    notActuallyChanged,
    consistent: missingFromReport.length === 0 && notActuallyChanged.length === 0,
  }
}

// 已声明 done 的结果可信度评估：只读任务（状态/status）豁免；否则用真实改动交叉校验 + 分级探测，出三道检查的回执，
// 拦不拦只看检查表（lib/lark-check-policy：done-empty-diff / done-tests-only 当面定过能拦，done-l2-typecheck 只记）+ 账上降级，这里不自己判（12-01 C4）。
//   · done-empty-diff：done 但工作区零改动（无改动 = 无修复）；
//   · done-tests-only：修复类单只改了测试文件（拿测试凑 diff 冒充完成）；
//   · done-l2-typecheck：L2（契约 / 共享高风险：schema / mapper / api / .d.ts / packages）改动，看 worker 自己跑的类型检查
//     （终检回执里的 app-typecheck，本机另配了 typecheck 的也认），不看 AI 自报的 checks（12-01 审查 B2：原来 AI 的 checks 里没 tsc 字样就判 failed）。
//     没验到（依赖没装 / 改的不在 apps/ 下）不算没过，结论里带一句「没验」。
// 测试文件识别：`*.test.*` / `*.spec.*` / `__tests__/` 下的文件。一个只新增/改测试、一行业务代码
// 都不改的「修复」，对一条要求改行为的缺陷单来说不构成修复（只是拿加测试凑 diff 让「done+空 diff」闸失效）。
// 纯函数便于单测。
const TEST_FILE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:(?:^|\/)__tests__\/)/i
export const isTestOnlyDiff = (files = []) => {
  const list = (files || []).map((f) => String(f || '').trim().replace(/^\.\//, '')).filter(Boolean)
  return list.length > 0 && list.every((f) => TEST_FILE_RE.test(f))
}

const EMPTY_DIFF_TEXT = 'AI 报告 done 但工作区无任何改动（git diff HEAD 为空），无法确认已真正修复，需人工复核'
const TESTS_ONLY_TEXT = '本次「修复」只动了测试文件、没改任何业务代码——一个回归测试不构成对已上报缺陷的修复（拿加测试凑 diff 冒充完成）。请二选一：① 若经排查根因在后端/数据/别的仓 → 回写 no_change_needed 并给出证据（用户所见 / API 实际 / 契约期望 / 首个出错位置）；② 若确属前端 → 改真正出错的业务代码。绝不允许只加测试就报完成。'

// worker 自己跑的类型检查回执：app-typecheck 优先，没过 / 没跑时本机另配的 typecheck 过了也认。没有返回 null。纯函数。
export const workerTypecheckOf = (checks = []) => {
  const list = Array.isArray(checks) ? checks : []
  const app = list.find((check) => check?.id === 'app-typecheck') || null
  const configured = list.find((check) => check?.id === 'typecheck') || null
  return app?.status === 'passed' || !configured ? app : configured.status === 'passed' ? configured : app || configured
}

// 一道 done 检查的回执（形状同终检回执，lib/lark-check-ledger ledgerRowsOf 直接吃），enforce 按检查表 + 账上降级。
const doneCheckOf = ({ id, status, reason = '', demoted }) => withEnforce({ id, ok: status !== 'failed', status, reason: status === 'failed' ? reason : '' }, { demoted })

// priorCommitFiles：本单分支相对开工基线已有的提交改到的文件（在跑时并入的重跑轮，分支上已有上一轮的提交）。本轮复核后不用再改 → 工作区当然干净，
// 不算零改动：沿用那份提交（b4 ep-1026-350ff1 93d15b6e：「更新下是这个 API」并入重跑，上一轮的解密已覆盖，判 failed，群里一句没有）。
// specEdits：发版前自测退回的修复单（lib/lark-wave-red codeFixText）这轮改过的那个用例文件（在 ~/.prd-cache，不在需求仓库）。
// 红是用例写得不对时，改用例就是这单的交付，仓库当然干净，不算零改动（11-28 PR-02374 bug-8450：用例写死 test 的券、改成按环境选后 dev 3/3 绿，
// 却被判「done 但无改动」失败，私信 aven「自测没过」）。用例改完由收口自测在同一提交上重跑核对（lib/lark-wave editedSpecsOf）。
// verificationChecks：worker 终检回执的 checks（看 app-typecheck）；demoted：账上现在不许拦的检查（lib/lark-check-ledger demotedChecks）。
// 返回 { trustworthy, tier, notes, checks }：trustworthy = 三道里没有能拦且没过的（isBlocking）；checks 记账用。
export const assessDoneResult = ({ reportedChangedFiles = [], actualChangedFiles = [], verificationChecks = [], readOnly = false, expectsCodeFix = false, priorCommitFiles = [], specEdits = [], demoted = [] } = {}) => {
  if (readOnly) return { trustworthy: true, notes: [], tier: 'L1', checks: [] }
  const cross = crossCheckChangedFiles({ reported: reportedChangedFiles, actual: actualChangedFiles })
  const reused = cross.actualEmpty && priorCommitFiles.length > 0 && !(expectsCodeFix && isTestOnlyDiff(priorCommitFiles))
  const specOnly = cross.actualEmpty && !reused && specEdits.length > 0
  const { tier, reasons } = detectChangeTier(reused ? priorCommitFiles : actualChangedFiles)
  const typecheck = workerTypecheckOf(verificationChecks)
  const l2Status = cross.actualEmpty || tier !== 'L2' ? 'not-required' : typecheck?.status === 'failed' ? 'failed' : typecheck?.status === 'passed' ? 'passed' : 'not-run'
  const checks = [
    // 沿用已有提交 / 只改用例是豁免（not-required、不记账）：仓库 diff 一样空，记成 passed 会被账当成「同一份改动先拦后过」= 拦错
    doneCheckOf({ id: 'done-empty-diff', status: reused || specOnly ? 'not-required' : cross.actualEmpty ? 'failed' : 'passed', reason: EMPTY_DIFF_TEXT, demoted }),
    doneCheckOf({ id: 'done-tests-only', status: cross.actualEmpty || !expectsCodeFix ? 'not-required' : isTestOnlyDiff(actualChangedFiles) ? 'failed' : 'passed', reason: TESTS_ONLY_TEXT, demoted }),
    doneCheckOf({ id: 'done-l2-typecheck', status: l2Status, reason: `L2 契约/共享改动（${reasons.join('、')}）worker 跑的类型检查有新增报错：${String(typecheck?.reason || '').slice(0, 200) || '见 app-typecheck'}`, demoted }),
  ]
  const blocking = checks.filter(isBlocking)
  if (blocking.length) return { trustworthy: false, tier, notes: blocking.map((check) => check.reason), checks }
  const notes = []
  if (reused) notes.push(`本轮没有新改动，沿用分支上本单已有的提交（${priorCommitFiles.length} 个文件）`)
  if (specOnly) notes.push(`仓库没改动，改的是用例（${specEdits.join('、')}），发版前自测会在同一提交上重跑它`)
  if (!cross.actualEmpty && cross.missingFromReport.length) notes.push(`AI 漏报改动文件：${cross.missingFromReport.join('、')}`)
  if (!cross.actualEmpty && cross.notActuallyChanged.length) notes.push(`AI 自报改了但实际未改：${cross.notActuallyChanged.join('、')}`)
  notes.push(...checkNotesOf(checks).map((note) => note.text))
  if (l2Status === 'not-run') notes.push(`L2 契约/共享改动（${reasons.join('、')}）worker 没验到类型（${typecheck ? `${typecheck.id} ${typecheck.status}：${String(typecheck.reason || '').slice(0, 120)}` : '终检里没有类型检查'}），请人工确认没改坏调用方`)
  return { trustworthy: true, tier, notes, checks }
}

// 无人值守规范闸：扫本次 diff 新增行的 arbitrary value / 失效裸色类等；有违规先让 AI 定向纠正一次，再按残留出回执。
// 拦不拦只看检查表（lib/lark-check-policy：quality-color / quality-note 两道 12-09 D4 起都只记——纠正那一轮已经交回去改过），
// 这里和 task-runner 都不自己判；每次跑都记进检查账（lib/lark-runner-steps judgeQualityGate）。
const QUALITY_CHECK_IDS = ['quality-color', 'quality-note']
const violationText = (v) => `${v.kind} ${v.file}：${v.token}`

/**
 * 一次规范闸 → 账上的一份回执（形状同终检回执，lib/lark-check-ledger ledgerRowsOf 直接吃）：两道检查 quality-color / quality-note，
 * 各带 status（passed / failed / not-run）、enforce（检查表）、rules（命中的违规种类）、hits（残留违规）。
 * colorJudged：这次改的代码文件里有没有一份判得出工程和 token 来源——一份都没有时失效色类没判过，quality-color 记 not-run。
 * 另给 remaining（全部残留违规）和 notes（没过的，结论里带一句）。纯函数。
 */
export const qualityGateReceiptOf = ({ violations = [], colorJudged = true, diffHash = null, now = () => new Date() } = {}) => {
  const checks = QUALITY_CHECK_IDS.map((id) => {
    const mine = violations.filter((v) => qualityCheckIdOf(v) === id)
    const rules = [...new Set(mine.map((v) => v.kind))]
    const reason = mine.length ? `定向纠正后仍残留 ${mine.length} 处：${mine.slice(0, 5).map(violationText).join('、')}${mine.length > 5 ? ' 等' : ''}` : ''
    const status = mine.length ? 'failed' : id === 'quality-color' && !colorJudged ? 'not-run' : 'passed'
    return withEnforce({ id, ok: !mine.length, status, reason: status === 'not-run' ? '改的文件判不出工程 / token 来源，失效色类不判' : reason, rules, hits: mine })
  })
  return { generatedAt: now().toISOString(), fingerprint: { diffHash }, checks, remaining: checks.flatMap((check) => check.hits), notes: checkNotesOf(checks) }
}

const buildLintFixPrompt = (cwd, violations) =>
  `你刚在 ${cwd} 完成一处修复，但触碰了编码规范红线，请**只修正下列 class**（不要改动其它逻辑/文案/结构，改完不必回写 Gateway）：

${formatViolations(violations)}

规则：Tailwind 一律用所改工程自己的 token，不用 arbitrary value \`[..]\`；class 必须在该工程的 token 来源文件里有定义（上面每条写了是哪份；未知类会被 Tailwind 静默丢弃、根本不生效），别拿别的工程的 token 来用。改完用 \`git diff\` 自查。
只改上面列出的那几行所在的文件：token 来源里没有对应 token 的（如多列 grid 模板、特定像素宽），保留原来的 \`[..]\` 写法不动，它会作为待 review 项附在结论里；不要为了消掉它去改 tailwind 配置 / 主题文件或新加 token——那会超出这单的修改范围（aven 11-24 PR-02374 BUG-8421：删一列改了 grid-cols-[…]，纠正时往 apps/admin/tailwind.config.js 加了 token，任务被范围闸停下）。`

// base：扫描基线，只由 lib/lark-runner-steps taskScanBaseOf 定（开工时的 HEAD）；没给退回 HEAD。
export const enforceCodeQuality = async (workerConfig, task, workContext, auditContext, { base = null } = {}) => {
  const cwd = workContext.cwd || repoRoot
  const diffOf = () => {
    gitAt(cwd, ['add', '-A', '-N']) // 让新增文件也进 diff（intent-to-add，非破坏性）
    // 工作区对开工时的 HEAD（不是裸 `git diff`，那只有未暂存）：AI 若自行 git add / commit，也照样扫到这单的改动；
    // 分支上开工前已有的提交（人写的、上一单的）不归本单（11-29 复查 P1）。
    return gitAt(cwd, ['diff', base || 'HEAD']).stdout || ''
  }
  // 失效色类按所改工程的 token 来源判（lib/lark-rule-routes）：工程 / 来源拿不准就不判，不错拦。colorJudged 记最后一趟有没有判过。
  const resolveTokens = createTokenResolver({ repoRoot: cwd })
  let colorJudged = false
  const tokensOf = (file) => {
    const tokens = resolveTokens(file)
    if (tokens) colorJudged = true
    return tokens
  }
  const scan = () => {
    colorJudged = false
    return scanDiffForViolations(diffOf(), { tokensOf })
  }
  // 账上认「同一份改动」用的指纹，和终检同一个算法（HEAD + git diff --binary HEAD）
  const done = (remaining) => ({ ok: remaining.length === 0, remaining, colorJudged, diffHash: captureWorkingTreeFingerprint({ cwd }).diffHash || null })
  let violations = scan()
  if (!violations.length) return done([])

  console.warn(`[lark-worker] 规范闸命中 ${violations.length} 处违规，触发定向纠正 pass（${task.id}）`)
  try {
    await execAiExecutor({
      executor: resolveAiExecutor(workerConfig, task),
      promptText: buildLintFixPrompt(cwd, violations),
      cwd,
      localConfig: workerConfig.localConfig,
      auditLogPath: auditContext?.logPath,
    })
  } catch (error) {
    console.warn(`[lark-worker] 规范纠正 pass 执行异常（保留原改动）：${error.message}`)
  }

  violations = scan()
  return done(violations)
}

