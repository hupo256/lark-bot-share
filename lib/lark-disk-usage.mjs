/**
 * acme-web 各 worktree 的磁盘占用与磁盘剩余（aven 12-01：worktree 总占用 > 100G 或磁盘剩余 < 50G 体检报警）。
 * du 一个带 node_modules 的 worktree 要几十秒，不能放在每小时的体检里现量：worker 每天清扫完 worktree 后量一次（lib/lark-worktree-gc），
 * 结果写进 larkDiskUsageStatePath；体检只读这份缓存 + 现取磁盘剩余（statfs，毫秒级），缓存过期了由 worker 的定时体检在后台补量一次（不等它）。
 * 只用异步子进程（spawn），不卡事件循环。
 */

import { spawn } from 'node:child_process'
import { readFileSync, readdirSync, statSync, statfsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { writeJsonAtomic } from './lark-fs.mjs'
import { consumerRoot, larkDiskUsageStatePath, worktreesDir } from './lark-paths.mjs'

const GB = 1024 ** 3
export const WORKTREE_USAGE_WARN_BYTES = 100 * GB
export const DISK_FREE_WARN_BYTES = 50 * GB
// 缓存多旧算过期（每天量一次，留半天余量）
export const USAGE_STALE_MS = 36 * 3_600_000
const DU_TIMEOUT_MS = 10 * 60_000

/** `git worktree list --porcelain` → [{ path, head, branch, detached, locked, prunable, bare }]（branch 去掉 refs/heads/）。纯函数。 */
export const parseWorktreeList = (text) => String(text || '').split(/\n\n+/).map((block) => {
  const entry = { path: null, head: null, branch: null, detached: false, locked: false, prunable: false, bare: false }
  for (const line of block.split('\n')) {
    const [key, ...rest] = line.split(' ')
    const value = rest.join(' ')
    if (key === 'worktree') entry.path = value
    else if (key === 'HEAD') entry.head = value
    else if (key === 'branch') entry.branch = value.replace(/^refs\/heads\//, '')
    else if (key === 'detached') entry.detached = true
    else if (key === 'locked') entry.locked = true
    else if (key === 'prunable') entry.prunable = true
    else if (key === 'bare') entry.bare = true
  }
  return entry
}).filter((entry) => entry.path)

// 异步跑一条命令，返回 { status, stdout, stderr }（spawnSync 同形）。
export const runAsync = (cmd, args, { timeoutMs = 0 } = {}) => new Promise((resolve) => {
  const out = []
  const err = []
  let child
  try {
    child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    resolve({ status: null, stdout: '', stderr: String(error?.message || error) })
    return
  }
  const timer = timeoutMs ? setTimeout(() => child.kill('SIGKILL'), timeoutMs) : null
  child.stdout.on('data', (chunk) => out.push(chunk))
  child.stderr.on('data', (chunk) => err.push(chunk))
  child.on('error', (error) => resolve({ status: null, stdout: '', stderr: String(error?.message || error) }))
  child.on('close', (status) => {
    if (timer) clearTimeout(timer)
    resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })
  })
})

/** acme-web 主仓之外的各个 worktree（需求、hotfix、自测服务都算）。读不到返回 null。 */
export const listLinkedWorktrees = async ({ repo = consumerRoot, run = runAsync } = {}) => {
  const res = await run('git', ['-C', repo, 'worktree', 'list', '--porcelain'])
  if (res.status !== 0) return null
  const list = parseWorktreeList(res.stdout)
  return list.filter((entry, index) => index > 0 && !entry.bare && !entry.prunable)
}

const duBytes = async (path, run) => {
  const res = await run('du', ['-sk', path], { timeoutMs: DU_TIMEOUT_MS })
  const kb = Number(String(res.stdout || '').trim().split(/\s+/)[0])
  return res.status === 0 && Number.isFinite(kb) ? kb * 1024 : null
}

/** 磁盘剩余（字节）；读不到 null。 */
export const freeBytesOf = (path = worktreesDir, statfs = statfsSync) => {
  try {
    const stat = statfs(path)
    return stat.bavail * stat.bsize
  } catch {
    return null
  }
}

/** 量一遍各 worktree 的占用（一个一个 du，异步）。返回 { at, totalBytes, worktrees: [{ path, bytes }], freeBytes }；列不出 worktree 返回 null。 */
export const measureWorktreeUsage = async ({ repo = consumerRoot, run = runAsync, statfs = statfsSync, now = Date.now } = {}) => {
  const list = await listLinkedWorktrees({ repo, run })
  if (!list) return null
  const worktrees = []
  for (const entry of list) worktrees.push({ path: entry.path, bytes: await duBytes(entry.path, run) })
  return { at: new Date(now()).toISOString(), totalBytes: worktrees.reduce((sum, item) => sum + (item.bytes || 0), 0), worktrees, freeBytes: freeBytesOf(worktreesDir, statfs) }
}

// 单测进程里没给路径不读不写真实运行目录。
const pathOr = (path) => path || (process.env.NODE_TEST_CONTEXT ? null : larkDiskUsageStatePath)
export const readDiskUsage = ({ path } = {}) => {
  const file = pathOr(path)
  if (!file) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}
export const writeDiskUsage = (usage, { path } = {}) => {
  const file = pathOr(path)
  if (file && usage) writeJsonAtomic(file, usage, { trailingNewline: true })
}

const gb = (bytes) => `${Math.round(bytes / GB)}G`

/**
 * 体检一项（纯函数）：usage 是缓存（可能过期 / 没有），freeBytes 是现取的磁盘剩余。
 * 剩余 < 50G 或 worktree 总占用 > 100G → warn；都没超 → ok；两样都读不到 → null（这项不出现）。
 */
export const diskUsageCheck = ({ usage = null, freeBytes = null, now = Date.now() }) => {
  if (usage == null && freeBytes == null) return null
  const fresh = usage && now - Date.parse(usage.at || '') < USAGE_STALE_MS
  const total = usage?.totalBytes ?? null
  const big = usage?.worktrees ? [...usage.worktrees].filter((item) => item.bytes).sort((a, b) => b.bytes - a.bytes).slice(0, 3).map((item) => `${item.path.split('/').slice(-1)[0]} ${gb(item.bytes)}`).join('、') : ''
  const usedText = total == null ? 'worktree 占用还没量过（每天日报后量一次）' : `acme-web worktree 共 ${gb(total)}（${usage.worktrees.length} 个${big ? `，最大 ${big}` : ''}；${fresh ? '' : '数据过期，'}${String(usage.at).slice(5, 16).replace('T', ' ')} 量的）`
  const freeText = freeBytes == null ? '磁盘剩余读不到' : `磁盘剩余 ${gb(freeBytes)}`
  const problems = [freeBytes != null && freeBytes < DISK_FREE_WARN_BYTES && `磁盘剩余不到 ${gb(DISK_FREE_WARN_BYTES)}`, total != null && total > WORKTREE_USAGE_WARN_BYTES && `worktree 总占用超过 ${gb(WORKTREE_USAGE_WARN_BYTES)}`].filter(Boolean)
  if (problems.length) return { id: 'disk', level: 'warn', text: `${problems.join('、')}：${freeText}，${usedText}`, action: '每天日报后会自动清（7 天没动删依赖 / 构建产物、15 天没动先私信再整删）；急的话看 worker.log「worktree 清扫」，或手动删不用的 ~/github/<需求号>（git worktree remove）' }
  return { id: 'disk', level: 'ok', text: `${freeText}，${usedText}` }
}

// ---- 日志目录（aven 12-08：12-07 晚上 worker.log 一小时内涨到 149G、磁盘只剩 78G 才发现，现场已删、回灌源没查到） ----
// 进程内轮转 8MB 一代，正常整个目录十几 MB；超 100MB 就是有东西在灌，趁现场还在报出来。
export const LOG_DIR = join(homedir(), 'Library', 'Logs', 'acme-lark')
const MB = 1024 ** 2
export const LOG_DIR_WARN_BYTES = 100 * MB
const mb = (bytes) => (bytes >= GB ? gb(bytes) : `${Math.round(bytes / MB)}M`)

// 目录里各文件实际占的磁盘（块数 × 512，稀疏文件不按名义大小算）；目录不在 / 读不到 → null。
export const readLogSizes = ({ dir = LOG_DIR } = {}) => {
  try {
    return readdirSync(dir).flatMap((name) => {
      const stat = statSync(join(dir, name))
      return stat.isFile() ? [{ name, bytes: typeof stat.blocks === 'number' ? stat.blocks * 512 : stat.size }] : []
    })
  } catch {
    return null
  }
}

// 体检一项（纯函数）：总占用 > 100MB → warn，点名最大的几个；没超 → ok；读不到 → null（这项不出现）。
export const logDirCheck = ({ files = null, dir = LOG_DIR }) => {
  if (!files) return null
  const total = files.reduce((sum, file) => sum + file.bytes, 0)
  const big = [...files].sort((a, b) => b.bytes - a.bytes).filter((file) => file.bytes >= MB).slice(0, 3).map((file) => `${file.name} ${mb(file.bytes)}`).join('、')
  if (total > LOG_DIR_WARN_BYTES) return { id: 'logs', level: 'warn', text: `日志目录 ${mb(total)}，超过 ${mb(LOG_DIR_WARN_BYTES)}（${big}）`, action: `先别删，看 ${dir} 里最大那个文件反复出现的是哪几行（tail / 按偏移抽几段），定位往日志里灌的来源；查完再删` }
  return { id: 'logs', level: 'ok', text: `日志目录 ${mb(total)}${big ? `（${big}）` : ''}` }
}
