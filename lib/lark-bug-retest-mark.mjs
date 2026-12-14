/**
 * 部署 / 复测之后回写 bug 表（aven 11-23 PR-02374，状态流转照 livesite bugpoll deployed.py：「待处理 → 修复中 → 待推版 → 已推版 … → 验退」）。
 *   · 部署（markDeployedBugs）：这次合进环境、改动在这次提交里的 bug 单，「待推版」→「已推版」（config.bugTable.deployedValue），备注一行「已发 <环境>」。
 *     只改：环境字段就是这次部署的环境（Test 的单发 test、Pre 的单发 pre；别的环境的单等它自己的环境部署，livesite 11-02）；
 *     涉及端口只有 Web（含后端的单「待推版」等的是后端发版，前端部署不代表那边也发了，负责人确认后手动改，livesite 10-28）；
 *     dev 不改（aven：「dev 不用，只有 test / pre」）。
 *   · 复测（markRetestedBugs）：只写备注——「<环境> 复测通过」/「没生效 / 没验到：原因」。「xx测试通过 / 验收中 / 验收通过」是 QA 的状态，bot 不改。
 *     改成「已推版」的单另在记录下评论 @ 测试人员请复验（出口 lib/lark-group-exit sendBugComment）。
 *     涉及别的端的单（aven 11-25）：状态不动，评论写「Web 端已改完并部署到 <环境>」；备注 / 评论里别的端都说改完了（Web 最后）才改「已推版」并 @ 测试人员。
 *     发版前自测一次、部署后不再跑用例，只核部署（aven 11-27）：这条 bug 在结论里没有自己那一项时，按「部署核对」那一项定——
 *     核过了照通过处理（改「已推版」、@ 测试人员复验），没核过只写备注；两样都没有才跳过（retestItemForBug）。
 * best-effort：读写失败只记日志。
 */

import { DEPLOY_CHECK_ITEM_PREFIX } from './lark-archive-retest.mjs'
import { BUGTABLE_FIELD_DEFAULTS, readOptionNames } from './lark-bugtable-parse.mjs'
import { mentionsBugNo } from './lark-bug-record.mjs'
import { botHead } from './lark-bug-remark.mjs'
import { peopleOf, retestReadyComment, testerFieldOf, webDoneAudience } from './lark-bug-comment.mjs'
import { sendBugComment } from './lark-group-exit.mjs'
import { readRecordComments } from './lark-bug-comments-read.mjs'
import { isFrontPort, otherPortsDone, otherPortsOf, webDoneComment } from './lark-bug-other-ports.mjs'
import { partiesForPorts, planFrontDone } from './lark-bug-reassign.mjs'
import { readRecordFields, remarkFieldOf, writeBugRecord } from './lark-bug-record-io.mjs'

export const DEPLOY_MARK_ENVS = ['test', 'pre']
// 一轮里几条 bug 同时写（每条各自的记录锁；写备注要开模型比对，一条最长 2 分钟，原来逐条串行一轮能拖好几分钟，11-29 复查 E）
export const MARK_CONCURRENCY = 3
const mapLimited = async (list, limit, fn) => {
  const out = new Array(list.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const i = next
      next += 1
      out[i] = await fn(list[i], i)
    }
  }))
  return out
}
const MARK_TEXT = { not_usable: '没生效', not_done: '没验到', unverified: '待验证（没有实测记录）' }

// 纯函数：这次部署要不要把这条 bug 改「已推版」→ { status: 新状态 | null, reason: 不改的原因 | null }。
export const planDeployMark = ({ env, currentStatus, bugEnvs = [], ports = [], doneValue, deployedValue }) => {
  if (!DEPLOY_MARK_ENVS.includes(env) || !deployedValue) return { status: null, reason: `${env} 部署不改状态` }
  if (currentStatus !== doneValue) return { status: null, reason: `状态是「${currentStatus || '空'}」，不是「${doneValue}」` }
  if (!bugEnvs.some((e) => e.toLowerCase() === env)) return { status: null, reason: `环境是 ${bugEnvs.join('、') || '空'}，等它自己的环境部署后再改` }
  const others = ports.filter((p) => !isFrontPort(p))
  if (others.length) return { status: null, reason: `还涉及 ${others.join('、')}，前端部署不代表那边也发了，确认后手动改「${deployedValue}」` }
  return { status: deployedValue, reason: null }
}

// 这单带上的 bug：deployRetest.bugs；没有（登记早于这条规则的复测单）就从复测提示里的「<<<BUG 编号 … 记录 ID：rec…」段落取。
export const retestBugsOf = (task) => {
  if (Array.isArray(task?.deployRetest?.bugs) && task.deployRetest.bugs.length) return task.deployRetest.bugs
  return [...String(task?.text || '').matchAll(/<<<BUG (\S+?)(?:（[^）]*）)?\n([\s\S]*?)\nBUG(?:\n|$)/g)]
    .map((m) => ({ bugNo: m[1], recordId: m[2].match(/记录 ID：(\S+)/)?.[1] || null }))
    .filter((b) => b.recordId)
}

// 部署好了：逐条记一句「已发 <环境>」，状态不动（aven 11-25 plan-local-gate-deploy-check §1：「已推版」= 环境上跑的就是测过的那份代码，
// 部署后核对通过才改，见 markRetestedBugs）。返回 [{ bugNo, status: null, reason }]。deps：run、now 可注入。
export const markDeployedBugs = async ({ config = {}, env, bugs = [], mergeSha = '', run, now = Date.now() }) => {
  if (!run && process.env.NODE_TEST_CONTEXT) return []
  const bug = config.bugTable
  if (!bug?.appToken || !bug?.tableId || !bugs.length || !DEPLOY_MARK_ENVS.includes(env)) return []
  const f = { env: bug.envField || BUGTABLE_FIELD_DEFAULTS.envField, port: bug.portField || BUGTABLE_FIELD_DEFAULTS.portField }
  return mapLimited(bugs, MARK_CONCURRENCY, async (b) => {
    const written = await writeBugRecord({
      config,
      recordId: b.recordId,
      transition: 'remark',
      readFields: [f.env, f.port],
      run,
      logLabel: `deployed ${b.bugNo} ${env}`,
      plan: (values, { current }) => {
        const plan = planDeployMark({ env, currentStatus: current, bugEnvs: readOptionNames(values[f.env]), ports: readOptionNames(values[f.port]), doneValue: bug.doneValue, deployedValue: bug.deployedValue })
        return plan.status ? { entry: `${botHead(now)}已发 ${env}${mergeSha ? `（合并提交 ${String(mergeSha).slice(0, 8)}）` : ''}，部署核对通过后改「${bug.deployedValue}」` } : { skip: plan.reason }
      },
    })
    if (!written.ok) return { bugNo: b.bugNo, status: null, reason: `没写上：${written.reason}` }
    return { bugNo: b.bugNo, status: null, reason: written.skipped || written.kept || '部署核对通过后再改' }
  })
}

// 纯函数：部署知会里带的一句。
export const deployMarkLine = (results = []) => {
  if (!results.length) return ''
  const moved = results.filter((r) => r.status).map((r) => r.bugNo)
  const held = results.filter((r) => !r.status).map((r) => `${r.bugNo}（${r.reason}）`)
  return [moved.length ? `${moved.join('、')} 已改「${results.find((r) => r.status).status}」` : null, held.length ? `没改：${held.join('；')}` : null].filter(Boolean).join('；')
}

// 纯函数：这条 bug 在复测结论里的那一项（name 以 bug 编号开头 / 含 bug 编号）。按编号边界认（lib/lark-bug-record mentionsBugNo）：
// 原来 includes(bugNo)，BUG-844 会认到「BUG-8441 …」那一项（12-01 C9）。
export const retestItemOf = ({ items = [], bugNo }) => (bugNo ? items.find((item) => mentionsBugNo(item?.name, bugNo)) || null : null)

/**
 * 纯函数：这条 bug 按结论里哪一项定 → { item, viaDeployCheck }（aven 11-27：部署后不再跑用例，大多数 bug 没有自己那一项）。
 * 有自己那一项用自己的；没有就用「部署核对」那一项（代码生成的条目，lib/lark-archive-retest deployCheckItems），viaDeployCheck = true；
 * 两样都没有 item 是 null（不写，免得猜）。
 */
export const retestItemForBug = ({ items = [], bugNo }) => {
  const own = retestItemOf({ items, bugNo })
  // 这回部署的改动条目带 bug 编号（lib/lark-deploy-changes）；没用例验的（deployed）、不涉及上线的（na）说明不了这单，照旧按部署核对那项定
  if (own && own.mark !== 'deployed' && own.mark !== 'na') return { item: own, viaDeployCheck: false }
  const check = items.find((item) => String(item?.name || '').startsWith(DEPLOY_CHECK_ITEM_PREFIX)) || null
  return { item: check, viaDeployCheck: Boolean(check) }
}

// 纯函数：复测那一项 → 备注一句（没列出来的不写，免得猜）。viaDeployCheck：按「部署核对」那一项定的，说的是部署核没核过，不提用例名。
export const retestRemarkEntry = ({ env, item, viaDeployCheck = false, now = Date.now() }) => {
  if (!item) return null
  if (viaDeployCheck) {
    const checked = `${botHead(now)}${env}`
    // 核了什么照那一项的名字说（「部署核对（版本 / 产物）」没跑冒烟就不说冒烟）
    const what = /（[^）]+）/.exec(String(item.name || ''))?.[0] || ''
    return item.mark === 'ok' ? `${checked} 已部署、核对通过${what}，请复验` : `${checked} ${MARK_TEXT[item.mark] || '没通过'}${item.note ? `：${item.note}` : ''}`
  }
  const head = `${botHead(now)}${env}`
  return item.mark === 'ok' ? `${head} 复测通过：${item.name}` : `${head} ${MARK_TEXT[item.mark] || '没通过'}：${item.name}${item.note ? `（${item.note}）` : ''}`
}

// 复测前看这单涉及哪些端：别的端有 → 读备注 + 评论判别的端是不是都改完了（lib/lark-bug-other-ports）。读不到当只有 Web。
export const multiPortPlan = async ({ config, bug, recordId, portField = bug?.portField || BUGTABLE_FIELD_DEFAULTS.portField, run }) => {
  const remarkField = remarkFieldOf(bug)
  const head = await readRecordFields({ bug, recordId, fields: [portField, remarkField], run })
  if (!head.ok) return null
  const ports = readOptionNames(head.values[portField])
  if (!otherPortsOf(ports).length) return null
  const comments = (await readRecordComments({ config, recordId, run }).catch(() => ({ comments: [] }))).comments || []
  return otherPortsDone({ ports, remark: typeof head.values[remarkField] === 'string' ? head.values[remarkField] : '', comments })
}

// 纯函数：多端的单复测通过时备注那一句。
export const multiPortRemarkEntry = ({ entry, multi }) => (multi.allDone
  ? `${entry}；${multi.evidence.map((e) => `${e.port}「${e.text}」`).join('、')}，Web 最后改完，改「已推版」`
  : `${entry}；还涉及 ${multi.missing.join('、')}，那边改完再改状态`)

// 纯函数：评论正文那段后面接一句（cc 之前）。
const withNote = (elements, note) => {
  const i = elements.findIndex((el) => el.type === 'text')
  return i < 0 ? elements : elements.map((el, k) => (k === i ? { ...el, text: `${el.text}。${note}` } : el))
}

// 复测（部署核对）出结论：这单那一项通过 → 改「已推版」（只从「待推版」改，环境 / 端口条件同 planDeployMark）；没通过只写备注、状态不动。
// 涉及别的端：通过后状态不动、评论「Web 端已改完」；别的端都改完了（Web 最后）才改「已推版」。返回 [{ bugNo, ok }]。
// 这条 bug 没有自己那一项时按「部署核对」那一项走同一条路（retestItemForBug，aven 11-27），只是备注那句不同。
export const markRetestedBugs = async ({ config = {}, task, run, now = Date.now() }) => {
  if (!run && process.env.NODE_TEST_CONTEXT) return []
  const bug = config.bugTable
  const bugs = retestBugsOf(task)
  if (!bug?.appToken || !bug?.tableId || !bugs.length) return []
  const items = Array.isArray(task.outcome?.report?.items) ? task.outcome.report.items : []
  const results = await mapLimited(bugs, MARK_CONCURRENCY, async (b) => {
    const env = task.deployRetest?.env
    const { item, viaDeployCheck } = retestItemForBug({ items, bugNo: b.bugNo })
    const entry = retestRemarkEntry({ env, item, viaDeployCheck, now })
    if (!entry) return null
    const f = { env: bug.envField || BUGTABLE_FIELD_DEFAULTS.envField, port: bug.portField || BUGTABLE_FIELD_DEFAULTS.portField, tester: testerFieldOf(bug) }
    const multi = item.mark === 'ok' ? await multiPortPlan({ config, bug, recordId: b.recordId, portField: f.port, run }) : null
    const transition = item.mark !== 'ok' ? 'remark' : multi ? (multi.allDone ? 'webLastDeployed' : 'remark') : 'deployed'
    const myOpenId = bug.myOpenId || config.notifyOpenId || null
    let handoff = null
    const written = await writeBugRecord({
      config, recordId: b.recordId, transition, readFields: [f.env, f.port, f.tester], run, logLabel: `retest ${b.bugNo}`,
      plan: async (values, { current }) => {
        if (item.mark !== 'ok') return { entry }
        if (multi?.allDone) return { entry: multiPortRemarkEntry({ entry, multi }) }
        if (multi) {
          // 前端那部分做完、别的端还没改完：负责RD 去掉我、涉及端口去掉前端（lib/lark-bug-reassign planFrontDone，aven 11-26 BUG-8366）
          const parties = await partiesForPorts({ assignees: values[bug.assigneeField], missing: multi.missing, myOpenId, project: task.project || null, config })
          handoff = planFrontDone({ parties, ports: readOptionNames(values[f.port]), myOpenId })
          return { entry: `${multiPortRemarkEntry({ entry, multi })}；${handoff.tail}`, ...(handoff.assignees ? { assignees: handoff.assignees } : {}), ...(handoff.ports ? { patch: { [f.port]: handoff.ports } } : {}) }
        }
        const plan = planDeployMark({ env, currentStatus: current, bugEnvs: readOptionNames(values[f.env]), ports: readOptionNames(values[f.port]), doneValue: bug.doneValue, deployedValue: bug.deployedValue })
        return plan.status ? { entry } : { entry, keepStatus: true }
      },
    })
    // 评论（aven 11-25：备注没人收到提醒）：真改成「已推版」→ @ 测试人员请复验；多端还没都改完 → Web 端已改完，@ 测试人员 cc 别的端负责人（aven 11-26）。
    if (written.ok && item.mark === 'ok') {
      const ready = written.status && written.status === bug.deployedValue
      const webDone = multi && !multi.allDone ? webDoneComment({ env, missing: multi.missing, ...webDoneAudience({ values: written.values, bug, myOpenId, config, project: task.project || null }) }) : null
      const elements = ready ? retestReadyComment({ env, testers: peopleOf(written.values?.[f.tester]) }) : webDone && handoff?.note ? withNote(webDone, handoff.note) : webDone
      if (elements) {
        const posted = await sendBugComment({ config, task, recordId: b.recordId, elements, deps: { run } })
        if (!posted.ok) console.warn(`[lark-gateway] ${b.bugNo} 评论没发出去（不阻塞）：${posted.reason}`)
      }
    }
    return { bugNo: b.bugNo, ok: written.ok }
  })
  return results.filter(Boolean)
}
