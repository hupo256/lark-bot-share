/**
 * 分叉计数（aven 12-08 判断标准收口方案第 7 节第 6 条：「这是这件事唯一该看的数」）：
 *   · 执行器报工作单冲突（outcome.contractConflict，lib/lark-delivery 停单私信那一路）——判的结论和做的时候看到的对不上；
 *   · aven 纠错（runtime/lark-corrections.jsonl，私信「纠错 …」/ 会话 scripts/lark-twin-correct.mjs）——判的结论和他的不一样。
 * chat 和 bot 对同一条消息结论不一样，现在没有结构化记录可数（会话接管期间 bot 不出声、只把草拟那句投进收件箱），先不编数。
 * 日报线上指标节加一行（lib/lark-daily-report scorecardSection）。纯函数。
 */

const within = ({ fromMs, toMs }, iso) => {
  const ms = Date.parse(iso || '')
  return Number.isFinite(ms) && ms >= fromMs && ms < toMs
}
const stampOf = (task) => task?.finishedAt || task?.updatedAt || task?.createdAt || null

export const summarizeDivergence = ({ tasks = [], corrections = [], range }) => {
  const conflicts = tasks.filter((task) => task?.outcome?.contractConflict && within(range, stampOf(task)))
    .map((task) => ({ taskId: task.id, field: task.outcome.contractConflict.field }))
  const byField = conflicts.reduce((acc, { field }) => ({ ...acc, [field]: (acc[field] || 0) + 1 }), {})
  const corrected = corrections.filter((c) => within(range, c?.at)).length
  return { conflicts, byField, corrections: corrected, total: conflicts.length + corrected }
}

export const renderDivergenceLine = (d) => {
  const fields = Object.entries(d.byField).map(([field, n]) => `${field} ${n}`).join('、')
  return `- 分叉：${d.total} 次——执行器报工作单不对 ${d.conflicts.length}${fields ? `（${fields}）` : ''}、你纠错 ${d.corrections}`
}
