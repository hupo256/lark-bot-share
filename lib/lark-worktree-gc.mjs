/**
 * 需求 worktree 清扫（aven 12-01 拍板：「worktree 7 天没动删依赖 / 构建产物，15 天没动整个删，整删前先私信我清单」）。
 *
 * 放在哪：worker 的每日运维出口（lib/lark-ops-run，日报那条跑完后、和 PRD 缓存清理同一处），不挂 gateway 的清扫定时器——
 * 要跑 git（worktree list / status / rev-list / worktree remove / branch -D），gateway 闭包不许有子进程；整删要进主仓管理锁 withRepoAdmin，
 * 那把锁只在 worker 进程里；还要看任务库里的在飞单。日报单 await 它跑完，排空重启会等它，不会删到一半被换进程。
 *
 * 候选：acme-web `git worktree list` 里路径在 ~/github/<需求号>、~/github/hotfix-*、~/github/.lark-hotfix/* 的（路径取 lib/lark-paths / lark-worker-env，
 * 不另拼）；自测服务目录 ~/github/.p2c-selftest/* 归 PTC 的 selftest-service gc（lib/lark-selftest-gc），这里不碰；主仓不碰。
 * 能动的条件（两档都要全满足，不满足的跳过、日志写原因）：
 *   · 同需求 / 同分支没有在飞或挂着的单（统一规则，aven 12-01：在飞 = 等分类 / 排队 / 在跑，挂着 = 等确认 / 卡住，或还欠一轮重跑 / 回执没送达的；
 *     failed 等终态不挡——工作区干净、提交都在远端才删，retry 时 worker 会按分支重开 worktree；并行 bug 单是同需求的单，一样算）、
 *     不在发版登记簿里在排 / 在等 / 在发（同车道或同分支）；
 *   · 没被 git worktree lock 锁着；工作区干净（git status 没有改动 / 未跟踪文件）；HEAD 上没有不在任何远端分支上的本地提交；
 *   · 最后改动时间 = 最后一次提交时间、跟踪文件的最新 mtime、构建产物目录（.next 等，跑过 dev / build 会刷新）的 mtime，取最新。
 * 两档：
 *   · ≥ 7 天：删 git 忽略的依赖 / 构建产物目录（node_modules、.next、.output、dist、.turbo、.vite…，按 git status --ignored 列出的、目录名对得上的，
 *     .env.*.local 这类本机配置不在名单里不动）；
 *   · ≥ 15 天：也先删产物；然后第一次见到 → 私信负责人清单（出口 sendPrincipalNote，kind=worktree_gc）；私信满 24 小时、期间没回「留下 <目录名>」
 *     （lib/lark-worktree-keep，gateway 记）、这期间也没再动过 → 进 withRepoAdmin 锁再核一遍干净 / 已推，`git worktree remove`（不带 --force：
 *     有未跟踪文件 git 自己会拒）；分支已合进 origin/online 的连本地分支 `branch -D`，没合的留着；删完私信一句删了哪些。
 *     「留下」不是永久的（aven 12-01）：记 keepUntil（说留下那天 + 30 天，lib/lark-worktree-keep KEEP_DAYS），到期还是 15 天没动就照上面重新私信、再等 24 小时。
 */

import { realpathSync } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { measureWorktreeUsage, parseWorktreeList, writeDiskUsage } from './lark-disk-usage.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { isProjectId, matchProjectId } from './lark-project-id.mjs'
import { defaultShipRegistry } from './lark-ship-registry.mjs'
import { isInFlight, isParked, isSettled } from './lark-task-status.mjs'
import { BASE_REF, gitAtAsync, withRepoAdmin } from './lark-worker-git.mjs'
import { repoRoot, tempWorktreeDir, worktreesDir } from './lark-worker-env.mjs'
import { WORKTREE_GC_KIND, keepActive, readGcState, readKeeps, writeGcState } from './lark-worktree-keep.mjs'

const DAY_MS = 24 * 3_600_000
const canonical = (path) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}
export const WORKTREE_PRUNE_DAYS = 7
export const WORKTREE_REMOVE_DAYS = 15
export const REMOVE_GRACE_MS = 24 * 3_600_000
// acme-web 实际的依赖 / 构建产物目录名（12-01 在 PR-02374 / PR-02838 / 自测目录上 git status --ignored 看过：node_modules、apps/*/.next、
// apps/web-next/.output、apps/admin/legacy-admin/dist；.turbo / .vite / .nuxt / storybook-static 是同类工具的产物）。只删 git 忽略的、名字在这里的目录。
export const ARTIFACT_DIR_NAMES = Object.freeze(['node_modules', '.next', '.output', 'dist', '.turbo', '.vite', '.nuxt', 'storybook-static'])
const ACTIVE_SHIP_STATES = new Set(['queued', 'waiting', 'running'])

/** 这个 worktree 是不是清扫的候选：需求 / hotfix / bot 临时 hotfix 目录；别的（主仓、自测服务、人手开在别处的）返回 null。纯函数。 */
export const candidateKindOf = ({ path, dirs = { worktreesDir, tempWorktreeDir } }) => {
  const parent = dirname(path)
  const name = basename(path)
  if (parent === dirs.tempWorktreeDir) return 'temp-hotfix'
  if (parent !== dirs.worktreesDir) return null
  if (isProjectId(name)) return 'requirement'
  if (name.startsWith('hotfix-')) return 'hotfix'
  return null
}

/** `git status --porcelain --ignored` → { dirty: 有改动 / 未跟踪的行数, artifacts: 忽略的产物目录（相对路径）}。纯函数。 */
export const statusFactsOf = (porcelain) => {
  const lines = String(porcelain || '').split('\n').filter((line) => line.trim())
  const artifacts = lines.filter((line) => line.startsWith('!! ') && line.endsWith('/')).map((line) => line.slice(3, -1))
    .filter((rel) => ARTIFACT_DIR_NAMES.includes(rel.split('/').pop()))
  return { dirty: lines.filter((line) => !line.startsWith('!! ')).length, artifacts }
}

/** 这个 worktree 的需求号：目录名是需求号就是它，否则从目录名 / 分支名里认。纯函数。 */
export const projectOfWorktree = ({ path, branch }) => (isProjectId(basename(path)) ? basename(path).toUpperCase() : matchProjectId(`${basename(path)} ${branch || ''}`))

/**
 * 还占着这个 worktree 的原因（任务 / 发版）；没有返回 null。纯函数。
 * 任务：在飞（等分类 / 排队 / 在跑）、挂着（等确认 / 卡住）、或还没收口（欠一轮重跑、回执没送达，lib/lark-task-status isSettled）才算占着；
 * failed 等终态不算（aven 12-01 统一规则：原来「任何非终态 + failed」都挡，failed 的单一直不处置，worktree 就永远删不掉）。
 */
export const busyReasonOf = ({ wt, tasks = [], ships = [] }) => {
  const project = projectOfWorktree(wt)
  const sameTask = (task) => (project && String(task.project || '').toUpperCase() === project) || (wt.branch && (task.branch === wt.branch || task.quotedBranch === wt.branch))
  const task = tasks.find((t) => t && sameTask(t) && (isInFlight(t.status) || isParked(t.status) || !isSettled(t)))
  if (task) return `任务 ${task.id} 还没了结（${task.status}）`
  const ship = ships.find((s) => s && ACTIVE_SHIP_STATES.has(s.state) && ((project && s.key === project) || (wt.branch && s.branch === wt.branch)))
  if (ship) return `发版登记 ${ship.id} 还在${ship.state === 'running' ? '发' : '排'}`
  return null
}

const daysAgo = (ms, now) => Math.max(0, Math.floor((now - ms) / DAY_MS))

/**
 * 纯判定：每个候选 worktree 这轮做什么。facts：inspectWorktree 的结果；keeps / notified：两份小文件里的（按路径）。
 * 返回 [{ path, name, branch, action, reason, prune }]：
 *   action：skip 跳过 / prune 只删产物 / keep 他说留下、还没到 keepUntil（只删产物）/ notify 私信清单（含留下到期的） / wait 私信过、没满 24 小时 / remove 整删；
 *   prune：这轮要不要删产物（有产物且满 7 天、条件都满足）。
 */
export const planWorktreeGc = ({ facts = [], tasks = [], ships = [], keeps = {}, notified = {}, now = Date.now(), pruneDays = WORKTREE_PRUNE_DAYS, removeDays = WORKTREE_REMOVE_DAYS, graceMs = REMOVE_GRACE_MS }) => facts.map((fact) => {
  const base = { path: fact.path, name: fact.name, branch: fact.branch, head: fact.head, lastTouchedMs: fact.lastTouchedMs, prune: false }
  const skip = (reason) => ({ ...base, action: 'skip', reason })
  if (fact.locked) return skip('git worktree lock 锁着')
  const busy = busyReasonOf({ wt: fact, tasks, ships })
  if (busy) return skip(busy)
  if (fact.status !== 'clean') return skip(fact.status === 'dirty' ? '工作区有未提交的改动 / 未跟踪的文件' : '读不到工作区状态')
  if (fact.unpushed == null) return skip('读不到本地提交是否都在远端')
  if (fact.unpushed > 0) return skip(`有 ${fact.unpushed} 个本地提交不在远端`)
  if (!Number.isFinite(fact.lastTouchedMs)) return skip('读不到最后改动时间')
  const age = now - fact.lastTouchedMs
  if (age < pruneDays * DAY_MS) return skip(`${daysAgo(fact.lastTouchedMs, now)} 天前动过`)
  const prune = (fact.artifacts || []).length > 0
  if (age < removeDays * DAY_MS) return prune ? { ...base, action: 'prune', reason: `${daysAgo(fact.lastTouchedMs, now)} 天没动`, prune } : skip(`${daysAgo(fact.lastTouchedMs, now)} 天没动，产物已经清过`)
  if (keepActive(keeps[fact.path], now)) return { ...base, action: 'keep', reason: `你 ${String(keeps[fact.path].at || '').slice(5, 10)} 说留下（留到 ${String(keeps[fact.path].keepUntil || '').slice(5, 10) || '30 天后'}）`, prune }
  const seen = notified[fact.path]
  const unchanged = seen && seen.head === fact.head && Number(seen.lastTouchedMs) >= fact.lastTouchedMs
  if (!unchanged) return { ...base, action: 'notify', reason: `${daysAgo(fact.lastTouchedMs, now)} 天没动`, prune }
  if (now - Date.parse(seen.at || '') >= graceMs) return { ...base, action: 'remove', reason: `${daysAgo(fact.lastTouchedMs, now)} 天没动，私信满 24 小时没说留下`, prune }
  return { ...base, action: 'wait', reason: '私信过，还没满 24 小时', prune }
})

const pad = (n) => String(n).padStart(2, '0')
const mmdd = (ms) => `${pad(new Date(ms).getMonth() + 1)}-${pad(new Date(ms).getDate())}`

/** 整删前的私信。纯函数。 */
export const sayWillRemove = ({ items, removeDays = WORKTREE_REMOVE_DAYS }) => [
  `这 ${items.length} 个需求 worktree ${removeDays} 天没动了（工作区干净、提交都在远端、没有在跑的单），24 小时后我整个删掉（git worktree remove；已合进 online 的本地分支一起删，没合的留着）：`,
  ...items.map((item) => `- ${item.name}（${item.branch || '没在分支上'}，最后改动 ${mmdd(item.lastTouchedMs)}）`),
  `要留哪个就回「留下 ${items[0].name}」，几个一起用空格隔开。`,
].join('\n')

/** 删完的私信。纯函数。 */
export const sayRemoved = ({ removed = [], failed = [] }) => [
  ...(removed.length ? [`已删 ${removed.length} 个需求 worktree：`, ...removed.map((item) => `- ${item.name}${item.branch ? (item.branchDeleted ? `（本地分支 ${item.branch} 已合进 online，一起删了）` : `（分支 ${item.branch} 还没合进 online，留着）`) : ''}`)] : []),
  ...(failed.length ? [`没删成 ${failed.length} 个，明天再试：`, ...failed.map((item) => `- ${item.name}：${item.reason}`)] : []),
].join('\n')

// 跟踪文件的最新 mtime：git ls-files 列出来逐个 stat（几万个文件约半秒，异步分批，不卡事件循环）。
const newestTrackedMtime = async ({ path, git }) => {
  const res = await git(path, ['ls-files', '-z'])
  if (res.status !== 0) return null
  const files = res.stdout.split('\0').filter(Boolean)
  let newest = null
  for (let i = 0; i < files.length; i += 256) {
    const times = await Promise.all(files.slice(i, i + 256).map((file) => stat(join(path, file)).then((s) => s.mtimeMs, () => null)))
    for (const t of times) if (t != null && (newest == null || t > newest)) newest = t
  }
  return newest
}

/** 读一个 worktree 的现场（异步 git）。git(cwd, args) → spawnSync 同形结果。 */
export const inspectWorktree = async ({ wt, git = gitAtAsync }) => {
  const fact = { ...wt, name: basename(wt.path), status: 'error', unpushed: null, artifacts: [], lastTouchedMs: null }
  const status = await git(wt.path, ['status', '--porcelain', '--ignored'])
  if (status.status === 0) {
    const { dirty, artifacts } = statusFactsOf(status.stdout)
    fact.status = dirty ? 'dirty' : 'clean'
    fact.artifacts = artifacts
  }
  const unpushed = await git(wt.path, ['rev-list', '--count', 'HEAD', '--not', '--remotes'])
  if (unpushed.status === 0 && /^\d+$/.test(unpushed.stdout.trim())) fact.unpushed = Number(unpushed.stdout.trim())
  const commit = await git(wt.path, ['log', '-1', '--format=%ct', 'HEAD'])
  const commitMs = commit.status === 0 && /^\d+$/.test(commit.stdout.trim()) ? Number(commit.stdout.trim()) * 1000 : null
  const tracked = await newestTrackedMtime({ path: wt.path, git })
  const artifactTimes = await Promise.all(fact.artifacts.map((rel) => stat(join(wt.path, rel)).then((s) => s.mtimeMs, () => null)))
  const times = [commitMs, tracked, ...artifactTimes].filter(Number.isFinite)
  fact.lastTouchedMs = times.length ? Math.max(...times) : null
  return fact
}

/** 删产物目录（只删 inspect 时列出来的、相对 worktree 的路径）。返回删掉的个数。 */
export const pruneArtifacts = async ({ path, artifacts = [] }) => {
  let removed = 0
  for (const rel of artifacts) {
    if (!rel || rel.startsWith('/') || rel.split('/').includes('..') || !ARTIFACT_DIR_NAMES.includes(rel.split('/').pop())) continue
    await rm(join(path, rel), { recursive: true, force: true }).then(() => { removed += 1 }, () => {})
  }
  return removed
}

/**
 * 整删一个 worktree：进主仓管理锁，锁里再核一遍干净 / 已推（这 24 小时里有人动过就不删），git worktree remove（不带 --force），
 * 分支合进了 origin/online 才 branch -D。返回 { ok, branchDeleted, reason }。
 */
export const removeWorktree = ({ repo = repoRoot, item, git = gitAtAsync, lock = withRepoAdmin, baseRef = BASE_REF }) => lock(async () => {
  const status = await git(item.path, ['status', '--porcelain'])
  if (status.status !== 0 || status.stdout.trim()) return { ok: false, reason: status.status !== 0 ? '读不到工作区状态' : '这期间有了未提交的改动' }
  const unpushed = await git(item.path, ['rev-list', '--count', 'HEAD', '--not', '--remotes'])
  if (unpushed.status !== 0 || unpushed.stdout.trim() !== '0') return { ok: false, reason: '这期间有了不在远端的本地提交' }
  const removed = await git(repo, ['worktree', 'remove', item.path])
  if (removed.status !== 0) return { ok: false, reason: `git worktree remove 失败：${String(removed.stderr || removed.stdout).trim().split('\n')[0].slice(0, 120)}` }
  let branchDeleted = false
  if (item.branch && (await git(repo, ['merge-base', '--is-ancestor', item.branch, baseRef])).status === 0) {
    branchDeleted = (await git(repo, ['branch', '-D', item.branch])).status === 0
  }
  return { ok: true, branchDeleted }
})

const listShips = () => {
  try {
    return defaultShipRegistry().list()
  } catch {
    return null
  }
}

/**
 * 跑一轮（worker 每日运维出口调）。读不到任务库 / 发版登记就整轮不整删、不删产物（宁可不动），只记日志。
 * deps 可换（单测）：git、listWorktrees、listShips、send、lock、readKeeps、readState、writeState、measure、now、dirs、repo。
 * 返回 { status: done | skipped | failed, plan, removed, failed, notified }。
 */
export const runWorktreeGc = async ({ config = {}, listTasks = null, deps = {}, log = console.log } = {}) => {
  const say = (text) => log(`[lark-worker] worktree 清扫：${text}`)
  // 单测进程里没注入 git 不碰真实的 acme-web
  if (process.env.NODE_TEST_CONTEXT && !deps.git) return { status: 'off' }
  const now = (deps.now || Date.now)()
  const repo = deps.repo || repoRoot
  const git = deps.git || gitAtAsync
  try {
    const tasks = listTasks ? await listTasks().catch(() => null) : null
    const ships = (deps.listShips || listShips)()
    if (!Array.isArray(tasks) || !Array.isArray(ships)) {
      say(`读不到${Array.isArray(tasks) ? '' : '任务库'}${!Array.isArray(tasks) && !Array.isArray(ships) ? '和' : ''}${Array.isArray(ships) ? '' : '发版登记'}，这轮不动`)
      return { status: 'skipped' }
    }
    const listed = await git(repo, ['worktree', 'list', '--porcelain'])
    if (listed.status !== 0) {
      say(`列不出 worktree（${String(listed.stderr).trim().slice(0, 120)}），这轮不动`)
      return { status: 'failed' }
    }
    // git 报的是解析过软链的真实路径（macOS 的 /var → /private/var 这类），目录也按真实路径比
    const raw = deps.dirs || { worktreesDir, tempWorktreeDir }
    const dirs = { worktreesDir: canonical(raw.worktreesDir), tempWorktreeDir: canonical(raw.tempWorktreeDir) }
    const candidates = parseWorktreeList(listed.stdout).filter((wt) => !wt.bare && !wt.prunable && candidateKindOf({ path: wt.path, dirs }))
    const facts = []
    for (const wt of candidates) facts.push(await inspectWorktree({ wt, git }))
    const state = (deps.readState || readGcState)()
    const keeps = (deps.readKeeps || readKeeps)().keep || {}
    const plan = planWorktreeGc({ facts, tasks, ships, keeps, notified: state.notified || {}, now })
    for (const item of plan) if (item.action === 'skip') say(`跳过 ${item.name}：${item.reason}`)

    let prunedDirs = 0
    for (const item of plan.filter((p) => p.prune)) {
      const n = await pruneArtifacts({ path: item.path, artifacts: facts.find((f) => f.path === item.path)?.artifacts })
      prunedDirs += n
      if (n) say(`${item.name}（${item.reason}）删了 ${n} 个依赖 / 构建产物目录`)
    }

    const send = deps.send || sendPrincipalNote
    const day = new Date(now).toLocaleDateString('sv-SE')
    const removed = []
    const failed = []
    for (const item of plan.filter((p) => p.action === 'remove')) {
      const out = await removeWorktree({ repo, item, git, lock: deps.lock || withRepoAdmin })
      if (out.ok) removed.push({ ...item, branchDeleted: out.branchDeleted })
      else failed.push({ ...item, reason: out.reason })
      say(out.ok ? `整删了 ${item.name}${out.branchDeleted ? `，本地分支 ${item.branch} 已合进 online 一起删了` : ''}` : `${item.name} 没删成：${out.reason}`)
    }
    const toNotify = plan.filter((p) => p.action === 'notify')
    let notifiedOk = false
    if (toNotify.length) {
      const sent = await send({ config, text: sayWillRemove({ items: toNotify }), kind: WORKTREE_GC_KIND, idempotencyKey: `worktree-gc-warn-${day}` })
      notifiedOk = Boolean(sent?.ok)
      say(notifiedOk ? `私信了要整删的 ${toNotify.length} 个：${toNotify.map((p) => p.name).join('、')}` : `要整删的清单私信没发出去（${sent?.reason || '未知'}），明天再发`)
    }
    if (removed.length || failed.length) await send({ config, text: sayRemoved({ removed, failed }), kind: WORKTREE_GC_KIND, idempotencyKey: `worktree-gc-done-${day}` })

    // 清单只留还在等的：这轮新私信的（发成功才记）、还没满 24 小时的、删失败要明天再试的；删了 / 不再符合条件 / 说留下的都去掉（以后符合再重新私信）
    const notified = {}
    const keepEntry = (item, at) => { notified[item.path] = { name: item.name, branch: item.branch || null, head: item.head || null, lastTouchedMs: item.lastTouchedMs, at } }
    for (const item of plan) {
      const prev = state.notified?.[item.path]
      if (item.action === 'wait') keepEntry(item, prev.at)
      if (item.action === 'notify' && notifiedOk) keepEntry(item, new Date(now).toISOString())
    }
    for (const item of failed) keepEntry(item, state.notified?.[item.path]?.at || new Date(now).toISOString())
    ;(deps.writeState || writeGcState)({ notified })

    // 顺手量一次各 worktree 的占用给体检读（du 慢，一天一次；lib/lark-disk-usage）
    try {
      const usage = await (deps.measure || measureWorktreeUsage)({ repo })
      if (usage) (deps.writeUsage || writeDiskUsage)(usage)
    } catch (error) {
      say(`量占用没成（不影响清扫）：${String(error?.message || error).slice(0, 120)}`)
    }
    say(`${candidates.length} 个候选：删产物 ${plan.filter((p) => p.prune).length} 个（${prunedDirs} 个目录）、私信 ${toNotify.length} 个、整删 ${removed.length} 个${failed.length ? `、没删成 ${failed.length} 个` : ''}`)
    return { status: 'done', plan, removed, failed, notified: notifiedOk ? toNotify : [] }
  } catch (error) {
    say(`没跑成：${String(error?.message || error).slice(0, 200)}`)
    return { status: 'failed' }
  }
}

