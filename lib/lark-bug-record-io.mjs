/**
 * bug 表记录的唯一写入口（aven 11-23「从架构上完善」）。原来领取 / 修完 / 待拍板 / 转交 / 设计如此 / 验退 / 部署 / 复测
 * 八处各自「读一下 → 拼 patch → 写」，各管各的，问题有三：
 *   1. 不看当前状态就写：人改过的状态（暂缓处理、验收通过…）被 bot 收尾盖掉 → 统一过 lib/lark-bug-flow 的流转表；
 *   2. 写完不回读：record-batch-update 对不存在 / 写错的记录也回 ok（livesite bug-sheet-workflow 教训）→ 写完回读核对状态和备注；
 *   3. 同一条记录并发读改写（修完回写和部署改已推版同时进来）后写的盖掉先写的备注 → 按记录串行（进程内排队 + 跨进程记录锁 + 写前重读比对）。
 * 写完把回读到的快照（状态 + 负责RD + 备注）记在任务上（task.bugRecordSnapshot），poller 拿它判断之后有没有人改过这条记录。
 * best-effort：读写失败只返回 { ok:false, reason }，不抛。
 */

import { join } from 'node:path'

import { BUGTABLE_FIELD_DEFAULTS, parseColumnarRecords } from './lark-bugtable-parse.mjs'
import { bugRecordSnapshotOf, ownStatusOf, planBugStatus } from './lark-bug-flow.mjs'
import { remarkWithDelta } from './lark-bug-remark-delta.mjs'
import { runLarkCliWithRetry } from './lark-cli.mjs'
import { withDirLock } from './lark-fs.mjs'
import { larkBugLocksDir } from './lark-paths.mjs'

export const remarkFieldOf = (bug = {}) => bug.remarkField || BUGTABLE_FIELD_DEFAULTS.remarkField

/** 读一条记录的若干字段 → { ok, values: { 字段: 原始值 } }。run / wait：lark-cli 与失败重试的退避（单测桩）。 */
export const readRecordFields = async ({ bug, recordId, fields, run, wait }) => {
  const outcome = await runLarkCliWithRetry(
    ['base', '+record-get', '--base-token', bug.appToken, '--table-id', bug.tableId, '--record-id', recordId, ...fields.flatMap((f) => ['--field-id', f]), '--format', 'json'],
    { logPrefix: `bug read ${recordId}`, run, wait },
  )
  if (!outcome.ok) return { ok: false, reason: outcome.reason }
  try {
    const data = JSON.parse(outcome.result.stdout).data
    const row = data.data?.[0] || []
    return { ok: true, values: Object.fromEntries(fields.map((f) => [f, row[data.fields.indexOf(f)] ?? null])) }
  } catch (error) {
    return { ok: false, reason: `解析记录失败：${String(error?.message || error).slice(0, 80)}` }
  }
}

/** 按条件列记录（翻页）→ { ok, records: [{ record_id, fields }] }。部署时找「这个需求里待推版的单」用。 */
export const listRecordsWhere = async ({ bug, conditions, fields, run, maxPages = 10 }) => {
  const records = []
  for (let page = 0; page < maxPages; page += 1) {
    const outcome = await runLarkCliWithRetry(
      ['base', '+record-list', '--base-token', bug.appToken, '--table-id', bug.tableId, '--filter-json', JSON.stringify({ logic: 'and', conditions }), '--format', 'json', '--limit', '200', '--offset', String(page * 200), ...fields.flatMap((f) => ['--field-id', f])],
      { logPrefix: 'bug list', run },
    )
    if (!outcome.ok) return { ok: false, reason: outcome.reason, records }
    try {
      const data = JSON.parse(outcome.result.stdout).data || {}
      records.push(...parseColumnarRecords(data))
      if (!data.has_more) break
    } catch (error) {
      return { ok: false, reason: `解析记录失败：${String(error?.message || error).slice(0, 80)}`, records }
    }
  }
  return { ok: true, records }
}

/** 一条记录的分享链接（https://<租户>/record/<token>，点开就是这条 bug）。拿不到返回 null。 */
export const bugRecordLink = async ({ config = {}, recordId, run }) => {
  const bug = config.bugTable || {}
  if (!bug.appToken || !bug.tableId || !recordId) return null
  const outcome = await runLarkCliWithRetry(['base', '+record-share-link-create', '--base-token', bug.appToken, '--table-id', bug.tableId, '--record-ids', recordId, '--format', 'json'], { logPrefix: `bug link ${recordId}`, retries: 2, run })
  if (!outcome.ok) return null
  try {
    return JSON.parse(outcome.result.stdout).data?.record_share_links?.[recordId] || null
  } catch {
    return null
  }
}

// 同一条记录的读改写串行。进程内先排队（chains），写那一刻再拿跨进程的记录锁（withDirLock）：网关、worker（发版前自测退回
// 「待处理」，lib/lark-wave-deps）、命令行发版进程都会写表（11-29 复查 E：原来只在进程内串行，注释还写着「都在 gateway 进程」）。
const chains = new Map()
const withRecordLock = (recordId, fn) => {
  const prev = chains.get(recordId) || Promise.resolve()
  const next = prev.then(fn, fn)
  const tail = next.catch(() => {})
  chains.set(recordId, tail)
  tail.then(() => { if (chains.get(recordId) === tail) chains.delete(recordId) })
  return next
}
// 跨进程记录锁：持锁只有「读 → 核 → 写 → 回读」（lark-cli 每步最长 60 秒 × 3 次重试），比对备注开模型（≤ 2 分钟）在锁外。
// staleMs 比持锁最长那段长（持锁进程死了才会超）；等锁最多约 11 分钟，等不到按没写上返回。
export const BUG_RECORD_LOCK = Object.freeze({ staleMs: 10 * 60_000, attempts: 2600, intervalMs: 250 })
// 比对备注期间记录又被改了：按新读到的重算（流转表 + 备注比对），最多这么多轮，还在变就不写（返回没写上，调用方照失败处理）。
export const BUG_WRITE_ROUNDS = 3
const lockNameOf = (recordId) => `${String(recordId).replace(/[^\w.-]/g, '_')}.lock`

const sameIds = (a = [], b = []) => a.map((p) => p.id).join() === b.map((p) => p.id).join()
const statusText = (value) => (Array.isArray(value) ? value.map((v) => v?.text || v?.name || v).join('') : String(value?.text || value?.name || value || '')).trim()

/**
 * 写一条 bug 记录：读 → 按流转表定状态 → 合备注 / 负责RD / 其它字段 → 写一次 → 回读核对 → 记快照。
 *   transition: lib/lark-bug-flow BUG_TRANSITIONS 的名字；toValue 覆盖目标状态（只读查询的完成值）。
 *   readFields: 额外要读的字段（plan 里用，如环境 / 涉及端口）。
 *   plan(values, { current }) → （可以是 async）{ skip?: 不写的原因, entry?: 追加的备注段, assignees?: [{ id }] | null, patch?: 其它字段, keepStatus?: 这次不动状态,
 *     transition?: 读到记录后才定得下的流转（转交：交给谁要看负责RD 原值，lib/lark-bug-reassign），仍须是流转表里的一行 }。
 *     记录在比对备注期间被别人改了会按新读到的再调一次，所以 plan 只按 values 算、闭包里记的以最后一次为准。
 *   task: 给了就把回读快照记到 task.bugRecordSnapshot（调用方负责持久化）。
 *   blindStatus: 读不到记录时是否照写状态（修完回写要保证状态落地，和原来一样；其余动作读不到就不写）。
 *   run / wait: lark-cli 与失败重试的退避（单测桩；不传走真的）。
 *   delta: 备注只写新的那一步（lib/lark-bug-remark-delta，单测桩）。要加的段和现有备注比过：没新东西不写、只写新的、被接上 / 推翻的 bot 段删掉。
 *   lockDir / lock: 跨进程记录锁放哪、怎么等（单测给临时目录）。
 * 先比后写（compare-and-swap）：要加备注时先在锁外比对（开模型），再拿锁重读——读到的和比对时那份一样才写；不一样（别的进程改了状态 / 备注）
 * 就按新的重算一轮，不拿旧读数盖掉别人刚写的（11-29 复查 E：网关按旧读数算「待推版 → 已推版」，盖掉 worker 刚写的「待处理」和备注）。
 * 返回 { ok, reason, status: 写上的状态 | null, kept: 状态没动的原因 | null, skipped, values, snapshot, remarkMode, assigneesChanged }。
 *   remarkMode：备注那一步的结论（skip 没新内容 / delta / append，没有要加的段为 null）；assigneesChanged：负责RD 这次有没有改。
 *   分诊评论据这两样判要不要再叫一次人（lib/lark-bug-triage-comment）。
 */
export const writeBugRecord = ({ config = {}, recordId, transition, toValue = null, readFields = [], plan = () => ({}), task = null, blindStatus = false, run, wait, delta = remarkWithDelta, logLabel = transition, lockDir = larkBugLocksDir, lock = BUG_RECORD_LOCK }) => withRecordLock(recordId, async () => {
  const bug = config.bugTable || {}
  if (!bug.appToken || !bug.tableId || !recordId) return { ok: false, reason: 'bug 表没配齐' }
  const remarkField = remarkFieldOf(bug)
  const fields = [...new Set([bug.statusField, bug.assigneeField, remarkField, ...readFields].filter(Boolean))]
  const read = () => readRecordFields({ bug, recordId, fields, run, wait })
  const write = (patch, label) => runLarkCliWithRetry(
    ['base', '+record-batch-update', '--base-token', bug.appToken, '--table-id', bug.tableId, '--json', JSON.stringify({ record_id_list: [recordId], patch })],
    { logPrefix: `bug ${label} ${recordId}`, run, wait },
  )
  const blind = async (got) => {
    const to = blindStatus && bug.statusField ? planBugStatus({ transition, current: '', bug, toValue }).to : null
    if (!to) return { ok: false, reason: got.reason }
    const written = await write({ [bug.statusField]: to }, `${logLabel} -> ${to}（读不到记录，只写状态）`)
    return { ok: written.ok, reason: written.ok ? null : written.reason, status: written.ok ? to : null, kept: null }
  }
  // 按读到的这份记录定这次要写什么（plan + 流转表）；备注那步要开模型，不在这里
  const decide = async (values) => {
    const current = statusText(values[bug.statusField])
    const custom = (await plan(values, { current })) || {}
    if (custom.skip) return { custom }
    const status = custom.keepStatus ? { to: null, kept: null } : planBugStatus({ transition: custom.transition || transition, current, bug, toValue })
    return { custom, status, previous: typeof values[remarkField] === 'string' ? values[remarkField] : '' }
  }
  // 锁里：按定好的写一次、回读核对、记快照
  const commit = async ({ values, decision: { custom, status, previous }, merged }) => {
    if (merged && merged.mode !== 'delta') console.log(`[lark-gateway] bug ${logLabel} ${recordId} 备注：${merged.mode}${merged.reason ? `（${merged.reason}）` : ''}`)
    const remark = merged ? merged.remark : previous.trim()
    const assignees = Array.isArray(custom.assignees) && bug.assigneeField && !sameIds(custom.assignees, (values[bug.assigneeField] || []).filter((p) => p?.id)) ? custom.assignees.map((p) => ({ id: p.id })) : null
    const patch = {
      ...(custom.patch || {}),
      ...(remark !== previous.trim() ? { [remarkField]: remark } : {}),
      ...(assignees ? { [bug.assigneeField]: assignees } : {}),
      ...(status.to && bug.statusField ? { [bug.statusField]: status.to } : {}),
    }
    if (status.kept) console.warn(`[lark-gateway] bug ${logLabel} ${recordId}：${status.kept}`)
    // wrote：这次真写上的状态（没写状态为 null）。快照另记 botStatus（lib/lark-bug-flow ownStatusOf）：表里这个状态是 bot 自己写的、之后没人改过——
    // 修完回写碰上流转表不让改时，据此分清「有人改过」和「是我上一轮写的」（lib/lark-bugtable-writeback）。
    const done = (back, wrote = null) => {
      const snapshot = bugRecordSnapshotOf({ fields: back, bug, remarkField })
      if (task) {
        const botStatus = ownStatusOf({ prev: task.bugRecordSnapshot, status: snapshot.status, wrote })
        task.bugRecordSnapshot = { ...snapshot, epoch: task.epoch || 0, at: new Date().toISOString(), ...(botStatus ? { botStatus } : {}) }
      }
      return snapshot
    }
    const facts = { remarkMode: merged?.mode || null, assigneesChanged: Boolean(assignees) }
    if (!Object.keys(patch).length) return { ok: true, reason: null, status: null, kept: status.kept, values, snapshot: done(values), ...facts }
    const written = await write(patch, `${logLabel}${status.to ? ` -> ${status.to}` : ''}`)
    if (!written.ok) return { ok: false, reason: written.reason, status: null, kept: status.kept, values }
    // 回读核对：写错记录也回 ok。读不到就不核（不比原来差），读到了状态 / 备注对不上算没写上。
    const back = await read()
    if (back.ok) {
      const gotStatus = statusText(back.values[bug.statusField])
      const gotRemark = typeof back.values[remarkField] === 'string' ? back.values[remarkField].trim() : ''
      const bad = (status.to && gotStatus && gotStatus !== status.to)
        ? `回读状态是「${gotStatus}」不是「${status.to}」`
        : (patch[remarkField] && gotRemark && gotRemark !== patch[remarkField] ? '回读备注和写入的不一致' : null)
      if (bad) {
        console.warn(`[lark-gateway] bug ${logLabel} ${recordId} 写后回读不对：${bad}`)
        return { ok: false, reason: bad, status: null, kept: status.kept, values }
      }
    }
    return { ok: true, reason: null, status: status.to, kept: status.kept, values, snapshot: done(back.ok ? back.values : { ...values, ...patch }, status.to), ...facts }
  }

  let draft = null // { key: 定这次写什么时读到的那份记录, decision, merged: 备注比对结果 }
  for (let round = 1; round <= BUG_WRITE_ROUNDS; round += 1) {
    let step
    try {
      step = await withDirLock(join(lockDir, lockNameOf(recordId)), async () => {
        const got = await read()
        if (!got.ok) return { done: await blind(got) }
        const key = JSON.stringify(got.values)
        if (draft && draft.key !== key) console.warn(`[lark-gateway] bug ${logLabel} ${recordId}：比对备注期间记录被改过，按新读到的重算（第 ${round} 轮）`)
        if (!draft || draft.key !== key) {
          const decision = await decide(got.values)
          if (decision.custom.skip) return { done: { ok: true, reason: null, status: null, kept: null, skipped: decision.custom.skip, values: got.values } }
          draft = { key, decision, merged: null }
          if (decision.custom.entry) return { needDelta: true }
        }
        return { done: await commit({ values: got.values, ...draft }) }
      }, { ...lock, label: `bug 记录 ${recordId} 的写锁` })
    } catch (error) {
      return { ok: false, reason: String(error?.message || error).slice(0, 200) }
    }
    if (step.done) return step.done
    draft.merged = await delta({ previousRemark: draft.decision.previous, entry: draft.decision.custom.entry, config })
  }
  console.warn(`[lark-gateway] bug ${logLabel} ${recordId}：${BUG_WRITE_ROUNDS} 轮里记录一直在被改，这次不写`)
  return { ok: false, reason: `记录一直在被改（${BUG_WRITE_ROUNDS} 轮），这次没写` }
})
