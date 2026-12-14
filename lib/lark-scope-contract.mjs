/**
 * Lark Worker 的修改范围契约层：分析阶段输出结构化 `scope`（targets + 同因搜索的 siblings），
 * 收尾时用实测改动核对它——越界、碰禁区、集合型任务没给兄弟清单，都不提交、降级人工复核；超行数只提醒（11-04）。
 *
 * ## 为什么要有这层
 *
 * 从前修改边界只靠提示词约束（「只改复现并修复该 bug 所必需的文件」），代码层只有
 * crossCheckChangedFiles（AI 自报 vs 实测，不一致只挂 note）。两类历史事故都穿过了它：
 *
 *   1. **越界**（PR-01930）：bug 指的是「名称」列（API 直出），AI 却按关键词就近改了邻列的常量映射。
 *      done + 非空 diff，可信度评估识别不了「diff 打在无关字段」。
 *   2. **漏改**（PR-02273）：「统一改为 X，涉及申请/列表/流水」只改了截图可见的列头，同字段在详情 /
 *      搜索 / 建单的 label 全漏。
 *
 * 根因相同：边界是改完后才「解释」出来的，而不是改之前「声明」并可核对的。故把边界前移到只读分析阶段
 * 结构化输出，收尾用实测 diff 做子集判定（防越界），集合型任务强制给出同因搜索清单（防漏改）。
 * 事后让实施阶段再自报 scope 没有约束力，契约只认分析阶段那一份。
 *
 * 漏改无法靠子集判定发现（少改的文件不会出现在 diff 里），只能靠两件事兜：集合型任务 siblings 不得为空
 * （阻断），以及「声明纳入但实测没改」的兄弟位置（missingIncludedSiblings，提示不阻断——分析阶段可能
 * 多报，阻断会误伤）。
 *
 * 人工放行复用控制通道的「续跑」出口：核对不通过时 worker 以 waiting_confirmation 挂起并回写 scopeRequest，
 * 人回复「确认扩大范围」→ resolveScopeApproval 产出批准记录（task.scopeApprovals）→ 重跑时 applyScopeApprovals
 * 把它们并入契约、checkScopeContract 并入允许集合（禁区文件也须显式出现在批准里）。
 *
 * 全部纯函数、零 IO，可 `node --test` 直测；git diff / numstat 由调用方取好传入。
 */

import { isBlocking, withEnforce } from './lark-check-policy.mjs'
import { WORK_KINDS } from './lark-work-policy.mjs'
import { normalizeRepoPath, normalizeActualPath, uniqueActualPaths, cleanText, isPlainObject, normalizeScope, declaredPaths } from './lark-scope-normalize.mjs'
import { MAX_LIST_ITEMS, clip, kindLabel, formatScopeSection, describeViolations, buildScopeBlockedResult } from './lark-scope-section.mjs'
// 拆到 lib/lark-scope-section.mjs 的（体量预算），原名在这里再导出，调用方不用改。
export { formatScopeSection, buildScopeBlockedResult } from './lark-scope-section.mjs'
// 拆到 lib/lark-scope-normalize.mjs 的（体量预算），原名在这里再导出，调用方不用改。
export { normalizeRepoPath, normalizeScope, declaredScopePaths } from './lark-scope-normalize.mjs'

// ---------------------------------------------------------------------------
// 集合型任务判定
// ---------------------------------------------------------------------------

// 集合型任务 cue 词表。lark-bot 里原本没有可复用的一份：lark-work-policy 的 MODIFY_INTENT_RE 虽含「统一」，
// 但它判的是「改已有东西 vs 造新东西」，口径不同；docs_tdd 冻结引擎里的 COLLECTION_WORDS 用 `\b` 包中文，
// 中文与中文之间没有 ASCII 词边界，实际匹配不到，且拆仓后不能再 import docs_tdd。
//
// 设计原则：量词必须带「分配」语义才算集合操作，光是名词里带量词不算。Acme 里「全部订单 / 全部委托」
// 是 tab 名、「统一账户」「统一下单」是业务名词、「批量审核」是按钮名，这些都不能触发。
// 误判代价不对称但都不大：误判为集合型只是让分析阶段多做一次同因搜索；漏判则回到 PR-02273 的漏改。
const SMALL_COUNT = '(?:[2-9]|\\d{2,}|[两二三四五六七八九十几多])'
const DISTRIBUTIVE_QUANTIFIER = '(?:所有|每个|每一个|每一处|各个|各处|这些|那些)(?!人|用户|账号|账户|客户|会员)'
const SET_OPERATION_CUES = [
  // 「统一」须带动作：统一改 / 统一为 / 统一一下 / 保持统一。「统一账户」「统一下单」不算。
  { cue: '统一', re: /统一(?:一下|起来|地?(?:改|换|调|修|替换|成|为|处理|使用|用|显示|展示|去掉|删|加|补|对齐|规范))|保持统一|(?:都|要|需要)统一/ },
  // 「全部」常是 tab 名（全部订单），只认紧跟动作 / 都 / 的。
  { cue: '全部', re: /全部(?:都|的|改|换|替换|统一|调整|修改|去掉|删|加)/ },
  // 处置式「把所有 X 改成 Y」。
  { cue: '把所有…', re: new RegExp(`(?:把|将)\\s*${DISTRIBUTIVE_QUANTIFIER}`) },
  // 「所有 / 每个 … 都 / 一律 / 改成」：量词后同一分句内出现分配标记。主语是人（所有用户都看不到）是缺陷描述，不算。
  { cue: '所有…都', re: new RegExp(`${DISTRIBUTIVE_QUANTIFIER}[^。；;\\n]{0,24}?(?:都|均|一律|全都|一并|一起|改成|改为|换成|替换)`) },
  // 「全局搜索框」是组件名，只认全局 + 动作。
  { cue: '全局', re: /全局(?:替换|修改|统一|改|生效|调整|处理)/ },
  // 「批量修改按钮点了没反应」是按钮名，排除动作后紧跟控件名词的情况。
  { cue: '批量', re: /批量(?:替换|修改|改|调整|更新)(?![^。；;\n，,]{0,4}(?:按钮|弹窗|功能|页面?|入口|接口|操作))/ },
  { cue: '涉及 N 处', re: new RegExp(`涉及[^。；;\\n]{0,6}?${SMALL_COUNT}\\s*(?:个|处|页|块|项)`) },
  // 「涉及体验金申请/列表/流水」：涉及后跟并列枚举。
  { cue: '涉及 A/B/C', re: /涉及[^。；;\n]{1,40}?[、/／]/ },
  // 「多处 / 两处 / 3 处」；「此处 / 一处」是单点，「处理 / 处置 / 处罚」不是量词。
  { cue: 'N 处', re: new RegExp(`(?:${SMALL_COUNT}|各)\\s*处(?![理置罚分])`) },
  { cue: 'N 个页面', re: new RegExp(`${SMALL_COUNT}\\s*个\\s*(?:页面|地方|位置|入口|模块|组件|tab|标签页?|列表|弹窗)`, 'i') },
  // 「其它页面也要改」：显式点名本处之外还有同类位置。
  { cue: '其它…也', re: /(?:其他|其它|别的|另外的?)[^。；;\n]{0,12}(?:也|同样|一样)/ },
]

// 返回命中的第一个 cue 标签（用于卡片说明「为什么被判集合型」），未命中返回 null。纯函数便于单测。
export const detectSetOperationCue = (text) => {
  const input = String(text || '')
  return SET_OPERATION_CUES.find((item) => item.re.test(input))?.cue || null
}

// ---------------------------------------------------------------------------
// 自动放行 / 禁区 / 行数口径
// ---------------------------------------------------------------------------

// locale 文件：`<root>/(locales|resources)/<lang>/<ns>.json`。acme-web 的真实布局：
// apps/{web,admin,futures-admin,security-admin}/src/i18n/locales/<lang>/<ns>.json，
// apps/web-next/src/i18n/resources/<lang>/<ns>.json；lang 形如 zh-CN / en-US / id-ID。
// 平铺 `<root>/locales/<lang>.json`（livesite-react src/locales/{zh-CN,en}.json）同口径、ns 记空串（11-04 b3 ep-1023-9f0fd7：en.json 被当越界）。
const LOCALE_FILE_RE = /^(.*\/)?(locales|resources)\/([a-z]{2,3}(?:[-_][A-Za-z0-9]{2,4})?)(?:\/(.+\.json)|\.json)$/
const parseLocalePath = (path) => {
  const match = LOCALE_FILE_RE.exec(path)
  return match ? { root: `${match[1] || ''}${match[2]}`, lang: match[3], ns: match[4] || '' } : null
}
const isLocaleJson = (path) => parseLocalePath(path) !== null

// 测试文件 ↔ 源文件：`x.test.ts` / `x.spec.tsx` / `__tests__/x.test.ts` / `test/x.test.ts` 都对应同目录的 `x.<任意 js/ts 扩展名>`。
// web-next 的测试一律放 `test/` 子目录（1245 个，aven 11-26：PR-02374 补 mapper 测试被误判越界）。
// 扩展名不要求一致：`useColumns.tsx` 的测试按约定是 `useColumns.test.ts`（不写 .tsx 测试）。
const SOURCE_FILE_RE = /^(.*?)\.[cm]?[jt]sx?$/
const TEST_FILE_RE = /^(.*?\/)?(?:__tests__\/|tests?\/)?([^/]+)\.(?:test|spec)\.[cm]?[jt]sx?$/
const isTestFile = (path) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) || /(?:^|\/)__tests__\//.test(path)
const testFileSourceStem = (path) => {
  const match = TEST_FILE_RE.exec(path)
  return match ? `${match[1] || ''}${match[2]}` : null
}

/**
 * 自动放行：不必在契约里逐个声明、但显然属于同一改动的文件。只从实测改动里挑，返回 `[{ path, reason }]`。
 * - 已声明 locale 文件同 root、同 namespace 的其它语言文件（改一个 key 要同步九种语言是常态）；
 * - 已声明源文件的同名测试文件（x.ts → x.test.ts / x.spec.ts / __tests__/x.test.ts / test/x.test.ts）。
 * scope 缺失时返回 []。纯函数便于单测。
 */
export const autoAllowedPaths = (scope, actualFiles = []) => {
  const normalized = normalizeScope(scope)
  if (normalized.missing) return []
  const declared = new Set(declaredPaths(normalized))
  const localeKeys = new Set()
  const sourceStems = new Set()
  for (const path of declared) {
    const locale = parseLocalePath(path)
    if (locale) localeKeys.add(`${locale.root}|${locale.ns}`)
    const source = SOURCE_FILE_RE.exec(path)
    if (source && !isTestFile(path)) sourceStems.add(source[1])
  }
  const allowed = []
  for (const path of uniqueActualPaths(actualFiles)) {
    if (declared.has(path)) continue
    const locale = parseLocalePath(path)
    if (locale && localeKeys.has(`${locale.root}|${locale.ns}`)) {
      allowed.push({ path, reason: `已声明 ${locale.ns || '文案文件'} 的其它语言（${locale.lang}）` })
      continue
    }
    const stem = testFileSourceStem(path)
    if (stem && sourceStems.has(stem)) allowed.push({ path, reason: '已声明源文件的同名测试' })
  }
  return allowed
}

// lockfile 单列：既是禁区，也不计入行数（生成文件，行数没有意义）。
const LOCKFILE_RE = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?)$/

// 禁区：即使写进 targets 也必须人工确认。这些文件影响整个 monorepo 的依赖、构建、类型和门禁，
// 一个缺陷修复几乎不可能正当地需要动它们；真需要时也该由人拍板，而不是 bot 无人值守地改完提交。
export const FORBIDDEN_PATH_RULES = [
  { re: /(?:^|\/)package\.json$/, reason: '依赖清单 package.json' },
  { re: LOCKFILE_RE, reason: '依赖锁文件' },
  { re: /(?:^|\/)biome\.jsonc?$/, reason: 'Biome 配置' },
  { re: /(?:^|\/)tsconfig[^/]*\.json$/, reason: 'TypeScript 配置' },
  { re: /(?:^|\/)turbo\.json$/, reason: 'Turborepo 配置' },
  { re: /^packages\/config\//, reason: '共享配置包 packages/config' },
  { re: /(?:^|\/)\.github\//, reason: 'CI 配置 .github' },
  { re: /(?:^|\/)\.husky\//, reason: 'Git 钩子 .husky' },
  // workspace 成员清单与 npm/pnpm 源配置：改了会让整个 monorepo 的依赖解析换口径，与 package.json 同级风险。
  { re: /(?:^|\/)pnpm-workspace\.yaml$/, reason: 'pnpm workspace 配置' },
  { re: /(?:^|\/)\.npmrc$/, reason: 'npm / pnpm 源配置 .npmrc' },
]

// 命中禁区返回原因，否则 null。纯函数便于单测。
export const matchForbiddenPath = (path) => {
  const input = normalizeActualPath(path)
  return FORBIDDEN_PATH_RULES.find((rule) => rule.re.test(input))?.reason || null
}

// 改动行数参考规模（added + deleted），按 workKind 的**取值**（如 qa_feedback）索引，其它种类不设。只提醒不阻断（aven 11-04：需求定边界，
// 看文件在不在需求里、不看行数；b3 ep-1023-9f0fd7 头像切 Go 接口 585 行超 120 挂起三天）。
export const DEFAULT_LINE_BUDGETS = Object.freeze({
  [WORK_KINDS.bugfix]: 120,
  [WORK_KINDS.qaFeedback]: 200,
  [WORK_KINDS.requirement]: 400,
})

/**
 * 解析某 workKind 的生效上限。budgets 覆盖默认值，键既可用取值（qa_feedback）也可用 WORK_KINDS 键名
 * （qaFeedback，计划文档与人手写配置的习惯写法）；覆盖为 null / 0 / 非数 = 不设上限。返回数字或 null。
 */
export const resolveLineBudget = (workKind, budgets = {}) => {
  const overrides = {}
  for (const [key, value] of Object.entries(isPlainObject(budgets) ? budgets : {})) {
    overrides[WORK_KINDS[key] || key] = value
  }
  const limit = { ...DEFAULT_LINE_BUDGETS, ...overrides }[workKind]
  return Number.isFinite(limit) && limit > 0 ? limit : null
}

// rename 记法还原成新路径：`src/{a => b}/x.ts` → `src/b/x.ts`，`old.ts => new.ts` → `new.ts`。
const resolveRenamedPath = (raw) => {
  const unquoted = raw.replace(/^"(.*)"$/, '$1')
  if (/\{[^{}]* => [^{}]*\}/.test(unquoted)) return unquoted.replace(/\{[^{}]* => ([^{}]*)\}/g, '$1').replace(/\/{2,}/g, '/')
  const arrow = unquoted.indexOf(' => ')
  return arrow >= 0 ? unquoted.slice(arrow + 4) : unquoted
}

/**
 * 解析 `git diff --numstat` 文本 → `[{ path, added, deleted, binary }]`。二进制文件（`-\t-\t`）记 0 行、
 * binary:true；rename 记法还原为新路径；无法识别的行跳过。纯函数便于单测。
 */
export const parseNumstat = (text) => {
  const entries = []
  for (const line of String(text || '').split('\n')) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line.replace(/\r$/, ''))
    if (!match) continue
    const binary = match[1] === '-' || match[2] === '-'
    entries.push({
      path: normalizeActualPath(resolveRenamedPath(match[3])),
      added: binary ? 0 : Number(match[1]),
      deleted: binary ? 0 : Number(match[2]),
      binary,
    })
  }
  return entries
}

// 计入上限的行数：lockfile 与 locale json 不计（前者是生成物，后者改一个 key 就是九种语言 × N 行）。
export const countBudgetLines = (entries = []) =>
  entries
    .filter((entry) => !LOCKFILE_RE.test(entry.path) && !isLocaleJson(entry.path))
    .reduce((sum, entry) => sum + entry.added + entry.deleted, 0)

// ---------------------------------------------------------------------------
// 人工放行（确认扩大范围）
// ---------------------------------------------------------------------------

// 一条人工批准记录（持久化在 task.scopeApprovals）：`{ paths, allowOverBudget, waiveSiblings, approvedBy, at, note }`。
// 多次续跑的批准取并集；非法路径静默丢弃（批准来自群消息文本，不因一条手误让整份批准失效）。
const summarizeApprovals = (approvals) => {
  const list = (Array.isArray(approvals) ? approvals : []).filter(isPlainObject)
  const paths = []
  for (const approval of list) {
    for (const raw of Array.isArray(approval.paths) ? approval.paths : []) {
      const { path } = normalizeRepoPath(raw)
      if (path && !paths.includes(path)) paths.push(path)
    }
  }
  return {
    paths,
    allowOverBudget: list.some((approval) => approval.allowOverBudget === true),
    waiveSiblings: list.some((approval) => approval.waiveSiblings === true),
  }
}

// 已批准扩大的文件清单（去重、已归一），供分析提示注入「人工已确认的额外目标」。
export const approvedScopePaths = (approvals = []) => summarizeApprovals(approvals).paths

/**
 * 把人工批准的文件并入契约 targets（理由注明「人工确认扩大范围」），供实施提示与收尾核对共用同一份有效契约。
 * 原契约缺失但有批准时，以批准清单为全部 targets——人已逐个看过这些文件，比空契约更可信。
 * 无批准时原样返回。纯函数便于单测。
 */
export const applyScopeApprovals = (scope, approvals = []) => {
  const { paths } = summarizeApprovals(approvals)
  if (!paths.length) return scope
  const normalized = normalizeScope(scope)
  const base = normalized.missing ? { targets: [], siblings: { searchQueries: [], items: [] } } : normalized
  const declared = new Set(declaredPaths(base))
  return {
    targets: [
      ...base.targets,
      ...paths.filter((path) => !declared.has(path)).map((path) => ({ path, symbols: [], reason: '人工确认扩大范围' })),
    ],
    siblings: base.siblings,
  }
}

/**
 * 范围核对不通过时，worker 随 waiting_confirmation 回写给 gateway 的「待批准请求」（task.scopeRequest）。
 * 人回复确认后由 resolveScopeApproval 转成一条批准记录。missingScope 时没有越界清单可列，
 * 就把全部实测改动作为待批准对象——人确认即表示「这些改动我看过、可以提交」。
 */
export const buildScopeRequest = ({ check, actualChangedFiles = [], now = new Date().toISOString() } = {}) => {
  if (!check || check.ok) return null
  const paths = check.missingScope
    ? uniqueActualPaths(actualChangedFiles)
    : [...(check.outOfScope || []), ...(check.forbiddenTouched || []).map((item) => item.path)]
  return {
    paths: [...new Set(paths)].filter((path) => !normalizeRepoPath(path).error),
    overBudget: Boolean(check.overBudget),
    siblingsRequired: Boolean(check.siblingsRequired),
    missingScope: Boolean(check.missingScope),
    requestedAt: now,
  }
}

/**
 * 实施阶段自己停下（waiting_confirmation）请求追加文件时，从 blockers 里提取契约外的文件路径，转成同形的待批准请求，
 * 让人回复「确认扩大范围」也能一键放行（而不只是把路径当普通补料文本）。没有契约外路径时返回 null。
 */
export const scopeRequestFromBlockers = ({ scope, approvals = [], blockers = [], now = new Date().toISOString() } = {}) => {
  const normalized = normalizeScope(applyScopeApprovals(scope, approvals))
  const declared = new Set(normalized.missing ? [] : declaredPaths(normalized))
  const paths = extractRepoPaths((Array.isArray(blockers) ? blockers : []).join('\n')).filter((path) => !declared.has(path))
  if (!paths.length) return null
  return { paths, overBudget: false, siblingsRequired: false, missingScope: false, requestedAt: now, source: 'implementation' }
}

// gateway 落盘前对 worker 回写的待批准请求做一次清洗（来自 HTTP body，不信任其形状）：路径归一、上限 50 条。
export const normalizeScopeRequest = (raw) => {
  if (!isPlainObject(raw)) return null
  const paths = [...new Set((Array.isArray(raw.paths) ? raw.paths : []).map((item) => normalizeRepoPath(item).path).filter(Boolean))].slice(0, 50)
  const request = {
    paths,
    overBudget: raw.overBudget === true,
    siblingsRequired: raw.siblingsRequired === true,
    missingScope: raw.missingScope === true,
    requestedAt: cleanText(raw.requestedAt) || null,
    source: raw.source === 'implementation' ? 'implementation' : 'scope_check',
  }
  return paths.length || request.overBudget || request.siblingsRequired ? request : null
}

// 「确认扩大范围」固定命令（bot 在越界卡里告诉过的口令）：整句就是它，后面只许跟要一并放行的文件路径（「可附上还要一并放行的文件路径」）。
// 带了别的话的（「可以，那两个文件一起改吧」）交分类器读成 command=approve_scope（只认负责人），落地并回那张单时按批准记（lib/lark-task-merge）。
// 11-21 前在句子里认「批准 / 放行 / 可以改」再用否定词表否决（SCOPE_APPROVAL_RE / SCOPE_APPROVAL_VETO_RE，plan-next-2026-11-20 第 2 步删）。
const SCOPE_APPROVAL_COMMAND = '确认扩大范围'
export const isScopeApprovalCommand = (text) => {
  const input = String(text || '').trim()
  if (!input.startsWith(SCOPE_APPROVAL_COMMAND)) return false
  let rest = input.slice(SCOPE_APPROVAL_COMMAND.length)
  for (const path of extractRepoPaths(rest)) rest = rest.split(path).join(' ')
  return !rest.replace(/[\s`'"“”‘’，,、。.；;：:（()）!！]/g, '')
}

// 从人的回复里提取额外放行的仓库相对文件路径（带扩展名、可无目录；含 Next.js 路由的 [] / ()）。
const REPO_PATH_IN_TEXT_RE = /(?:^|[\s`'"“”‘’，,、：:（(；;])((?:[\w.@()[\]-]+\/)*[\w.@()[\]-]*\.(?:tsx?|jsx?|mjs|cjs|json|jsonc|css|scss|less|ya?ml|md|html|svg|npmrc))(?=$|[\s`'"“”‘’，,、。；;：:）)])/g
export const extractRepoPaths = (text) => {
  const paths = []
  for (const match of String(text || '').matchAll(REPO_PATH_IN_TEXT_RE)) {
    const { path } = normalizeRepoPath(match[1])
    if (path && !paths.includes(path)) paths.push(path)
  }
  return paths
}

/**
 * 续跑补料 → 批准记录。approved 是调用方定的「这句是同意扩大范围」（固定命令 isScopeApprovalCommand，或分类器读出的 command=approve_scope），
 * 这里不再读原话判；supplementText 只用来取一并点名的文件路径（标识符）和备注。没有待批准请求 / 没批准返回 null（本次续跑只是普通补充说明）。纯函数。
 */
export const resolveScopeApproval = ({ request, approved = false, supplementText = '', approvedBy = null, at = new Date().toISOString() } = {}) => {
  if (!isPlainObject(request) || approved !== true) return null
  const requested = (Array.isArray(request.paths) ? request.paths : []).map((raw) => normalizeRepoPath(raw).path).filter(Boolean)
  const paths = [...new Set([...requested, ...extractRepoPaths(supplementText)])]
  const allowOverBudget = request.overBudget === true
  const waiveSiblings = request.siblingsRequired === true
  if (!paths.length && !allowOverBudget && !waiveSiblings) return null
  return { paths, allowOverBudget, waiveSiblings, approvedBy, at, note: clip(String(supplementText).trim(), 200) }
}

// ---------------------------------------------------------------------------
// 收尾判定
// ---------------------------------------------------------------------------

/**
 * 用实测改动核对范围契约。返回：
 * {
 *   ok, workKind,
 *   missingScope, missingScopeReason,      // 会改代码的任务没给出可用 scope → 不 ok
 *   outOfScope: string[],                  // 不在 targets ∪ include siblings ∪ 自动放行内（禁区文件只进 forbiddenTouched，不重复列）
 *   forbiddenTouched: [{ path, reason }],  // 碰禁区，声明了也不算数 → 不 ok
 *   overBudget: { limit, actual } | null,  // 超参考规模（只提醒，不影响 ok）；numstat 未传入时不判
 *   lineCount, lineLimit,
 *   setOperation, setOperationCue,
 *   siblingsRequired,                      // 集合型任务但 siblings.items 为空 → 不 ok
 *   missingIncludedSiblings: string[],     // 声明纳入但实测没改（疑似漏改），只提示不阻断
 *   autoAllowed: [{ path, reason }],
 *   approved: string[],                    // 实测改动中经人工确认扩大范围放行的文件（含已批准的禁区文件）
 * }
 * approvals 是 task.scopeApprovals：批准的文件并入允许集合（禁区文件同样要显式出现在批准里才放行），
 * 批准里带 waiveSiblings 时集合型兄弟清单要求不再阻断（allowOverBudget 是旧批准记录，行数已不阻断，留着只为不报超出）。
 * actualChangedFiles 为空直接 ok：零改动的可信度由 assessDoneResult 判，这里不重复。
 * 调用方只对「会改代码」的任务调用；只读任务不该走到这里。
 */
export const checkScopeContract = ({ scope, actualChangedFiles = [], numstat = null, workKind = null, taskText = '', budgets = {}, approvals = [] } = {}) => {
  const actual = uniqueActualPaths(actualChangedFiles)
  const setOperationCue = detectSetOperationCue(taskText)
  const approval = summarizeApprovals(approvals)
  const approvedSet = new Set(approval.paths)
  const base = {
    ok: true,
    workKind,
    missingScope: false,
    missingScopeReason: null,
    outOfScope: [],
    forbiddenTouched: [],
    overBudget: null,
    lineCount: null,
    lineLimit: null,
    setOperation: setOperationCue !== null,
    setOperationCue,
    siblingsRequired: false,
    missingIncludedSiblings: [],
    autoAllowed: [],
    approved: [],
  }
  if (!actual.length) return base

  const normalized = normalizeScope(applyScopeApprovals(scope, approvals))
  const approved = actual.filter((path) => approvedSet.has(path))
  const forbiddenTouched = actual
    .filter((path) => !approvedSet.has(path))
    .map((path) => ({ path, reason: matchForbiddenPath(path) }))
    .filter((item) => item.reason)
  const forbiddenSet = new Set(forbiddenTouched.map((item) => item.path))

  const entries = numstat == null ? null : Array.isArray(numstat) ? numstat : parseNumstat(numstat)
  const lineCount = entries ? countBudgetLines(entries) : null
  const lineLimit = resolveLineBudget(workKind, budgets)
  const overBudget = !approval.allowOverBudget && lineCount !== null && lineLimit !== null && lineCount > lineLimit
    ? { limit: lineLimit, actual: lineCount }
    : null

  const result = { ...base, forbiddenTouched, overBudget, lineCount, lineLimit, approved }
  if (normalized.missing) {
    // 无契约可比：越界无从判定，不把全部改动堆进 outOfScope 制造噪音；禁区与行数照判。
    return { ...result, ok: false, missingScope: true, missingScopeReason: normalized.reason }
  }

  const declared = new Set(declaredPaths(normalized))
  const autoAllowed = autoAllowedPaths(normalized, actual)
  const allowed = new Set([...declared, ...autoAllowed.map((item) => item.path)])
  const outOfScope = actual.filter((path) => !allowed.has(path) && !forbiddenSet.has(path))
  const actualSet = new Set(actual)
  const missingIncludedSiblings = normalized.siblings.items
    .filter((item) => item.include && !actualSet.has(item.path))
    .map((item) => item.path)
  const siblingsRequired = result.setOperation && normalized.siblings.items.length === 0 && !approval.waiveSiblings

  return {
    ...result,
    ok: !outOfScope.length && !forbiddenTouched.length && !siblingsRequired,
    outOfScope,
    siblingsRequired,
    missingIncludedSiblings,
    autoAllowed,
  }
}

// ---------------------------------------------------------------------------
// 一站式判定（task-runner 收尾用；卡片文案在 lib/lark-scope-section）
// ---------------------------------------------------------------------------

/**
 * task-runner 收尾用的一站式判定：核对契约 → 产出卡片段落、阻断文案、待批准请求与非阻断提醒。
 * 返回 { check, section, blockedText, scopeRequest, warnNotes, receipt, blocking }；拦不拦只看检查表 scope-contract 那行（lib/lark-check-policy，
 * 只有碰了禁区才拦：不提交、挂起 waiting_confirmation；不记账，理由见那行），没拦时 blockedText / scopeRequest 为 null，越界等只进 warnNotes。
 * 纯函数（now 可注入），供 node --test 直测「越界 → 阻断」「批准后 → 放行」。
 */
export const resolveScopeGate = ({ task, scope, actualChangedFiles = [], numstat = null, workKind = null, budgets = {}, now } = {}) => {
  const check = checkScopeContract({
    scope,
    actualChangedFiles,
    numstat,
    workKind,
    taskText: task?.text || '',
    budgets,
    approvals: task?.scopeApprovals || [],
  })
  const section = formatScopeSection({ scope, check })
  const warnNotes = [
    check.missingIncludedSiblings.length ? `范围契约声明纳入的 ${check.missingIncludedSiblings.length} 处兄弟位置实测未改（疑似漏改，请复核）：${check.missingIncludedSiblings.slice(0, MAX_LIST_ITEMS).join('、')}` : null,
    check.overBudget ? `改动 ${check.overBudget.actual} 行，超过${kindLabel(check.workKind)}参考规模 ${check.overBudget.limit} 行（不含 lockfile 与文案 json），请重点复核` : null,
  ].filter(Boolean)
  // 只拦碰了禁区的；越界 / 缺兄弟清单 / 没给范围是分析阶段给自己定的边界，照常提交、点名进提醒（12-09 D4）
  const receipt = withEnforce(check.forbiddenTouched.length ? { id: 'scope-contract', ok: false, status: 'failed', reason: describeViolations(check).join('；') } : { id: 'scope-contract', ok: true, status: 'passed', reason: '' })
  const blocking = isBlocking(receipt)
  const unheld = check.ok ? [] : [`范围契约没过、照常提交：${describeViolations(check).join('；')}`]
  if (!blocking) return { check, section, blockedText: null, scopeRequest: null, warnNotes: [...warnNotes, ...unheld], receipt, blocking }
  return { check, section, blockedText: `${buildScopeBlockedResult(task, check)}\n${section}`, scopeRequest: buildScopeRequest({ check, actualChangedFiles, ...(now ? { now } : {}) }), warnNotes, receipt, blocking }
}
