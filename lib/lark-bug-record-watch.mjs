/**
 * 挂起 / 转走 / 失败的 bug 单，表里有人更新了就接着做（aven 11-23「从架构上完善」，照 livesite bugpoll：记录内容变了就重新进清单）。
 *
 * 原来 poller 对这三种单一律不动：
 *   · 待确认 / 阻塞（等产品拍板、等后端）：只有负责人在群里 / 私信回一句才续跑——产品直接在 bug 表备注里写结论、把状态改回去，bot 永远不知道；
 *   · 无需改动（转给后端 / 设计如此）：后端修完把单转回前端（负责RD 加回我、状态待处理），bot 当终局不再看；
 *   · 失败：卡在那里等人手动 retry。
 * 现在：bot 每次写完表都回读一份快照（task.bugRecordSnapshot，lib/lark-bug-record-io）；对账读到这条记录时和快照比
 * （lib/lark-bug-flow bugRecordChangeOf：状态、负责RD、备注新增的行，去掉 bot 自己写的段落），别人改过 →
 * 待确认 / 阻塞的续跑（补料 = 这次更新了什么），无需改动 / 失败的重开一轮（正文带上更新）。
 *   · 老任务没有快照：第一次看到时记一份基线（runtime/lark-bug-record-baselines.json），之后按基线比；
 *   · 刚落地的任务等 3 分钟再记基线（网关写表和对账读表可能撞在同一刻）；
 *   · 同一条记录 24 小时最多自动续跑 / 重开 3 次（防止表里来回改把执行器拖成死循环），超了只记日志。
 * 人工结单（superseded）也算：结单只停那一轮，之后表里有人更新照样重开（aven 11-24：BUG-8378 / 8385 11-23 被结单后，
 * 表里还挂在他名下、待处理，bot 再也不看）。不想让 bot 碰的单用占用标记（「我在修 BUG-x」）。纯函数 + 只碰 fs 的基线读写；
 * 另有按事项认的在等单等的 bug 状态（watchSubjectBugs，网关那一盘异步只读表，见下面那节）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { assigneeHasOpenId, BUGTABLE_FIELD_DEFAULTS, readStatusText } from './lark-bugtable-parse.mjs'
import { BUG_FIXED_KEYS, BUG_OPEN_KEYS, bugRecordChangeNote, bugRecordChangeOf, bugRecordSnapshotOf, bugStatusValuesOf } from './lark-bug-flow.mjs'
import { bugDigitsOf } from './lark-bug-record.mjs'
import { listRecordsWhere } from './lark-bug-record-io.mjs'
import { writeJsonAtomic } from './lark-fs.mjs'
import { larkRuntimeDir } from './lark-paths.mjs'
import { isSubjectWait, publishSubjectEvent, subjectsOfWait } from './lark-subject-waits.mjs'
import { BUG_WATCHED_STATUSES, isParked } from './lark-task-status.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'

export const WATCHED_DISPOSITIONS = new Set(['waiting', 'no-change', 'failed'])
// 对账时状态没变也要交给 poller 比一比的任务状态（lib/lark-bug-watch-round）：对应上面三种分流；定义在 lib/lark-task-status。
export const WATCHED_TASK_STATUSES = BUG_WATCHED_STATUSES
export const SETTLE_MS = 3 * 60 * 1000
export const MAX_AUTO_PER_DAY = 3
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 这条记录要不要因为「有人改过」续跑 / 重开。
 * 返回 { action: 'resume' | 'reopen' | null, note, change, baseline }；baseline 有值 = 要更新的基线（调用方落盘）。
 */
export const planRecordChange = ({ disposition, task, record, bug = {}, baseline = null, now = Date.now() }) => {
  if (!WATCHED_DISPOSITIONS.has(disposition) || !task) return { action: null }
  const at = new Date(now).toISOString()
  const current = bugRecordSnapshotOf({ fields: record?.fields || {}, bug, remarkField: bug.remarkField || BUGTABLE_FIELD_DEFAULTS.remarkField })
  const known = [task.bugRecordSnapshot, baseline?.snapshot ? { ...baseline.snapshot, at: baseline.at } : null]
    .filter((s) => s?.at)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))[0]
  if (!known) {
    if (now - Date.parse(task.updatedAt || task.createdAt || 0) < SETTLE_MS) return { action: null }
    return { action: null, baseline: { snapshot: current, at, acted: baseline?.acted || [] } }
  }
  const change = bugRecordChangeOf({ before: known, after: current })
  if (!change) return { action: null }
  const acted = (baseline?.acted || []).filter((t) => now - Date.parse(t) < DAY_MS)
  if (acted.length >= MAX_AUTO_PER_DAY) return { action: null, capped: true, change, baseline: { snapshot: current, at, acted } }
  return {
    action: disposition === 'waiting' ? 'resume' : 'reopen',
    note: bugRecordChangeNote(change),
    change,
    baseline: { snapshot: current, at, acted: [...acted, at] },
  }
}

// ── 挂起的单，记录离开了「我的未结」 ──────────────────────
// 对账只读负责RD 是我、状态待处理 / 验退 / 修复中的记录。挂起（待确认 / 阻塞）的单之后在表里被转给别人、或状态改到窗口外
//（待推版、已完成、不是问题、暂缓处理…），bot 就再也看不到它：任务永远挂着，日汇总天天报「等材料超 24h」
//（aven 11-25：BUG-8382 11-23 待产品确认，前端该做的已提交，表里随后转给后端 oakley）。
// 对账时把这类单单独回读一次，按记录实况结单；读不到 / 读出来是空的不动（不凭「没读到」下结论）。
// 结的是 superseded（closeAsExternallyResolved），之后表里转回来 / 有人更新照常按 followRecordChange 重开。
export const parkedTasksOffMyList = ({ taskById, mineIds }) =>
  [...taskById.values()].filter((task) => isBugTableTask(task) && isParked(task.status) && !mineIds.has(task.recordId || task.id))

/** 回读到的记录 → null（还归我、还在未结窗口：不动）或 { closureReason, note }。 */
export const planLeftTableClosure = ({ values = {}, bug = {}, pickUp = [] }) => {
  const status = readStatusText(values[bug.statusField]).trim()
  const assignees = Array.isArray(values[bug.assigneeField]) ? values[bug.assigneeField] : []
  if (!status && !assignees.length) return null
  const mine = pickUp.some((id) => assigneeHasOpenId(assignees, id))
  const open = !status || bugStatusValuesOf({ keys: BUG_OPEN_KEYS, bug }).includes(status)
  if (mine && open) return null
  const names = assignees.map((person) => person?.name).filter(Boolean).join('、')
  const why = [!mine && `负责RD 已改成 ${names || '别人'}`, !open && `状态已改成「${status}」`].filter(Boolean).join('、')
  return {
    // 只有进了完成那几档才算「别处做完了」；转走、暂缓、不是问题都只是不用我做了。
    closureReason: bugStatusValuesOf({ keys: BUG_FIXED_KEYS, bug }).includes(status) ? 'completed_elsewhere' : 'no_longer_needed',
    note: `bug 表里这条${why}，不在我的未结里了，挂起的单收掉；之后表里转回来或有人更新照常重开。`,
  }
}

// ── 按事项认的在等单等的 bug（bug_status 事件，aven 12-09，docs/plan/plan-subject-waits-2026-12-09.md 4c） ──
// 许了下文、等的是某条 bug 修好（「我去跟下后端」）：后端没说话、直接在表里把状态改成待推版，也要算等到了。
// poller 的对账只读我名下开着的记录，在等单等的 bug 多半已经转给后端、也多半没有 bot 的 bug 单，所以不复用对账那一轮：
// 网关挂起催办那一盘（lib/lark-parked-reminder remindParkedTasks，到期收口之前）按开着的在等单里的 bug 号逐条只读一次状态（watchSubjectBugs）。
// 算等到了 = 状态进了「修好了」那一组（lib/lark-bug-flow BUG_FIXED_KEYS），而且是这张单登记之后才变过去的，而且不是 bot 自己写的：
//   · 登记之后才变：基线是单上记的上次看到的状态（sessionWait.bugSeen，第一次看到就记、不发）；bot 有这条记录的 bug 单、快照早于登记的，拿快照当基线；
//     登记时就已经是修好了的不算（他等的多半是别的：部署、验收），部署有部署事件；
//   · 不是 bot 写的：bot 的 bug 单快照 botStatus 就是现在的状态 = bot 自己改的（我们自己做完了走 own_task 事件，lib/lark-delivery）。
// 同一次变化（记录 + 状态）只发一次：ref 相同的事件在等单上只记一笔（lib/lark-subject-waits noteSubjectEvent），等到了的单随即结掉。

/** 开着的按事项认的在等单里等的 bug：Map<BUG-xxxx, wait[]>。纯函数。 */
export const subjectBugWaitsOf = (tasks = []) => {
  const out = new Map()
  for (const wait of tasks) {
    if (!isSubjectWait(wait) || !isParked(wait.status)) continue
    for (const subject of subjectsOfWait(wait)) if (subject.type === 'bug') out.set(subject.key, [...(out.get(subject.key) || []), wait])
  }
  return out
}

const registeredMs = (wait) => Date.parse(wait?.sessionWait?.registeredAt || wait?.createdAt || '') || 0

/**
 * 这条 bug 现在的状态对这几张在等单意味着什么（纯函数）：
 * 返回 { seen: [{ wait, status }]（要记的基线：第一次看到 / 状态变了）, event: bug_status 事件 | null, why }。
 * bugTasks：bot 自己这条记录的 bug 单（看快照：基线、是不是 bot 写的）。
 */
export const planSubjectBugEvent = ({ bugNo, recordId, status, waits = [], bugTasks = [], bug = {}, now = Date.now() }) => {
  const current = String(status || '').trim()
  if (!current) return { seen: [], event: null, why: '读不到状态' }
  const fixed = bugStatusValuesOf({ keys: BUG_FIXED_KEYS, bug })
  const snapshot = bugTasks.map((task) => task?.bugRecordSnapshot).filter((snap) => snap?.at).sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] || null
  const seen = []
  let transitioned = false
  for (const wait of waits) {
    const known = wait.sessionWait?.bugSeen?.[bugNo]
    const base = known ?? (snapshot && Date.parse(snapshot.at) <= registeredMs(wait) ? snapshot.status : undefined)
    if (base !== current) seen.push({ wait, status: current })
    if (base !== undefined && !fixed.includes(base) && fixed.includes(current)) transitioned = true
  }
  if (!transitioned) return { seen, event: null, why: fixed.includes(current) ? '登记前就是修好了的 / 已经报过' : '还没修好' }
  if (snapshot?.botStatus && snapshot.botStatus === current) return { seen, event: null, why: 'bot 自己写的状态' }
  const at = new Date(now).toISOString()
  return {
    seen,
    event: { source: 'bug_status', subjects: [{ type: 'bug', key: bugNo }], verdict: 'done', evidence: `bug 表里 ${bugNo} 的处理状态改成了「${current}」`, ref: `bug_status:${recordId || bugNo}:${current}`, at, recordId: recordId || null, status: current },
    why: null,
  }
}

/** bug 编号 → 表里那一条的 { ok, recordId, status }（只读；找不到 / 不止一条都不算，不猜）。 */
export const readBugStatusByNo = async ({ bug, bugNo, run }) => {
  const digits = Number(bugDigitsOf(bugNo))
  if (!digits) return { ok: false, reason: `认不出编号 ${bugNo}` }
  const bugNoField = bug.bugNoField || BUGTABLE_FIELD_DEFAULTS.bugNoField
  const listed = await listRecordsWhere({ bug, conditions: [[bugNoField, '==', digits]], fields: [bug.statusField, bugNoField].filter(Boolean), run, maxPages: 1 })
  if (!listed.ok) return { ok: false, reason: listed.reason }
  if (listed.records.length !== 1) return { ok: false, reason: `表里 ${bugNo} 有 ${listed.records.length} 条` }
  const [record] = listed.records
  return { ok: true, recordId: record.record_id, status: readStatusText(record.fields?.[bug.statusField]).trim() }
}

/**
 * 网关那一盘：开着的在等单里的 bug 逐条读状态、记基线、该发就发 bug_status 事件（lib/lark-subject-waits publishSubjectEvent）。
 * 单条读失败只记日志。单测进程没注入 read 不真去读飞书。返回 [{ bugNo, event: bool, why }]。
 */
export const watchSubjectBugs = async ({ config = {}, store, now = Date.now(), deps = {} }) => {
  const bug = config.bugTable
  if (!bug?.appToken || !bug?.tableId || !bug.statusField) return []
  if (!deps.read && process.env.NODE_TEST_CONTEXT) return []
  const read = deps.read || ((args) => readBugStatusByNo({ ...args, run: deps.run }))
  const publish = deps.publish || publishSubjectEvent
  const tasks = store?.list?.() || []
  const out = []
  for (const [bugNo, waits] of subjectBugWaitsOf(tasks)) {
    try {
      const got = await read({ bug, bugNo })
      if (!got?.ok) {
        out.push({ bugNo, event: false, why: got?.reason || '没读到' })
        continue
      }
      const bugTasks = tasks.filter((task) => isBugTableTask(task) && (task.recordId || task.id) === got.recordId)
      const plan = planSubjectBugEvent({ bugNo, recordId: got.recordId, status: got.status, waits, bugTasks, bug, now })
      for (const { wait, status } of plan.seen) {
        wait.sessionWait = { ...(wait.sessionWait || {}), bugSeen: { ...(wait.sessionWait?.bugSeen || {}), [bugNo]: status } }
        store.upsert(wait)
      }
      if (plan.event) {
        console.log(`[lark-gateway] 在等单等的 ${bugNo}：${plan.event.evidence}，发 bug_status 事件`)
        await publish({ config, store, event: plan.event, now })
      }
      out.push({ bugNo, event: Boolean(plan.event), why: plan.why })
    } catch (error) {
      console.warn(`[lark-gateway] 在等单等的 ${bugNo} 读状态出错（下一盘再看）：${String(error?.message || error).slice(0, 160)}`)
      out.push({ bugNo, event: false, why: 'error' })
    }
  }
  return out
}

// ── 基线文件（poller 进程读写） ──────────────────────────

export const baselinesPath = () => join(process.env.LARK_RUNTIME_DIR || larkRuntimeDir, 'lark-bug-record-baselines.json')

export const loadBaselines = ({ path = baselinesPath() } = {}) => {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).records || {} : {}
  } catch {
    return {}
  }
}

export const saveBaselines = (records, { path = baselinesPath() } = {}) => writeJsonAtomic(path, { records })
