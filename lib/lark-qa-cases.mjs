/**
 * QA 测试用例实跑（aven 11-16「拿到 QA 给的测试用例后……在对应的需求里全量跑一下有关 web 端的用例，报告跑的结果私发我」）——纯函数部分：
 *   · 认指令：负责人私信 / @bot「PR-xxxx 跑用例 <用例文档链接>」、「PR-xxxx 重跑没过的用例」；
 *   · 拆用例：QA 文档里的 mermaid 脑图（逐行缩进：分组 → `TC-xx-NNN 标题 P0` → `步骤 …` → `预期 …`），拆不出再按整段文本兜底；
 *   · 切批 + 建任务：准备活动（共用夹具）、用例检查（对照 PRD / 实现）、执行批（每批 ≤ BATCH_SIZE 条）三种系统任务，
 *     契约都是实测（verification，不改代码），带 qaRun 标记；去向表「QA 用例实跑」一行全静默，结论由编排器汇总后私信；
 *   · 推进：advanceQaRun 只算「这一轮该做什么」（排哪些任务、收哪些结果、发什么私信），读写落盘在 lib/lark-qa-run.mjs；
 *   · 汇总：每条用例一个结论（符合预期 / 不符合预期 / 没跑通 / web 上验不了 / 待验证），渲染成报告 markdown。
 * 和 PRD 冲突以 PRD 为准（aven 11-16「出现冲突时以 PRD 为准，并标出来」）：用例检查先出「用例写错」清单（每条：按 PRD 应为 / QA 写的 / 依据），
 * 执行批等它出来才排，冲突的用例在批次正文里带上 PRD 的预期、按 PRD 判；报告第一行、冲突一节、各表的测试点都标【按 PRD】。
 * 并行（aven 11-16「任务能并行的尽可能并行」）：准备活动和用例检查同时开；准备活动收口后执行批按并行位（lane）同时跑，
 * 每个并行位一个独立工作目录（worker 按工作目录串行，同目录排队）；一批收口立刻补下一批，不整批等。
 */

import { join } from 'node:path'

import { extractLarkDocUrls } from './lark-doc-url.mjs'
import { ptcEnvSitesOf, readPtcSites } from './lark-env-sites.mjs'
import { ENV_LOGIN_TOOL, P2C_ADMIN_SPEC_DOC, P2C_SELFTEST_TOOL, larkEnvLoginDir, prdCacheRoot } from './lark-paths.mjs'
import { homeChatIdFor } from './lark-outbound-routes.mjs'
import { PROJECT_ID_RE } from './lark-project-id.mjs'
import { deriveContract } from './lark-task-contract.mjs'
import { isInFlight } from './lark-task-status.mjs'

export const QA_RUN_ENV = 'dev' // 后端环境：dev（dev 业务写全放开）
// 跑在哪（aven 11-16「在本地跑。发集成环境时会设置 ingress」）：dev / test 的 nginx 还没把 /campaign 这类二期新路由转给 web-next，
// 已部署站点打开的是旧站页面，结论不作数——默认 local：业务仓 worktree（~/github/<需求号>，当前代码含未提交的改动）起 dev server、连 dev 后端，
// selftest 本地模式跑；配好 ingress 后 config.qaRun.target = 'deployed' 改回打已部署的 dev。
export const QA_RUN_TARGETS = ['local', 'deployed']
export const qaRunTargetOf = (config = {}) => (QA_RUN_TARGETS.includes(config.qaRun?.target) ? config.qaRun.target : 'local')
const isLocal = (run) => (run.target || 'deployed') === 'local'
export const targetLabel = (run) => (isLocal(run) ? `本地（${QA_RUN_ENV} 后端）` : QA_RUN_ENV)
export const BATCH_SIZE = 6 // 一批几条：单次会话 30 分钟上限，每条要写 spec + 跑，6 条留余量
export const DEFAULT_MAX_PARALLEL = 3 // 同时在跑的执行批（worker 并发默认 3；config.qaRun.maxParallel 可改）

// ── 指令 ──────────────────────────────────────────────────

// 只认整句固定命令（bot 回话里告诉过的写法）：「PR-xxxx 跑用例 <链接>」「PR-xxxx 重跑没过的用例」，@、链接不算话。
// 带了别的话的（「PR-02374 把测试用例跑一下」）交分类器读成 command（qa_run / qa_rerun），落地调同一个 lib/lark-qa-run runQaDirective。
// 11-21 前在句子里找「跑 / 执行 … 用例」「重跑 … 没过」（RUN_RE / RERUN_RE），代码替模型读人话（docs/plan/plan-next-2026-11-20.md 第 2 步）。
const QA_RUN_COMMAND_RE = new RegExp(`^(${PROJECT_ID_RE.source})\\s*跑用例$`, 'i')
const QA_RERUN_COMMAND_RE = new RegExp(`^(${PROJECT_ID_RE.source})\\s*重跑没过的用例$`, 'i')

/** 「PR-xxxx 跑用例 <链接>」→ { mode:'run', projectId, docUrl|null }；「PR-xxxx 重跑没过的用例」→ { mode:'rerun', projectId }；别的 → null。 */
export const parseQaRunDirective = (text) => {
  const raw = String(text || '').replace(/<at\b[^>]*>[\s\S]*?<\/at>/g, ' ').replace(/<[^>]+>/g, ' ')
  const bare = raw.replace(/https?:\/\/\S+/g, ' ').replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim().replace(/[。.!！]+$/, '')
  const run = QA_RUN_COMMAND_RE.exec(bare)
  if (run) return { mode: 'run', projectId: run[1].toUpperCase(), docUrl: extractLarkDocUrls(raw)[0] || null }
  const rerun = QA_RERUN_COMMAND_RE.exec(bare)
  return rerun ? { mode: 'rerun', projectId: rerun[1].toUpperCase() } : null
}

// ── 拆用例 ────────────────────────────────────────────────

const CASE_HEAD_RE = /^(TC-[A-Za-z0-9]+-\d+)\s+(.+?)\s+(P[0-3])$/
const STEP_RE = /^步骤[:：\s]\s*(.+)$/
const EXPECT_RE = /^预期[:：\s]\s*(.+)$/
const FLAT_CASE_RE = /(TC-[A-Za-z0-9]+-\d+)\s+((?:(?!TC-)\S){1,40}(?:\s(?:(?!TC-)\S){1,40}){0,3}?)\s+(P[0-3])\s+步骤[:：\s]\s*(.+?)\s+预期[:：\s]\s*(.+?)(?=\s+TC-[A-Za-z0-9]+-\d+\s|$)/g

const moduleOf = (id) => id.split('-')[1].toUpperCase()

// 另一种脑图写法（11-27 PR-02679 QA 文档）：根节点 root((主题)) 下「标题【P1】【资金风险】」一条用例，子节点
// 「前置 …」「步骤 …」「预期 …」「关键校验 …」「结果 待执行填写」；没有 TC 编号，按第几张脑图、第几条生成 TC-M<NN>-<NNN>（模块 = 那张脑图）。
const ROOT_RE = /^root\(\((.+)\)\)$/
const TAGGED_HEAD_RE = /^([^【】]{1,40}?)\s*((?:【[^【】]{1,12}】)+)$/
const PRIORITY_TAG_RE = /【(P[0-3])】/
const PRE_RE = /^前置[:：\s]\s*(.+)$/
const CHECK_RE = /^关键校验[:：\s]\s*(.+)$/
const RESULT_RE = /^结果[:：\s]/
const pad = (value, size) => String(value).padStart(size, '0')
const WHITEBOARD_END = '\u0000whiteboard-end\u0000'

/**
 * 用例文档正文（docs +fetch 的 content，脑图是 <whiteboard type="mermaid"> 里的逐行缩进文本）→ [{ id, title, priority, steps, expect, group }]。
 * 认两种脑图写法：「TC-xx-NNN 标题 P0」+ 步骤 / 预期；或根节点下「标题【P1】」+ 前置 / 步骤 / 预期 / 关键校验（编号自动生成，见 ROOT_RE 上方）。
 * 先按行拆（分组 = 用例上方最近的一行普通节点）；一条都拆不出再按整段文本兜底（用例写成段落 / 表格的）。编号重复的留第一条。
 */
export const parseQaCases = (content) => {
  // 脑图结束处留个记号：标签写法只在脑图里认，出了脑图正文里带【P1】的字不算用例
  const text = String(content || '').replace(/<\/whiteboard>/g, `\n${WHITEBOARD_END}\n`).replace(/<[^>]+>/g, '\n').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  const cases = []
  let group = null
  let current = null
  let mindmapNo = 0 // 第几张有标签用例的脑图（生成编号用；只放概览、没有用例的脑图不占号）
  let inMindmap = false
  let mapCounted = false
  let seq = 0
  let rootTitle = null
  let pre = ''
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    if (line === WHITEBOARD_END) {
      inMindmap = false
      current = null
      continue
    }
    const root = line.match(ROOT_RE)
    if (root) {
      inMindmap = true
      mapCounted = false
      seq = 0
      rootTitle = root[1].trim()
      current = null
      continue
    }
    const tagged = inMindmap ? line.match(TAGGED_HEAD_RE) : null
    const priority = tagged && tagged[2].match(PRIORITY_TAG_RE)
    if (priority) {
      if (!mapCounted) {
        mindmapNo += 1
        mapCounted = true
      }
      seq += 1
      pre = ''
      const extra = tagged[2].replace(PRIORITY_TAG_RE, '')
      current = { id: `TC-M${pad(mindmapNo, 2)}-${pad(seq, 3)}`, title: `${tagged[1].trim()}${extra}`, priority: priority[1], steps: '', expect: '', group: rootTitle }
      cases.push(current)
      continue
    }
    if (current && /^TC-M\d+-/.test(current.id)) {
      const before = line.match(PRE_RE)
      if (before) { pre = before[1].trim(); continue }
      const check = line.match(CHECK_RE)
      if (check) { current.expect = current.expect ? `${current.expect}；关键校验：${check[1].trim()}` : `关键校验：${check[1].trim()}`; continue }
      if (RESULT_RE.test(line)) continue
    }
    const head = line.match(CASE_HEAD_RE)
    if (head) {
      current = { id: head[1].toUpperCase(), title: head[2].trim(), priority: head[3].toUpperCase(), steps: '', expect: '', group }
      cases.push(current)
      continue
    }
    const step = line.match(STEP_RE)
    if (step && current) { current.steps = pre && /^TC-M\d+-/.test(current.id) ? `前置：${pre}；${step[1].trim()}` : step[1].trim(); continue }
    const expect = line.match(EXPECT_RE)
    if (expect && current) { current.expect = current.expect ? `${expect[1].trim()}；${current.expect}` : expect[1].trim(); continue }
    current = null
    if (line === 'mindmap' || /^root\(\(/.test(line) || line.length > 30 || /TC-/.test(line)) continue
    group = line
  }
  const parsed = cases.filter((item) => item.steps || item.expect)
  const list = parsed.length ? parsed : [...text.replace(/\s+/g, ' ').matchAll(FLAT_CASE_RE)].map((m) => ({ id: m[1].toUpperCase(), title: m[2].trim(), priority: m[3].toUpperCase(), steps: m[4].trim(), expect: m[5].trim(), group: null }))
  const seen = new Set()
  return list.filter((item) => (seen.has(item.id) ? false : seen.add(item.id)))
}

/** QA 文档开头「需求文档：<链接>」→ PRD 链接（给用例检查预取最新版 PRD）；没有给 null。 */
export const findPrdUrl = (content) => {
  const match = String(content || '').match(/需求文档[\s\S]{0,200}?href="(https?:\/\/[^"]+)"/) || String(content || '').replace(/<[^>]+>/g, ' ').match(/需求文档[:：\s]*(https?:\/\/\S+)/)
  return match ? extractLarkDocUrls(match[1])[0] || null : null
}

/** 用例检查 detailDoc 的「## 用例写错」一节 → { <编号>: 那一行（按 PRD 应为 … ；QA 写的 … ；依据 …）}。一行提到几条编号就几条都算。 */
export const parseConflicts = (detailDoc) => {
  const section = String(detailDoc || '').split(/^##\s+/m).find((part) => /^用例写错/.test(part))
  const conflicts = {}
  for (const line of String(section || '').split('\n').slice(1)) {
    const text = line.replace(/^\s*[-*\d.、]+\s*/, '').trim()
    for (const id of new Set((text.match(/TC-[A-Za-z0-9]+-\d+/gi) || []).map((value) => value.toUpperCase()))) conflicts[id] ||= text
  }
  return conflicts
}

/** 按模块（编号第二段）顺序切批，模块内每 size 条一批；不跨模块拼批（同模块的用例多半共用页面 / 数据）。 */
export const planBatches = (cases, size = BATCH_SIZE) => {
  const byModule = new Map()
  for (const item of cases) byModule.set(moduleOf(item.id), [...(byModule.get(moduleOf(item.id)) || []), item.id])
  const batches = []
  for (const ids of byModule.values()) for (let i = 0; i < ids.length; i += size) batches.push(ids.slice(i, i + size))
  return batches.map((ids, index) => ({ index, ids }))
}

// ── 任务 ──────────────────────────────────────────────────

// 一轮的落盘目录：建轮时定好写进 run.dir（测试可指到临时目录），老状态没有就按默认推。
export const runDirOf = (run) => run.dir || join(prdCacheRoot, run.projectId, 'qa-run', run.id)
export const laneDirOf = (run, lane) => join(runDirOf(run), `lane-${lane}`)
export const casesFileOf = (run) => join(runDirOf(run), 'cases.md')
// 本地模式 spec 叫 qa-<编号>（不 export deployed，后台 spec 带 deployed = true 本地模式会跳过）；已部署模式沿用 deployed-qa-<编号>。
// 只读会话能写的 spec 名见 lark-ai-executor DEPLOYED_SPEC_EDIT_RULES。
const specOf = (run, id) => `${isLocal(run) ? 'qa' : 'deployed-qa'}-${id.toLowerCase()}`
const caseLine = (item, conflict = null) => `- ${item.id} ${item.title}（${item.priority}${item.group ? `，${item.group}` : ''}）｜步骤：${item.steps || '（没写）'}｜预期：${item.expect || '（没写）'}${conflict ? `｜⚠ 与 PRD 冲突，按 PRD 判：${conflict}` : ''}`
export const renderCasesFile = (run) => [`# ${run.projectId} QA 用例（${run.cases.length} 条，来源 ${run.docUrl || '—'}）`, '', ...run.cases.map((item) => caseLine(item))].join('\n')

// 建轮时记下的站点（lib/lark-qa-run，配置合并后的 envSites）；老状态没记就按 PTC browser-sites.json 现取（lib/lark-env-sites）
const site = (run) => run.envSite || ptcEnvSitesOf(readPtcSites())[QA_RUN_ENV] || `${QA_RUN_ENV} 站点（PTC browser-sites.json 读不到）`
const loginLines = (run) => (isLocal(run) ? [
  `本地跑：业务仓 worktree ~/github/${run.projectId}（当前代码，含未提交的改动）起 dev server、连 ${QA_RUN_ENV} 后端；\`node ${P2C_SELFTEST_TOOL} ${run.projectId} --only <spec 名>\` 自己起 dev server、自己登录（本地自测号），不用 env-login。`,
  `spec 写在 ${join(prdCacheRoot, run.projectId, 'browser-specs')}/：C 端按需求页所在的站写 site（活动页 site='web-next'，本地按活动 ID 打开 goto('/zh-CN/campaign/<活动ID>')），后台 site='admin'；auth=true、不 mock、不 strictWrites（${QA_RUN_ENV} 业务写真实写入）；本地模式不要 export deployed = true（那是已部署专用，本地会跳过）。复用同目录 _admin.mjs 的填表助手（不用它的 mock / 假 token）。`,
] : [
  `登录：C 端 \`node ${ENV_LOGIN_TOOL} --env ${QA_RUN_ENV}\`（bot 专用号，会话 ${join(larkEnvLoginDir, `${QA_RUN_ENV}.c-session.json`)}）；后台 \`node ${ENV_LOGIN_TOOL} --env ${QA_RUN_ENV}-admin\`（照它输出的说明做，后台域名 cmsadmin.<域>）。`,
  `跑 spec：\`node ${P2C_SELFTEST_TOOL} ${run.projectId} --deployed --env ${QA_RUN_ENV} --expect-commit none --only <spec 名>\`（测的是环境上已部署的版本，不拿本机 worktree 的提交去核）；spec 写法照 ${P2C_ADMIN_SPEC_DOC}（后台 site='admin' 且 export deployed = true；C 端活动页 site='web-next'），复用 ${join(prdCacheRoot, run.projectId, 'browser-specs')}/_admin.mjs 的填表助手（不用它的 mock / 假 token）。`,
])

const fixtureLine = (run) => (run.fixture?.none ? '本需求没有共用的准备活动（准备步骤判了不用）：要的数据各条自己造，造不出来记没跑通并写卡在哪。' : run.fixture?.activityId
  ? `共用准备活动：ID ${run.fixture.activityId}${isLocal(run) ? `，C 端本地 /zh-CN/campaign/${run.fixture.activityId}` : run.fixture.slug ? `，C 端 ${site(run)}/zh-CN/campaign/${run.fixture.slug}` : ''}${run.fixture.status ? `（${run.fixture.status}）` : ''}。只读着用；要改它状态 / 配置的用例（编辑、提审、审核、驳回、下线、删除、复制、改时间）自己另建 bot-qa-<编号> 活动，用完删掉。`
  : `没有共用准备活动（${run.fixture?.note || '没建成'}）：需要现成活动的用例自己建 bot-qa-<编号> 活动，建不起来就记没跑通并写卡在哪。`)

const fixtureText = (run) => [
  `QA 用例实跑 ${run.projectId} 的准备步骤（${targetLabel(run)}）：在后台建一个后面用例共用的活动（落在 ${QA_RUN_ENV} 后端），并确认 C 端能打开。`,
  `先看用例清单 ${casesFileOf(run)}：用例要的不是现成的运营活动（不是活动 / 任务 / 奖励类需求，如报表、流水、列表页）就不建，report.items 只写一项 name「准备活动」mark na、note「prepared=none <一句为什么>」，到此为止。`,
  ...loginLines(run),
  run.prevFixture?.activityId ? `上轮的准备活动 ID ${run.prevFixture.activityId}${run.prevFixture.slug ? `（slug ${run.prevFixture.slug}）` : ''}：先在后台列表查它，还是「进行中」就直接复用，不重建。` : null,
  `否则写 / 复用 ${specOf(run, 'fixture')}.mjs（browser-specs 目录，已有就先读它的头注释照着用）：后台新建活动「bot-qa-<月日>」，活动时间从现在到 7 天后（UTC+0），活动链接 bot-qa-<月日>-<4 位随机>，参与对象全部用户，至少一个单一任务（交易量条件 + 卡券奖励），能配就配一个抽奖玩法奖池；走完五步 → 提交审核 → 审核通过 → 立即发布；再打开 C 端活动页确认看得到（${isLocal(run) ? '本地 /zh-CN/campaign/<活动ID>' : `${site(run)}/zh-CN/campaign/<slug>`}）。页面上走不通的那一步可以用 env-login --curl 调后台接口补，补了在 note 里说；某种任务类型后端存不进去就换一种能存的，在 note 里写明。`,
  'report.items 只写一项：name「准备活动」；建成 mark ok，note 写「activityId=<活动ID> slug=<活动链接> 状态=<后台状态>」；没建成 mark not_usable，note 第一句写卡在哪一步 + 后端 code / msg。',
].filter(Boolean).join('\n')

const checkText = (run) => [
  `QA 用例检查 ${run.projectId}：对照 PRD 和本单的实际实现，看 QA 的用例有没有漏、有没有写错。只读，不上环境。实跑要等这份结论：和 PRD 冲突的用例按 PRD 判。`,
  run.prdUrl ? `PRD（以这份最新版为准）：${run.prdUrl} 。` : null,
  `用例全文：${casesFileOf(run)}（${run.cases.length} 条，来源 ${run.docUrl || '—'} ）。PRD 缓存与本单资料：${join(prdCacheRoot, run.projectId)}/（checklist.md、plan.md、inputs/ 等）；本单实现：业务仓里本需求的提交（git log --all --grep ${run.projectId}）。`,
  'detailDoc 写 markdown，三节：',
  '「## 漏测」PRD / 实现里有、用例没覆盖的，每条写依据（PRD 原句或文件路径）。',
  '「## 用例写错」只列预期（或步骤）和 PRD 真对不上的；QA 写得粗、没写全、PRD 没说的不算。一条一行、行首写编号：「- <编号>：按 PRD 应为 <预期>；QA 写的「<原话>」；依据 <PRD 原句>」。QA 文档里说评审 / 需求群已确认改过的也按 PRD 判，在行末加「（QA 称评审已改：<编号>）」。和实现对不上但和 PRD 一致的不列这里。',
  '「## 实现多出来的」代码做了、PRD 没写的行为。',
  '哪节没有写「无」。report.items 三项（漏测 / 用例写错 / 实现多出来的），mark 一律 na，note 写条数。',
].filter(Boolean).join('\n')

const batchText = (run, batch, cases) => [
  `QA 用例实跑 ${run.projectId} 第 ${batch.index + 1}/${run.batches.length} 批（${targetLabel(run)}，用例文档 ${run.docUrl || '—'} ）：把下面 ${cases.length} 条逐条照步骤真做、按预期判。`,
  fixtureLine(run),
  ...loginLines(run),
  `1. 每条先判能不能在 web 上验（C 端${isLocal(run) ? '本地起的站' : ` ${site(run)}`}或后台）：App 专属、纯服务端（幂等 / 并发 / 越权接口）、要等时间（T+1、定时、自然到期）、要多个真人账号同时参与、依赖 QA 文档里待确认项的不跑，mark na，note 开头写类别【App】【服务端】【要等时间】【要多账号】【待确认】再写一句原因。单个测试号能造出来的数据自己造——${QA_RUN_ENV} 业务写放开，用测试币下单 / 划转、报名、完成任务条件都可以（aven 11-14「要测就尽可能真实操作」），不要因为「要交易」就跳过；造了什么写进 note，余额不够造不出来才按没跑通记。`,
  `2. 能验的每条一个 spec：browser-specs/${specOf(run, '<编号>')}.mjs（已有就复用、坏了就修），step 就是用例步骤、断言就是预期；写完一条就 --only 这一条跑（一次命令只跑一条、Bash 超时给足 10 分钟，单次命令有时长上限），挂了看报告和截图改 spec 再跑，同一条最多改两次，还不行按没跑通记。`,
  '3. 标了「⚠ 与 PRD 冲突」的按 PRD 的预期判、不按 QA 写的；note 开头写【按 PRD】。',
  '4. report.items 每条用例一项、不漏不并：name「<编号> <测试点>」；符合预期 ok；不符合预期 not_usable（note：预期 …，实际 …；截图 <路径>）；没跑通 not_done（note 写卡在哪：登录 / 后端 code / 找不到元素 / 缺数据）；web 上验不了 na。',
  '5. 只跑本批这几条，不改业务代码、不发消息。',
  '本批用例：',
  ...cases.map((item) => caseLine(item, run.conflicts?.[item.id] || null)),
].filter(Boolean).join('\n')

/** 建一个 QA 实跑的系统任务（kind：fixture / check / batch）。去处是负责人私信、全静默（去向表 qa_run 行），结论由编排器收。 */
export const buildQaTask = ({ run, kind, batch = null, lane = null, config = {}, now = Date.now() }) => {
  const cases = batch ? batch.ids.map((id) => run.cases.find((item) => item.id === id)).filter(Boolean) : []
  const text = kind === 'fixture' ? fixtureText(run) : kind === 'check' ? checkText(run) : batchText(run, batch, cases)
  // 补排的用例检查另起编号（check2…）：旧那张可能还在跑，同号会被它的旧结论盖掉
  const suffix = kind === 'batch' ? `b${batch.index + 1}` : kind === 'check' && run.checkAttempt > 1 ? `check${run.checkAttempt}` : kind
  const base = {
    id: `qa-${run.id}-${suffix}`,
    source: 'system',
    chatId: homeChatIdFor({ kind: 'qa_run', config }) || null,
    chatType: 'p2p',
    messageId: null,
    replyTarget: null,
    threadRootId: null,
    operator: config.notifyOpenId || null,
    project: run.projectId,
    projectTitle: null,
    text,
    summary: `QA 用例实跑 ${run.projectId}：${kind === 'batch' ? `第 ${batch.index + 1} 批` : kind === 'fixture' ? '准备活动' : '用例检查'}`,
    attachments: [],
    addressedToBot: true,
    fromPrincipal: true,
    status: 'queued',
    // 契约直接定成实测（同部署复测，不过分类器）：交付的是实测结论，不改代码。
    intake: { classification: { decision: 'question', deliverable: 'verification', forMe: true } },
    // lane：执行批 / 准备活动在独立工作目录跑（lark-work-context），worker 才会并行；用例检查要读业务仓，走默认只读目录。
    qaRun: { runId: run.id, kind, ...(batch ? { batch: batch.index } : {}), ...(lane !== null ? { cwd: laneDirOf(run, lane) } : {}) },
    createdAt: new Date(now).toISOString(),
  }
  return { ...base, contract: deriveContract(base) }
}

// ── 收结果 ────────────────────────────────────────────────

// 那单跑完了没有（不在飞就能读结果）。故意不用 isSettled：这里只读它写下的结果，回执送没送达 / 欠不欠一轮重跑不影响读。
const taskRunOver = (task) => !task || !isInFlight(task.status)
const reportItems = (task) => task?.outcome?.report?.items || []
const failReason = (task) => (!task ? '任务记录没了' : String(task.outcome?.summary || task.outcome?.blockers?.[0] || task.error || task.status).replace(/\s+/g, ' ').slice(0, 120))

/** 准备活动任务 → { ok, activityId, slug, status, note }；判了本需求不用（note 写 prepared=none）→ { ok: false, none: true, note }。 */
export const readFixture = (task) => {
  const item = reportItems(task).find((entry) => /准备活动/.test(entry.name)) || reportItems(task)[0]
  const note = String(item?.note || '')
  if (/prepared\s*=\s*none/i.test(note)) return { ok: false, none: true, activityId: null, slug: null, status: null, note: note.replace(/prepared\s*=\s*none\s*/i, '').slice(0, 160) || '本需求不用' }
  const activityId = note.match(/activityId\s*[=:：]\s*([^\s,，;；]+)/i)?.[1] || null
  const slug = note.match(/slug\s*[=:：]\s*([^\s,，;；]+)/i)?.[1] || null
  const status = note.match(/状态\s*[=:：]\s*([^\s,，;；]+)/)?.[1] || null
  const ok = item?.mark === 'ok' && Boolean(activityId)
  return { ok, activityId, slug, status, note: ok ? null : (note || failReason(task)).slice(0, 160) }
}

/** 执行批任务 → { <编号>: { mark, note } }；本批没回的条目记没跑通。mark 用 report 的口径（ok / not_usable / not_done / na / unverified）。 */
export const readBatchResults = ({ task, ids }) => {
  const byId = {}
  for (const item of reportItems(task)) {
    const id = String(item.name).match(/TC-[A-Za-z0-9]+-\d+/i)?.[0]?.toUpperCase()
    if (id && ids.includes(id) && !byId[id]) byId[id] = { mark: item.mark === 'remark' ? 'not_done' : item.mark, note: item.note || '' }
  }
  const missing = task?.status === 'done' ? '这批会话没回这条的结论' : `这批没跑完（${failReason(task)}）`
  return Object.fromEntries(ids.map((id) => [id, byId[id] || { mark: 'not_done', note: missing }]))
}

// ── 推进 ──────────────────────────────────────────────────

/**
 * 一轮该做什么（纯函数）。run：落盘状态；getTask(id)：取任务。返回 { run（新状态）, enqueue: [任务], notes: [私信正文], finished: bool, close: [不是 done 的、收完要结单的任务 id] }。
 * 阶段：new（刚建）→ prepare（准备活动 + 用例检查已排）→ batches（准备活动收口后按并行位补批）→ report（全部收齐，等出报告）。
 */
export const advanceQaRun = ({ run, getTask, config = {}, now = Date.now() }) => {
  const next = { ...run, results: { ...(run.results || {}) }, lanes: { ...(run.lanes || {}) } }
  const enqueue = []
  const notes = []
  const close = []
  const settle = (taskId) => {
    const task = getTask(taskId)
    if (task && task.status !== 'done') close.push(taskId)
    return task
  }
  // new：刚建的轮（指令或 scripts/lark-qa-run.mjs 写的状态文件），这一轮排准备活动 + 用例检查、私信开跑。任务只由这里排，建轮的一方不碰任务。
  if (next.stage === 'new') {
    const fixture = buildQaTask({ run: next, kind: 'fixture', lane: 'fixture', config, now })
    enqueue.push(fixture)
    next.fixtureTaskId = fixture.id
    if (!next.checkDone) {
      const check = buildQaTask({ run: next, kind: 'check', config, now })
      enqueue.push(check)
      next.checkTaskId = check.id
    }
    next.stage = 'prepare'
    notes.push(sayQaRunStart(next))
    return { run: next, enqueue, notes, close, finished: false }
  }
  // 用例检查单丢了（没登记 / 被清掉，或人工置空要求重查）：补排一张
  if (!next.checkDone && !next.checkTaskId) {
    next.checkAttempt = (next.checkAttempt || 1) + 1
    const check = buildQaTask({ run: next, kind: 'check', config, now })
    enqueue.push(check)
    next.checkTaskId = check.id
  // 刚补排的这一轮不看它收没收口：任务这时还没进任务库，查不到会被当成「已收口、记录没了」（11-16 PR-02374：check2 刚排就被判没做成，前 3 批没等冲突清单就开跑）
  } else if (!next.checkDone && next.checkTaskId && taskRunOver(getTask(next.checkTaskId))) {
    const task = settle(next.checkTaskId)
    next.checkDone = true
    next.check = task?.status === 'done' ? (task.outcome?.detailDoc || null) : null
    next.checkNote = task?.status === 'done' ? null : failReason(task)
    next.conflicts = parseConflicts(next.check)
  }
  if (next.stage === 'prepare') {
    if (!next.fixture && taskRunOver(getTask(next.fixtureTaskId))) {
      next.fixture = readFixture(settle(next.fixtureTaskId))
      if (!next.fixture.ok && !next.fixture.none) notes.push(`${next.projectId} 用例实跑：准备活动没建起来（${next.fixture.note}）。照样往下跑，需要活动的用例各自建，建不起来的记没跑通。`)
    }
    // 执行批等准备活动和用例检查都收口：冲突的用例要带着 PRD 的预期去跑
    if (!next.fixture || !next.checkDone) return { run: next, enqueue, notes, close, finished: false }
    next.stage = 'batches'
  }
  if (next.stage === 'batches') {
    for (const [lane, slot] of Object.entries(next.lanes)) {
      if (!slot || !taskRunOver(getTask(slot.taskId))) continue
      const batch = next.batches[slot.batch]
      Object.assign(next.results, readBatchResults({ task: settle(slot.taskId), ids: batch.ids }))
      next.lanes[lane] = null
    }
    const maxParallel = Math.max(1, Number(config.qaRun?.maxParallel) || DEFAULT_MAX_PARALLEL)
    for (let lane = 0; lane < maxParallel && next.nextBatch < next.batches.length; lane += 1) {
      if (next.lanes[lane]) continue
      const task = buildQaTask({ run: next, kind: 'batch', batch: next.batches[next.nextBatch], lane, config, now })
      enqueue.push(task)
      next.lanes[lane] = { taskId: task.id, batch: next.nextBatch }
      next.nextBatch += 1
    }
    if (next.nextBatch >= next.batches.length && Object.values(next.lanes).every((slot) => !slot)) next.stage = 'report'
  }
  return { run: next, enqueue, notes, close, finished: next.stage === 'report' && next.checkDone }
}

// ── 报告 ──────────────────────────────────────────────────

const BUCKETS = [
  { key: 'not_usable', label: '不符合预期' },
  { key: 'unverified', label: '待验证（自称跑过但会话里没有真跑的记录）' },
  { key: 'not_done', label: '没跑通' },
  { key: 'na', label: 'web 上验不了' },
  { key: 'ok', label: '符合预期' },
]
const bucketOf = (mark) => (BUCKETS.some((b) => b.key === mark) ? mark : 'not_done')
const cell = (value) => String(value || '').replace(/\|/g, '｜').replace(/\s+/g, ' ').trim() || '--'

export const tallyQaRun = (run) => {
  const counts = Object.fromEntries(BUCKETS.map((b) => [b.key, 0]))
  for (const item of run.cases) counts[bucketOf(run.results?.[item.id]?.mark)] += 1
  return counts
}

const conflictIds = (run) => run.cases.map((item) => item.id).filter((id) => run.conflicts?.[id])
const LABEL = Object.fromEntries(BUCKETS.map((b) => [b.key, b.label.replace(/（.*$/, '')]))

/**
 * 第一行（私信也用它）：「PR-xxxx dev 用例实跑：符合预期 a / 不符合预期 b / 没跑通 c / web 上验不了 d（共 n 条）」，有待验证再加一段；
 * 和 PRD 冲突的写「其中 k 条和 PRD 冲突、已按 PRD 判」，用例检查没做成写「没对照成 PRD，全按 QA 预期判」。
 */
export const qaRunHeadline = (run) => {
  const c = tallyQaRun(run)
  const k = conflictIds(run).length
  const prd = run.checkDone && !run.check ? '；没对照成 PRD，全按 QA 预期判' : k ? `；其中 ${k} 条和 PRD 冲突、已按 PRD 判` : ''
  return `${run.projectId} ${targetLabel(run)} 用例实跑：符合预期 ${c.ok} / 不符合预期 ${c.not_usable} / 没跑通 ${c.not_done} / web 上验不了 ${c.na}${c.unverified ? ` / 待验证 ${c.unverified}` : ''}（共 ${run.cases.length} 条${prd}）`
}

export const renderQaReport = (run) => {
  const rows = (key) => run.cases.filter((item) => bucketOf(run.results?.[item.id]?.mark) === key)
  const lines = [
    `# ${run.projectId} QA 用例实跑报告（${targetLabel(run)}）`,
    '',
    qaRunHeadline(run),
    '',
    `- 用例文档：${run.docUrl || '--'}`,
    `- 开跑：${run.startedAt}；收口：${run.finishedAt || '--'}；${run.batches.length} 批，最多 ${run.maxParallel || DEFAULT_MAX_PARALLEL} 批并行`,
    `- 准备活动：${run.fixture?.none ? `不用（${run.fixture.note}）` : run.fixture?.ok ? `ID ${run.fixture.activityId}${run.fixture.slug ? `，slug ${run.fixture.slug}` : ''}（留着，下次重跑复用）` : `没建成（${run.fixture?.note || '--'}）`}`,
    `- spec 留在 ${join(prdCacheRoot, run.projectId, 'browser-specs')}/${specOf(run, '*')}.mjs，截图在 selftest 报告目录${isLocal(run) ? `；本地跑的是 ~/github/${run.projectId} 当时的代码（含未提交的改动）` : ''}`,
    `- 判定口径：按 QA 用例的预期判；和 PRD 冲突的以 PRD 为准，标【按 PRD】${run.prdUrl ? `（PRD：${run.prdUrl}）` : ''}`,
  ]
  const conflicts = conflictIds(run).map((id) => run.cases.find((item) => item.id === id))
  if (conflicts.length) {
    lines.push('', `## 与 PRD 冲突、已按 PRD 判（${conflicts.length}）`, '', '| 编号 | 测试点 | QA 写的预期 | 用例检查结论（按 PRD） | 实跑结果 |', '| --- | --- | --- | --- | --- |')
    for (const item of conflicts) {
      const result = run.results?.[item.id]
      lines.push(`| ${item.id} | ${cell(item.title)} | ${cell(item.expect)} | ${cell(run.conflicts[item.id])} | ${result ? cell(`${LABEL[bucketOf(result.mark)]}${result.note ? `：${result.note}` : ''}`) : '--'} |`)
    }
  }
  for (const { key, label } of BUCKETS) {
    const list = rows(key)
    if (!list.length) continue
    lines.push('', `## ${label}（${list.length}）`, '')
    if (key === 'ok') {
      lines.push(list.map((item) => `${item.id} ${item.title}${run.conflicts?.[item.id] ? '【按 PRD】' : ''}`).join('；'))
      continue
    }
    lines.push('| 编号 | 测试点 | 优先级 | 预期（冲突的是 PRD 的） | 结果 |', '| --- | --- | --- | --- | --- |')
    // P0 在前
    for (const item of [...list].sort((a, b) => a.priority.localeCompare(b.priority))) {
      const conflict = run.conflicts?.[item.id]
      lines.push(`| ${item.id} | ${cell(item.title)}${conflict ? '【按 PRD】' : ''} | ${item.priority} | ${cell(conflict ? `按 PRD：${conflict}` : item.expect)} | ${cell(run.results?.[item.id]?.note)} |`)
    }
  }
  lines.push('', '## 用例检查（对照 PRD / 实现）', '', run.check ? String(run.check).replace(/^#\s.*\n?/, '').trim() : `没做成（${run.checkNote || '--'}）`)
  return lines.join('\n')
}

/** 收口私信：第一行结论 + 不符合预期里的 P0 编号 + 报告链接（建文档失败就直接发全文）。 */
export const sayQaRunDone = ({ run, url = null }) => {
  const p0 = run.cases.filter((item) => item.priority === 'P0' && run.results?.[item.id]?.mark === 'not_usable').map((item) => item.id)
  return [
    qaRunHeadline(run),
    p0.length ? `P0 不符合预期：${p0.join('、')}` : null,
    url ? `报告：${url}` : renderQaReport(run),
    '发不发项目群你定：发回我「发群」，不发回「不发」。',
  ].filter(Boolean).join('\n')
}

export const sayQaRunStart = (run) => {
  const rounds = Math.ceil(run.batches.length / (run.maxParallel || DEFAULT_MAX_PARALLEL))
  return `${run.projectId} 用例实跑开始（${targetLabel(run)}）：${run.rerunOf ? `重跑上轮没过的 ${run.cases.length} 条` : `共 ${run.cases.length} 条`}，分 ${run.batches.length} 批、最多 ${run.maxParallel || DEFAULT_MAX_PARALLEL} 批并行，预计 ${Math.max(1, Math.round(((rounds * 25) + 20) / 60 * 2) / 2)} 小时左右。先建准备活动，同时对照 PRD 查用例；跑完私信你报告。`
}
