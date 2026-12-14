/**
 * 流程自己造成的停顿（aven 11-27，BUG-8482：一单 30 分钟的修复在我们自己的流程上卡了 3 个小时，事后才数出来）。
 * 每天数一遍进日报私发那份，以后谁加检查 / 加闸先看这个数。只看审计里的结构，不读人话：
 *
 *   做完被拦：这一代模型自己的结果是做完了（审计 final.status = done），worker 却把这一代判了失败（status = failed）——
 *   被我们自己的检查 / 闸拦下，写好的东西没交出去。耗掉的时间 = 这一代开工到下一代开工（没有下一代就到这一代结束）。
 *
 * 模型没做完（blocked / 自己判 failed）、等别人给材料、等 Jenkins 不算——那不是流程自己的问题。
 * 「通知到了多久才开工」现在数不了：任务上没记通知到达的时间，拿 bug 创建时间算会把「建了几天才转到我名下」的单算成等了几千分钟
 *（11-27 拿真实审计试过）。等轮询把通知时间记到任务上再加，不上一个错的数。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { localDateKey } from './lark-daily-schedule.mjs'
import { larkRuntimeDir } from './lark-paths.mjs'
import { BUG_ID } from './lark-project-id.mjs'

const MIN_MS = 60_000
const minutesBetween = (from, to) => Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / MIN_MS))

const labelOf = (record) => {
  const text = String(record?.task?.text || '')
  const bug = new RegExp(`bug 编号：\\s*(${BUG_ID})`, 'i').exec(text)?.[1]
  const name = bug || String(record?.task?.summary || record?.taskId || '').slice(0, 30)
  return record?.project ? `${name}（${record.project}）` : name
}

/**
 * 一张单各代的审计（任意顺序）→ 这张单在 date 这天的停顿。纯函数。
 * 返回 { taskId, label, blockedRounds, blockedMin, blockedBy: [检查 id…] } 或 null（这天没有停顿）。
 */
export const frictionOfTask = (records = [], { date }) => {
  const epochs = records.filter((record) => record?.startedAt).sort((a, b) => (a.epoch || 0) - (b.epoch || 0))
  if (!epochs.length) return null
  let blockedRounds = 0
  let blockedMin = 0
  const blockedBy = new Set()
  epochs.forEach((record, index) => {
    if (localDateKey(Date.parse(record.startedAt)) !== date) return
    if (record.status !== 'failed' || record.final?.status !== 'done') return
    blockedRounds += 1
    blockedMin += minutesBetween(record.startedAt, epochs[index + 1]?.startedAt || record.completedAt || record.updatedAt || record.startedAt)
    for (const check of record.finalVerification?.checks || []) if (check && !check.ok && !['note', 'fix'].includes(check.enforce)) blockedBy.add(check.id) // 12-09 D4 起 fix 级红了照常提交，不算卡住
  })
  if (!blockedRounds) return null
  return { taskId: epochs[0].taskId, label: labelOf(epochs[0]), blockedRounds, blockedMin, blockedBy: [...blockedBy] }
}

/** 读审计目录（runtime/lark-audits/<项目>/<任务>-e<代>.json），date 之前就没再动过的文件不读。返回各单的停顿，停得久的在前。 */
export const collectFriction = ({ date, auditsDir = join(larkRuntimeDir, 'lark-audits') }) => {
  if (!existsSync(auditsDir)) return []
  const byTask = new Map()
  for (const project of readdirSync(auditsDir)) {
    const dir = join(auditsDir, project)
    let names
    try { names = statSync(dir).isDirectory() ? readdirSync(dir).filter((name) => /-e\d+\.json$/.test(name)) : [] } catch { continue }
    for (const name of names) {
      const path = join(dir, name)
      try {
        if (localDateKey(statSync(path).mtimeMs) < date) continue
        const record = JSON.parse(readFileSync(path, 'utf8'))
        if (!record?.taskId) continue
        byTask.set(record.taskId, [...(byTask.get(record.taskId) || []), record])
      } catch { /* 读坏的跳过 */ }
    }
  }
  return [...byTask.values()].map((records) => frictionOfTask(records, { date })).filter(Boolean)
    .sort((a, b) => b.blockedMin - a.blockedMin)
}

/** 日报里那一节；这天没有停顿返回 null。纯函数。 */
export const renderFrictionSection = (items = []) => {
  if (!items.length) return null
  const rounds = items.reduce((sum, item) => sum + item.blockedRounds, 0)
  const minutes = items.reduce((sum, item) => sum + item.blockedMin, 0)
  const line = (item) => `- ${item.label}：做完被拦 ${item.blockedRounds} 次、约 ${item.blockedMin} 分钟${item.blockedBy.length ? `（${item.blockedBy.join('、')}）` : ''}`
  return [`流程自己造成的停顿：${items.length} 单、做完被拦 ${rounds} 次、共约 ${minutes} 分钟`, ...items.slice(0, 8).map(line)]
}

export const frictionSection = ({ date, deps = {} }) => {
  // 单测进程里没注入就不读真实审计（日报的测试不该带出本机当天的数）
  if (process.env.NODE_TEST_CONTEXT && !deps.collect) return null
  try {
    return renderFrictionSection((deps.collect || collectFriction)({ date }))
  } catch (error) {
    console.warn(`[lark-worker] 流程停顿没数成（不影响日报）：${String(error?.message || error).slice(0, 120)}`)
    return null
  }
}
