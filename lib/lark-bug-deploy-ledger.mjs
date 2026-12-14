/**
 * 这次部署带上了哪些 bug（aven 11-23「从架构上完善」，照 livesite deployed.py）。部署后改「已推版」和复测逐条带原文都用它。
 *
 * 原来只从任务库里找（同分支、已修完、改动在这次的提交里）。问题：
 *   · 完成的任务 24 小时就被清掉（lark-gateway pruneTerminal）：test 发完隔几天再发 pre，pre 那次一单都找不到，
 *     「待推版」改不了「已推版」，复测也不带；
 *   · aven 自己在会话里修、手动把单改「待推版」的，不在任务库里。
 * 现在三路合起来（按记录去重）：
 *   1. 任务库里还在的（pickShippedBugs，带当时的修复结论）；
 *   2. 这次合进环境的提交标题里的 [rec…]（bot 改码的提交都带记录 ID：任务清了，提交还在）→ 读表补原文；
 *   3. 这个需求里提交标题点名了 bug 编号的，以及状态「待推版」、环境就是这次部署环境、只涉及 Web 的单（livesite：「待推版」= 有人确认修好、等发版；
 *      后端 / App 的待推版等的是它们自己发版，前端部署不带）→ 读表补原文。
 * 2、3 的「当时的修复结论」取备注里 bot 最近一段「修复 / 验退修复」。读表失败只少带，不挡部署知会。
 */

import { BUGTABLE_FIELD_DEFAULTS, buildBugText, readStatusText } from './lark-bugtable-parse.mjs'
import { listRecordsWhere, readRecordFields } from './lark-bug-record-io.mjs'
import { matchBugIds } from './lark-project-id.mjs'

const DEPLOY_ENVS = new Set(['test', 'pre'])

/** 提交清单（「短 sha 标题」）里的记录 ID。纯函数。 */
export const recordIdsInCommits = (commits = []) => [...new Set(commits.flatMap((line) => [...String(line).matchAll(/\[(rec[A-Za-z0-9]{6,})\]/g)].map((m) => m[1])))]

/** 提交清单标题里的 bug 编号（大写）。纯函数。 */
export const bugNosInCommits = (commits = []) => new Set(commits.flatMap((line) => matchBugIds(line)))

/** 备注里 bot 最近一段修复说明（去掉【…】头）。纯函数。 */
export const lastFixNote = (remark = '') => {
  const lines = String(remark || '').split('\n')
  // 按段切（「【…】」开头到下一个「【」），取最后一段带「修复：」的 bot 段。11-27 起头部不再带「修复」标签，老备注的「【mm-dd aven.bot 修复】」照样认。
  const segments = []
  for (const line of lines) {
    if (line.startsWith('【') || !segments.length) segments.push([line])
    else segments.at(-1).push(line)
  }
  const fix = segments.findLast((seg) => /^【[^】]*aven\.bot/.test(seg[0]) && (/^【[^】]*aven\.bot (?:验退)?修复】/.test(seg[0]) || seg.some((line) => /(?:^|[】。\s])(?:验退)?修复：/.test(line))))
  if (!fix) return ''
  return [fix[0].replace(/^【[^】]*】/, ''), ...fix.slice(1)].join(' ').trim().slice(0, 400)
}

const fieldsOf = (bug) => [...new Set([
  bug.statusField,
  ...['projectField', 'titleField', 'descField', 'bugNoField', 'severityField', 'envField', 'portField', 'createdField', 'remarkField']
    .map((key) => bug[key] || BUGTABLE_FIELD_DEFAULTS[key]),
].filter(Boolean))]

const envsOf = (value) => (Array.isArray(value) ? value : [value]).map((v) => readStatusText(v).trim().toLowerCase()).filter(Boolean)

/** 表里一条记录 → 复测 / 改已推版用的那一项。纯函数。 */
export const shippedFromRecord = ({ record, bug }) => {
  const f = record.fields || {}
  const text = (key) => readStatusText(f[bug[key] || BUGTABLE_FIELD_DEFAULTS[key]]).trim()
  return {
    id: record.record_id,
    recordId: record.record_id,
    bugNo: text('bugNoField') || record.record_id,
    severity: text('severityField') || null,
    text: buildBugText({ record, bug }).slice(0, 1500),
    conclusion: lastFixNote(text('remarkField')),
  }
}

/**
 * 三路合起来的这次部署的 bug 清单。fromTasks = pickShippedBugs 的结果（任务库那一路，调用方算好传进来）。
 * deps：run（lark-cli）可注入；单测进程没注入 run 只返回 fromTasks。
 * notShipped = 任务库里本分支已修完、但修复提交不在这次部署里的记录 ID（pickUnshippedBugRecordIds）：表里「待推版」那一路不带它们——
 * 发 test 之后才修完的单也是「待推版」，部署完会被误改「已推版」（aven 11-25 BUG-8450：11:04 发 test，11:16 才修完，11:35 部署完被改）。
 */
export const collectShippedBugs = async ({ config = {}, watch = {}, fromTasks = [], notShipped = [], run }) => {
  const bug = config.bugTable
  if ((!run && process.env.NODE_TEST_CONTEXT) || !bug?.appToken || !bug?.tableId || !DEPLOY_ENVS.has(watch.env)) return fromTasks
  const have = new Set(fromTasks.map((b) => b.recordId))
  const fields = fieldsOf(bug)
  const extra = []
  const add = (record) => {
    if (have.has(record.record_id)) return
    have.add(record.record_id)
    extra.push(shippedFromRecord({ record, bug }))
  }
  for (const recordId of recordIdsInCommits(watch.commits).filter((id) => !have.has(id))) {
    const read = await readRecordFields({ bug, recordId, fields, run })
    if (read.ok && Object.values(read.values).some((v) => v != null)) add({ record_id: recordId, fields: read.values })
  }
  if (watch.projectId && bug.statusField) {
    const envField = bug.envField || BUGTABLE_FIELD_DEFAULTS.envField
    const portField = bug.portField || BUGTABLE_FIELD_DEFAULTS.portField
    const bugNoField = bug.bugNoField || BUGTABLE_FIELD_DEFAULTS.bugNoField
    const named = bugNosInCommits(watch.commits)
    const skip = new Set(notShipped)
    // 这个需求的单一次列出来：提交标题里点名了 bug 编号的（人手提交常只写 BUG-xxxx、不带记录 ID，aven 11-24 BUG-8444 d96359a6cf），
    // 加上状态「待推版」、环境就是这次部署环境、只涉及 Web 的（前端部署只带前端的单：BE / App 的「待推版」等的是它们自己发版，
    // aven 11-25：BUG-8363 等 5 张 oakley 的后端单被带进 test 复测，复测跑了一个半小时）。
    const listed = await listRecordsWhere({ bug, conditions: [[bug.projectField || BUGTABLE_FIELD_DEFAULTS.projectField, '==', watch.projectId]], fields, run })
    if (!listed.ok) console.warn(`[lark-gateway] 部署 ${watch.env}：读这个需求的单失败（只带任务库 / 提交里的）：${listed.reason}`)
    for (const record of listed.records) {
      const f = record.fields || {}
      const status = readStatusText(f[bug.statusField]).trim()
      const webOnly = envsOf(f[portField]).every((p) => p === 'web') && envsOf(f[portField]).length > 0
      const inCommits = named.has(readStatusText(f[bugNoField]).trim().toUpperCase())
      const waiting = bug.doneValue && status === bug.doneValue && webOnly && envsOf(f[envField]).includes(watch.env) && !skip.has(record.record_id)
      if (inCommits || waiting) add(record)
    }
  }
  return [...fromTasks, ...extra]
}
