/**
 * bug 表备注追加的读写层（aven 11-23：「web 端的 bug 都将 debug 的原因以及怎样修复写上」）：
 * 读写统一在 lib/lark-bug-record-io（读 → 流转表定状态 → appendRemark → 写一次 → 回读核对）。纯拼装在 lib/lark-bug-remark。
 * best-effort：读写失败只记日志，返回 { ok:false, reason }，不改任务态。
 */

import { writeBugRecord } from './lark-bug-record-io.mjs'
import { botHead } from './lark-bug-remark.mjs'

// 纯函数：修完（done）那段备注——原因（分析阶段的 causeNote，没有就不写这项，不编）+ 怎么修（结论）。
// 不写改了哪些文件、在哪个分支（aven 11-23：备注给 QA / 后端 / 产品看，不要这些）。
export const fixRemarkEntry = ({ outcome = {}, qaReturn = false, now = Date.now() }) => {
  const parts = [
    outcome.cause ? `${qaReturn ? '验退原因' : '原因'}：${String(outcome.cause).trim()}` : null,
    outcome.summary ? `修复：${String(outcome.summary).trim()}` : null,
  ].filter(Boolean)
  return parts.length ? `${botHead(now)}${parts.join('\n')}` : ''
}

// 追加一段备注，可带状态 / 别的字段一起写（统一走 lib/lark-bug-record-io writeBugRecord：按流转表改状态、回读核对、记快照）。
// transition = lib/lark-bug-flow 的流转名（只写备注就是 remark）；entry 为空且没别的要改 → 不写。返回 writeBugRecord 的结果。
export const appendBugRemark = async ({ config = {}, task, entry, transition = 'remark', toValue = null, extraPatch = {}, readFields = [], blindStatus = false, run, logLabel = 'remark' }) => {
  if (!run && process.env.NODE_TEST_CONTEXT) return { ok: false, reason: 'test' }
  const bug = config.bugTable
  if (!bug?.appToken || !bug?.tableId || !task?.recordId) return { ok: false, reason: 'bug 表没配齐' }
  const written = await writeBugRecord({ config, recordId: task.recordId, transition, toValue, readFields, task, blindStatus, run, logLabel, plan: () => ({ entry, patch: extraPatch }) })
  if (!written.ok) console.warn(`[lark-gateway] ${task.id} 写 bug 表（${logLabel}）没写上（不阻塞）：${written.reason}`)
  return written
}
