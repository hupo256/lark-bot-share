#!/usr/bin/env node
/**
 * 回归题候选 → 题库（aven 12-08，docs/plan/plan-fixture-audit-2026-12-08.md 第 6 节）：记乌龙带 --message 时冻结的那次原样输入
 *（lib/lark-fixture-candidates），修的人只补出过错的那个字段，写进 __tests__/fixtures/intake-real-1208.json。
 *   node scripts/lark-fixture-candidate.mjs --list
 *   node scripts/lark-fixture-candidate.mjs <id> --expect '{"<字段>": <对的值>}' [--note "<那次怎么错的，带需求号和人>"] [--case-id <题 id>] [--fixture <文件>]
 * open_id 换成 ou_personN（接着题库里已有的编号）；负责人本人由 fromPrincipal 表达，回放时按运行配置补。
 * 分身的候选（kind=twin）还没有回放台，先留在 runtime/lark-fixture-candidates/，不进题库。
 * 进了题库照「验证方式」真跑一遍回归集（node scripts/lark-replay-intake.mjs --live --show，前台的加 --front）。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { listCandidates, readCandidate } from '../lib/lark-fixture-candidates.mjs'
import { fixtureCaseOf, redactOpenIds } from '../lib/lark-intake-replay.mjs'
import { larkBotRoot } from '../lib/lark-paths.mjs'

const USAGE = "用法：node scripts/lark-fixture-candidate.mjs --list；或 <id> --expect '{\"字段\": 值}' [--note \"…\"] [--case-id <题 id>] [--fixture <文件>]"

export const parseArgs = (argv) => {
  const out = { list: false, id: null }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key === '--list') out.list = true
    else if (['--expect', '--note', '--case-id', '--fixture'].includes(key)) out[key.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[(i += 1)]
    else if (!key.startsWith('--') && !out.id) out.id = key
    else return { error: `不认识的参数：${key}` }
  }
  return out
}

// 候选 + 期望 → 题（打码后），以及加进题库后的整份内容；同 id 的题已在就报错。
export const addCase = ({ fixture, candidate, expected, note = '', caseId = null }) => {
  if (candidate.kind !== 'front') throw new Error(`这是${candidate.kind === 'twin' ? '分身' : candidate.kind}的候选，还没有回放台，先留在 ${candidate.path || 'runtime/lark-fixture-candidates/'}`)
  const raw = fixtureCaseOf({ record: candidate.record, expected, note, source: `runtime/lark-front-shadow.jsonl（${candidate.record.id}，${candidate.record.at}，前台当时输入；乌龙 ${candidate.incident?.id || '?'} 冻结）` })
  const item = JSON.parse(redactOpenIds(JSON.stringify({ ...raw, id: caseId || raw.id }), { taken: JSON.stringify(fixture) }))
  if ((fixture.cases || []).some((existing) => existing.id === item.id)) throw new Error(`题库里已经有 ${item.id}`)
  return { item, fixture: { ...fixture, cases: [...(fixture.cases || []), item] } }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2))
  if (args.error || (!args.list && !args.id)) {
    console.error(`${args.error || '缺候选 id'}\n${USAGE}`)
    process.exit(2)
  }
  if (args.list) {
    const rows = listCandidates()
    if (!rows.length) console.log('没有候选')
    for (const row of rows) console.log(`${row.frozenAt}  ${row.kind === 'front' ? '前台' : '分身'}  ${row.record?.id}  ${row.incident?.what || ''}  ${row.path}`)
    process.exit(0)
  }
  const candidate = readCandidate(args.id)
  if (!candidate) {
    console.error(`找不到候选 ${args.id}（node scripts/lark-fixture-candidate.mjs --list 看有哪些）`)
    process.exit(2)
  }
  let expected
  try {
    expected = JSON.parse(args.expect || '')
  } catch {
    console.error(`--expect 要一段 JSON（只写那次出错的字段）\n${USAGE}`)
    process.exit(2)
  }
  const fixturePath = args.fixture || join(larkBotRoot, '__tests__', 'fixtures', 'intake-real-1208.json')
  try {
    const { item, fixture } = addCase({ fixture: JSON.parse(readFileSync(fixturePath, 'utf8')), candidate, expected, note: args.note || '', caseId: args.caseId })
    writeFileSync(fixturePath, `${JSON.stringify(fixture, null, 1)}\n`)
    console.log(`加进题库：${item.id}（期望 ${Object.keys(expected).join('、')}）→ ${fixturePath}\n接着真跑一遍：node scripts/lark-replay-intake.mjs --live --show（前台的加 --front）`)
  } catch (error) {
    console.error(String(error?.message || error))
    process.exit(2)
  }
}
