#!/usr/bin/env node
// 终检各道检查的账（lib/lark-check-ledger，aven 11-27）：看每道检查跑了几次、没过几次、拦了几次、拦错几次。
// usage: node scripts/lark-check-ledger.mjs            打印近 30 天的汇总和现在被自动降级的检查
//        node scripts/lark-check-ledger.mjs --backfill  把审计目录里已有的终检回执补记进账（记账上线之前跑的那些；已记过的任务代次不重复记）
//        node scripts/lark-check-ledger.mjs --verdict <检查> <改动> real|stale|env [说明]
//            给一条没过的记判定（拦下的和只记的都要判）：real 真问题（改了业务代码才过）/ stale 用例或检查过期 / env 环境、数据。
//            被拦下的那次判成 stale / env 就是拦错，这道检查自动降成只记 14 天（lib/lark-check-policy 文件头）。
//            <改动> 是账上那行的 diffHash，可以只给前缀；历史用例是「用例名@合并提交前 8 位」。没判的在汇总下面列着，带现成的命令、账上记的原因和全文路径。
// 12-09 D4 起能拦的只剩提交前提和当面定过的几道，账不再决定谁够格拦：「现在」那列照检查表写（拦 / 交回去改、还红照常提交 / 只记）。
// 「跑」按次算：终检一行一次；构建期间跑历史用例（ship-regression）一次发版算一次。一行结果都没出的那次记「没跑成」，不算跑过。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { appendLedgerRows, appendVerdict, demotedChecksOf, ledgerRowsOf, readLedger, summarizeLedger, unjudgedOf, VERDICTS } from '../lib/lark-check-ledger.mjs'
import { basisOf, CHECK_POLICY, enforceOf } from '../lib/lark-check-policy.mjs'
import { larkRuntimeDir } from '../lib/lark-paths.mjs'

const auditsDir = join(larkRuntimeDir, 'lark-audits')
const backfill = () => {
  const seen = new Set(readLedger().map((row) => `${row.taskId}|${row.epoch}`))
  const rows = []
  for (const project of readdirSync(auditsDir)) {
    const dir = join(auditsDir, project)
    if (!statSync(dir).isDirectory()) continue
    for (const name of readdirSync(dir).filter((file) => /-e\d+\.json$/.test(file))) {
      let record
      try { record = JSON.parse(readFileSync(join(dir, name), 'utf8')) } catch { continue }
      const receipt = record?.finalVerification
      if (!receipt?.checks?.length || seen.has(`${record.taskId}|${record.epoch || 0}`)) continue
      // 当时没有检查表：回执里没标 enforce 的都是真拦了的（block）
      rows.push(...ledgerRowsOf({ taskId: record.taskId, epoch: record.epoch || 0, receipt, at: receipt.generatedAt || record.updatedAt, evidence: join(dir, name) }))
    }
  }
  rows.sort((a, b) => String(a.at).localeCompare(String(b.at)))
  console.log(`补记 ${appendLedgerRows(rows)} 行`)
}

const verdictAt = process.argv.indexOf('--verdict')
if (verdictAt > -1) {
  const [id, diffHash, verdict, ...note] = process.argv.slice(verdictAt + 1)
  const done = id && diffHash ? appendVerdict({ id, diffHash, verdict, note: note.join(' ') }) : { ok: false, error: '用法：--verdict <检查> <改动> real|stale|env [说明]' }
  if (!done.ok) {
    console.error(done.error)
    process.exit(2)
  }
  console.log(`记了：${done.row.id} ${done.row.diffHash} → ${VERDICTS[done.row.verdict]}`)
}
if (process.argv.includes('--backfill')) backfill()
const rows = readLedger()
const demoted = demotedChecksOf(rows)
const MODE = { block: '拦', fix: '交回去改、还红照常提交', note: '只记' }
const nowOf = (id) => demoted.includes(id)
  ? '只记（拦错过，自动降级）'
  : enforceOf(id, { demoted }) === 'block' ? `拦（${basisOf(id) === 'precondition' ? '提交的前提' : '当面定过'}）` : MODE[enforceOf(id, { demoted })]
console.log('检查            跑    没过  拦    拦错  真问题  不是  没判  没跑成  现在')
for (const item of summarizeLedger(rows)) {
  const now = nowOf(item.id)
  console.log(`${item.id.padEnd(16)}${[item.runs, item.failed, item.blocked, item.falseBlocks].map((n) => String(n).padEnd(6)).join('')}${String(item.real).padEnd(8)}${String(item.notReal).padEnd(6)}${String(item.unjudged).padEnd(6)}${String(item.notRun).padEnd(8)}${now}`)
}
// 表里能拦、近 30 天账上一次都没有的：也列出来，免得以为没在拦
const shownIds = new Set(summarizeLedger(rows).map((item) => item.id))
const silent = Object.keys(CHECK_POLICY).filter((id) => CHECK_POLICY[id].level === 'block' && !shownIds.has(id))
if (silent.length) {
  console.log('\n能拦、近 30 天账上没有的：')
  for (const id of silent) console.log(`  ${id.padEnd(16)}${nowOf(id)}`)
}
const open = unjudgedOf(rows)
if (open.length) {
  console.log('\n没过、还没判的（拦下的和只记的都要判，谁处理谁记：real 真问题 / stale 用例或检查过期 / env 环境、数据；拦下的判成 stale / env 算拦错）：')
  for (const row of open) {
    console.log(`  ${String(row.at).slice(0, 16)}  node scripts/lark-check-ledger.mjs --verdict ${row.id} ${row.run ? row.diffHash.replace(row.run, row.run.slice(0, 8)) : row.diffHash} <real|stale|env> "<说明>"`)
    // 账上记的原因和全文在哪（lib/lark-check-ledger failureFieldsOf）；12-06 之前记的行没有
    console.log(`      原因：${row.reason || '（账上没记，翻审计 / 任务记录）'}${row.evidence ? `\n      全文：${row.evidence}` : ''}`)
  }
}
