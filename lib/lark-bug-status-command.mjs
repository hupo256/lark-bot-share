/**
 * 负责人让把 bug 表里那条 bug 的处理状态改掉（解读字段 command.kind=bug_status，aven 12-09 BUG-8592：私信回 bot「bug 的状态改成不是问题」，
 * 原来分类器读懂了、但只有 control=close 能选，结果只结了单、回「记下了，不用动手」，表里状态没动）。
 * 改哪条：本条接着的那张单（引用的 bug 消息 / 私聊指示的锚点）上的 recordId；改成什么：command.status → 运行配置 bugTable 的状态值。
 * 他亲口说的，不看表里当前是什么（流转 principalSet）；写完回读核对、快照记回那张单（poller 不把这次写当成有人改了）。结果私信他一句。
 * 改成「待处理 / 修复中」之外的（不是问题 / 暂缓 / 已修好），那张单还在跑 / 在等就一并结掉——原来 control=close 那一下，走指令分支后得这里补。
 */
import { STATUS_KEYS } from './lark-bug-flow.mjs'
import { writeBugRecord } from './lark-bug-record-io.mjs'
import { matchBugId } from './lark-project-id.mjs'
import { isControlActiveStatus } from './lark-task-status.mjs'

const KEEPS_WORKING = new Set(['pending', 'inProgress'])
const MAX_HOPS = 5

/**
 * 锚到的不是 bug 单本身时顺着它接的那张单往上找，直到带 recordId 的那张（aven 12-09 BUG-8592：回 bot 对「评论里写好」那条指示的回复说
 * 「这个单改成不是问题」，锚点是那条指示单 om_…，没有 recordId，记录在它接着的 bug 单上）。找不到原样返回，由调用方说没对上。
 */
export const bugTargetOf = ({ target, store }) => {
  const seen = new Set()
  let cur = target
  while (cur && !cur.recordId && !seen.has(cur.id) && seen.size < MAX_HOPS) {
    seen.add(cur.id)
    const next = cur.privateOrigin?.anchorId || cur.continues || cur.relatedTaskId || null
    cur = next && !seen.has(next) ? store.get?.(next) || null : null
  }
  return cur?.recordId ? cur : target
}

const bugNoOf = (target) => matchBugId(target?.text || target?.summary)

/** 要改成的状态值（纯）：配置里没这一档返回 null。 */
export const bugStatusValueOf = ({ config = {}, status }) => config.bugTable?.[STATUS_KEYS[status]] || null

export const applyBugStatusCommand = async ({ config, store, task, command, target: anchored = null, say, log = () => {}, deps = {} }) => {
  const target = bugTargetOf({ target: anchored, store })
  const tell = (text) => say.principal({ config, store, text, taskId: target?.id || task.id, kind: 'bug_status' })
  const value = bugStatusValueOf({ config, status: command.status })
  if (!target?.recordId) {
    await tell('没对上是哪条 bug，状态先没改：引用 bug 那条消息再说一次。')
    log('改 bug 状态：没对上那条 bug')
    return { command: 'bug_status' }
  }
  const name = bugNoOf(target) || target.recordId
  if (!value) {
    await tell(`bug 表没配「${command.status}」这一档，${name} 的状态先没改。`)
    return { command: 'bug_status' }
  }
  const holder = { ...target }
  const outcome = await (deps.writeBugRecord || writeBugRecord)({ config, recordId: target.recordId, transition: 'principalSet', toValue: value, task: holder, logLabel: 'principal-set' })
  const fresh = outcome?.ok ? store.get?.(target.id) : null
  if (fresh && holder.bugRecordSnapshot) store.upsert?.({ ...fresh, bugRecordSnapshot: holder.bugRecordSnapshot })
  const closed = fresh && !KEEPS_WORKING.has(command.status) && isControlActiveStatus(fresh.status)
    ? store.closeAsExternallyResolved?.({ id: target.id, operator: task.operator, messageId: task.id, closureReason: 'no_longer_needed' })
    : null
  if (closed) log(`改 bug 状态后结单：${target.id} 由 ${closed.previousStatus} 结掉`)
  const already = outcome?.ok && !outcome.status
  await tell(outcome?.ok ? (already ? `${name} 表里本来就是「${value}」，没再改。` : `改好了：${name} 处理状态 → 「${value}」。`) : `${name} 的状态没改成：${outcome?.reason || '写表失败'}，麻烦去表里手动改一下。`)
  log(`改 bug 状态：${target.recordId} → ${value}（${outcome?.ok ? (already ? '本来就是' : '已改') : `失败：${outcome?.reason || '?'}`}）`)
  return { command: 'bug_status', recordId: target.recordId, status: outcome?.ok ? value : null }
}
