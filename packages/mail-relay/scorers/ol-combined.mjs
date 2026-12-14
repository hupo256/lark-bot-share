/**
 * OL（生产）上线申请的评分器，收件箱 ol-release 路由和审批群 Nora 转发的「OL 上线申请」共用一份（aven 11-25：TR-02824 同一封，
 * 收件箱那条 8/16 D、Nora 转的那条「没认出」——转发这边只有 CHAINUP 操作申请一类，正文像发版的被排除后无处可去）。
 * 发版按 9 段上线模板（scoreOlMail）；其中的 CHAINUP 操作申请按 8 项（chainup-ops.mjs）；补 K 线 / 合作方IM / Livesite 按各自格式。纯函数。
 */
import { isChainupOpsMail, renderChainupOps, scoreChainupOps, tierFor } from './chainup-ops.mjs'
import { classifyOlKind, renderOlScore, scoreOlMail } from './ol-release.mjs'

export const REPLY_LEAD = /^\s*(re|fw|fwd|回复|回覆|答复|转发|轉寄)\s*[:：]/i
export const cleanSubject = (subject) => String(subject || '').replace(REPLY_LEAD, '').trim()

// OL 路由里的 CHAINUP 操作申请（不是发版）改按操作申请那 8 项打（aven 11-24：同一封「修改币对精度」按发版模板 3/16 D、
// 按操作申请 8/8 A，审批群里两个相反的分数）。补 K 线 / 合作方IM / Livesite 有各自的格式，不在此列。
export const isOlChainupOps = ({ subject, body }) => {
  const clean = cleanSubject(subject)
  return classifyOlKind(clean) === 'hqex' && isChainupOpsMail({ subject: clean, body })
}

// 评分首行末尾带「 · 发件人 X」（收件箱那条线的格式；Nora 转发那条线也用它，aven 11-25「格式要一致」）。
export const withSender = (text, sender) => {
  const [head, ...rest] = text.split('\n')
  return [`${head}${sender ? ` · 发件人 ${sender}` : ''}`, ...rest].join('\n')
}

export const OL_RELEASE_SCORER = Object.freeze({
  score: ({ subject, body, to, cc }) =>
    isOlChainupOps({ subject, body }) ? { ...scoreChainupOps({ subject, body }), kind: 'chainup-ops' } : scoreOlMail({ subject, body, to, cc }),
  render: (result, { sender, subject } = {}) =>
    result.kind === 'chainup-ops' ? withSender(renderChainupOps(result), sender) : renderOlScore(result, { sender, subject }),
})

// 转发卡上看不到收件人 / 抄送：收件那几项不计，按剩下的重算分数和档位，结果带 noRecipients。
export const dropRecipientItems = (result) => {
  if (!result?.items?.some((item) => item.group === '收件')) return result
  const items = result.items.filter((item) => item.group !== '收件')
  const score = items.filter((item) => item.ok).length
  const { tier, label } = tierFor(score, items.length)
  return { ...result, items, score, max: items.length, tier, tierLabel: label, noRecipients: true }
}
