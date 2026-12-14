/**
 * PRD 缓存备份的结果记账与体检判定（aven 11-14：持续失败要有人知道；备份本身失败只记日志，没人看）。
 * 状态文件 runtime/lark-prd-cache-backup-state.json（路径在 lark-paths；文件名以 -state.json 结尾，不算源码）：
 *   { last: 最近一次结果, lastSuccessAt: 最近一次成功的时间, runs: 最近 10 次 }
 *   一次结果 = { at, status, committed, files, remote, pushed, blocked, blockedFiles: [{ file, types }], skippedLarge, reason }
 * 成功 = 提交了或确认没有变化；配了远端时还要推送成功。「目录不是仓库」的跳过不记。
 * 体检（lib/lark-doctor.mjs 的 prd-backup 一项）：仓库在、但超过 3 天没成功，或最近一次有文件被泄密扫描拦下 → warn。
 * 本模块不跑 git，只读写状态文件、看缓存根有没有 .git。
 */

import { readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

import { writeJsonAtomic } from './lark-fs.mjs'
import { larkPrdBackupStatePath, larkRuntimeDir, prdCacheRoot } from './lark-paths.mjs'

const HOUR_MS = 3600_000
export const PRD_BACKUP_STALE_MS = 3 * 24 * HOUR_MS
// 备份搭日报的车（默认周一到周五 19:00）：周五成功到周一那次正好隔 3 天，留几个小时等周一这次跑完，不然每周一误报。
export const PRD_BACKUP_STALE_GRACE_MS = 6 * HOUR_MS
const KEEP_RUNS = 10
const KEEP_BLOCKED_FILES = 20

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

export const backupSucceeded = (result) => (result?.status === 'committed' || result?.status === 'clean') && (!result.remote || result.pushed === true)

// 纯函数：旧状态 + 这次结果 → 新状态。
export const nextBackupState = ({ state, result, now }) => {
  const at = new Date(now).toISOString()
  const blocked = result.blocked || []
  const run = {
    at,
    status: result.status,
    committed: result.status === 'committed',
    files: result.files || 0,
    remote: Boolean(result.remote),
    pushed: Boolean(result.pushed),
    blocked: blocked.length,
    blockedFiles: blocked.slice(0, KEEP_BLOCKED_FILES).map(({ file, types }) => ({ file, types })),
    skippedLarge: result.skippedLarge?.length || 0,
    reason: result.reason || null,
  }
  return { last: run, lastSuccessAt: backupSucceeded(result) ? at : state?.lastSuccessAt || null, runs: [...(state?.runs || []), run].slice(-KEEP_RUNS) }
}

export const recordBackupRun = ({ result, now = Date.now(), path = larkPrdBackupStatePath }) => {
  const state = nextBackupState({ state: readJson(path), result, now })
  writeJsonAtomic(path, state)
  return state
}

// 体检取数：缓存根不是仓库返回 null（这项不出现）；.git 的创建时间当「从哪天起该有备份」。
export const readPrdBackupStatus = ({ runtimeDir = larkRuntimeDir, cacheRoot = prdCacheRoot, stat = statSync } = {}) => {
  let repoSince
  try {
    repoSince = stat(join(cacheRoot, '.git')).birthtimeMs
  } catch {
    return null
  }
  return { repoSince, state: readJson(join(runtimeDir, basename(larkPrdBackupStatePath))) }
}

const days = (ms) => Math.floor(ms / (24 * HOUR_MS))
const when = (iso) => new Date(iso).toLocaleString('sv-SE').slice(5, 16)

// 纯判定：返回一条体检项 { id, level, text, action }；没什么可说的（刚建仓、还没轮到第一次）返回 null。
// 3 天内偶尔一次没成功只算 info（下次日报会再试），不私信。
export const prdBackupCheck = ({ status, now }) => {
  if (!status) return null
  const { state, repoSince } = status
  const last = state?.last || null
  const lastOk = Date.parse(state?.lastSuccessAt || '') || 0
  const idleMs = now - (lastOk || repoSince)
  const lastNote = last && last.reason ? `最近一次：${last.reason}` : last ? '' : '一次都没跑过，备份是每次发日报时顺手做的'
  if (idleMs > PRD_BACKUP_STALE_MS + PRD_BACKUP_STALE_GRACE_MS) {
    const head = lastOk ? `PRD 缓存备份已经 ${days(idleMs)} 天没成功（上次成功 ${when(state.lastSuccessAt)}）` : `PRD 缓存建了 git 仓库 ${days(idleMs)} 天，备份还没成功过`
    return { id: 'prd-backup', level: 'warn', text: `${head}${lastNote ? `；${lastNote}` : ''}${last?.blocked ? `；另有 ${last.blocked} 个文件被泄密扫描拦下` : ''}`, action: 'worker.log 搜「PRD 缓存备份」看原因：多半是推送没成功（远端 / 凭证）或 ~/.prd-cache/.git/index.lock 残留；修好后私信我「发日报」会再备份一次' }
  }
  if (last?.blocked) {
    const sample = (last.blockedFiles || []).slice(0, 3).map(({ file, types }) => `${file}（${(types || []).join('、')}）`).join('、')
    return { id: 'prd-backup', level: 'warn', text: `PRD 缓存备份最近一次有 ${last.blocked} 个文件被泄密扫描拦下、没提交也没推：${sample}${last.blocked > 3 ? '…' : ''}`, action: '真是密钥：从文件里拿掉（改成运行时读会话文件 / accounts.json）；是误报：在 ~/.prd-cache/.gitignore 里排除这个文件。处理完下次备份自动恢复' }
  }
  if (!last) return null
  const okNote = lastOk ? `上次成功 ${when(state.lastSuccessAt)}` : '还没成功过'
  if (!backupSucceeded(last)) return { id: 'prd-backup', level: 'info', text: `PRD 缓存备份最近一次没成功（${last.reason || last.status}），${okNote}，下次发日报时再试`, action: '' }
  return { id: 'prd-backup', level: 'ok', text: `PRD 缓存备份正常（${okNote}${last.remote ? '，已推到远端' : '，没配远端、只在本机'}）`, action: '' }
}
