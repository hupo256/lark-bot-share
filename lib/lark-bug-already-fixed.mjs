/**
 * bot 修 bug 前后先看需求分支上是不是别人已经修了（aven 11-25 PR-02374 BUG-8382）：
 * 那单 11-23 领单时查重（lib/lark-bug-dedupe，只在领单时、只是提醒）没查到；11-25 20:49 被重新拉起来开工，
 * 10 分钟后人在需求分支上提交了「BUG-8382」的修复，bot 修完合回冲突、留了 unmerged 分支，重复干了一遍。
 * 所以两处都查（硬拦）：开工前（lib/lark-worker-run 分诊之前）、合回前（lib/lark-bug-selftest-gate mergeViaQueue 每次排队）。
 * 只认「这单开始以后（验退的从验退起）、需求分支上、提交说明里写了这个 BUG 编号、不是这单自己」的提交；
 * 查到就按「分支里已修好」结（no_change_needed + env_version），修复进没进环境 git 定，网关照常改待推版 / 已推版（lib/lark-bug-qa-return）。
 */

import { spawnSync } from 'node:child_process'

import { bugRefRe } from './lark-bug-record.mjs'
import { readBugMetaFromText } from './lark-bugtable-parse.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'

const FS = '\x1f'
const RS = '\x1e'
const syncGit = (repo, args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 30_000 })

// 认这个编号的正则在 lib/lark-bug-record（12-01 C9 收口），这里转出去给老调用方。
export { bugRefRe }

// 纯函数：git log 输出 → 别人修这单的提交 [{ sha, short, author, at, subject }]（去掉这单自己的：标题带 [记录 id] 或 lark-task 尾注）。
export const foreignFixesOf = ({ stdout = '', bugNo, recordId }) => {
  const re = bugRefRe(bugNo)
  if (!re) return []
  return String(stdout).split(RS).map((chunk) => chunk.trim()).filter(Boolean).map((chunk) => {
    const [sha, short, author, at, subject = '', body = ''] = chunk.split(FS)
    return { sha, short, author, at, subject, body }
  }).filter((c) => c.sha && re.test(`${c.subject}\n${c.body}`))
    .filter((c) => !recordId || (!c.subject.includes(`[${recordId}]`) && !c.body.includes(`lark-task: ${recordId}`)))
    .map(({ body, ...c }) => c)
}

// 纯函数：从什么时候算「这单开始以后」：验退 / 重开的从重开起，否则从建单起。
export const sinceOf = (task = {}) => task.reopenedAt || task.createdAt || null

/** 需求分支 ref 上别人修这单的提交。git 可注入（同步 / 异步都行）；读不到返回 []，不挡开工。 */
export const findForeignFixes = async ({ task, repo, ref = 'HEAD', git = syncGit }) => {
  if (!isBugTableTask(task) || !repo) return []
  const bugNo = readBugMetaFromText(task.text).bugNo
  const digits = String(bugNo || '').match(/\d+/)?.[0]
  if (!digits) return []
  const since = sinceOf(task)
  const res = await git(repo, ['log', ...(since ? [`--since=${since}`] : []), '-i', '--fixed-strings', `--grep=BUG-${digits}`, `--format=%H${FS}%h${FS}%an${FS}%ad${FS}%s${FS}%b${RS}`, '--date=format:%m-%d %H:%M', ref])
  if (res?.status !== 0) return []
  return foreignFixesOf({ stdout: res.stdout, bugNo, recordId: task.recordId || task.id })
}

/** 这些提交进没进这单的环境（同 lib/lark-triage envFixStateOf 的口径）：{ env, commits, inEnv }。 */
export const envFixOfCommits = async ({ task, repo, commits, git = syncGit }) => {
  const env = String(readBugMetaFromText(task?.text).env || '').trim().toLowerCase()
  if (!['test', 'pre', 'dev'].includes(env) || !commits.length) return { env: env || null, commits: commits.length, inEnv: null }
  if ((await git(repo, ['fetch', '-q', 'origin', env]))?.status !== 0) return { env, commits: commits.length, inEnv: null }
  let inEnv = true
  for (const c of commits) {
    if ((await git(repo, ['merge-base', '--is-ancestor', c.sha, `origin/${env}`]))?.status !== 0) inEnv = false
  }
  return { env, commits: commits.length, inEnv }
}

// 纯函数：结论那句（进 bug 备注「排查」段，给 QA 的 bot 看，提交号照写）。
export const alreadyFixedSummary = (commits) =>
  `需求分支上已有别人修这单的提交：${commits.slice(0, 3).map((c) => `${c.short} ${c.author} ${c.at}「${c.subject}」`).join('；')}，bot 没重复改`

/** 开工前：查到就返回这单的结论（结构同执行器结果），没查到返回 null。 */
export const alreadyFixedResult = async ({ task, repo, ref, git = syncGit }) => {
  const commits = await findForeignFixes({ task, repo, ref, git })
  if (!commits.length) return null
  return {
    status: 'no_change_needed', summary: alreadyFixedSummary(commits), checks: [], changedFiles: [], warnings: [], blockers: null,
    owner: 'QA', noChangeReason: 'env_version', basis: null, nextStep: null, failureKind: null,
    envFix: await envFixOfCommits({ task, repo, commits, git }),
  }
}
