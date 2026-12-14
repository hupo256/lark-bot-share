#!/usr/bin/env node
/**
 * 本机定时跑 claude（launchd）。逻辑在 lib/lark-claude-at.mjs，这里是命令行和副作用（写文件、launchctl、跑 claude、私信）。
 *
 *   node scripts/claude-at.mjs add <名字> --at "2026-11-27 10:07" | --daily 10:07 | --weekdays 10:07
 *        (--prompt "..." | --prompt-file <文件>) [--title "..."] [--cwd <目录>] [--add-dir <目录>]... [--allow-bash "<命令前缀>"]...
 *        [--access read|full] [--model <模型>] [--timeout-min 30] [--no-notify]
 *   node scripts/claude-at.mjs list                 看有哪些、下次 / 上次
 *   node scripts/claude-at.mjs run <名字>           现在手动跑一次（不消耗一次性任务）
 *   node scripts/claude-at.mjs show <名字>          看最近一次的输出
 *   node scripts/claude-at.mjs remove <名字>        卸掉（launchd 里删掉，记录留着）
 *   node scripts/claude-at.mjs fire <名字>          launchd 到点调的，别手动用
 *
 * 默认只读（读 / 搜文件 + git / rg / grep / ls / wc / head / tail），--allow-bash 追加命令前缀，--access full 才放开全部权限。
 * 名字：小写字母 / 数字 / 连字符，最多 24 个字。工作目录默认本仓。
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { CLAUDE_AT_RUN_ENV, EXTRA_READ_COMMANDS, LABEL_PREFIX, NAME_RE, buildPlist, claudeArgsOf, describeSchedule, finalResultOf, noteTextOf, parseSchedule, selfNotifiedOf, shouldFire } from '../lib/lark-claude-at.mjs'
import { CLAUDE_READ_ONLY_COMMANDS } from '../lib/lark-claude-args.mjs'
import { resolveAiExecutorBinary } from '../lib/lark-ai-executor-cli.mjs'
import { QUOTA_MAX_WAIT_MS, QUOTA_RESET_SLACK_MS, noteQuotaPause, quotaPausedUntil, quotaResetOf } from '../lib/lark-ai-quota.mjs'
import { sendPrincipalNote } from '../lib/lark-group-exit.mjs'
import { listOutboxAll } from '../lib/lark-outbox.mjs'
import { claudeAtDir, larkBotRoot, larkLocalConfigPath, launchAgentsDir, launchdNodeWrapper } from '../lib/lark-paths.mjs'

const PATH = `${homedir()}/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`
const uid = process.getuid()
const jobDir = (name) => join(claudeAtDir, name)
const plistPath = (name) => join(launchAgentsDir, `${LABEL_PREFIX}${name}.plist`)
const readJob = (name) => JSON.parse(readFileSync(join(jobDir(name), 'job.json'), 'utf8'))
const writeJob = (job) => writeFileSync(join(jobDir(job.name), 'job.json'), `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600 })
const stampOf = (date = new Date()) => date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-')
const fail = (message) => {
  console.error(`claude-at：${message}`)
  process.exit(2)
}

const flags = (argv) => {
  const out = { _: [], addDir: [], allowBash: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) { out._.push(arg); continue }
    const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    if (key === 'noNotify') { out.noNotify = true; continue }
    const value = argv[i + 1]
    if (value == null || value.startsWith('--')) fail(`${arg} 后面要跟值`)
    i += 1
    if (key === 'addDir' || key === 'allowBash') out[key].push(value)
    else out[key] = value
  }
  return out
}

const launchctl = (...args) => spawnSync('launchctl', args, { encoding: 'utf8' })

const add = (opts) => {
  const [name] = opts._
  if (!NAME_RE.test(name || '')) fail('名字只能是小写字母 / 数字 / 连字符，最多 24 个字')
  const schedule = parseSchedule({ at: opts.at, daily: opts.daily, weekdays: opts.weekdays })
  if (schedule.kind === 'once' && Date.parse(schedule.at) < Date.now()) fail(`--at 已经过了：${describeSchedule(schedule)}`)
  const prompt = opts.promptFile ? readFileSync(resolve(opts.promptFile), 'utf8') : opts.prompt
  if (!prompt?.trim()) fail('要给 --prompt 或 --prompt-file')
  const access = opts.access || 'read'
  if (!['read', 'full'].includes(access)) fail('--access 只能是 read / full')
  const cwd = resolve(opts.cwd || larkBotRoot)
  const dir = jobDir(name)
  mkdirSync(join(dir, 'runs'), { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'prompt.md'), prompt, { mode: 0o600 })
  const job = {
    name, title: opts.title || name, schedule, cwd, access, model: opts.model || null,
    addDirs: opts.addDir.map((item) => resolve(item)), allowBash: opts.allowBash,
    timeoutMin: Number(opts.timeoutMin) || 30, notify: !opts.noNotify,
    status: 'active', createdAt: new Date().toISOString(), runs: [],
  }
  writeJob(job)
  const plist = buildPlist({ name, schedule, wrapper: launchdNodeWrapper, script: join(larkBotRoot, 'scripts', 'claude-at.mjs'), cwd, logPath: join(dir, 'launchd.log'), path: PATH })
  writeFileSync(plistPath(name), plist)
  launchctl('bootout', `gui/${uid}/${LABEL_PREFIX}${name}`) // 同名重装：先卸旧的（没装过会报错，忽略）
  const loaded = launchctl('bootstrap', `gui/${uid}`, plistPath(name))
  if (loaded.status !== 0) fail(`launchctl bootstrap 失败：${(loaded.stderr || loaded.stdout).trim()}`)
  console.log(`已装好「${job.title}」：${describeSchedule(schedule)}，工作目录 ${cwd}，${access === 'full' ? '全部权限' : '只读'}${job.notify ? '，跑完私信你' : ''}\n任务目录：${dir}`)
}

const remove = (name, { quiet = false } = {}) => {
  if (existsSync(plistPath(name))) rmSync(plistPath(name))
  if (existsSync(join(jobDir(name), 'job.json'))) {
    const job = readJob(name)
    if (job.status === 'active') writeJob({ ...job, status: 'removed', removedAt: new Date().toISOString() })
  }
  if (!quiet) console.log(`已卸掉 ${name}（记录留在 ${jobDir(name)}）`)
  // 最后一步：卸 launchd 里的这项。fire 里调到这一步时会把自己这个进程一起结束，所以前面的都得先做完。
  launchctl('bootout', `gui/${uid}/${LABEL_PREFIX}${name}`)
}

const notify = async (job, text, key) => {
  const config = existsSync(larkLocalConfigPath) ? JSON.parse(readFileSync(larkLocalConfigPath, 'utf8')) : {}
  const notifyOpenId = typeof config.notifyOpenId === 'string' && config.notifyOpenId.startsWith('ou_') ? config.notifyOpenId : null
  const sent = await sendPrincipalNote({ config: { notifyOpenId }, text, kind: 'scheduled_check', idempotencyKey: key, plain: true, logTag: '[claude-at]' })
  if (!sent?.ok) console.error(`[claude-at] ${job.name} 私信没发出去：${sent?.reason || '原因不明'}`)
}

const runClaude = (job, prompt, runId) => new Promise((done) => {
  const started = Date.now()
  const args = claudeArgsOf({ access: job.access, readCommands: [...CLAUDE_READ_ONLY_COMMANDS, ...EXTRA_READ_COMMANDS, ...(job.allowBash || [])], addDirs: job.addDirs || [], model: job.model })
  const child = spawn(resolveAiExecutorBinary('claude'), args, { cwd: job.cwd, env: { ...process.env, [CLAUDE_AT_RUN_ENV]: runId }, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
  let stdout = ''
  let stderr = ''
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
  }, job.timeoutMin * 60_000)
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000) })
  child.on('error', (error) => { clearTimeout(timer); done({ ok: false, output: finalResultOf(stdout), error: error.message, durationMs: Date.now() - started }) })
  child.on('exit', (code) => {
    clearTimeout(timer)
    const ok = code === 0 && !timedOut
    done({ ok, output: finalResultOf(stdout), error: ok ? null : timedOut ? `超过 ${job.timeoutMin} 分钟没跑完，已停` : `claude 退出码 ${code}：${stderr.trim().slice(-300)}`, durationMs: Date.now() - started })
  })
  child.stdin.end(prompt)
})

const fire = async (name, { manual = false } = {}) => {
  const job = readJob(name)
  const verdict = manual ? { fire: true } : shouldFire(job)
  if (!verdict.fire) return console.log(`[claude-at] ${name} 这次不跑：${verdict.reason}`)
  const startedAt = new Date()
  const runId = `${name}-${stampOf(startedAt)}`
  console.log(`[claude-at] ${startedAt.toISOString()} ${name} 开跑${manual ? '（手动）' : ''}`)
  // 模型额度停着（lib/lark-ai-quota）就等到恢复再跑；跑的时候撞上额度用完，记暂停、等恢复后重跑一次（11-28 额度用光时定时任务照样开跑、白跑判失败）。
  const prompt = readFileSync(join(jobDir(name), 'prompt.md'), 'utf8')
  const waitQuota = async () => {
    const until = quotaPausedUntil()
    if (until == null || until - Date.now() > QUOTA_MAX_WAIT_MS) return
    console.log(`[claude-at] ${name} 模型额度停着，等到 ${new Date(until).toISOString()} 再跑`)
    await new Promise((resolve) => setTimeout(resolve, until - Date.now() + QUOTA_RESET_SLACK_MS))
  }
  await waitQuota()
  let result = await runClaude(job, prompt, runId)
  const quotaHit = !result.ok && quotaResetOf(`${result.error || ''}\n${result.output || ''}`)
  if (quotaHit) {
    noteQuotaPause({ resetsAt: quotaHit.resetsAt, text: result.error, source: `claude-at ${name}` })
    await waitQuota()
    result = await runClaude(job, prompt, runId)
  }
  const runPath = join(jobDir(name), 'runs', `${stampOf(startedAt)}.md`)
  writeFileSync(runPath, result.ok ? result.output : `${result.output}\n\n---\n没跑成：${result.error}\n`, { mode: 0o600 })
  const latest = readJob(name)
  writeJob({ ...latest, runs: [...(latest.runs || []), { at: startedAt.toISOString(), ok: result.ok, durationMs: result.durationMs, file: runPath, manual }].slice(-20) })
  console.log(`[claude-at] ${name} ${result.ok ? '跑完' : `没跑成：${result.error}`}（${Math.round(result.durationMs / 1000)} 秒）→ ${runPath}`)
  // 跑成了且运行里自己已经私信过总结，就不再补一条（没跑成照发，那是它自己发不出来的）。
  const selfNotified = result.ok && selfNotifiedOf({ entries: listOutboxAll({ sinceMs: startedAt.getTime() }), runId })
  if (selfNotified) console.log(`[claude-at] ${name} 运行里已私信过总结，不再补发`)
  else if (job.notify) await notify(job, noteTextOf({ job, ...result, runPath }), `ca-${runId}`)
  if (job.schedule.kind === 'once' && !manual) {
    writeJob({ ...readJob(name), status: 'done' })
    remove(name, { quiet: true })
  }
}

const list = () => {
  const names = existsSync(claudeAtDir) ? readdirSync(claudeAtDir).filter((name) => existsSync(join(jobDir(name), 'job.json'))) : []
  if (!names.length) return console.log('没有定时任务')
  for (const name of names) {
    const job = readJob(name)
    const last = job.runs?.at(-1)
    const loaded = launchctl('print', `gui/${uid}/${LABEL_PREFIX}${name}`).status === 0
    console.log(`${name}  ${job.status}${job.status === 'active' && !loaded ? '（launchd 里没装上！）' : ''}  ${describeSchedule(job.schedule)}  「${job.title}」${last ? `  上次 ${last.at.slice(0, 16)} ${last.ok ? '✓' : '✖'}` : ''}`)
  }
}

const show = (name) => {
  const last = readJob(name).runs?.at(-1)
  if (!last) return console.log(`${name} 还没跑过`)
  console.log(`${last.at} ${last.ok ? '跑完' : '没跑成'} → ${last.file}\n`)
  console.log(readFileSync(last.file, 'utf8'))
}

const [command, ...rest] = process.argv.slice(2)
const opts = flags(rest)
const name = opts._[0]
if (command !== 'add' && command !== 'list' && !existsSync(join(jobDir(name || '_'), 'job.json'))) fail(`没有这个任务：${name || '（没给名字）'}`)
if (command === 'add') add(opts)
else if (command === 'list') list()
else if (command === 'remove') remove(name)
else if (command === 'show') show(name)
else if (command === 'run') await fire(name, { manual: true })
else if (command === 'fire') await fire(name)
else fail('用法见文件头：add / list / run / show / remove')
