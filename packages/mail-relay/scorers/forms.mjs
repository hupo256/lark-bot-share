/**
 * 审批群里 Nora 转发的表单类申请的规范度打分（11-24 Nora「帮我收集 3 份就可以开始做样本」：一类满 3 封就定规则开评分）。
 * 每类的必备项从那一类的样本归纳，口径见 docs/notes/forwarded-mail-scoring.md 对应一节，范本回放进 __tests__/mail-relay-forwarded.test.mjs。
 * 只按「这类样本大多数都写了」的项扣分，模板里有但几乎没人填的（加白的「目的端口 / 协议」、主题日期）不计分。
 * 纯函数，不碰 IO。档位和 CHAINUP / OL 同一比例（tierFor）。
 */
import { tierFor } from './chainup-ops.mjs'

const escapeRe = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const FIELD_END = /烦请|请领导|请协助|请审批|审批通过/
const PLACEHOLDER = /^(x+|部门名称|部门|待填|无|—+|-+|\.+)$/i

// 主题里的方括号标签（全角【】、半角 []、全角［］都认）。
export const subjectTags = (subject) => [...String(subject || '').matchAll(/[【[［]\s*([^】\]］]*?)\s*[】\]］]/g)].map((match) => match[1].trim())

// 正文里「标签：值」的值：到下一个已知标签或「烦请 / 请领导审批」为止，去掉【】、空白并成一个（多个 IP 之间的空格要留着）。没有这个标签返回 null。
export const fieldValue = (body, label, labels = []) => {
  const text = String(body || '')
  const match = new RegExp(`${escapeRe(label)}\\s*[：:]`).exec(text)
  if (!match) return null
  const rest = text.slice(match.index + match[0].length)
  let cut = rest.length
  for (const other of labels) {
    if (other === label) continue
    const next = new RegExp(`${escapeRe(other)}\\s*[：:]`).exec(rest)
    if (next && next.index < cut) cut = next.index
  }
  const end = FIELD_END.exec(rest)
  if (end && end.index < cut) cut = end.index
  return rest.slice(0, cut).replace(/[【】[\]]/g, ' ').replace(/\s+/g, ' ').trim()
}
const filled = (value) => Boolean(value) && !PLACEHOLDER.test(value)
const hasField = (label, labels) => ({ body }) => filled(fieldValue(body, label, labels))
// 开头那句写了具体原因（「因本地开发、Bug 修复需要」「因協助複查產品字段业务需要」），不是套话「因工作需要 / 因业务需要」。
const specificReason = (body) => /因(?!工作|业务|项目日常|\s*HQEX\s*项目工作)([^，,。]{2,40}?)需要/.test(String(body || ''))
// 主题前缀 [HQEX][第二个标签][部门]：第一个是 HQEX、第二个按类别、第三个是填了的部门（不是「部门 / 部门名称」占位）。
const prefixWithDept = (second) => ({ subject }) => {
  const tags = subjectTags(subject)
  return /^HQEX$/i.test(tags[0] || '') && (!second || second.test(tags[1] || '')) && filled(tags[2])
}

// 主题里写明的部门标签（11-27 Nora：Marlow「[HQEX][阿里云RDP][公共][前端]加白申请」的 [前端] 就是部门）：第三个标签起，
// 去掉占位、日期、环境 / 范围（公共、公共环境、ONLINE…）和来源 / 系统名（阿里云RDP、市值后台、OA…），剩下的第一个。
const NOT_DEPT_TAG = /^(公共|.*环境|ONLINE|OL|PRE|DEV|TEST|UAT|CHAINUP|HQEX|OA|.*RDP|云电脑|.*后台|OpenVPN|WARP)$/i
const DATE_TAG = /^[\d\s\-/.年月日]+$/
export const subjectDept = (subject) => subjectTags(subject).slice(2).find((tag) => filled(tag) && !DATE_TAG.test(tag) && !NOT_DEPT_TAG.test(tag)) || null

const makeScorer = ({ label, items }) => {
  const score = ({ subject, body } = {}) => {
    const ctx = { subject: String(subject || '').trim(), body: String(body || '') }
    const results = items.map(({ key, group, label: itemLabel, test }) => ({ key, group, label: itemLabel, ok: Boolean(test(ctx)) }))
    const total = results.filter((item) => item.ok).length
    const { tier, label: tierLabel } = tierFor(total, results.length)
    return { score: total, max: results.length, tier, tierLabel, items: results }
  }
  const render = (result) => {
    const lines = [`**${label}规范度：${result.score}/${result.max}（${result.tier} 档 · ${result.tierLabel}）**`]
    for (const group of ['主题', '正文']) {
      const missing = result.items.filter((item) => item.group === group && !item.ok).map((item) => item.label)
      if (missing.length) lines.push(`- ${group}缺：${missing.join('；')}`)
    }
    if (lines.length === 1) lines.push('全部符合')
    return lines.join('\n')
  }
  return Object.freeze({ score, render, items: Object.freeze(items.map(({ key }) => key)) })
}

// ── 云电脑文件导出申请（file-export）· 11-24 从 10 封归纳 ─────────
// 模板：主题 [HQEX][云电脑][部门]文件导出申请；正文 申请人 / 所属部门 / 云电脑名称 / 文件名称 / 文件用途及导出原因 / 接收人或目标位置 → 烦请领导审批。
// clive.a 的写法没有「文件用途及导出原因：」标签、原因写在开头那句、「接收方式」代替接收人——都算写了。
const EXPORT_LABELS = ['申请人', '所属部门', '云电脑名称', '文件名称', '文件用途及导出原因', '接收人或目标位置', '接收方式']
export const FILE_EXPORT = makeScorer({
  label: '云电脑文件导出申请',
  items: [
    { key: 'subjectPrefix', group: '主题', label: '前缀 [HQEX][云电脑][部门]（部门要填，不是「部门名称」）', test: prefixWithDept(/云电脑/) },
    { key: 'subjectName', group: '主题', label: '申请名「文件导出申请」', test: ({ subject }) => /文件导出申请/.test(subject) },
    { key: 'applicant', group: '正文', label: '申请人', test: hasField('申请人', EXPORT_LABELS) },
    { key: 'dept', group: '正文', label: '所属部门', test: hasField('所属部门', EXPORT_LABELS) },
    { key: 'pc', group: '正文', label: '云电脑名称', test: hasField('云电脑名称', EXPORT_LABELS) },
    { key: 'file', group: '正文', label: '文件名称', test: hasField('文件名称', EXPORT_LABELS) },
    { key: 'reason', group: '正文', label: '文件用途及导出原因', test: ({ body }) => filled(fieldValue(body, '文件用途及导出原因', EXPORT_LABELS)) || specificReason(body) },
    { key: 'receiver', group: '正文', label: '接收人或目标位置', test: ({ body }) => filled(fieldValue(body, '接收人或目标位置', EXPORT_LABELS)) || filled(fieldValue(body, '接收方式', EXPORT_LABELS)) },
    { key: 'approval', group: '正文', label: '请领导审批', test: ({ body }) => /审批/.test(body) },
  ],
})

// ── 加白申请（whitelist）· 11-24 从 8 封归纳 ─────────────────
// 模板：主题 [HQEX][阿里云RDP / 市值后台…][部门]加白申请(-日期)；正文 【部门】申请为 X 放行以下目的地址：RDP 地址（源 IP）/ 目的地址（IP/域名）/
// 目的端口/协议 / 环境及用途 → 请领导审批。端口只有 2 封写、主题日期 5/8，不计分；用途 4/8 写在「环境及用途」，Sylvia 写在开头那句，都算。
// 哪个部门：正文「【部门】申请为」或主题里填了部门标签都算（11-27 Nora：Marlow 那封正文没这句、主题带 [前端]，原来扣了分）。
const WHITELIST_LABELS = ['RDP 地址', 'OpenVPN/WARP', '目的地址（IP/域名）', '目的端口/协议', '环境及用途', '加白时间']
const IP = /\b\d{1,3}(\.\d{1,3}){3}\b/
const HOST = /https?:\/\/|\b[\w-]+(\.[\w-]+)*\.(com|cc|net|info|io|org|co|cn)\b/i
export const WHITELIST = makeScorer({
  label: '加白申请',
  items: [
    { key: 'subjectPrefix', group: '主题', label: '前缀 [HQEX][来源][部门]', test: prefixWithDept(null) },
    { key: 'subjectName', group: '主题', label: '申请名「加白申请」', test: ({ subject }) => /加白申请/.test(subject) },
    { key: 'dept', group: '正文', label: '哪个部门申请（「【部门】申请为…」，或主题里的 [部门] 标签）', test: ({ subject, body }) => /[^\s，,：:]\s*申请为/.test(body) || Boolean(subjectDept(subject)) },
    { key: 'source', group: '正文', label: '源地址（RDP / OpenVPN / WARP 的 IP）', test: ({ body }) => /(RDP\s*地址|OpenVPN|WARP)[\s\S]{0,24}?\d{1,3}(\.\d{1,3}){3}/i.test(body) },
    { key: 'dest', group: '正文', label: '目的地址（IP / 域名）', test: ({ body }) => { const value = fieldValue(body, '目的地址（IP/域名）', WHITELIST_LABELS) ?? fieldValue(body, '目的地址', WHITELIST_LABELS); return Boolean(value) && (IP.test(value) || HOST.test(value)) } },
    { key: 'purpose', group: '正文', label: '环境及用途（为什么要放行）', test: ({ body }) => filled(fieldValue(body, '环境及用途', WHITELIST_LABELS)) || specificReason(body) },
    { key: 'approval', group: '正文', label: '请领导审批', test: ({ body }) => /审批/.test(body) },
  ],
})

// ── 权限申请（permission）· 11-24 从 6 封归纳 ────────────────
// 模板：主题 [HQEX][阿里云RDP][部门]权限申请-日期；正文 HQEX 项目 X 组 现申请开放以下功能：剪贴板 / 防截图……用于…… → 业务部门已评估风险 → 请协助审批。
// 「[部门]」「xx 组」是没改的占位；Dean 11-10 那封是早期写法（没写组、没写用途）。
export const PERMISSION = makeScorer({
  label: '权限申请',
  items: [
    { key: 'subjectPrefix', group: '主题', label: '前缀 [HQEX][阿里云RDP][部门]（部门要填，不是「部门」）', test: prefixWithDept(null) },
    { key: 'subjectName', group: '主题', label: '申请名「权限申请」', test: ({ subject }) => /权限申请/.test(subject) },
    { key: 'group', group: '正文', label: '哪个组申请（「HQEX 项目 X 组」，不是 xx）', test: ({ body }) => { const match = /HQEX\s*项目\s*(\S+?)\s*组/.exec(body); return Boolean(match) && filled(match[1]) } },
    { key: 'items', group: '正文', label: '要开放的软件 / 功能', test: ({ body }) => /剪贴|截图|软件\s*[：:]|功能\s*[：:]/.test(body) },
    { key: 'purpose', group: '正文', label: '每项的用途（用于 / 以便…）', test: ({ body }) => /用于|以便|用来/.test(body) },
    { key: 'risk', group: '正文', label: '业务部门已评估风险', test: ({ body }) => /评估/.test(body) && /风险/.test(body) },
    { key: 'approval', group: '正文', label: '请协助审批', test: ({ body }) => /审批/.test(body) },
  ],
})

// ── 账号开通申请：RDP 开通（rdp-open）、后台系统开通（admin-open）· 11-24 从 3 + 3 封归纳 ─────
// 两类同一张表：「现申请为以下人员开通 X：项目 / 申请人 / 所属部门 / 所在地 / 使用邮箱 / 使用环境 / 申请原因及用途 / 预计使用期限 → 烦请领导审批」。
const OPEN_LABELS = ['项目', '申请人', '所属部门', '所在地', '使用邮箱', '使用环境', '申请原因及用途', '预计使用期限', '异动组别', '手机号', '申请的权限列表是']
const openScorer = (label) => makeScorer({
  label,
  items: [
    { key: 'subject', group: '主题', label: '[HQEX] …开通申请', test: ({ subject }) => /^HQEX$/i.test(subjectTags(subject)[0] || '') && /开通申请/.test(subject) },
    { key: 'project', group: '正文', label: '项目', test: hasField('项目', OPEN_LABELS) },
    { key: 'applicant', group: '正文', label: '申请人', test: hasField('申请人', OPEN_LABELS) },
    { key: 'dept', group: '正文', label: '所属部门', test: hasField('所属部门', OPEN_LABELS) },
    { key: 'location', group: '正文', label: '所在地', test: hasField('所在地', OPEN_LABELS) },
    { key: 'email', group: '正文', label: '使用邮箱', test: ({ body }) => /@/.test(fieldValue(body, '使用邮箱', OPEN_LABELS) || '') },
    { key: 'env', group: '正文', label: '使用环境', test: hasField('使用环境', OPEN_LABELS) },
    { key: 'reason', group: '正文', label: '申请原因及用途', test: hasField('申请原因及用途', OPEN_LABELS) },
    { key: 'period', group: '正文', label: '预计使用期限', test: hasField('预计使用期限', OPEN_LABELS) },
    { key: 'approval', group: '正文', label: '请领导审批', test: ({ body }) => /审批/.test(body) },
  ],
})
export const RDP_OPEN = openScorer('RDP 开通申请')
export const ADMIN_OPEN = openScorer('后台系统开通申请')
