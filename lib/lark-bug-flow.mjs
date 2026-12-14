/**
 * bug 表「处理状态」流转表 + 记录快照（aven 11-23「从架构上完善」，照 livesite bugpoll 的状态口径）。纯函数，零 IO。
 *
 * 一、流转表 BUG_TRANSITIONS：bot 每一种写表动作要把状态改成什么、只允许从哪些状态改。
 *   · 原来六处写表各自直接 patch 状态，不看表里当前是什么：bot 修了 30 分钟，期间产品改成「暂缓处理」/ QA 改成「验收通过」，
 *     bot 收尾照样写回「待推版」把人的决定盖掉。livesite deployed.py 只改「待推版」的单，这里推广到所有动作；
 *   · 当前状态不在 from 里 → 状态不动（备注照写），由调用方决定要不要私信；当前状态读不到（空）→ 照写（和原来一样）；
 *   · 状态名都来自 config.bugTable（pendingValue …），没配的那一项自动从 from 里去掉。
 * 二、记录快照 bugRecordSnapshotOf / bugRecordChangeOf：bot 写完回读的「状态 + 负责RD + 备注」。
 *   挂起 / 转走 / 失败的单，之后表里有人改了（产品在备注里拍板、后端把单转回来、状态被改），
 *   poller 拿当前记录和快照比，有变化就续跑 / 重开（lib/lark-bug-record-watch），不再「等人在群里回一句」才动。
 */

import { readStatusText } from './lark-bugtable-parse.mjs'

// 流转名 → { to: 状态键, from: [状态键] }。状态键 → config.bugTable 的 xxxValue。
export const STATUS_KEYS = {
  pending: 'pendingValue',
  inProgress: 'inProgressValue',
  done: 'doneValue',
  deployed: 'deployedValue',
  notIssue: 'notIssueValue',
  rejected: 'rejectedValue',
  // 暂缓处理（产品 / 负责人先放着的）：流转表里没有它——bot 不往这里写、也不从这里改（人的决定不盖）；只给下面「评论叫醒」认「还开着」。
  // 值来自运行配置 bugTable.waitingValue（本机配的「暂缓处理」，早先 livesite 回写「挂起置等待」留下的键，11-23 写表收口后不再写它）。
  waiting: 'waitingValue',
  // 已完成（只读查询的完成值，lib/lark-bugtable-writeback）：流转表里同样没有它，只给下面「修好了那一组」认。
  readOnlyDone: 'readOnlyDoneValue',
}
// 开着、前端还要动的：bot 能领 / 能从这里改（流转表 from 用的就是它）。「开着的 bug」只问这里（12-01 C9）。
export const BUG_OPEN_KEYS = Object.freeze(['pending', 'inProgress', 'rejected'])
const OPEN = BUG_OPEN_KEYS
// 评论里 @ 我 / @ bot 时还要接的（lib/lark-bug-mention）：开着的 + 暂缓处理（评论多半就是来拍板放出来的）+ 待推版（修了还没发，
// 评论说不对还来得及改，BUG-8366 oakley 在待推版的单上评论「拒绝原因字段和文档中不一致」）。已推版 / 已完成 / 不是问题的不接（多是「复验通过」这类告知）。
export const BUG_COMMENT_WAKE_KEYS = Object.freeze([...BUG_OPEN_KEYS, 'waiting', 'done'])
// 修好了（后端 / 别人 / 我们）、等推版或已推版 / 已完成的那一组：挂起的单离开我的未结时按它判「别处做完了」（lib/lark-bug-record-watch planLeftTableClosure），
// 按事项认的在等单等的 bug 状态进了这一组就算等到了（bug_status 事件，lib/lark-subject-waits SUBJECT_SOURCES，aven 12-09）。「修好了」只问这里。
export const BUG_FIXED_KEYS = Object.freeze(['done', 'deployed', 'readOnlyDone'])
/** 状态键 → 这张表配的状态值（没配的去掉）。纯函数。 */
export const bugStatusValuesOf = ({ keys = BUG_OPEN_KEYS, bug = {} } = {}) => keys.map((key) => bug?.[STATUS_KEYS[key]]).filter(Boolean)

export const BUG_TRANSITIONS = Object.freeze({
  claim: { to: 'inProgress', from: OPEN }, // 领取开工
  fixed: { to: 'done', from: OPEN }, // 改完提交 → 待推版
  handover: { to: 'pending', from: OPEN }, // 要别人改、前端不用改（转产品 / 后端，去掉我）→ 待处理
  selfWait: { to: 'inProgress', from: OPEN }, // 只等我这边补东西 → 修复中
  askInfo: { to: 'inProgress', from: OPEN }, // 等别人给信息（产品口径 / 文案），给完前端还要改 → 修复中，单还在前端手里（aven 11-24）
  notIssue: { to: 'notIssue', from: OPEN }, // 设计如此 / 环境版本 → 不是问题
  qaReturnDeployed: { to: 'deployed', from: OPEN }, // 验退：修复已在该环境 → 已推版，请 QA 复测
  qaReturnUndeployed: { to: 'done', from: OPEN }, // 验退：修复还没部署到该环境 → 待推版
  deployed: { to: 'deployed', from: ['done'] }, // 部署：只改「待推版」的
  webLastDeployed: { to: 'deployed', from: ['inProgress', 'done'] }, // 涉及别的端、Web 是最后改完的那个：部署核对通过 → 已推版（多端的单修完不改待推版，停在修复中，aven 11-25）
  waveRed: { to: 'pending', from: ['done', 'deployed'] }, // 发版前自测查到代码没改对、却说了「不等了」发出去：这单不算修好 → 留待处理，不标待推版（aven 11-26）；不等的发版先于结果部署了的已推版也退
  principalReopen: { to: 'inProgress', from: ['done', 'deployed'] }, // 负责人让已修完的单接着修（前端还有要改的、别的端也要接手）→ 修复中，单回到前端手里（aven 11-27 BUG-8482）；领取开工时按 claimTransitionOf 选它（lib/lark-bugtable-writeback markBugRecordInProgress）
  principalSet: { to: null, from: 'any' }, // 负责人亲口让把这条改成某个状态（lib/lark-bug-status-command，aven 12-09 BUG-8592「bug 的状态改成不是问题」）：目标值由调用方给（toValue），不看当前状态
  remark: { to: null, from: [] }, // 只写备注
})

/**
 * 这一步状态写不写：{ to: 要写的值 | null, kept: 不写的原因 | null }。
 * toValue 可覆盖流转表的目标值（只读查询的完成值 readOnlyDoneValue）。
 */
export const planBugStatus = ({ transition, current = '', bug = {}, toValue = null }) => {
  const rule = BUG_TRANSITIONS[transition]
  if (!rule) throw new Error(`unknown bug transition: ${transition}`)
  const to = toValue || (rule.to ? bug[STATUS_KEYS[rule.to]] : null)
  if (!to) return { to: null, kept: null }
  const now = String(current || '').trim()
  if (now === to) return { to: null, kept: null }
  if (rule.from === 'any') return { to, kept: null }
  const allowed = rule.from.map((key) => bug[STATUS_KEYS[key]]).filter(Boolean)
  if (now && !allowed.includes(now)) return { to: null, kept: `表里状态是「${now}」（不是 ${allowed.map((v) => `「${v}」`).join(' / ')}），没改成「${to}」` }
  return { to, kept: null }
}

// 这一轮是不是「负责人让已修完的单接着修」：本轮是负责人开的（task.roundBy 是这一轮的：at 对得上 roundStartedAt，
// 孤儿回收换代不换轮次；由重开的两条路写——lib/lark-task-merge 终态重开、lib/lark-task-store reopenClosed）、
// 他够得着这件事（canAct：调用方按授权表 lib/lark-grants reopen_bug_record 核），且表里当前是待推版 / 已推版。纯函数。
export const isRoundOf = (task) => Boolean(task?.roundBy?.at) && task.roundBy.at === task.roundStartedAt
export const isDoneLikeStatus = ({ current = '', bug = {} }) => {
  const now = String(current || '').trim()
  return Boolean(now) && BUG_TRANSITIONS.principalReopen.from.map((key) => bug[STATUS_KEYS[key]]).filter(Boolean).includes(now)
}

// 领取开工时用哪条流转（lib/lark-bugtable-writeback markBugRecordInProgress）：负责人重开、表里是待推版 / 已推版 → principalReopen（改回修复中），
// 其余 claim（只从待处理 / 修复中 / 验退改）。aven 11-27 BUG-8482：原来一律 claim，已推版的单重开后状态不动，修完回写报「有人改过」，下次部署也不再 @ 测试复验。
export const claimTransitionOf = ({ task, current = '', bug = {}, canAct = false }) => (canAct && isRoundOf(task) && isDoneLikeStatus({ current, bug }) ? 'principalReopen' : 'claim')

// bot 自己写上去、之后没人改过的状态（快照里的 botStatus，lib/lark-bug-record-io 每次写完记）：这次写了状态就是它；
// 没写状态的，回读的状态和上次记的 botStatus 一样就接着记，不一样（有人改过）就清掉。纯函数。
export const ownStatusOf = ({ prev = null, status = '', wrote = null }) => wrote || (prev?.botStatus && prev.botStatus === status ? prev.botStatus : null)
// 流转表没改状态（kept）时，表里那个状态是不是 bot 自己上一轮写的（快照可判）：是就不是「有人改过」。
export const keptIsOwnStatus = (snapshot) => Boolean(snapshot?.botStatus) && snapshot.botStatus === snapshot.status

// ── 记录快照 ─────────────────────────────────────────────

const textOf = (value) => (Array.isArray(value) ? value.map((v) => (typeof v === 'string' ? v : v?.text || v?.name || '')).join('') : readStatusText(value))
const peopleOf = (value) => (Array.isArray(value) ? value : [])
  .filter((p) => p?.id)
  .map((p) => ({ id: p.id, name: p.name || p.en_name || '' }))
  .sort((a, b) => a.id.localeCompare(b.id))

/** 记录字段（record-list / record-get 的值）→ { status, assignees: [{ id, name }], remark }。 */
export const bugRecordSnapshotOf = ({ fields = {}, bug = {}, remarkField = '备注' }) => ({
  status: textOf(fields[bug.statusField]).trim(),
  assignees: peopleOf(fields[bug.assigneeField]),
  remark: textOf(fields[remarkField]).trim(),
})

// bot 自己写的备注行：「【mm-dd aven.bot …】…」开头那行，以及紧跟着的「1. 待定项」「原因：/ 修复：」续行。
export const BOT_HEAD_RE = /^【[^】]*aven\.bot[^】]*】/
export const BOT_CONT_RE = /^(?:\d+\.\s|(?:原因|修复|验退原因|验退修复)：)/
const humanLines = (lines) => {
  const out = []
  let inBot = false
  for (const line of lines) {
    if (BOT_HEAD_RE.test(line)) inBot = true
    else if (!(inBot && BOT_CONT_RE.test(line))) {
      inBot = false
      out.push(line)
    }
  }
  return out
}

/**
 * 快照之后别人改了什么：{ status: { from, to } | null, added: [人], removed: [人], remark: [新增的行] }；没有实质变化 → null。
 * 备注只算新增的行（按行比，不按位置），去掉 bot 自己写的段落（快照没跟上 bot 的最后一次写时兜底）。
 */
export const bugRecordChangeOf = ({ before, after }) => {
  if (!before || !after) return null
  const status = before.status !== after.status ? { from: before.status, to: after.status } : null
  const had = new Set(before.assignees.map((p) => p.id))
  const has = new Set(after.assignees.map((p) => p.id))
  const added = after.assignees.filter((p) => !had.has(p.id))
  const removed = before.assignees.filter((p) => !has.has(p.id))
  const seen = new Map()
  for (const line of before.remark.split('\n')) seen.set(line.trim(), (seen.get(line.trim()) || 0) + 1)
  const fresh = []
  for (const raw of after.remark.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (seen.get(line)) seen.set(line, seen.get(line) - 1)
    else fresh.push(line)
  }
  const remark = humanLines(fresh).filter((line) => !/^需求文档\s*[:：]/.test(line))
  return status || added.length || removed.length || remark.length ? { status, added, removed, remark } : null
}

/** 变化 → 给执行器的一段话（续跑补料 / 重开正文都用它）。 */
export const bugRecordChangeNote = (change) => {
  if (!change) return ''
  const who = (list) => list.map((p) => p.name || p.id).join('、')
  return [
    'bug 表这单在我上一轮写完之后有人更新了（不是我写的），按更新继续处理：',
    change.status ? `- 处理状态：${change.status.from || '空'} → ${change.status.to || '空'}` : null,
    change.added.length ? `- 负责RD 加了：${who(change.added)}` : null,
    change.removed.length ? `- 负责RD 去掉了：${who(change.removed)}` : null,
    change.remark.length ? `- 备注新增：\n${change.remark.map((line) => `  ${line}`).join('\n')}` : null,
    '先看清这次更新说了什么（产品拍板了哪一项 / 后端改了什么 / 谁把单转回来要前端做什么），再按 bug 流程往下走；更新里已经回答的事不要再问。',
  ].filter(Boolean).join('\n')
}
