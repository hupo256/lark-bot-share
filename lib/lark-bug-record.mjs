/**
 * 读 bug 表记录分享链接（https://<租户>.larksuite.com/record/<token>）（从 livesite 移植，aven 2026-10-23 / 教训 #85）。
 *
 * 群里贴 bug 常用这种链接（「请协助看下这个问题 https://…/record/Q6S5…  Bug-4944 …」），原来按文档读不了，bot 只看得到标题。
 * lark-cli 没有「分享 token → 记录」的接口，但分享 token 对每条记录是固定的：对表里的记录批量生成分享链接
 * （+record-share-link-create，每次 100 条）反查出 record_id，结果落盘缓存，再 +record-get 读整条（标题 / 复现步骤 / 状态 /
 * 负责 RD / 备注）落成 markdown，问题截图最多下 4 张。
 * 按需读（aven 10-23「要链接出去、还要读很多信息的 url 先不读，判断需要再进去读」）：跑任务前不预取，提示里只告诉 AI
 * 有这种链接、要复现步骤 / 截图 / 备注时用 tools/read-bug-record.mjs 读。表配置用本机 config.bugTable（与 bug 表轮询同一张表）。
 * 本文件不碰子进程（提示词规则会被 gateway 间接引用）：lark-cli 由工具注入 run。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { readBugMetaFromText } from './lark-bugtable-parse.mjs'
import { larkCliErrorText, stripLarkCliNotice } from './lark-cli-output.mjs'
import { larkRuntimeDir } from './lark-paths.mjs'
import { matchBugId } from './lark-project-id.mjs'

// ── bug 编号（12-01 C9 收口：取编号原来三种写法——handoff「bug 编号：(\S+)」/ worker-git `\bBUG-\d+\b` / readBugMetaFromText，
// 取数字三份——bug-specs / already-fixed / selftest-gate 各写一遍 /\d+/）。都是纯函数，别处不再自己写正则。
// 正文里第一个 bug 编号，规整成大写 BUG-<数字>；前面不能连着字母数字 / 连字符、后面不能再跟数字（SUBBUG-1、BUG-8441 里都认不出 BUG-844）。没有 ''。
export const bugNoIn = (text) => matchBugId(text) || ''
// bug 编号里的数字：'BUG-8382' / 'bug-8382' / '8382' → '8382'；没有 null。只给已经是编号的值用（自由文本先 bugNoIn）。
export const bugDigitsOf = (bugNo) => /\d+/.exec(String(bugNo || ''))?.[0] || null
// 认「就是这一条 bug」的正则：bug-8382 / BUG-8382 都认，BUG-83820、xBUG-8382 不认。认不出编号 null。
export const bugRefRe = (bugNo) => {
  const digits = bugDigitsOf(bugNo)
  return digits ? new RegExp(`(?<![\\w-])BUG-${digits}(?!\\d)`, 'i') : null
}
export const mentionsBugNo = (text, bugNo) => Boolean(bugRefRe(bugNo)?.test(String(text || '')))
// 任务上的 bug 编号：先认 bug 表建单时写进正文的「bug 编号：」那行（lib/lark-bugtable-parse readBugMetaFromText），
// 没有那行（老格式 / 手写的单）再取正文里第一个编号（原 worker-git 的认法）；规整成 BUG-<数字>，没有 ''。
export const bugNoOfTask = (task) => {
  const raw = String(readBugMetaFromText(task?.text || '').bugNo || '').trim()
  return bugNoIn(raw) || (/^\d+$/.test(raw) ? `BUG-${raw}` : '') || bugNoIn(task?.text)
}

const RECORD_URL_RE = /https?:\/\/[^\s/]*(?:larksuite\.com|feishu\.cn)\/record\/([A-Za-z0-9]{20,})/gi
const SHARE_BATCH = 100
const MAX_SCREENSHOTS = 4
const defaultCachePath = () => join(larkRuntimeDir, 'lark-bug-record-links.json')

// 正文里的记录分享链接（去重，保持出现顺序）。纯函数。
export const extractBugRecordLinks = (text) => [...new Map([...String(text || '').matchAll(RECORD_URL_RE)].map((m) => [m[1], { url: m[0], token: m[1] }])).values()]

// 分享链接 → token。纯函数。
export const shareTokenOf = (url) => String(url || '').match(/\/record\/([A-Za-z0-9]{20,})/)?.[1] || null

// bug 表配置归一：acme 的 config.bugTable 用 appToken（poller / 回写同一键），列名没配就用 QA 表的默认叫法。纯函数。
export const normalizeBugTable = (bug) => {
  const baseToken = bug?.appToken || bug?.baseToken
  if (!baseToken || !bug?.tableId) return null
  return {
    baseToken,
    tableId: bug.tableId,
    viewId: bug.viewId || null,
    titleField: bug.titleField || '问题标题',
    screenshotField: bug.screenshotField || '问题截图',
    bugIdField: bug.bugIdField || 'Bug编号',
  }
}

const parseJson = (text) => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// 列出表（有视图就按视图）里所有 record_id。
const listRecordIds = ({ table, run }) => {
  const ids = []
  for (let page = 0; page < 10; page += 1) {
    const result = run(['base', '+record-list', '--base-token', table.baseToken, '--table-id', table.tableId, ...(table.viewId ? ['--view-id', table.viewId] : []), '--field-id', table.titleField, '--format', 'json', '--limit', '200', '--offset', String(page * 200)])
    const data = parseJson(result.stdout)?.data
    if (result.code !== 0 || !data) return ids
    ids.push(...(data.record_id_list || []))
    if (!data.has_more) return ids
  }
  return ids
}

// 反查：给表里还没缓存过的记录生成分享链接，token → record_id 并进缓存（分享 token 不变，缓存长期有效）。
const resolveTokens = ({ tokens, table, run, cache }) => {
  const missing = tokens.filter((token) => !cache[token])
  if (!missing.length) return cache
  const known = new Set(Object.values(cache).map((item) => item.recordId))
  const ids = listRecordIds({ table, run }).filter((id) => !known.has(id))
  for (let i = 0; i < ids.length && missing.some((token) => !cache[token]); i += SHARE_BATCH) {
    const result = run(['base', '+record-share-link-create', '--base-token', table.baseToken, '--table-id', table.tableId, '--record-ids', ids.slice(i, i + SHARE_BATCH).join(',')])
    const links = parseJson(result.stdout)?.data?.record_share_links || {}
    for (const [recordId, url] of Object.entries(links)) {
      const token = shareTokenOf(url)
      if (token) cache[token] = { recordId, tableId: table.tableId }
    }
  }
  return cache
}

// 问题截图的 file_token（record-get 的 markdown 里「`问题截图`: [...]」一行；列名可配）。纯函数。
export const screenshotTokensOf = (markdown, field = '问题截图') => {
  const line = String(markdown || '').split('\n').find((item) => item.startsWith(`- \`${field}\`:`))
  const list = parseJson(line?.slice(line.indexOf(':') + 1).trim() || '')
  return Array.isArray(list) ? list.map((item) => item?.file_token).filter(Boolean).slice(0, MAX_SCREENSHOTS) : []
}

// record-get 的 JSON（11-03 起 lark-cli 默认改 ndjson、往当前目录落文件，只能显式 --format json）→ 原来那种 markdown：
// 「- `字段`: 值」一行一个，字符串原样、null 留空、其它（多选 / 人员 / 附件）JSON 化。读不到这条记录（错 id 也回 ok）返回 ''。纯函数。
export const recordJsonToMarkdown = (stdout, recordId) => {
  const data = parseJson(stdout)?.data
  if (!data || !(data.record_id_list || []).includes(recordId)) return ''
  const row = data.data?.[0] || []
  const cell = (value) => (value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value))
  const lines = (data.fields || []).map((field, index) => `- \`${field}\`: ${cell(row[index])}`)
  return ['`_record_id` is metadata', '', `- \`_record_id\`: ${recordId}`, ...lines, ''].join('\n')
}

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// 返回 { urls, records:[{url, bug, path, shots}], skipped:[{url, reason}] }。run(args, { cwd }) → { code, stdout, stderr }：跑 lark-cli。
export const readBugRecords = ({ text, outDir, table: rawTable, run, cachePath = defaultCachePath() }) => {
  const links = extractBugRecordLinks(text)
  const base = { urls: links.map((link) => link.url), records: [], skipped: [] }
  if (!links.length) return base
  const table = normalizeBugTable(rawTable)
  if (!table) return { ...base, skipped: links.map(({ url }) => ({ url, reason: '没配 bug 表（config.bugTable）' })) }
  const file = cachePath
  const cache = resolveTokens({ tokens: links.map((link) => link.token), table, run, cache: (existsSync(file) && parseJson(readFileSync(file, 'utf8'))) || {} })
  writeFileSync(file, `${JSON.stringify(cache, null, 2)}\n`)
  mkdirSync(outDir, { recursive: true })
  const bugIdRe = new RegExp(`- \`${escapeRegExp(table.bugIdField)}\`: (\\S+)`)
  for (const { url, token } of links) {
    const hit = cache[token]
    if (!hit) {
      base.skipped.push({ url, reason: '不是这张 bug 表的记录，或没有权限' })
      continue
    }
    const got = run(['base', '+record-get', '--base-token', table.baseToken, '--table-id', hit.tableId || table.tableId, '--record-id', hit.recordId, '--format', 'json'], { cwd: outDir })
    const markdown = got.code === 0 ? recordJsonToMarkdown(got.stdout, hit.recordId) : ''
    if (!markdown) {
      // 结构化 error 优先（失败信封多行打在 stderr，取最后一行只拿到「}」）；没有再取剥掉升级提示后的最后一行（lib/lark-cli-output，11-14）
      const why = larkCliErrorText(got) || (stripLarkCliNotice(got.stderr).trim() || String(got.stdout || '').trim()).split('\n').pop()
      base.skipped.push({ url, reason: `读记录失败：${why?.slice(0, 120) || got.code}` })
      continue
    }
    const bug = markdown.match(bugIdRe)?.[1] || hit.recordId
    const path = join(outDir, `bug-record-${bug}.md`)
    writeFileSync(path, markdown)
    const shotTokens = screenshotTokensOf(markdown, table.screenshotField)
    let shots = []
    if (shotTokens.length) {
      // --output 只收当前目录下的相对路径、且目录要先建好
      const shotDir = `bug-record-${bug}-shots`
      mkdirSync(join(outDir, shotDir), { recursive: true })
      const down = run(['base', '+record-download-attachment', '--base-token', table.baseToken, '--table-id', hit.tableId || table.tableId, '--record-id', hit.recordId, ...shotTokens.flatMap((t) => ['--file-token', t]), '--output', `./${shotDir}`, '--overwrite'], { cwd: outDir })
      if (down.code === 0) shots = [join(outDir, shotDir)]
    }
    base.records.push({ url, bug, path, shots })
  }
  return base
}
