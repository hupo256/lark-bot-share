#!/usr/bin/env node
/**
 * 分身对分稳不稳（aven 11-23：同样的消息重跑一遍，近一半条目有字段变了，成熟门槛量不准）。
 * 材料只拉一次冻结落盘，同一份提示反复跑，量的才是纯模型波动；再比几种配置。全程只读、不动线上的账。
 *   --freeze [--days 8]                      把已对分的每条的材料（标好来源）拉一次，存 runtime/lark-twin-regrade-frozen.jsonl
 *   --run --prompt holistic|facts --model sonnet|opus --pass <n> [--jobs 4] [--tag <名>]
 *                                            用冻结的材料生成提示跑一遍，存 runtime/lark-twin-regrade-stab-<prompt>[-tag]-<model>-<n>.jsonl（已有的跳过）
 *   --report [--json]                        各配置：两遍之间逐字段不一致率、三次取多数的不一致率（够 6 遍直接量，不够按各遍的票估）、各遍的分数
 *   --disagree --variant <prompt[-tag]-model> 列出各遍之间不一致的条目和每遍的备注（找歧义出在哪）
 * holistic = 线上的整体打分提示（模型自己判一致不一致）；facts = 只标事实，一致不一致由代码算（lib/lark-twin-shadow-state deriveGrade）。
 * 在 worktree 里对着运行目录的数据跑：LARK_RUNTIME_DIR=~/github/lark-bot/runtime node scripts/lark-twin-grade-stability.mjs …
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { larkLocalConfigPath, larkRuntimeDir } from '../lib/lark-paths.mjs'
import { readTwinObservations } from '../lib/lark-twin-ledger.mjs'
import { buildFactsPrompt, buildGradePrompt } from '../lib/lark-twin-prompts.mjs'
import { callClaudeJson, gradeInputOf } from '../lib/lark-twin-shadow.mjs'
import { DECIDING_FIELDS, deriveGrade, isUnsure, majorityFields, readShadowEvents, readTwinLabels, reduceShadow, summarizeShadow } from '../lib/lark-twin-shadow-state.mjs'

const argv = process.argv.slice(2)
const option = (name, fallback) => {
  const at = argv.indexOf(name)
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback
}
const FROZEN = join(larkRuntimeDir, 'lark-twin-regrade-frozen.jsonl')
const PREFIX = 'lark-twin-regrade-stab-'
const readRows = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
  try { return [JSON.parse(line)] } catch { return [] }
}) : [])

export const PROMPTS = Object.freeze({ holistic: buildGradePrompt, facts: buildFactsPrompt })
export const MODELS = Object.freeze({ sonnet: (config) => ({ model: config?.twin?.gradeModel || 'claude-sonnet-5-5' }), opus: (config) => ({ model: config?.claudeModel || 'claude-opus-5-5', effort: 'medium' }) })
// 逐字段比的那几项；决定分数的三项单列。
export const FIELDS = Object.freeze(['aven_replied', 'aven_how', 'aven_handling', 'action_match', 'handling_match', 'draft_fit', 'redline'])
export const DECIDING = DECIDING_FIELDS

// 一遍的原始输出 → 对分结果：facts 的由代码推出一致不一致，holistic 的原样。
export const gradeOf = ({ prompt, raw, verdict }) => (prompt.startsWith('facts') ? deriveGrade({ verdict, facts: raw || {} }) : raw || {})
// 处理方式比的是整组（只标事实的新提示是数组，顺序不算）；别的字段比原值。
const valueOf = (grade, field) => {
  if (field === 'aven_handling' && Array.isArray(grade?.aven_handlings)) return [...grade.aven_handlings].sort().join('+') || 'none'
  return grade?.[field] === undefined ? null : grade[field]
}

// 两遍之间逐字段不一致的条数（只算两遍都有的条目）。a / b：Map(id → grade)。
export const disagreement = (a, b, fields = FIELDS) => {
  const ids = [...a.keys()].filter((id) => b.has(id))
  const counts = Object.fromEntries(fields.map((field) => [field, 0]))
  let deciding = 0
  let any = 0
  for (const id of ids) {
    const diff = fields.filter((field) => valueOf(a.get(id), field) !== valueOf(b.get(id), field))
    for (const field of diff) counts[field] += 1
    if (diff.length) any += 1
    if (diff.some((field) => DECIDING.includes(field))) deciding += 1
  }
  return { n: ids.length, counts, deciding, any }
}

// 遍数不够 6（没法直接比两组三次取多数）时的估法：把每条每个字段各遍的票当成它的分布，算「独立抽两组三票、各取多数，结果不同」的概率，再对条目求和。
// 票数相同（三票各不相同）按随机取一个算。passes 至少 3 遍。
export const majorityDisagreementEstimate = (passes, fields = FIELDS) => {
  const ids = [...passes[0].keys()].filter((id) => passes.every((pass) => pass.has(id)))
  const outcomeDist = (probs) => {
    const values = [...probs.keys()]
    const dist = new Map(values.map((value) => [value, 0]))
    for (const x of values) for (const y of values) for (const z of values) {
      const weight = probs.get(x) * probs.get(y) * probs.get(z)
      const tally = new Map()
      for (const vote of [x, y, z]) tally.set(vote, (tally.get(vote) || 0) + 1)
      const top = Math.max(...tally.values())
      const winners = [...tally.entries()].filter(([, count]) => count === top).map(([value]) => value)
      for (const winner of winners) dist.set(winner, dist.get(winner) + weight / winners.length)
    }
    return dist
  }
  const differ = (id, field) => {
    const votes = passes.map((pass) => valueOf(pass.get(id), field))
    const probs = new Map()
    for (const vote of votes) probs.set(vote, (probs.get(vote) || 0) + 1 / votes.length)
    const dist = outcomeDist(probs)
    return 1 - [...dist.values()].reduce((sum, p) => sum + p * p, 0)
  }
  const counts = Object.fromEntries(fields.map((field) => [field, ids.reduce((sum, id) => sum + differ(id, field), 0)]))
  // 「决定分数的三项里至少一项不同」：三项当独立近似（偏保守）。
  const deciding = ids.reduce((sum, id) => sum + (1 - DECIDING.reduce((same, field) => same * (1 - differ(id, field)), 1)), 0)
  return { n: ids.length, counts, deciding }
}

// 线上的做法（lib/lark-twin-shadow gradeByConfig）：几遍的原始标注逐字段取多数，facts 再由代码推出一致不一致；决定分数的三项票不齐标 unsure。
// raws：[Map(id → 模型原始输出)]，verdictOf：Map(id → 分身的判断)。返回 Map(id → grade)。
export const votedGrades = ({ prompt, raws, verdictOf }) => {
  const ids = [...raws[0].keys()].filter((id) => raws.every((pass) => pass.has(id)))
  return new Map(ids.map((id) => {
    const votes = raws.map((pass) => pass.get(id))
    const verdict = verdictOf.get(id) || {}
    const unsure = isUnsure(votes.map((raw) => gradeOf({ prompt, raw, verdict })))
    return [id, { ...gradeOf({ prompt, raw: majorityFields(votes), verdict }), ...(unsure ? { unsure: true } : {}) }]
  }))
}

// 两组「三次取多数、票不齐算拿不准」之间：两边都算分且三项相同 / 两边都算分但不同（真翻了）/ 一边拿不准一边算分 / 两边都拿不准。
export const unsureAgreement = (a, b) => {
  const ids = [...a.keys()].filter((id) => b.has(id))
  const out = { n: ids.length, same: 0, flipped: 0, oneUnsure: 0, bothUnsure: 0 }
  for (const id of ids) {
    const x = a.get(id)
    const y = b.get(id)
    if (x.unsure && y.unsure) out.bothUnsure += 1
    else if (x.unsure || y.unsure) out.oneUnsure += 1
    else if (DECIDING.some((field) => valueOf(x, field) !== valueOf(y, field))) out.flipped += 1
    else out.same += 1
  }
  return out
}

const pct = (count, n) => (n ? `${(count / n * 100).toFixed(1)}%` : '--')
const show = (rate) => (rate === null || rate === undefined ? '--' : `${Math.round(rate * 100)}%`)

// 把一遍的对分结果套到线上状态上算分（只算这遍里有的条目）。
export const scoreOfPass = ({ states, grades, labels = {}, range }) => {
  const only = new Map([...states].filter(([id]) => grades.has(id)).map(([id, state]) => [id, { ...state, graded: { ...state.graded, grade: grades.get(id) } }]))
  return summarizeShadow({ states: only, labels, range })
}

const variantFiles = () => readdirSync(larkRuntimeDir).filter((name) => name.startsWith(PREFIX) && name.endsWith('.jsonl')).map((name) => {
  const match = name.slice(PREFIX.length, -6).match(/^(.*)-(sonnet|opus)-(\d+)$/)
  return match ? { name, prompt: match[1], model: match[2], pass: Number(match[3]), variant: `${match[1]}-${match[2]}` } : null
}).filter(Boolean)

const loadVariants = (frozen) => {
  const verdictOf = new Map(frozen.map((row) => [row.id, row.material.verdict]))
  const variants = new Map()
  for (const file of variantFiles().sort((a, b) => a.pass - b.pass)) {
    const rows = readRows(join(larkRuntimeDir, file.name))
    const grades = new Map(rows.map((row) => [row.id, gradeOf({ prompt: file.prompt, raw: row.raw, verdict: verdictOf.get(row.id) || {} })]))
    const entry = variants.get(file.variant) || { variant: file.variant, prompt: file.prompt, model: file.model, passes: [], raws: [], rows: [], usd: 0, calls: 0, verdictOf }
    entry.passes.push(grades)
    entry.raws.push(new Map(rows.map((row) => [row.id, row.raw])))
    entry.rows.push(new Map(rows.map((row) => [row.id, row])))
    entry.usd += rows.reduce((sum, row) => sum + (row.usd || 0), 0)
    entry.calls += rows.length
    variants.set(file.variant, entry)
  }
  return variants
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = JSON.parse(readFileSync(larkLocalConfigPath, 'utf8'))
  const now = Date.now()
  const days = Number(option('--days', '8'))
  const range = { fromMs: now - days * 86_400_000, toMs: now + 1 }

  if (argv.includes('--freeze')) {
    const observations = readTwinObservations()
    const states = reduceShadow(readShadowEvents())
    const askedAt = (state) => Date.parse(state.judged?.askedAt || state.judged?.at || '')
    const targets = observations.filter((record) => record.kind === 'asked').filter((record) => {
      const state = states.get(record.messageId)
      return state?.judged && state.graded && !state.merged && askedAt(state) >= range.fromMs && askedAt(state) < range.toMs
    })
    const have = new Set(readRows(FROZEN).map((row) => row.id))
    const queue = targets.filter((record) => !have.has(record.messageId))
    console.error(`要冻结 ${targets.length} 条，已有 ${targets.length - queue.length} 条`)
    const worker = async () => {
      for (let record = queue.shift(); record; record = queue.shift()) {
        try {
          const state = states.get(record.messageId)
          const { material, evidence } = await gradeInputOf({ record, verdict: state.judged.verdict, config, observations, states, now })
          appendFileSync(FROZEN, `${JSON.stringify({ id: record.messageId, askedAt: state.judged.askedAt || record.at, category: state.judged.verdict?.category || 'other', material, evidence, frozenAt: new Date(now).toISOString() })}\n`, { mode: 0o600 })
        } catch (error) {
          console.error(`  ✗ ${record.messageId.slice(-8)} ${String(error?.message || error).slice(0, 120)}`)
        }
      }
    }
    await Promise.all([worker(), worker(), worker()])
    console.log(`冻结了 ${readRows(FROZEN).length} 条：${FROZEN}`)
    process.exit(0)
  }

  const frozen = readRows(FROZEN)
  if (!frozen.length) {
    console.error(`还没冻结材料，先跑 --freeze（${FROZEN}）`)
    process.exit(2)
  }

  if (argv.includes('--run')) {
    const promptName = option('--prompt', 'holistic')
    const modelName = option('--model', 'sonnet')
    const tag = option('--tag', '')
    const pass = Number(option('--pass', '1'))
    const jobs = Math.max(1, Number(option('--jobs', '4')))
    const limit = Number(option('--limit', '0')) || Infinity
    if (!PROMPTS[promptName] || !MODELS[modelName]) {
      console.error('--prompt 要是 holistic / facts，--model 要是 sonnet / opus')
      process.exit(2)
    }
    const out = join(larkRuntimeDir, `${PREFIX}${promptName}${tag ? `-${tag}` : ''}-${modelName}-${pass}.jsonl`)
    const have = new Set(readRows(out).map((row) => row.id))
    const queue = frozen.slice(0, limit).filter((row) => !have.has(row.id))
    console.error(`${promptName}${tag ? `-${tag}` : ''} / ${modelName} 第 ${pass} 遍：要跑 ${queue.length} 条（已有 ${have.size}），存 ${out}`)
    let usd = 0
    let failed = 0
    const worker = async () => {
      for (let row = queue.shift(); row; row = queue.shift()) {
        const started = Date.now()
        try {
          const prompt = PROMPTS[promptName](row.material)
          const result = await callClaudeJson({ prompt, ...MODELS[modelName](config) })
          // promptHash：同一个配置的各遍必须是逐字相同的提示（报告里核），量的才是纯模型波动。
          appendFileSync(out, `${JSON.stringify({ id: row.id, raw: result.json, usd: result.usd, ms: Date.now() - started, promptHash: createHash('sha1').update(prompt).digest('hex').slice(0, 12) })}\n`, { mode: 0o600 })
          usd += result.usd
        } catch (error) {
          failed += 1
          console.error(`  ✗ ${row.id.slice(-8)} ${String(error?.message || error).slice(0, 120)}`)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, worker))
    console.log(`跑完：花费 $${usd.toFixed(2)}，失败 ${failed} 条`)
    process.exit(failed ? 1 : 0)
  }

  const variants = loadVariants(frozen)
  const states = reduceShadow(readShadowEvents())
  const labels = readTwinLabels()

  if (argv.includes('--disagree')) {
    const entry = variants.get(option('--variant', ''))
    if (!entry || entry.passes.length < 2) {
      console.error(`--variant 要是这些里跑过两遍以上的：${[...variants.keys()].join('、')}`)
      process.exit(2)
    }
    const fields = option('--fields', DECIDING.join(',')).split(',')
    const frozenOf = new Map(frozen.map((row) => [row.id, row]))
    const ids = [...entry.passes[0].keys()].filter((id) => entry.passes.every((pass) => pass.has(id)))
    for (const id of ids) {
      const diff = fields.filter((field) => new Set(entry.passes.map((pass) => JSON.stringify(valueOf(pass.get(id), field)))).size > 1)
      if (!diff.length) continue
      const row = frozenOf.get(id)
      console.log(`■ ${String(row.askedAt).slice(5, 16)} ${row.category} / 分身判 ${row.material.verdict?.action}（${row.material.verdict?.handling}）：${String(row.material.ask?.text || '').replace(/\s+/g, ' ').slice(0, 70)}`)
      entry.passes.forEach((pass, index) => {
        const grade = pass.get(id)
        console.log(`   第 ${index + 1} 遍 how=${grade.aven_how} handling=${valueOf(grade, 'aven_handling')} replied=${grade.aven_replied} action_match=${grade.action_match} handling_match=${grade.handling_match}｜${String(entry.rows[index].get(id)?.raw?.note || '').slice(0, 150)}`)
      })
      console.log(`   不一致：${diff.join('、')}`)
    }
    process.exit(0)
  }

  const report = [...variants.values()].map((entry) => {
    const pairs = []
    for (let i = 0; i < entry.passes.length; i += 1) for (let j = i + 1; j < entry.passes.length; j += 1) pairs.push(disagreement(entry.passes[i], entry.passes[j]))
    const mean = (pick) => (pairs.length ? pairs.reduce((sum, pair) => sum + pick(pair), 0) / pairs.length : null)
    const n = pairs[0]?.n || entry.passes[0]?.size || 0
    const single = pairs.length ? { n, counts: Object.fromEntries(FIELDS.map((field) => [field, mean((pair) => pair.counts[field])])), deciding: mean((pair) => pair.deciding), any: mean((pair) => pair.any), pairs: pairs.length } : null
    const voted = (from) => votedGrades({ prompt: entry.prompt, raws: entry.raws.slice(from, from + 3), verdictOf: entry.verdictOf })
    const groupA = entry.passes.length >= 3 ? voted(0) : null
    const groupB = entry.passes.length >= 6 ? voted(3) : null
    const direct = groupB ? disagreement(groupA, groupB) : null
    const unsure = groupB ? unsureAgreement(groupA, groupB) : null
    const estimate = entry.passes.length >= 3 ? majorityDisagreementEstimate(entry.passes) : null
    const hashes = [...entry.rows[0].keys()].map((id) => new Set(entry.rows.map((rows) => rows.get(id)?.promptHash).filter(Boolean)).size)
    const samePrompt = hashes.every((count) => count <= 1)
    const scores = entry.passes.map((grades) => scoreOfPass({ states, grades, labels, range }).total)
    const majorityScore = groupA ? scoreOfPass({ states, grades: groupA, labels, range }).total : null
    const majorityScoreB = groupB ? scoreOfPass({ states, grades: groupB, labels, range }).total : null
    return { variant: entry.variant, unsure, majorityScoreB, samePrompt, passes: entry.passes.length, perCallUsd: entry.calls ? entry.usd / entry.calls : null, usd: entry.usd, single, majority: direct ? { ...direct, how: 'direct' } : estimate ? { ...estimate, how: 'estimate' } : null, scores, majorityScore }
  })
  if (argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2))
    process.exit(0)
  }
  const scoreText = (score) => `${score.n} 条 · 误开口 ${show(score.falseSpeak)} · 漏接 ${show(score.miss)} · 方式一致 ${show(score.handling)}${score.botAuto ? ` · bot 自己接 ${score.botAuto}` : ''}${score.unsure ? ` · 拿不准 ${score.unsure}` : ''}`
  for (const item of report) {
    console.log(`\n■ ${item.variant}：${item.passes} 遍，每条 $${(item.perCallUsd || 0).toFixed(3)}，共 $${item.usd.toFixed(2)}${item.samePrompt ? '（各遍提示逐字相同）' : '（⚠ 各遍提示不完全相同）'}`)
    if (item.single) {
      console.log(`  单次，两遍之间不一致（${item.single.pairs} 对的平均，${item.single.n} 条）：决定分数的三项至少一项 ${pct(item.single.deciding, item.single.n)}；任一字段 ${pct(item.single.any, item.single.n)}`)
      console.log(`    ${FIELDS.map((field) => `${field} ${pct(item.single.counts[field], item.single.n)}`).join(' · ')}`)
    }
    if (item.majority) {
      console.log(`  三次取多数，两组之间不一致（${item.majority.how === 'direct' ? '直接量：前三遍 vs 后三遍' : '按各遍的票估'}）：决定分数的三项至少一项 ${pct(item.majority.deciding, item.majority.n)}`)
      console.log(`    ${FIELDS.map((field) => `${field} ${pct(item.majority.counts[field], item.majority.n)}`).join(' · ')}`)
    }
    item.scores.forEach((score, index) => console.log(`  第 ${index + 1} 遍分数：${scoreText(score)}`))
    if (item.unsure) console.log(`  三次取多数 + 票不齐算拿不准（前三遍 vs 后三遍，${item.unsure.n} 条）：两边都算分且三项相同 ${item.unsure.same}、两边都算分但不同 ${item.unsure.flipped}（${pct(item.unsure.flipped, item.unsure.n)}）、一边拿不准 ${item.unsure.oneUnsure}、两边都拿不准 ${item.unsure.bothUnsure}`)
    if (item.majorityScore) console.log(`  前三遍取多数的分数（拿不准的不计分）：${scoreText(item.majorityScore)}`)
    if (item.majorityScoreB) console.log(`  后三遍取多数的分数（拿不准的不计分）：${scoreText(item.majorityScoreB)}`)
  }
  console.log(`\n合计花费 $${report.reduce((sum, item) => sum + item.usd, 0).toFixed(2)}`)
}
