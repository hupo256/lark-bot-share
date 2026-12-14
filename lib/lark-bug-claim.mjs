/**
 * bug 单认领（PTC v1.14 N4 / O3，aven 11-28）：bot 开修一张 bug 单之前，先看 PTC 会话是不是在修、需求分支上有没有提交已经写了这张单的编号；
 * 能修就记一笔认领，这张单了结时放掉。起因：BUG-8444、BUG-8382 aven 在 PTC 会话里已经提交了修复，bot 又各修一遍，rebase 冲突只能放弃
 *（11-24、11-25）；PTC 会话修的 BUG-8464 bot 不知道，发了 4 次版。
 *
 * 认领记录和「能不能开修」的判断只有一份：共用库 bug-claims（原件在 ~/.ai-rules，共用清单 id bug-claims）。PTC 会话用 bug-claim.mjs 写、
 * bot 在这里读写同一份 ~/.prd-cache/<需求号>/bugs/claims.jsonl（by = 'lark-bot'，session = 任务 id）。这里只有 bot 自己的事：
 *   · 哪些任务要过这一步（bug 表来的、会改码、有需求号和 bug 编号）；
 *   · 分支上的同号提交里去掉这张单自己的（标题带 [记录 id] / 正文带 lark-task 尾注：续修、重排队的不能被自己上一轮的提交挡住），
 *     验退 / 重开的单只看重开之后的（之前那次修复没修好才验退，不能拿它当「已修」）——口径同 lib/lark-bug-already-fixed；
 *   · 不能开修时回什么（不改码、状态不动，原因带给负责人）、什么时候放掉认领。
 * 和 lib/lark-bug-already-fixed 的分工：那边是硬结论——这单开始以后别人在需求分支上提交了同号修复 → 按「分支里已修好」结（改待推版 / 已推版）；
 * 这里多看两样它看不到的：PTC 会话认领了还没提交的，以及这张单建任务之前就在分支上的同号提交（人先修、bot 后领单）。后一样把握没那么大，
 * 不替人下「已修好」的结论：停下说一次，负责人回话续起来（换代）就不再为同一件事拦——等于 PTC 那边的 --force。
 * 读不到共用库 / 认领文件 / git：一律放行（不因为认领这一步坏了就不修 bug），日志里留一句。
 */
import { spawnSync } from 'node:child_process'

import { sinceOf } from './lark-bug-already-fixed.mjs'
import { isQaReturnTask } from './lark-bug-remark.mjs'
import { CLAIM_BY_PRINCIPAL, activeClaimOf } from './lark-bug-claims.mjs'
import { bugNoOfTask } from './lark-bug-record.mjs'
import { P2C_BUG_CLAIMS_LIB, importShared, prdCacheRoot } from './lark-paths.mjs'
import { isShippableId } from './lark-project-id.mjs'
import { isParked } from './lark-task-status.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'

export const CLAIM_BY = 'lark-bot'
// 对人说是谁占着：负责人私信认领的记的是 principal，说成「你（私信认领）」
const claimantName = (by) => (by === CLAIM_BY_PRINCIPAL ? '你（私信认领）' : by)
// 挂起等人的状态：改动可能还留在隔离分支上没合进去，认领先留着（24 小时没动静共用库按过期算）；其余状态算这张单了结
const BASE_REF = 'origin/online'

// 测试进程（node --test）不读写真实 ~/.prd-cache 的认领记录：没显式给 cacheRoot、也没用 LARK_BOT_PRD_CACHE 指到别处时整步跳过（同 lib/lark-archive）
const defaultCacheRoot = () => (process.env.NODE_TEST_CONTEXT && !process.env.LARK_BOT_PRD_CACHE ? null : prdCacheRoot)

const syncGit = (repo, args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 30_000 })

/** 这单过不过认领这一步：bug 表来的、会改码、认得出需求号和 bug 编号。不过返回 null。纯函数。 */
export const claimScopeOf = ({ task, workContext }) => {
  if (!isBugTableTask(task) || !workContext || workContext.readOnly) return null
  const bug = bugNoOfTask(task)
  const id = workContext.projectId
  return bug && isShippableId(id) ? { bug, id } : null
}

/** 分支上的同号提交只从什么时候看起：验退 / 重开的单从重开（建任务）起，新单不限（人先修、bot 后领单的也要看到）。纯函数。 */
export const claimSinceOf = (task) => (task?.reopenedAt || isQaReturnTask(task) ? sinceOf(task) : null)

/**
 * 需求分支上别人写了这张单编号的提交（共用库 commitsMentioning 找，认法和 PTC 一份）。
 * git(repo, args) → { status, stdout }；读不到返回 []。
 */
export const foreignCommitsOf = ({ lib, task, bug, repo, ref, git = syncGit }) => {
  const recordId = task.recordId || task.id
  const since = claimSinceOf(task)
  const out = (args) => {
    const res = git(repo, args)
    if (res?.status !== 0) throw new Error(String(res?.stderr || '').trim().split('\n')[0] || `git ${args[0]} 失败`)
    return String(res.stdout || '')
  }
  try {
    const base = git(repo, ['rev-parse', '--verify', '--quiet', BASE_REF])?.status === 0 ? BASE_REF : null
    // 验退 / 重开的只看重开之后的：给共用库发出的 git log 加一个 --since（它只管按编号找）
    const commits = lib.commitsMentioning({ git: (args) => out(args[0] === 'log' && since ? ['log', `--since=${since}`, ...args.slice(1)] : args), bug, ref, base })
    if (!commits.length) return []
    // 这张单自己的提交：标题带 [记录 id]，或正文带 lark-task 尾注（worker 提交时加的）
    const own = new Set(out(['log', '--format=%h', '--fixed-strings', `--grep=lark-task: ${recordId}`, base ? `${base}..${ref}` : ref]).split('\n').map((line) => line.trim()).filter(Boolean))
    return commits.filter((commit) => !commit.subject.includes(`[${recordId}]`) && ![...own].some((sha) => sha.startsWith(commit.sha) || commit.sha.startsWith(sha)))
  } catch {
    return []
  }
}

// 被认领挡住时怎么放手（12-01）：负责人自己私信认领的，放手就是私信口令「修完了 / 放手 BUG-x」（lib/lark-bug-claims parseClaimDirective），
// 不给他命令行；PTC / 会话认领的才给 bug-claim.mjs --release（那边是会话在用）。
const releaseHintOf = ({ verdict, bug, id }) => (verdict.claim.by === CLAIM_BY_PRINCIPAL
  ? `你 ${verdict.claim.at} 私信认领了这张单还没放：修完提交了私信回我「修完了 ${bug}」，我按分支上的提交核对；要我接手就私信「放手 ${bug}」`
  : `${verdict.claim.by} 认领了这张单还没放（${verdict.claim.at}）：那边修完提交后回我一句，我按分支上的提交核对；要我接手就先放掉那边的认领（bug-claim.mjs ${id} ${bug} --release）再回我`)

/** 不能开修时这单的结论（结构同执行器结果）：不改码、状态不动，原因带给负责人。纯函数。 */
export const claimHeldResult = ({ bug, id = '<需求号>', verdict }) => {
  const byClaim = Boolean(verdict.claim)
  const summary = byClaim
    ? `${bug} 没动：${verdict.reason}，两边不重复修`
    : `${bug} 没动：需求${verdict.reason}——多半是已经修了还没发，没重复改`
  return {
    status: 'blocked',
    summary,
    blockers: [byClaim
      ? releaseHintOf({ verdict, bug, id })
      : '确认是已修未发：把这单结掉（或在 bug 表改待推版）；不是同一个问题、要我接着修：回我一句，我不再为这几个提交停'],
    checks: [], changedFiles: [], warnings: [], owner: null, noChangeReason: null, basis: null, nextStep: null, failureKind: null,
  }
}

/**
 * 开修前：能修就记一笔认领，返回 { claimed }；不能修返回 { held: true, result, audit }。不过这一步的任务返回 null。
 * deps：{ lib?, cacheRoot?, git?, now? }（单测注入）。
 */
export const startBugFix = async ({ task, workContext, deps = {} }) => {
  const scope = claimScopeOf({ task, workContext })
  if (!scope) return null
  const cacheRoot = deps.cacheRoot || defaultCacheRoot()
  if (!cacheRoot) return null
  const lib = deps.lib || (await importShared(P2C_BUG_CLAIMS_LIB))
  const repo = workContext.sourceWorktree || workContext.cwd
  const ref = workContext.sourceBranch || 'HEAD'
  // 同号提交只在这张单第一次开工时拦：负责人看过、回话续起来（换代）就放行
  const commits = (task.epoch || 0) === 0 ? foreignCommitsOf({ lib, task, bug: scope.bug, repo, ref, git: deps.git || syncGit }) : []
  const claims = lib.readClaims({ cacheRoot, id: scope.id })
  const now = deps.now ? deps.now() : Date.now()
  // 谁占着按 lib/lark-bug-claims activeClaimOf 判（12-01 C8：负责人私信「我在修」也记在这一份里，有效期 7 天，共用库默认只认 24 小时）
  const active = activeClaimOf({ lib, claims, bug: scope.bug, now })
  const verdict = active && active.claim.by !== CLAIM_BY
    ? { ok: false, reason: `${claimantName(active.claim.by)} 在修（${active.claim.at} 认领${active.claim.branch ? `，分支 ${active.claim.branch}` : ''}）`, claim: { ...active.claim, by: claimantName(active.claim.by) } }
    : lib.canStartFix({ claims, bug: scope.bug, by: CLAIM_BY, commits, now })
  if (!verdict.ok) return { held: true, result: claimHeldResult({ bug: scope.bug, id: scope.id, verdict }), audit: { held: verdict.claim ? 'claim' : 'commits', reason: verdict.reason } }
  const claimed = lib.appendClaim({ cacheRoot, id: scope.id, bug: scope.bug, by: CLAIM_BY, branch: workContext.sourceBranch || workContext.hotfixBranch || null, session: task.id })
  return { claimed: Boolean(claimed) }
}

/**
 * 这张单了结（提交了 / 放弃了 / 转走了）时放掉认领。只放自己这个任务占着的那条；挂起等人的（改动可能还没合进需求分支）先不放。
 * status：任务最后的状态（读不到传 null，按没了结算、不放）。返回放没放。
 */
export const releaseBugFix = async ({ task, workContext, status, deps = {} }) => {
  const scope = claimScopeOf({ task, workContext })
  if (!scope || !status || status === 'running' || isParked(status)) return false
  const cacheRoot = deps.cacheRoot || defaultCacheRoot()
  if (!cacheRoot) return false
  const lib = deps.lib || (await importShared(P2C_BUG_CLAIMS_LIB))
  const mine = lib.activeClaimOf({ claims: lib.readClaims({ cacheRoot, id: scope.id }), bug: scope.bug, ...(deps.now ? { now: deps.now() } : {}) })
  if (!mine || mine.by !== CLAIM_BY || (mine.session && mine.session !== task.id)) return false
  return Boolean(lib.appendClaim({ cacheRoot, id: scope.id, bug: scope.bug, by: CLAIM_BY, session: task.id, released: true }))
}
