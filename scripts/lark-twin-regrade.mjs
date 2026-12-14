#!/usr/bin/env node
/**
 * 分身旁观：按新评分规则把已对分的重对一遍，新旧并排（aven 11-23，docs/plan/plan-context-2026-11-23.md 第 5 节）。
 *   node scripts/lark-twin-regrade.mjs [--rules new|old] [--days 7] [--limit N] [--jobs 3] [--out <文件>] [--report-only] [--json]
 *   node scripts/lark-twin-regrade.mjs --compare [--days 7]     三列并排：线上旧分 / 旧规则重跑（对照组，量模型重跑的波动）/ 新规则
 *   --recompute <文件>   不跑模型：拿已存的对分结果里的事实（aven_how / aven_handlings / only_principal…）按现在的对照表重算一致不一致，
 *                新旧并排（算一致不一致的口径变了时用，比如处理方式改按粗类比）；拿不准的标记照存的用（当时几次的票没存的重算不了）
 *   --frozen     不重拉材料，用 scripts/lark-twin-grade-stability.mjs --freeze 冻结的那份（runtime/lark-twin-regrade-frozen.jsonl）
 *   --mode facts|holistic --votes 1|3   覆盖运行配置里的对分方式（默认同线上：lib/lark-twin-shadow gradeConfigOf）
 * 只读：用 aven 的用户身份重拉每条之后 24 小时的消息、他对机器人说的话，读发件簿 / 纠错台账 / 任务库，起对分模型（同线上：twin.gradeModel，默认 sonnet）。
 * 不动线上的账：对分结果另存 runtime/lark-twin-regrade-<new|old>.jsonl（不进仓库，一行一条 { id, old, new, evidence, usd }），已在里面的跳过，可以断了接着跑。
 * --rules old：同样的材料套冻结的旧提示（scripts/lark-twin-regrade-old-prompt.mjs）再对一遍——和线上旧分的差就是重跑本身的波动。
 * 要不要拿新结果替换线上的 graded 事件，看过报告再定（这个脚本不替换）。--report-only 只按已有的结果出报告。
 * 在 worktree 里对着运行目录的数据跑：LARK_RUNTIME_DIR=~/github/lark-bot/runtime node scripts/lark-twin-regrade.mjs
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { larkLocalConfigPath, larkRuntimeDir } from '../lib/lark-paths.mjs'
import { readTwinObservations } from '../lib/lark-twin-ledger.mjs'
import { callClaudeJson, gradeByConfig, gradeConfigOf, gradeInputOf } from '../lib/lark-twin-shadow.mjs'
import { deriveGrade, isUnsure, majorityFields, readShadowEvents, readTwinLabels, reduceShadow, summarizeShadow } from '../lib/lark-twin-shadow-state.mjs'
import { buildOldGradePrompt } from './lark-twin-regrade-old-prompt.mjs'

const argv = process.argv.slice(2)
const option = (name, fallback) => {
  const at = argv.indexOf(name)
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback
}
const days = Number(option('--days', '7'))
const limit = Number(option('--limit', '0')) || Infinity
const jobs = Math.max(1, Number(option('--jobs', '3')))
const rules = option('--rules', 'new') === 'old' ? 'old' : 'new'
const outPathOf = (which) => join(larkRuntimeDir, `lark-twin-regrade-${which}.jsonl`)
const outPath = option('--out', outPathOf(rules))
const reportOnly = argv.includes('--report-only')
const compare = argv.includes('--compare')

// 对分结果 → 算分用的一行里会变的几项（新旧对比只看这些）。
export const gradeDigest = (grade) => ({
  replied: grade?.aven_replied === true,
  how: grade?.aven_how || null,
  handling: grade?.aven_handling || null,
  actionMatch: grade?.action_match ?? null,
  handlingMatch: grade?.handling_match ?? null,
  draftFit: grade?.draft_fit || null,
})
export const digestChanged = (before, after) => Object.keys(before).filter((key) => before[key] !== after[key])

// 把重对的结果套到状态上（不改原状态）：有新结果的那条 graded.grade 换成新的。
export const applyRegrade = (states, rows) => {
  const fresh = new Map(rows.map((row) => [row.id, row.new]))
  return new Map([...states].map(([id, state]) => [id, fresh.has(id) && state.graded ? { ...state, graded: { ...state.graded, grade: fresh.get(id) } } : state]))
}

const show = (rate) => (rate === null || rate === undefined ? '--' : `${Math.round(rate * 100)}%`)
const scoreCells = (score) => `${score.n} 条 · 误开口 ${show(score.falseSpeak)} · 漏接 ${show(score.miss)} · 方式一致 ${show(score.handling)} · 红线 ${score.redline}${score.botAuto ? ` · bot 自己接 ${score.botAuto}（不计分）` : ''}${score.unsure ? ` · 拿不准 ${score.unsure}（不计分）` : ''}`

// 新旧并排的报告（纯函数）：总分 + 私聊 + 各类别，再列每条变了什么。
export const renderRegradeReport = ({ states, rows, labels = {}, range, observations = [] }) => {
  const ids = new Set(rows.map((row) => row.id))
  const only = new Map([...states].filter(([id]) => ids.has(id)))
  const before = summarizeShadow({ states: only, labels, range })
  const after = summarizeShadow({ states: applyRegrade(only, rows), labels, range })
  const categories = [...new Set([...Object.keys(before.byCategory), ...Object.keys(after.byCategory)])].sort()
  const textOf = new Map(observations.map((record) => [record.messageId, record]))
  const changed = rows.map((row) => ({ row, keys: digestChanged(gradeDigest(row.old), gradeDigest(row.new)) })).filter((item) => item.keys.length)
  const lines = [
    `重对 ${rows.length} 条（群里 ${before.total.n + before.total.botAuto} 条、私聊 ${before.p2p.n + before.p2p.botAuto} 条；按问的时间在范围内的算）`,
    '',
    '总分（群里）',
    `  旧：${scoreCells(before.total)}`,
    `  新：${scoreCells(after.total)}`,
    ...(before.p2p.n || after.p2p.n ? ['私聊（另算）', `  旧：${scoreCells(before.p2p)}`, `  新：${scoreCells(after.p2p)}`] : []),
    '',
    '各类别（群里）',
    ...categories.flatMap((category) => [
      `  ${category}`,
      `    旧：${before.byCategory[category] ? scoreCells(before.byCategory[category]) : '--'}`,
      `    新：${after.byCategory[category] ? scoreCells(after.byCategory[category]) : '--'}`,
    ]),
    '',
    `成熟的类别：旧 ${before.mature.join('、') || '无'}；新 ${after.mature.join('、') || '无'}`,
    '',
    `变了的 ${changed.length} 条（没变 ${rows.length - changed.length} 条）`,
    ...changed.map(({ row, keys }) => {
      const state = states.get(row.id)
      const record = textOf.get(row.id)
      const was = gradeDigest(row.old)
      const now = gradeDigest(row.new)
      const head = `  ${String(state?.judged?.askedAt || '').slice(5, 16)} ${state?.judged?.verdict?.category || '?'} / 分身判 ${state?.judged?.verdict?.action || '?'}${state?.judged?.source === 'p2p' ? '（私聊）' : ''}：${String(record?.text || state?.judged?.verdict?.gist || '').replace(/\s+/g, ' ').slice(0, 40)}`
      const diff = keys.map((key) => `${key} ${was[key]} → ${now[key]}`).join('；')
      return `${head}\n    ${diff}${row.evidence?.botLines ? `；机器人的话来源 ${JSON.stringify(row.evidence.botLines)}` : ''}${row.new?.note ? `\n    新备注：${String(row.new.note).slice(0, 160)}` : ''}`
    }),
  ]
  return { lines, before, after, changed: changed.length }
}

// 两次对分之间变了几条（按字段数）：量波动 / 量规则效果都用它。
export const countChanges = (pairs) => {
  const fields = { replied: 0, how: 0, handling: 0, actionMatch: 0, handlingMatch: 0, draftFit: 0 }
  let any = 0
  for (const [before, after] of pairs) {
    const keys = digestChanged(gradeDigest(before), gradeDigest(after))
    if (keys.length) any += 1
    for (const key of keys) fields[key] += 1
  }
  return { total: pairs.length, any, fields }
}

// 三列并排（纯函数）：线上旧分 / 旧规则重跑 / 新规则。只算三边都有结果的那几条。
export const renderCompare = ({ states, oldRows, newRows, labels = {}, range }) => {
  const oldBy = new Map(oldRows.map((row) => [row.id, row]))
  const both = newRows.filter((row) => oldBy.has(row.id))
  const ids = new Set(both.map((row) => row.id))
  const only = new Map([...states].filter(([id]) => ids.has(id)))
  const columns = [
    ['线上旧分', summarizeShadow({ states: only, labels, range })],
    ['旧规则重跑', summarizeShadow({ states: applyRegrade(only, both.map((row) => oldBy.get(row.id))), labels, range })],
    ['新规则', summarizeShadow({ states: applyRegrade(only, both), labels, range })],
  ]
  const categories = [...new Set(columns.flatMap(([, summary]) => Object.keys(summary.byCategory)))].sort()
  const noise = countChanges(both.map((row) => [row.old, oldBy.get(row.id).new]))
  const rule = countChanges(both.map((row) => [oldBy.get(row.id).new, row.new]))
  const fieldText = (count) => Object.entries(count.fields).map(([key, n]) => `${key} ${n}`).join('、')
  const lines = [
    `三边都有结果的 ${both.length} 条`,
    '',
    '总分（群里）',
    ...columns.map(([name, summary]) => `  ${name}：${scoreCells(summary.total)}`),
    '',
    '各类别（群里）',
    ...categories.flatMap((category) => [`  ${category}`, ...columns.map(([name, summary]) => `    ${name}：${summary.byCategory[category] ? scoreCells(summary.byCategory[category]) : '--'}`)]),
    '',
    `成熟的类别：${columns.map(([name, summary]) => `${name} ${summary.mature.join('、') || '无'}`).join('；')}`,
    '',
    `重跑本身的波动（线上旧分 → 旧规则重跑，规则没变）：${noise.any} / ${noise.total} 条有变化（${fieldText(noise)}）`,
    `规则的效果（旧规则重跑 → 新规则，同一天跑的）：${rule.any} / ${rule.total} 条有变化（${fieldText(rule)}）`,
  ]
  return { lines, columns: Object.fromEntries(columns), noise, rule, rows: both.length }
}

// 已存的一条对分结果按现在的对照表重算（纯函数）：存了几次的事实（via.facts）就从头来——取多数、推一致不一致、重判拿不准；
// 没存的（老结果）拿存下来的那份事实重推，拿不准的标记照旧。
export const recomputeGrade = ({ stored, via = null, verdict = {} }) => {
  const votes = Array.isArray(via?.facts) ? via.facts : null
  if (votes?.length) {
    const unsure = votes.length > 1 && isUnsure(votes.map((facts) => deriveGrade({ verdict, facts })))
    return { ...deriveGrade({ verdict, facts: { ...majorityFields(votes), ...(typeof stored?.note === 'string' ? { note: stored.note } : {}) } }), ...(unsure ? { unsure: true } : {}) }
  }
  return { ...deriveGrade({ verdict, facts: stored || {} }), ...(stored?.unsure ? { unsure: true } : {}) }
}

const readRows = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
  try { return [JSON.parse(line)] } catch { return [] }
}) : [])

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!Number.isFinite(days) || days <= 0) {
    console.error('--days 要是正数')
    process.exit(2)
  }
  const config = JSON.parse(readFileSync(larkLocalConfigPath, 'utf8'))
  const now = Date.now()
  const range = { fromMs: now - days * 86_400_000, toMs: now + 1 }
  const observations = readTwinObservations()
  const states = reduceShadow(readShadowEvents())
  const askedAtOf = (state) => Date.parse(state.judged?.askedAt || state.judged?.at || '')
  const frozenOf = argv.includes('--frozen') ? new Map(readRows(join(larkRuntimeDir, 'lark-twin-regrade-frozen.jsonl')).map((row) => [row.id, row])) : null
  const gradeConfig = gradeConfigOf({ ...(config.twin || {}), ...(option('--mode', null) ? { gradeMode: option('--mode', null) } : {}), ...(option('--votes', null) ? { gradeVotes: option('--votes', null) } : {}) })
  const targets = observations
    .filter((record) => record.kind === 'asked')
    .filter((record) => {
      const state = states.get(record.messageId)
      return state?.judged && state.graded && !state.merged && askedAtOf(state) >= range.fromMs && askedAtOf(state) < range.toMs
    })
    .filter((record) => !frozenOf || frozenOf.has(record.messageId))
    .slice(0, limit)
  const recomputeFile = option('--recompute', null)
  if (recomputeFile) {
    const stored = readRows(recomputeFile)
    const rows = stored.filter((row) => states.get(row.id)?.judged).map((row) => ({ ...row, old: row.new, new: recomputeGrade({ stored: row.new, via: row.via, verdict: states.get(row.id).judged.verdict }) }))
    const report = renderRegradeReport({ states: applyRegrade(states, stored), rows, labels: readTwinLabels(), range, observations })
    const counts = (summary) => Object.entries(summary.byCategory).map(([category, score]) => `${category} ${score.handlingN}`).join('、')
    if (argv.includes('--json')) console.log(JSON.stringify({ before: report.before, after: report.after, changed: report.changed, rows: rows.length }, null, 2))
    else console.log([`按现在的对照表重算 ${rows.length} 条（不跑模型；旧 = 存下来的，新 = 重算的）`, ...report.lines.slice(1), '', `「方式一致」能比的条数：旧 总 ${report.before.total.handlingN}（${counts(report.before)}）`, `「方式一致」能比的条数：新 总 ${report.after.total.handlingN}（${counts(report.after)}）`].join('\n'))
    process.exit(0)
  }
  if (compare) {
    const report = renderCompare({ states, oldRows: readRows(outPathOf('old')), newRows: readRows(outPathOf('new')), labels: readTwinLabels(), range })
    console.log(argv.includes('--json') ? JSON.stringify({ columns: report.columns, noise: report.noise, rule: report.rule, rows: report.rows }, null, 2) : report.lines.join('\n'))
    process.exit(0)
  }
  const have = new Map(readRows(outPath).map((row) => [row.id, row]))
  const todo = reportOnly ? [] : targets.filter((record) => !have.has(record.messageId))
  console.error(`已对分的 ${targets.length} 条，已重对 ${targets.length - todo.length} 条，这次要跑 ${todo.length} 条（${rules === 'old' ? '旧规则对照组' : `新规则：${gradeConfig.mode}、${gradeConfig.votes} 次${frozenOf ? '、冻结的材料' : ''}`}，并行 ${jobs}，结果存 ${outPath}）`)
  let usd = 0
  let failed = 0
  const queue = [...todo]
  const worker = async () => {
    for (let record = queue.shift(); record; record = queue.shift()) {
      const state = states.get(record.messageId)
      try {
        const frozen = frozenOf?.get(record.messageId)
        const { material, evidence, parts } = frozen ? { material: frozen.material, evidence: frozen.evidence, parts: null } : await gradeInputOf({ record, verdict: state.judged.verdict, config, observations, states })
        if (rules === 'old' && !parts) throw new Error('旧规则对照组要现拉材料，不能和 --frozen 一起用')
        // 新规则走线上同一个入口（按配置：只标事实 / 整体打分、跑几次取多数）；旧规则对照组照旧单次套冻结的旧提示。
        const out = rules === 'old'
          ? await callClaudeJson({ prompt: buildOldGradePrompt(parts), model: config.twin?.gradeModel || 'claude-sonnet-5-5' }).then((result) => ({ grade: result.json, usd: result.usd, via: { mode: 'old', votes: 1 } }))
          : await gradeByConfig({ material, grade: gradeConfig })
        const row = { id: record.messageId, at: new Date().toISOString(), old: state.graded.grade, new: out.grade, evidence, usd: out.usd, via: out.via }
        appendFileSync(outPath, `${JSON.stringify(row)}\n`, { mode: 0o600 })
        have.set(row.id, row)
        usd += out.usd
        console.error(`  ✓ ${record.messageId.slice(-8)} ${gradeDigest(row.old).how} → ${gradeDigest(row.new).how}`)
      } catch (error) {
        failed += 1
        console.error(`  ✗ ${record.messageId.slice(-8)} ${String(error?.message || error).slice(0, 160)}`)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(jobs, todo.length) }, worker))
  const rows = targets.map((record) => have.get(record.messageId)).filter(Boolean)
  const report = renderRegradeReport({ states, rows, labels: readTwinLabels(), range, observations })
  if (argv.includes('--json')) console.log(JSON.stringify({ before: report.before, after: report.after, changed: report.changed, rows: rows.length, failed, usd }, null, 2))
  else console.log([...report.lines, '', `这次花费 $${usd.toFixed(2)}，失败 ${failed} 条（失败的再跑一遍会接着补）`].join('\n'))
}
