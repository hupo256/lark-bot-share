#!/usr/bin/env node
/**
 * 跑一组回放题（aven 12-09 从 scripts/lark-replay-intake.mjs 拆出来）：回放闸要拿「父提交」对照翻转的题
 *（docs/plan/plan-no-ratchet-2026-12-09.md），这个文件会被原样复制进父提交的临时 worktree 跑，所以只 import 各版本都有的那几个 lib 导出
 *（regressionTaskOf / judgeIntakeCase / readablesOf / frontDeskPrompts / runFrontDesk / intakeActionOf），别引新东西。
 * 旧分类器那一支 12-09 删了（只剩前台）；--front 照收、不再区分（父提交里的回放闸还会带它）。
 * --session：跑会话那一边（lib/lark-group-session），和前台比过题率 / 用时 / 花费；每题新开一段、会话记录写到临时文件。
 *   node scripts/lark-replay-cases.mjs --fixture <绝对路径> [--ids a,b] [--repeat 2] [--front] [--live] [--session] [--conc 8] [--config <运行配置>]  → 打印 { rows } JSON
 * 进程内用：import { runCases }。每条结果 { id, set, ok, mode, ms, usd, tokens, mismatches, text, fullText, fromPrincipal, action, got, lookups?, readOverrun?, attempt }。
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { judgeIntakeCase, regressionTaskOf } from '../lib/lark-intake-replay.mjs'
import { larkLocalConfigPath } from '../lib/lark-paths.mjs'
import { readablesOf } from '../lib/lark-readables.mjs'

// 一趟的输入 token（没缓存的 + 写缓存的 + 读缓存的；前台按调用分开的数组加起来）。这里自带一份，不依赖新版 lib（父提交里跑）。
const tokensOf = (usage) => {
  if (!usage) return null
  if (Array.isArray(usage)) {
    const each = usage.map(tokensOf).filter(Number.isFinite)
    return each.length ? each.reduce((a, b) => a + b, 0) : null
  }
  const parts = [usage.input, usage.cacheWrite, usage.cacheRead].filter(Number.isFinite)
  return parts.length ? parts.reduce((a, b) => a + b, 0) : null
}

const DEFAULT_READ = { mirror: 'front-read/default/mirror', chatId: 'oc_group' }

export const loadReplayConfig = async ({ configPath = larkLocalConfigPath, model = null, effort = null } = {}) => {
  const { loadWorkerLocalConfig } = await import('../lib/lark-worker-run.mjs')
  return { ...loadWorkerLocalConfig(configPath), ...(model ? { claudeIntentModel: model } : {}), ...(effort ? { claudeIntentEffort: effort } : {}) }
}

/**
 * 跑 cases（题库里的题）：live=false 只核每条都能拼出前台提示；live 真跑前台。front 参数照收（父提交的回放闸会传），不再区分。repeat 次（父提交对照跑两遍），attempt 从 1 数。
 * 回放不碰本机真实的存档 / 档案：【还能读什么】指到题库目录（题目 read 写了就用它的，没写用 front-read/default）。
 */
export const runCases = async ({ fixturePath, fixture, cases = fixture.cases, live = false, front = false, session = false, conc = 8, repeat = 1, localConfig }) => {
  const fixtureDir = dirname(resolve(fixturePath))
  const fromFixture = (path) => (path ? (isAbsolute(path) ? path : join(fixtureDir, path)) : null)
  const readablesFor = (item, task) => {
    const read = item.read || DEFAULT_READ
    return readablesOf({ task: { chatId: read.chatId || 'oc_group', project: read.project || null, attachments: task.attachments }, mirrorDir: fromFixture(read.mirror), cacheRoot: fromFixture(read.cache), ...(read.now ? { now: Date.parse(read.now) } : {}) })
  }
  const frontOf = async (task, item) => {
    if (session) {
      const { runGroupSession } = await import('../lib/lark-group-session.mjs')
      const dir = mkdtempSync(join(tmpdir(), 'lark-replay-session-'))
      const run = await runGroupSession({ task, localConfig, auditLogPath: join(dir, 'audit.log'), deps: { storePath: join(dir, 'sessions.json'), prompts: { readables: () => readablesFor(item, task) } } })
      if (!run.classification) throw new Error(run.outcome.reason)
      return { result: { ...run.classification, frontCalls: 1, frontTurns: run.turns }, usd: run.usd, tokens: run.contextTokens }
    }
    const { runFrontDesk } = await import('../lib/lark-front-desk.mjs')
    const run = await runFrontDesk({ task, localConfig, deps: { readables: () => readablesFor(item, task) } })
    return { result: { ...run.classification, frontCalls: run.calls, frontTurns: run.turns ?? null, ...(run.readOverrun ? { readOverrun: run.readOverrun } : {}) }, usd: run.usd, tokens: tokensOf(run.usage) }
  }
  const one = async (item, attempt) => {
    const task = regressionTaskOf(item, { principalOpenId: localConfig.notifyOpenId })
    task.attachments = task.attachments.map((a) => (a.localPath ? { ...a, localPath: fromFixture(a.localPath) } : a)).filter((a) => !a.localPath || existsSync(a.localPath))
    if (!live) {
      const { frontDeskPrompts } = await import('../lib/lark-front-desk.mjs')
      const { system, user } = frontDeskPrompts({ task, localConfig, deps: { readables: () => readablesFor(item, task) } })
      return { id: item.id, set: item.set, attempt, ok: system.length > 0 && user.length > 0, mode: 'prompt', got: { promptChars: system.length + user.length } }
    }
    const t0 = Date.now()
    try {
      const { result, usd, tokens } = await frontOf(task, item)
      // 会话自己查，不记 lookups：「读了几次」不比，看答案
      const { reads: _reads, ...rest } = item.expected || {}
      const verdict = judgeIntakeCase(session ? rest : item.expected, result, { onlyListed: fixture.onlyListed === true })
      const { decision, deliverable, control, command, env, expects, social, continues, needs, replyClaims, reading, reply, selfAnswer, lookups, readOverrun, emoji, remind, workOrder = null } = result || {}
      const { intakeActionOf } = await import('../lib/lark-front-desk.mjs')
      return { id: item.id, set: item.set, attempt, ok: verdict.ok, mode: 'live', ms: Date.now() - t0, usd, tokens, mismatches: verdict.mismatches, text: item.text.slice(0, 60), fullText: item.text, fromPrincipal: Boolean(item.fromPrincipal), action: intakeActionOf(task, result), lookups: lookups || [], ...(readOverrun ? { readOverrun } : {}), got: { decision, deliverable, control, command, env, expects, social, selfAnswer, continues, needs, replyClaims, reading, reply, emoji: emoji ?? null, remind: remind ?? null, workOrder, lookups: lookups || [], frontCalls: result.frontCalls, frontTurns: result.frontTurns } }
    } catch (error) {
      return { id: item.id, set: item.set, attempt, ok: false, mode: 'live', ms: Date.now() - t0, mismatches: [`执行失败：${String(error?.message || error).slice(0, 160)}`] }
    }
  }
  const queue = Array.from({ length: Math.max(1, repeat) }, (_, i) => cases.map((item) => [item, i + 1])).flat()
  const rows = []
  await Promise.all(Array.from({ length: Math.max(1, conc) }, async () => {
    while (queue.length) rows.push(await one(...queue.shift()))
  }))
  return rows
}

// 直接运行才走命令行：按真实路径比（父提交的临时目录在 /var 下，/var 是 /private/var 的软链接，原样比对不上）。
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const value = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
  const fixturePath = value('--fixture', null)
  if (!fixturePath) {
    console.error('用法：node scripts/lark-replay-cases.mjs --fixture <绝对路径> [--ids a,b] [--repeat 2] [--front] [--live] [--conc 8] [--config <运行配置>]')
    process.exit(2)
  }
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'))
  const ids = value('--ids', null)?.split(',').filter(Boolean) || null
  const localConfig = await loadReplayConfig({ configPath: value('--config', larkLocalConfigPath) })
  const rows = await runCases({ fixturePath, fixture, cases: fixture.cases.filter((item) => !ids || ids.includes(item.id)), live: args.includes('--live'), front: args.includes('--front'), session: args.includes('--session'), conc: Number(value('--conc', 8)), repeat: Number(value('--repeat', 1)), localConfig })
  console.log(JSON.stringify({ rows }))
}
