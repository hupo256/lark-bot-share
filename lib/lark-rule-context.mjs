/**
 * 给无人值守执行器的规则上下文：按「本单在哪类工程 × 什么场景」从规则原件里抽小段注入，不把整包规则交给 AI。
 * 读什么只认 ~/.ai-rules 的共用路由（lib/lark-rule-routes → 路由表 shared/acme-rule-routes.json，PTC / 分身同一张，编码规则整改 S3，aven 11-29）；
 * 本文件只做三件事：① 工程类型按结构判（任务里出现的 apps/… packages/… 路径、任务的结构化字段、worktree 已有改动、分析定的范围），
 * 不解释人话；② 场景沿用冻结的 SIGNALS（不新增词表）映射到路由表的场景名；③ 按标题抽段、去重、记来源与指纹。
 * 常驻必需段只有 L1 的 `~/.ai-rules/AGENT.md` `## React / TypeScript Hard Rules`：缺了 fail-closed（VERIFY-RULE-004）。
 * 路由来的段都非必需：ai-rules 的缺了出 warning（随结果卡浮现）；仓库规范（root=repo）缺了 / 改了标题退回读整份或跳过，只记 notes。
 * ~/.ai-rules 的规则读已提交的内容（readRuleFile），工作区没提交的改动不进任务；路由表本身由共用库现读工作区（表是数据、改了要提交，体检 rule-routes 看它读不读得到）。
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { ACME_LAYERING_RULES, aiRulesRoot, larkBotRoot } from './lark-paths.mjs'
import { appKindOfPath, loadRoutes, readRuleFile } from './lark-rule-routes.mjs'

const SIGNALS = {
  copy: /(?:文案|标题|按钮|提示|说明|tips?|tooltip|toast|placeholder|label|hover)/i,
  style: /(?:样式|颜色|圆角|间距|尺寸|背景|边框|字号|图标|布局|响应式|class|color|radius|padding|margin)/i,
  ui: /(?:页面|组件|表单|弹窗|浮层|tab|输入框|下拉|switch|hover|UI|UX)/i,
  api: /(?:API|接口|schema|DTO|mapper|字段|请求|响应|契约)/i,
  mapper: /(?:mapper|映射|DTO|schema)/i,
  query: /(?:React Query|query|mutation|hook|请求状态|缓存)/i,
  state: /(?:Zustand|store|状态管理|状态派生|state)/i,
  mock: /(?:MSW|mock|fixture|handler)/i,
}

// 信号 → 路由表场景名。copy / style 同时带 ui（沿用原 write_ui 的口径：文案、样式改动也读复用 / 唯一入口规则）。
const SCENES_OF_SIGNAL = {
  ui: ['ui'],
  copy: ['ui', 'copy'],
  style: ['ui', 'style'],
  api: ['api'],
  mapper: ['mapper'],
  query: ['query'],
  state: ['state'],
  mock: ['mock'],
}

// 常驻必需段（L1 硬规则）：任何任务都必须带，缺了等于裸跑。
export const L1_RULE_REF = { root: 'ai-rules', file: 'AGENT.md', heading: '## React / TypeScript Hard Rules', required: true }

// 规则来源版本：~/.ai-rules 与 lark-bot 仓库各自的 git HEAD 短 sha，写进审计与提示词，事后可按 sha 还原当次注入的规则原文。
// 读不到（非 git 仓 / git 不可用）记 null，不抛——版本信息只用于追溯，不能拦任务。
const gitShortHead = (dir, spawn = spawnSync) => {
  try {
    const result = spawn('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir, encoding: 'utf8', stdio: 'pipe', timeout: 5000 })
    const sha = result.status === 0 ? String(result.stdout || '').trim() : ''
    return sha || null
  } catch {
    return null
  }
}

export const readRuleRevisions = ({ aiRulesDir = aiRulesRoot, larkBotDir = larkBotRoot, spawn = spawnSync } = {}) => ({
  aiRulesRevision: gitShortHead(aiRulesDir, spawn),
  larkBotRevision: gitShortHead(larkBotDir, spawn),
})

const headingLevel = (heading) => heading.match(/^#+/)?.[0].length || 2

// 标题所在的行区间 [start, end)；heading=null 是整份；找不到 null。纯函数。
const sectionRange = (lines, heading) => {
  if (heading == null) return [0, lines.length]
  const start = lines.findIndex((line) => line.trim() === heading)
  if (start < 0) return null
  const level = headingLevel(heading)
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    const match = lines[index].match(/^(#+)\s+/)
    if (match && match[1].length <= level) {
      end = index
      break
    }
  }
  return [start, end]
}

export const extractMarkdownSection = (text, heading) => {
  const lines = String(text || '').split('\n')
  const range = sectionRange(lines, heading)
  return range ? lines.slice(range[0], range[1]).join('\n').trim() : ''
}

export const classifyLarkTask = (taskText, { hasImage = false, isFix = false } = {}) => {
  const text = String(taskText || '')
  const signalSet = new Set(
    Object.entries(SIGNALS)
      .filter(([, pattern]) => pattern.test(text))
      .map(([name]) => name),
  )
  // 图片附件或 fix 命令 → 强制并入 UI+STYLE 信号：视觉/修复类常只写「字段 / 背景 / 不对」等短语，
  // 易被误判成纯 API 任务而丢掉 UI/样式 token 规则。图片本身就是视觉线索。
  if (hasImage || isFix) {
    signalSet.add('ui')
    signalSet.add('style')
  }
  // 多标签叠加：命中的语义都产出对应 scenario 标签（审计 / 提示展示用），scenes 是路由表的场景名（按它取规则）。
  const scenarios = []
  if (signalSet.has('mock')) scenarios.push('write_msw')
  if (signalSet.has('mapper')) scenarios.push('write_mapper')
  if (signalSet.has('query')) scenarios.push('write_query_hook')
  if (signalSet.has('state')) scenarios.push('write_state')
  if (signalSet.has('api')) scenarios.push('write_api')
  if (signalSet.has('ui') || signalSet.has('copy') || signalSet.has('style')) scenarios.push('write_ui')
  if (!scenarios.length) scenarios.push('coding_worktree')
  const scenes = [...new Set([...signalSet].flatMap((signal) => SCENES_OF_SIGNAL[signal] || []))]
  return { scenario: scenarios[0], scenarios, signals: [...signalSet], scenes }
}

// ---- 工程类型：只认结构 ----

// 文字里出现的仓库路径（apps/<x>/… 或 packages/…，前面不能紧贴字母数字 . -；worktree 绝对路径里的那段也算）。
const REPO_APP_PATH_RE = /(?<![\w.-])((?:apps|packages)\/[\w.@()[\]-]+(?:\/[\w.@()[\]-]+)*\/?)/g
export const appPathsInText = (text) => [...new Set([...String(text || '').matchAll(REPO_APP_PATH_RE)].map((match) => match[1]))]

const listOf = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()) : [])

/**
 * 判工程用的路径证据：[{ path, via }]。via 说明从哪来（写进审计）：
 *   text（任务正文 / 路由用的那段）、attachment（附件文件名）、task.outcome.changedFiles（上一代实际改过的）、
 *   task.scopeRequest / task.scopeApprovals（越界待批 / 已批的文件）、以及调用方追加的 worktree（现场已有改动）、branch（需求分支相对线上已提交的改动）、
 *   analysis.scope（分析定的范围）。
 * 涉及端口（Web / 后台前端）分不出 web 与 web-next、admin-next 与 legacy，不用。纯函数。
 */
export const appEvidenceOf = ({ text = '', task = {}, extra = [] } = {}) => [
  ...appPathsInText(text).map((path) => ({ path, via: 'text' })),
  ...(task.attachments || []).flatMap((item) => appPathsInText([item?.fileName, item?.name].filter(Boolean).join(' ')).map((path) => ({ path, via: 'attachment' }))),
  ...listOf(task.outcome?.changedFiles).map((path) => ({ path, via: 'task.outcome.changedFiles' })),
  ...listOf(task.scopeRequest?.paths).map((path) => ({ path, via: 'task.scopeRequest' })),
  ...(Array.isArray(task.scopeApprovals) ? task.scopeApprovals : []).flatMap((item) => listOf(item?.paths)).map((path) => ({ path, via: 'task.scopeApprovals' })),
  ...extra,
]

/** 证据 → [{ kind, via: [...], paths: [前 3 条] }]，按首次出现排序；判不出的路径不计。 */
export const resolveAppKinds = (evidence = [], { lib, routes } = {}) => {
  const byKind = new Map()
  for (const { path, via } of evidence) {
    const kind = appKindOfPath(path, { ...(lib ? { lib } : {}), routes })
    if (!kind) continue
    const entry = byKind.get(kind) || { kind, via: [], paths: [] }
    if (!entry.via.includes(via)) entry.via.push(via)
    if (entry.paths.length < 3 && !entry.paths.includes(path)) entry.paths.push(path)
    byKind.set(kind, entry)
  }
  return [...byKind.values()]
}

// ---- 抽段 ----

const refLabel = (ref) => (ref.root === 'repo' ? `acme-web/${ref.file}` : `~/.ai-rules/${ref.file}`)
const refKey = (ref) => `${ref.root}\u0000${ref.file}\u0000${ref.heading ?? ''}`
const sectionName = (heading) => heading ?? '（整份）'

// 路由 ref → 带绝对路径的内部 ref；repo 的没有 worktree 根就给 null（调用方记 note 跳过）。
const resolveRefs = (refs, { lib, aiRulesDir, repoRoot }) => refs.map((ref) => {
  if (ref.root === 'repo' && !repoRoot) return { ...ref, label: refLabel(ref), file: null }
  const file = ref === L1_RULE_REF ? join(aiRulesRoot, ref.file) : lib.resolveRuleRef(ref, { aiRulesRoot: aiRulesDir, repoRoot })
  return { ...ref, relFile: ref.file, label: refLabel(ref), file }
})

// 段落去重：同一文件里被另一段整个包含的段不再注入（如路由同时引了 api-schema-mapper 的 `#` 整份和它的 `##` 小节）。
// 区间一样的留先出现的那条。纯函数。
const dropContained = (candidates) => candidates.filter((item, index) => !candidates.some((other, otherIndex) => other !== item
  && other.file === item.file
  && other.range[0] <= item.range[0] && other.range[1] >= item.range[1]
  && (other.range[1] - other.range[0] > item.range[1] - item.range[0] || otherIndex < index)))

const kindLabel = (routes, kind) => routes?.apps?.[kind]?.label || kind
const tokensOf = (routes, kind) => routes?.apps?.[kind]?.tokens || null

// 工程说明块（放在规则原文最前）：知道工程就写依据和 token 来源，再列这类工程其它场景的规则（只给位置，用到再读）；
// 不知道就交给模型：定位到文件后按分层文档的 Overview 找该工程规则读完再改。
const buildAppGuidance = ({ appKinds, routes, lib, injectedKeys, repoRoot }) => {
  if (!routes) return ''
  if (!appKinds.length) {
    const tokenLines = Object.keys(routes.apps).filter((kind) => tokensOf(routes, kind)).map((kind) => `${kind} → ${tokensOf(routes, kind)}`)
    return [
      '### 本单工程：还没定（任务里和已有改动里都没有 apps/… 或 packages/… 路径）',
      '',
      `定位到要改的文件后，按 ${ACME_LAYERING_RULES} 的 Overview 找到该工程的规则并读完再改。`,
      `样式 token 来源按工程分（class 只能用所改工程那份里有定义的）：${tokenLines.join('；')}。`,
    ].join('\n')
  }
  const lines = ['### 本单工程（按改动路径判）', '']
  for (const { kind, via, paths } of appKinds) {
    const tokens = tokensOf(routes, kind)
    lines.push(`- ${kind}：${kindLabel(routes, kind)}。依据：${via.join(' / ')}（${paths.join('、')}）。样式 token 来源：${tokens ? `${tokens}（class 只能用这里有定义的）` : '路由表没写，按该工程现有写法'}`)
  }
  const more = lib.rulesFor({ kinds: appKinds.map((item) => item.kind), scenes: Object.keys(routes.scenes), routes })
    .filter((ref) => !injectedKeys.has(refKey(ref)))
    .map((ref) => `- ${ref.root === 'repo' ? `${repoRoot || '<本单 worktree>'}/${ref.file}` : `~/.ai-rules/${ref.file}`} · ${sectionName(ref.heading)}`)
  if (more.length) lines.push('', '这类工程其它场景的规则（没注入，本单用到再读）：', ...more.slice(0, 14))
  return lines.join('\n')
}

/**
 * 本单规则上下文。appEvidence 见 appEvidenceOf；repoRoot 是本单 acme-web worktree 根（root=repo 的规则按它读，读的是本单分支的版本）。
 * ruleRefs（测试用）：直接给 [{ file(绝对路径), label, heading, required, root? }]，不走路由。
 */
export const buildFocusedRuleContext = ({ taskText, hasImage = false, isFix = false, ruleRevisions, ruleRefs, appEvidence = [], repoRoot = null, loaded, aiRulesDir = aiRulesRoot } = {}) => {
  const classification = classifyLarkTask(taskText, { hasImage, isFix })
  const sources = []
  const excerpts = []
  const warnings = []
  const notes = []
  const contained = []
  const missingRequired = []
  const warn = (text) => {
    warnings.push(text)
    console.warn(`[lark-rule-context] ⚠ ${text}`)
  }

  const routing = ruleRefs ? { lib: null, routes: null, error: null } : (loaded || loadRoutes())
  if (routing.error) warn(`${routing.error}（只带 L1 硬规则，工程 / 场景规则这单没注入）`)
  const appKinds = routing.routes ? resolveAppKinds(appEvidence, { lib: routing.lib, routes: routing.routes }) : []
  const routeRefs = routing.routes ? routing.lib.rulesFor({ kinds: appKinds.map((item) => item.kind), scenes: classification.scenes, routes: routing.routes }) : []
  const refs = ruleRefs
    ? ruleRefs.map((ref) => ({ root: 'ai-rules', ...ref }))
    : resolveRefs([L1_RULE_REF, ...routeRefs], { lib: routing.lib, aiRulesDir: routing.aiRulesRoot || aiRulesDir, repoRoot })

  const texts = new Map()
  const candidates = []
  const seen = new Set()
  for (const ref of refs) {
    const key = `${ref.file || ref.label}#${ref.heading ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    if (!ref.file) {
      notes.push(`仓库规范 ${ref.label} 没读：不知道本单 worktree 在哪`)
      continue
    }
    // ~/.ai-rules 的读已提交的内容（和审计记的 aiRulesRevision 对得上），业务仓规范读本单 worktree 里的文件（lib/lark-rule-routes readRuleFile）
    if (!texts.has(ref.file)) texts.set(ref.file, readRuleFile(ref.file, { aiRulesDir: routing.aiRulesRoot || aiRulesDir }))
    const text = texts.get(ref.file)
    if (text == null) {
      if (ref.required) missingRequired.push(ref.label)
      if (ref.root === 'repo') notes.push(`仓库规范 ${ref.label} 本单分支上没有（跳过）`)
      else warn(`规则文件缺失：${ref.label}（路径 ${ref.file} 不存在，规则没注入，需人工核对 ~/.ai-rules 与路由表）`)
      continue
    }
    const lines = text.split('\n')
    let range = sectionRange(lines, ref.heading)
    let heading = ref.heading
    if (!range) {
      if (ref.required) {
        missingRequired.push(`${ref.label}#${ref.heading}`)
        continue
      }
      if (ref.root !== 'repo') {
        warn(`规则章节缺失：${ref.label} 未找到「${ref.heading}」（源文档可能改了标题，规则没注入，需人工核对路由表）`)
        continue
      }
      // 仓库规范的标题是团队改的：退回读整份（路由表约定）
      notes.push(`仓库规范 ${ref.label} 没找到「${ref.heading}」，改读整份`)
      range = [0, lines.length]
      heading = null
    }
    const excerpt = lines.slice(range[0], range[1]).join('\n').trim()
    if (!excerpt) continue
    // 仓库规范再长也内联（aven 12-06）：原来超 4000 字的只给路径「改之前读完」，近 3 周 12 次要求读、执行器 0 次读，等于没给。
    // 体量靠 ai-rules 提交钩子按工程封顶（scripts/check-rule-budget.mjs），不靠注入时裁。
    candidates.push({ ref, heading, range, excerpt, file: ref.file })
  }

  // 只有 L1 必需段缺了才 fail-closed；路由来的段缺了只降级（warnings / notes）。
  if (missingRequired.length) {
    throw new Error(`[VERIFY-RULE-004] 规则上下文构建失败：缺失常驻硬规则 ${missingRequired.join('、')}，拒绝使用不完整规则执行`)
  }

  const kept = dropContained(candidates)
  for (const item of candidates) {
    if (kept.includes(item)) continue
    const parent = kept.find((other) => other.file === item.file && other.range[0] <= item.range[0] && other.range[1] >= item.range[1])
    contained.push(`${item.ref.label}#${sectionName(item.heading)} ⊂ #${sectionName(parent?.heading)}`)
  }
  const injectedKeys = new Set()
  // 路由表 always 那几段（Conflict Resolution / 分层 Overview）跨任务不变：单独放 alwaysExcerpts，可写任务由系统层带（alwaysRulesBlock，
  // 跨任务逐字相同、能命中提示缓存），只读单趟没有驾驶规则系统层，由提示自己把 alwaysText 拼回 user（11-29 复查 P9）。审计的 sources / 指纹照记。
  const alwaysKeys = new Set((routing.routes?.always || []).map(refKey))
  const alwaysExcerpts = []
  for (const { ref, heading, excerpt } of kept) {
    const key = refKey({ root: ref.root, file: ref.relFile || ref.file, heading: ref.heading })
    injectedKeys.add(key)
    const sha256 = createHash('sha256').update(excerpt).digest('hex')
    sources.push({ path: ref.label, section: sectionName(heading), sha256 })
    const item = { label: ref.label, heading: sectionName(heading), text: `### Source: ${ref.label} · ${sectionName(heading)}\n\n${excerpt}` }
    if (alwaysKeys.has(key)) alwaysExcerpts.push(item)
    else excerpts.push(item)
  }
  for (const { ref } of candidates.filter((item) => !kept.includes(item))) injectedKeys.add(refKey({ root: ref.root, file: ref.relFile || ref.file, heading: ref.heading }))

  const guidance = ruleRefs ? '' : buildAppGuidance({ appKinds, routes: routing.routes, lib: routing.lib, injectedKeys, repoRoot })
  if (guidance) excerpts.unshift({ label: 'lark-bot/app-routing', heading: '本单工程', text: guidance })

  // 版本号与工程判定参与上下文指纹：同一章节换版、或同一单改判了工程，指纹都会变。
  const revisionFingerprint = ruleRevisions ? `${ruleRevisions.aiRulesRevision}:${ruleRevisions.larkBotRevision}` : 'unbound'
  const kindFingerprint = appKinds.map((item) => `${item.kind}<${item.via.join(',')}`).join(';') || 'unknown'

  return {
    ...classification,
    appKinds,
    sources,
    warnings,
    notes,
    contained,
    aiRulesRevision: ruleRevisions?.aiRulesRevision || null,
    larkBotRevision: ruleRevisions?.larkBotRevision || null,
    fingerprint: createHash('sha256').update(`${revisionFingerprint}\n${kindFingerprint}\n${sources.map((item) => `${item.path}#${item.section}:${item.sha256}`).join('\n')}`).digest('hex').slice(0, 16),
    excerpts,
    text: excerpts.map((item) => item.text).join('\n\n'),
    alwaysText: alwaysExcerpts.map((item) => item.text).join('\n\n'),
  }
}

/**
 * 系统层里的 Acme 常驻规则（路由表 always：Conflict Resolution、分层 Overview）：只看 ~/.ai-rules 已提交的版本，跟任务无关，
 * 同一版 ai-rules 下逐字相同（lib/lark-worker-prompts buildWorkerSystemPrompt 的 alwaysRules 默认读它，11-29 复查 P9）。路由 / 规则读不到返回 ''（体检 rule-routes 报）。
 * 有了系统层的提示不再在 user 里拼 ruleContext.alwaysText（buildTaskPromptParts 看 systemLayer，buildAnalysisPrompt 看 alwaysInSystem：claude 分析带系统层）。
 */
export const ALWAYS_RULES_HEADING = '## Acme 常驻规则（~/.ai-rules 路由表 always，跨任务不变；本单工程 / 场景的规则在 user 消息里）'
export const alwaysRulesBlock = ({ build = buildFocusedRuleContext } = {}) => {
  try {
    const originalWarn = console.warn
    let context
    console.warn = () => {}
    try {
      context = build({ taskText: '' })
    } finally {
      console.warn = originalWarn
    }
    return context.alwaysText ? `${ALWAYS_RULES_HEADING}\n\n${context.alwaysText}` : ''
  } catch {
    return ''
  }
}

/** 分析之后范围定了：新判出的工程比开工时多，就带上新的规则；没多返回 null（沿用原来那份）。 */
export const rebuildRuleContextForScope = ({ previous, scopePaths = [], build = buildFocusedRuleContext, ...input }) => {
  if (!scopePaths.length) return null
  const known = new Set((previous?.appKinds || []).map((item) => item.kind))
  const next = build({ ...input, appEvidence: [...(input.appEvidence || []), ...scopePaths.map((path) => ({ path, via: 'analysis.scope' }))] })
  const added = next.appKinds.filter((item) => !known.has(item.kind))
  if (!added.length) return null
  const before = new Set((previous?.sources || []).map((item) => `${item.path}#${item.section}`))
  return { ...next, addedAfterAnalysis: next.sources.filter((item) => !before.has(`${item.path}#${item.section}`)).map((item) => ({ path: input.repoRoot && item.path.startsWith('acme-web/') ? join(input.repoRoot, item.path.slice('acme-web/'.length)) : item.path, section: item.section })), addedKinds: added.map((item) => item.kind) }
}

/** 续会话（实施接着分析的会话）的规则说明：分析后补判出了新工程就列出要补读的规则，否则 ''。 */
export const followUpRuleNote = (ruleContext) => {
  const added = ruleContext?.addedAfterAnalysis || []
  if (!added.length) return ''
  const lines = added.map((item) => `- ${item.path} · ${item.section}`)
  return `规则原文：分析阶段给过的照旧沿用。分析定下的范围涉及 ${(ruleContext.addedKinds || []).join(' / ')}（开工时没判出来），改之前先读这类工程的规则：\n${lines.join('\n')}`
}

// Claude Code 会自动加载仓库 CLAUDE.md 与 ~/.ai-rules/AGENT.md（经 ~/.claude/CLAUDE.md）：提示里再注入一遍只是白占上下文。
// 给 claude 执行器的提示剔掉这些章节，审计仍记完整 sources / fingerprint。纯函数。
// 「~/.ai-rules/AGENT.md 已自动加载」是宿主假设（靠本机 ~/.claude/CLAUDE.md 软链）：换台机器没这条软链就不剔，免得两头都没有常驻硬规则。
// --setting-sources 不影响这件事：它只管 settings.json / skills，`project` 下 claude 照样读 ~/.claude/CLAUDE.md（12-10 实测 2.1.340：
// 用执行器同一套参数在 worktree 里起会话，能逐字引出文件里的句子）。12-09 误以为不读、改成照常注入，L1 在上下文里成了两份，已撤。
export const AUTO_LOADED_RULE_LABELS = /(^|\/)CLAUDE\.md$|^~\/\.ai-rules\/AGENT\.md$/
const GLOBAL_RULE_LABEL = /^~\/\.ai-rules\/AGENT\.md$/
export const userClaudeMdHasHardRules = ({ home = homedir(), read = (path) => readFileSync(path, 'utf8') } = {}) => {
  try {
    return read(join(home, '.claude', 'CLAUDE.md')).split('\n').some((line) => line.trim() === L1_RULE_REF.heading)
  } catch {
    return false
  }
}
export const stripAutoLoadedRules = (ruleContext, { globalAutoLoaded = true } = {}) => {
  if (!ruleContext?.excerpts?.length) return ruleContext
  const isAutoLoaded = (item) => AUTO_LOADED_RULE_LABELS.test(item.label) && (globalAutoLoaded || !GLOBAL_RULE_LABEL.test(item.label))
  const kept = ruleContext.excerpts.filter((item) => !isAutoLoaded(item))
  const omitted = ruleContext.excerpts.filter(isAutoLoaded).map((item) => `${item.label}#${item.heading}`)
  return { ...ruleContext, text: kept.map((item) => item.text).join('\n\n'), omittedAutoLoaded: omitted }
}

