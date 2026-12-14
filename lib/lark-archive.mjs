/**
 * 需求档案柜的 bot 读侧（docs/plan/plan-fast-accurate-cheap-2026-11-21.md 第 3 节）：账和目录页的读写都在 PTC 的共用库（清单 prd-archive），
 * 这里三件事：开工前没档案就建骨架（ensureArchive，不调模型、1 秒内）；按需求号取 INDEX.md 给执行器提示带上（readArchiveIndex）；
 * 任务收尾把执行器交的档案增量写进账（recordArchiveDelta，worker 只在一处调）。
 * 读不到（不是需求号、没建档、共用库读不到）就返回 null，提示里不带这一块，不报错、不挡任务；增量校验不过只记日志，不影响交付。
 * 骨架之后的模型归纳（定过的事、用例对应、经验）不在关键路径上：日报后后台补（lib/lark-archive-summarize）。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { P2C_ARCHIVE_LIB, consumerRoot, importShared, prdCacheRoot, worktreesDir } from './lark-paths.mjs'
import { canTrigger } from './lark-grants.mjs'
import { loadPeople, personName, roleOfPerson } from './lark-people-directory.mjs'
import { isProjectId } from './lark-project-id.mjs'
import { feedbackDirOf, recentFeedback } from './lark-session-plan.mjs'

// 目录页本身限一屏（150 行 / 16000 字，PTC 库生成时就砍好）；这里只兜底，防手改或旧版生成的目录页把提示撑爆。
export const ARCHIVE_INDEX_MAX_CHARS = 20000

const archiveLib = await importShared(P2C_ARCHIVE_LIB).catch(() => null)

// 测试进程（node --test）不往真实 ~/.prd-cache 建骨架：没显式给 cacheRoot、也没用 LARK_BOT_PRD_CACHE 指到别处时跳过。
const defaultSkeletonRoot = () => (process.env.NODE_TEST_CONTEXT && !process.env.LARK_BOT_PRD_CACHE ? null : prdCacheRoot)

/**
 * 开工前（worker 读目录页之前调一次）：有需求号、prd-cache 里已有这个需求的目录、还没档案 → 同步建结构化骨架
 * （共用库 ensureArchiveSkeleton：范围 / 部署与提交 / spec 登记成资产 + INDEX.md，不调模型），这一单就能带上目录页。
 * 需求自己的 worktree 是 <worktreesDir>/<需求号>（没有就到主仓按提交说明里的需求号找提交）。已有档案 / 没目录 / 不是需求号什么都不做。
 * 不抛、不挡任务：返回共用库的结果（{ status, ms, … }）或 { status: 'skipped' }。
 */
export const ensureArchive = (projectId, { cacheRoot = defaultSkeletonRoot(), lib = archiveLib, repoRoot = worktreesDir, fallbackRepo = consumerRoot, log = console.log } = {}) => {
  const id = String(projectId || '').trim().toUpperCase()
  if (!lib?.ensureArchiveSkeleton || !cacheRoot || !isProjectId(id)) return { status: 'skipped' }
  try {
    const out = lib.ensureArchiveSkeleton({ cacheRoot, id, repo: join(repoRoot, id), fallbackRepo })
    if (out.status === 'created') log(`[lark-worker] ${id} 还没档案，建了骨架（${out.ms} 毫秒，目录页 ${out.lines} 行）；定过的事 / 用例对应 / 经验由日报后的每日归纳补`)
    else if (out.status === 'failed') log(`[lark-worker] ${id} 建档案骨架没成（不挡任务）：${String(out.error || '').slice(0, 200)}`)
    return out
  } catch (error) {
    log(`[lark-worker] ${id} 建档案骨架没成（不挡任务）：${String(error?.message || error).slice(0, 200)}`)
    return { status: 'failed' }
  }
}

// 路径里用的需求号只认「字母-数字」（防拼出别的目录）；是不是真需求号由调用方管。
const SAFE_ID_RE = /^[A-Za-z]+-\d+$/
/**
 * 某需求档案目录页的路径（文件在才给，不在返回 null）。路径只问共用库（indexPathOf：<缓存>/<需求号>/INDEX.md），别处不自己拼——
 * 11-23 修：lib/lark-triage 原来拼成 <需求号>/archive/INDEX.md，分诊一直取不到档案。
 */
export const archiveIndexPath = (projectId, { cacheRoot = prdCacheRoot, lib = archiveLib, exists = existsSync } = {}) => {
  const id = String(projectId || '')
  if (!lib?.indexPathOf || !cacheRoot || !SAFE_ID_RE.test(id)) return null
  try {
    const path = lib.indexPathOf({ cacheRoot, id })
    return path && exists(path) ? path : null
  } catch {
    return null
  }
}

/**
 * 某需求的档案目录页：{ path, text, feedback?, feedbackDir? }；拿不到返回 null。lib 供单测注入。
 * 带上会话定下的方案（feedback/ 最近几份，lib/lark-session-plan，aven 12-04 PR-02838）：没建档但有会话方案的也返回（path null、text 空）。
 */
export const readArchiveIndex = (projectId, { cacheRoot = prdCacheRoot, lib = archiveLib, maxChars = ARCHIVE_INDEX_MAX_CHARS, now = Date.now() } = {}) => {
  const feedback = recentFeedback({ cacheRoot, id: projectId, now })
  const index = readIndexOnly(projectId, { cacheRoot, lib, maxChars })
  if (!feedback.length) return index
  return { ...(index || { path: null, text: '' }), feedback, feedbackDir: feedbackDirOf({ cacheRoot, id: projectId }) }
}

const readIndexOnly = (projectId, { cacheRoot, lib, maxChars }) => {
  if (!lib || !cacheRoot || !isProjectId(String(projectId || ''))) return null
  try {
    const text = lib.readIndexText({ cacheRoot, id: projectId }).trim()
    if (!text) return null
    const path = lib.indexPathOf({ cacheRoot, id: projectId })
    return { path, text: text.length > maxChars ? `${text.slice(0, maxChars)}\n…（目录页超过 ${maxChars} 字，后面截掉了，全文看 ${path}）` : text }
  } catch {
    return null
  }
}

// 执行器能交的账（plan 3.4）：定过的事、坑、资产、用例登记 / 更正、这单结论。范围 / 进度由代码和建档脚本记，不收模型的。
export const DELTA_BOOKS = ['decisions', 'pitfalls', 'assets', 'cases', 'history']

const sameRun = (a, b) => a && b && a.env === b.env && (a.spec || null) === (b.spec || null) && Date.parse(a.at) === Date.parse(b.at) && a.ok === b.ok

/**
 * 增量过一道结构关（纯函数）：只留 DELTA_BOOKS；用例结果只认 selftest 跑出来的——执行器写的 results / last
 * 只有和账里已有那次结果是同一次（同 spec × 环境 × 时间、ok 一样）时才收（给它补 cause / causeNote），其余丢掉：
 * 模型不能凭自己说「过了」往账里记一次通过，下次复测会沿用它。返回 { delta, dropped: [说明…] }。
 */
export const sanitizeArchiveDelta = ({ delta, view }) => {
  const dropped = []
  if (!delta || typeof delta !== 'object' || Array.isArray(delta)) return { delta: null, dropped: ['archiveDelta 不是对象'] }
  const cases = new Map((view?.cases || []).map((item) => [item.key, item]))
  const out = {}
  for (const [book, value] of Object.entries(delta)) {
    if (book === 'source' || book === 'at') out[book] = value
    else if (!DELTA_BOOKS.includes(book)) dropped.push(`${book} 不收（只收 ${DELTA_BOOKS.join(' / ')}）`)
    else if (book !== 'cases' || !Array.isArray(value)) out[book] = value
    else {
      out.cases = value.map((entry) => {
        // 新登记的用例必须有 title：共用库校验是整批全过才写，一条缺 title 会把同批的都带掉（11-25 PR-02374 三条一起丢），这里先剔掉这一条
        if (entry && typeof entry === 'object' && entry.key && !cases.has(entry.key) && !String(entry.title || '').trim()) {
          dropped.push(`${entry.key} 是新登记的用例但没写 title，不收（给已有用例补 cause 要用账里已有的 key）`)
          return null
        }
        if (!entry || typeof entry !== 'object' || (entry.results == null && entry.last == null)) return entry
        const known = Object.values(cases.get(entry.key)?.results || {})
        const annotations = [...Object.values(entry.results || {}), ...(entry.last ? [entry.last] : [])].filter((r) => known.some((k) => sameRun(k, r)))
        const { results: _results, last: _last, ...rest } = entry
        const total = Object.keys(entry.results || {}).length + (entry.last ? 1 : 0)
        if (annotations.length < total) dropped.push(`${entry.key} 的 ${total - annotations.length} 条结果不收（结果由 selftest 自动记，只能给已有那次补 cause）`)
        return annotations.length ? { ...rest, results: Object.fromEntries(annotations.map((r) => [r.spec ? `${r.spec}@${r.env}` : r.env, r])) } : rest
      }).filter((entry) => entry !== null)
    }
  }
  return { delta: out, dropped }
}

// 去掉共用库点名不合格的条目（按 book + key），剩下还有条目才返回 { delta }，否则 null（纯函数）。
export const withoutEntries = (delta, errors) => {
  const bad = new Set(errors.map((e) => `${e.book}\u0000${e.key}`))
  const out = {}
  let left = 0
  for (const [book, value] of Object.entries(delta || {})) {
    if (!Array.isArray(value)) { out[book] = value; continue }
    out[book] = value.filter((entry) => !bad.has(`${book}\u0000${entry?.key}`))
    left += out[book].length
  }
  return left ? { delta: out } : null
}

/**
 * 任务收尾写档案增量（worker 只在这一处调）：先过 sanitizeArchiveDelta，再经共用库的唯一写入点 appendArchiveDelta（校验全过才写、刷新 INDEX.md）。
 * 顶层 at 缺省是现在；source 不替模型补（没来源的就该拒）。不抛：返回 { ok, skipped?, added, errors, dropped }。
 */
export const recordArchiveDelta = ({ projectId, delta, cacheRoot = prdCacheRoot, lib = archiveLib, now = new Date() }) => {
  if (delta == null) return { ok: true, skipped: 'no-delta', added: {}, errors: [], dropped: [] }
  if (!lib?.appendArchiveDelta || !cacheRoot || !isProjectId(String(projectId || ''))) return { ok: false, skipped: 'no-archive', added: {}, errors: [], dropped: [] }
  try {
    const view = lib.archiveView(lib.readArchive({ cacheRoot, id: projectId }))
    const clean = sanitizeArchiveDelta({ delta, view })
    if (!clean.delta) return { ok: false, added: {}, errors: [], dropped: clean.dropped }
    const append = (part) => lib.appendArchiveDelta({ cacheRoot, id: projectId, delta: { at: now.toISOString(), ...part }, now })
    let result = append(clean.delta)
    // 共用库整批全过才写：一条不合格（缺字段 / 状态值不对 / 原地改了已有的决定）会把同批的全带掉（11-24 BUG-8444 aven 定的口径就这样丢了）。
    // 按它点名的那几条剔掉、其余重写一次；点不出是哪条（book / key 缺）就不重试，照旧整批不收。
    const errors = result.errors || []
    if (!result.ok && errors.length && errors.every((e) => e?.book && e?.key != null)) {
      const retry = withoutEntries(clean.delta, errors)
      if (retry) {
        const second = append(retry.delta)
        const notes = errors.map((e) => `${e.key} ${(e.problems || []).join('；')}，这条不收`)
        if (second.ok) return { ok: true, added: second.added || {}, errors: [], dropped: [...clean.dropped, ...notes], indexPath: second.indexPath || null }
        result = second
      }
    }
    return { ok: result.ok, added: result.added || {}, errors: result.errors || [], dropped: clean.dropped, indexPath: result.indexPath || null }
  } catch (error) {
    return { ok: false, added: {}, errors: [{ book: null, key: null, problems: [String(error?.message || error).slice(0, 200)] }], dropped: [] }
  }
}

/**
 * 读消息时当场记口径（aven 12-05 PR-02653：Quinn 在话题里说「跟着筛选走」、aven 说「按 PRD」，分身只回话不记，要等每日归纳，
 * 期间用旧口径判断，12-04 晚误让步说「多选这条不算了」）。是不是在定口径、谁说的算由模型读（解读字段 archiveDecision），
 * 这里只按结构拼成一条 decisions 增量（纯函数）：需求号用模型给的、不像需求号就用单上的；来源是本条消息（msg:<id>），
 * 时间是本条发出时间（同一条重放写出的是同一行，共用库按重复跳过）。拼不出（没口径 / 定不出需求 / 没消息 id）返回 null。
 */
// 谁说的（aven 12-07 分身安全）：按发这条消息的人（open_id）认，不靠模型读。负责人、本需求的产品 / 项目管理说的算定论；
// 别人说的照记，by 带上名字和角色、text 前面写「某某说：」，读档案的只当参考——「aven 说了…」这类转述借不了别人的嘴写成定论。
export const DECIDER_ROLES = Object.freeze(['产品', '项目管理'])
export const deciderOf = ({ task, projectId, config = {}, people = undefined }) => {
  const principal = task?.fromPrincipal === true
  const openId = principal ? config.notifyOpenId || task?.operator : task?.operator
  const name = personName(openId, { config, people }) || (principal ? 'aven' : '某人')
  const role = principal ? '负责人' : roleOfPerson({ openId, project: projectId, config, people })
  return { name, by: role ? `${name}（${role}）` : name, decides: principal || DECIDER_ROLES.includes(role) }
}

export const chatDecisionDelta = ({ decision, task, config = {}, people = undefined }) => {
  const projectId = [decision?.project, task?.project].map((id) => String(id || '').trim().toUpperCase()).find(isProjectId) || null
  const messageId = task?.messageId || task?.id || null
  if (!decision?.key || !decision?.text || !projectId || !messageId) return null
  const at = task.messageCreatedAt || task.createdAt || new Date().toISOString()
  const who = deciderOf({ task, projectId, config, people })
  const text = who.decides ? decision.text : `${who.name}说：${decision.text}`
  const entry = { key: decision.key, text, by: who.by, source: [`msg:${messageId}`], at, ...(decision.supersedes ? { supersedes: decision.supersedes } : {}) }
  return { projectId, delta: { decisions: [entry] } }
}

/**
 * 分类落地时写口径（lib/lark-routes-intake 只在一处调）：只写 prd-cache 里已有目录的需求（不为模型写错的需求号建目录），
 * 走 recordArchiveDelta（同一套校验：key 已有不能原地改、supersedes 要指向已有的那条）。不抛：返回 { ok, skipped?, projectId?, … }。
 */
export const recordChatDecision = ({ decision, task, config = {}, people = undefined, cacheRoot = prdCacheRoot, lib = archiveLib, exists = existsSync }) => {
  const built = chatDecisionDelta({ decision, task, config, people: people ?? loadPeople() })
  if (!built) return { ok: false, skipped: 'no-decision' }
  if (!cacheRoot || !exists(join(cacheRoot, built.projectId))) return { ok: false, skipped: 'no-project-dir', projectId: built.projectId }
  return { ...recordArchiveDelta({ projectId: built.projectId, delta: built.delta, cacheRoot, lib }), projectId: built.projectId }
}

/**
 * 分类落地那一处调（lib/lark-routes-intake，aven 12-05 PR-02653）：读到有人在定口径就当场记进档案，不等每日归纳。
 * 同步写盘、不 await；谁说的算按授权表 archive_decision 核（sure = 分类有把握）；写不成只记日志、不挡回话。
 */
export const landChatDecision = ({ cls, task, config, sure, record = recordChatDecision }) => {
  const decision = cls.archiveDecision
  if (!canTrigger({ action: 'archive_decision', config, sender: task.operator, fromPrincipal: task.fromPrincipal === true, sure })) {
    console.log(`[lark-gateway] 分类落地 ${task.id}：读到定口径「${decision.text.slice(0, 60)}」，但分类没把握，不记`)
    return null
  }
  const recorded = (record || recordChatDecision)({ decision, task, config })
  const why = recorded.skipped || [...(recorded.dropped || []), ...(recorded.errors || []).flatMap((e) => e.problems || [])].join('；').slice(0, 200)
  console.log(`[lark-gateway] 分类落地 ${task.id}：读到定口径 ${decision.key}${recorded.ok ? `，已记进 ${recorded.projectId} 档案${decision.supersedes ? `（推翻 ${decision.supersedes}）` : ''}` : `，没记上（不挡回话）：${why}`}`)
  return recorded
}
