/**
 * 挂起单已在别处做完（aven 12-01 PR-02838）：PTC 单 12:59 停在 waiting_confirmation 等确认，之后 aven 在会话里自己做完了——
 * 14:16 / 14:32 在 feature/PR-02838 上提交、14:22 发 dev、15:35 发 test，部署都核过；bot 那张单一直挂着，有人回一句就会在
 * 已发版的分支上重开 PTC、可能推翻重做。
 *
 * 只凭结构判（四条不变式第 1 条，不读人话）——条件全满足才结：
 *   · 这单挂起着（lib/lark-task-status isParked），是改码类（lib/lark-task-kind taskKindOf：ptc / change / bug；只读、自修、QA 实跑不算），
 *     不是会话登记的在等单（没有代码），没被自动结过（completedElsewhere，人「重开」之后也不再自动结——他重开就是要 bot 接着做）；
 *   · 有需求号和分支：task.branch，PTC / 普通改码没记就是 feature/<需求号>（lib/lark-ptc-worktree 的约定）；
 *   · 停下的时刻 = parkedAt（lib/lark-status 每次新进入挂起态时写，离开挂起清掉；读不到就不判）；
 *   · 这条分支在停下之后有新提交（提交时刻晚于停下），去掉标题末尾带着别的单 id 的（lib/lark-commit-tag：那是 bot 给同分支另一张单提交的）；
 *   · 并且这些新提交里至少一个出现在之后某次部署成功的登记里（lib/lark-deploy-watch：status=deployed、同分支、同需求号，commits 里有它）。
 *     只「有新提交」不够——有提交没发版可能是人还在改；发过版才算做完了。
 * 满足 → 任务库 closeAsExternallyResolved（completed_elsewhere，可「重开 <id>」），凭据记在 task.completedElsewhere，私信负责人一句
 *（出口 sendPrincipalNote，kind = closed_elsewhere），不发群。
 * bug 表来的单只结 bot 的任务、不改表状态：bug 单做没做完看表本身（QA 复测 / 待推版由表和部署核对那条路管，lib/lark-bug-retest-mark）；
 * 表上之后再有变化，bug 表对账照常按 followRecordChange 重开（lib/lark-bug-record-watch）。
 *
 * 挂在网关的挂起催办那一拍上（lark-gateway parkedTimer，15 分钟；先结这里、再催，结掉的不会再被催）。git 只走异步子进程
 *（lib/lark-git-committed runGit），网关闭包里不许同步子进程；只对「之后有同分支部署成功」的挂起单才读 git，平常一拍不起子进程。
 */

import { listWatches } from './lark-deploy-watch.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { localHHMM } from './lark-outbox.mjs'
import { isSessionWaitTask } from './lark-outbound-routes.mjs'
import { consumerRoot, larkDeployWatchDir } from './lark-paths.mjs'
import { safeProject } from './lark-project-id.mjs'
import { bugNoOfTask, mentionsBugNo } from './lark-bug-record.mjs'
import { COMMIT_TASK_TRAILER_FORMAT, commitTaskTagOf, withTaskTag } from './lark-commit-tag.mjs'
import { TASK_KINDS, taskKindOf } from './lark-task-kind.mjs'
import { deliverableOf, isDmCleared, isParked } from './lark-task-status.mjs'
import { BASE_REF, runGit } from './lark-git-committed.mjs'
import { sayParkedShipped } from './lark-human-text.mjs'
import { repoRoot } from './lark-worker-env.mjs'

// 改码类：PTC / 普通改码 / bug 表单（策略表里会在 worktree 里改代码、记半成品的那几类）。
const CHANGE_KINDS = new Set([TASK_KINDS.ptc, TASK_KINDS.change, TASK_KINDS.bug])
// 分支名只认普通字符（拼进 git 参数，不能以 - 开头被当成选项）。
const BRANCH_SAFE_RE = /^[\w.][\w./-]*$/
// 部署登记里每行提交是「<缩写 sha> <标题>」（lib/lark-ship 合并前记的）。
const SHA_HEAD_RE = /^([0-9a-f]{7,40})\b/i
const short = (sha) => String(sha || '').slice(0, 8)

/** 这单该看哪条分支：task.branch；PTC / 普通改码没记就是 feature/<需求号>。认不出返回 null。纯函数。 */
// 普通改码单（change）没记分支的也是 feature/<需求号>（aven 12-09 R4：需求发版后同需求挂着的旧改码单要能结掉；结不结仍要「停下之后的新提交进了部署」）。
// bug 单不默认（常和别的活共用需求分支，只认点名它 bug 号的提交，见 completedElsewhereOf）。
const FEATURE_BRANCH_KINDS = new Set([TASK_KINDS.ptc, TASK_KINDS.change])
export const branchOfTask = (task) => {
  const branch = task?.branch || (FEATURE_BRANCH_KINDS.has(taskKindOf(task)) && safeProject(task?.project) ? `feature/${safeProject(task.project)}` : null)
  return branch && BRANCH_SAFE_RE.test(branch) ? branch : null
}

/** 够不够格判（不看 git / 部署）：返回 { project, branch, parkedMs }，不够格 null。纯函数。 */
export const elsewhereSubjectOf = (task) => {
  if (!task || !isParked(task.status) || task.completedElsewhere || isSessionWaitTask(task) || isDmCleared(task)) return null
  const kind = taskKindOf(task)
  if (!CHANGE_KINDS.has(kind)) return null
  const project = safeProject(task.project)
  const branch = branchOfTask(task)
  const parkedMs = Date.parse(task.parkedAt || '')
  if (!project || !branch || !Number.isFinite(parkedMs)) return null
  return { project, branch, parkedMs, kind }
}

// 同分支、同需求号（登记没记需求号的不比）、停下之后合进的部署成功登记。
const deployedAfter = ({ watches, project, branch, parkedMs }) => watches.filter((watch) =>
  watch?.status === 'deployed' && watch.branch === branch &&
  (!watch.projectId || safeProject(watch.projectId) === project) &&
  Date.parse(watch.startedAt || '') >= parkedMs)

/**
 * 判定（纯函数）：task、这条分支上的提交（[{ sha 全长, at ISO, subject }]，调用方读停下之后的，这里再按时刻筛一遍）、部署登记列表。
 * 返回凭据 { branch, parkedAt, commits: [{ sha, subject, at }], deploys: [{ id, env, mergeSha, startedAt, finishedAt }] }；不满足 null。
 */
export const completedElsewhereOf = ({ task, commits = [], watches = [] }) => {
  const subject = elsewhereSubjectOf(task)
  if (!subject) return null
  const own = new Set([task.id, task.recordId].filter(Boolean))
  const bugNo = subject.kind === TASK_KINDS.bug ? bugNoOfTask(task) : null
  const fresh = commits.filter((commit) => {
    if (!commit?.sha || !(Date.parse(commit.at || '') > subject.parkedMs)) return false
    const tag = commitTaskTagOf(commit.subject)
    if (tag && !own.has(tag)) return false
    // bug 单常和别的活共用需求分支（12-01）：会话里为别的事提交、发了版，不能拿来证明这条 bug 修好了——bug 单只认标题里点名它 bug 号的提交，
    // 或带本单 id 的。认不出 bug 号的 bug 单不判（宁可留着等人，不误结）。
    if (subject.kind === TASK_KINDS.bug) return own.has(tag) || (Boolean(bugNo) && mentionsBugNo(commit.subject, bugNo))
    return true
  })
  if (!fresh.length) return null
  const shipped = new Map()
  const deploys = []
  for (const watch of deployedAfter({ watches, ...subject })) {
    const heads = (watch.commits || []).map((line) => SHA_HEAD_RE.exec(String(line).trim())?.[1]?.toLowerCase()).filter(Boolean)
    const hits = fresh.filter((commit) => heads.some((head) => commit.sha.toLowerCase().startsWith(head)))
    if (!hits.length) continue
    for (const commit of hits) shipped.set(commit.sha, commit)
    deploys.push({ id: watch.id, env: watch.env, mergeSha: watch.mergeSha || null, startedAt: watch.startedAt || null, finishedAt: watch.finishedAt || null })
  }
  if (!deploys.length) return null
  const byTime = (a, b) => String(a.at || a.startedAt || '').localeCompare(String(b.at || b.startedAt || ''))
  return {
    branch: subject.branch,
    parkedAt: new Date(subject.parkedMs).toISOString(),
    commits: [...shipped.values()].sort(byTime).map(({ sha, subject: title, at }) => ({ sha, subject: title || '', at })),
    deploys: deploys.sort(byTime),
  }
}

/** 私信负责人的那句（纯函数）：哪个需求的哪张单、凭什么判完成、要接着做回什么（现成口令「重开 <id>」，lib/lark-grants reopen_task）。 */
export const sayClosedElsewhere = ({ task, evidence }) => {
  const envs = evidence.deploys.map((deploy) => `${deploy.env}（${localHHMM(deploy.startedAt)} 合进）`).join('、')
  const commits = evidence.commits.map((commit) => short(commit.sha)).join('、')
  return [
    `${safeProject(task.project)} 那张单 ${task.id}（${localHHMM(evidence.parkedAt)} 停下等你）我结了：停下之后 ${evidence.branch} 上有新提交 ${commits}，已经发到 ${envs}并部署好了，看是在别处做完了。`,
    `要 bot 接着做，回「重开 ${task.id}」。`,
  ].join('\n')
}

// `git log` 一行：<全长 sha>\t<提交时刻 ISO>\t<标题>。
// 每行 <sha>\t<时间>\t<标题>\x1f<lark-task trailer>：任务 id 12-09 起在正文 trailer，接回标题末尾（新旧提交都认，lib/lark-commit-tag withTaskTag）
const parseLog = (text) => String(text || '').split('\n').flatMap((line) => {
  const [sha, at, ...rest] = line.split('\t')
  const [subject, trailer = ''] = rest.join('\t').split('\x1f')
  return /^[0-9a-f]{40,64}$/.test(sha || '') ? [{ sha, at, subject: withTaskTag(subject, trailer) }] : []
})

/** 分支在 sinceIso 之后的提交：本地分支和 origin 上的各读一遍合起来（worktree 共用 refs；人可能只推了远端）。读不到返回 []。 */
export const branchCommitsSince = async ({ branch, sinceIso, root = consumerRoot, git = runGit }) => {
  const seen = new Map()
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    const out = await git(root, ['log', '-n', '200', `--since=${sinceIso}`, `--format=%H%x09%cI%x09%s%x1f${COMMIT_TASK_TRAILER_FORMAT}`, ref, '--'])
    for (const commit of parseLog(out)) if (!seen.has(commit.sha)) seen.set(commit.sha, commit)
  }
  return [...seen.values()]
}

/**
 * 网关那一拍：挂起的改码单逐张判，满足就结单 + 私信负责人。deps 可注入（单测）：listWatches()、commitsOf({ branch, sinceIso })、sendPrincipalNote。
 * 返回结掉的 [{ id, evidence }]。
 */
export const closeCompletedElsewhere = async ({ config, store, now = Date.now(), deps = {} }) => {
  const subjects = store.list().map((task) => ({ task, subject: elsewhereSubjectOf(task) })).filter((item) => item.subject)
  if (!subjects.length) return []
  const watches = (deps.listWatches || (() => listWatches({ dir: larkDeployWatchDir })))()
  const closed = []
  for (const { task, subject } of subjects) {
    // 停下之后同分支没有部署成功的：不读 git（平常一拍不起子进程）
    if (!deployedAfter({ watches, ...subject }).length) continue
    const commits = await (deps.commitsOf || branchCommitsSince)({ branch: subject.branch, sinceIso: new Date(subject.parkedMs).toISOString() })
    const evidence = completedElsewhereOf({ task, commits, watches })
    if (!evidence) continue
    const outcome = store.closeAsExternallyResolved({ id: task.id, operator: 'parked-elsewhere', closureReason: 'completed_elsewhere', note: `停下之后 ${evidence.branch} 上的提交 ${evidence.commits.map((c) => short(c.sha)).join('、')} 已发到 ${evidence.deploys.map((d) => d.env).join('、')} 部署成功，按已在别处完成结单。` })
    if (!outcome) continue
    // 凭据记在单上（人「重开」时 reopenClosed 不清它）：同一张单只自动结一次。
    outcome.task.completedElsewhere = { ...evidence, closedAt: new Date(now).toISOString() }
    store.upsert(outcome.task)
    closed.push({ id: task.id, evidence })
    console.log(`[lark-gateway] 挂起单在别处已完成 ${task.id}（${subject.project} ${subject.branch}）：提交 ${evidence.commits.map((c) => short(c.sha)).join('、')} 已部署 ${evidence.deploys.map((d) => `${d.env} ${d.id}`).join('、')}，结单`)
    const receipt = await (deps.sendPrincipalNote || sendPrincipalNote)({ config, store, text: sayClosedElsewhere({ task, evidence }), taskId: task.id, kind: 'closed_elsewhere', idempotencyKey: `elsewhere-${task.id}`.slice(0, 50) })
    if (!receipt?.ok) console.warn(`[lark-gateway] 挂起单在别处已完成 ${task.id}：私信负责人没发出（${receipt?.reason || '?'}）`)
  }
  return closed
}

// ── 第二种凭据：挂起之后需求已合进 online（aven 12-07 PR-02838，原在 lib/lark-daily-digest，12-09 R4 收到这里：「需求上线了就结掉旧单」只在本文件判）。
// 上面那种看「停下之后同分支的新提交发到了哪次部署」，这种看「停下之后 feature/<需求号> 合进了 online」——等材料超 24h 的改码单，需求都上线了还挂着就是过时了。
// 只在每日汇总前核一次（lib/lark-daily-digest settleBeforeDigest，要读 git、不放在 15 分钟那一拍上）。
const PARKED_MS = 24 * 60 * 60_000
// 「等材料超 24h」那组：挂起满 24h、不是反问、改码类。每日汇总（lib/lark-daily-digest）列它，settleShipped 也只核它。
export const isStaleParkedChange = (task, now = Date.now()) =>
  isParked(task?.status) && !task.askBack && deliverableOf(task) === 'change' && now - (Date.parse(task.parkedAt || task.updatedAt || '') || now) > PARKED_MS

// origin/online 第一父链上、挂起之后、标题里写「feature/<需求号>」合进来的合并提交（不认「online 合进 feature」那种）。
// 只读本地 ref：没 fetch 到的下一轮再结，不为它联网。→ { sha, at, subject } / null（没有、或 git 读不到）。
export const parseShippedMerge = ({ stdout = '', project }) => {
  for (const line of String(stdout).split('\n')) {
    const [sha, at, ...rest] = line.split('\t')
    const subject = rest.join('\t')
    if (sha && subject.includes(`feature/${project}`) && !subject.includes(`into 'feature/${project}`) && !subject.includes(`into feature/${project}`)) return { sha: sha.slice(0, 10), at, subject }
  }
  return null
}
// git：gateway 里只能用 lark-git-committed 的 runGit（异步只读，读不到返回 null；__tests__/lark-gateway-purity）
export const findShippedMerge = async ({ project, since, git = runGit, root = repoRoot }) => {
  if (!project || !since) return null
  const stdout = await git(root, ['log', BASE_REF, '--first-parent', '--merges', `--since=${since}`, '--fixed-strings', `--grep=feature/${project}`, '--format=%H%x09%cI%x09%s'], { timeoutMs: 10_000 })
  return stdout == null ? null : parseShippedMerge({ stdout, project })
}

// 逐条核「等材料超 24h」的改码单：挂起之后需求已合进 online 的结单，合并私信一条。返回结掉的任务 id。
export const settleShipped = async ({ config = {}, store, now = Date.now(), find = findShippedMerge, send = sendPrincipalNote, chatNames = {}, log = console.log }) => {
  if (!config.notifyOpenId || !store?.list) return []
  const settled = []
  for (const task of store.list()) {
    if (!isStaleParkedChange(task, now)) continue
    const merge = await find({ project: task.project, since: task.parkedAt || task.updatedAt }).catch(() => null)
    if (!merge) continue
    store.closeAsExternallyResolved?.({ id: task.id, closureReason: 'completed_elsewhere', note: `挂起之后需求已合进 online（${merge.sha} ${merge.subject}），发「等你决定的」前核对，自动结单。` })
    settled.push({ task, merge })
  }
  if (!settled.length) return []
  log(`[lark-gateway] 等你决定的：${settled.length} 条等材料的单需求已上线，结单不列（${settled.map(({ task }) => task.id).join('、')}）`)
  const ids = settled.map(({ task }) => task.id)
  await send({ config, store, text: sayParkedShipped({ items: settled, chatNames }), kind: 'parked_shipped', idempotencyKey: `parked-shipped-${ids.join(',').slice(-60)}`, ...(ids.length === 1 ? { taskId: ids[0] } : {}) })
  return ids
}

