#!/usr/bin/env node
/**
 * 回放台判分（docs/plan/plan-bug-replay-2026-11-28.md 第 3 节）：读一轮的 result.json + 数据集 truth.json，出 scoreboard.json / scoreboard.md。
 *   node scripts/bug-replay/score.mjs --dataset <数据集目录> --run <轮次名> [--no-judge]
 * 准：分诊结论对不对；改码单另请模型对照「真修复」判改完现象还在不在（0 / 0.5 / 1）、有没有带出新问题、有没有按「修好的标准」自己核过。
 * 快：提 bug → 建任务、建任务 → 出结论、出结论 → 合进需求分支、→ 收口自测完。顺：流程自己造成的停顿、报错、外发。
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { runDirOf } from './sandbox.mjs'

const args = process.argv.slice(2)
const opt = (name, fallback = null) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
const datasetDir = resolve(opt('--dataset', join(homedir(), 'github', 'lark-bot', 'runtime', 'lark-replay', 'PR-02374', 'dataset')))
const runName = opt('--run')
const runDir = runName ? runDirOf({ datasetDir, runName, legacy: true }) : null
const realRepo = join(homedir(), 'github', 'acme-web')
const readJson = (path, fallback = null) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}
const truthOf = (() => {
  const raw = readJson(join(datasetDir, 'truth.json'), [])
  const list = Array.isArray(raw) ? raw : Object.entries(raw).map(([bugNo, value]) => ({ bugNo, ...value }))
  return (bugNo) => list.find((t) => t.bugNo === bugNo) || null
})()
const bugOf = (() => {
  const list = readJson(join(datasetDir, 'bugs.json'), [])
  return (bugNo) => list.find((b) => b.bugNo === bugNo) || null
})()

// bot 的结论 → 和真值同一套类别。纯函数。
export const botVerdictOf = (task) => {
  if (!task) return 'none'
  if (['done', 'done_with_warnings'].includes(task.status)) return 'frontend_fix'
  if (task.status === 'no_change_needed') return { not_frontend: 'not_frontend', as_designed: 'as_designed', env_version: 'already_fixed' }[task.noChangeReason] || 'not_frontend'
  if (['waiting_confirmation', 'blocked'].includes(task.status)) return 'needs_info'
  return task.status || 'none'
}

// 本机时间戳「11-28 10:49:37.796」→ 毫秒（年份按 run 的结束时间补）。纯函数。
export const logTimeMs = (line, year = new Date().getFullYear()) => {
  const m = /^(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{3})/.exec(line)
  return m ? new Date(year, Number(m[1]) - 1, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime() : null
}
const firstAt = (timeline, re) => {
  const hit = timeline.find((line) => re.test(line))
  return hit ? logTimeMs(hit) : null
}
const minutes = (from, to) => (from && to && to >= from ? Math.round((to - from) / 6000) / 10 : null)

const realFixDiff = (truth) => {
  const shas = (truth?.fixCommits || []).map((c) => (typeof c === 'string' ? c : c.sha)).filter(Boolean)
  if (!shas.length) return ''
  try {
    return execFileSync('git', ['-C', realRepo, 'show', '--format=commit %h %s', ...shas], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).slice(0, 60_000)
  } catch {
    return ''
  }
}

const judge = async ({ bug, truth, result, botDiff }) => {
  if (args.includes('--no-judge')) return null
  const audit = (result.audits || []).map((p) => readJson(p)).filter(Boolean).at(-1)
  const checks = JSON.stringify(audit?.final?.result?.checks || audit?.final?.checks || [], null, 1).slice(0, 4000)
  const prompt = `你是资深前端评审。判断 bot 对这条 QA bug 的处理结果。只输出一个 JSON 对象，不要别的文字。
bug（提单时的原文）：
${JSON.stringify({ title: bug?.title, fields: bug?.cleanRecord?.fields }, null, 1).slice(0, 5000)}

真实情况（最终怎么解决的，人确认过）：
${JSON.stringify({ verdict: truth?.verdict, owner: truth?.owner, notes: truth?.notes }, null, 1).slice(0, 3000)}
真实修复的 diff（可能为空）：
${realFixDiff(truth).slice(0, 25_000)}

bot 的结论：${result.task?.status} ${result.task?.noChangeReason || ''}
${String(result.task?.result || '').slice(0, 2500)}
bot 的改动 diff（可能为空）：
${botDiff.slice(0, 25_000)}
bot 收尾时自己写的检查记录：
${checks}

输出：{"verdictRight": true|false, "fixes": 0|0.5|1|null（bot 改了代码时：改完 bug 报的现象还在不在——1 不在了、0.5 只修了一部分或没把握、0 没修好；没改代码填 null）, "newBugRisk": true|false（改动会不会带出新问题）, "selfVerified": "observed"|"claimed"|"none"（是否在真实环境 / 单测里看到了现象消失：observed 有具体验收点和看到的结果、claimed 只说做了、none 没有）, "why": "一两句中文"}`
  return new Promise((done) => {
    const child = spawn('claude', ['-p', '--model', 'claude-opus-5-5', '--output-format', 'text'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let text = ''
    let err = ''
    const timer = setTimeout(() => child.kill('SIGTERM'), 10 * 60_000)
    child.stdout.on('data', (chunk) => (text += chunk))
    child.stderr.on('data', (chunk) => (err += chunk))
    child.on('close', () => {
      clearTimeout(timer)
      const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
      try {
        done(JSON.parse(json))
      } catch {
        done({ error: text.slice(0, 300) || err.slice(0, 300) })
      }
    })
    child.stdin.end(prompt)
  })
}

const scoreOne = async (bugNo) => {
  const dir = join(runDir, bugNo)
  const result = readJson(join(dir, 'result.json'))
  if (!result) return { bugNo, error: '没有 result.json' }
  const truth = truthOf(bugNo)
  const bug = bugOf(bugNo)
  const botDiff = existsSync(join(dir, 'fix.diff')) ? readFileSync(join(dir, 'fix.diff'), 'utf8') : ''
  const verdict = botVerdictOf(result.task)
  const timeline = result.timeline || []
  const filed = Date.parse(result.filedAt || '')
  const created = Date.parse(result.task?.createdAt || '')
  const claimed = firstAt(timeline, /claimed/)
  const triaged = firstAt(timeline, /分诊判定/)
  const merged = firstAt(timeline, /已合进 feature/)
  const waveEnd = timeline.filter((line) => /收口自测：\S+ \S+ (green|red|unverified|skipped|failed|returned|blocked|none)/.test(line)).map(logTimeMs).at(-1) || null
  const ended = Date.parse(result.endedAt || '')
  const truthFiles = new Set((truth?.fixCommits || []).flatMap((c) => c.files || []))
  const botFiles = new Set(result.diffFiles || [])
  const overlap = truthFiles.size ? [...truthFiles].filter((f) => botFiles.has(f)).length / truthFiles.size : null
  // truth.acceptVerdicts：两头都算对的单（如 PR-02263 BUG-8272 前后端都有份，判成后端问题并说清上限在后端也合理），列出也接受的结论
  const verdictMatch = truth?.verdict && !['unclear'].includes(truth.verdict) ? verdict === truth.verdict || (truth.acceptVerdicts || []).includes(verdict) : null
  const stalls = timeline.filter((line) => /续会话改第|最终复验失败|未完成，不自动提交|执行异常|没跑成|没过/.test(line)).length
  // 只算提 bug 之后的（沙盒起来时 gateway / poller 自己的开机私信不算）
  const after = (result.outbox || []).filter((o) => !filed || Date.parse(o.at) >= filed)
  const dms = after.filter((o) => o.kind === 'message-send' && o.userId).length
  const groupMsgs = after.filter((o) => ['message-send', 'message-reply'].includes(o.kind) && !o.userId).length
  const comments = after.filter((o) => o.kind === 'comment').length
  const judged = await judge({ bug, truth, result, botDiff })
  return {
    bugNo,
    title: result.title,
    truth: truth?.verdict || null,
    truthConfidence: truth?.confidence || null,
    bot: verdict,
    verdictMatch,
    endReason: result.endReason,
    wave: result.waveEnd?.status || null,
    fileOverlap: overlap,
    judged,
    minutes: {
      discover: minutes(filed, created),
      queue: minutes(created, claimed),
      triage: minutes(claimed, triaged),
      toMerged: minutes(claimed, merged),
      toWaveEnd: minutes(claimed, waveEnd),
      total: minutes(filed, waveEnd || ended),
    },
    stalls,
    dms,
    groupMsgs,
    comments,
    errors: (result.errors || []).length,
    unknownCalls: (result.unknownCalls || []).length,
  }
}

if (runName) {
  const names = readdirSync(runDir).filter((name) => existsSync(join(runDir, name, 'result.json'))).sort()
  const rows = await Promise.all(names.map(scoreOne))
  writeFileSync(join(runDir, 'scoreboard.json'), `${JSON.stringify(rows, null, 2)}\n`)
  const pct = (n, d) => (d ? `${Math.round((n / d) * 100)}%` : '--')
  const graded = rows.filter((r) => r.verdictMatch !== null && r.verdictMatch !== undefined)
  const fixes = rows.filter((r) => r.truth === 'frontend_fix')
  const fixScore = fixes.map((r) => r.judged?.fixes).filter((v) => typeof v === 'number')
  const md = [
    `# 回放 ${runName}`,
    '',
    `- 分诊结论对：${graded.filter((r) => r.verdictMatch).length}/${graded.length}（${pct(graded.filter((r) => r.verdictMatch).length, graded.length)}）`,
    `- 真要改前端的 ${fixes.length} 条：修好分 ${fixScore.length ? (fixScore.reduce((a, b) => a + b, 0) / fixScore.length).toFixed(2) : '--'}（模型对照真修复判）；自己核过现象（observed）${fixes.filter((r) => r.judged?.selfVerified === 'observed').length} 条`,
    `- 流程停顿合计 ${rows.reduce((a, r) => a + r.stalls, 0)} 次，报错 ${rows.reduce((a, r) => a + r.errors, 0)} 行，私信 ${rows.reduce((a, r) => a + r.dms, 0)} 条`,
    '',
    '| bug | 真值 | bot | 对 | 收口 | 修好 | 自核 | 文件重合 | 分诊 | 到合进 | 到收口完 | 停顿 | 说明 |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.bugNo} | ${r.truth || '--'} | ${r.bot} | ${r.verdictMatch === null || r.verdictMatch === undefined ? '--' : r.verdictMatch ? '✓' : '✗'} | ${r.wave || '--'} | ${r.judged?.fixes ?? '--'} | ${r.judged?.selfVerified || '--'} | ${r.fileOverlap === null || r.fileOverlap === undefined ? '--' : pct(r.fileOverlap, 1)} | ${r.minutes?.triage ?? '--'} | ${r.minutes?.toMerged ?? '--'} | ${r.minutes?.toWaveEnd ?? '--'} | ${r.stalls} | ${String(r.judged?.why || r.endReason || '').replace(/\|/g, '/').slice(0, 120)} |`),
  ].join('\n')
  writeFileSync(join(runDir, 'scoreboard.md'), `${md}\n`)
  console.log(md)
}
