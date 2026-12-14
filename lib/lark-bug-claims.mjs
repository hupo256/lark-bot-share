/**
 * bug 防撞车：谁在修这张单，只记一份（12-01 C8 收口，解 B9）。
 *
 * 原来两份：私信口令「我在修 BUG-x」记 runtime/lark-bug-claims.json（7 天，poller 读，跳过这单）；bot / PTC 修之前记
 * ~/.prd-cache/<需求号>/bugs/claims.jsonl（24 小时，worker 用，lib/lark-bug-claim，共用库原件在 ~/.ai-rules）。两边互不知道：
 * aven 在 PTC 里说了「我在修 BUG-8444」，poller 照样把单派给 bot。现在只认共用库那一份（PTC 的 bug-claim.mjs 也写它）。
 *
 * 有效期按来源分（记录上的 by，共用库 activeClaimOf 按 ttlMs 判过期）：
 *   · 人主动认领（by = 'principal'，私信口令「我在修」）：7 天——人说了在做，bot 一直不去碰，忘了解除也不会永远挡住；
 *   · bot / PTC 自动认领（by = 'lark-bot' / 'ptc'）：24 小时（共用库 CLAIM_TTL_MS）——会话断了、忘了放，不能一直占着。
 * 文件按需求号分（~/.prd-cache/<需求号>/bugs/claims.jsonl），查一张单要知道它在哪个需求下：poller 有记录（项目ID）就查，
 * 不知道就不拦（不因为找不到文件把单跳掉）。读写都走共用库（lib：P2C_BUG_CLAIMS_LIB，原件在 ~/.ai-rules）；
 * 读不到 / 坏了都当没有认领——修 bug 不被这一步挡住。纯函数在前，读写两个薄封装在后面。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { bugNoIn, bugNoOfTask } from './lark-bug-record.mjs'
import { P2C_BUG_CLAIMS_LIB, importShared, prdCacheRoot } from './lark-paths.mjs'
import { BUG_ID_RE, isProjectId, matchProjectId, PROJECT_ID_RE } from './lark-project-id.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'

export const CLAIM_BY_PRINCIPAL = 'principal'
export const PRINCIPAL_CLAIM_TTL_MS = 7 * 24 * 60 * 60 * 1000
// bot / PTC 自动认领的有效期（共用库的默认值）：24 小时
export const AUTO_CLAIM_TTL_MS = 24 * 60 * 60 * 1000

// 编号只按 lib/lark-bug-record bugNoIn 认（12-01 C9，带边界）
export const normalizeBugNo = (text) => bugNoIn(text)

/** 「我在修 / 我来修 BUG-x」→ claim；「修完了 / 放手 / 不修了 BUG-x」→ release；「认领列表」→ list。 */
export const parseClaimDirective = (text) => {
  const input = String(text || '').trim()
  if (/^(?:认领列表|我在修的|占用列表)$/.test(input)) return { action: 'list' }
  const bugNo = normalizeBugNo(input)
  if (!bugNo) return null
  // 可以带需求号（「我在修 PR-02374 BUG-8441」）：私信只说编号时认领记在哪个需求下由 projectOfBug 按结构找，找不到就请他带上
  const project = matchProjectId(input)
  const rest = input.replace(BUG_ID_RE, '').replace(PROJECT_ID_RE, '').trim()
  if (/^(?:我在修|我来修|我修|认领)$/.test(rest)) return { action: 'claim', bugNo, project }
  if (/^(?:修完了|修好了|放手|不修了|取消认领)$/.test(rest)) return { action: 'release', bugNo, project }
  return null
}

/** 这条认领的 TTL：人主动认领 7 天，自动认领 24 小时。 */
export const claimTtlOf = (claim) => (claim?.by === CLAIM_BY_PRINCIPAL ? PRINCIPAL_CLAIM_TTL_MS : AUTO_CLAIM_TTL_MS)

/** 这张单现在谁占着（按记录上的 by 分段算有效期）：{ claim, ttlMs }；没有 null。lib：共用库。 */
export const activeClaimOf = ({ lib, claims = [], bug, now = Date.now() }) => {
  const key = lib.normalizeBug(bug)
  const last = (claims ?? []).filter((item) => item.bug === key).at(-1)
  if (!last) return null
  const ttlMs = claimTtlOf(last)
  return lib.activeClaimOf({ claims: [last], bug, now, ttlMs }) ? { claim: last, ttlMs } : null
}

/** 这张单被谁占着（人认领也算）：poller 据此跳过。认不出编号 / 空列表 false。 */
export const isClaimed = ({ lib, claims = [], bug, now = Date.now() }) => Boolean(normalizeBugNo(bug) && activeClaimOf({ lib, claims, bug, now }))

/** 「认领列表」回的话：只列人主动认领的那些（bot / PTC 自己的不列，那是它自己在修）。 */
export const formatClaimList = ({ lib, claims = [], now = Date.now() }) => {
  // 每张单只看最后一条（后写的覆盖先写的，放掉了就不列）
  const last = [...new Map((claims ?? []).map((item) => [item.bug, item])).values()]
  const rows = last.filter((item) => item.by === CLAIM_BY_PRINCIPAL && activeClaimOf({ lib, claims: [item], bug: item.bug, now })).sort((a, b) => a.bug.localeCompare(b.bug))
  if (!rows.length) return '现在没有你在手动修的单。私信「我在修 BUG-xxxx」我就跳过它。'
  return [`你在手动修的单（${rows.length} 条，bot 会跳过；7 天后自动失效）：`, ...rows.map((c) => `- ${c.bug}（自 ${String(c.at).slice(5, 16).replace('T', ' ')}）`)].join('\n')
}

// ── 读写（共用库，按需求号分文件） ──────────────────────────
const libOf = async (lib) => lib || importShared(P2C_BUG_CLAIMS_LIB)
// 测试进程不碰真实 ~/.prd-cache（同 lib/lark-bug-claim defaultCacheRoot）
export const defaultClaimsRoot = () => (process.env.NODE_TEST_CONTEXT && !process.env.LARK_BOT_PRD_CACHE ? null : prdCacheRoot)

/** 某需求下的认领记录；没给需求号 / 读不到返回 []（当没有认领）。 */
export const readClaims = async ({ id, cacheRoot = defaultClaimsRoot(), lib = null }) => {
  if (!id || !cacheRoot) return []
  try {
    return (await libOf(lib)).readClaims({ cacheRoot, id })
  } catch {
    return []
  }
}

/** 记一条认领 / 放掉：{ ok, claim }。需求缓存目录不在时 ok=false（不替人建目录）。 */
export const writeClaim = async ({ id, cacheRoot = defaultClaimsRoot(), bug, by, branch = null, session = null, released = false, lib = null, now = Date.now() }) => {
  if (!id || !cacheRoot) return { ok: false, claim: null }
  try {
    const claim = (await libOf(lib)).appendClaim({ cacheRoot, id, bug, by, branch, session, released, at: new Date(now).toISOString() })
    return { ok: Boolean(claim), claim }
  } catch {
    return { ok: false, claim: null }
  }
}

/** 有认领文件的需求号（~/.prd-cache 下各需求的 bugs/claims.jsonl）。读不到 []。 */
export const claimProjects = ({ cacheRoot = defaultClaimsRoot(), read = readdirSync, exists = existsSync } = {}) => {
  if (!cacheRoot) return []
  try {
    return read(cacheRoot).filter((id) => isProjectId(id) && exists(join(cacheRoot, id, 'bugs', 'claims.jsonl')))
  } catch {
    return []
  }
}

/** bug 表导出的清单（~/.prd-cache/<需求号>/bugs/bugs.json，PTC 拉 bug 时落的）里有这张单的需求号。读不到 []。 */
const projectsListingBug = ({ cacheRoot, bugNo, read = readdirSync, readFile = readFileSync }) => {
  if (!cacheRoot) return []
  try {
    return read(cacheRoot).filter((id) => {
      if (!isProjectId(id)) return false
      try {
        const list = JSON.parse(readFile(join(cacheRoot, id, 'bugs', 'bugs.json'), 'utf8'))
        return Array.isArray(list) && list.some((row) => normalizeBugNo(row?.['bug编号']) === bugNo)
      } catch {
        return false
      }
    })
  } catch {
    return []
  }
}

/**
 * 私信口令只说了 bug 编号，这张单记在哪个需求下（只按结构，认不出就问）：
 *   口令里带了需求号 → 它；否则任务库里这张 bug 单的需求号（tasks：bug 表来的任务）→ 本机认领文件里已有这张单的需求 →
 *   PTC 拉下来的 bug 清单里有它的需求。恰好一个才算，零个 / 多个返回 null。
 */
export const projectOfBug = ({ bugNo, project = null, tasks = [], cacheRoot = defaultClaimsRoot(), claimsByProject = {}, deps = {} }) => {
  if (project) return project
  const unique = (ids) => {
    const set = [...new Set(ids.filter(Boolean))]
    return set.length === 1 ? set[0] : null
  }
  const fromTasks = unique(tasks.filter((task) => isBugTableTask(task) && task.project && bugNoOfTask(task) === bugNo).map((task) => task.project))
  if (fromTasks) return fromTasks
  const fromClaims = unique(Object.entries(claimsByProject).filter(([, list]) => (list || []).some((c) => c.bug === bugNo)).map(([id]) => id))
  if (fromClaims) return fromClaims
  return unique(projectsListingBug({ cacheRoot, bugNo, ...deps }))
}

/** 「认领列表」：本机各需求认领文件里人主动认领、还没过期的。返回回话。 */
export const listPrincipalClaims = async ({ cacheRoot = defaultClaimsRoot(), projects = claimProjects({ cacheRoot }), lib = null, now = Date.now() }) => {
  const all = (await Promise.all(projects.map((id) => readClaims({ id, cacheRoot, lib })))).flat()
  return formatClaimList({ lib: await libOf(lib), claims: all, now })
}
