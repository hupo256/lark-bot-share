#!/usr/bin/env node
/**
 * 删测试前的证明（aven 12-02 拍板，docs/plan/plan-test-strategy-2026-12-02.md §5）：要删的用例逐个证明「删了不丢任何东西」才删。
 *
 * 用法：
 *   node scripts/test-prove.mjs --file __tests__/x.test.mjs --test "<用例名 | 全名 | /正则/ | :行号>" [--test …] [--file … --test …]
 *   node scripts/test-prove.mjs --candidates <清单.json>        清单：[{ "file": "__tests__/x.test.mjs", "test": "…" }]
 *   通用：--json（结果 JSON 打到标准输出）  --no-mutation（只做前两步，结论最多到「覆盖通过」，不算可删）  --lanes N
 *   台账：node scripts/test-prove.mjs --record "<提交>" [--category 冗余] [--from <结果.json>]
 *         把上一次证明（或 --from 给的结果）里「可删」的用例追加进 docs/notes/test-deletions.md；只写台账，不删测试代码
 *
 * 三步（前一步没过不进下一步；候选一起判，结论是「这些可删的一起删也不丢东西」）：
 *   1. 先排除不适用的（按结构判，标「不适用，人判」）：读 lib 源码文本的守卫、名字带需求号 / BUG 号 / 日期的回归测试、
 *      起 bash 的、时序 / 竞态的、断言以锁整句中文为主的。
 *   2. 覆盖独占：全量逐文件覆盖（HEAD + 测试文件内容做键缓存在系统临时目录）对比跳过候选后重跑候选所在文件，
 *      lib / scripts / packages / tools 少任何一处执行到的代码（行或分支）→ 不可删，列出位置。
 *   3. 变异独占：候选执行到的代码上的变异点（scripts/mutate.mjs 的算子），跳过候选复跑；原来抓得到、跳过后抓不到（新增存活）→ 不可删，
 *      列出变异和抓它的候选。基线就存活的变异点按代码哈希缓存，下次不再跑。
 *
 * 覆盖用 V8 原始数据（NODE_V8_COVERAGE）按源码偏移比，不用 lcov：lcov 的分支编号跟着「哪些函数被调用过」漂移（12-02 实测），
 * 比不出准确的差集；偏移区间是稳定的。测试起的子进程（scripts/*.mjs）也算进覆盖。
 * 跳过候选靠 scripts/test-prove-hook.mjs，按「注册行 + 用例本名」认，同名不误伤。
 */
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { applyMutation, createLanes, findSites, lowerToBackground, runNodeTests } from './mutate.mjs'
import { importsOf, pickTests } from './test-affected.mjs'
import { resolveAiRulesRoot } from '../lib/lark-paths.mjs'

const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
const HOOK = join(root, 'scripts/test-prove-hook.mjs')
export const LEDGER_FILE = 'docs/notes/test-deletions.md'
const CACHE_DIR = join(tmpdir(), 'lark-test-prove')
// 结果按工作区分开存（12-02：几个 worktree 同时跑证明，共用一份 last.json 互相覆盖，--record 记错台账）
const LAST_RESULT = join(CACHE_DIR, `last-${createHash('sha1').update(root).digest('hex').slice(0, 10)}.json`)
// 子进程（覆盖、变异车道里的临时 worktree）一律带上本进程认定的 ai-rules 根：变异车道不在 ~/github 下，按默认推不到共用清单（12-02 C 道连跑两次报读不到 manifest）
const AI_RULES_ENV = { LARK_BOT_AI_RULES_ROOT: resolveAiRulesRoot() }

// ── 纯函数：代码扫描（带正则字面量识别，比 mutate 的 codeMask 多认正则，给「找用例正文范围 / 拆断言参数」用）──

const REGEX_PREV = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^'])
// 逐字符标出代码位置：字符串 / 模板文字 / 注释 / 正则字面量里的都不算；模板里的 ${…} 算代码。
export const scanMask = (source) => {
  const mask = new Uint8Array(source.length)
  const stack = []
  let state = 'code'
  let depth = 0
  let prev = '' // 上一个非空白代码字符
  let inClass = false
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    const next = source[i + 1]
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; i += 1; continue }
      if (ch === '/' && next === '*') { state = 'block'; i += 1; continue }
      if (ch === '/' && (!prev || REGEX_PREV.has(prev) || /\b(return|typeof|case|in|of|delete|void|throw|new)\s*$/.test(source.slice(Math.max(0, i - 8), i)))) { state = 'regex'; inClass = false; continue }
      if (ch === '\'' || ch === '"') { state = ch; continue }
      if (ch === '`') { state = 'tpl'; continue }
      if (ch === '{') depth += 1
      if (ch === '}') {
        if (stack.length && depth === stack.at(-1)) { stack.pop(); state = 'tpl'; continue }
        depth -= 1
      }
      mask[i] = 1
      if (!/\s/.test(ch)) prev = ch
    } else if (state === 'line') {
      if (ch === '\n') { state = 'code'; mask[i] = 1 }
    } else if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; i += 1 }
    } else if (state === 'regex') {
      if (ch === '\\') i += 1
      else if (ch === '[') inClass = true
      else if (ch === ']') inClass = false
      else if (ch === '/' && !inClass) { state = 'code'; prev = 'a' }
      else if (ch === '\n') state = 'code'
    } else if (state === '\'' || state === '"') {
      if (ch === '\\') i += 1
      else if (ch === state || ch === '\n') { state = 'code'; prev = 'a' }
    } else if (state === 'tpl') {
      if (ch === '\\') i += 1
      else if (ch === '`') { state = 'code'; prev = 'a' }
      else if (ch === '$' && next === '{') { stack.push(depth); state = 'code'; i += 1 }
    }
  }
  return mask
}

export const lineStarts = (source) => {
  const starts = [0]
  for (let i = 0; i < source.length; i += 1) if (source[i] === '\n') starts.push(i + 1)
  return starts
}
export const lineOf = (starts, offset) => {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

// 从 offset 起第一个代码位置的「(」到与它配对的「)」：[开括号, 闭括号 + 1)。配不上返回 null。
export const parenRange = (source, offset, mask = scanMask(source)) => {
  let open = -1
  for (let i = offset; i < source.length; i += 1) if (mask[i] && source[i] === '(') { open = i; break }
  if (open < 0) return null
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    if (!mask[i]) continue
    if ('([{'.includes(source[i])) depth += 1
    else if (')]}'.includes(source[i])) {
      depth -= 1
      if (depth === 0) return [open, i + 1]
    }
  }
  return null
}

// 用例正文：注册行起的 it( … ) 整个调用。
export const testCallText = (source, line, { starts = lineStarts(source), mask = scanMask(source) } = {}) => {
  const range = parenRange(source, starts[line - 1] ?? 0, mask)
  return range ? source.slice(starts[line - 1], range[1]) : source.slice(starts[line - 1] ?? 0)
}

// 文件级（不在任何用例正文里）的声明语句：{ name, text }。一条语句 = 声明行起、括号回到 0 层后的第一个换行为止。
export const fileBindings = (source, testRanges, { mask = scanMask(source) } = {}) => {
  const inTest = (offset) => testRanges.some(([start, end]) => offset >= start && offset < end)
  const bindings = []
  const declRe = /^[ \t]*(?:export\s+)?(?:const|let|var|(?:async\s+)?function\*?)\s+([A-Za-z_$][\w$]*)/gm
  for (let match = declRe.exec(source); match; match = declRe.exec(source)) {
    const start = match.index
    if (inTest(start) || !mask[start + match[0].length - 1]) continue
    let depth = 0
    let end = source.length
    for (let i = start + match[0].length; i < source.length; i += 1) {
      if (!mask[i]) continue
      const ch = source[i]
      if ('([{'.includes(ch)) depth += 1
      else if (')]}'.includes(ch)) depth -= 1
      else if (ch === '\n' && depth <= 0) { end = i; break }
    }
    bindings.push({ name: match[1], text: source.slice(start, end) })
  }
  return bindings
}

// 正文 + 它引用到的文件级声明（再往下展开一层），给排除判定看「这条用例实际会用到的代码」
export const expandBody = (body, bindings) => {
  const used = new Set()
  let text = body
  for (let round = 0; round < 2; round += 1) {
    for (const binding of bindings) {
      if (used.has(binding.name)) continue
      if (new RegExp(`(^|[^\\w$.])${binding.name.replace(/\$/g, '\\$')}\\b`).test(text)) {
        used.add(binding.name)
        text += `\n${binding.text}`
      }
    }
  }
  return text
}

const cjkCount = (text) => (String(text).match(/[一-鿿]/g) || []).length
const LONG_CJK = 15

// 按顶层逗号拆调用参数（参数文本已去掉外层括号）
const splitArgs = (text) => {
  const mask = scanMask(text)
  const args = []
  let depth = 0
  let from = 0
  for (let i = 0; i < text.length; i += 1) {
    if (!mask[i]) continue
    if ('([{'.includes(text[i])) depth += 1
    else if (')]}'.includes(text[i])) depth -= 1
    else if (text[i] === ',' && depth === 0) { args.push(text.slice(from, i).trim()); from = i + 1 }
  }
  args.push(text.slice(from).trim())
  return args.filter(Boolean)
}
const isLongLiteral = (arg) => /^(['"`])[\s\S]*\1$/.test(arg) && cjkCount(arg) >= LONG_CJK
const isLongRegex = (arg) => /^\/[\s\S]+\/[a-z]*$/.test(arg) && cjkCount(arg) >= LONG_CJK

// 断言里锁整句中文的比例：equal 类期望值是长中文字面、match 类是长中文正则、ok 里 includes 长中文
export const literalLockStats = (body) => {
  const mask = scanMask(body)
  let total = 0
  let locked = 0
  const re = /\bassert\.(\w+)\s*\(/g
  for (let match = re.exec(body); match; match = re.exec(body)) {
    if (!mask[match.index]) continue
    const range = parenRange(body, match.index, mask)
    if (!range) continue
    total += 1
    const args = splitArgs(body.slice(range[0] + 1, range[1] - 1))
    const method = match[1]
    if (/equal/i.test(method) && (isLongLiteral(args[1] || '') || isLongLiteral(args[0] || ''))) locked += 1
    else if (/match/i.test(method) && isLongRegex(args[1] || '')) locked += 1
    else if (method === 'ok' && /\.includes\(\s*(['"`])[^'"`]*\1\s*\)/.test(args[0] || '') && cjkCount(args[0]) >= LONG_CJK) locked += 1
  }
  return { total, locked }
}

export const REGRESSION_NAME = /PR-\d+|BUG-\d+|(?<!\d)(?:\d{4}-)?\d{1,2}-\d{2}(?!\d)/
const SOURCE_DIR_LITERAL = /(['"`])(?:\.\.?\/)*(lib|scripts|packages|tools)(?:\/[^'"`]*)?\1/
const READ_CALL = /\b(readFileSync|readFile|readdirSync|readdir)\s*\(/g
const BASH_FIRST_ARG = /\b(spawn|spawnSync|execFile|execFileSync)\s*\(\s*(['"`])(?:\/bin\/|\/usr\/bin\/(?:env\s+)?)?(ba|z)?sh\2/
const TIMING = /\bmock\.timers\b|\bsetTimeout\s*\(|\bsetInterval\s*\(|\bPromise\.race\s*\(|\bwaitUntil\s*\(/

// 读源码文本：readFile / readdir 的参数里有 lib|scripts|packages|tools 路径字面，或参数是绑到这种字面的变量；或 git ls-files
const readsSource = (text, bindings) => {
  if (/ls-files|\bimportsOf\s*\(/.test(text)) return true
  const mask = scanMask(text)
  READ_CALL.lastIndex = 0
  for (let match = READ_CALL.exec(text); match; match = READ_CALL.exec(text)) {
    if (!mask[match.index]) continue
    const range = parenRange(text, match.index, mask)
    if (!range) continue
    const args = text.slice(range[0] + 1, range[1] - 1)
    if (SOURCE_DIR_LITERAL.test(args) || /import\.meta\.url/.test(args) && /\.\.\//.test(args)) return true
    const names = args.match(/[A-Za-z_$][\w$]*/g) || []
    if (names.some((name) => bindings.some((binding) => binding.name === name && SOURCE_DIR_LITERAL.test(binding.text)))) return true
  }
  return false
}

/**
 * 第 1 步：这条用例是不是工具判不了、要人判的。按结构判，不看用例在测什么业务。
 * 返回 null（适用）或 { kind, reason }。
 * isBashScript(相对路径) → 仓库里这个文件是不是 bash / sh 脚本（看 shebang），由调用方注入。
 */
export const classifyExclusion = ({ fullName, body, bindings = [], isBashScript = () => false }) => {
  if (REGRESSION_NAME.test(fullName)) return { kind: 'regression', reason: `名字带需求号 / BUG 号 / 日期（${fullName.match(REGRESSION_NAME)[0]}），是回归测试` }
  const text = expandBody(body, bindings)
  if (readsSource(text, bindings)) return { kind: 'guard', reason: '读 lib / scripts 源码文本，是源码扫描守卫' }
  const scriptLiteral = (text.match(/(['"`])((?:scripts|tools|packages)\/[\w./-]+)\1/g) || []).map((literal) => literal.slice(1, -1)).find((path) => isBashScript(path))
  if (BASH_FIRST_ARG.test(text) || scriptLiteral) return { kind: 'bash', reason: scriptLiteral ? `起 bash 脚本（${scriptLiteral}）` : '起 bash / sh' }
  if (TIMING.test(text)) return { kind: 'timing', reason: '有计时 / 等待（setTimeout、waitUntil、mock.timers、Promise.race），是时序 / 竞态测试' }
  const lock = literalLockStats(body)
  if (lock.total && lock.locked * 2 >= lock.total) return { kind: 'literal', reason: `断言以锁整句中文为主（${lock.locked} / ${lock.total} 处）` }
  return null
}

// ── 纯函数：用例匹配 ──

/**
 * 把一个候选写法认成具体用例。listed：列出阶段拿到的 [{ file, line, name, fullName }]。
 *   ":366" → 注册在第 366 行的；"/re/flags" → 全名匹配正则的全部；和全名或本名完全相同的；都不是就当正则比全名。
 *   本名完全相同但有多个（不同 describe 里同名）→ 报歧义，要求写全名或行号，不猜。
 */
export const matchTests = (spec, listed) => {
  const text = String(spec || '').trim()
  if (!text) return { error: '用例写法是空的' }
  const lineHit = text.match(/^:(\d+)$/)
  if (lineHit) {
    const hits = listed.filter((test) => test.line === Number(lineHit[1]))
    return hits.length ? { matches: hits } : { error: `第 ${lineHit[1]} 行没有注册用例` }
  }
  const regexHit = text.match(/^\/(.+)\/([a-z]*)$/)
  if (regexHit) {
    const re = new RegExp(regexHit[1], regexHit[2])
    const hits = listed.filter((test) => re.test(test.fullName))
    return hits.length ? { matches: hits } : { error: `没有全名匹配 ${text} 的用例` }
  }
  const byFull = listed.filter((test) => test.fullName === text)
  if (byFull.length) return { matches: byFull }
  const byName = listed.filter((test) => test.name === text)
  if (byName.length === 1) return { matches: byName }
  if (byName.length > 1) return { error: `「${text}」有 ${byName.length} 个同名用例（${byName.map((test) => `:${test.line}`).join(' ')}），写全名或 :行号` }
  let re
  try { re = new RegExp(text) } catch { return { error: `没有叫「${text}」的用例` } }
  const hits = listed.filter((test) => re.test(test.fullName))
  return hits.length ? { matches: hits } : { error: `没有叫「${text}」的用例` }
}

// 同一行注册了好几个同名用例（循环里生成）：钩子按「行 + 本名」认不出是哪一个
export const ambiguousTests = (listed) => {
  const seen = new Map()
  for (const test of listed) {
    const key = `${test.file}:${test.line}:${test.name}`
    seen.set(key, [...(seen.get(key) || []), test])
  }
  return [...seen.values()].filter((group) => group.length > 1).flat()
}

// ── 纯函数：覆盖区间 ──

// 一个函数列表（V8 coverage 的 functions）→ 执行到的偏移区间 [[起, 止), …]（每个位置看包住它的最内层区间计数）
export const executedRanges = (functions) => {
  const ranges = functions.flatMap((fn) => fn.ranges || []).filter((range) => range.endOffset > range.startOffset)
    .sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset)
  const out = []
  const push = (start, end, count) => {
    if (end <= start || count <= 0) return
    const last = out.at(-1)
    if (last && last[1] >= start) last[1] = Math.max(last[1], end)
    else out.push([start, end])
  }
  const stack = []
  let pos = 0
  const advance = (until) => {
    while (stack.length && pos < until) {
      const top = stack.at(-1)
      const end = Math.min(until, top.endOffset)
      push(pos, end, top.count)
      pos = end
      if (pos >= top.endOffset) stack.pop()
    }
    while (stack.length && stack.at(-1).endOffset <= until) stack.pop()
    pos = Math.max(pos, until)
  }
  for (const range of ranges) {
    advance(range.startOffset)
    stack.push(range)
  }
  advance(Number.POSITIVE_INFINITY)
  return out
}

export const unionRanges = (a = [], b = []) => {
  const all = [...a, ...b].sort((x, y) => x[0] - y[0])
  const out = []
  for (const [start, end] of all) {
    const last = out.at(-1)
    if (last && last[1] >= start) last[1] = Math.max(last[1], end)
    else out.push([start, end])
  }
  return out
}

export const subtractRanges = (a = [], b = []) => {
  const out = []
  let j = 0
  for (const [start, end] of a) {
    let cur = start
    while (j < b.length && b[j][1] <= cur) j += 1
    for (let k = j; k < b.length && b[k][0] < end; k += 1) {
      if (b[k][0] > cur) out.push([cur, b[k][0]])
      cur = Math.max(cur, b[k][1])
    }
    if (cur < end) out.push([cur, end])
  }
  return out
}

export const intersects = (ranges = [], [start, end]) => ranges.some(([s, e]) => s < end && e > start)
export const containsOffset = (ranges = [], offset) => ranges.some(([s, e]) => offset >= s && offset < e)

export const unionMaps = (maps) => {
  const out = {}
  for (const map of maps) for (const [file, ranges] of Object.entries(map || {})) out[file] = unionRanges(out[file], ranges)
  return out
}

// 只看这几处的代码；钩子自己不算
export const inCoverageScope = (rel) => /^(lib|scripts|packages|tools)\//.test(rel) && !rel.startsWith('scripts/test-prove-hook')

/**
 * V8 coverage 文件（NODE_V8_COVERAGE 写出的 JSON，一个进程一份）→ { 相对路径: 执行到的区间 }。
 * 同一文件带不同查询串（测试里 import(`…?v=${Date.now()}`) 重新加载）各算一份再合并。
 */
export const coverageFromV8 = (reports, rootDir) => {
  const prefix = pathToFileURL(rootDir).href + '/'
  const out = {}
  for (const report of reports) {
    for (const script of report?.result || []) {
      if (!script.url?.startsWith(prefix)) continue
      const rel = decodeURIComponent(script.url.slice(prefix.length).replace(/[?#].*$/, ''))
      if (!inCoverageScope(rel)) continue
      out[rel] = unionRanges(out[rel], executedRanges(script.functions || []))
    }
  }
  return out
}

/**
 * 少掉的区间 → 人看得懂的位置。只算有非空白字符的部分；整行都没执行到了算「行」，行里还有别处执行到的算「分支」。
 * 返回 [{ file, line, kind: 'line' | 'branch', code }]
 */
export const describeLoss = (file, source, lost, after = []) => {
  const starts = lineStarts(source)
  const out = []
  const seen = new Set()
  for (const [start, end] of lost) {
    if (!/\S/.test(source.slice(start, end))) continue
    for (let offset = start; offset < end; offset += 1) {
      if (/\s/.test(source[offset])) continue
      const line = lineOf(starts, offset)
      if (seen.has(line)) continue
      seen.add(line)
      const lineStart = starts[line - 1]
      const lineEnd = (starts[line] ?? source.length + 1) - 1
      const text = source.slice(lineStart, lineEnd)
      const stillRun = [...text].some((ch, index) => /\S/.test(ch) && containsOffset(after, lineStart + index))
      out.push({ file, line, kind: stillRun ? 'branch' : 'line', code: text.trim().slice(0, 120) })
    }
  }
  return out
}

/**
 * 从「丢了的东西」反推哪些候选要留：每一项 { key, by: [候选 id] }，by 是执行到 / 抓得到它的候选。
 * 贪心集合覆盖：每次留下兜得住最多「还没兜住的项」的候选（一样多留靠前的），直到都兜住。
 * by 为空（归不到具体候选）返回到 unattributed，由调用方保守处理。
 */
export const pickKeepers = (items) => {
  const unattributed = items.filter((item) => !item.by?.length)
  let open = items.filter((item) => item.by?.length)
  const keep = []
  while (open.length) {
    const counts = new Map()
    for (const item of open) for (const id of item.by) counts.set(id, (counts.get(id) || 0) + 1)
    const [best] = [...counts.entries()].reduce((top, entry) => (entry[1] > top[1] ? entry : top))
    keep.push(best)
    open = open.filter((item) => !item.by.includes(best))
  }
  return { keep, unattributed }
}

// ── 纯函数：台账 ──

export const LEDGER_HEADER = [
  '# 删掉的测试（台账）',
  '',
  '> docs/plan/plan-test-strategy-2026-12-02.md §5：每删一个用例记一行，出了问题能查回去。由 `node scripts/test-prove.mjs --record <提交>` 追加，证明结果来自删之前那次证明。',
  '',
  '| 日期 | 文件 | 用例 | 类别 | 证明结果 | 提交 |',
  '|---|---|---|---|---|---|',
].join('\n')

const cell = (value) => String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()

export const ledgerRows = (entries, { date, category, commit }) => entries.map((entry) =>
  `| ${cell(date)} | ${cell(entry.file)} | ${cell(entry.fullName)} | ${cell(category)} | ${cell(entry.proof)} | ${cell(commit)} |`).join('\n')

// 已有台账 → 追加后的全文（没有表头先补表头）
export const appendLedger = (existing, rows) => {
  const base = String(existing || '').trim() ? String(existing).replace(/\s*$/, '') : LEDGER_HEADER
  return `${base}\n${rows}\n`
}

// 一条「可删」结论写进台账时的证明结果
export const proofSummary = ({ head, mutation }) =>
  `覆盖独占 0 行 0 分支；变异：执行到 ${mutation.checked} 个点，它抓到的 ${mutation.killed ?? 0} 个别的用例都抓得到（新增存活 0）；证明于 ${head}`

// ── 跑测试 ──

const git = (args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 << 20 }).stdout || ''
const sha = (text) => createHash('sha256').update(text).digest('hex')
const listFiles = () => git(['ls-files', '-co', '--exclude-standard']).split('\n').filter((file) => file && existsSync(join(root, file)))
const allTestFiles = () => readdirSync(join(root, '__tests__')).filter((name) => name.endsWith('.test.mjs')).map((name) => `__tests__/${name}`).sort()

const pool = async (items, size, fn) => {
  const queue = items.map((item, index) => [item, index])
  const results = new Array(items.length)
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) results[next[1]] = await fn(next[0])
  }))
  return results
}

// 跑一个 node --test（在 root），可带钩子与覆盖；返回 { code, out, records }
const runNode = ({ tests, mode, targets = [], coverageDir, cwd = root, timeoutMs = 300_000 }) => new Promise((done) => {
  const recordFile = mode ? join(mkdtempSync(join(tmpdir(), 'lark-prove-rec-')), 'out.jsonl') : null
  const env = { ...process.env, ...AI_RULES_ENV }
  delete env.NODE_TEST_CONTEXT // 自己在 node --test 里被调起时，别让子进程以「子测试」协议汇报
  if (coverageDir) env.NODE_V8_COVERAGE = coverageDir
  if (mode) Object.assign(env, { PROVE_MODE: mode, PROVE_TARGETS: JSON.stringify(targets), PROVE_OUT: recordFile })
  const child = spawn(process.execPath, [...(mode ? ['--import', HOOK] : []), '--test', ...tests], { cwd, env, detached: true })
  let out = ''
  child.stdout.on('data', (chunk) => { out += chunk })
  child.stderr.on('data', (chunk) => { out += chunk })
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, timeoutMs)
  child.on('close', (code) => {
    clearTimeout(timer)
    let records = []
    if (recordFile && existsSync(recordFile)) records = readFileSync(recordFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    if (recordFile) rmSync(dirname(recordFile), { recursive: true, force: true })
    done({ code, out, records })
  })
})

const readCoverageDir = (dir) => {
  if (!existsSync(dir)) return {}
  const reports = readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => {
    try { return JSON.parse(readFileSync(join(dir, name), 'utf8')) } catch { return null }
  }).filter(Boolean)
  return coverageFromV8(reports, root)
}

const runCoverage = async (opts) => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-prove-cov-'))
  try {
    const run = await runNode({ ...opts, coverageDir: dir })
    return { ...run, coverage: readCoverageDir(dir) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 除测试文件外的代码（lib / scripts / packages / tools / 测试帮手 / 夹具）一起算一个哈希；任何一处变了覆盖缓存全失效
const codeHash = (files) => sha(files.filter((file) => !/^__tests__\/[^/]+\.test\.mjs$/.test(file) && !file.startsWith('runtime/') && !file.startsWith('docs/'))
  .map((file) => `${file}\0${sha(readFileSync(join(root, file)))}`).join('\n'))

// 缓存只留最近 3 份代码版本的（每份约 4 MB），别的删掉
const pruneCache = () => {
  for (const prefix of ['cov-', 'mut-']) {
    const old = readdirSync(CACHE_DIR).filter((name) => name.startsWith(prefix))
      .map((name) => ({ name, at: statSync(join(CACHE_DIR, name)).mtimeMs })).sort((a, b) => b.at - a.at).slice(3)
    for (const item of old) rmSync(join(CACHE_DIR, item.name), { recursive: true, force: true })
  }
}

// 第 2 步要的基线：每个测试文件单独跑一次覆盖，按「代码哈希 + 测试文件内容哈希」缓存
const baselineCoverage = async ({ hash, log }) => {
  const dir = join(CACHE_DIR, `cov-${hash.slice(0, 16)}`)
  mkdirSync(dir, { recursive: true })
  pruneCache()
  const tests = allTestFiles()
  const keyOf = (test) => join(dir, `${test.replace(/\W/g, '_')}-${sha(readFileSync(join(root, test))).slice(0, 12)}.json`)
  const missing = tests.filter((test) => !existsSync(keyOf(test)))
  if (missing.length) {
    const started = Date.now()
    await pool(missing, availableParallelism(), async (test) => {
      const run = await runCoverage({ tests: [test] })
      writeFileSync(keyOf(test), JSON.stringify({ code: run.code, coverage: run.coverage }))
    })
    log(`  基线覆盖：跑了 ${missing.length} 个测试文件（缓存命中 ${tests.length - missing.length}），${secs(Date.now() - started)} 秒`)
  } else log(`  基线覆盖：${tests.length} 个测试文件全部命中缓存`)
  return Object.fromEntries(tests.map((test) => [test, JSON.parse(readFileSync(keyOf(test), 'utf8'))]))
}

const secs = (ms) => (ms / 1000).toFixed(1)
const short = (candidate) => `${candidate.file}:${candidate.line}`
const targetOf = (candidate) => ({ file: candidate.file, line: candidate.line, name: candidate.name })

// ── 主流程 ──

const parseArgs = (argv) => {
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined)
  const specs = []
  let file = null
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--file') file = argv[++i]
    else if (argv[i] === '--test') specs.push({ file, test: argv[++i] })
  }
  return {
    specs,
    candidates: value('--candidates'),
    json: argv.includes('--json'),
    noMutation: argv.includes('--no-mutation'),
    lanes: value('--lanes') ? Number(value('--lanes')) : Math.max(1, Math.floor(availableParallelism() / 2)),
    record: value('--record'),
    category: value('--category') || '冗余',
    from: value('--from'),
    help: argv.includes('--help') || argv.includes('-h'),
  }
}
const normalizeFile = (file) => {
  const rel = relative(root, resolve(root, String(file || '')))
  return rel.startsWith('__tests__/') ? rel : `__tests__/${rel.replace(/^.*__tests__\//, '')}`
}
const usage = () => readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(2, 11).map((line) => line.replace(/^ \*\s?/, '')).join('\n')

const record = (opts) => {
  const from = opts.from ? resolve(opts.from) : LAST_RESULT
  if (!existsSync(from)) throw new Error(`没有证明结果可记（${from}）：先跑一次证明`)
  const result = JSON.parse(readFileSync(from, 'utf8'))
  let entries = result.candidates.filter((item) => item.verdict === 'deletable')
  if (opts.specs.length) {
    entries = entries.filter((item) => opts.specs.some((spec) => normalizeFile(spec.file) === item.file && (matchTests(spec.test, [item]).matches || []).length))
  }
  if (!entries.length) throw new Error('上一次证明里没有对得上的「可删」用例，台账没写')
  const path = join(root, LEDGER_FILE)
  mkdirSync(dirname(path), { recursive: true })
  const rows = ledgerRows(entries, { date: new Date().toLocaleDateString('sv-SE'), category: opts.category, commit: opts.record })
  writeFileSync(path, appendLedger(existsSync(path) ? readFileSync(path, 'utf8') : '', rows))
  console.log(`台账 ${LEDGER_FILE} 追加 ${entries.length} 行`)
}

const main = async () => {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) return void console.log(usage())
  if (opts.record) return record(opts)
  let specs = opts.specs
  if (opts.candidates) specs = [...specs, ...JSON.parse(readFileSync(resolve(opts.candidates), 'utf8'))]
  if (!specs.length || specs.some((spec) => !spec.file)) {
    console.log(usage())
    process.exitCode = 2
    return
  }
  lowerToBackground()
  const log = opts.json ? (...args) => console.error(...args) : (...args) => console.log(...args)
  const started = Date.now()
  const step = (name, since) => log(`${name}：${secs(Date.now() - since)} 秒`)
  // 证明针对的代码：HEAD，工作区有未提交改动时标出来（台账里能看出证明时的代码不完全是那个提交）
  const head = `${git(['rev-parse', '--short', 'HEAD']).trim()}${git(['status', '--porcelain', '--untracked-files=no']).trim() ? '+未提交改动' : ''}`

  // 列出候选所在文件的全部用例，把候选写法认成具体用例
  let t0 = Date.now()
  const files = [...new Set(specs.map((spec) => normalizeFile(spec.file)))]
  const listedByFile = {}
  for (const file of files) {
    if (!existsSync(join(root, file))) throw new Error(`没有这个测试文件：${file}`)
    const run = await runNode({ tests: [file], mode: 'list' })
    listedByFile[file] = run.records.filter((item) => item.file === file)
    if (!listedByFile[file].length) throw new Error(`${file} 列不出用例（退出码 ${run.code}）`)
  }
  const candidates = []
  const errors = []
  for (const spec of specs) {
    const file = normalizeFile(spec.file)
    const { matches, error } = matchTests(spec.test, listedByFile[file])
    if (error) { errors.push(`${file}：${error}`); continue }
    for (const match of matches) if (!candidates.some((item) => item.file === file && item.line === match.line && item.name === match.name)) candidates.push({ ...match, file, id: candidates.length })
  }
  for (const file of files) {
    const dup = ambiguousTests(listedByFile[file]).filter((test) => candidates.some((item) => item.file === file && item.line === test.line && item.name === test.name))
    if (dup.length) errors.push(`${file}:${dup[0].line} 同一行注册了 ${dup.length} 个同名用例「${dup[0].name}」，区分不开，人判`)
  }
  if (errors.length) throw new Error(errors.join('\n'))
  step(`认出候选 ${candidates.length} 个`, t0)

  // 第 1 步：排除不适用的
  const sources = Object.fromEntries(files.map((file) => [file, readFileSync(join(root, file), 'utf8')]))
  const isBashScript = (rel) => {
    try { return /^#!.*\b(ba|z)?sh\b/.test(readFileSync(join(root, rel), 'utf8').split('\n')[0]) } catch { return false }
  }
  for (const file of files) {
    const source = sources[file]
    const mask = scanMask(source)
    const starts = lineStarts(source)
    const ranges = listedByFile[file].map((test) => [starts[test.line - 1], parenRange(source, starts[test.line - 1], mask)?.[1]]).filter(([, end]) => end)
    const bindings = fileBindings(source, ranges, { mask })
    for (const candidate of candidates.filter((item) => item.file === file)) {
      const body = testCallText(source, candidate.line, { starts, mask })
      const excluded = classifyExclusion({ fullName: candidate.fullName, body, bindings, isBashScript })
      if (excluded) Object.assign(candidate, { verdict: 'not-applicable', reason: `不适用，人判：${excluded.reason}`, kind: excluded.kind })
    }
  }
  let alive = candidates.filter((item) => !item.verdict)

  const finish = () => {
    for (const candidate of candidates) {
      if (candidate.verdict) continue
      if (opts.noMutation) Object.assign(candidate, { verdict: 'coverage-only', reason: '覆盖独占通过；没跑变异（--no-mutation），不能算可删' })
      else Object.assign(candidate, { verdict: 'deletable', reason: '覆盖与变异都没有独占', proof: proofSummary({ head, mutation: candidate.mutation || { checked: 0 } }) })
    }
    const result = { head, at: new Date().toISOString(), elapsedMs: Date.now() - started, candidates: candidates.map(({ id, ...rest }) => rest) }
    mkdirSync(CACHE_DIR, { recursive: true })
    writeFileSync(LAST_RESULT, JSON.stringify(result, null, 2))
    if (opts.json) return void console.log(JSON.stringify(result, null, 2))
    const label = { deletable: '可删', 'not-deletable': '不可删', 'not-applicable': '不适用', 'coverage-only': '覆盖通过' }
    console.log('')
    for (const candidate of candidates) {
      console.log(`${label[candidate.verdict]}  ${short(candidate)}  ${candidate.fullName}`)
      if (candidate.verdict !== 'deletable') console.log(`        ${candidate.reason}`)
      for (const detail of (candidate.details || []).slice(0, 8)) console.log(`        · ${detail}`)
      if ((candidate.details || []).length > 8) console.log(`        · …共 ${candidate.details.length} 处`)
    }
    console.log(`\n总用时 ${secs(Date.now() - started)} 秒；结果存在 ${LAST_RESULT}（真删后用 --record <提交> 记台账）`)
  }
  if (!alive.length) return finish()

  // 第 2 步：覆盖独占
  t0 = Date.now()
  const tracked = listFiles()
  const hash = codeHash(tracked)
  const baseline = await baselineCoverage({ hash, log })
  const red = Object.entries(baseline).filter(([, item]) => item.code !== 0).map(([test]) => test)
  const redCandidateFiles = red.filter((test) => alive.some((item) => item.file === test))
  if (redCandidateFiles.length) throw new Error(`候选所在文件基线就是红的，先修好：${redCandidateFiles.join('、')}`)
  if (red.length) log(`  注意：这些测试文件基线是红的，覆盖照它们跑到的算：${red.join('、')}`)
  const fullCoverage = unionMaps(Object.values(baseline).map((item) => item.coverage))
  const fileSource = new Map()
  const sourceOf = (rel) => {
    if (!fileSource.has(rel)) fileSource.set(rel, existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : '')
    return fileSource.get(rel)
  }

  // 每个候选单独跑（只跑它）拿它执行到的代码：用来把丢掉的覆盖、新增存活的变异归到具体候选，也决定第 3 步变异哪些点
  const alone = new Map()
  await pool(alive, availableParallelism(), async (candidate) => {
    const run = await runCoverage({ tests: [candidate.file], mode: 'only', targets: [targetOf(candidate)] })
    alone.set(candidate.id, run.coverage)
  })

  const block = (candidate, reason, details = []) => Object.assign(candidate, { verdict: 'not-deletable', reason, details })
  for (let round = 0; alive.length && round < 10; round += 1) {
    const candidateFiles = [...new Set(alive.map((item) => item.file))]
    const others = unionMaps(Object.entries(baseline).filter(([test]) => !candidateFiles.includes(test)).map(([, item]) => item.coverage))
    const reduced = []
    let failedRun = false
    for (const file of candidateFiles) {
      const mine = alive.filter((item) => item.file === file)
      const run = await runCoverage({ tests: [file], mode: 'skip', targets: mine.map(targetOf) })
      const missed = mine.filter((item) => run.records.filter((rec) => rec.line === item.line && rec.name === item.name).length !== 1)
      if (missed.length) throw new Error(`钩子没精确跳过这些用例（命中次数不是 1）：${missed.map(short).join('、')}`)
      if (run.code !== 0) {
        // 跳过候选后同文件别的用例红了：有顺序依赖。逐个单独跳过找出是谁；都单独不红就全算上
        failedRun = true
        const culprits = []
        for (const item of mine) if ((await runNode({ tests: [file], mode: 'skip', targets: [targetOf(item)] })).code !== 0) culprits.push(item)
        for (const item of culprits.length ? culprits : mine) block(item, '不可删：跳过它后同文件别的用例红了（别的用例依赖它跑过留下的状态）')
        continue
      }
      reduced.push(run.coverage)
    }
    alive = alive.filter((item) => !item.verdict)
    if (failedRun) continue
    const after = unionMaps([others, ...reduced])
    const losses = []
    for (const [file, ranges] of Object.entries(fullCoverage)) {
      for (const range of subtractRanges(ranges, after[file] || [])) {
        const where = describeLoss(file, sourceOf(file), [range], after[file] || [])
        if (where.length) losses.push({ key: `${file}:${range[0]}`, range, file, where, by: alive.filter((item) => intersects(alone.get(item.id)?.[file], range)).map((item) => item.id) })
      }
    }
    if (!losses.length) break
    const { keep, unattributed } = pickKeepers(losses)
    // 归不到具体候选的（候选单独跑都没执行到，但一起去掉就少了，多半是跑起来不稳定的代码）：保守地把还活着的候选全拦下
    const keepIds = new Set([...keep, ...(unattributed.length ? alive.map((item) => item.id) : [])])
    for (const candidate of alive.filter((item) => keepIds.has(item.id))) {
      const mine = losses.filter((loss) => loss.by.includes(candidate.id) || !loss.by.length).flatMap((loss) => loss.where)
      const lines = mine.filter((item) => item.kind === 'line').length
      block(candidate, `不可删：覆盖独占，删了少 ${lines} 行、${mine.length - lines} 处分支`, mine.map((item) => `${item.kind === 'line' ? '行' : '分支'} ${item.file}:${item.line}  ${item.code}`))
    }
    alive = alive.filter((item) => !item.verdict)
  }
  step('第 2 步覆盖独占', t0)
  if (!alive.length || opts.noMutation) return finish()

  // 第 3 步：变异独占。每个变异点先只跑候选（不到 1 秒）：候选自己都抓不到的，跳过候选也不会多出存活，不用再看；
  // 候选抓得到的，再跳过候选跑别的相关测试（先同文件、再直接 import 它的、再间接的），别的抓不到 = 新增存活。
  t0 = Date.now()
  const cacheFile = join(CACHE_DIR, `mut-${sha(`${hash}\n${allTestFiles().map((test) => sha(readFileSync(join(root, test)))).join(',')}`).slice(0, 16)}.json`)
  // 缓存（代码和全部测试文件都没变才复用）：kills[候选][变异点] = 候选单独抓不抓得到；othersKill[变异点] = 跳过过哪些候选组合仍被别的用例抓到
  const cache = (() => { try { return JSON.parse(readFileSync(cacheFile, 'utf8')) } catch { return { kills: {}, othersKill: {} } } })()
  const candKey = (item) => `${item.file}:${item.line}:${item.name}`
  const siteId = (site) => `${site.file}:${site.line}:${site.col}:${site.from.trim()}→${site.to.trim()}`
  const executed = unionMaps(alive.map((item) => alone.get(item.id)))
  const sites = []
  for (const [file, ranges] of Object.entries(executed)) {
    if (!/\.m?js$/.test(file) || file.startsWith('scripts/test-prove')) continue
    const source = sourceOf(file)
    const starts = lineStarts(source)
    for (const site of findSites(file, source)) {
      const offset = starts[site.line - 1] + site.col - 1 + (site.from.startsWith(' ') ? 1 : 0)
      if (containsOffset(ranges, offset)) sites.push({ ...site, id: siteId(site), by: alive.filter((item) => containsOffset(alone.get(item.id)?.[file], offset)).map((item) => item.id) })
    }
  }
  log(`  变异点 ${sites.length} 个（候选执行到的代码上）`)
  for (const candidate of alive) candidate.mutation = { checked: sites.filter((site) => site.by.includes(candidate.id)).length }
  if (!sites.length) { step('第 3 步变异独占', t0); return finish() }

  const codeFiles = tracked.filter((file) => /\.m?js$/.test(file))
  const read = (file) => readFileSync(join(root, file), 'utf8')
  // 基线就红的测试文件不进变异复跑：它对每个变异都「红」，会把新增存活冒领成「别的用例抓到了」
  const redTests = new Set(red)
  const testsCache = new Map()
  const testsFor = (file) => {
    if (!testsCache.has(file)) {
      const all = pickTests({ changed: [file], files: codeFiles, read }).filter((test) => !redTests.has(test))
      const direct = all.filter((test) => importsOf(test, read(test)).includes(file))
      testsCache.set(file, [direct, all.filter((test) => !direct.includes(test))])
    }
    return testsCache.get(file)
  }
  const { dirs: lanes, cleanup } = createLanes(Math.min(opts.lanes, sites.length))
  const onSignal = () => { cleanup(); process.exit(130) }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  const hookArgs = ['--import', HOOK]
  const hookEnv = (mode, list) => ({ ...AI_RULES_ENV, PROVE_MODE: mode, PROVE_TARGETS: JSON.stringify(list.map(targetOf)), PROVE_OUT: '' })
  const run = (dir, tests, mode, list) => runNodeTests(dir, tests, { args: hookArgs, env: hookEnv(mode, list), timeoutMs: 60_000 })
  try {
    // 没变异时只跑候选得是绿的
    if ((await run(lanes[0], [...new Set(alive.map((item) => item.file))], 'only', alive)).failed) throw new Error('临时 worktree 里只跑候选就是红的（MUTATE_DEBUG=1 看输出）')
    // 在各路上逐个变异点跑 fn(dir, site)，跑完还原
    const eachSite = async (list, fn) => {
      const queue = [...list]
      let done = 0
      await Promise.all(lanes.map(async (dir) => {
        for (let site = queue.shift(); site; site = queue.shift()) {
          const path = join(dir, site.file)
          const original = readFileSync(path, 'utf8')
          writeFileSync(path, applyMutation(original, site))
          try {
            await fn(dir, site)
          } finally {
            writeFileSync(path, original)
            done += 1
            if (done % 25 === 0) log(`  变异 ${done} / ${list.length}（${secs(Date.now() - t0)} 秒）`)
          }
        }
      }))
    }
    // a. 候选单独抓不抓得到（按候选缓存）
    const killersOf = (site, skipList) => skipList.filter((item) => site.by.includes(item.id) && cache.kills[candKey(item)]?.[site.id]).map((item) => item.id)
    const needKills = sites.filter((site) => alive.some((item) => site.by.includes(item.id) && cache.kills[candKey(item)]?.[site.id] === undefined))
    await eachSite(needKills, async (dir, site) => {
      const unknown = alive.filter((item) => site.by.includes(item.id) && cache.kills[candKey(item)]?.[site.id] === undefined)
      const anyKill = (await run(dir, [...new Set(unknown.map((item) => item.file))], 'only', unknown)).failed
      for (const item of unknown) (cache.kills[candKey(item)] ||= {})[site.id] = anyKill && (unknown.length === 1 || (await run(dir, [item.file], 'only', [item])).failed)
    })
    const killedByCandidates = sites.filter((site) => killersOf(site, alive).length)
    log(`  候选抓得到的变异点 ${killedByCandidates.length} 个（候选单独跑了 ${needKills.length} 个，其余命中缓存）`)

    // 没变异时，跳过候选的相关测试得是绿的（这时各路都已还原）；红的逐个剔掉，候选所在文件红就不往下判
    if (killedByCandidates.length) {
      const files = [...new Set(alive.map((item) => item.file))]
      const tests = [...new Set([...files, ...killedByCandidates.flatMap((site) => testsFor(site.file).flat())])]
      if ((await runNodeTests(lanes[0], tests, { args: hookArgs, env: hookEnv('skip', alive), concurrency: availableParallelism() })).failed) {
        const redNow = (await pool(tests, lanes.length, async (test) => ((await run(lanes[0], [test], 'skip', alive)).failed ? test : null))).filter(Boolean)
        if (!redNow.length || redNow.some((test) => files.includes(test))) throw new Error(`跳过候选后、未变异的相关测试就是红的：${redNow.join('、') || '单独跑都不红（并发互相影响）'}（MUTATE_DEBUG=1 看输出）`)
        redNow.forEach((test) => redTests.add(test))
        testsCache.clear()
        log(`  注意：这些测试文件在临时 worktree 里基线就红，变异复跑不用它们：${redNow.join('、')}`)
      }
    }

    // b. 跳过这批候选，别的用例抓不抓得到（跳过更多候选时抓得到，跳过更少时一定也抓得到，按此缓存）
    const checkSites = async (list, skipList) => {
      const found = []
      const skipKeys = skipList.map(candKey)
      const todo = list.filter((site) => killersOf(site, skipList).length && !(cache.othersKill[site.id] || []).some((keys) => skipKeys.every((key) => keys.includes(key))))
      await eachSite(todo, async (dir, site) => {
        const [direct, rest] = testsFor(site.file)
        const first = [...new Set(skipList.map((item) => item.file))]
        let result = await run(dir, first, 'skip', skipList)
        if (!result.failed) result = await run(dir, direct.filter((test) => !first.includes(test)), 'skip', skipList)
        if (!result.failed) result = await run(dir, rest.filter((test) => !first.includes(test)), 'skip', skipList)
        if (result.failed) (cache.othersKill[site.id] ||= []).push(skipKeys)
        else found.push({ ...site, by: killersOf(site, skipList) })
      })
      return found
    }
    let pending = sites
    for (let round = 0; alive.length && pending.length && round < 10; round += 1) {
      const found = await checkSites(pending, alive)
      if (!found.length) break
      const { keep } = pickKeepers(found)
      for (const candidate of alive.filter((item) => keep.includes(item.id))) {
        const mine = found.filter((site) => site.by.includes(candidate.id))
        block(candidate, `不可删：变异独占，跳过它后新增存活 ${mine.length} 个（原本只有它抓得到）`, mine.map((site) => `${site.file}:${site.line}:${site.col}  ${site.from.trim()} → ${site.to.trim()}  ${site.code.slice(0, 100)}`))
      }
      alive = alive.filter((item) => !item.verdict)
      // 留下的候选兜住了的不用再看；剩下的（被几个候选同时抓的）对剩下的候选再核一遍
      pending = found.filter((site) => !site.by.some((id) => keep.includes(id)))
    }
    for (const candidate of alive) candidate.mutation.killed = sites.filter((site) => site.by.includes(candidate.id) && cache.kills[candKey(candidate)]?.[site.id]).length
    mkdirSync(CACHE_DIR, { recursive: true })
    writeFileSync(cacheFile, JSON.stringify(cache))
  } finally {
    cleanup()
  }
  step('第 3 步变异独占', t0)
  finish()
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(String(error?.message || error)); process.exitCode = 2 })
}
