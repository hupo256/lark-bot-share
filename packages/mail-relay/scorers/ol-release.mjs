/**
 * OL（生产）环境上线申请邮件的规范度打分（aven 11-02：拉 100 封 OL 邮件分析哪些标准 → 打分逻辑落盘、转发审批群时附评分）。
 * 口径与样本分析见 docs/notes/mail-ol-scoring-2026-11-02.md；纯函数，不碰 IO。
 * 16 项 = 主题 3 + 正文 10 + 收件 3，各 1 分；档位 A ≥14 标准 / B 12–13 基本合格 / C 9–11 不完整 / D ≤8 不按模板。
 * Livesite 的 OL 信按 15 项打（11-26 Nora）：不查主题编号、不查抄送 devcto@ / qa@corp.example.com，改查 dev@dev.example.net、devcto@dev.example.net。
 * 补 K 线申请另按补 K 线格式打 9 项（11-04 Nora「补 K 线按往常模板规格来就算 A 档」「ellis 发的直接作为 A 档范本」；规则从收件箱 23 封 OL 补 K 线首封归纳，见文档 §3），档位按同一比例换算。
 */

// 主题里的 OL 环境标记：【OL】【ONLINE】【OL环境 …】【ol】【Online】【OLINE】，合作方IM的「】OL環境-」也算。
// 前面必须是【 / 】/ 空白 / 开头，后面必须是】/ 空白 / - / 结尾，免得 TOOL、OLD 之类误中。
const OL_SUBJECT = /(^|[【】\s])(OL|ONLINE|OLINE)(环境|環境)?(?=[】\s\-]|$)/i
// 标题里任何位置一个合法的 8 位日期（前后不紧挨数字）。
export const hasSubjectDate = (subject) => /(?<!\d)20\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)/.test(String(subject || ''))
// 回复 / 转发类主题前缀：打分前从主题上剥掉。
const REPLY_PREFIX = /^\s*(re|fw|fwd|回复|回覆|答复|转发|轉寄)\s*[:：]/i

// 拿到的正文若是回复，去掉「xxx 于…写道：」之前的回复语，只看被引用的原申请（批量分析时首封偶尔是回复）。
const stripReplyLead = (body) => String(body || '').replace(/^[\s\S]{0,80}?(写道|寫道)[：:]\s*/, '')

const has = (text, re) => re.test(text)

// 上线参与人表：有这一段，并且列了验收人。表头之后到下一个「X、」段落之间，角色（QA / 测试 / 研发 / 开发 / 产品 / 运营，可带「验收 / 支持」）
// 后面紧跟 @负责人就算——11-09 Nora 指出 TR 手续费缓存那封写「研发 @Dustin」「测试 @Ivan」是有责任人的，原来只认「研发验收」这类字面写法判成了缺。
// OPS 只出现在时限列（「OPS 通知更新完成后」），不算验收角色；只有表头没有人照样不给分。
const PEOPLE_SECTION = /上线参与人及职责([\s\S]*?)(?=[一二三四五六七八九十]\s*[、.．]|$)/
const PEOPLE_ROLE = /(QA|测试|研发|开发|产品|运营)\s*(验收|支持)?\s*@\S/
const hasPeopleTable = (body) => {
  const section = body.match(PEOPLE_SECTION)
  return Boolean(section) && (has(body, /QA|研发验收|产品验收|测试验收/) || has(section[1], PEOPLE_ROLE))
}

export const OL_SCORE_ITEMS = [
  // 主题
  // Nora 11-26：「标题上有 OL 都可以算是有写环境，不用精准到写成【ONLINE】或【OL】」——和转发时认 OL 邮件同一条判定（hasOlSubject）；
  // 「8 位日期不一定留在结尾，标题里有日期就可以」——任何位置一个合法的 8 位日期（9 位的【202601113】仍不算）。
  { key: 'subjectEnv', group: '主题', label: '标题写明 OL / ONLINE 环境', test: ({ subject }) => hasOlSubject(subject) },
  { key: 'subjectDate', group: '主题', label: '标题带 8 位日期 YYYYMMDD', test: ({ subject }) => hasSubjectDate(subject) },
  { key: 'subjectTicket', group: '主题', label: '带需求 / Bug 编号（PR / XBUG / BUG / TR）', test: ({ subject }) => /(PR|XBUG|BUG|TR)-?\d{3,}/.test(subject) },
  // 正文（9 段模板）
  { key: 'bodyEnv', group: '正文', label: '一、环境', test: ({ body }) => has(body, /[一1][、.．]\s*环境|环\s*境[：:]/) },
  { key: 'bodyContent', group: '正文', label: '更新内容（含开发者）', test: ({ body }) => has(body, /更新内容|新增内容/) && has(body, /开发者?|開發/) },
  { key: 'bodyPeople', group: '正文', label: '上线参与人及职责（QA / 研发 / 产品验收人）', test: ({ body }) => hasPeopleTable(body) },
  { key: 'bodyOnline', group: '正文', label: '验收人「已确认在线」+ 验收时限', test: ({ body }) => has(body, /已确认在线/) && has(body, /验收结论时限|60 ?分钟/) },
  { key: 'bodyVersion', group: '正文', label: '发布版本 PROD-TAG', test: ({ body }) => has(body, /PROD-[0-9a-f]{8,}/) },
  { key: 'bodySteps', group: '正文', label: '操作步骤 / 服务更新', test: ({ body }) => has(body, /操作步骤|服务更新|更新操作|执行|sql|配置更新|sync/i) },
  { key: 'bodyRollback', group: '正文', label: '回滚方式 / 可回滚版本', test: ({ body }) => has(body, /回滚|回退|可回滚版本/) },
  { key: 'bodyChecklist', group: '正文', label: '线上验收 Checklist', test: ({ body }) => has(body, /线上验收|Checklist/i) },
  { key: 'bodyNotes', group: '正文', label: '注意事项', test: ({ body }) => has(body, /注意事项/) },
  { key: 'bodyAttach', group: '正文', label: '附件清单', test: ({ body }) => has(body, /附件清单/) },
  // 收件
  { key: 'toSysops', group: '收件', label: '收件人是 sysops@ops.example.com', test: ({ to }) => to.includes('sysops@ops.example.com') },
  { key: 'ccCto', group: '收件', label: '抄送 devcto', test: ({ all }) => all.some((address) => address.startsWith('devcto@')) },
  { key: 'ccQa', group: '收件', label: '抄送 qa@corp.example.com', test: ({ all }) => all.includes('qa@corp.example.com') },
]

// 补 K 线申请的往常格式（11-04 从收件箱 23 封 OL 补 K 线首封归纳：ellis 合约直接命令版 10、合约批处理脚本版 7、现货 3，Scott 3）：
// 主题带「(数据源 …)」；正文 执行位置 → 编号执行步骤 → 执行说明（耗时 / 成功判据）。合约在服务器上跑 git 仓库里的 kline-migrate
// （服务器名称 + 仓库 + 分支 / tag），现货在 Spot-kline-online 的 terminal 里跑，没有服务器 / 仓库，两种都算写清执行位置。
// 正文不单列「执行环境」：主题已有环境标签，正文是否再写一遍 23 封不统一。不要求需求号、9 段上线模板、PROD-TAG。
// Nora 指定 ellis / Scott 的补 K 线为 A 档范本：23 封全部 ≥8/9（只贴 curl 的现货缺执行说明、4 月 Scott 日期写成 2026-04-13，各缺 1 项仍 A）。
const sharedItem = (key) => OL_SCORE_ITEMS.find((item) => item.key === key)
export const KLINE_SCORE_ITEMS = [
  sharedItem('subjectEnv'),
  sharedItem('subjectDate'),
  { key: 'klineSource', group: '主题', label: '写明数据源（数据源 …）', test: ({ subject }) => /数据源/.test(subject) },
  { key: 'klineTarget', group: '正文', label: '执行位置（服务器 + git 仓库 / 分支 tag，或服务 terminal）', test: ({ body }) => (has(body, /服务器(名称)?[：:]/) && has(body, /仓库|分支|tag[：:]/i)) || has(body, /terminal|容器|pod/i) },
  { key: 'klineSteps', group: '正文', label: '执行步骤（命令）', test: ({ body }) => has(body, /执行操作|操作步骤|执行步骤|执行如下|操作如下/) || has(body, /(^|\s)1[.．、]\s*\S[\s\S]*?(nohup|curl|\.\/|chmod)/) },
  { key: 'klineNotes', group: '正文', label: '执行说明（耗时 / 成功判据）', test: ({ body }) => has(body, /耗时|执行成功|确认.{0,8}(成功|完成|执行完)|成功判断|exit_code=0|SUMMARY/) },
  sharedItem('toSysops'),
  sharedItem('ccCto'),
  sharedItem('ccQa'),
]

// Livesite 的 OL 上线信（11-26 Nora 在审批群 TR 那张卡的话题里定了三条）：
//   · 不查抄送 devcto@ / qa@corp.example.com（「livesite 不需要检验这个」）；
//   · 改查收件 / 抄送里有 dev@dev.example.net 和 devcto@dev.example.net（「livesite 要抄送 dev@dev.example.net 跟 devcto@dev.example.net」）；
//   · 主题不查需求 / Bug 编号（「livesite 的更新内容较多，会多工单一起上线，所以标题不需要含有指定工单号」）。
// 其余照旧，共 15 项；档位按同一比例换算：A ≥14 / B 12–13 / C 9–11 / D ≤8。
const LIVESITE_SKIPPED = new Set(['subjectTicket', 'ccCto', 'ccQa'])
export const LIVESITE_SCORE_ITEMS = [
  ...OL_SCORE_ITEMS.filter((item) => !LIVESITE_SKIPPED.has(item.key)),
  { key: 'ccHqeaDev', group: '收件', label: '抄送 dev@dev.example.net', test: ({ all }) => all.includes('dev@dev.example.net') },
  { key: 'ccHqeaDevcto', group: '收件', label: '抄送 devcto@dev.example.net', test: ({ all }) => all.includes('devcto@dev.example.net') },
]
const KIND_ITEMS = { kline: KLINE_SCORE_ITEMS, livesite: LIVESITE_SCORE_ITEMS }

// 档位按得分比例：16 项时正好是 A ≥14 / B 12–13 / C 9–11 / D ≤8；9 项补 K 线是 A ≥8 / B 7 / C 6 / D ≤5。
const TIERS = [
  { ratio: 14 / 16, tier: 'A', label: '标准' },
  { ratio: 12 / 16, tier: 'B', label: '基本合格' },
  { ratio: 9 / 16, tier: 'C', label: '不完整' },
  { ratio: 0, tier: 'D', label: '不按模板' },
]
const tierFor = (score, max) => TIERS.find(({ ratio }) => score >= Math.ceil(ratio * max - 1e-9))

// 邮件类别：hqex 上线模板适用；kline（补 K 线）有自己的格式与打分项；ops（撮合重启）、livesite、partnerim 自成一套，模板只作参考。
export const classifyOlKind = (subject) => {
  if (/Livesite/i.test(subject)) return 'livesite'
  if (/合作方IM/.test(subject)) return 'partnerim'
  if (/补.{0,6}K\s*线/i.test(subject)) return 'kline' // 「补K线」「修补所有币对K线」
  if (/撮合\s*重启/i.test(subject)) return 'ops'
  return 'hqex'
}

const KIND_NOTES = {
  kline: '补 K 线申请，按补 K 线格式打分（数据源 / 执行位置 / 执行步骤 / 执行说明），不套 9 段上线模板',
  ops: '运维操作单（撮合重启），9 段上线模板不完全适用，重点看操作步骤和回滚',
  livesite: 'Livesite 直播站申请：主题不查编号，抄送查 dev@dev.example.net、devcto@dev.example.net',
  partnerim: '合作方IM自有格式（发 Vernon 审批），不走 HQEX 9 段模板',
}

const addresses = (list) => (Array.isArray(list) ? list : []).map((item) => String(item?.mail_address || '').toLowerCase()).filter(Boolean)

// 主题是否带 OL 环境标记（转发路由 ol-release 预设用它认邮件；是不是首封由路由的 firstOnly 判）。
export const hasOlSubject = (subject) => OL_SUBJECT.test(String(subject || ''))

// 高风险操作却没写回滚：SQL / redis / 重启 / 删数据。打分之外单列提醒。
const RISKY_OPS = /\b(insert|update|delete|truncate|drop|alter)\b|\bsql\b|redis|重启|删除|raft/i

export const scoreOlMail = ({ subject, body, to, cc } = {}) => {
  const cleanSubject = String(subject || '').replace(REPLY_PREFIX, '').trim()
  const toList = addresses(to)
  const ctx = { subject: cleanSubject, body: stripReplyLead(body), to: toList, all: [...toList, ...addresses(cc)] }
  const kind = classifyOlKind(cleanSubject)
  const template = KIND_ITEMS[kind] || OL_SCORE_ITEMS
  const items = template.map(({ key, group, label, test }) => ({ key, group, label, ok: Boolean(test(ctx)) }))
  const score = items.filter((item) => item.ok).length
  const { tier, label } = tierFor(score, items.length)
  const rollbackOk = has(ctx.body, /回滚|回退|可回滚版本/)
  return {
    score,
    max: items.length,
    tier,
    tierLabel: label,
    kind,
    kindNote: KIND_NOTES[kind] || null,
    riskNoRollback: !rollbackOk && RISKY_OPS.test(ctx.body),
    items,
  }
}

// 主题结尾的日期标签写成了什么（9 位 / 带横线 / 占位符），评分说明里直接点出来。
const subjectDateHint = (subject) => {
  const tags = String(subject || '').match(/【[^】]*】/g) || []
  const tail = tags.reverse().find((tag) => /\d{4,}|日期/.test(tag))
  return tail ? `（现在写的是${tail}）` : '（没写日期）'
}

// 群里那条评分说明（Markdown，bot 回在邮件卡片下）：总分 + 档位，下面只列不符合的项目、按「主题 / 正文 / 收件」分组。
// 11-09 Aven：「只需要显示不符合的项目，不需要解释评分」——满分的组、类别说明、评分口径都不再回；全符合只回一句。
export const renderOlScore = (result, { sender, subject } = {}) => {
  const lines = [`**OL 上线申请规范度：${result.score}/${result.max}（${result.tier} 档 · ${result.tierLabel}）**${sender ? ` · 发件人 ${sender}` : ''}`]
  if (result.riskNoRollback) lines.push('⚠️ 含 SQL / redis / 重启 / 删数据类操作，但没写回滚方式')
  for (const group of ['主题', '正文', '收件']) {
    const missing = result.items.filter((item) => item.group === group && !item.ok).map((item) => (item.key === 'subjectDate' ? `${item.label}${subjectDateHint(subject)}` : item.label))
    if (missing.length) lines.push(`- ${group}缺：${missing.join('；')}`)
  }
  if (lines.length === 1) lines.push('全部符合')
  return lines.join('\n')
}
