/**
 * 验退单分诊成「修复已在代码里、不用再改」时回写 bug 表（aven 11-23「验退的 bug 相应的工作流逻辑也要加进来」，照 livesite bugpoll 2b）：
 *   · 修复已在这单的环境（worker 用 git 定，lib/lark-triage envFixStateOf）→「已推版」，备注「验退原因：<结论>（修复已在 <环境>，请 QA 复测）」；
 *   · 还没部署到 →「待推版」（下次部署 lib/lark-bug-retest-mark 自动改已推版），备注写「修复还没部署到 <环境>」；
 *   · 找不到修复提交 / 读不到 → 状态不动、备注照写、私信负责人。
 * 新单同样按这个定（aven 11-24 BUG-8438：代码修好了还没发版，被判成「不是问题」），备注段落标「排查」；新单找不到修复提交才走
 * lib/lark-bugtable-writeback markBugRecordNotIssue（不是问题）。
 */

import { appendBugRemark } from './lark-bug-remark-io.mjs'
import { botHead, isQaReturnTask } from './lark-bug-remark.mjs'
import { sendBugComment, sendPrincipalNote } from './lark-group-exit.mjs'
import { bugNoOf } from './lark-bug-handoff.mjs'
import { testerFieldOf, webDoneAudience } from './lark-bug-comment.mjs'
import { webDoneComment } from './lark-bug-other-ports.mjs'
import { multiPortPlan } from './lark-bug-retest-mark.mjs'

// 纯函数：{ status, entry }。
// transition = lib/lark-bug-flow 的流转名（状态按流转表写：表里已被人改走就不盖）。
export const planQaReturnEnvFix = ({ envFix, summary = '', doneValue, deployedValue, qaReturn = true, now = Date.now() }) => {
  const env = envFix?.env || '该环境'
  const head = `${botHead(now)}${qaReturn ? '验退：' : ''}${String(summary || '').trim()}`
  if (envFix?.inEnv === true) return { transition: 'qaReturnDeployed', status: deployedValue || null, entry: `${head}（修复已在 ${env}，请 QA 复测）` }
  if (envFix?.inEnv === false) return { transition: 'qaReturnUndeployed', status: doneValue || null, entry: `${head}（修复还没部署到 ${env}，等部署）` }
  return { transition: 'remark', status: null, entry: `${head}（没找到修复提交，状态没改）` }
}

// 纯函数：涉及别的端、还没都改完（aven 11-25 多端规则，lib/lark-bug-other-ports）→ 状态不动，备注说明等哪几端。
export const holdForOtherPorts = ({ plan, multi }) => (plan.status && multi && !multi.allDone
  ? { ...plan, transition: 'remark', status: null, held: true, entry: `${plan.entry}；还涉及 ${multi.missing.join('、')}，那边改完再改状态` }
  : plan)

export const markQaReturnEnvFix = async ({ config = {}, store = null, task, run, notify = sendPrincipalNote, now = Date.now(), readPorts = multiPortPlan, comment = sendBugComment }) => {
  const bug = config.bugTable
  if (!bug?.appToken || !bug?.tableId || !task?.recordId) return { ok: false, reason: 'bug 表没配齐' }
  const qaReturn = isQaReturnTask(task)
  const base = planQaReturnEnvFix({ envFix: task.outcome?.envFix, summary: task.outcome?.summary, doneValue: bug.doneValue, deployedValue: bug.deployedValue, qaReturn, now })
  const multi = base.status ? await readPorts({ config, bug, recordId: task.recordId, run }).catch(() => null) : null
  const plan = holdForOtherPorts({ plan: base, multi })
  const written = await appendBugRemark({ config, task, entry: plan.entry, transition: plan.transition, readFields: [testerFieldOf(bug)], run, logLabel: 'qa-return' })
  // 多端压住了状态、修复又已在环境：评论 Web 端已改完，@ 测试人员 cc 别的端负责人（同部署复测，lib/lark-bug-retest-mark）
  if (plan.held && written.ok && task.outcome?.envFix?.inEnv === true) {
    const posted = await comment({ config, task, recordId: task.recordId, elements: webDoneComment({ env: task.outcome.envFix.env, missing: multi.missing, ...webDoneAudience({ values: written.values, bug, myOpenId: bug.myOpenId || config.notifyOpenId, config, project: task.project || null }) }), deps: { run } })
    if (!posted.ok) console.warn(`[lark-gateway] ${task.id} 评论没发出去（不阻塞）：${posted.reason}`)
  }
  const why = !base.status ? '没找到这单的修复提交，不确定进没进环境' : !written.ok ? `表没写上（${written.reason}）` : plan.held ? null : written.kept || null
  if (why) {
    await notify({ config, store, text: `${bugNoOf(task)}${qaReturn ? ' 验退' : ''}：查下来代码里已经修好了，但${why}，状态没改，麻烦看一下。`, taskId: task.id, kind: 'qa-return-alert', idempotencyKey: `${task.recordId}-qa-return-e${task.epoch || 0}` }).catch(() => {})
  }
  return { ok: written.ok, status: written.ok ? written.status ?? null : null }
}
