/**
 * 跑 AI 前预取任务引用的 Figma 设计稿、Lark 文档与 YApi 接口文档（从 lark-task-runner 拆出，体量预算）。
 *
 * 口径（10-22 / 10-23）：
 *   · 主消息（本条 / 被引用 / 负责人指示）里引用的读不到 → 实施任务 fail-closed 停在实施前（PR-02172 / PR-01644：不凭截图、不缺 PRD 硬做）；
 *   · 上下文（之前的群消息、话题其它回复）里的读不到 → 记 skipped，照常跑，提示里告诉 AI 哪些没读到；
 *   · 例外：YApi 返回「没有权限」不分主消息 / 上下文，实施任务一律停下报负责人去开权限（aven 11-16，lib/lark-yapi）；
 *   · 只读任务（代答提问）也预取（原来不预取，别人问「PRD 里怎么定的」bot 看不到 PRD），但永远不拦：
 *     读不到的一律记 skipped，照常回答并说明没读到。
 */

import { archiveReceivedDocs, archiveYapiDocs } from './lark-api-doc.mjs'
import { prefetchLarkDocs, taskReferencesLarkDocs } from './lark-doc.mjs'
import { prefetchFigmaSpec, taskReferencesFigma } from './lark-figma.mjs'
import { prefetchYapiDocs, taskReferencesYapi } from './lark-yapi.mjs'

const BLOCKS = {
  figma: {
    summary: '任务引用了 Figma 设计稿，但 Worker 无法读取设计稿规格，已停在实施之前等待处理（避免凭截图硬做）。',
    nextStep: '确认 Figma 链接可访问、node-id 正确，且 Worker 已配置有效的 FIGMA_API_KEY 后重试。',
  },
  larkDocs: {
    summary: '任务引用了 Lark 文档（PRD / Wiki），但 Worker 无法读取文档正文，已停在实施之前等待处理（避免缺 PRD 硬做）。',
    nextStep: '确认文档链接可访问、且 Worker 的 lark-cli 已授权（--as user）后重试。',
  },
  yapi: {
    summary: '任务引用了 YApi 接口文档，但 Worker 读不到接口契约，已停在实施之前等待处理（避免路径 / 字段 / 枚举靠猜）。',
    nextStep: '确认 YApi 链接可访问、~/.config/prd-to-commit/accounts.json 的 yapi 段账号能登录后重试。',
  },
}
// YApi 没权限（lib/lark-yapi isYapiPermissionDenied）单独一种停法：不是链接 / 网络问题，要负责人去开项目权限（aven 11-16）。
const yapiPermissionBlock = (denied) => {
  const projects = [...new Set(denied.map((item) => item.projectId).filter(Boolean))]
  const scope = projects.length ? `项目 ${projects.join('、')} ` : ''
  return {
    summary: `任务的 YApi 接口文档 bot 没有权限读（${scope}返回「没有权限」），已停在实施前（不靠猜路径 / 字段 / 枚举对接）。`,
    nextStep: `请给 bot 读 YApi 用的账号（~/.config/prd-to-commit/accounts.json 的 yapi 段）开 YApi ${scope}的查看权限，开好后回复本单让我接着做。`,
  }
}
// Figma token 过期 / 无效（lib/lark-figma isFigmaTokenFailure）单独一种停法：bot 自己的凭据，换 token 就好，不是设计稿权限（aven 11-20 PR-02698）。
const FIGMA_TOKEN_BLOCK = {
  summary: 'bot 读 Figma 用的 token 过期了（Figma 返回 Token expired），设计稿读不到，已停在实施前（不凭截图硬做）。',
  nextStep: '在 Figma → Settings → Security 生成新的个人访问令牌（勾 file_content:read），换掉 ~/.config/acme-lark/claude.env 里的 FIGMA_API_KEY，重启 bot 后回复本单让我接着做。',
}
const LABELS = { figma: 'Figma 设计稿', larkDocs: 'Lark 文档', yapi: 'YApi 接口文档' }

// 只读任务读不到也不拦：失败并进 skipped，按「读到了」交给提示（提示里列出 skipped）。
const softenForReadOnly = (result) => ({ ...result, ok: true, error: null, skipped: [...(result.skipped || []), ...(result.failures || [])], failures: [] })

// YApi 接口号常常只在截图里（oakley 发 YApi 页面截图说「这个接口有更新」，aven 11-19 PR-02374 7117 / 7147 连着两次）：
// 分类器看得到图，会把「YApi 7147 GET …」写进任务摘要 / 话题，预取连它们一起扫接口号（lib/lark-yapi yapiUrlsFromIds；补出来的读不到不拦）。
// 摘要接在正文后面，只给接口号用：正文里的链接照旧按主消息 / 上下文分 failures / skipped。
export const yapiTextOf = (task) => [task.text, task.summary, task.topic].filter((part) => typeof part === 'string' && part.trim()).join('\n【分类摘要】\n')

// 返回 { audit, notes, block }：audit 并进任务审计；notes 是要打的日志；block 非空 = 实施任务要停在实施前（{ summary, blockers, nextStep }）。
// 结果挂在 task.figmaSpec / task.larkDocs / task.yapiDocs 上（buildTaskPrompt 读）。deps 供单测注入。
export const prefetchTaskReferences = ({ task, readOnly, outDir, deps = {} }) => {
  const audit = {}
  const notes = []
  // 接口对接流程里对方回的 md、预取的 YApi，归档到 ~/.prd-cache/<项目>/api/ 下（lib/lark-api-doc）；归档失败不影响本单。
  const archive = (label, run) => {
    try {
      const saved = run()
      if (saved.length) notes.push(`${label} ${saved.length} 份已归档：${saved.map((item) => item.path || item).join('、')}`)
      return saved
    } catch (error) {
      notes.push(`${label}归档失败（不拦）：${String(error?.message || error).slice(0, 120)}`)
      return []
    }
  }
  const received = archive('对方回的对接文档', () => (deps.archiveReceivedDocs || archiveReceivedDocs)({ task }))
  if (received.length) audit.apiDocsReceived = received.map((item) => item.path)
  const steps = [
    ['figma', 'figmaSpec', taskReferencesFigma, deps.prefetchFigmaSpec || prefetchFigmaSpec, (r) => ({ urls: r.urls, specs: r.specs.map((s) => s.dir), skipped: r.skipped, ok: r.ok })],
    ['larkDocs', 'larkDocs', taskReferencesLarkDocs, deps.prefetchLarkDocs || prefetchLarkDocs, (r) => ({ urls: r.urls, docs: r.docs.map((d) => d.path), skipped: r.skipped, ok: r.ok })],
    ['yapi', 'yapiDocs', taskReferencesYapi, deps.prefetchYapiDocs || prefetchYapiDocs, (r) => ({ urls: r.urls, docs: r.docs.map((d) => d.path), skipped: r.skipped, ...(r.denied?.length ? { denied: r.denied.map((d) => d.url) } : {}), ok: r.ok })],
  ]
  for (const [kind, slot, references, fetch, toAudit] of steps) {
    const text = kind === 'yapi' ? yapiTextOf(task) : task.text
    if (!references(text)) continue
    let result = fetch({ text, outDir })
    if (!result.ok && readOnly) result = softenForReadOnly(result)
    task[slot] = result
    audit[kind] = toAudit(result)
    if (kind === 'yapi' && result.docs?.length) archive('YApi 契约', () => (deps.archiveYapiDocs || archiveYapiDocs)({ task, paths: result.docs.map((d) => d.path) }))
    if (result.skipped?.length) notes.push(`${LABELS[kind]} ${result.skipped.length} 份没读到（不拦）：${result.skipped.map((item) => item.url).join('、')}`)
    if (!result.ok) {
      const base = kind === 'yapi' && result.denied?.length ? yapiPermissionBlock(result.denied) : kind === 'figma' && result.tokenExpired ? FIGMA_TOKEN_BLOCK : BLOCKS[kind]
      return { audit, notes, block: { ...base, blockers: [result.error] } }
    }
  }
  return { audit, notes, block: null }
}
