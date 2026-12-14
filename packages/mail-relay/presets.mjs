/**
 * 邮件转发的预设与评分器注册表（aven 11-02：审批邮件不止 OL 上线，还有加白名单等，要封装好方便配置）。
 *
 * 预设 = 一类审批邮件的默认「怎么认 + 怎么评」：{ label, match, scorer }。路由（config.mailRelay.routes[]）写 preset 就继承这些默认，
 * 自己写的字段覆盖预设。新增一类审批：
 *   · 只转发、不评分：配置里加一条路由，写 label + match（主题正则等），不用改代码；
 *   · 要评分：在这里加一个评分器 { score(mail) → result, render(result, ctx) → markdown }，再加一个预设引用它。
 * 评分器结果约定：{ score, max, tier, tierLabel, items: [{ key, group, label, ok }], ... }，render 出群里那条说明。
 */

import { classifyForwardedMail, OTHER_CLASS } from './forwarded.mjs'
import { FORWARDED_MAIL_SCORERS } from './scorers/forwarded.mjs'
import { cleanSubject, isOlChainupOps, OL_RELEASE_SCORER } from './scorers/ol-combined.mjs'
import { hasOlSubject } from './scorers/ol-release.mjs'

export { isOlChainupOps }

export const MAIL_SCORERS = {
  // OL（生产）上线申请规范度：主题 3 + 9 段正文 10 + 收件 3，口径见 docs/notes/mail-ol-scoring-2026-11-02.md；
  // 其中的 CHAINUP 操作申请按 scorers/chainup-ops.mjs 打（结果带 kind: 'chainup-ops'）。和 Nora 转发的「OL 上线申请」同一份（scorers/ol-combined.mjs）。
  'ol-release': OL_RELEASE_SCORER,
}

// 收件箱转进群的权限 / 开通 / 白名单申请（access 路由，aven 11-24 缺口 2）：和 Nora 转发的同一套类别与评分器（forwarded.mjs），
// 同一类邮件两条线分数一致。认得出、该类有评分器就打分；认不出或还没评分器，照旧只转、带类别名和发件人。这条线不计入样本（样本只收 Nora 转的）。
const classScore = ({ subject, body }) => {
  const cls = classifyForwardedMail({ subject: cleanSubject(subject), body })
  const scorer = FORWARDED_MAIL_SCORERS[cls.id]
  if (!scorer) return { kind: cls.id, clsLabel: cls.id === OTHER_CLASS.id ? null : cls.label, scored: false }
  return { ...scorer.score({ subject, body }), kind: cls.id, clsLabel: cls.label, scored: true }
}
const renderClassScore = (result, { sender, label }) => {
  const by = sender ? ` · 发件人 ${sender}` : ''
  if (!result?.scored) return `**${result?.clsLabel || label}**${by}`
  const [head, ...rest] = FORWARDED_MAIL_SCORERS[result.kind].render(result).split('\n')
  return [`${head}${by}`, ...rest].join('\n')
}
MAIL_SCORERS['forwarded-classes'] = { score: classScore, render: renderClassScore }

export const MAIL_PRESETS = {
  'ol-release': {
    label: 'OL 上线申请',
    // 主题 OL 标记的判定比普通正则严（前后边界），所以用函数；配置里写的 match.subject 会和它「且」起来。
    match: { subjectTest: hasOlSubject },
    scorer: 'ol-release',
  },
}

export const getScorer = (id) => (id ? MAIL_SCORERS[id] || null : null)
