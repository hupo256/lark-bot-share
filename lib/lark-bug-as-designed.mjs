/**
 * bug 表「设计如此」回写（aven 11-23 PR-02374：有 PRD 的以 PRD 为准，QA 提的和 PRD / 群里确认的口径一致就不是 bug，
 * 「不能让 QA 说什么就是什么」；规则原文 ~/.ai-rules/rules/bug-triage.md，人 / PTC / bot 共用）。
 * bug 表来源的单以 no_change_needed + noChangeReason=as_designed 结束时（lib/lark-status 调）：
 *   · bug类型 改「非缺陷」（表里没有「不是 bug」「设计如此」选项），处理状态 改「不是问题」（notIssueValue）；
 *   · 负责RD 去掉我（aven 11-23「不需要 web 改的，将 aven 从责任人里去掉」；只剩我一个就不动）；
 *   · 备注在原有内容后追加一段：「设计如此」+ 结论 + 依据原文（分诊的 basis：PRD 原句 + 出处 / 群消息几点谁原话）；
 *   · 写上之后在记录下评论 @ 测试人员，带结论和依据（lib/lark-bug-triage-comment，aven 11-28：备注没人收到提醒）。
 * 没有依据原文（basis 空）不改表、私信负责人——没依据的「非缺陷」和没依据的「改了」一样不可信。
 * best-effort：读写失败只记日志、私信，不改任务态。
 */

import { BUGTABLE_FIELD_DEFAULTS } from './lark-bugtable-parse.mjs'
import { bugNoOf } from './lark-bug-handoff.mjs'
import { writeBugRecord } from './lark-bug-record-io.mjs'
import { assigneesWithoutMe, botHead } from './lark-bug-remark.mjs'
import { peopleOf, testerFieldOf } from './lark-bug-comment.mjs'
import { postTriageComment } from './lark-bug-triage-comment.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'

const REMARK_MAX = 1500

// 纯函数：追加的那一段。
const asDesignedEntry = ({ summary = '', basis = '', now = Date.now() }) => `${botHead(now)}设计如此：${String(summary || '').trim()} 依据：${String(basis || '').trim()}`.slice(0, REMARK_MAX)

// 返回 { ok, reason }。deps：run / wait（lark-cli 与失败重试的退避，单测桩）、notify（私信，单测桩）、now。
export const markBugRecordAsDesigned = async ({ config = {}, store = null, task, run, wait, notify = sendPrincipalNote, comment, now = Date.now() }) => {
  // 单测进程里（node --test 设 NODE_TEST_CONTEXT）没注入 run 就不碰真表。
  if (!run && process.env.NODE_TEST_CONTEXT) return { ok: false, reason: 'test' }
  const bug = config.bugTable
  if (!bug?.appToken || !bug?.tableId || !task?.recordId) return { ok: false, reason: 'bug 表没配齐' }
  const outcome = task.outcome || {}
  const say = (text, kind) => notify({ config, store, text: `${bugNoOf(task)}：${text}`, taskId: task.id, kind, idempotencyKey: `${task.recordId}-${kind}` }).catch(() => {})
  if (!outcome.basis) {
    await say('判了设计如此，但没带依据原文，bug 表没改，麻烦看一下。', 'as-designed-ask')
    return { ok: false, reason: 'no basis' }
  }
  const myOpenId = bug.myOpenId || config.notifyOpenId
  // 状态按流转表改「不是问题」（notIssue：表里已被人改走就不盖），bug类型「非缺陷」，负责RD 去掉我（只剩我就不动）。
  const written = await writeBugRecord({
    config,
    recordId: task.recordId,
    transition: 'notIssue',
    readFields: [testerFieldOf(bug)],
    task,
    run,
    wait,
    logLabel: 'as-designed',
    plan: (values) => ({
      entry: asDesignedEntry({ summary: outcome.summary, basis: outcome.basis, now }),
      patch: { [bug.bugTypeField || BUGTABLE_FIELD_DEFAULTS.bugTypeField]: bug.notBugValue || BUGTABLE_FIELD_DEFAULTS.notBugValue },
      assignees: bug.assigneeField ? assigneesWithoutMe({ assignees: values[bug.assigneeField], myOpenId }) : null,
    }),
  })
  if (!written.ok) {
    console.warn(`[lark-gateway] ${task.id} 设计如此回写没写上（不阻塞）：${written.reason}`)
    await say(`判了设计如此，但 bug 表没写上（${written.reason}），麻烦手动改。`, 'as-designed-alert')
    return { ok: false, reason: written.reason }
  }
  await postTriageComment({ config, task, triage: 'designed', people: peopleOf(written.values?.[testerFieldOf(bug)]), myOpenId, written, run, ...(comment ? { comment } : {}) })
  return { ok: true, reason: null }
}
