/**
 * 前端值班小结（aven 12-04）：值班窗口（10:00 – 次日 06:00）结束后私信他一次：群里多少条、归前端的几条、各自到哪了。
 * 数据都是现成的，不另记：群里的话 = 分身观察账里带 duty.day 的（lib/lark-duty-watch 收的），判成什么 = 判断记录（lib/lark-twin-shadow），
 * 建的单 = 任务库里 task.duty.day 是这天的，上线没有 = 值班断点的 online（lib/lark-duty-online）。
 * 这天他不在班（观察账里一条都没有、排班结论也不是他）就不发。一天只发一次（值班断点 reports），窗口结束 12 小时内补发，过了不补。
 * 网关侧，和盯上线同一个定时器（lib/lark-duty-online startDutyFollow）。
 */
import { writeJsonAtomic } from './lark-fs.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { larkDutyStatePath } from './lark-paths.mjs'
import { dutySettings, lastEndedDutyDay } from './lark-duty-roster.mjs'
import { readDutyState } from './lark-duty-watch.mjs'
import { readTwinObservations } from './lark-twin-ledger.mjs'
import { readShadowEvents, reduceShadow } from './lark-twin-shadow-state.mjs'
import { isDone, isParked } from './lark-task-status.mjs'

const flat = (text, max) => {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}
const ACTION_WORD = Object.freeze({ reply: '回话', ack: '回执', escalate: '要你定', act: '去查 / 改' })

// 一张单到哪了（结构字段拼的事实）。纯函数。
export const dutyTaskStageText = ({ task, online = null }) => {
  if (online?.liveAt) return `已上线（${String(online.mergedSha || '').slice(0, 8)}）`
  if (online?.mergedSha) return `已合进 online（${String(online.mergedSha).slice(0, 8)}），站点还没换`
  if (isDone(task.status)) return task.branch ? `已提交 ${task.branch}，还没上线` : '做完了（没改代码）'
  if (task.status === 'failed' || isParked(task.status)) return `停下了（${task.status}）`
  return `在做（${task.status || '排队'}）`
}

/**
 * 小结正文；这天没有值班的痕迹返回 null。纯函数。
 * observations：这天收进观察账的群消息；verdicts：Map<messageId, verdict>；tasks：这天的值班单；online：值班断点的 online。
 */
export const dutyReportText = ({ day, observations = [], verdicts = new Map(), tasks = [], online = {} }) => {
  if (!observations.length && !tasks.length) return null
  const taskByMessage = new Map(tasks.map((task) => [task.messageId, task]))
  const judged = observations.filter((item) => verdicts.has(item.messageId))
  const mine = judged.filter((item) => verdicts.get(item.messageId)?.action && verdicts.get(item.messageId).action !== 'silent')
  const lines = [`${day} 前端值班小结：群里 ${observations.length} 条，判成归前端 / 要回的 ${mine.length} 条，建了 ${tasks.length} 张单${observations.length > judged.length ? `；还有 ${observations.length - judged.length} 条没判完` : ''}。`]
  for (const task of tasks) lines.push(`- 「${flat(task.summary || task.text, 40)}」：${dutyTaskStageText({ task, online: online[task.id] })}（${task.id}）`)
  for (const item of mine.filter((entry) => !taskByMessage.has(entry.messageId))) {
    const verdict = verdicts.get(item.messageId)
    lines.push(`- ${item.senderName || '有人'}：「${flat(item.text, 40)}」→ ${ACTION_WORD[verdict.action] || verdict.action}${item.link ? ` ${item.link}` : ''}`)
  }
  return lines.join('\n')
}

/**
 * 到点了没发过就发。返回发了的值班日 / null。
 * deps：observations / events / listTasks / send / readState / save（测试替身）。
 */
export const maybeSendDutyReport = async ({ config, store, now = Date.now(), statePath = larkDutyStatePath, deps = {} }) => {
  const settings = dutySettings(config)
  const window = settings ? lastEndedDutyDay({ now, settings }) : null
  if (!window) return null
  const readState = deps.readState || readDutyState
  const state = readState(statePath)
  if (state.reports?.[window.day]) return null
  const sinceMs = window.startMs - 3_600_000
  const observations = (deps.observations || (() => readTwinObservations({ sinceMs })))().filter((item) => item?.duty?.day === window.day)
  const tasks = (deps.listTasks || (() => store?.list?.() || []))().filter((task) => task?.duty?.day === window.day)
  const onDuty = observations.length > 0 || tasks.length > 0 || (state.roster?.day === window.day && state.roster.onDuty)
  const mark = () => {
    const latest = readState(statePath)
    const reports = Object.fromEntries(Object.entries({ ...(latest.reports || {}), [window.day]: new Date(now).toISOString() }).sort(([a], [b]) => (a < b ? 1 : -1)).slice(0, 14))
    ;(deps.save || writeJsonAtomic)(statePath, { ...latest, reports })
  }
  if (!onDuty) return null
  const states = reduceShadow((deps.events || (() => readShadowEvents({ sinceMs })))())
  const verdicts = new Map(observations.map((item) => [item.messageId, states.get(item.messageId)?.judged?.verdict]).filter(([, verdict]) => verdict))
  const text = dutyReportText({ day: window.day, observations, verdicts, tasks, online: state.online || {} })
  if (!text) {
    mark()
    return null
  }
  const sent = await (deps.send || sendPrincipalNote)({ config, store, kind: 'duty_report', text, idempotencyKey: `duty-report-${window.day}` })
  if (!sent?.ok) return null
  mark()
  return window.day
}
