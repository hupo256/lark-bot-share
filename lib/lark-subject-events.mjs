/**
 * 任务落地时发的结构事件（按事项认的在等单，aven 12-09，docs/plan/plan-subject-waits-2026-12-09.md 4c / 4f）：
 * 结论已经由各自的模块判过一次，这里只把结构字段拼成事件交给 lib/lark-subject-waits publishSubjectEvent，不重判。
 *   · own_task：我们自己的改码单交付了（契约 change、状态 done、没报「没提交」）。subjects = task:<单 id> + 这单的 bug 号（只认 bug 表来的单，
 *     编号按 lib/lark-bug-record bugNoOfTask 取；群里交办的单正文里提到的 BUG 号不算——那只是提到，不一定是这单修的）+ 需求号（宽键，own_task 不是 broad 来源，只是附带）。
 *   · deploy：部署复测出结论（task.deployRetest、done / done_with_warnings）。只信结论里 judgeDeploy 判出的 mark（lib/lark-verdict，不重判）：
 *     「部署核对」那一项 ok → 需求号（deploy 是 broad 来源）；带上的每条 bug 按 lib/lark-bug-retest-mark retestItemForBug 定那一项，ok 的带上 bug 号。没验到 / 没生效的都不发。
 * 调用方：lib/lark-delivery deliverOutcome 交付成功之后（同一次交付重试时 ref 相同，在等单上只记一笔）。纯函数 + 一个发事件的入口。
 */
import { DEPLOY_CHECK_ITEM_PREFIX } from './lark-deploy-check-item.mjs'
import { bugNoOfTask } from './lark-bug-record.mjs'
import { retestBugsOf, retestItemForBug } from './lark-bug-retest-mark.mjs'
import { isBugId, safeProject } from './lark-project-id.mjs'
import { publishSubjectEvent } from './lark-subject-waits.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'
import { deliverableOf, isDone } from './lark-task-status.mjs'

const iso = (ms) => new Date(ms).toISOString()
const projectSubject = (task) => (safeProject(task?.project) ? [{ type: 'project', key: safeProject(task.project) }] : [])
const bugSubject = (bugNo) => (isBugId(String(bugNo || '').toUpperCase()) ? [{ type: 'bug', key: String(bugNo).toUpperCase() }] : [])

/** 我们自己的改码单交付了 → own_task 事件；不是就 null。纯函数。 */
export const ownTaskEventOf = ({ task, status, now = Date.now() }) => {
  if (!task?.id || status !== 'done' || deliverableOf(task) !== 'change' || task.deployRetest) return null
  if (task.outcome?.change?.committed === false) return null
  const subjects = [{ type: 'task', key: task.id }, ...(isBugTableTask(task) ? bugSubject(bugNoOfTask(task)) : []), ...projectSubject(task)]
  return { source: 'own_task', subjects, verdict: 'done', evidence: `改好了（提交在 ${task.branch || '本单分支'}）`, ref: `own_task:${task.id}:e${task.epoch || 0}`, at: iso(now) }
}

/** 部署复测「已生效」→ deploy 事件；没有已生效的那项就 null。纯函数。 */
export const deployEventOf = ({ task, status, now = Date.now() }) => {
  if (!task?.deployRetest || !isDone(status)) return null
  const items = Array.isArray(task.outcome?.report?.items) ? task.outcome.report.items : []
  const check = items.find((item) => String(item?.name || '').startsWith(DEPLOY_CHECK_ITEM_PREFIX)) || null
  const bugs = retestBugsOf(task).filter((b) => retestItemForBug({ items, bugNo: b.bugNo }).item?.mark === 'ok').flatMap((b) => bugSubject(b.bugNo))
  const subjects = [...(check?.mark === 'ok' ? projectSubject(task) : []), ...bugs]
  if (!subjects.length) return null
  const env = task.deployRetest.env || '?'
  return { source: 'deploy', subjects, verdict: 'done', evidence: `已部署到 ${env}、核对通过${bugs.length ? `（${bugs.map((s) => s.key).join('、')}）` : ''}`, ref: `deploy:${task.id}:e${task.epoch || 0}`, at: iso(now), env }
}

/** 这单落地该发的结构事件（纯函数）。 */
export const taskSubjectEvents = ({ task, status, now = Date.now() }) => [ownTaskEventOf({ task, status, now }), deployEventOf({ task, status, now })].filter(Boolean)

/** 发出去（publishSubjectEvent 自己吞错，绝不挡交付）。返回各事件的处理结果。 */
export const publishTaskSubjectEvents = async ({ config, store, task, status, now = Date.now(), deps = {} }) => {
  const publish = deps.publishSubjectEvent || publishSubjectEvent
  const out = []
  try {
    for (const event of taskSubjectEvents({ task, status, now })) out.push({ source: event.source, results: await publish({ config, store, event, now }) })
  } catch (error) {
    console.warn(`[lark-gateway] ${task?.id || '?'} 结构事件没发成（忽略）：${String(error?.message || error).slice(0, 160)}`)
  }
  return out
}
