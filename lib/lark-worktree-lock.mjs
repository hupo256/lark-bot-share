/**
 * worktree 写锁（aven 12-04 PR-02838：bot 的单和人工 Claude 会话同时在 /Users/you/github/PR-02838 里改文件，没有互斥，只能靠查进程 / 任务状态）。
 *
 * 锁在哪：那个 worktree 的 gitdir 下的 lark-write.lock（worktree 的 .git 是文件 → 指向 <主仓>/.git/worktrees/<名>；主仓就是 .git/）。
 * 按 worktree 各一把，worktree 删了锁跟着没；bot 和会话、别的工具都按同一条规矩找得到，不进仓库（gitdir 不在工作区里）。
 * 锁里写：谁（holder = bot / session）、id（bot 是任务 id，会话是会话 id）、pid、开始时间、心跳时间、多久没心跳算过期（ttlMs）、一句说明。
 *
 * 什么时候算放了：删掉了；或心跳超过 ttlMs（bot 5 分钟、会话默认 60 分钟——会话不会自己打心跳，每次 acquire / touch 续一次）；
 * 或记着的 pid 已经不在（会话的 pid 是 Claude Code 进程 CLAUDE_PID，会话关了锁就失效；bot 的 pid 是 worker，重启后旧锁失效）。防死锁。
 *
 * bot 这边（lark-worker 调度器，createWriteLockGate）：要改文件的单（不是分类、不是只读，lib/lark-claim-policy isLightTask）领之前看锁——
 * 别人拿着就不领、排在队里（照常领别的），每张单每把锁私信 aven 一次；领到就拿锁、每分钟续心跳，跑完放掉。
 * 会话这边：scripts/lark-lock.mjs status / acquire / touch / release。拿不到锁（bot 正在改）就等它跑完。
 * 不是 git worktree（读不到 gitdir）的不加锁，原样跑（锁只管 worktree）。
 */
import { existsSync, linkSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { isLightTask } from './lark-claim-policy.mjs'
import { larkBotRoot } from './lark-paths.mjs'

export const LOCK_FILE = 'lark-write.lock'
export const BOT_LOCK_TTL_MS = 5 * 60_000
export const BOT_HEARTBEAT_MS = 60_000
export const SESSION_LOCK_TTL_MS = 60 * 60_000
export const LOCK_TOOL = join(larkBotRoot, 'scripts', 'lark-lock.mjs')

const realFs = { exists: existsSync, stat: statSync, read: (path) => readFileSync(path, 'utf8'), write: writeFileSync, rename: renameSync, unlink: unlinkSync, link: linkSync }
const fsOf = (deps = {}) => ({ ...realFs, ...deps })

/** worktree 的 gitdir：.git 是目录就是它，是文件就按里面的 gitdir: 行；都不是给 null。 */
export const gitDirOf = (worktree, deps = {}) => {
  const fs = fsOf(deps)
  const dotGit = join(worktree, '.git')
  try {
    if (!fs.exists(dotGit)) return null
    if (fs.stat(dotGit).isDirectory()) return dotGit
    const line = String(fs.read(dotGit)).split('\n').find((l) => l.startsWith('gitdir:'))
    return line ? resolve(worktree, line.slice('gitdir:'.length).trim()) : null
  } catch {
    return null
  }
}

/** 从某个目录往上找到 worktree 根（有 .git 的那层）；找不到 null。 */
export const worktreeRootOf = (start, deps = {}) => {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (gitDirOf(dir, deps)) return dir
    if (dirname(dir) === dir) return null
  }
}

export const lockPathOf = (worktree, deps = {}) => {
  const gitDir = worktree ? gitDirOf(worktree, deps) : null
  return gitDir ? join(gitDir, LOCK_FILE) : null
}

export const pidAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** 锁现在的状态（纯函数，alive 注入）：free 没锁 / held 有人拿着 / stale 过期（心跳超时或进程不在了）。 */
export const lockStatus = ({ lock, now = Date.now(), alive = pidAlive }) => {
  if (!lock) return 'free'
  if (Number.isInteger(lock.pid) && lock.pid > 0 && !alive(lock.pid)) return 'stale'
  const beat = Date.parse(lock.heartbeatAt || lock.startedAt || '')
  const ttl = Number(lock.ttlMs) > 0 ? Number(lock.ttlMs) : SESSION_LOCK_TTL_MS
  return Number.isFinite(beat) && now - beat <= ttl ? 'held' : 'stale'
}

export const sameHolder = (lock, holder) => Boolean(lock && holder) && lock.holder === holder.holder && lock.id === holder.id

export const readLock = (path, deps = {}) => {
  const fs = fsOf(deps)
  try {
    const lock = JSON.parse(fs.read(path))
    return lock && typeof lock === 'object' && lock.holder && lock.id ? lock : null
  } catch {
    return null
  }
}

const iso = (ms) => new Date(ms).toISOString()
const tmpOf = (path) => `${path}.${process.pid}.${Date.now()}.tmp`
const writeAtomic = (fs, path, lock) => {
  const tmp = tmpOf(path)
  fs.write(tmp, `${JSON.stringify(lock, null, 2)}\n`)
  fs.rename(tmp, path)
}
// 空位上建锁：先写满临时文件再 link 过去——link 目标已有就 EEXIST，别人永远读不到半截的锁
const createExclusive = (fs, path, lock) => {
  const tmp = tmpOf(path)
  fs.write(tmp, `${JSON.stringify(lock, null, 2)}\n`)
  try {
    fs.link(tmp, path)
  } finally {
    fs.unlink(tmp)
  }
}

/**
 * 拿锁（同一个持有者再拿 = 续心跳，开始时间不变）。holder = { holder: 'bot' | 'session', id, pid?, note? }。
 * 返回 { ok: true, path, lock, took?（顶掉的过期锁） } / { ok: false, path, held（别人的锁）, status } / 不是 git worktree：{ ok: true, path: null }。
 * force：别人拿着也顶掉（会话手动用，bot 不用）。
 */
export const acquireLock = ({ worktree, holder, ttlMs, now = Date.now(), force = false, alive = pidAlive, deps = {} }) => {
  const fs = fsOf(deps)
  const path = lockPathOf(worktree, deps)
  if (!path) return { ok: true, path: null, lock: null }
  const existing = readLock(path, deps)
  const status = lockStatus({ lock: existing, now, alive })
  const mine = sameHolder(existing, holder)
  if (status === 'held' && !mine && !force) return { ok: false, path, held: existing, status }
  const lock = {
    holder: holder.holder,
    id: holder.id,
    ...(Number.isInteger(holder.pid) && holder.pid > 0 ? { pid: holder.pid } : {}),
    ...(holder.note ? { note: String(holder.note).slice(0, 200) } : {}),
    worktree: resolve(worktree),
    startedAt: mine && status === 'held' ? existing.startedAt : iso(now),
    heartbeatAt: iso(now),
    ttlMs: Number(ttlMs) > 0 ? Number(ttlMs) : holder.holder === 'bot' ? BOT_LOCK_TTL_MS : SESSION_LOCK_TTL_MS,
  }
  try {
    if (existing || fs.exists(path)) writeAtomic(fs, path, lock)
    else createExclusive(fs, path, lock) // 两边同时拿空锁，只有一边建得成
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    const raced = readLock(path, deps)
    return { ok: false, path, held: raced, status: lockStatus({ lock: raced, now, alive }) }
  }
  const after = readLock(path, deps)
  if (!sameHolder(after, holder)) return { ok: false, path, held: after, status: lockStatus({ lock: after, now, alive }) }
  return { ok: true, path, lock: after, ...(existing && !mine ? { took: { lock: existing, status } } : {}) }
}

/** 放锁：自己的、过期的直接删；别人拿着的要 force。没锁也算放了。 */
export const releaseLock = ({ worktree, holder, force = false, now = Date.now(), alive = pidAlive, deps = {} }) => {
  const fs = fsOf(deps)
  const path = lockPathOf(worktree, deps)
  if (!path) return { ok: true, path: null }
  const existing = readLock(path, deps)
  if (!existing) {
    if (fs.exists(path)) fs.unlink(path)
    return { ok: true, path }
  }
  const status = lockStatus({ lock: existing, now, alive })
  if (!sameHolder(existing, holder) && status === 'held' && !force) return { ok: false, path, held: existing, status }
  fs.unlink(path)
  return { ok: true, path, released: existing }
}

const hhmm = (value) => {
  const at = new Date(value || '')
  return Number.isNaN(at.getTime()) ? '?' : `${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')} ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}
/** 一句人话说是谁拿着（纯函数）。 */
export const describeLock = (lock, { now = Date.now() } = {}) => {
  if (!lock) return '没人拿着'
  const who = lock.holder === 'bot' ? `bot 单 ${lock.id}` : `会话 ${lock.id}`
  const beatMin = Math.max(0, Math.round((now - Date.parse(lock.heartbeatAt || lock.startedAt || '')) / 60_000))
  return `${who}${lock.pid ? `（pid ${lock.pid}）` : ''} ${hhmm(lock.startedAt)} 起拿着，心跳 ${Number.isFinite(beatMin) ? `${beatMin} 分钟前` : '不明'}、${Math.round((Number(lock.ttlMs) || SESSION_LOCK_TTL_MS) / 60_000)} 分钟没心跳失效${lock.note ? `：${lock.note}` : ''}`
}

// ── bot 这边：调度器的闸 ────────────────────────────────────────────────────

/** 这张单要不要锁：要改文件的才要（分类、只读单趟不要）；没 cwd 的不要。 */
export const needsWriteLock = ({ task, workContext }) => Boolean(workContext?.cwd) && !isLightTask({ task, workContext })

/**
 * 调度器用的闸（lark-worker）：blocked 领之前看锁，别人拿着就跳过（每张单每把锁记一次日志、私信一次）；
 * hold 领到之后拿锁 + 每分钟续心跳，返回 { ok, release }。pid = worker 自己（自己进程的 bot 锁不算别人：同 worktree 串行由调度器保证）。
 */
export const createWriteLockGate = ({ notify = async () => {}, log = console.log, pid = process.pid, alive = pidAlive, deps = {}, now = () => Date.now(), setTimer = setInterval, clearTimer = clearInterval } = {}) => {
  const told = new Set()
  const blocked = ({ task, workContext }) => {
    if (!needsWriteLock({ task, workContext })) return null
    const path = lockPathOf(workContext.cwd, deps)
    const lock = path ? readLock(path, deps) : null
    if (lockStatus({ lock, now: now(), alive }) !== 'held' || (lock.holder === 'bot' && lock.pid === pid)) return null
    const key = `${task.id}|${lock.holder}:${lock.id}:${lock.startedAt}`
    if (!told.has(key)) {
      told.add(key)
      const said = describeLock(lock, { now: now() })
      log(`[lark-worker] ${task.id} 要改 ${workContext.cwd}，worktree 被${said}；先不领，锁放了再领`)
      notify(lockWaitNote({ task, workContext, said }), { idempotencyKey: `wtlock-${task.id}-${lock.id}-${Date.parse(lock.startedAt) || 0}`.slice(0, 50) }).catch?.(() => {})
    }
    return lock
  }
  const hold = ({ task, workContext }) => {
    if (!needsWriteLock({ task, workContext })) return { ok: true, release: () => {} }
    const holder = { holder: 'bot', id: task.id, pid, note: String(task.summary || task.text || '').replace(/\s+/g, ' ').slice(0, 80) }
    const got = acquireLock({ worktree: workContext.cwd, holder, ttlMs: BOT_LOCK_TTL_MS, now: now(), alive, deps })
    if (!got.ok) return { ok: false, held: got.held, release: () => {} }
    if (!got.path) return { ok: true, release: () => {} }
    if (got.took) log(`[lark-worker] ${task.id} 顶掉 ${workContext.cwd} 的过期锁（${describeLock(got.took.lock, { now: now() })}）`)
    const timer = setTimer(() => {
      try {
        acquireLock({ worktree: workContext.cwd, holder, ttlMs: BOT_LOCK_TTL_MS, now: now(), alive, deps })
      } catch {}
    }, BOT_HEARTBEAT_MS)
    timer?.unref?.()
    return {
      ok: true,
      release: () => {
        clearTimer(timer)
        try {
          releaseLock({ worktree: workContext.cwd, holder, now: now(), alive, deps })
        } catch {}
      },
    }
  }
  return { blocked, hold }
}

// 私信 aven 的那句（纯函数）：哪张单、要改哪、谁拿着锁、怎么放。
export const lockWaitNote = ({ task, workContext, said }) =>
  `${task.project ? `${task.project} ` : ''}bot 单 ${task.id}（${String(task.summary || '').slice(0, 60) || '没有摘要'}）要改 ${workContext.cwd}，这个 worktree 被${said}。单子排着，锁放了 / 失效了再开工。会话做完跑 node ${LOCK_TOOL} release；要 bot 先做就让会话放锁。`
