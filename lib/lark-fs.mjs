/**
 * 原子写文件：先写同目录 .tmp 再 rename（同一文件系统上 rename 是原子替换）。
 * 状态文件整写时进程在写一半被 kill 就留下半截 JSON，下次读失败又「返回空」→ 游标重置 / 已处理集清零。
 * 任务文件早就这么写（lark-task-store），这里统一成一个助手给别的状态文件用。
 * 跨进程锁也只在这里，两种按临界区长短分：
 *   · withDirLock（异步、可长持、等不到抛错）：锁里要 await 的——应用令牌（lib/lark-tenant-token）、bug 表记录（lib/lark-bug-record-io）；
 *   · withFileLock / updateJsonLocked（同步、几毫秒、等不到照旧不加锁做）：几个进程都改的小 JSON 读改写；
 *   · createExclusive + pidAlive（不等、只试一次）：持有时间长、按持有进程活没活判过期的锁 / 租约——发版车道（lib/lark-ship-registry）。
 *
 * 跨进程的「读 → 改 → 写」（11-29 复查）：gateway / worker / 轮询进程都会改的同一个 JSON（回复义务、人名录、用户身份调用状态），
 * 原子写只保证不留半截，挡不住两个进程各读一份旧的、后写的把先写的盖掉。withFileLock 拿一个 <文件>.lock（O_EXCL 建），
 * 在锁里现读、改、原子写；锁超过 staleMs 没放（持锁进程被杀）当死锁撬掉；等锁超过 waitMs 不再等、照旧不加锁做（少记一笔好过卡住入口）。
 * 同步实现：调用方原来都是同步读改写，换上不用改调用链；锁里只做本机文件读写，几毫秒。
 */

import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const writeFileAtomic = (path, data, { mode = 0o600 } = {}) => {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, data, { mode })
  renameSync(tmp, path)
}

export const writeJsonAtomic = (path, value, { mode = 0o600, trailingNewline = false } = {}) =>
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}${trailingNewline ? '\n' : ''}`, { mode })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 跨进程锁：mkdir 原子；拿不到就等；锁目录超过 staleMs 没动静（持锁进程死了）就清掉重来；等满 attempts 次抛「等<label>超时」。
 * 锁目录里记一个持有者标记，释放时只删自己的那把（被当成死锁清掉、别人已经重新拿到的不动）。staleMs 要比持锁最长的那一段长。
 */
export const withDirLock = async (lockDir, fn, { wait = sleep, now = Date.now, staleMs = 30_000, attempts = 40, intervalMs = 250, label = '锁' } = {}) => {
  mkdirSync(dirname(lockDir), { recursive: true })
  const owner = `${process.pid}-${randomBytes(4).toString('hex')}`
  const ownerFile = join(lockDir, 'owner')
  for (let attempt = 1; ; attempt += 1) {
    try {
      mkdirSync(lockDir)
      try { writeFileSync(ownerFile, owner) } catch { /* 写不上标记：释放时照删 */ }
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let mtimeMs
      try {
        mtimeMs = statSync(lockDir).mtimeMs
      } catch {
        continue // 刚被持锁方删掉，马上再抢
      }
      if (now() - mtimeMs > staleMs) {
        rmSync(lockDir, { recursive: true, force: true })
        continue
      }
      if (attempt >= attempts) throw new Error(`等${label}超时（${lockDir}）`)
      await wait(intervalMs)
    }
  }
  try {
    return await fn()
  } finally {
    let others = false
    try { others = readFileSync(ownerFile, 'utf8') !== owner } catch { /* 没标记 / 已经没了：照删（force） */ }
    if (!others) rmSync(lockDir, { recursive: true, force: true })
  }
}

export const LOCK_TIMING = Object.freeze({ staleMs: 5000, waitMs: 2000, pollMs: 5 })
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

// 在 <path>.lock 的锁里跑 fn（同步），返回 fn 的返回值。锁文件里写持有者 pid，排查用。
export const withFileLock = (path, fn, { staleMs = LOCK_TIMING.staleMs, waitMs = LOCK_TIMING.waitMs, now = Date.now } = {}) => {
  const lock = `${path}.lock`
  mkdirSync(dirname(path), { recursive: true })
  const deadline = now() + waitMs
  let fd = null
  while (fd === null) {
    try {
      fd = openSync(lock, 'wx', 0o600)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let age = 0
      try {
        age = now() - statSync(lock).mtimeMs
      } catch {
        continue // 刚被放掉，马上再抢
      }
      if (age > staleMs) {
        rmSync(lock, { force: true })
        continue
      }
      if (now() > deadline) break
      sleepSync(LOCK_TIMING.pollMs)
    }
  }
  if (fd !== null) {
    try {
      writeFileSync(fd, String(process.pid))
    } catch {
      // 写不进 pid 不影响锁
    }
  }
  try {
    return fn()
  } finally {
    if (fd !== null) {
      closeSync(fd)
      rmSync(lock, { force: true })
    }
  }
}

const readJsonOr = (path, fallback) => {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) ?? fallback : fallback
  } catch {
    return fallback
  }
}

// 锁里现读 JSON（读不到 / 坏了按 {}）→ mutate(当前值) → 返回值不是 undefined 就原子写回。返回写下的值（没写返回当前值）。
export const updateJsonLocked = (path, mutate, options = {}) => withFileLock(path, () => {
  const current = readJsonOr(path, {})
  const next = mutate(current)
  if (next === undefined) return current
  writeJsonAtomic(path, next, options.mode ? { mode: options.mode } : {})
  return next
}, options)

/**
 * 独占新建（O_EXCL）：文件不存在才建、写入、返回 true；已经有了返回 false。跨进程的锁 / 租约（发版车道 lib/lark-ship-registry、
 * 前台构建槽位 lib/lark-frontend-slot）都靠它——两个进程同时建，只有一个成功。
 */
export const createExclusive = (path, data = '') => {
  mkdirSync(dirname(path), { recursive: true })
  let fd
  try {
    fd = openSync(path, 'wx', 0o600)
  } catch (error) {
    if (error?.code === 'EEXIST') return false
    throw error
  }
  try {
    writeSync(fd, data)
  } finally {
    closeSync(fd)
  }
  return true
}

/** 这个进程还在不在（同一台机器上）。没权限发信号（EPERM）也算在。锁 / 租约记了 pid 的，进程没了就算过期。 */
export const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}
