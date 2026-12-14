/**
 * CHAINUP 线上操作申请的规范度打分（11-23 从 Nora 转进审批群的 10 封归纳，口径见 docs/notes/forwarded-mail-scoring.md「CHAINUP 线上操作申请」）。
 * 两处用：审批群里 Nora 转发的这类邮件卡（forwarded.mjs），和收件箱转进群的 OL 邮件里认出是操作申请、不是发版的（presets.mjs 的 ol-release）。
 * aven 11-24：同一封「修改币对精度」，按 OL 发版模板打 3/16 D、按这套打 8/8 A，群里出现两个相反的分数——操作申请只按这套打。
 * 纯函数，不碰 IO。
 */
import { hasOlSubject, hasSubjectDate } from './ol-release.mjs'


// 档位按得分比例，和 OL 上线申请评分同一套（ol-release.mjs）：8 项时 A ≥7 / B 6 / C 5 / D ≤4。
const TIERS = [
  { ratio: 14 / 16, tier: 'A', label: '标准' },
  { ratio: 12 / 16, tier: 'B', label: '基本合格' },
  { ratio: 9 / 16, tier: 'C', label: '不完整' },
  { ratio: 0, tier: 'D', label: '不按模板' },
]
export const tierFor = (score, max) => TIERS.find(({ ratio }) => score >= Math.ceil(ratio * max - 1e-9))

// 邮件地址（落款 Email: …、邮件组退订尾注 qa+unsubscribe@…）里带域名，不算「写了操作对象」，打分前去掉。
const stripAddresses = (body) => String(body || '').replace(/\S+@\S+/g, ' ')

// ── CHAINUP 线上操作申请（chainup-ops）───────────────────
// 11-23 从 Nora 转发的 10 封归纳（口径见 docs/notes/forwarded-mail-scoring.md「CHAINUP 线上操作申请」）：
// 主题【HQEX】【CHAINUP】【环境】标题【YYYYMMDD】；正文 Hi OPS → 需要领导审批 → 原因 → 在哪（节点 / 服务器 / 域名 / IP / 路径）→ 做什么。
const BRACKET_TAG = (inner) => new RegExp(`[【[]\\s*(?:${inner})\\s*[】\\]]`, 'i')
const CHAINUP_SUBJECT_ENV = BRACKET_TAG('(?:ONLINE|OLINE|OL|DEV|TEST|PRE)\\s*(?:环境|環境)?')
// 4、5 两封日期写成【202601113】（9 位且年月不对）：hasSubjectDate 不认，仍扣分
const CHAINUP_ADDRESSEE = /\b(OPS|DBA|IT|SRE)\b|运维/i
const CHAINUP_REASON = /原因|因为|由于|现因|出于|为了|目的|避免|需求|更新内容|调整|提升/
// 操作对象要具体到一个能找到的东西：撮合节点号、server=、URL、IP、域名、路径、多段连字符的服务 / 主机名、E_XXX 交易对。
const CHAINUP_TARGET = new RegExp([
  /(节点|撮合)\s*\d+/.source,
  /server\s*=\s*\w/.source,
  /https?:\/\//.source,
  /\b\d{1,3}(\.\d{1,3}){3}\b/.source,
  /\b[\w-]+\.(com|cc|info|org|net|io)\b/.source,
  /(^|[\s"'“（(：:])\/[\w.-]+/.source,
  /\b[a-z][a-z0-9]*(-[a-z0-9]+){2,}\b/.source,
  /\bE_[A-Z0-9]{3,}\b/.source,
].join('|'), 'i')
const CHAINUP_ACTION = /删除|清理|重启|设置|修改|改成|扩容|扩充|新增|加白|白名单|搭建|开通|配置|重置|打包|部署|更新|升级|执行|安装|迁移|下线|关闭|开启/

export const CHAINUP_OPS_ITEMS = Object.freeze([
  { key: 'subjectPrefix', group: '主题', label: '前缀【HQEX】【CHAINUP】', test: ({ subject }) => BRACKET_TAG('HQEX').test(subject) && BRACKET_TAG('CHAINUP').test(subject) },
  // Nora 11-26：标题有 OL 就算写了环境、8 位日期不必在结尾（同 ol-release.mjs）
  { key: 'subjectEnv', group: '主题', label: '标题写明环境（OL / ONLINE / DEV / TEST / PRE）', test: ({ subject }) => CHAINUP_SUBJECT_ENV.test(subject) || hasOlSubject(subject) },
  { key: 'subjectDate', group: '主题', label: '标题带 8 位日期 YYYYMMDD', test: ({ subject }) => hasSubjectDate(subject) },
  { key: 'bodyAddressee', group: '正文', label: '写明找谁执行（OPS / DBA / IT）', test: ({ body }) => CHAINUP_ADDRESSEE.test(body) },
  { key: 'bodyApproval', group: '正文', label: '写明需要领导审批', test: ({ body }) => /审批/.test(body) },
  { key: 'bodyReason', group: '正文', label: '写明原因 / 背景（上线类写更新内容）', test: ({ body }) => CHAINUP_REASON.test(body) },
  { key: 'bodyTarget', group: '正文', label: '写明操作对象（节点 / 服务器 / 域名 / IP / 路径 / 交易对）', test: ({ body }) => CHAINUP_TARGET.test(body) },
  { key: 'bodyAction', group: '正文', label: '写明具体操作（删什么 / 重启 / 改成多少 / 加白…）', test: ({ body }) => CHAINUP_ACTION.test(body) },
])

// 主题结尾的日期标签写成了什么，评分里直接点出来（同 OL 评分的 subjectDateHint）。
const subjectDateHint = (subject) => {
  const tail = (String(subject || '').match(/【[^】]*】/g) || []).reverse().find((tag) => /\d{4,}|日期/.test(tag))
  return tail ? `（现在写的是${tail}）` : '（没写日期）'
}

export const scoreChainupOps = ({ subject, body } = {}) => {
  const ctx = { subject: String(subject || '').trim(), body: stripAddresses(body) }
  const items = CHAINUP_OPS_ITEMS.map(({ key, group, label, test }) => {
    const ok = Boolean(test(ctx))
    return { key, group, label: !ok && key === 'subjectDate' ? `${label}${subjectDateHint(ctx.subject)}` : label, ok }
  })
  const score = items.filter((item) => item.ok).length
  const { tier, label } = tierFor(score, items.length)
  return { score, max: items.length, tier, tierLabel: label, items }
}

// 群里那句（同 OL 评分：总分 + 档位，只列不符合的、按主题 / 正文分组；全符合只回一句）。
export const renderChainupOps = (result) => {
  const lines = [`**CHAINUP 线上操作申请规范度：${result.score}/${result.max}（${result.tier} 档 · ${result.tierLabel}）**`]
  for (const group of ['主题', '正文']) {
    const missing = result.items.filter((item) => item.group === group && !item.ok).map((item) => item.label)
    if (missing.length) lines.push(`- ${group}缺：${missing.join('；')}`)
  }
  if (lines.length === 1) lines.push('全部符合')
  return lines.join('\n')
}

// 是不是操作申请（不是发版）：主题带【CHAINUP】，正文既没有「上线参与人及职责」表、也没有 PROD-TAG。
// 11-24 用 11 月收件箱 132 封 OL CHAINUP 首封核过：发版申请都有参与人表或 PROD-TAG（没按模板写的 TR-02794 做市需求也带 PROD-TAG，仍按发版评）；
// 两样都没有的是修改币对精度、服务器回收、撮合数据清理、OceanBase 搭建这类操作申请。补 K 线另有格式，调用方先分出去。
export const isChainupOpsMail = ({ subject, body } = {}) =>
  BRACKET_TAG('CHAINUP').test(String(subject || '')) && !/上线参与人/.test(String(body || '')) && !/PROD-[0-9a-f]{8,}/i.test(String(body || ''))
