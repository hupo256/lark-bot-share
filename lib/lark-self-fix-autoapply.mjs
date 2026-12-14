/**
 * 自修工单验收过了、自动合进运行分支没成之后怎么办（aven 12-07「自修工单做好了就自动上线，不要再私信我确认了」）。纯函数，执行在
 * lib/lark-self-fix-run（autoApply）。事故：sf-20261207-req354005db 验收过了，自动合并那一刻运行目录有别的会话没提交的改动，
 * 私信他「回我上线 <id>」等点头——合不进只是时机问题，不该变成要他确认的事。
 *   · dirty（运行目录有未提交改动，多半是别的会话在改）：不私信，隔 AUTO_APPLY_RETRY_GAP_MS 再合，一直重试。运行目录长时间不干净
 *     排空重启那边会私信一次并列出文件（lib/lark-drain-restart），这里不重复说。
 *   · conflict（运行分支往前走了、和这张单冲突）：退回待执行、按最新 HEAD 重做，重做完照常验收、自动合；最多 AUTO_APPLY_MAX_REDO 次。
 *   · 其它（重做满了仍冲突、工单状态不对）：停止重试，私信一次结果（工单 autoApply.gaveUp）。
 * 原因按 lib/lark-self-fix-cli applySelfFix 返回的结构字段 cause 认，不读报错文字。
 */

export const AUTO_APPLY_RETRY_GAP_MS = 5 * 60_000
export const AUTO_APPLY_MAX_REDO = 2

// 一次自动合并没成：返回 { action: 'wait' | 'redo' | 'give_up', patch, note }，调用方按 patch 写工单，give_up 才私信。
export const afterAutoApplyFailed = ({ ticket, outcome, now }) => {
  const at = new Date(now).toISOString()
  const prior = ticket?.autoApply || {}
  const applyError = String(outcome?.message || '').replace(/\s*\n\s*/g, ' ').trim().slice(0, 300)
  const redo = prior.redo || 0
  if (outcome?.cause === 'conflict' && redo < AUTO_APPLY_MAX_REDO) {
    return {
      action: 'redo',
      patch: { status: 'pending', baseHead: null, attempts: 0, commit: null, applyError, autoApply: { ...prior, redo: redo + 1, lastAt: at } },
      note: `自动合并冲突，按最新代码重做（第 ${redo + 1}/${AUTO_APPLY_MAX_REDO} 次）`,
    }
  }
  if (outcome?.cause === 'dirty') {
    return { action: 'wait', patch: { applyError, autoApply: { ...prior, lastAt: at } }, note: `运行目录有未提交改动，${AUTO_APPLY_RETRY_GAP_MS / 60_000} 分钟后自动再合` }
  }
  return { action: 'give_up', patch: { applyError, autoApply: { ...prior, lastAt: at, gaveUp: true } }, note: '自动合并没成，停止重试' }
}

// 这一轮该不该再合一次：验收过了（ready）、在等自动重试（autoApply 在、没放弃）、离上次够 AUTO_APPLY_RETRY_GAP_MS。
export const autoApplyDue = ({ ticket, now }) =>
  ticket?.status === 'ready' && Boolean(ticket.autoApply) && !ticket.autoApply.gaveUp && now - Date.parse(ticket.autoApply.lastAt || 0) >= AUTO_APPLY_RETRY_GAP_MS
