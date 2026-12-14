/**
 * 「等你决定的 n 条」私信（11-01 对话层，数字分身地基；不是 livesite 的日报）+ 疑似 48h 过期的合并知会。
 *
 * 分组：疑似（回「继续任务 id 做」/「取消任务 id」）/ 扣下的群回复（回「就这样回」）/ 答应了没结论 / 等材料超 24h。
 * 什么时候发（aven 12-02）：工作日（config.digest.days，默认周一到周五；配置顶层 holidays 里的日期不发）从 config.digest.at（默认上班时间 09:30，lib/lark-work-hours）起每 everyMinutes（默认 60）分钟一次，
 * 最晚到 config.digest.until（默认下班时间 19:30）；没有条目不发。断点 runtime/lark-digest-state.json（lastSentSlot：发过的那个时段）。
 * 已经回过 / 解决了的不列（aven 12-02：图里 7 条有 6 条早处理完了）：
 *   · 回复义务账已经是「已回复」的疑似、单子已经关了的扣下草稿，挑的时候就跳过（collectDigest）；
 *   · 发之前核一遍（settleAnswered）：疑似 / 扣下草稿那几条，他本人在原消息之后、同一串里回过（核法只用出口那一份 principalAnsweredSince）
 *     → 当他处理过了，结单、不再列。只看谁在后面发了言，不读内容。
 *     等材料那组不核：那是在等别人。
 *   · 等材料超 24h 的改码单另核一样（settleShipped，aven 12-07 PR-02838：卡着问「当前委托谁做」，其实他会话已做完上线，汇总还天天列）：
 *     挂起之后 origin/online 上有「合进 feature/<需求号>」的合并提交（只看第一父链、只读本地 ref、不 fetch）→ 当别处做完了，
 *     结单（completed_elsewhere）并私信一句是哪个合并。只凭结构（需求号 + 合并提交 + 时间），不读内容；误结他回「重开」。
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { principalAnsweredSince, sendPrincipalNote } from './lark-group-exit.mjs'
import { chatLabel, headline, sayDigest, saySuspectedExpired } from './lark-human-text.mjs'
import { listOutbox, localHHMM } from './lark-outbox.mjs'
import { larkRuntimeDir } from './lark-paths.mjs'
import { OVERDUE_AFTER_MS, getObligation, obligationIdFor, obligationSinceMs } from './lark-reply-obligation.mjs'
import { isControlActiveStatus, isParked } from './lark-task-status.mjs'
import { WORK_HOURS, workClockOf } from './lark-work-hours.mjs'
// 「挂起之后需求已上线就结单」只在 lib/lark-parked-elsewhere 判（aven 12-09 R4），汇总前照旧核一次。
import { isStaleParkedChange, settleShipped } from './lark-parked-elsewhere.mjs'
import { writeFileAtomic } from './lark-fs.mjs'

// 发送窗 = 上班时间（lib/lark-work-hours，aven 12-07 统一 09:30–19:30）
export const DIGEST_SCHEDULE = Object.freeze({ at: WORK_HOURS.start, until: WORK_HOURS.end, everyMinutes: 60, days: [...WORK_HOURS.days], holidays: [] })

const statePath = () => join(larkRuntimeDir, 'lark-digest-state.json')
const readState = (path = statePath()) => {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) || {} : {}
  } catch {
    return {}
  }
}
const writeState = (state, path = statePath()) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileAtomic(path, JSON.stringify(state, null, 2))
}

// 这张单是不是还在等负责人：'suspected'（疑似待放行，回复义务还没被回掉）/ 'held'（扣下的群回复，单子还没关）/ null。
// 原来疑似只看状态、扣下只看义务：他回过的（义务已回复）、单已关的（ignored / superseded）照样每天被列（12-02 图里第 1、6 条）。
// 代答草稿道里读成寒暄应声（reading.act=social）的老单（12-02 前入口还会把它们挂成疑似，lib/lark-intake-resolve 已改）：没什么要他看的，不算。
export const isAwaitingPrincipal = (task, obligation = getObligation(task)) => {
  const nothingToRelease = task?.twinHeld === true && task.intake?.classification?.reading?.act === 'social'
  if (task?.suspected && task.status === 'waiting_confirmation' && obligation?.state !== 'answered' && !nothingToRelease) return 'suspected'
  if (obligation?.state === 'held' && isControlActiveStatus(task?.status)) return 'held'
  return null
}

// id：列的是哪张单。摘要只列一张时私信挂在这张单上（runDailyDigest），他引用摘要回话就是对这张单说的（aven 12-04 Ruth「回复他 可以」没对上单）。
const item = (task, chatNames) => ({ id: task.id, headline: headline(task) || task.id, chatLabel: chatLabel(task, { chatNames }), time: localHHMM(task.parkedAt || task.ackedAt || task.createdAt) })

// 纯函数：从任务库挑四组。
export const collectDigest = ({ store, now = Date.now(), chatNames = {} }) => {
  const suspected = []
  const held = []
  const overdue = []
  const parked = []
  // 11-02 复核：一条义务（群消息）只列一次——负责人私聊指示任务与它针对的群消息共用一份义务（obligationIdFor），扣下的草稿曾被列两遍。
  const heldSeen = new Set()
  const overdueSeen = new Set()
  for (const task of store.list()) {
    const obligation = getObligation(task)
    if (isAwaitingPrincipal(task, obligation) === 'suspected') suspected.push(item(task, chatNames))
    else if (isStaleParkedChange(task, now)) parked.push(item(task, chatNames))
    const key = `${task.chatId}:${obligationIdFor(task)}`
    if (isAwaitingPrincipal(task, obligation) === 'held') {
      if (!heldSeen.has(key)) {
        heldSeen.add(key)
        held.push(item(task, chatNames))
      }
    }
    // 「答应了没结论」只读回复义务账（12-01 C5，和承诺巡检 lib/lark-obligation-patrol deliverOverdueObligations 同一个口径、同一个阈值 OVERDUE_AFTER_MS）：
    // 许诺过（acked：回过「收到」/ 贴过 OK）、最近一次许诺起过了阈值还没下文。原来看任务上的 ackedInGroup + 写死 4 小时，和义务账两套。
    // 11-02 复核：failed 不算——负责人已收到 ⛔ 私信，而 failed 从不被 prune，否则每天都列一遍；挂起等人的、已了结的也不算（同巡检）。
    if (obligation?.state === 'acked' && now - (obligationSinceMs(obligation) || now) > OVERDUE_AFTER_MS && task.status !== 'failed' && isControlActiveStatus(task.status) && !isParked(task.status) && !overdueSeen.has(key)) {
      overdueSeen.add(key)
      overdue.push(item(task, chatNames))
    }
  }
  return { suspected, held, overdue, parked }
}

export const renderDigest = (digest) => sayDigest(digest)
// 摘要列了哪几张单（去重，同一张在几组里只算一次）。
export const digestTaskIds = (digest = {}) => [...new Set(Object.values(digest).flat().map((entry) => entry?.id).filter(Boolean))]

// 现在落在哪个时段（纯函数）：工作日、at ≤ 本地时间 ≤ until 时返回该时段的开始「YYYY-MM-DD HH:MM」，不在窗口里 null。
const toMinutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))
const isHHMM = (value) => /^\d{2}:\d{2}$/.test(String(value || ''))
export const digestScheduleOf = (config = {}) => {
  const d = config?.digest || {}
  const days = Array.isArray(d.days) && d.days.every((n) => Number.isInteger(n) && n >= 0 && n <= 6) ? d.days : DIGEST_SCHEDULE.days
  return {
    at: isHHMM(d.at) ? d.at : DIGEST_SCHEDULE.at,
    until: isHHMM(d.until) ? d.until : DIGEST_SCHEDULE.until,
    everyMinutes: Number.isInteger(d.everyMinutes) && d.everyMinutes >= 15 ? d.everyMinutes : DIGEST_SCHEDULE.everyMinutes,
    days,
    holidays: holidaysOf(config),
  }
}
// 节假日（配置顶层 holidays：["2026-12-02", …]，本地日期；aven 12-02：假期不发）。只认 YYYY-MM-DD。
export const holidaysOf = (config = {}) => (Array.isArray(config?.holidays) ? config.holidays.filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(String(day))) : [])
export const digestSlotOf = ({ now = Date.now(), schedule = DIGEST_SCHEDULE } = {}) => {
  const { day, min: minutes, date } = workClockOf(now) // 工作时区（lib/lark-work-hours），不跟机器时区
  if (!schedule.days.includes(day) || (schedule.holidays || []).includes(date)) return null
  const start = toMinutes(schedule.at)
  if (minutes < start || minutes > toMinutes(schedule.until)) return null
  const slot = start + Math.floor((minutes - start) / schedule.everyMinutes) * schedule.everyMinutes
  return `${date} ${String(Math.floor(slot / 60)).padStart(2, '0')}:${String(slot % 60).padStart(2, '0')}`
}

// ── 发之前核一遍：他在原消息之后、同一串里回过没有 ────────────
// 他本人回没回只用出口那一份核法（lib/lark-group-exit principalAnsweredSince：发出前核、@ 没人回巡检都用它；外场单 / 私聊现拉、其余读镜像）。
// 它故意不算我们自己发的（分身用他的账号发的），汇总要问的是「这件事回过没有」：私聊里原消息之后分身在这个私聊里说过话（发件簿记着、没扣下）也算回过
//（有过一次：分身已经在私聊里回了，汇总还写没回）。群里照旧只认他本人在原消息那一串里回的。→ true / false / null。
export const readAnswered = async ({ task, config, outbox = listOutbox, answered = principalAnsweredSince }) => {
  const sinceMs = Date.parse(task.createdAt || '') || 0
  if (task.chatType === 'p2p' && sinceMs > 0 && outbox({ chatId: task.chatId, sinceMs }).some((entry) => !entry.gated)) return true
  return answered({ task, config, sinceMs })
}

// 还在等他的疑似 / 扣下草稿逐条核：他回过的结单（completed_elsewhere）。回复义务那本账由 @ 没人回巡检（lib/lark-delivery）用同一个核法去结，这里不写。
// 返回结掉的任务 id。
export const settleAnswered = async ({ config = {}, store, read = readAnswered, log = console.log }) => {
  const principal = config.notifyOpenId
  if (!principal || !store?.list) return []
  const settled = []
  for (const task of store.list()) {
    if (!isAwaitingPrincipal(task)) continue
    const replied = await read({ task, config }).catch(() => null)
    if (replied !== true) continue
    store.closeAsExternallyResolved?.({ id: task.id, closureReason: 'completed_elsewhere', note: '负责人已在会话里回过（发「等你决定的」前核对），自动结单。' })
    settled.push(task.id)
  }
  if (settled.length) log(`[lark-gateway] 等你决定的：${settled.length} 条他已回过，结单不列（${settled.join('、')}）`)
  return settled
}

// 汇总前的两种核对：他回过的（settleAnswered）、需求已上线的（settleShipped）。
export const settleBeforeDigest = async (args) => [...(await settleAnswered(args)), ...(await settleShipped(args))]

// 发一次（同一个时段只发一次；不在工作时段不发；先核掉他回过的；没有条目不发、也不记已发）。
export const runDailyDigest = async ({ config, store, now = Date.now(), send = sendPrincipalNote, state = readState(), save = writeState, chatNames = {}, settle = settleBeforeDigest }) => {
  const slot = digestSlotOf({ now, schedule: digestScheduleOf(config) })
  if (!slot) return { sent: false, reason: 'outside schedule' }
  if (state.lastSentSlot === slot) return { sent: false, reason: 'already sent this slot' }
  await settle({ config, store, now, chatNames })
  const digest = collectDigest({ store, now, chatNames })
  const text = renderDigest(digest)
  if (!text) return { sent: false, reason: 'nothing to decide' }
  // 只列一张单：私信挂在它上面（发件簿记 taskId），他引用摘要说「回复他 可以」由私信主通道锚到这张单（lib/lark-followup-target noteTaskOf）。
  // 列了好几张不挂（引用摘要分不清说哪张，交分类器从候选里认）。
  const listed = digestTaskIds(digest)
  const sent = await send({ config, store, text, kind: 'digest', idempotencyKey: `digest-${slot.replace(/\D/g, '')}`, ...(listed.length === 1 ? { taskId: listed[0] } : {}) })
  if (sent.ok) save({ ...state, lastSentSlot: slot })
  return { sent: Boolean(sent.ok), reason: sent.ok ? null : sent.reason }
}

// 每分钟看一眼：落在没发过的时段就跑（时段、去重都在 runDailyDigest）；config.digest.enabled === false 关掉。
export const startDailyDigest = ({ config, store, run = runDailyDigest, intervalMs = 60_000 }) => {
  if (config?.digest?.enabled === false) return { stop: () => {} }
  let running = null
  const tick = () => {
    if (running || !digestSlotOf({ now: Date.now(), schedule: digestScheduleOf(config) })) return
    running = Promise.resolve(run({ config, store, now: Date.now() }))
      .catch((error) => console.error(`[lark-gateway] 等你决定的异常：${String(error?.message || error).slice(0, 160)}`))
      .finally(() => { running = null })
  }
  const timer = setInterval(tick, intervalMs)
  timer.unref?.()
  return { stop: () => clearInterval(timer), tick }
}

// 疑似 48h 没人认领：自动关（store.expireSuspected）并合并私信负责人一条。没有过期的什么都不发。
export const expireSuspectedAndNotify = async ({ config, store, now = Date.now(), send = sendPrincipalNote, chatNames = {} }) => {
  const expired = store.expireSuspected?.({ now }) || []
  if (!expired.length) return { expired: 0 }
  const text = saySuspectedExpired({ tasks: expired, chatNames })
  await send({ config, store, text, kind: 'suspected_expired', idempotencyKey: `sus-exp-${new Date(now).toISOString().slice(0, 13)}` })
  console.log(`[lark-gateway] 疑似过期自动关 ${expired.length} 条：${expired.map((task) => task.id).join('、')}`)
  return { expired: expired.length }
}
