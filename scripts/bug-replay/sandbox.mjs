/**
 * 回放台的沙盒（docs/plan/plan-bug-replay-2026-11-28.md 第 2 节）：一条 bug 一个沙盒，里面跑真的 gateway / worker / poller（本仓工作区的代码）。
 *   prepareSandbox：时间胶囊仓库（只有提 bug 前那一刻的分支）+ 需求 worktree（装好依赖）+ 当时的 PRD 缓存快照 + 沙盒 HOME + 沙盒运行目录与配置 + 假 lark-cli 的状态
 *   startSandbox / fileBug / stopSandbox：起三个进程、等 poller 初始化通知断点后「提 bug」（表里加记录 + 通知私聊放卡片）、收工
 * 纯函数（sandboxConfigOf / notifyCardOf / firstParentAt 的参数）带单测；其余是 IO。
 */
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const botRoot = resolve(here, '..', '..')
const realHome = process.env.REPLAY_REAL_HOME || homedir()

// 沙盒放在 bot 工作区外面（aven 11-28，同分身回放 scripts/twin-replay/run.mjs）：沙盒里的业务仓提交 .ts/.tsx 时，lint-staged 沿父目录找 node_modules/.bin，
// 放在 lark-bot/runtime 下会撞上 lark-bot/node_modules 指向自己的软链（ELOOP），提交钩子挂死。默认 ~/.bug-replay/runs/<数据集所属需求>/<轮次>，
// 父目录里没有 node_modules；REPLAY_RUNS_ROOT 可改根。数据集照旧在 runtime/lark-replay 下（只读，不在里面提交）。
// 旧轮次还在数据集旁边的 runs/ 下：只读的（score.mjs）找不到新位置时回落那里（legacy）。纯函数。
export const RUNS_HOME_DIR = '.bug-replay'
export const runDirOf = ({ datasetDir, runName, env = process.env, home = realHome, exists = existsSync, legacy = false }) => {
  const fresh = join(env.REPLAY_RUNS_ROOT || join(home, RUNS_HOME_DIR, 'runs'), basename(dirname(datasetDir)), runName)
  const old = join(dirname(datasetDir), 'runs', runName)
  return legacy && !exists(fresh) && exists(old) ? old : fresh
}

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts }).trim()
const git = (cwd, args, opts) => sh('git', ['-C', cwd, ...args], opts)

// 沙盒配置：照线上配置，去掉会把沙盒连回真实世界的（应用令牌、GitLab）、关掉后台杂活；通知会话一直在「工作时间」。纯函数。
export const sandboxConfigOf = (real) => {
  const config = structuredClone(real)
  for (const key of ['botAppId', 'gitlab', 'twin', 'mailRelay', 'forwardedMail', 'chatRetention']) delete config[key]
  config.selfHeal = { ...(config.selfHeal || {}), selfFix: false, playbook: false, drainRestart: false, doctor: false, autoApplyCorrections: false }
  // 日报（连带每日的工程地图全量刷新、PRD 缓存清理、档案归纳——又慢又花钱）沙盒里不跑
  config.dailyReport = { ...(config.dailyReport || {}), enabled: false }
  config.archive = { ...(config.archive || {}), summarize: false }
  // 读通知按「测试中、工作时间」的 1 分钟一轮（周末 / 下班时间也一样，回放不等 10 分钟）
  const watch = config.bugTable?.watch || {}
  config.bugTable = { ...config.bugTable, watch: { ...watch, enabled: true, workHours: ['00:00', '23:59'], testing: { ...(watch.testing || {}), notifyWorkMin: 1, notifyOffMin: 1 } } }
  return config
}

// 表格自动化发到私聊的「新 bug」卡片（lib/lark-bug-watch parseBugNotification 认的格式）。纯函数。
export const notifyCardOf = ({ project, title, position, at = new Date() }) => ({
  message_id: `om_replay_notify_${position}`,
  message_position: String(position),
  create_time: at.toISOString().slice(0, 16).replace('T', ' '),
  msg_type: 'interactive',
  content: `<card title="你有一个新的Bug">\n需求ID：${project}\n问题：${title}\n</card>`,
})

// 某个远端分支在某一刻的提交：按第一父链取那一刻之前最后一个（合并进来的提交按合并时间算）。
export const branchAt = ({ repo, branch, at }) => git(repo, ['rev-list', '-1', '--first-parent', `--before=${at}`, `origin/${branch}`]) || null

const linkHome = (home) => {
  mkdirSync(join(home, '.config'), { recursive: true })
  mkdirSync(join(home, 'github'), { recursive: true })
  const skip = new Set(['.config', '.prd-cache', '.Trash', 'github', RUNS_HOME_DIR]) // 沙盒自己所在的目录不链回去
  for (const name of readdirSync(realHome)) {
    if (skip.has(name) || !(name.startsWith('.') || name === 'Library')) continue
    const target = join(home, name)
    if (!existsSync(target)) symlinkSync(join(realHome, name), target)
  }
  // ~/.config：别的照链；PTC 的状态目录各自一份（登录态拷过去，dev 服务池 / 锁 / 浏览器配置从空开始）；acme-lark 不链（没有应用 secret、网关密钥走环境变量）
  for (const name of readdirSync(join(realHome, '.config'))) {
    if (['prd-to-commit', 'acme-lark'].includes(name)) continue
    const target = join(home, '.config', name)
    if (!existsSync(target)) symlinkSync(join(realHome, '.config', name), target)
  }
  const ptc = join(home, '.config', 'prd-to-commit')
  mkdirSync(ptc, { recursive: true })
  for (const name of ['sessions', 'accounts.json']) {
    const from = join(realHome, '.config', 'prd-to-commit', name)
    if (existsSync(from)) cpSync(from, join(ptc, name), { recursive: true, filter: (src) => !src.endsWith('.lock') })
  }
}

// 时间胶囊：origin 是沙盒里的裸仓库，只有提 bug 前那一刻的几个分支；业务主仓借真仓库的对象，看不到之后的提交（git log --all 也看不到）。
const buildRepo = ({ root, home, realRepo, refs }) => {
  const objects = join(realRepo, '.git', 'objects')
  const origin = join(root, 'origin.git')
  sh('git', ['init', '-q', '--bare', origin])
  writeFileSync(join(origin, 'objects', 'info', 'alternates'), `${objects}\n`)
  for (const [branch, sha] of Object.entries(refs)) git(origin, ['update-ref', `refs/heads/${branch}`, sha])
  const repo = join(home, 'github', 'acme-web')
  sh('git', ['init', '-q', repo])
  writeFileSync(join(repo, '.git', 'objects', 'info', 'alternates'), `${objects}\n`)
  // 真仓库是浅克隆：边界提交的父提交不在对象库里，照抄 shallow 让 git 把它们当根（否则 merge-base / merge-tree 读不到父提交报错）
  const shallow = join(realRepo, '.git', 'shallow')
  if (existsSync(shallow)) for (const gitDir of [join(repo, '.git'), origin]) cpSync(shallow, join(gitDir, 'shallow'))
  git(repo, ['remote', 'add', 'origin', origin])
  git(repo, ['fetch', '-q', 'origin'])
  const hooksPath = (() => {
    try {
      return git(realRepo, ['config', '--local', 'core.hooksPath'])
    } catch {
      return ''
    }
  })()
  if (hooksPath) git(repo, ['config', 'core.hooksPath', hooksPath])
  // 主仓只检出根目录的文件（bot 只在主仓上开 worktree、读 AGENTS.md 这类根文件）
  git(repo, ['sparse-checkout', 'set', '--no-cone', '/*', '!/*/'])
  git(repo, ['checkout', '-q', '-b', 'online', 'origin/online'])
  return { repo, origin }
}

// legacy 工程（Vue2，npm 装、不在 pnpm workspace 里，根上的 pnpm install 不管它们）。
export const LEGACY_APPS = ['apps/admin/legacy-admin', 'apps/futures-admin/legacy-admin']

// 需求分支改过哪些 legacy 工程（和 online 比）：线上的需求 worktree 里这些工程是 dev.mjs 装好依赖的。纯函数（changedFiles = git diff --name-only 的行）。
export const legacyAppsTouched = (changedFiles) => LEGACY_APPS.filter((app) => changedFiles.some((file) => file.startsWith(`${app}/`)))

// 需求改过的 legacy 工程：锁文件和主仓一样、主仓装过依赖时，APFS 克隆一份 node_modules（不占盘、几十秒）；
// 对不上就不动，留给 dev.mjs prewarm 现装（npm install，慢但对）。
const seedLegacyDeps = ({ realRepo, worktree, refs, project, log }) => {
  let changed = []
  try {
    changed = git(worktree, ['diff', '--name-only', `${refs.online}...${refs[`feature/${project}`]}`]).split('\n').filter(Boolean)
  } catch (error) {
    log(`legacy 依赖：读不到需求改动（${String(error.message).slice(0, 120)}），留给 dev.mjs 现装`)
  }
  for (const app of legacyAppsTouched(changed)) {
    const realModules = join(realRepo, app, 'node_modules')
    const lock = join(app, 'package-lock.json')
    let same = false
    try {
      same = existsSync(realModules) && sh('git', ['hash-object', join(realRepo, lock)]) === git(worktree, ['rev-parse', `HEAD:${lock}`])
    } catch {}
    if (!same) {
      log(`${app}：锁文件和主仓对不上或主仓没装，留给 dev.mjs 现装`)
      continue
    }
    sh('cp', ['-c', '-R', realModules, join(worktree, app, 'node_modules')], { timeout: 10 * 60_000 })
    log(`${app}：从主仓克隆 node_modules`)
  }
}

/**
 * 建沙盒。bug：数据集里的一条（cleanRecord / attachments / preBugCommit…）。返回沙盒描述（写进 sandbox.json）。
 * install：需求 worktree 装依赖（线上的需求 worktree 是装好的；类型检查的基线要用）；需求改过的 legacy 工程另从主仓克隆 node_modules（seedLegacyDeps）。
 */
export const prepareSandbox = ({ bug, project, root, slot, datasetDir, realRepo = join(realHome, 'github', 'acme-web'), install = true, log = () => {} }) => {
  mkdirSync(root, { recursive: true })
  const home = join(root, 'home')
  linkHome(home)
  const at = bug.createdAt
  const refs = {
    [`feature/${project}`]: bug.preBugCommit?.sha || bug.preBugCommit,
    test: bug.preBugTestCommit?.sha || bug.preBugTestCommit || branchAt({ repo: realRepo, branch: 'test', at }),
    dev: branchAt({ repo: realRepo, branch: 'dev', at }),
    online: branchAt({ repo: realRepo, branch: 'online', at }),
  }
  for (const [branch, sha] of Object.entries(refs)) if (!sha) throw new Error(`${branch} 在 ${at} 之前没有提交`)
  log(`仓库：${Object.entries(refs).map(([b, s]) => `${b}=${s.slice(0, 8)}`).join(' ')}`)
  const { repo, origin } = buildRepo({ root, home, realRepo, refs })
  const worktree = join(home, 'github', project)
  git(repo, ['worktree', 'add', '-q', '-b', `feature/${project}`, worktree, `origin/feature/${project}`])
  git(worktree, ['branch', '-q', '--set-upstream-to', `origin/feature/${project}`])
  // worktree add 会沿用主仓的稀疏检出：需求 worktree 要完整检出
  git(worktree, ['sparse-checkout', 'disable'])
  // PRD 缓存：~/.prd-cache 的每日备份里、提 bug 前最近一次（只有文本资产；档案里「定过的事」「经验」都是当时的）
  const cache = join(home, '.prd-cache')
  mkdirSync(cache, { recursive: true })
  const realCache = join(realHome, '.prd-cache')
  const snapshot = git(realCache, ['rev-list', '-1', `--before=${at}`, 'HEAD'])
  if (!snapshot) throw new Error(`~/.prd-cache 在 ${at} 之前没有备份`)
  execFileSync('sh', ['-c', `git -C "${realCache}" archive ${snapshot} | tar -x -C "${cache}"`])
  log(`PRD 缓存快照：${snapshot.slice(0, 8)}`)
  // 运行目录：配置 + 说话方式 / 固定知识 / 人员名录 / 项目群绑定（任务、审计、状态都从空开始）
  const runtime = join(root, 'runtime')
  mkdirSync(runtime, { recursive: true })
  const realRuntime = process.env.REPLAY_REAL_RUNTIME || join(realHome, 'github', 'lark-bot', 'runtime')
  const realConfig = JSON.parse(readFileSync(join(realRuntime, 'lark-bot.local.json'), 'utf8'))
  const config = sandboxConfigOf(realConfig)
  writeFileSync(join(runtime, 'lark-bot.local.json'), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  for (const name of ['persona', 'knowledge', 'people.json', 'lark-project-chats.json']) {
    if (existsSync(join(realRuntime, name))) cpSync(join(realRuntime, name), join(runtime, name), { recursive: true })
  }
  const now = Date.now()
  writeFileSync(join(runtime, 'lark-bug-watch.json'), `${JSON.stringify({ version: 1, mode: 'testing', modeSince: new Date(now).toISOString(), quietWorkMs: 0, lastTickAt: now, lastNotifyReadAt: 0, lastReconcileAt: 0, failures: { notify: 0, reconcile: 0 }, retryAt: { notify: 0, reconcile: 0 } }, null, 2)}\n`)
  // 假 lark-cli 的状态：表先空着（poller 第一次对账只记基线），通知会话放一条旧消息当断点
  const fake = join(root, 'fake')
  mkdirSync(fake, { recursive: true })
  writeFileSync(join(fake, 'table.json'), `${JSON.stringify({ appToken: config.bugTable.appToken, tableId: config.bugTable.tableId, records: [] }, null, 2)}\n`)
  writeFileSync(join(fake, 'attachments.json'), `${JSON.stringify(Object.fromEntries((bug.attachments || []).map((a) => [a.fileToken || a.token, resolve(datasetDir || '.', a.localPath || a.path || '')]).filter(([token]) => token)), null, 2)}\n`)
  writeFileSync(join(fake, 'notify.json'), `${JSON.stringify({ chatId: config.bugTable.watch.notifyChatId, messages: [{ ...notifyCardOf({ project, title: '（回放台断点）', position: 100 }), content: '回放台断点' }] }, null, 2)}\n`)
  if (install) {
    log('需求 worktree 装依赖')
    sh('pnpm', ['install', '--frozen-lockfile', '--prefer-offline', '--reporter=silent'], { cwd: worktree, env: { ...process.env, HOME: home, CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20 * 60_000 })
    seedLegacyDeps({ realRepo, worktree, refs, project, log })
  }
  const sandbox = { root, home, repo, origin, worktree, runtime, fake, project, slot, refs, prdSnapshot: snapshot, bugNo: bug.bugNo, recordId: bug.cleanRecord?.record_id || bug.recordId, preparedAt: new Date().toISOString() }
  writeFileSync(join(root, 'sandbox.json'), `${JSON.stringify(sandbox, null, 2)}\n`)
  return sandbox
}

const realLarkCli = () => sh('sh', ['-c', 'command -v lark-cli'])

export const sandboxEnv = (sandbox) => {
  const port = 3200 + sandbox.slot
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('LARK_') || key.startsWith('P2C_') || key === 'NODE_TEST_CONTEXT') delete env[key]
  return {
    ...env,
    HOME: sandbox.home,
    LARK_RUNTIME_DIR: sandbox.runtime,
    LARK_BOT_CONSUMER_ROOT: sandbox.repo,
    LARK_BOT_PRD_CACHE: join(sandbox.home, '.prd-cache'),
    LARK_CLI_BIN: join(here, 'fake-lark-cli.mjs'),
    REPLAY_FAKE_DIR: sandbox.fake,
    REPLAY_REAL_LARK_CLI: realLarkCli(),
    REPLAY_REAL_HOME: realHome,
    LARK_GATEWAY_PORT: String(port),
    LARK_GATEWAY_URL: `http://127.0.0.1:${port}`,
    LARK_GATEWAY_SECRET: randomBytes(24).toString('base64url'),
    LARK_SELF_FIX: '0',
    LARK_DRAIN_RESTART: '0',
    LARK_FAILURE_PLAYBOOK: '0',
    LARK_DOCTOR: '0',
    LARK_TWIN_SHADOW: '0',
    LARK_TWIN_DM: '0',
    LARK_KEEP_AWAKE: '0',
    LARK_MIRROR_BACKFILL: '0',
    P2C_PORT_SHIFT: String(1100 * (sandbox.slot + 1)),
    P2C_MAX_DEV: '2',
  }
}

const ENTRIES = {
  gateway: ['lark-gateway.mjs', 'runLarkGateway'],
  worker: ['lark-worker.mjs', 'runLarkWorker'],
  poller: ['lark-bugtable-poller.mjs', 'runLarkBugtablePoller'],
}

export const startSandbox = (sandbox) => {
  const env = sandboxEnv(sandbox)
  const logs = join(sandbox.root, 'logs')
  mkdirSync(logs, { recursive: true })
  const configPath = join(sandbox.runtime, 'lark-bot.local.json')
  const pids = {}
  for (const [name, [file, fn]] of Object.entries(ENTRIES)) {
    const code = `import(${JSON.stringify(join(botRoot, file))}).then((m) => m.${fn}({ configPath: ${JSON.stringify(configPath)}, argv: [] })).catch((e) => { console.error(e); process.exit(1) })`
    const handle = openSync(join(logs, `${name}.log`), 'a')
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { cwd: botRoot, env, stdio: ['ignore', handle, handle], detached: true })
    child.unref()
    pids[name] = child.pid
  }
  const started = { pids, startedAt: new Date().toISOString() }
  writeFileSync(join(sandbox.root, 'procs.json'), `${JSON.stringify(started, null, 2)}\n`)
  return started
}

const descendants = (pid) => {
  let kids = []
  try {
    kids = sh('pgrep', ['-P', String(pid)]).split('\n').filter(Boolean).map(Number)
  } catch {}
  return kids.flatMap((kid) => [kid, ...descendants(kid)])
}

export const stopSandbox = (sandbox) => {
  let pids = {}
  try {
    pids = JSON.parse(readFileSync(join(sandbox.root, 'procs.json'), 'utf8')).pids
  } catch {}
  // 先收子孙（AI 会话、dev 服务、浏览器），再收三个进程；脱离了进程树的 dev 服务按命令行里的沙盒路径再收一遍
  const all = Object.values(pids).flatMap((pid) => [...descendants(pid), pid])
  for (const pid of all) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {}
  }
  try {
    sh('pkill', ['-f', sandbox.root])
  } catch {}
}

/** poller 第一次读通知会话、记下断点之后才「提 bug」（否则这条会被当成断点之前的旧消息）。 */
export const pollerReady = (sandbox) => {
  try {
    return Boolean(JSON.parse(readFileSync(join(sandbox.runtime, 'lark-bug-watch.json'), 'utf8')).cursor)
  } catch {
    return false
  }
}

export const fileBug = ({ sandbox, bug, title }) => {
  const table = JSON.parse(readFileSync(join(sandbox.fake, 'table.json'), 'utf8'))
  // QA 提单时自己写在备注里的那一行（PRD 链接）是提单时就有的信息，放回去；bot 写的备注都不带
  const row = structuredClone(bug.cleanRecord)
  const remarkField = 'remarkField' in (bug.fieldNames || {}) ? bug.fieldNames.remarkField : '备注'
  if (bug.filingNotes?.qaFilingRemark) row.fields[remarkField] = bug.filingNotes.qaFilingRemark
  table.records = [row]
  writeFileSync(join(sandbox.fake, 'table.json'), `${JSON.stringify(table, null, 2)}\n`)
  const notify = JSON.parse(readFileSync(join(sandbox.fake, 'notify.json'), 'utf8'))
  notify.messages.push(notifyCardOf({ project: sandbox.project, title, position: 101 }))
  writeFileSync(join(sandbox.fake, 'notify.json'), `${JSON.stringify(notify, null, 2)}\n`)
  const filedAt = new Date().toISOString()
  writeFileSync(join(sandbox.root, 'filed.json'), `${JSON.stringify({ filedAt, title }, null, 2)}\n`)
  return filedAt
}
