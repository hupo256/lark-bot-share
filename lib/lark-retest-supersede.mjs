/**
 * 部署复测换代的执行部分（aven 11-26 提速）：网关开新的部署复测时，同需求、同环境还没收口的旧复测由它取代。
 * 谁取代谁只在 lib/lark-requirement（replaceableRetestsFor / retestSupersedes）定；这里只做三件事：
 *   1. 判包含：新的合并提交包含旧的吗（git merge-base --is-ancestor，判不了返回 null，规则按合并时间先后）；
 *   2. 并范围：旧复测覆盖的登记（它自己的 + 它当初并进来的）的提交清单并进这次的登记，复测一起测——
 *      复测只测「这次合进环境的提交」，不并的话旧那次的改动就没人测了；
 *   3. 结旧单：任务库 supersedeRetest（superseded + epoch++，不私信、不发群；跑着的由 worker 协作式取消停下）。
 */

import { consumerRoot } from './lark-paths.mjs'
import { runGit } from './lark-git-committed.mjs'
import { replaceableRetestsFor, retestSupersedes } from './lark-requirement.mjs'

const short = (sha) => String(sha || '').slice(0, 8)
const uniq = (items) => [...new Set(items.filter(Boolean))]

/** 新复测在车道上的样子（建单前就要判）：项目号取法与 buildRetestTask 一致。 */
const probeOf = ({ watch, sourceTask, now }) => ({
  id: `retest-${watch.id}`,
  project: sourceTask?.project || watch.projectId || null,
  deployRetest: { env: watch.env, branch: watch.branch, mergeSha: watch.mergeSha, mergedAt: watch.startedAt || null },
  createdAt: new Date(now).toISOString(),
})

/**
 * 这次部署要取代的旧复测。contains({ older, newer, env }) → true / false / null（判不了）；不传按合并时间先后。
 * 判包含出错不挡开复测：按判不了处理。
 */
export const findStaleRetests = async ({ watch, sourceTask = null, tasks = [], contains = null, now = Date.now() }) => {
  const probe = probeOf({ watch, sourceTask, now })
  const stale = []
  for (const older of replaceableRetestsFor({ task: probe, tasks })) {
    const verdict = contains
      ? await Promise.resolve(contains({ older: older.deployRetest.mergeSha, newer: watch.mergeSha, env: watch.env })).catch(() => null)
      : null
    if (retestSupersedes({ older, newer: probe, contains: verdict })) stale.push(older)
  }
  return stale
}

// 旧复测覆盖的登记：它自己的 + 它当初取代时并进来的
const coveredWatchIdsOf = (task) => (task.deployRetest?.covers?.length ? task.deployRetest.covers : [task.deployRetest?.watchId])

/**
 * 把旧复测的范围并进这次的登记（纯函数）：提交清单取并集（旧的在前、去重），记下覆盖了哪些登记、取代了哪几单。
 * 旧登记读不到（7 天清理）的那部分提交就没有了，照这次的测。
 */
export const widenWatchScope = ({ watch, stale = [], watches = [] }) => {
  if (!stale.length) return watch
  const byId = new Map(watches.map((entry) => [entry.id, entry]))
  const covers = uniq([...stale.flatMap(coveredWatchIdsOf), watch.id])
  const commits = uniq([...covers.filter((id) => id !== watch.id).flatMap((id) => byId.get(id)?.commits || []), ...(watch.commits || [])])
  return {
    ...watch,
    commits,
    covers,
    supersedes: stale.map((task) => ({ id: task.id, mergeSha: task.deployRetest?.mergeSha || null })),
  }
}

/** 旧复测带着的 bug 记录 ID：这些在旧那次部署时已经写过「已发 X」，这次不再写一遍。 */
export const staleBugRecordIds = (stale = []) => new Set(stale.flatMap((task) => (task.deployRetest?.bugs || []).map((bug) => bug.recordId)))

/** 结掉旧复测（任务库 supersedeRetest），只记日志，不对外说话。返回结掉的 id。 */
export const supersedeStaleRetests = ({ store, stale = [], task, log = console.log }) => {
  const closed = []
  for (const older of stale) {
    const note = `被 ${task.id}（部署 ${short(task.deployRetest?.mergeSha)}）取代，不再单独复测；它的改动并进那一单一起测。`
    const outcome = store.supersedeRetest?.({ id: older.id, byId: task.id, note })
    if (!outcome) continue
    closed.push(older.id)
    log(`[lark-gateway] 部署复测换代：${older.id}（${outcome.previousStatus}，部署 ${short(older.deployRetest?.mergeSha)}）由 ${task.id}（部署 ${short(task.deployRetest?.mergeSha)}）取代`)
  }
  return closed
}

/** 网关用的「新的合并提交包含旧的吗」：业务仓里异步跑 git（不卡网关）；任一提交本地没有（fetch 后仍没有）就判不了。 */
export const gitRetestContains = async ({ older, newer, env, root = consumerRoot, git = runGit }) => {
  if (!older || !newer) return null
  if (env) await git(root, ['fetch', '-q', 'origin', env])
  for (const sha of [older, newer]) if ((await git(root, ['cat-file', '-e', `${sha}^{commit}`])) === null) return null
  return (await git(root, ['merge-base', '--is-ancestor', older, newer])) !== null
}
