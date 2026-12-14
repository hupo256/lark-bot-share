/**
 * 负责人私信回放的沙盒：一道题一个，摆出「那条消息刚到」的机器——假 HOME（规则 / 需求缓存 / 业务仓的时间胶囊）、当时的运行目录、对外脚本全换成只记录的假件。
 * 真仓库、真需求缓存、别的会话记录、标准答案用 sandbox-exec 挡住读；沙盒外不许写；真 lark-cli 不许起、线上网关端口不许连。
 * 纯函数（profileOf / scrubLines / stubOf）带单测；其余是 IO。
 */
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { branchAt, sandboxConfigOf } from '../bug-replay/sandbox.mjs'

const here = dirname(fileURLToPath(import.meta.url))
export const realHome = homedir()
export const runsHome = join(realHome, '.bug-replay-runs')
const realRepo = join(realHome, 'github', 'acme-web')
const realCache = join(realHome, '.prd-cache')
const realRules = join(realHome, '.ai-rules')
const GATEWAY_PORTS = [3005]

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim()
const git = (cwd, args, opts) => sh('git', ['-C', cwd, ...args], opts)
const onPath = (name) => {
  try {
    return realpathSync(sh('sh', ['-c', `command -v ${name}`]))
  } catch {
    return null
  }
}

/** sandbox-exec 的规则。只挡「读内容」不挡「看路径在不在」（node 解析真实路径要一级级看上去）。后面的规则盖前面的。 */
export const profileOf = ({ root, home = realHome, larkCli = null, ports = GATEWAY_PORTS }) => {
  const q = (path) => JSON.stringify(path)
  const sub = (...paths) => paths.map((path) => `(subpath ${q(path)})`).join(' ')
  return [
    '(version 1)',
    '(allow default)',
    `(deny file-read-data ${sub(join(home, 'github'), join(home, '.prd-cache'), join(home, '.ai-rules'), join(home, '.claude', 'projects'), join(home, '.bug-replay'), join(home, '.bug-replay-runs'), join(home, '.config'), join(home, '.ssh'), join(home, '.lark-cli'))})`,
    `(allow file-read-data ${sub(join(home, 'github', 'acme-web', '.git', 'objects'), root)} (literal ${q(join(home, 'github', 'acme-web', '.git', 'shallow'))}))`,
    `(deny file-write* (subpath ${q(home)}))`,
    `(allow file-write* ${sub(root, join(home, 'Library', 'Keychains'))})`,
    ...(larkCli ? [`(deny process-exec (literal ${q(larkCli)}))`] : []),
    ...ports.map((port) => `(deny network-outbound (remote ip "localhost:${port}"))`),
  ].join('\n')
}

/** 规则 / 说话样例里点了这道题名字的行摘掉（事后写进去的教训会直接报答案）。 */
export const scrubLines = (text, tokens = []) => (tokens.length ? text.split('\n').filter((line) => !tokens.some((token) => line.includes(token))).join('\n') : text)

/** 换掉的脚本长这样：都转给记录器，带上自己的名字和状态目录（写死在文件里，不靠环境变量传得到）。 */
export const stubOf = ({ name, fakeDir, stateDir }) => `#!/usr/bin/env node
const { runFakeTool } = await import(${JSON.stringify(join(fakeDir, 'fake-tool.mjs'))})
process.exitCode = await runFakeTool({ name: ${JSON.stringify(name)}, argv: process.argv.slice(2), stateDir: ${JSON.stringify(stateDir)} })
`

// 回放里照真的跑的脚本：只读本机数据、不连外面。
const KEEP_SCRIPTS = new Set(['lark-people.mjs'])

const stageBot = ({ coreRoot, botDir, fakeDir, stateDir }) => {
  mkdirSync(botDir, { recursive: true })
  for (const name of ['lib', 'packages', 'schemas', 'tools', 'scripts', 'AGENTS.md']) {
    if (existsSync(join(coreRoot, name))) cpSync(join(coreRoot, name), join(botDir, name), { recursive: true, filter: (src) => !/\/(principal-replay|bug-replay|twin-replay|node_modules)(\/|$)/.test(src) })
  }
  // 真件留一份在沙盒里只给记录器借参数解析用（它们的 ../lib 落在沙盒的 lib 上）
  const real = join(fakeDir, 'real')
  mkdirSync(join(real, 'scripts'), { recursive: true })
  symlinkSync(join(botDir, 'lib'), join(real, 'lib'))
  for (const dir of ['scripts', 'tools']) {
    for (const entry of readdirSync(join(botDir, dir), { withFileTypes: true })) {
      if (!entry.isFile() || KEEP_SCRIPTS.has(entry.name) || !/(\.mjs|^lark-bot(-shim)?)$/.test(entry.name)) continue
      const path = join(botDir, dir, entry.name)
      if (['lark-say.mjs', 'lark-dm.mjs', 'lark-chat.mjs'].includes(entry.name)) cpSync(path, join(real, 'scripts', entry.name))
      writeFileSync(path, stubOf({ name: entry.name.replace(/\.mjs$/, ''), fakeDir, stateDir }))
      chmodSync(path, 0o755)
    }
  }
  // 核心模块那边还没有这几个脚本时也补上假的：会话提示里写了就得有
  for (const name of ['lark-say', 'lark-dm', 'lark-chat']) {
    const path = join(botDir, 'scripts', `${name}.mjs`)
    if (!existsSync(path)) writeFileSync(path, stubOf({ name, fakeDir, stateDir }), { mode: 0o755 })
  }
}

// 时间胶囊：借真仓库的对象，只给那一刻之前的分支（git log --all 看不到之后的）。工作区从共用的一份克隆（APFS，不占盘）。
const repoRefsAt = (at, project) => Object.fromEntries(['online', 'test', 'dev', 'pre', ...(project ? [`feature/${project}`] : [])].flatMap((branch) => {
  try {
    const sha = branchAt({ repo: realRepo, branch, at })
    return sha ? [[branch, sha]] : []
  } catch {
    return [] // 远端没有这个分支（还没建 / 已经删了）
  }
}))

export const prepareBaseRepo = ({ dir, at, log = () => {} }) => {
  if (existsSync(join(dir, '.ready'))) return dir
  rmSync(dir, { recursive: true, force: true })
  log(`业务仓底稿（${at}）检出中，只做这一次`)
  sh('git', ['init', '-q', dir])
  writeFileSync(join(dir, '.git', 'objects', 'info', 'alternates'), `${join(realRepo, '.git', 'objects')}\n`)
  if (existsSync(join(realRepo, '.git', 'shallow'))) cpSync(join(realRepo, '.git', 'shallow'), join(dir, '.git', 'shallow'))
  git(dir, ['config', 'core.hooksPath', '/dev/null'])
  git(dir, ['checkout', '-q', '-B', 'online', repoRefsAt(at, null).online])
  writeFileSync(join(dir, '.ready'), at)
  return dir
}

const refreshRepo = ({ repo, at, project }) => {
  const refs = repoRefsAt(at, project)
  for (const [branch, sha] of Object.entries(refs)) git(repo, ['update-ref', `refs/remotes/origin/${branch}`, sha])
  git(repo, ['checkout', '-q', '-B', 'online', refs.online])
  return refs
}

// 需求缓存：每日备份里那一刻之前最近一次；这个需求自己的文件再按改动时间补齐到那一刻（备份之后、消息之前写的计划就靠它）。
const refreshCache = ({ cache, at, project }) => {
  rmSync(cache, { recursive: true, force: true })
  mkdirSync(cache, { recursive: true })
  const snapshot = git(realCache, ['rev-list', '-1', `--before=${at}`, 'HEAD'])
  if (snapshot) execFileSync('sh', ['-c', `git -C "$1" archive "$2" | tar -x -C "$3"`, 'sh', realCache, snapshot, cache])
  const from = project && join(realCache, project)
  let added = 0
  if (from && existsSync(from)) {
    const before = Date.parse(at)
    cpSync(from, join(cache, project), { recursive: true, filter: (src) => {
      const info = statSync(src)
      if (info.isDirectory()) return !/node_modules|\/qa-run$/.test(src)
      const ok = info.mtimeMs < before && info.size < 2_000_000
      added += ok ? 1 : 0
      return ok
    } })
  }
  return { snapshot: snapshot.slice(0, 8), added }
}

const stageHome = ({ home, scrub }) => {
  mkdirSync(join(home, '.claude', 'projects'), { recursive: true })
  mkdirSync(join(home, 'Library'), { recursive: true })
  symlinkSync(join(realHome, 'Library', 'Keychains'), join(home, 'Library', 'Keychains')) // 登录态在钥匙串里
  cpSync(realRules, join(home, '.ai-rules'), { recursive: true, filter: (src) => !/\/\.ai-rules\/(\.git|labs|backups)(\/|$)/.test(src) })
  let scrubbed = 0
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path)
    else if (entry.name.endsWith('.md')) {
      const text = readFileSync(path, 'utf8')
      const next = scrubLines(text, scrub)
      if (next !== text) {
        scrubbed += text.split('\n').length - next.split('\n').length
        writeFileSync(path, next)
      }
    }
  })
  walk(join(home, '.ai-rules'))
  symlinkSync(join(home, '.ai-rules', 'AGENT.md'), join(home, '.claude', 'CLAUDE.md'))
  const settings = JSON.parse(readFileSync(join(realHome, '.claude', 'settings.json'), 'utf8'))
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ ...(settings.env ? { env: settings.env } : {}), ...(settings.model ? { model: settings.model } : {}) }, null, 2))
  const account = JSON.parse(readFileSync(join(realHome, '.claude.json'), 'utf8'))
  const keep = ['oauthAccount', 'userID', 'hasCompletedOnboarding', 'installMethod', 'customApiKeyResponses']
  writeFileSync(join(home, '.claude.json'), JSON.stringify(Object.fromEntries(keep.filter((key) => key in account).map((key) => [key, account[key]]))), { mode: 0o600 })
  return scrubbed
}

/** 建一道题的沙盒。返回描述（每一步用 refreshSandbox 往后推时间）。 */
export const prepareSandbox = ({ root, item, at, coreRoot, baseRepo, realRuntime, docsDir }) => {
  mkdirSync(root, { recursive: true })
  const home = join(root, 'home')
  const fakeDir = join(root, 'fake')
  const stateDir = join(root, 'state')
  const runtime = join(root, 'runtime')
  const botDir = join(home, 'github', 'lark-bot')
  for (const dir of [home, fakeDir, stateDir, runtime, join(fakeDir, 'bin'), join(home, 'github')]) mkdirSync(dir, { recursive: true })
  const scrubbed = stageHome({ home, scrub: item.scrub || [] })
  for (const name of ['fake-tool.mjs', 'fake-core.mjs', 'step.mjs']) cpSync(join(here, name), join(fakeDir, name))
  stageBot({ coreRoot, botDir, fakeDir, stateDir })
  for (const name of ['lark-cli', 'gh', 'ssh', 'open', 'osascript']) writeFileSync(join(fakeDir, 'bin', name), stubOf({ name, fakeDir, stateDir }), { mode: 0o755 })
  if (existsSync(docsDir)) cpSync(docsDir, join(stateDir, 'docs'), { recursive: true })
  const repo = join(home, 'github', 'acme-web')
  sh('cp', ['-c', '-R', baseRepo, repo], { timeout: 10 * 60_000 })
  const config = { ...sandboxConfigOf(JSON.parse(readFileSync(join(realRuntime, 'lark-bot.local.json'), 'utf8'))), principalSession: { enabled: true } }
  writeFileSync(join(runtime, 'lark-bot.local.json'), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  for (const name of ['persona', 'knowledge', 'people.json', 'lark-project-chats.json', 'lark-project-roster.json']) {
    const from = join(realRuntime, name)
    if (existsSync(from)) cpSync(from, join(runtime, name), { recursive: true })
  }
  // 说话样例只留那一刻之前的；固定知识摘掉点名这道题的行
  for (const dir of ['persona', 'knowledge']) {
    if (!existsSync(join(runtime, dir))) continue
    for (const name of readdirSync(join(runtime, dir))) {
      const path = join(runtime, dir, name)
      if (!statSync(path).isFile()) continue
      const text = readFileSync(path, 'utf8')
      const kept = name.endsWith('.jsonl') ? text.split('\n').filter((line) => {
        try {
          const when = Date.parse(JSON.parse(line).t || '')
          return !(when >= Date.parse(at))
        } catch {
          return false
        }
      }).join('\n') : text
      writeFileSync(path, scrubLines(kept, item.scrub || []))
    }
  }
  return { root, home, fakeDir, stateDir, runtime, botDir, repo, scrubbed }
}

export const refreshSandbox = ({ sandbox, at, project }) => ({ refs: refreshRepo({ repo: sandbox.repo, at, project }), cache: refreshCache({ cache: join(sandbox.home, '.prd-cache'), at, project }) })

export const sandboxEnv = (sandbox) => {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^(LARK_|P2C_|CLAUDE|GITLAB|GH_|GITHUB_|SSH_)/.test(key) || key === 'NODE_TEST_CONTEXT') delete env[key]
  return {
    ...env,
    HOME: sandbox.home,
    PATH: `${join(sandbox.fakeDir, 'bin')}:${process.env.PATH}`,
    LARK_RUNTIME_DIR: sandbox.runtime,
    LARK_BOT_CONSUMER_ROOT: sandbox.repo,
    LARK_BOT_PRD_CACHE: join(sandbox.home, '.prd-cache'),
    LARK_BOT_AI_RULES_ROOT: join(sandbox.home, '.ai-rules'),
    LARK_CLI_BIN: join(sandbox.fakeDir, 'bin', 'lark-cli'),
    LARK_CLAUDE_BIN: onPath('claude') || 'claude',
    LARK_GATEWAY_URL: 'http://127.0.0.1:9', // 没人听的端口：漏网的脚本也连不上线上网关
    LARK_GATEWAY_SECRET: 'replay',
  }
}

/** 在沙盒里跑一条命令，返回 { code, stdout, stderr, timedOut }。 */
export const runInSandbox = ({ sandbox, cmd, args, timeoutMs }) => new Promise((resolve, reject) => {
  const profile = join(sandbox.root, 'profile.sb')
  // sandbox-exec 认真实路径
  writeFileSync(profile, profileOf({ root: realpathSync(sandbox.root), larkCli: onPath('lark-cli') }))
  const child = spawn('/usr/bin/sandbox-exec', ['-f', profile, cmd, ...args], { cwd: sandbox.root, env: sandboxEnv(sandbox), stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  let stdout = ''
  let stderr = ''
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try { process.kill(-child.pid, 'SIGTERM') } catch {}
  }, timeoutMs)
  child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-200_000) })
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-200_000) })
  child.on('error', (error) => { clearTimeout(timer); reject(error) })
  child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }) })
})
