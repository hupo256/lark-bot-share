/**
 * 接着做的上下文（12-01 三大工作流审查 C3，解 B1 的一半、B8）：上一代停在哪 / 为什么停 / 停下后人新说了什么，以及「现场的未提交改动是不是 bot 某单留下的半成品」。
 * 原来只有 PTC 单有（lib/lark-ptc-worktree 的 ptcLeftover / 上一代认领 / ptcStopOf）；普通改码单失败 / 被排空打断后在需求 worktree 留下的改动，
 * 下一单开工当「人类 WIP」改道隔离分支，自己的半成品自己不认。现在 PTC 和普通改码单 / bug 单（策略表 recordLeftover / resume，lib/lark-task-kind）用同一套：
 *
 *   · 记（leftoverOf）：收尾没提交、已有 worktree 里还有改动 → 本单审计记一笔 leftover（worktree、分支、HEAD、改动文件、两种指纹、时刻、哪一单第几代、哪一类、为什么没做完）。
 *     不另造状态文件：审计本来就按需求号落在 runtime/lark-audits/<ID>/。老审计里的 ptcLeftover 照认（当 PTC 的）。
 *   · 指纹只读（leftoverFingerprintOf）：hash = HEAD + git status（含未跟踪）+ 对 HEAD 的 diff + 未跟踪文件内容；workHash = 同样的东西去掉 HEAD。不 git add、不碰索引。
 *   · 认（leftoverMatchOf）：同一个 worktree 上最近一笔 leftover，分支一样，且
 *       - same：hash 一样（HEAD 和工作区都没人动过）；
 *       - advanced：HEAD 只是往前走了（记下的 HEAD 是现在 HEAD 的祖先，git merge-base --is-ancestor）、workHash 一样（工作区改动一个字没变）。
 *         这是并行修的 bug 单 cherry-pick 进需求分支的情形（lib/lark-bug-parallel integrateBugBranch：合回只在目录上没有别的任务时做，会移动 HEAD）——
 *         改动文件和合进来的提交不重叠时 status / 对 HEAD 的 diff 都不变，仍算自己的；重叠了 diff 就变了，认不出、按原规矩办。老记录没有 workHash 的只认 same。
 *   · 上一代认领（findPriorClaim / isPriorEpochClaim）：重启只给 3 秒收尾、崩溃走不到收尾，都记不上 leftover；本单被 worker 自己交还（不是人发起的新一轮）、
 *     上一代审计里开工时的分支 / HEAD 和现在一样 → 也算本单自己的，不核内容（aven 12-01 认可的风险）。HEAD 变了不放宽（没有内容指纹可核）。
 *   · 为什么停（resumeContextOf）：waiting（停下等人、人回了话）/ budget（跑满任务总预算）/ failed（上一代失败收场）/ interrupted（重启 / 崩溃 / 别的中断）；
 *     续原会话的（PTC，resume=session）另给「会话最后一次拿到正文之后正文多出来的话」（续上的会话看不到任务正文，aven 12-01 PR-02838 卡死）。
 *     开新会话的（resume=inPlace）拿的是完整正文，不另给。
 */

import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { auditDirFor } from './lark-paths.mjs'
import { claimProjectOf, readClaim, sessionTakeoverOf } from './lark-session-claim.mjs'
import { sessionInboxPath, takeoverInboxOf } from './lark-session-inbox.mjs'
import { TASK_KINDS } from './lark-task-kind.mjs'
import { auditBasenameOf } from './lark-worker-audit.mjs'
import { gitAt } from './lark-worker-git.mjs'

export const LEFTOVER_FILES_MAX = 40

// 工作区现场的只读指纹：{ ok, branch, headSha, files, hash, workHash }。任一 git 读失败 → ok=false（认不出，按原规矩办）。git 可注入（单测）。
export const leftoverFingerprintOf = ({ cwd, git = gitAt, readFile = readFileSync }) => {
  const head = git(cwd, ['rev-parse', 'HEAD'])
  const branch = git(cwd, ['branch', '--show-current'])
  const status = git(cwd, ['status', '--porcelain=v1', '-uall'])
  const diff = git(cwd, ['diff', '--binary', 'HEAD'])
  if ([head, branch, status, diff].some((res) => res?.status !== 0)) return { ok: false }
  const lines = String(status.stdout || '').split('\n').filter(Boolean)
  const files = lines.map((line) => line.slice(3))
  const hash = createHash('sha256').update(String(head.stdout).trim()).update('\0')
  const work = createHash('sha256')
  const feed = (part) => (hash.update(part), work.update(part))
  feed(String(status.stdout)), feed('\0'), feed(String(diff.stdout))
  for (const line of lines.filter((item) => item.startsWith('?? '))) {
    feed('\0'), feed(line.slice(3)), feed('\0')
    try {
      feed(readFile(join(cwd, line.slice(3))))
    } catch {
      feed('(读不了)')
    }
  }
  return { ok: true, branch: String(branch.stdout).trim(), headSha: String(head.stdout).trim(), files, hash: hash.digest('hex'), workHash: work.digest('hex') }
}

/** 记下的 HEAD 是不是现在 HEAD 的祖先（HEAD 只往前走了）。git 可注入（单测）。 */
export const isAncestorAt = ({ cwd, ancestor, head, git = gitAt }) => Boolean(ancestor && head) && git(cwd, ['merge-base', '--is-ancestor', ancestor, head])?.status === 0

/** 收尾时记进审计的那一笔（没提交、工作区还有改动）；读不了指纹 / 没改动返回 null。kind = 哪一类单留下的（lib/lark-task-kind）。 */
export const leftoverOf = ({ task, kind, cwd, reason = null, now = new Date(), fingerprint = leftoverFingerprintOf }) => {
  const fp = fingerprint({ cwd })
  if (!fp.ok || !fp.files.length) return null
  return { cwd, kind: kind || null, branch: fp.branch, headSha: fp.headSha, hash: fp.hash, ...(fp.workHash ? { workHash: fp.workHash } : {}), files: fp.files.slice(0, LEFTOVER_FILES_MAX), fileCount: fp.files.length, at: now.toISOString(), taskId: task?.id || null, epoch: task?.epoch || 0, reason: reason ? String(reason).slice(0, 200) : null }
}

/** 这个需求号审计里最近一次（按 at）记在这个 worktree 上的半成品（leftover，老审计的 ptcLeftover 按 PTC 的算）；没有返回 null。dir 可注入（单测）。 */
export const findLeftover = ({ id, cwd, dir = auditDirFor(id) }) => {
  let names = []
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return null
  }
  const found = names.map((name) => {
    try {
      const record = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      const item = record?.leftover || (record?.ptcLeftover ? { kind: TASK_KINDS.ptc, ...record.ptcLeftover } : null)
      return item ? { ...item, auditJson: join(dir, name) } : null // auditJson：同名 .log 里取上一趟的会话 id（priorSessionOf）、读上一趟为什么停（resumeContextOf）
    } catch {
      return null
    }
  }).filter((item) => item?.cwd === cwd && item.hash)
  return found.sort((a, b) => Date.parse(b.at || '') - Date.parse(a.at || ''))[0] || null
}

/** 现场和记下的那笔对不对得上：'same' | 'advanced' | null（见文件头「认」）。isAncestor(旧 HEAD, 现 HEAD) 只在 HEAD 变了时调。纯函数（git 注入）。 */
export const leftoverMatchOf = ({ leftover, current, isAncestor = () => false }) => {
  if (!leftover || !current?.ok || current.branch !== leftover.branch) return null
  if (current.hash === leftover.hash && current.headSha === leftover.headSha) return 'same'
  if (leftover.workHash && current.workHash === leftover.workHash && current.headSha !== leftover.headSha && isAncestor(leftover.headSha, current.headSha)) return 'advanced'
  return null
}

// ——— 同一单的上一代直接认（docs/plan/plan-ptc-resume-2026-12-01.md §2.2）———
/**
 * 本单上一代（epoch-1）开工时的现场：那份审计是同一类（PTC 单看 workContext.ptc；其余看没走隔离分支、不是 PTC）、同一个 worktree、身份校验过才给
 * { taskId, epoch, kind, branch, headSha, at, reason, auditJson }，否则 null。dir 可注入（单测）。
 */
export const findPriorClaim = ({ id, task, cwd, kind = TASK_KINDS.ptc, dir = auditDirFor(id), readFile = readFileSync, mtimeOf = (path) => statSync(path).mtime.toISOString() }) => {
  const epoch = (task?.epoch || 0) - 1
  if (!task?.id || epoch < 0) return null
  const auditJson = join(dir, `${auditBasenameOf({ id: task.id, epoch })}.json`)
  let record
  try {
    record = JSON.parse(readFile(auditJson, 'utf8'))
  } catch {
    return null
  }
  const wc = record?.workContext
  const sameKind = kind === TASK_KINDS.ptc ? Boolean(wc?.ptc) : Boolean(wc) && !wc.ptc && !wc.hotfixBranch
  if (!sameKind || wc.cwd !== cwd || !wc.gitIdentity?.ok) return null
  // 停在什么时候：执行器的事件流一直写到进程被杀，取同名 .log 的最后修改时刻（审计 JSON 跑的过程中不更新，不准）；读不了就不说时刻
  let at = null
  try {
    at = mtimeOf(auditJson.replace(/\.json$/, '.log'))
  } catch {
    at = null
  }
  return { taskId: task.id, epoch, kind, branch: wc.gitIdentity.branch, headSha: wc.gitIdentity.headSha, at, reason: record.error || '进程被重启 / 中断，没走到收尾', auditJson }
}

/** 这次回队是 worker 自己回的（重启交还 / 孤儿回收：记 requeuedAt、不动 roundStartedAt），不是人发起的新一轮（重开 / 重跑 / 补料，lark-task-store requeueTask newRound）。纯函数。 */
export const isWorkerRequeue = (task) => Boolean(task?.requeuedAt) && task.roundStartedAt !== task.requeuedAt

/** 上一代是本单、worker 自己回的队、分支和 HEAD 都没变（没人提交、没切分支）；branches 给了还要现分支在里面（PTC 只认它开的分支）。纯函数。 */
export const isPriorEpochClaim = ({ task, claim, current, branches = null }) => Boolean(claim && current?.ok)
  && claim.taskId === task.id && claim.epoch === (task.epoch || 0) - 1 && isWorkerRequeue(task)
  && current.branch === claim.branch && current.headSha === claim.headSha && (!branches || branches.includes(current.branch))

// ——— 上一趟为什么停、停下之后人又说了什么（aven 12-01，PR-02838 卡死）———
// 人补的话在 task.text 里（控制通道续跑 store resumeWithSupplement 追加【补料】、并入 lark-task-merge 追加【同主题补充…】）。按结构取，不认词：
//   · kind：上一代停下等人、人回了话续起来的（waitingHistory 最后一笔就是上一代）→ waiting；上一代审计的失败归类是 timeout（lark-failure-playbook failureFingerprint）→ budget；
//     上一代审计收场状态是 failed → failed；其余 → interrupted（重启 / 崩溃 / 别的中断，原意不变）。
//   · words（只给续原会话的）：现在的正文比「会话最后一次拿到正文的那一代」审计里记的正文多出来的尾巴。那一代 = 从上一代往前找，第一代真跑到了执行器（日志里有会话 init）、
//     而且开的是新会话（拿的是完整提示）或续会话时已经带了这份增量（ptc.stop）；旧代码续会话的几代没交过（PR-02838 e4 / e5），跳过接着往前找。
//     正文对不上前缀（被重建过）就给现在正文的末尾、标明 whole；一代都找不到（审计过了留存期）而又是 waiting，同样给末尾，免得续上的会话又空等。
export const STOP_KINDS = Object.freeze({ waiting: 'waiting', budget: 'budget', failed: 'failed', interrupted: 'interrupted' })
const WORDS_MAX = 4000

/** 审计日志里最后一个主会话的 session_id（顶层 init 事件；子 agent 的带 parent_tool_use_id 不算）；没有返回 null。纯函数。 */
export const lastSessionIdOf = (logText) => {
  const lines = String(logText || '').split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].includes('"subtype":"init"')) continue
    try {
      const event = JSON.parse(lines[index])
      if (event?.type === 'system' && event.subtype === 'init' && !event.parent_tool_use_id && event.session_id) return event.session_id
    } catch {
      // worker 追加的 [retry] 这类非 JSON 行、截断的半行：跳过
    }
  }
  return null
}

/** 上一代停下等人、人回了话续起来的：返回 waitingHistory 里那一笔，否则 null。纯函数。 */
export const resumedFromWaitOf = (task) => {
  const last = Array.isArray(task?.waitingHistory) ? task.waitingHistory.at(-1) : null
  return last && (last.epoch || 0) === (task.epoch || 0) - 1 ? last : null
}

const tailOf = (text) => (text.length > WORDS_MAX ? `…${text.slice(-WORDS_MAX)}` : text)

/** 会话最后一次拿到正文之后正文多出来的话：{ words, whole? } 或 null（没有新话 / 找不到那一代）。readAudit(epoch) → 审计 JSON | null，hasSession(epoch) → 那一代日志里有没有会话 init。纯函数（读盘注入）。 */
export const newWordsOf = ({ task, readAudit, hasSession }) => {
  const now = String(task?.text || '')
  for (let epoch = (task?.epoch || 0) - 1; epoch >= 0; epoch -= 1) {
    const record = readAudit(epoch)
    if (!record) break // 过了留存期 / 没有这一代：再往前也找不到
    const ptc = record.workContext?.ptc
    if (!ptc || typeof ptc !== 'object' || (ptc.resumeSessionId && !ptc.stop) || !hasSession(epoch)) continue
    const seen = String(record.task?.text ?? '')
    if (!now.startsWith(seen)) return now.trim() ? { words: tailOf(now.trim()), whole: true } : null
    const rest = now.slice(seen.length).trim()
    return rest ? { words: tailOf(rest) } : null
  }
  return null
}

/**
 * 上一趟为什么停、停下后人又说了什么：{ kind, taskId, epoch, at, reason, words?, whole? }。prior = 认出来的上一趟（半成品 / 上一代现场：taskId / epoch / at / reason / auditJson）。
 * session = 这一趟续原会话（PTC）才算 words（开新会话的拿完整正文）。读盘可注入（单测）。
 */
export const resumeContextOf = ({ id, task, prior = null, session = false, dir = auditDirFor(id), readFile = readFileSync }) => {
  const readJson = (path) => {
    try {
      return JSON.parse(readFile(path, 'utf8'))
    } catch {
      return null
    }
  }
  const auditOf = (epoch) => join(dir, `${auditBasenameOf({ id: task.id, epoch })}.json`)
  const hasSession = (epoch) => {
    try {
      return Boolean(lastSessionIdOf(readFile(auditOf(epoch).replace(/\.json$/, '.log'), 'utf8')))
    } catch {
      return false
    }
  }
  const waited = resumedFromWaitOf(task)
  const priorRecord = prior?.auditJson ? readJson(prior.auditJson) : null
  const kind = waited ? STOP_KINDS.waiting : priorRecord?.failureFingerprint?.cls === 'timeout' ? STOP_KINDS.budget : priorRecord?.status === 'failed' ? STOP_KINDS.failed : STOP_KINDS.interrupted
  const found = session ? newWordsOf({ task, readAudit: (epoch) => readJson(auditOf(epoch)), hasSession }) : null
  const text = String(task?.text || '').trim()
  const fresh = found || (session && kind === STOP_KINDS.waiting && text ? { words: tailOf(text), whole: true } : null)
  return {
    kind,
    taskId: prior?.taskId || task.id,
    epoch: prior?.epoch ?? Math.max(0, (task.epoch || 0) - 1),
    at: prior?.at || null,
    // 等人停下的不是被打断：收尾记的 reason（「未完成，不往已有分支写半成品」这类）不当原因写给会话
    reason: kind === STOP_KINDS.waiting ? null : prior?.reason || null,
    ...(fresh ? { words: fresh.words, ...(fresh.whole ? { whole: true } : {}) } : {}),
  }
}

// ——— 普通改码单 / bug 单开工时认半成品（12-01 C3）———
/**
 * 已有 worktree 不干净时，问「这是不是 bot 某单留下的半成品」：{ own, other }（都 null = 认不出，按人类 WIP 的规矩改道隔离分支）。
 *   · own：本单（同一类、同一 task.id）留下的——记过 leftover 且对得上（same / advanced），或上一代认领（isPriorEpochClaim）；同 PTC 规则，接着做。
 *   · other：别的单（别的 task.id，或 PTC 单）留下、且对得上——不当人类 WIP；仍改道隔离分支（不往别的单的半成品上叠），结论里点名、私信负责人一次。
 * 返回的 own / other：{ taskId, epoch, kind, at, files, fileCount, reason, via: 'leftover' | 'advanced' | 'claim', hash, stop? }。deps 可注入（单测）。
 */
export const botLeftoverAt = ({ task, kind, workContext, deps = {} }) => {
  const d = { findLeftover, fingerprint: leftoverFingerprintOf, findClaim: findPriorClaim, isAncestor: isAncestorAt, contextOf: resumeContextOf, ...deps }
  const id = workContext.projectId
  const cwd = workContext.cwd
  const leftover = d.findLeftover({ id, cwd })
  const current = d.fingerprint({ cwd })
  if (!current?.ok) return { own: null, other: null }
  const pick = (source, via) => ({ taskId: source.taskId, epoch: source.epoch, kind: source.kind || null, at: source.at || null, files: current.files.slice(0, LEFTOVER_FILES_MAX), fileCount: current.files.length, reason: source.reason || null, via, hash: current.hash })
  const match = leftoverMatchOf({ leftover, current, isAncestor: (ancestor, head) => d.isAncestor({ cwd, ancestor, head }) })
  if (match) {
    const half = pick(leftover, match === 'same' ? 'leftover' : 'advanced')
    if (leftover.taskId === task.id && leftover.kind === kind) return { own: { ...half, stop: d.contextOf({ id, task, prior: leftover }) }, other: null }
    return { own: null, other: half }
  }
  const claim = d.findClaim({ id, task, cwd, kind })
  if (isPriorEpochClaim({ task, claim, current })) return { own: { ...pick(claim, 'claim'), stop: d.contextOf({ id, task, prior: claim }) }, other: null }
  return { own: null, other: null }
}

// ——— 接着会话做（aven 12-09 R2，docs/plan/plan-bot-finish-work-2026-12-09.md）———
export const TAKEOVER_COMMITS_MAX = 15
/**
 * 这一轮是接着会话没做完的做（lib/lark-session-claim sessionTakeoverOf 认）时，补上「会话做到哪了」：{ ...认出的那份, sameCwd, commits, files, fileCount, inbox } 或 null。
 *   · sameCwd：会话的工作目录就是（或在）这单的工作区里——它留下的未提交改动才算会话的半成品（lib/lark-runner-steps routeDirtyWorktree 据此原地接着做）；
 *   · commits：这条分支上接管以来的提交（git log --since，新的在前）；files：sameCwd 时工作区现有的未提交改动；
 *   · inbox：会话收件箱里这个需求接管以来的记录（lib/lark-session-inbox takeoverInboxOf）。
 * git / 读盘失败的那一项留空，不挡开工。deps 可注入（单测）。
 */
export const sessionTakeoverAt = ({ task, workContext, deps = {} }) => {
  const d = { readClaim, git: gitAt, readFile: (path) => readFileSync(path, 'utf8'), ...deps }
  const takeover = sessionTakeoverOf({ task, claim: d.readClaim(claimProjectOf(task)), ...(deps.now ? { now: deps.now } : {}), ...(deps.alive ? { alive: deps.alive } : {}) })
  const cwd = workContext?.cwd
  if (!takeover || !cwd) return null
  const own = takeover.cwd ? resolve(takeover.cwd) : ''
  const sameCwd = Boolean(own) && (own === resolve(cwd) || own.startsWith(`${resolve(cwd)}/`))
  const lines = (res) => (res?.status === 0 ? String(res.stdout || '').split('\n').map((line) => line.trimEnd()).filter(Boolean) : [])
  const commits = takeover.startedAt ? lines(d.git(cwd, ['log', `--since=${takeover.startedAt}`, '--format=%h %s', '-n', String(TAKEOVER_COMMITS_MAX), 'HEAD'])) : []
  const files = sameCwd ? lines(d.git(cwd, ['status', '--porcelain=v1', '-uall'])).map((line) => line.slice(3)) : []
  let raw = ''
  try {
    const path = sessionInboxPath(takeover.session)
    raw = path ? d.readFile(path) : ''
  } catch {
    raw = ''
  }
  return { ...takeover, sameCwd, commits, files: files.slice(0, LEFTOVER_FILES_MAX), fileCount: files.length, inbox: takeoverInboxOf({ raw, project: takeover.project, since: takeover.startedAt }) }
}
