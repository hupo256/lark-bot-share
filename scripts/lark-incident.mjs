#!/usr/bin/env node
/**
 * 记一条乌龙进台账 runtime/lark-incidents.jsonl（lib/lark-incident-log，aven 11-18）。会话里修完 bot 的线上乌龙后记，
 * 当天日报私发那份会列出来（现象 + 解决方案 + 上没上线）：
 *   node scripts/lark-incident.mjs --kind not-ai|bug --what "<现象一句>" --fix "<解决方案一句>" [--commit <sha>]… [--message <om_>]… [--date YYYY-MM-DD]
 * --message：出洋相的那条（发出去的消息 id，可多个）：把那次的原样输入冻结成回归题候选（lib/lark-fixture-candidates），补期望进题库用 scripts/lark-fixture-candidate.mjs（aven 12-08）。
 *   node scripts/lark-incident.mjs --list [--date YYYY-MM-DD]
 * not-ai = 显得不够 AI（答非所问、客气话当补料、寒暄回一大句）；bug = 低级 / 严重的 bug（重复回、漏回、说了会发却没发、误操作）。
 * --date 默认今天（本地）；--commit 可给多个，按 lark-bot 仓库解析成完整哈希（解析不了不记）。
 */
import { spawnSync } from 'node:child_process'

import { localDateKey } from '../lib/lark-daily-schedule.mjs'
import { freezeCandidates } from '../lib/lark-fixture-candidates.mjs'
import { INCIDENT_KINDS, appendIncident, incidentRecord, readIncidents } from '../lib/lark-incident-log.mjs'
import { larkBotRoot } from '../lib/lark-paths.mjs'

const USAGE = '用法：node scripts/lark-incident.mjs --kind not-ai|bug --what "<现象>" --fix "<解决方案>" [--commit <sha>]… [--message <om_>]… [--date YYYY-MM-DD]；或 --list [--date YYYY-MM-DD]'

export const parseArgs = (argv) => {
  const out = { commits: [], messageIds: [], list: false }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key === '--list') out.list = true
    else if (['--kind', '--what', '--fix', '--date'].includes(key)) out[key.slice(2)] = argv[(i += 1)]
    else if (key === '--commit') out.commits.push(argv[(i += 1)])
    else if (key === '--message') out.messageIds.push(argv[(i += 1)])
    else return { error: `不认识的参数：${key}` }
  }
  return out
}

const resolveCommit = (ref) => {
  const out = spawnSync('git', ['-C', larkBotRoot, 'rev-parse', '--verify', `${ref}^{commit}`], { encoding: 'utf8' })
  return out.status === 0 ? out.stdout.trim() : null
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2))
  if (args.error) {
    console.error(`${args.error}\n${USAGE}`)
    process.exit(2)
  }
  const date = args.date || localDateKey(Date.now())
  if (args.list) {
    for (const item of readIncidents().filter((record) => !args.date || record.date === date)) console.log(`${item.date} 【${INCIDENT_KINDS[item.kind] || item.kind}】${item.what} → ${item.fix}${item.commits?.length ? `（${item.commits.map((sha) => sha.slice(0, 7)).join(' ')}）` : ''}`)
    process.exit(0)
  }
  const commits = args.commits.map((ref) => [ref, resolveCommit(ref)])
  const bad = commits.filter(([, sha]) => !sha).map(([ref]) => ref)
  if (bad.length) {
    console.error(`lark-bot 仓库里找不到这些提交：${bad.join('、')}`)
    process.exit(2)
  }
  const record = incidentRecord({ date, kind: args.kind, what: args.what, fix: args.fix, commits: commits.map(([, sha]) => sha), messageIds: args.messageIds })
  if (record.error) {
    console.error(`${record.error}\n${USAGE}`)
    process.exit(2)
  }
  if (!appendIncident(record)) {
    console.error('乌龙台账没写进去')
    process.exit(1)
  }
  console.log(`记下了：${record.id}（${date} 【${INCIDENT_KINDS[record.kind]}】${record.what}）`)
  if (args.messageIds.length) {
    try {
      const frozen = freezeCandidates({ messageIds: args.messageIds, incident: { id: record.id, date, kind: record.kind, what: record.what } })
      if (!frozen.length) console.log('回归题候选：这几条找不到当时的原样输入（12-08 之前的、过了 15 天的、或不是前台 / 分身群里判的），没冻结')
      for (const item of frozen) console.log(`回归题候选（${item.kind === 'front' ? '前台' : '分身'}）${item.fresh ? '已冻结' : '以前冻过'}：${item.path}\n  补期望进题库：node scripts/lark-fixture-candidate.mjs ${item.id} --expect '{"<出错的字段>": <对的值>}'`)
    } catch (error) {
      console.warn(`回归题候选冻结失败（台账已记）：${String(error?.message || error).slice(0, 200)}`)
    }
  }
}
