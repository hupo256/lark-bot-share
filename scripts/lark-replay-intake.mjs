#!/usr/bin/env node
/**
 * 前台 / 分类回放：拿真实消息核「读懂了没有」（aven 12-08 起只留真实消息，docs/plan/plan-fixture-audit-2026-12-08.md）。
 *   node scripts/lark-replay-intake.mjs [--fixture __tests__/fixtures/intake-real-1208.json] [--live] [--front] [--set <组>] [--conc 8] [--show|--show-all] [--json] [--out <文件>] [--parent <提交>] [--no-ledger] [--config <运行配置>]
 * 题库默认是 __tests__/fixtures/intake-real-1208.json：题面是 bot 当时拼好的输入（每题 source 写出处），expected 只写那次出过错的字段；
 * fixture 带 onlyListed: true 时只比写出来的字段（没写的 social / command / qaCases 不再按默认值核，lib/lark-intake-replay judgeIntakeCase）。
 * 不带 --live 只核每条都能拼出前台提示；--live 真跑前台（lib/lark-front-desk，一趟读懂 + 写工作单 + 写好回话，模型 / 强度按 frontDesk.model / effort），带 persona。
 * 旧分类器 12-09 下线，--front 照收、不带也是前台。--show / --show-all 时 reply 就是前台写好的那句。
 * --out <文件>：逐条结果另存 JSON（前台回话盲评 scripts/lark-front-voice-eval.mjs 读它）。
 *
 * 回放闸（aven 12-09 去棘轮，lib/lark-replay-gate，docs/plan/plan-no-ratchet-2026-12-09.md）：--live 跑完自动做，不再有基线、没有 --update-baseline：
 *   · 逐题记账（__tests__/fixtures/replay-ledger.json，随提交进仓库）：上次过、题没改、这次挂的「翻转」题，本次再跑两遍 + 父提交跑两遍
 *    （父提交默认 = 和 acme-stable 的分叉点；没分叉时运行目录有改动取 HEAD、否则 HEAD~1；--parent <提交> 指定）。本次两遍都挂、父提交过 = 这次弄坏的，退出码 2。
 *   · 挂着的题记欠账、每次列出带天数（体检超 7 天点名），不拦；新题、改过的题不算翻转。
 *   · 固定上限（lib/lark-metric-caps，只能负责人在运行配置里改）：前台每条输入 token 中位、一趟花费、一趟用时，超了退出码 2，先清理（合并 / 删题、删过期规则）。
 *   · --no-ledger：只看不记账（试跑）。从 worktree 跑记得 --config 指到运行目录的 runtime/lark-bot.local.json。
 *
 * 按需读（11-23，docs/plan/plan-context-2026-11-23.md 2.2）：前台的本条提示带【还能读什么】。回放不碰本机真实的存档 / 档案：
 * 每题的目录指到 fixture 目录——题目写了 read: { mirror, cache, chatId, project }（相对 fixture 文件所在目录）就用它的，没写用
 * __tests__/fixtures/front-read/default（一个会话存档，和题目无关：验「默认材料够就不读」）。read.now 定「当时」。附件 localPath 写相对路径的同样相对 fixture 目录。
 * expected.reads { min, max } 比读了几次、expected.mentions 比读懂没有（见 lib/lark-intake-replay）；跑完打印按需读的次数分布和耗时。
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import { larkBotRoot, larkLocalConfigPath, larkRuntimeDir } from '../lib/lark-paths.mjs'
import { FLIP_BLOCKS, FLIP_RECHECKS, debtOf, flipsOf, judgeFlip, ledgerKeyOf, nextLedgerCases, replayCapsCheck } from '../lib/lark-replay-gate.mjs'
import { readReplayLedger, writeReplayLedger } from '../lib/lark-replay-ledger.mjs'
import { loadReplayConfig, runCases } from './lark-replay-cases.mjs'

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const value = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
for (const gone of ['--baseline', '--update-baseline', '--tolerance']) {
  if (flag(gone)) {
    console.error(`${gone} 已撤（aven 12-09 去棘轮）：--live 跑完自动按逐题账看翻转、按固定上限看快 / 省，见脚本头注释`)
    process.exit(2)
  }
}
const fixturePath = resolve(value('--fixture', join(larkBotRoot, '__tests__', 'fixtures', 'intake-real-1208.json')))
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'))
const live = flag('--live')
const asJson = flag('--json')
// 旧分类器 12-09 下线：只剩前台，--front 照收（不带也按前台跑；逐题账的键仍按前台记）。
const front = true
const configPath = resolve(value('--config', larkLocalConfigPath))
if (!fixture.regression) {
  console.error(`${fixturePath} 不是回归集（缺 regression: true）`)
  process.exit(1)
}

const localConfig = await loadReplayConfig({ configPath, model: value('--model', null), effort: value('--effort', null) })
const conc = Math.max(1, Number(value('--conc', 8)))
// --set <名字>：只跑这一组（新加的样本先单独跑）
const onlySet = value('--set', null)
const cases = fixture.cases.filter((item) => !onlySet || item.set === onlySet)
const t0 = Date.now()
const rows = await runCases({ fixturePath, fixture, cases, live, front, conc, localConfig })
const wallMs = Date.now() - t0
const failed = rows.filter((row) => !row.ok).length

const median = (values) => { const v = values.filter(Number.isFinite).sort((a, b) => a - b); return v.length ? v[Math.floor((v.length - 1) / 2)] : null }
const sec = (ms) => (Number.isFinite(ms) ? (ms / 1000).toFixed(1) : '-')
const sumUsd = (list) => list.map((row) => row.usd).filter(Number.isFinite).reduce((a, b) => a + b, 0)
const costLine = (list) => {
  const usd = list.map((row) => row.usd).filter(Number.isFinite).sort((a, b) => a - b)
  if (!usd.length) return '花费没读到'
  return `花费合计 $${sumUsd(list).toFixed(3)}、每条均 $${(sumUsd(list) / usd.length).toFixed(4)}、中位 $${usd[Math.floor((usd.length - 1) / 2)].toFixed(4)}`
}
// 按需读的统计：读了几次的分布、读了的 / 没读的各自耗时中位、超限重跑几条。
const readLine = (list) => {
  const done = list.filter((row) => Array.isArray(row.lookups))
  const counts = {}
  for (const row of done) counts[row.lookups.length] = (counts[row.lookups.length] || 0) + 1
  const read = done.filter((row) => row.lookups.length)
  const dist = Object.entries(counts).sort((a, b) => a[0] - b[0]).map(([n, c]) => `${n} 次 ${c} 条`).join('、')
  return `按需读：${dist || '没有记录'}（中位 ${median(done.map((row) => row.lookups.length)) ?? '-'} 次）；耗时中位 没读的 ${sec(median(done.filter((row) => !row.lookups.length).map((row) => row.ms)))}s、读了的 ${sec(median(read.map((row) => row.ms)))}s；读超限重跑 ${done.filter((row) => row.readOverrun).length} 条${read.length ? `；读了的：${read.map((row) => `${row.id}×${row.lookups.length}`).join('、')}` : ''}`
}

if (live && !asJson) {
  const ms = rows.map((row) => row.ms).filter(Number.isFinite).sort((a, b) => a - b)
  const at = (p) => sec(ms[Math.min(ms.length - 1, Math.floor(p * (ms.length - 1) + 0.5))])
  const { frontDeskModelOf } = await import('../lib/lark-front-desk.mjs')
  const fm = frontDeskModelOf(localConfig)
  const label = `前台：${fm.model} / ${fm.effort}`
  console.log(`${label}，并发 ${conc}；耗时中位 ${at(0.5)}s、P90 ${at(0.9)}s；${costLine(rows)}`)
  if (front) console.log(readLine(rows))
}
if (value('--out', null)) writeFileSync(value('--out', null), JSON.stringify({ front, fixture: fixturePath, rows }, null, 1), { mode: 0o600 })

// 父提交：--parent 指定；否则和 acme-stable 的分叉点（在分支上改的）；没分叉时运行目录有改动取 HEAD，否则 HEAD~1（刚提交 / 刚合进来的）。
const git = (...gitArgs) => execFileSync('git', ['-C', larkBotRoot, ...gitArgs], { encoding: 'utf8' }).trim()
const parentRef = () => {
  if (value('--parent', null)) return git('rev-parse', '--verify', `${value('--parent', null)}^{commit}`)
  const head = git('rev-parse', 'HEAD')
  let base = null
  try { base = git('merge-base', 'HEAD', 'acme-stable') } catch {}
  if (base && base !== head) return base
  return git('status', '--porcelain', '--untracked-files=no').length ? head : git('rev-parse', 'HEAD~1')
}
// 在父提交的临时 worktree 里跑这几题两遍：把现在的 scripts/lark-replay-cases.mjs 拷进去（只 import 各版本都有的 lib 导出），运行态和这一趟用同一个目录（人设等，两边一样才比得了）。
const runOnParent = (ids, ref) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'lark-replay-parent-'))
  try {
    execFileSync('git', ['-C', larkBotRoot, 'worktree', 'add', '--detach', dir, ref], { stdio: 'ignore' })
    copyFileSync(join(larkBotRoot, 'scripts', 'lark-replay-cases.mjs'), join(dir, 'scripts', 'lark-replay-cases.mjs'))
    const out = execFileSync(process.execPath, [join(dir, 'scripts', 'lark-replay-cases.mjs'), '--fixture', fixturePath, '--ids', ids.join(','), '--repeat', String(FLIP_RECHECKS), '--live', ...(front ? ['--front'] : []), '--conc', String(conc), '--config', configPath], { encoding: 'utf8', env: { ...process.env, LARK_RUNTIME_DIR: larkRuntimeDir }, maxBuffer: 64 << 20, timeout: 15 * 60_000 })
    return JSON.parse(out.trim().split('\n').at(-1)).rows
  } catch (error) {
    console.log(`父提交 ${ref.slice(0, 8)} 没跑起来：${String(error?.stderr || error?.message || error).slice(0, 300)}`)
    return null
  } finally {
    try { execFileSync('git', ['-C', larkBotRoot, 'worktree', 'remove', '--force', dir], { stdio: 'ignore' }) } catch {}
  }
}

let gateFailed = false
const gate = { flips: {}, debt: [], caps: null }
if (live) {
  const ledger = readReplayLedger()
  const key = ledgerKeyOf({ fixtureName: basename(fixturePath), front })
  const prior = ledger.cases[key] || {}
  const flips = flipsOf({ cases, rows, prior })
  const lines = []
  if (flips.length) {
    const ref = parentRef()
    const recheck = await runCases({ fixturePath, fixture, cases: cases.filter((item) => flips.includes(item.id)), live, front, conc, repeat: FLIP_RECHECKS, localConfig })
    const stillFailing = flips.filter((id) => !recheck.some((row) => row.id === id && row.ok))
    const parentRows = stillFailing.length ? runOnParent(stillFailing, ref) : []
    for (const id of flips) {
      const verdict = judgeFlip({ current: recheck.filter((row) => row.id === id).map((row) => row.ok), parent: parentRows === null ? null : parentRows.filter((row) => row.id === id).map((row) => row.ok) })
      gate.flips[id] = verdict
      if (FLIP_BLOCKS[verdict]) gateFailed = true
      const word = { regression: '✗ 这次改动弄坏的（本次两遍都挂，父提交过）', unknown: '✗ 判不了（父提交没跑起来），手看', flaky: '✓ 波动（本次再跑过了），照记过', 'parent-fails': '· 父提交也挂，不是这次改的，记欠账' }[verdict]
      lines.push(`${word}：${id}（${rows.find((row) => row.id === id)?.mismatches?.join('；') || ''}）`)
    }
    lines.push(`翻转复核：本次 ${recheck.length} 条 + 父提交 ${parentRows?.length || 0} 条（父提交 ${ref.slice(0, 8)}），花费另计 $${(sumUsd(recheck) + sumUsd(parentRows || [])).toFixed(3)}`)
  }
  const next = { ...ledger, cases: { ...ledger.cases, [key]: nextLedgerCases({ cases, rows, prior, flipVerdicts: gate.flips, commit: (() => { try { return git('rev-parse', '--short', 'HEAD') } catch { return null } })(), full: !onlySet }) } }
  gate.debt = debtOf({ ledger: { cases: { [key]: next.cases[key] } } })
  if (gate.debt.length) lines.push(`欠账 ${gate.debt.length} 道（挂着、不拦；超 7 天体检点名）：${gate.debt.map((item) => `${item.id} ${item.days} 天`).join('、')}`)
  gate.caps = replayCapsCheck({ rows, wallMs, front, localConfig })
  if (!gate.caps.ok) gateFailed = true
  lines.push(...gate.caps.lines)
  if (!gate.caps.ok) lines.push('超了固定上限：先清理（合并重复的题、删守的规则已不在的题、删过期规则），再提速；上限不随结果改，要动只能负责人在运行配置 metricCaps 里改。')
  if (!flag('--no-ledger')) writeReplayLedger(next)
  if (!asJson) console.log(`\n回放闸（${key}${flag('--no-ledger') ? '，--no-ledger 没记账' : '，已记账 __tests__/fixtures/replay-ledger.json'}）：\n${lines.join('\n')}`)
}

if (asJson) console.log(JSON.stringify({ failed, rows, gate }, null, 2))
else {
  for (const row of rows.filter((r) => !r.ok)) console.log(`✗ ${row.id} [${row.set}] ${row.mismatches?.join('；') || ''}  ${row.text || ''}${flag('--show') && row.got ? `\n    ${JSON.stringify(row.got)}` : ''}`)
  // --show-all：每条都把读出来的局面打出来（看解读质量，不只看过没过）
  if (flag('--show-all')) for (const row of rows.filter((r) => r.ok && r.got)) console.log(`✓ ${row.id} ${JSON.stringify(row.got)}`)
  console.log(`${rows.length - failed}/${rows.length} 通过${live ? '（真跑）' : '（只核提示能拼出来；加 --live 真跑）'}`)
}
// 真跑：挂着的题记欠账不拦，只有翻转弄坏的 / 判不了的 / 超固定上限的退出码 2。只核提示：拼不出来的退出码 1。
process.exit(live ? (gateFailed ? 2 : 0) : failed ? 1 : 0)
