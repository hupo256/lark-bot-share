/**
 * 回复义务（10-21 架构加固 P5）：群里每条 @ 了机器人的消息开一条义务，记它被怎样回应过——回过「收到」没有、
 * 结论发了没有、有没有被扣下等负责人放行。一条群消息只有一份，私聊指示、续跑、重跑都记在同一份上。
 *
 * 为什么：「有且只有一个下文」原来没有对象承载，收到 / 结论 / 兜底 / 放行分散在七八个函数，去重靠任务 id、发件簿时间窗、
 * 锚点各补一层（#11 #22 #26 #36 #44 #52 #56 #57 #58）。10-20：同一条 Desmond 的消息因为私聊指示另起了任务，
 * 按任务 id 去重查不到，群里补了两句「这条我拿不准」。
 *
 * 口径（aven 10-21）：群里不再有兜底话术。回过「收到」之后——
 *   · 结论能发 → 发一次（answered）；
 *   · 结论被扣下 / 没做成 → 群里不补话，草稿私聊负责人，回「就这样回」才发（held / owed）；
 *   · 答应了却迟迟没结论（执行器崩了、任务丢了）→ 到期私聊负责人一次，不发群（overdue）；欠着的（owed）到期也再核一次。
 * 承诺台账（aven 11-19）：许诺（notePromise）和下文（noteAnswer）都由出口 lib/lark-group-exit 在发成功时按阶段表的 commit 列记，
 * 不靠各个调用方记得调——哪句话算许诺、哪句算下文只在 lib/lark-group-phases.mjs 声明。扣下草稿（noteHeld）同样由出口记：
 * 私信负责人 kind=held 那一行 commit=hold（sendPrincipalNote 带 held），代答单没从他账号发出的那句由出口 holdTwinLine 记。
 * 谁能写这本账（12-01 三大工作流审查 C5，__tests__/lark-reply-obligation-writers.test.mjs 扫源码锁住）：
 *   · 出口登记还账 / 扣下：lib/lark-group-exit*（noteCommitment）；
 *   · 入口登记欠账：lib/lark-ingest 认出 @bot 记 noteAddressed（收到消息那一刻，不是发消息的时刻，出口记不了）；
 *   · 欠账登记：回过「收到」却这一轮没给出结论记 noteOwed（lib/lark-delivery 交付没发成、lib/lark-routes-intake 分类失败）——也不是发消息的时刻；
 *   · 巡检查结（markOverdueChecked / settleAddressed / markAnsweredFromOutbox / clearHeldDraft）只在 lib/lark-delivery 的巡检和放行里。
 *
 * 存储：runtime/lark-obligations/<chatId>.json（任务 24 小时就会被清，义务不能只挂在任务上）；保留 7 天。gateway 和 worker 都改它，读改写在文件锁里（lib/lark-fs withFileLock）。
 * node --test 下且没指定目录时只存内存，不碰真实运行态。
 */

import { mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { larkRuntimeDir } from './lark-paths.mjs'
import { withFileLock, writeFileAtomic } from './lark-fs.mjs'

const KEEP_MS = 7 * 24 * 60 * 60_000
export const OVERDUE_AFTER_MS = 4 * 60 * 60_000
const memory = new Map()

const resolveDir = () => {
  if (process.env.LARK_OBLIGATIONS_DIR) return process.env.LARK_OBLIGATIONS_DIR
  if (process.env.NODE_TEST_CONTEXT && !process.env.LARK_RUNTIME_DIR) return null
  return join(larkRuntimeDir, 'lark-obligations')
}
const fileFor = (dir, chatId) => join(dir, `${String(chatId).replace(/[^\w-]/g, '_')}.json`)
const load = (chatId) => {
  const dir = resolveDir()
  if (!dir) return memory.get(chatId) || {}
  try {
    return JSON.parse(readFileSync(fileFor(dir, chatId), 'utf8')) || {}
  } catch {
    return {}
  }
}
// 一个会话的义务文件「读 → 改 → 写」在文件锁里做（gateway 记 @ / 收到、worker 出口记结论，两个进程改同一份，lib/lark-fs withFileLock）。
// fn(data) 改 data、返回 false 表示不用写；返回值原样带出（没写也带）。内存模式（单测）不加锁。
const mutateChat = (chatId, fn, now = Date.now()) => {
  const dir = resolveDir()
  const run = () => {
    const data = load(chatId)
    const out = fn(data)
    if (out !== false) save(chatId, data, now)
    return out
  }
  return dir ? withFileLock(fileFor(dir, chatId), run) : run()
}
const save = (chatId, data, now = Date.now()) => {
  for (const [id, item] of Object.entries(data)) if (now - (Date.parse(item.updatedAt || '') || now) > KEEP_MS) delete data[id]
  const dir = resolveDir()
  if (!dir) return void memory.set(chatId, data)
  mkdirSync(dir, { recursive: true })
  const file = fileFor(dir, chatId)
  writeFileAtomic(file, JSON.stringify(data, null, 2))
}

// 一条义务 = 一条群消息：私聊指示任务挂在它针对的那条上，其余任务就是它自己。
export const obligationIdFor = (task) => task?.privateOrigin?.anchorId || task?.id || null

// 这几条消息里有没有已经答过的（回复义务账本，「还欠不欠话」只问这里）：提醒 / 巡检开口前先问它（aven 12-09 R4）。返回答过的那条记录或 null。
export const answeredInLedger = ({ chatId, ids = [] }) => {
  if (!chatId) return null
  const data = load(chatId)
  return ids.filter(Boolean).map((id) => data[id]).find((item) => item?.state === 'answered') || null
}

export const getObligation = (task) => {
  const id = obligationIdFor(task)
  return id && task?.chatId ? load(task.chatId)[id] || null : null
}

const update = (task, mutate, now = Date.now()) => {
  const id = obligationIdFor(task)
  if (!id || !task?.chatId) return null
  return mutateChat(task.chatId, (data) => {
    const at = new Date(now).toISOString()
    const item = data[id] || { id, chatId: task.chatId, asker: task.operator || null, state: 'open', taskIds: [], createdAt: at }
    if (task.id && !item.taskIds.includes(task.id)) item.taskIds = [...item.taskIds, task.id].slice(-10)
    mutate(item, at)
    item.updatedAt = at
    data[id] = item
    return item
  }, now)
}

// 许诺（承诺台账，aven 11-19 盘乌龙：「改完会发」没发、「合 dev 后再联调」没人做）：bot 说了之后给结果的每一句——「收到，稍后回你」（ack）、
// 缺陷单「原因 + 正在修复」（cause）、续跑前「做完在这里回你结果」（resumed_notice）——都开 / 续这条义务。由出口在发成功时记
//（lib/lark-group-exit，按阶段表 commit=promise），调用方不自己记。
// 头一次许诺记 ackedAt；每次许诺刷新 promisedAt（逾期从最近一次许诺起算）、ackText（「答应过什么」，逾期提醒引用它），
// 并清掉上一轮的逾期标记——之前答过 / 扣过 / 欠着的，再许诺就是又欠一次结论。
export const notePromise = ({ task, text, kind = 'ack', now }) => update(task, (item, at) => {
  item.ackedAt = item.ackedAt || at
  item.promisedAt = at
  item.promiseKind = kind
  item.ackText = String(text || '').slice(0, 200)
  item.state = 'acked'
  delete item.overdueCheckedAt
  delete item.overdueNotifiedAt
}, now)

// 结论发出去了：这一次欠的 / 逾期的记号一并清掉。不清的话状态之后再变（后一轮的草稿被扣 → held），旧记号会被读成「回了收到没给结论」——
// aven 11-28 盘指标：11-26 16:59 oakley「cc」第一轮结论 17:35 没发出去记了欠、17:40 补发成功，18:12 第二轮草稿被扣，指标把它算成了没结论。
const clearDebt = (item) => {
  for (const key of ['owedAt', 'owedStatus', 'owedCheckedAt', 'overdueCheckedAt', 'overdueNotifiedAt']) delete item[key]
}

// 下文发出去了（结论 / 记下了 / 要材料 / 自答 / 放行的草稿 / 贴表情当回应）：结掉这条义务。只由出口在发成功时记（阶段表 commit=conclude；
// 贴表情是出口 reactOnTask 按 react_social 那一行记）。同话题另一单已经处理的兄弟单不另记：它进了那张单的 answerFor（lib/lark-status），
// 那张单的结论发出去时这里一并结（12-01 C5：原来兄弟单收尾时不管结论发没发就记答过）。
export const noteAnswer = ({ task, text, now }) => {
  const own = update(task, (item, at) => {
    item.state = 'answered'
    item.answeredAt = at
    item.answerTaskId = task.id
    item.answerText = String(text || '').slice(0, 300)
    delete item.heldDraft // 有更新的结论发出去了：之前扣下的草稿作废，「就这样回」不再放旧的
    clearDebt(item)
  }, now)
  // 并入的来源（mergeTaskObjects 记的 answerFor，11-03 合入前 review；11-28 起各种并入都记）：B 的消息并入 A，这轮结论也是答 B 的，
  // B 的义务一并记 answered——回过「收到」的（acked）和「收到」被出口闸拦了、还开着的（open）都算；只补已开过、还没答过的，不凭空建、不覆盖旧结论。
  if (own && task.answerFor?.length) {
    const at = own.updatedAt
    mutateChat(task.chatId, (data) => {
      for (const id of task.answerFor) {
        if (!data[id] || data[id].state === 'answered') continue
        Object.assign(data[id], { state: 'answered', answeredAt: at, answerTaskId: task.id, answerText: own.answerText, updatedAt: at })
        clearDebt(data[id])
      }
    }, Date.parse(at))
  }
  return own
}

// heldAt：第一次扣下草稿的时刻，只增不删（清草稿 / 发结论都不动）——「就这样回」据此判锚点自己扣过草稿没有（lark-principal-channel）。
export const noteHeld = ({ task, text, mentions = [], reason = null, now }) => update(task, (item, at) => {
  item.state = 'held'
  item.heldAt = item.heldAt || at
  item.heldDraft = { text: String(text || ''), mentions, reason: reason ? String(reason).slice(0, 300) : null, taskId: task.id, at }
}, now)

// 欠账登记：回过「收到」（许诺过）但这次没给出结论（失败 / 没写回复 / 分类失败）：群里不补话，记一笔；之后有结论照样发。
// 没许诺过的（没回过「收到」、没贴过 OK）不记——那是 @ 了没人回，归 noteAddressed 那条巡检管。
// 「许诺过没有」只在这里判（原来 lark-delivery / lark-routes-intake 各自先 getObligation().ackedAt 再调）。
export const noteOwed = ({ task, status, now }) => {
  if (!getObligation(task)?.ackedAt) return null
  return update(task, (item, at) => {
    if (item.state === 'answered' || !item.ackedAt) return
    item.state = 'owed'
    item.owedAt = at
    item.owedStatus = status
  }, now)
}

// 「就这样回」要放的草稿（扣下之后又有更新的结论发出去，noteAnswer 已把它作废）。
export const heldDraftFor = (task) => getObligation(task)?.heldDraft?.text ? getObligation(task).heldDraft : null
export const clearHeldDraft = ({ task, now }) => update(task, (item) => { delete item.heldDraft }, now)

// 到点该核一次的义务（巡检 lark-obligation-patrol deliverOverdueObligations）：
//   · 许诺了却迟迟没结论：最近一次许诺过了 afterMs 仍是 acked（没答复、没扣下、没记失败）、还没核过；
//   · 欠着的（owed：回过「收到」，那一轮没给出结论——没做成 / 没写回复，当时只私信过负责人）：记下 afterMs 之后还欠着的再核一次，
//     每次欠只核一次（owedCheckedAt 不早于 owedAt 就是核过了）。原来 owed 记下就没人再看（aven 11-19）。
const promisedMs = (item) => Date.parse(item.promisedAt || item.ackedAt || '')
export const obligationSinceMs = (item) => promisedMs(item) || 0
const isDue = (item, now, afterMs) => {
  if (item.state === 'acked') return !item.overdueCheckedAt && !item.overdueNotifiedAt && now - (promisedMs(item) || now) > afterMs
  if (item.state !== 'owed') return false
  const owedAt = Date.parse(item.owedAt || '')
  return Number.isFinite(owedAt) && !(Date.parse(item.owedCheckedAt || '') >= owedAt) && now - owedAt > afterMs
}
export const listOverdueObligations = ({ chatIds = [], now = Date.now(), afterMs = OVERDUE_AFTER_MS }) => chatIds.flatMap((chatId) =>
  Object.values(load(chatId)).filter((item) => isDue(item, now, afterMs)))
// 发件簿里已有这条义务的结论（noteAnswer 漏记：#74 前「记下了」不结义务，10-23 Desmond 那条 4 小时后误报）：补记 answered，不再提醒。
export const markAnsweredFromOutbox = ({ chatId, id, entry, now = Date.now() }) => void mutateChat(chatId, (data) => {
  if (!data[id]) return false
  const at = new Date(now).toISOString()
  Object.assign(data[id], { state: 'answered', answeredAt: entry.at || at, answerTaskId: entry.taskId || null, answerText: String(entry.text || '').slice(0, 300), updatedAt: at })
  clearDebt(data[id])
  return true
}, now)
// 核过了：之后不再查这一次许诺 / 这一次欠（overdueCheckedAt，每次都记）。reminded：这次真私信提醒了负责人才记 overdueNotifiedAt；
// 查明不用提醒的（任务已了结 / 挂起等人 / 并进了别的单 / 他私信发起的）只记核过。原先两种都写 overdueNotifiedAt，线上指标把核过的也数成
// 「回了收到没给结论」（aven 11-28 盘近 7 天：12 条里 9 条是核过不用提醒的，发件簿里一条 overdue 私信都没有）。
export const markOverdueChecked = ({ chatId, id, reminded = false, now = Date.now() }) => void mutateChat(chatId, (data) => {
  if (!data[id]) return false
  const at = new Date(now).toISOString()
  Object.assign(data[id], { overdueCheckedAt: at, updatedAt: at, ...(reminded ? { overdueNotifiedAt: at } : {}), ...(data[id].state === 'owed' ? { owedCheckedAt: at } : {}) })
  return true
}, now)
// 逾期那一次是不是真私信提醒了负责人。分开记之前的旧数据只有 overdueNotifiedAt（两种都写它，没有 overdueCheckedAt）：由调用方拿发件簿里有没有
// 对应的 overdue 私信来分（hadDm），分不出的按「只是核过」。义务留 7 天，这次改动上线满 7 天后就没有旧数据了。
export const overdueReminded = (item, hadDm = () => false) => Boolean(item?.overdueNotifiedAt) && (Boolean(item.overdueCheckedAt) || Boolean(hadDm(item)))

// 入口登记欠账（只在 lib/lark-ingest 认出 @bot / 代答私聊那一刻调，出口登记还账）：这是「收到一条点名的消息」的时刻，不是发消息的时刻，
// 所以不归出口记（AGENTS「许诺和下文由出口按阶段表 commit 列记」管的是发出去的话）。
// 不变量（b4 波 6 E3）：群里直接 @bot 的每条消息都该有下文。原来义务只在回过「收到」后才开，「收到」被闸拦 / 并进别的单 /
// 结论回到别处的（b4 d5dbb4c4、cb660733）一条都追不到。ingest 一认出是 @bot 就开一条 open；巡检（lark-delivery
// deliverUnansweredAddressed）对超时仍 open 的核发件簿，真没回过才私信负责人一次（不发群）。
export const UNANSWERED_AFTER_MS = 30 * 60_000
export const noteAddressed = ({ chatId, messageId, asker = null, text = '', now }) => update({ id: messageId, chatId, operator: asker }, (item, at) => {
  item.addressedAt = item.addressedAt || at
  if (!item.text) item.text = String(text || '').slice(0, 80)
}, now)
// 开过、超过 afterMs 仍 open（没回「收到」、没结论、没扣下）、还没查结的。
// chatIds 不给就扫义务账本自己记着的全部会话（11-29 复查 F4）：记 @ 在建单之前（lib/lark-ingest），建单失败的那条没有任务、
// 它所在的会话不在任务库里，按任务库收会话 id 就永远扫不到它。只看 maxAgeMs 内记的（上线时不把老账一次翻出来）。
export const UNANSWERED_MAX_AGE_MS = 24 * 3_600_000
export const listUnansweredAddressed = ({ chatIds = null, now = Date.now(), afterMs = UNANSWERED_AFTER_MS, maxAgeMs = UNANSWERED_MAX_AGE_MS }) => (chatIds || obligationChatIds()).flatMap((chatId) =>
  Object.values(load(chatId)).filter((item) => item.state === 'open' && item.addressedAt && now - Date.parse(item.addressedAt) > afterMs && now - Date.parse(item.addressedAt) <= maxAgeMs))
// 义务账本里有哪些会话（文件里记的 chatId；内存模式看内存）。
export const obligationChatIds = () => {
  const dir = resolveDir()
  if (!dir) return [...memory.keys()]
  let names = []
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return []
  }
  return [...new Set(names.flatMap((name) => {
    try {
      return Object.values(JSON.parse(readFileSync(join(dir, name), 'utf8')) || {}).map((item) => item?.chatId).filter(Boolean).slice(0, 1)
    } catch {
      return []
    }
  }))]
}
// 查结：replied（发件簿里其实回过）/ informed（负责人已为这条收到过私信）/ carried（并进了别的单、自己那句「收到」被出口闸拦了：
// 下文跟那张单走，它出结论时 noteAnswer 一并结）/ notified（本次私信了他）。之后不再查。
export const settleAddressed = ({ chatId, id, how, now = Date.now() }) => void mutateChat(chatId, (data) => {
  if (!data[id]) return false
  const at = new Date(now).toISOString()
  Object.assign(data[id], { state: how === 'replied' ? 'answered' : 'unanswered', settledAs: how, updatedAt: at, ...(how === 'replied' ? { answeredAt: data[id].answeredAt || at } : {}) })
  return true
}, now)

// 分身代回的私聊单清正文（lib/lark-twin-dm-clear，aven 11-28「B」）：义务里记的原话（noteAddressed 的 text）换成占位。
// 还 open 的不动（30 分钟巡检私信负责人要引用它），查结之后再换；已经换过 / 没有这条 / 没有原话的不写盘。
// 返回 'cleared'（这次换了）/ 'open'（还开着，下次再来）/ 'none'（没什么可换的）。
export const clearAddressedText = ({ chatId, id, placeholder, now = Date.now() }) => {
  if (!chatId || !id) return 'none'
  let result = 'none'
  mutateChat(chatId, (data) => {
    const item = data[id]
    if (!item?.text || item.text === placeholder) return false
    if (item.state === 'open') {
      result = 'open'
      return false
    }
    item.text = placeholder
    result = 'cleared'
    return true
  }, now)
  return result
}

// 测试用：清空内存存储。
export const resetObligationMemory = () => memory.clear()
