/**
 * QA 用例文档的读取补充（aven 12-07 PR-02653：Glenn 交来的测试文档，用例写在文档里嵌的电子表格里，docs +fetch 只给 <sheet sheet-id token> 占位）：
 *   · expandQaSheets：把文档里嵌的表格逐张读出来（lark-cli sheets +csv-get，负责人身份），占位换成 markdown 表，另返回每张表的行；
 *   · parseQaTableCases：表头带「操作 / 步骤」和「预期」两列的表，一行一条用例（没有 TC 编号的按第几张用例表、第几行生成 TC-S<N>-<NNN>）；
 *   · saveQaDoc：读下来的文档（含展开的表）落盘到 ~/.prd-cache/<需求号>/qa-cases/<时间>.md，后面用例检查 / 修复单都读这份。
 * 认表靠表头列名（结构），不读用例内容的人话。网关闭包里跑：lark-cli 走异步 runLarkCli。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { runLarkCli } from './lark-cli.mjs'

const SHEET_TAG_RE = /<sheet\b([^>]*)>(?:\s*<\/sheet>)?/g
const attrOf = (attrs, name) => attrs.match(new RegExp(`\\b${name}="([^"]+)"`))?.[1] || null

/** CSV 文本 → 行（双引号包的字段可含逗号 / 换行，"" 是转义的引号）。每格去首尾空白，整行空的丢掉。纯函数。 */
export const parseCsv = (text) => {
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  const src = String(text || '')
  const endRow = () => {
    row.push(field)
    if (row.some((value) => value.trim())) rows.push(row.map((value) => value.trim()))
    row = []
    field = ''
  }
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i += 1 } else if (ch === '"') quoted = false
      else field += ch
    } else if (ch === '"' && !field.trim()) { field = ''; quoted = true } else if (ch === ',') { row.push(field); field = '' } else if (ch === '\n') endRow()
    else if (ch !== '\r') field += ch
  }
  if (field || row.length) endRow()
  return rows
}

const tableMarkdown = (rows) => {
  if (!rows.length) return '（空表）'
  const width = Math.max(...rows.map((row) => row.length))
  const line = (row) => `| ${Array.from({ length: width }, (_, i) => String(row[i] || '').replace(/\|/g, '｜').replace(/\s*\n\s*/g, ' ')).join(' | ')} |`
  return [line(rows[0]), `|${' --- |'.repeat(width)}`, ...rows.slice(1).map(line)].join('\n')
}

/** 读一张嵌入表格 → { ok, rows, reason }。 */
export const fetchSheetRows = async ({ token, sheetId, run = runLarkCli }) => {
  const result = await run(['sheets', '+csv-get', '--spreadsheet-token', token, '--sheet-id', sheetId, '--include-row-prefix=false'], { identity: 'user', timeoutMs: 60_000 })
  let data = null
  try {
    data = JSON.parse(result.stdout || '')
  } catch {}
  const csv = data?.data?.annotated_csv ?? data?.data?.csv
  if (result.code !== 0 || typeof csv !== 'string') return { ok: false, rows: [], reason: String(data?.error?.message || result.stderr || '读不到').slice(0, 120) }
  return { ok: true, rows: parseCsv(csv), reason: null }
}

/** 文档正文里的 <sheet> 占位逐张展开。返回 { content（占位换成 markdown 表）, tables: [{ sheetId, token, rows }], failed: [sheetId] }。 */
export const expandQaSheets = async ({ content, run = runLarkCli }) => {
  const src = String(content || '')
  const tags = [...src.matchAll(SHEET_TAG_RE)].map((m) => ({ raw: m[0], token: attrOf(m[1], 'token'), sheetId: attrOf(m[1], 'sheet-id') })).filter((tag) => tag.token && tag.sheetId)
  const tables = []
  const failed = []
  let out = src
  for (const tag of tags) {
    const read = await fetchSheetRows({ token: tag.token, sheetId: tag.sheetId, run })
    if (!read.ok) failed.push(tag.sheetId)
    else tables.push({ sheetId: tag.sheetId, token: tag.token, rows: read.rows })
    out = out.replace(tag.raw, `\n\n${read.ok ? tableMarkdown(read.rows) : `（嵌入表格 ${tag.sheetId} 没读到：${read.reason}）`}\n\n`)
  }
  return { content: out, tables, failed }
}

const pad = (value, size) => String(value).padStart(size, '0')
const colOf = (header, re, skip = []) => header.findIndex((name, i) => !skip.includes(i) && re.test(name))

/**
 * 用例表 → [{ id, title, priority, steps, expect, group }]（同 lib/lark-qa-cases parseQaCases 的形状）。纯函数。
 * 用例表 = 某一行同时有「操作 / 步骤」列和「预期」列（那一行是表头）；其余表（概览、字段清单）不算。
 * 标题列取「验证项 / 测试点 / 用例 / 标题 / 场景 / 功能」，没有就取第一列别的列；有编号列（TC-…）用它，没有按表序号生成。
 * 优先级列没有就记 --（不编默认值）。
 */
export const parseQaTableCases = (tables = []) => {
  const cases = []
  let tableNo = 0
  for (const table of tables) {
    const rows = table.rows || []
    const head = rows.findIndex((row) => colOf(row, /操作|步骤/) >= 0 && colOf(row, /预期/) >= 0)
    if (head < 0) continue
    tableNo += 1
    const header = rows[head]
    const stepCol = colOf(header, /操作|步骤/)
    const expectCol = colOf(header, /预期/)
    const idCol = colOf(header, /编号|用例\s*ID|^ID$/i, [stepCol, expectCol])
    const titleCol = [colOf(header, /验证项|测试点|用例|标题|场景|功能/, [stepCol, expectCol, idCol]), header.findIndex((_, i) => ![stepCol, expectCol, idCol].includes(i))].find((i) => i >= 0)
    const prioCol = colOf(header, /优先级|级别/)
    const preCol = colOf(header, /前置/)
    const groupCol = colOf(header, /模块|分类|分组/, [titleCol])
    let seq = 0
    for (const row of rows.slice(head + 1)) {
      const steps = row[stepCol] || ''
      const expect = row[expectCol] || ''
      if (!steps && !expect) continue
      seq += 1
      const given = idCol >= 0 ? String(row[idCol] || '').match(/TC-[A-Za-z0-9]+-\d+/i)?.[0]?.toUpperCase() : null
      cases.push({
        id: given || `TC-S${tableNo}-${pad(seq, 3)}`,
        title: (row[titleCol] || steps).slice(0, 60),
        priority: String(row[prioCol] || '').match(/P[0-3]/i)?.[0]?.toUpperCase() || '--',
        steps: preCol >= 0 && row[preCol] ? `前置：${row[preCol]}；${steps}` : steps,
        expect,
        group: groupCol >= 0 ? row[groupCol] || null : null,
      })
    }
  }
  const seen = new Set()
  return cases.filter((item) => (seen.has(item.id) ? false : seen.add(item.id)))
}

/** 读下来的文档落盘：<cacheRoot>/<需求号>/qa-cases/<name>.md（开头记来源和时间）。返回路径；写不成返回 null。 */
export const saveQaDoc = ({ cacheRoot, projectId, name, docUrl, content, now = Date.now() }) => {
  try {
    const dir = join(cacheRoot, projectId, 'qa-cases')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${name}.md`)
    writeFileSync(path, `<!-- 来源 ${docUrl || '--'}，读取于 ${new Date(now).toISOString()}（lib/lark-qa-doc） -->\n\n${content}\n`)
    return path
  } catch {
    return null
  }
}
