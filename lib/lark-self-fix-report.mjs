/**
 * 自修工单的交付消息（从 lark-self-fix-run 拆出，12-10 体量预算）：私信负责人的报告、回原话题那句。纯函数。
 */

import { buildCorrectionReport } from './lark-self-fix-correction.mjs'

// 改到这个包就要在上线时发布到 Mac mini（scripts/mail-relay-publish.sh），否则线上评分不变。
export const MAIL_RELAY_PACKAGE = 'packages/mail-relay/'
export const touchesMailRelay = (files = []) => files.some((file) => String(file).startsWith(MAIL_RELAY_PACKAGE))

export const SELF_FIX_STATUS_LABELS = {
  pending: '待执行',
  running: '执行中',
  ready: '验收通过，等 apply',
  rejected: '验收不过，已作废',
  reported: '只报不改',
  failed: '执行出错',
  applied: '已合进运行分支',
  discarded: '已丢弃',
}
const LAYER_LABELS = { harness: 'bot 自己的代码', prompt: '提示词口径', env: '本机环境', model: '模型判断错', external: '外部服务' }

// 不复述 request.summary（那是负责人给 bot 的原话，如「考虑下 nora 提供的信息…」，回到群里很生硬；aven 11-09）。
export const sayAppliedInThread = () => '已更新上线，之后按新规则处理。'

// 需求型工单没改成（只报不改 / 作废 / 出错）也要回原话题（11-09：sf-20261109-req80e08cbb 作废后群里一个字没回，Nora 一直在等）：
// 先给 AI 的解释（summary 第一句按提示是写给提需求的人的），再说这次没改成、负责人会跟进。纯函数。
// 回原话题走出口（lib/lark-group-exit sendChatNote，阶段 self_fix_thread）：群里开话题回、记发件簿都在出口，这里只给回哪条和那是什么会话。
// 11-21 起带上会话形态（chatType）：原来不带，私信里提的需求被出口当成群消息、在私信里开话题回；之前开的工单没记，照旧。
// 内部单（request.internal，负责人开的，lib/lark-self-fix principalRoundOf）不回原话题：合并 / 没改成都只私信负责人（aven 12-07）。
export const requestThreadOf = (ticket) => {
  const target = ticket?.request?.internal ? null : ticket?.request?.replyTarget
  return target?.messageId ? { chatId: ticket.request.chatId || null, ...(ticket.request.chatType ? { chatType: ticket.request.chatType } : {}), messageId: target.messageId, inThread: Boolean(target.inThread), taskId: ticket.request.taskId || null } : null
}
export const NOT_DONE_REASON = { reported: '这次没改代码', rejected: '这次没能自动改好', failed: '这次没跑完' }

export const sayNotDoneInThread = (ticket) => {
  const summary = String(ticket.ai?.summary || '').trim()
  const lead = summary ? `${summary.length > 300 ? `${summary.slice(0, 300)}…` : summary}\n` : ''
  return `${lead}${NOT_DONE_REASON[ticket.status] || '这次没改成'}，Aven 看过后在这里回复。`
}

const buildSelfRequestReport = (ticket) => {
  const req = ticket.request || {}
  const lines = [
    `lark-bot 需求型自修工单 ${ticket.id}：${SELF_FIX_STATUS_LABELS[ticket.status] || ticket.status}`,
    `需求：${req.summary}（${req.chatName || '私信'}，任务 ${req.taskId}）`,
  ]
  if (ticket.ai?.summary) lines.push(`做了什么：${ticket.ai.summary.slice(0, 300)}`)
  if (ticket.changedFiles?.length) lines.push(`改了：${ticket.changedFiles.slice(0, 8).join('、')}${ticket.changedFiles.length > 8 ? ' 等' : ''}`)
  if (ticket.verdict?.tests) lines.push(`测试：${ticket.verdict.tests.summary}${ticket.verdict.mutate ? `；变异：${ticket.verdict.mutate.summary}` : ''}`)
  if (ticket.status === 'applied' && ticket.mergedAs) lines.push(`已自动合进 ${ticket.mergedInto}（${String(ticket.mergedAs).slice(0, 8)}），排空重启后上线${touchesMailRelay(ticket.changedFiles) ? '，并发布到 Mac mini' : ''}，原话题会回一句。`)
  else if (ticket.status === 'ready') {
    lines.push(`${ticket.applyError ? `自动上线没成、已停止重试：${ticket.applyError}。` : ''}回我「上线 ${ticket.id}」就合进运行分支，排空重启自动上线，并在原话题回一句；不要就回「丢弃 ${ticket.id}」。（分支 ${ticket.branch}，提交 ${String(ticket.commit).slice(0, 8)}）`)
  } else if (ticket.status === 'reported') {
    lines.push(`没改代码：${ticket.reason}${ticket.ai?.blockers?.length ? `；还缺：${ticket.ai.blockers.join('；')}` : ''}`)
  } else if (ticket.reason) {
    lines.push(`${ticket.status === 'failed' ? '出错' : '作废原因'}：${ticket.reason}。现场与分支已删。`)
  }
  return lines.join('\n')
}

export const buildSelfFixReport = (ticket) => {
  if (ticket.kind === 'request') return buildSelfRequestReport(ticket)
  if (ticket.kind === 'correction') return buildCorrectionReport(ticket)
  const fp = ticket.fingerprint || {}
  const layer = ticket.layer ? `${ticket.layer}（${LAYER_LABELS[ticket.layer]}）` : '未标'
  const lines = [
    `lark-bot 自修工单 ${ticket.id}：${SELF_FIX_STATUS_LABELS[ticket.status] || ticket.status}`,
    `现象：${fp.label}（指纹 ${fp.fingerprint}；${ticket.trigger}），原任务 ${ticket.task?.id}`,
  ]
  if (ticket.ai?.summary) lines.push(`根因层：${layer}。${ticket.ai.summary.slice(0, 300)}`)
  if (ticket.changedFiles?.length) lines.push(`改了什么：${ticket.changedFiles.slice(0, 8).join('、')}${ticket.changedFiles.length > 8 ? ' 等' : ''}`)
  if (ticket.verdict?.tests) lines.push(`测试：${ticket.verdict.tests.summary}${ticket.verdict.mutate ? `；变异：${ticket.verdict.mutate.summary}` : ''}`)
  if (ticket.status === 'ready') {
    lines.push(`执行 \`lark-bot self-fix apply ${ticket.id}\` 合进运行分支，合进后排空重启自动上线；不要就 \`lark-bot self-fix discard ${ticket.id}\`。（分支 ${ticket.branch}，提交 ${String(ticket.commit).slice(0, 8)}）`)
  } else if (ticket.status === 'reported') {
    lines.push(`只报不改：${ticket.reason}${ticket.ai?.blockers?.length ? `；要人做：${ticket.ai.blockers.join('；')}` : ''}`)
  } else if (ticket.reason) {
    lines.push(`${ticket.status === 'failed' ? '出错' : '作废原因'}：${ticket.reason}。现场与分支已删。`)
  }
  return lines.join('\n')
}
