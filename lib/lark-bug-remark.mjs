/**
 * bug 表「备注」怎么追加，「负责RD」怎么增减（aven 11-23 PR-02374 BUG-8382 / 8385）：
 *   · 「要产品定的，将产品拉进来。具体的说明直接写到备注里，后继如果还有更新，直接往后加」；
 *   · 「现在备注里统一写的 需求文档 不要了」：QA 模板预填的「需求文档：<链接>」行，bot 写备注时一并删掉；
 *   · 「不需要 web 改的，将 aven 从责任人里去掉」：设计如此（lib/lark-bug-as-designed）、不归前端（lib/lark-bug-handoff）。
 * 纯函数；读写表在调用方。
 */

const REMARK_MAX = 1500
const DOC_LINE_RE = /^\s*需求文档\s*[:：].*$/

// 备注里的时间按迪拜时间写到分（aven 11-27：「时间精确到分，mm-dd hh:mm」；QA Paula 的评论也都按迪拜时间写，本机也是 +04）。
// 原来 mmdd 用 toISOString 取 UTC 日期，迪拜 00:00–04:00 写的会记成前一天。
export const REMARK_TZ = 'Asia/Dubai'
const STAMP_FMT = new Intl.DateTimeFormat('en-GB', { timeZone: REMARK_TZ, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
export const stamp = (now) => {
  const p = Object.fromEntries(STAMP_FMT.formatToParts(new Date(now)).map((x) => [x.type, x.value]))
  return `${p.month}-${p.day} ${p.hour}:${p.minute}`
}
export const mmdd = (now) => stamp(now).slice(0, 5)
// bot 写的一段备注的开头（aven 11-27 照 Paula 的评论：不带「排查 / 修复 / 复测」标签，正文第一句就是结论）。
export const botHead = (now) => `【${stamp(now)} aven.bot】`

// QA 验退重开的单（lib/lark-bugtable-parse buildBugText 首行「修复：Lark bug 表验退项」）：备注段落标「验退原因」（照 livesite bugpoll 2b）。
export const isQaReturnTask = (task) => /^修复：Lark bug 表验退项/.test(String(task?.text || ''))

// 原有备注去掉「需求文档：…」行后，在后面追加一段。同一段已经写过（结论没变、回执重发）就不重复追加：比对时去掉日期头。
export const appendRemark = ({ previousRemark = '', entry = '' }) => {
  const prev = String(previousRemark || '').split('\n').filter((line) => !DOC_LINE_RE.test(line)).join('\n').trim()
  const next = String(entry || '').trim().slice(0, REMARK_MAX)
  if (!next) return prev
  const body = next.replace(/^【[^】]*】/, '')
  if (body && prev.includes(body)) return prev
  return prev ? `${prev}\n${next}` : next
}

// 负责RD 原值（[{ id, name }]）里去掉我。去掉后一个人都不剩就不动（null）：空着的负责RD 没人认领，比挂着我更糟。
export const assigneesWithoutMe = ({ assignees = [], myOpenId }) => {
  const people = Array.isArray(assignees) ? assignees.filter((p) => p?.id) : []
  if (!myOpenId || !people.some((p) => p.id === myOpenId)) return null
  const rest = people.filter((p) => p.id !== myOpenId)
  return rest.length ? rest.map((p) => ({ id: p.id })) : null
}

// 负责RD 原值加上 add（[{ id }]），已在的不重复；没有新增返回 null（不用写）。
export const assigneesWith = ({ assignees = [], add = [] }) => {
  const people = Array.isArray(assignees) ? assignees.filter((p) => p?.id) : []
  const have = new Set(people.map((p) => p.id))
  const fresh = add.filter((p) => p?.id && !have.has(p.id) && (have.add(p.id), true))
  return fresh.length ? [...people, ...fresh].map((p) => ({ id: p.id })) : null
}
