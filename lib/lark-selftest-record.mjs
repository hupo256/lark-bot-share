/**
 * 发之前的本地自测记录（aven 12-01：「代码写好后，在本地自测就应该通过，没通过就继续修，不然流程不往下走；发到环境上之后只 check 版本对不对，
 * 不再复测」——11-27 定的 bug 流程，plan-bug-flow-2026-11-27.md 5.4）。一个提交发之前自测过没有，只在这里认：
 *   · bot 改的（提交标题末尾 [rec…] / [om_…]）：那张单提交前的终检（审计 finalVerification，单测 / 类型检查 / 格式…）过了、审计里记着这个提交；
 *   · 会话改的：发版闸当场跑过的 check.mjs（PTC 的「只检查本次改动」）过了、记录里有这个提交（runtime/lark-wave/<需求>-<环境>/selfcheck.json）。
 * 发版闸（lib/lark-wave-gate）给要发、却没有记录的提交当场补跑 check.mjs，没过不发；部署核对（lib/lark-deploy-changes）按这份记录下结论，
 * 不再说「没有用例跑到它改的地方」。
 */
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileAtomic } from './lark-fs.mjs'
import { P2C_CHECK_TOOL, larkAuditsRoot, larkWaveDir } from './lark-paths.mjs'
import { killGroup, stopGroup, trackGroup } from './lark-process-group.mjs'
// bot 提交标题末尾的任务 id 只在 lib/lark-commit-tag 一份（纯常量，网关也引得了；部署改动名 lib/lark-deploy-changes 也从那里引）。
import { COMMIT_TASK_TRAILER_FORMAT, commitTaskTagOf, withTaskTag } from './lark-commit-tag.mjs'

const CHECK_LABELS = { 'app-tests': '单测', 'app-typecheck': '类型检查', biome: '格式', 'git-diff-check': 'diff 检查' }
export const CHECK_TIMEOUT_MS = 10 * 60_000
const MAX_RECORDS = 50

const readJson = (path, read = readFileSync) => {
  try {
    return JSON.parse(read(path, 'utf8'))
  } catch {
    return null
  }
}

/** 终检里过了的几项 → 「单测、类型检查、格式」。纯函数。 */
export const checksNoteOf = (checks = []) => {
  const names = [...new Set((Array.isArray(checks) ? checks : []).filter((c) => c?.ok && CHECK_LABELS[c.id]).map((c) => CHECK_LABELS[c.id]))]
  return names.length ? names.join('、') : '终检'
}

/** bot 改的提交：标题末尾的任务 id → 那张单审计里记着这个提交、终检过了 → { ok, note }；认不出 / 没记 → null。 */
export const botSelfTestOf = ({ project, sha, subject, root = larkAuditsRoot, list = readdirSync, read = readFileSync }) => {
  const tag = commitTaskTagOf(subject)
  if (!tag || !sha || !project) return null
  let names = []
  try {
    names = list(join(root, project)).filter((name) => name.startsWith(`${tag}-e`) && name.endsWith('.json') && !name.includes('.context'))
  } catch {
    return null
  }
  for (const name of names.sort().reverse()) {
    let text = ''
    try {
      text = read(join(root, project, name), 'utf8')
    } catch {
      continue
    }
    if (!text.includes(sha)) continue
    const audit = readJson(join(root, project, name), () => text)
    if (audit?.finalVerification?.ok) return { ok: true, note: checksNoteOf(audit.finalVerification.checks), via: 'bot' }
  }
  return null
}

const recordFileOf = ({ project, env, dir = larkWaveDir }) => join(dir, `${project}-${env}`, 'selfcheck.json')
export const readSessionChecks = ({ project, env, dir, read } = {}) => readJson(recordFileOf({ project, env, dir }), read)?.records || []
export const recordSessionCheck = ({ project, env, head, base, ok, commits = [], at = new Date().toISOString(), dir } = {}) => {
  const records = [{ at, head, base, ok, commits }, ...readSessionChecks({ project, env, dir })].slice(0, MAX_RECORDS)
  writeFileAtomic(recordFileOf({ project, env, dir }), `${JSON.stringify({ records }, null, 2)}\n`)
}

/** 会话改的提交：发版闸跑过的 check.mjs 过了、记着它 → { ok, note }；没有 → null。 */
export const sessionSelfTestOf = ({ project, env, sha, records = null, dir } = {}) => {
  const hit = (records || readSessionChecks({ project, env, dir })).find((row) => row.ok && (row.commits || []).includes(sha))
  return hit ? { ok: true, note: 'check.mjs：格式 / 类型检查 / 相关单测', via: 'session' } : null
}

/** 一个提交发之前自测过没有（只认这两处）。 */
export const commitSelfTestOf = ({ project, env, sha, subject, deps = {} }) =>
  (deps.botSelfTestOf || botSelfTestOf)({ project, sha, subject }) || (deps.sessionSelfTestOf || sessionSelfTestOf)({ project, env, sha })

const gitLines = (cwd, args) => {
  const out = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 60_000 })
  return out.status === 0 ? String(out.stdout || '').split('\n').filter(Boolean) : null
}

/** 在 worktree 里跑一次 check.mjs --base <base> → { ok, tail }（超时 / 起不来算没过）。 */
export const runCheckTool = ({ cwd, base, timeoutMs = CHECK_TIMEOUT_MS, spawnImpl = spawn, tool = P2C_CHECK_TOOL }) => new Promise((resolve) => {
  let out = ''
  let child
  try {
    // detached + 超时整组停（lib/lark-process-group）：check.mjs 下面是 npx → vitest → fork worker，只停 check.mjs 时它们成孤儿
    // （12-09 PR-02902 发版自测超时，留下 9 个 vitest worker 共约 24GB，机器换页到发烫卡死）。
    child = spawnImpl(process.execPath, [tool, '--base', base], { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  } catch (error) {
    resolve({ ok: false, tail: `check.mjs 起不来：${String(error?.message || error).slice(0, 200)}` })
    return
  }
  trackGroup(child)
  const timer = setTimeout(() => {
    out += `\n超过 ${Math.round(timeoutMs / 60_000)} 分钟没跑完`
    stopGroup(child)
  }, timeoutMs)
  child.stdout?.on('data', (d) => { out += d })
  child.stderr?.on('data', (d) => { out += d })
  child.on('error', (error) => { out += `\n${String(error?.message || error)}` })
  child.on('close', (code) => {
    clearTimeout(timer)
    killGroup(child, 'SIGKILL') // check.mjs 自己退了也清一遍它那组：不留没收掉的 vitest worker
    resolve({ ok: code === 0, tail: out.split('\n').filter((line) => /FAIL|fail|未通过|error|超过/.test(line)).slice(0, 8).join('\n') || out.split('\n').filter(Boolean).slice(-6).join('\n') })
  })
})

/**
 * 发版闸：要发的提交（onto..headSha，不含合并提交）里没有自测记录的，在需求 worktree 当场跑 check.mjs（base = onto）补上；
 * 过了记下这批提交，没过不发（改好再发）。worktree 的 HEAD 不是要发的提交时没法在本地跑，照样不发、说清楚。
 * 返回 { ok, line?, blocked? }。deps：{ commitsOf?, headOf?, selfTestOf?, runCheck?, record? }（单测注入）。
 */
export const ensureShipSelfTest = async ({ project, env, cwd, headSha, onto, deps = {} }) => {
  // 任务 id 12-09 起在正文 trailer，接回标题末尾再判（新旧提交都认，lib/lark-commit-tag withTaskTag）
  const commits = (deps.commitsOf || ((range) => (gitLines(cwd, ['log', '--no-merges', `--format=%H%x1f%s%x1f${COMMIT_TASK_TRAILER_FORMAT}`, range]) || []).map((line) => {
    const [sha, subject = '', trailer = ''] = line.split('\x1f')
    return { sha, subject: withTaskTag(subject, trailer) }
  })))(`${onto}..${headSha}`)
  const selfTestOf = deps.selfTestOf || ((c) => commitSelfTestOf({ project, env, sha: c.sha, subject: c.subject }))
  const missing = commits.filter((c) => !selfTestOf(c))
  if (!missing.length) return { ok: true, line: commits.length ? `发之前本地自测都有记录（${commits.length} 个提交）` : null }
  const head = (deps.headOf || (() => gitLines(cwd, ['rev-parse', 'HEAD'])?.[0] || null))()
  if (head !== headSha) return { ok: false, blocked: `有 ${missing.length} 个提交没有发之前的本地自测记录，需求 worktree 的 HEAD（${String(head || '读不到').slice(0, 8)}）不是要发的提交（${String(headSha).slice(0, 8)}），没法在本地补跑，先没发` }
  const result = await (deps.runCheck || runCheckTool)({ cwd, base: onto })
  ;(deps.record || recordSessionCheck)({ project, env, head: headSha, base: onto, ok: result.ok, commits: commits.map((c) => c.sha) })
  if (!result.ok) return { ok: false, blocked: `发之前本地自测（check.mjs）没过，改好再发：\n${result.tail}` }
  return { ok: true, line: `发之前本地自测（check.mjs）过了：${missing.length} 个没记录的提交当场补跑` }
}
