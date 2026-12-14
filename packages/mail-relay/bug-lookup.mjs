/**
 * 邮件里提到的单号回到对话上（Nora 11-26「能不能邮件提到的 bug 单号或是工单号，让助手把那一个工单号回到对话上」，例：二、更新內容 bug-5263 bug-5363）。
 *
 * 认号只凭固定格式（只看正文，不看主题——aven 11-26：OL 申请主题几乎都带 PR 号，看主题每张卡都多一条；前面紧挨字母的不算），三种号各查一张表（aven 11-26 给的表，表的 token 写在下面 SOURCES）：
 *   · bug-数字        →「Hi/Fa/K项目bug统计表」按 Bug编号
 *   · XBUG-数字       →「线上问题统计总表」按 问题编号
 *   · PR- / TR- / PM- →「Acme项目管理」按 项目ID（PR / TR 补成 5 位：PR-2730 也查 PR-02730）；那里没有的再查同一个 base 的「HQEX 需求表」按 需求ID
 *     （11-27 群里给的表：还没立项的需求只在需求表，TR-02798 / PR-02836 项目管理表查不到）
 * 一种号可以有几张表（alsoIn，按顺序）：前一张没找到的号才查下一张；哪张都没找到、中间有一张查失败，就写「没查到（查表出错）」不说没有。
 * 在同一张卡下面另回一条：每个号一行「编号 标题｜状态｜负责人」带记录链接；表里没有的写「表里没找到」；查某张表失败那几个号写「没查到（查表出错）」。没认出号就不回。
 * 读表用邮箱主人（aven）的 user 身份：令牌要有 base:record:read（engine.mjs relayUserScopes，开了本功能才申请）。
 *
 * 配置 mailRelay.bugLookup：{ enabled }。
 */
import { larkCallFailed, replyMarkdown } from './lark.mjs'

const MAX_REFS = 20
const HOST = 'https://your-tenant.sg.larksuite.com'

// 字段值 → 一段文字（单选 / 多选 / 人员 / 查找引用都是数组或对象）。
const textOf = (value) => {
  if (value == null) return ''
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join('、')
  if (typeof value === 'object') return value.name || value.text || value.value || ''
  return String(value)
}
// 标题只取第一行、最多 60 字：表里有人把整段描述写进标题（11-26 Bug-5362 多行带链接，回复被撑乱）。
const firstLine = (text, max = 60) => {
  const line = String(text || '').split('\n').map((part) => part.trim()).find(Boolean) || ''
  return line.length > max ? `${line.slice(0, max)}…` : line
}
const pad5 = (digits) => digits.padStart(5, '0')
// 表里 PR / TR 是 5 位补零（PR-01404），也有人写 4 位：两种都查
const projectIdVariants = (key) => {
  const [prefix, digits] = key.split('-')
  return [...new Set([key, `${prefix}-${String(Number(digits))}`])]
}
const projectKeyOf = (value) => {
  const id = textOf(value).toUpperCase()
  const [prefix, digits = ''] = id.split('-')
  return prefix === 'PM' ? id : `${prefix}-${pad5(digits)}`
}

export const SOURCES = Object.freeze([
  {
    kind: 'bug',
    pattern: /(?<![A-Za-z])bug[-_ ]?(\d{3,6})(?!\d)/gi,
    keyOf: (match) => `Bug-${Number(match[1])}`,
    baseToken: 'DocTokenExample000000000001',
    tableId: 'tblbJYjrxZsPe40V',
    link: `${HOST}/wiki/DocTokenExample000000000002`,
    idField: 'Bug编号',
    conditionsOf: (key) => [['Bug编号', '==', Number(key.split('-')[1])]],
    fields: ['Bug编号', '问题标题', '状态', '负责RD'],
    rowOf: (f) => ({ key: `Bug-${String(textOf(f.Bug编号)).match(/\d+/)?.[0]}`, title: firstLine(textOf(f.问题标题)), status: textOf(f.状态), owners: textOf(f.负责RD) }),
  },
  {
    kind: 'xbug',
    pattern: /(?<![A-Za-z])xbug[-_ ]?(\d{3,6})(?!\d)/gi,
    keyOf: (match) => `XBUG-${Number(match[1])}`,
    baseToken: 'DocTokenExample000000000003',
    tableId: 'tblvH85rwngs3PBb',
    link: `${HOST}/wiki/DocTokenExample000000000004`,
    idField: '问题编号',
    conditionsOf: (key) => [['问题编号', '==', Number(key.split('-')[1])]],
    fields: ['问题编号', '问题简述', '原文描述', 'bug处理状态', '解决人员'],
    rowOf: (f) => ({ key: `XBUG-${String(textOf(f.问题编号)).match(/\d+/)?.[0]}`, title: firstLine(textOf(f.问题简述) || textOf(f.原文描述)), status: textOf(f.bug处理状态), owners: textOf(f.解决人员) }),
  },
  {
    kind: 'project',
    pattern: /(?<![A-Za-z])(PR|TR|PM)[-_ ]?(\d{3,6})(?!\d)/gi,
    keyOf: (match) => {
      const prefix = match[1].toUpperCase()
      return `${prefix}-${prefix === 'PM' ? match[2] : pad5(match[2])}`
    },
    baseToken: 'DocTokenExample000000000005',
    tableId: 'tblCwGnfVQCMDsC8',
    link: `${HOST}/base/DocTokenExample000000000005`,
    idField: '项目ID',
    conditionsOf: (key) => projectIdVariants(key).map((id) => ['项目ID', '==', id]),
    fields: ['项目ID', '项目完整名称', '项目状态', '产品负责人'],
    rowOf: (f) => ({ key: projectKeyOf(f.项目ID), title: firstLine(textOf(f.项目完整名称)), status: textOf(f.项目状态), owners: textOf(f.产品负责人) }),
    alsoIn: [
      {
        kind: 'requirement',
        baseToken: 'DocTokenExample000000000005',
        tableId: 'tblkduGVsB2BFXGt',
        link: `${HOST}/base/DocTokenExample000000000005`,
        idField: '需求ID',
        conditionsOf: (key) => projectIdVariants(key).map((id) => ['需求ID', '==', id]),
        fields: ['需求ID', '需求名称*', '需求状态*', '产品负责人*'],
        rowOf: (f) => ({ key: projectKeyOf(f.需求ID), title: firstLine(textOf(f['需求名称*'])), status: textOf(f['需求状态*']), owners: textOf(f['产品负责人*']) }),
      },
    ],
  },
])

/** 文本里的单号（按出现顺序去重）→ [{ key, source }]。 */
export const ticketRefsOf = (...texts) => {
  const found = []
  const seen = new Set()
  const joined = texts.map((text) => String(text || '')).join('\n')
  const hits = SOURCES.flatMap((source) => [...joined.matchAll(source.pattern)].map((match) => ({ at: match.index, key: source.keyOf(match), source })))
  for (const hit of hits.sort((a, b) => a.at - b.at)) {
    if (seen.has(hit.key)) continue
    seen.add(hit.key)
    found.push({ key: hit.key, source: hit.source })
  }
  return found.slice(0, MAX_REFS)
}
// 兼容：只看 bug-数字 的号（数字）
export const bugNumbersOf = (...texts) => ticketRefsOf(...texts).filter((ref) => ref.source.kind === 'bug').map((ref) => Number(ref.key.split('-')[1]))

export const bugLookupSettings = (relay) => (relay?.bugLookup?.enabled === true ? { sources: SOURCES } : null)
export const validateBugLookup = (raw) => {
  if (raw == null) return []
  if (typeof raw !== 'object' || Array.isArray(raw)) return ['mailRelay.bugLookup 必须是对象 { enabled }']
  return raw.enabled != null && typeof raw.enabled !== 'boolean' ? ['mailRelay.bugLookup.enabled 必须是 true / false'] : []
}

export const recordUrl = (source, recordId) => (recordId ? `${source.link}?table=${source.tableId}&record=${recordId}` : null)

/** 一张表按一批号查 → { ok, rows: [{ key, title, status, owners, url }], error }。 */
export const lookupSource = async ({ source, keys, run }) => {
  const conditions = keys.flatMap((key) => source.conditionsOf(key))
  const args = ['base', '+record-list', '--base-token', source.baseToken, '--table-id', source.tableId, '--format', 'json', '--limit', String(conditions.length + 5),
    '--filter-json', JSON.stringify({ logic: 'or', conditions }), ...source.fields.flatMap((field) => ['--field-id', field])]
  const result = await run(args, { identity: 'user' })
  let data = null
  try {
    data = JSON.parse(result.stdout || '{}').data
  } catch {
    // 下面统一报
  }
  if (larkCallFailed(result) || !data) return { ok: false, error: String(result.stderr || result.stdout || '').replace(/\s+/g, ' ').slice(0, 300) || `退出码 ${result.code}` }
  const rows = (data.data || []).map((values, index) => {
    const fields = Object.fromEntries((data.fields || []).map((name, at) => [name, values[at]]))
    return { ...source.rowOf(fields), url: recordUrl(source, data.record_id_list?.[index]) }
  })
  return { ok: true, rows }
}

/** 回在卡片下的那条。results：Map(key → row | null | 'error')。 */
export const renderTickets = ({ refs, results }) => {
  const lines = refs.map(({ key }) => {
    const row = results.get(key)
    if (row === 'error') return `- ${key}：没查到（查表出错）`
    if (!row) return `- ${key}：表里没找到`
    const name = row.url ? `[${key}](${row.url})` : key
    return `- ${name} ${row.title || '（没写标题）'}｜${row.status || '--'}｜${row.owners || '--'}`
  })
  return ['邮件提到的单号：', ...lines].join('\n')
}

/**
 * 认号 → 按表分批查（项目号先项目管理表、没有的再需求表）→ 回在卡片下（同一个话题）。没开 / 没认出号返回 { skipped }；所有号都查失败只打日志、不回。
 * reply 可注入（单测）；缺省用本应用机器人回复，幂等键按卡片消息 id。
 */
export const replyBugsUnderCard = async ({ relay, cardMessageId, subject, body, run, inThread = true, reply, logTag = '[lark-mail-relay]' }) => {
  if (!bugLookupSettings(relay) || !cardMessageId) return { skipped: 'off' }
  // 只看正文（aven 11-26）：subject 参数留着给调用方，不参与认号
  const refs = ticketRefsOf(body)
  if (!refs.length) return { skipped: 'none' }
  const results = new Map()
  let failed = 0
  for (const source of SOURCES) {
    let keys = refs.filter((ref) => ref.source === source).map((ref) => ref.key)
    for (const table of [source, ...(source.alsoIn || [])]) {
      if (!keys.length) break
      const found = await lookupSource({ source: table, keys, run })
      if (!found.ok) {
        failed += 1
        console.error(`${logTag} 查「${table.kind}」表失败（${keys.join(' ')}）：${found.error}`)
        for (const key of keys) results.set(key, 'error')
      } else {
        for (const key of keys) {
          const row = found.rows.find((item) => item.key === key)
          if (row) results.set(key, row)
          else if (!results.has(key)) results.set(key, null)
        }
      }
      keys = keys.filter((key) => !results.get(key) || results.get(key) === 'error')
    }
  }
  if (failed && [...results.values()].every((value) => value === 'error')) return { ok: false, reason: 'lookup-failed' }
  const markdown = renderTickets({ refs, results })
  const send = reply || ((args) => replyMarkdown({ ...args, logPrefix: 'ticket-lookup', logTag, run }))
  const sent = await send({ messageId: cardMessageId, markdown, inThread, idempotencyKey: `bugs-${cardMessageId}`.slice(0, 50) })
  if (!sent?.ok) console.error(`${logTag} 单号回复没发出去（${cardMessageId}）：${sent?.reason || '未知'}`)
  return { ok: Boolean(sent?.ok), keys: refs.map((ref) => ref.key), markdown }
}
