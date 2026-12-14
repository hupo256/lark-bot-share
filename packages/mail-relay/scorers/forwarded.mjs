/**
 * 审批群里 Nora 转发来的邮件的评分器（forwarded.mjs 用）：键 = 类别 id（FORWARDED_MAIL_CLASSES），
 * 值 = { score({ subject, body, from }) → { score, max, tier, tierLabel, items: [{ key, group, label, ok }] }, render(result) → 回在转发卡话题里的一句 }。
 *
 * 一类样本攒满 3 封就定规则（Nora 11-24「帮我收集 3 份就可以开始做样本」；11-20 原来是 10 封）：满了私信 aven，在 lark-bot 仓里定好
 * （评分器放本目录、在这里登记，口径写进 docs/notes/forwarded-mail-scoring.md，范本回放进单测），发布后这类就开始打分。
 * 没登记的类别只记样本、回收集进度。纯函数。
 */
import { renderChainupOps, scoreChainupOps } from './chainup-ops.mjs'
import { ADMIN_OPEN, FILE_EXPORT, PERMISSION, RDP_OPEN, WHITELIST } from './forms.mjs'
import { dropRecipientItems, OL_RELEASE_SCORER, withSender } from './ol-combined.mjs'

// 群里那句和收件箱转发那条同一格式：首行末尾带「 · 发件人 X」（aven 11-25）。ctx.sender 由 handler 从转发卡的发件人取。
const withSenderLine = (scorer) => Object.freeze({ ...scorer, score: scorer.score, render: (result, ctx = {}) => withSender(scorer.render(result), ctx.sender) })

// OL 上线申请（aven 11-25 TR-02824）：和收件箱 ol-release 路由同一个评分器。handler 先去 aven 收件箱按主题找原邮件（带收件人 / 抄送）来打，
// 找不到才用转发卡（卡上没有收件人，收件那几项不计，回话里说一句）。
const OL_FORWARDED = Object.freeze({
  score: (mail) => (mail.to || mail.cc ? OL_RELEASE_SCORER.score(mail) : dropRecipientItems(OL_RELEASE_SCORER.score(mail))),
  render: (result, ctx = {}) => `${OL_RELEASE_SCORER.render(result, ctx)}${result.noRecipients ? '\n（转发卡上看不到收件人 / 抄送，收件那几项没算）' : ''}`,
})

export const FORWARDED_MAIL_SCORERS = Object.freeze({
  'chainup-ops': withSenderLine({ score: scoreChainupOps, render: renderChainupOps }),
  'file-export': withSenderLine(FILE_EXPORT),
  whitelist: withSenderLine(WHITELIST),
  permission: withSenderLine(PERMISSION),
  'rdp-open': withSenderLine(RDP_OPEN),
  'admin-open': withSenderLine(ADMIN_OPEN),
  'ol-release': OL_FORWARDED,
})
