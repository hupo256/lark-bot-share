/**
 * 发版登记簿（11-29 盘发版入口）。人要的发版——任务库里的发版单、PTC 会话的命令行（scripts/lark-ship.mjs，另一个进程）——都在这里记一条：
 *   · 谁要的（origin：principal 负责人当次说的 / session PTC 会话 / bot（只剩 12-01 前自动发版留下的旧任务），明写、跟着记录走，不从任务号前缀猜）；
 *   · 哪条车道（key：同一需求一次只发一次，谁先谁后问 lib/lark-requirement shipLaneBlocker，这里只提供跨进程的锁 lanes/<key>.lock）；
 *   · 在等车道 waiting / 在发 running / 发完（queued 只剩自动发版时代的旧记录，lib/lark-ship-exec 丢掉；aven 12-01 起 bot 不自动发版，不再记在排）；
 *   · 发到哪一步（stage：critical = 要建 / 合 MR 了，合并前先记下意图 intent，worker 重启后按它补登记部署等待或记中断）。
 * 一次发版一个文件（runtime/lark-ship-queue/<id>.json），整写走 lib/lark-fs 原子写；锁用独占新建（O_EXCL），进程没了 / 记录已发完 / 超过 4 小时算过期。
 */

import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { createExclusive, pidAlive, writeJsonAtomic } from './lark-fs.mjs'
import { larkShipQueueDir } from './lark-paths.mjs'
import { shipLaneBlocker, shipLaneKeyOf } from './lark-requirement.mjs'

export const SHIP_ORIGINS = Object.freeze(['principal', 'session', 'bot'])
// 进程还在时算活着的状态：在等车道 / 在发
export const LIVE_STATES = Object.freeze(['waiting', 'running'])
export const LANE_LOCK_MAX_MS = 4 * 3600_000
// 任务库发版单 / 命令行等车道最多等多久（前面那次等自测 40 分钟 + 等槽位 45 分钟就到顶了）
export const INLINE_LANE_WAIT_MS = 90 * 60_000
export const LANE_POLL_MS = 15_000
// 发完的记录留 3 天（排查用），worker 每拍清一次（lib/lark-ship-exec）
export const FINISHED_KEEP_MS = 3 * 24 * 3600_000

const safe = (value) => String(value).replace(/[^\w.-]+/g, '_')
const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** 发版结果 → 记录状态。纯函数。 */
export const finishedStateOf = (out) => (['done', 'failed', 'blocked'].includes(out?.status) ? out.status : 'failed')

export const createShipRegistry = ({ dir = larkShipQueueDir, pid = process.pid, now = Date.now, isAlive = pidAlive } = {}) => {
  const fileOf = (id) => join(dir, `${safe(id)}.json`)
  const lockOf = (key) => join(dir, 'lanes', `${safe(key)}.lock`)
  const iso = () => new Date(now()).toISOString()
  // 建的时间（车道先来后到按它排）：同一进程里严格递增，同一毫秒记的两条也分得出先后
  let last = 0
  const stamp = () => {
    last = Math.max(now(), last + 1)
    return new Date(last).toISOString()
  }
  const list = () => (existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => readJson(join(dir, name))).filter((row) => row?.id) : [])
  const get = (id) => readJson(fileOf(id))
  const put = (entry) => {
    writeJsonAtomic(fileOf(entry.id), entry, { trailingNewline: true })
    return entry
  }
  const patch = (id, change) => {
    const current = get(id)
    return current ? put({ ...current, ...change, updatedAt: iso() }) : null
  }
  const isLive = (entry) => LIVE_STATES.includes(entry?.state) && isAlive(entry.pid)
  const live = () => list().filter(isLive)

  /** 占车道锁（跨进程）。已经是自己的算占到；锁的主人进程没了 / 记录已不在活着的状态 / 超过 4 小时，清掉再占一次。 */
  const tryLock = (key, holder) => {
    const path = lockOf(key)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (createExclusive(path, JSON.stringify({ holder, pid, at: iso() }))) return true
      const lock = readJson(path)
      if (lock?.holder === holder) return true
      const owner = lock?.holder ? get(lock.holder) : null
      const stale = !lock || !isAlive(lock.pid) || now() - Date.parse(lock.at || 0) > LANE_LOCK_MAX_MS || (owner && !LIVE_STATES.includes(owner.state))
      if (!stale) return false
      // 清之前再读一次：别把刚被别人换上的新锁删了
      const again = readJson(path)
      if (again && (again.holder !== lock?.holder || again.at !== lock?.at)) return false
      rmSync(path, { force: true })
    }
    return false
  }
  const unlock = (key, holder) => {
    if (!key) return
    const lock = readJson(lockOf(key))
    if (lock?.holder === holder) rmSync(lockOf(key), { force: true })
  }
  const lockHolder = (key) => readJson(lockOf(key))?.holder || null
  const prune = () => {
    for (const row of list()) {
      const done = !['queued', ...LIVE_STATES].includes(row.state)
      if (done && now() - Date.parse(row.finishedAt || row.updatedAt || row.createdAt || 0) > FINISHED_KEEP_MS) rmSync(fileOf(row.id), { force: true })
    }
  }
  return { dir, pid, now, stamp, list, get, put, patch, isLive, live, tryLock, unlock, lockHolder, prune }
}

let defaultRegistry = null
export const defaultShipRegistry = () => (defaultRegistry ||= createShipRegistry())

/**
 * 发版前等车道（任务库发版单、命令行这种当场发的）：车道上没人挡（lib/lark-requirement shipLaneBlocker）、锁也占到了才往下走；
 * 等满 maxWaitMs 还没轮到返回 { ok: false, blocker }。返回 { ok, waitedMs }。
 */
export const acquireLane = async ({ registry, entry, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), maxWaitMs = INLINE_LANE_WAIT_MS, pollMs = LANE_POLL_MS, log = () => {} }) => {
  const started = registry.now()
  let said = false
  for (;;) {
    const blocker = shipLaneBlocker({ ship: entry, ships: registry.live() })
    if (!blocker && registry.tryLock(entry.key, entry.id)) return { ok: true, waitedMs: registry.now() - started }
    const by = blocker?.id || registry.lockHolder(entry.key) || '另一次发版'
    if (registry.now() - started >= maxWaitMs) return { ok: false, blocker: by, waitedMs: registry.now() - started }
    if (!said) log(`同一需求（${entry.key}）还有一次发版在跑（${by}），等它发完`)
    said = true
    await sleep(pollMs)
  }
}

/**
 * 给 lib/lark-ship runShipAction 的车道钩子（deps.lane）：
 *   acquire({ projectId, branch, env })：定了分支之后、推之前调。当场发的（任务库发版单 / 命令行）记一条 waiting、等车道。
 *   enterCritical(intent)：要建 / 合 MR 之前调，记下意图（worker 重启后按它补登记）；返回 true。
 *   recordIntent(change)：意图补字段（MR 建好了）；settled()：部署等待登记了，不用再补。close(out)：收尾、放锁。
 */
export const createShipLane = ({ registry, task, origin, sleep, log }) => {
  let entry = null
  let locked = false
  const iso = () => new Date(registry.now()).toISOString()
  return {
    acquire: async ({ projectId, branch, env }) => {
      const key = shipLaneKeyOf({ project: projectId, branch })
      entry = registry.put({
        id: `inline-${safe(task.id)}-${registry.now()}`, kind: 'inline', origin, key, project: projectId || null, branch, env,
        taskId: origin === 'principal' ? task.id : null, state: 'waiting', pid: registry.pid, stage: null, createdAt: registry.stamp(),
      })
      const got = await acquireLane({ registry, entry, sleep, log })
      if (!got.ok) {
        registry.patch(entry.id, { state: 'blocked', finishedAt: iso() })
        return { ok: false, text: `${branch} 没发 ${env}：同一需求（${key}）还有一次发版在跑（${got.blocker}），等了 ${Math.round(got.waitedMs / 60_000)} 分钟没轮到，先没发；它发完再说一次「发 ${env}」。` }
      }
      locked = true
      registry.patch(entry.id, { state: 'running', startedAt: iso() })
      return { ok: true, waitedMs: got.waitedMs }
    },
    enterCritical: (intent) => {
      if (entry) registry.patch(entry.id, { stage: 'critical', intent: { ...intent, at: iso() } })
      return true
    },
    recordIntent: (change) => {
      if (!entry) return
      const current = registry.get(entry.id)
      registry.patch(entry.id, { intent: { ...(current?.intent || {}), ...change } })
    },
    settled: () => entry && registry.patch(entry.id, { stage: 'settled' }),
    close: (out) => {
      if (!entry) return
      if (registry.get(entry.id)?.state === 'running') registry.patch(entry.id, { state: finishedStateOf(out), finishedAt: iso(), result: { status: out?.status || null, text: String(out?.text || '').slice(0, 300) } })
      if (locked) registry.unlock(entry.key, entry.id)
    },
  }
}
