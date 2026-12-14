/**
 * 接口对接文档（apiDoc）的轻量部分：系统层指针、结果字段校验与规整、目录约定与 user 段提示（lib/lark-api-doc 负责落盘、归档与发群）。
 * 拆出来是为了让结果校验 / outcome 规整 / 提示词只依赖这里，不把发送链路（lark-cli / lark-group-exit）带进来。
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { OUTBOUND_HEADINGS, headingTitle } from './lark-outbound-rules.mjs'
import { LARK_OUTBOUND_RULES, P2C_API_EVIDENCE_LIB, P2C_API_EVIDENCE_TOOL, importShared, larkRuntimeDir, prdCacheRoot } from './lark-paths.mjs'

const MAX_DOC_CHARS = 30000

// 系统层驾驶规则（跨任务不变）只留一行指针：什么时候写 apiDoc / apiBlocker、里面写什么、bot 怎么发，都在共用的规则文件里
//（~/.ai-rules/rules/lark-outbound.md，人 / PTC / bot 只有这一份，aven 11-14；会话可读目录见 lark-executor-dirs executorReadableDirs）。
// 字段的 JSON 结构与校验仍是 bot 自己的契约（下面的 apiDocError / apiBlockerError 与 schemas/）。
// 接口和 PRD 对不上怎么办（默认以 PRD 为准、写 decision 进给后端的清单）只在规则文件那一节（aven 11-27 PR-02653 定的已写进 lark-outbound.md），
// 这里不再另写一句覆盖（12-09 统一审查）。
export const API_OUTBOUND_POINTER = `接口对接 / 联调阻塞：要和后端对齐新接口 / 缺的字段、在等后端接口文档（修已有接口的前端 bug 不算），或对接主流程被后端报错卡住做不下去（复测不算）时，先读 ${LARK_OUTBOUND_RULES} 的「${headingTitle(OUTBOUND_HEADINGS.apiDoc)}」「${headingTitle(OUTBOUND_HEADINGS.apiBlocker)}」两节，再按它在结果顶层写 apiDoc / apiBlocker；不涉及填 null。
对接档不手写：按那一节用 \`node ${P2C_API_EVIDENCE_TOOL} check|run|render <需求号>\` 由当天重放的证据生成；依据只有阻塞 / 与接口文档不符 / 需要确认 / 与 PRD 不一致四类，猜的接口只能当问句，一期既有行为默认不是问题。`

// 等后端 / 等拍板不写成等待句（aven 11-19 PR-02698：回群写「需要后端部署后再测」「需要 Lena / aven 确认后另做」，210047 是 PRD 主功能却没做）。
// 规则正文只在 lark-outbound.md 那一节；这里只是系统层指针。
export const DIRECT_ASK_POINTER = `有项卡在别人身上（文档有了环境没有；行为没人明说）：先按 PRD / 项目群推，推得出就做，推不出也按最可能的读法先做；不写「需要 X 确认后另做」「部署后再测」，按 ${LARK_OUTBOUND_RULES}「${headingTitle(OUTBOUND_HEADINGS.directAsk)}」写进 followUps，@ 到人直接问。`

// 校验（结果文件 / 分析结果共用）：null 或 { markdown 非空串, ask 串或 null, askTo 串数组 }。返回错误文案，合法返回 null。
export const apiDocError = (value) => {
  if (value == null) return null
  if (typeof value !== 'object' || Array.isArray(value)) return 'apiDoc 必须是 { markdown, ask, askTo } 或 null'
  if (typeof value.markdown !== 'string' || !value.markdown.trim()) return 'apiDoc.markdown 必须是非空字符串'
  if (value.ask != null && typeof value.ask !== 'string') return 'apiDoc.ask 必须是字符串或 null'
  if (value.askTo != null && !(Array.isArray(value.askTo) && value.askTo.every((name) => typeof name === 'string'))) return 'apiDoc.askTo 必须是字符串数组'
  return null
}

// 规整：截上限、去空白；不合法 / 没写返回 null。
export const normalizeApiDoc = (value) => {
  if (apiDocError(value) || value == null) return null
  const ask = typeof value.ask === 'string' && value.ask.trim() ? value.ask.trim().slice(0, 600) : null
  const askTo = [...new Set((value.askTo || []).map((name) => String(name).trim().replace(/^@/, '')).filter(Boolean))].slice(0, 8)
  return { markdown: value.markdown.trim().slice(0, MAX_DOC_CHARS), ask, askTo }
}

// ── 每条问题都要有当天重放的证据（aven 11-17；格式 aven 11-18 改：不写「实测」结论、给入参 / 出参和测试账号）──────────────
// 对接档由 api-evidence render 从当天的重放结果生成；闸和渲染格式是同一份共用库（~/.ai-rules 的 api-evidence-lib），
// 本仓不抄正则：格式改了闸跟着改。这里只把它点名的缺口拼成给执行器看的一句（缺什么、怎么补）。
// 证据够不够格（没测成、不是今天的、请求了猜的路径）由那个工具自己的闸管，它不会把这种条目渲染进文档。
export const { DOC_BASES: API_DOC_BASES, docEvidenceGaps } = await importShared(P2C_API_EVIDENCE_LIB)

// 对接档里哪几条没有当天重放的证据：返回一句理由（点名第几条、缺什么），都齐了返回 null。
// forExecutor（缺省）再接上怎么补（跑哪几条命令）——那是给执行器的；私信负责人只要缺什么（aven 11-24 PR-02679：命令句被改成人话后
// 读着像「我先跑…再发」，其实没有下文）。
export const apiDocEvidenceGap = (markdown, { forExecutor = true } = {}) => {
  const gaps = docEvidenceGaps(markdown)
  if (!gaps.length) return null
  const how = forExecutor ? `对接档不手写：按 ${LARK_OUTBOUND_RULES} 的「${headingTitle(OUTBOUND_HEADINGS.apiDoc)}」，一条问题一个 case，先 \`node ${P2C_API_EVIDENCE_TOOL} run <需求号>\` 当天重放，再 \`render\` 生成整份` : ''
  if (gaps[0].n === null) return `对接档里${gaps[0].reason}，每条的证据无从核对。${how}`
  return `对接档${gaps.map((gap) => `第 ${gap.n} 条${gap.reason}`).join('；')}（标题行要写依据 ${API_DOC_BASES.join(' / ')}，说有问题的要附当天的请求和出参；没重放过就写成问句）。${how}`
}

// ── 接口阻塞（apiBlocker）：什么时候写、发成什么样见规则文件「接口联调阻塞」一节，这里只管字段校验与规整 ──
const BLOCKER_TITLE_MAX = 60
const BLOCKER_DETAIL_MAX = 3000
// 校验：null 或 { title 非空串, detail 非空串, askTo 串数组, screenshot 串或 null }。返回错误文案，合法返回 null。
export const apiBlockerError = (value) => {
  if (value == null) return null
  if (typeof value !== 'object' || Array.isArray(value)) return 'apiBlocker 必须是 { title, askTo, screenshot, detail } 或 null'
  for (const key of ['title', 'detail']) if (typeof value[key] !== 'string' || !value[key].trim()) return `apiBlocker.${key} 必须是非空字符串`
  if (value.askTo != null && !(Array.isArray(value.askTo) && value.askTo.every((name) => typeof name === 'string'))) return 'apiBlocker.askTo 必须是字符串数组'
  if (value.screenshot != null && typeof value.screenshot !== 'string') return 'apiBlocker.screenshot 必须是字符串或 null'
  return null
}
export const normalizeApiBlocker = (value) => {
  if (apiBlockerError(value) || value == null) return null
  const askTo = [...new Set((value.askTo || []).map((name) => String(name).trim().replace(/^@/, '')).filter(Boolean))].slice(0, 8)
  const screenshot = typeof value.screenshot === 'string' && value.screenshot.trim().startsWith('/') ? value.screenshot.trim() : null
  return { title: value.title.trim().replace(/\s+/g, ' ').slice(0, BLOCKER_TITLE_MAX), askTo, screenshot, detail: value.detail.trim().slice(0, BLOCKER_DETAIL_MAX) }
}

// 结果顶层 images：要给人看的截图（aven 11-23 PR-02698：Lena 要 pre 截图，bot 说「发不了图」把活推给 aven）。
// 本地绝对路径、图片后缀、文件在，最多 4 张、去重；不合格的丢掉，一张都没有给 null。
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i
export const RESULT_IMAGES_MAX = 4
export const normalizeResultImages = (value, { exists = existsSync } = {}) => {
  if (!Array.isArray(value)) return null
  const paths = [...new Set(value.filter((item) => typeof item === 'string').map((item) => item.trim()))]
    .filter((path) => path.startsWith('/') && IMAGE_EXT_RE.test(path) && exists(path))
    .slice(0, RESULT_IMAGES_MAX)
  return paths.length ? paths : null
}

export const PROJECT_RE = /^[A-Z]+-\d+$/
export const MD_FILE_RE = /\.(?:md|markdown)$/i

export const hasProject = (task) => PROJECT_RE.test(String(task?.project || ''))
// 对接目录（三个子目录的共同父目录）：有项目号放 prd-cache（跨任务同一份，prd-to-commit 也读得到）；没有放运行态目录按任务分。
export const apiDirFor = (task, { root = prdCacheRoot, runtimeDir = larkRuntimeDir } = {}) =>
  hasProject(task) ? join(root, task.project, 'api') : join(runtimeDir, 'api-docs', String(task?.id || 'adhoc').replace(/[^\w-]/g, '_'))
export const apiDocPathFor = (task, opts = {}) => join(apiDirFor(task, opts), 'bot', 'api-integration.md')
const listMd = (dir) => (existsSync(dir) ? readdirSync(dir).filter((name) => MD_FILE_RE.test(name)).sort() : [])

// user 段（只本轮成立）：已有上一版就指给 AI 读；对方回过的 md / 预取过的 YApi 也指出来。
// ask 怎么写指回规则文件「接口对接」一节（aven 11-27：一两行人话，不套固定句式）。
export const apiDocPromptBlock = (task, opts = {}) => {
  const path = apiDocPathFor(task, opts)
  if (!existsSync(path)) return ''
  const dir = apiDirFor(task, opts)
  const received = listMd(join(dir, 'backend'))
  const yapi = listMd(join(dir, 'yapi'))
  return [
    `接口对接文档（上一版已发到话题）：${path}。涉及接口对接就先读它，对方有新答复（md 文件 / YApi 链接）就据此更新，apiDoc.markdown 给更新后的整份（只留还要后端答的问题，答复了的删掉；前端做了什么、走查结果不写进对接档，aven 11-16）；还要后端补的，ask 写一两行对他说的人话：第一行是话题收起时别人看到的那句，说清是哪块功能、要他看 / 定什么（把这版问题的要点点出来，不是只报个数），不写 @、不套「接口对接：…还有 N 个问题需要你支持」「请直接回复我 md 或 YApi 文档」这类固定句（写法和例子见规则那一节，aven 11-27）。`,
    received.length ? `对方回过的对接文档（${join(dir, 'backend')}）：${received.join('、')}。` : '',
    yapi.length ? `预取过的 YApi 契约（${join(dir, 'yapi')}）：${yapi.join('、')}。` : '',
  ].filter(Boolean).join('\n')
}
