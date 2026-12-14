/**
 * 需求档案的每日补归纳（docs/plan/plan-fast-accurate-cheap-2026-11-21.md 第 3 节，aven 11-21；只给 worker：要起子进程）。
 * 新需求开工前只建结构化骨架（lib/lark-archive ensureArchive，不调模型）；定过的事、用例对应、经验要模型读懂，挪到关键路径之外：
 * 挂在日报出口那一串（PRD 缓存备份 → gc 之后，lib/lark-ops-run.mjs），每天起一次 PTC 的 archive-summarize.mjs（共用清单 archive-summarize）。
 *   · 挑谁、怎么跑全在 PTC 那边：有档案、14 天内有新材料的需求里，没归纳过的优先，其次归纳后又有新材料且满 3 天的；一个跑完再跑下一个；
 *   · 一次十来分钟、几美元，所以后台跑（detached，输出追加进 runtime/lark-archive-summarize.log），不挡日报、不占 worker；
 *   · 一天最多 N 个：config.archive.summarizePerDay（默认 3，0 = 不跑）；config.archive.summarize=false 整个关掉；config.archive.summarizeModel 换模型；
 *   · 一天只起一次（状态文件记日期）；上一轮还在跑（pid 活着、不到 6 小时）不再起。
 * 任何失败只记日志，不抛错、不影响日报。spawn / now / 存活判断都可注入（单测）。返回 { status: started | off | today | running | failed, pid?, reason? }。
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { P2C_ARCHIVE_SUMMARIZE_TOOL, assertSharedPath, larkArchiveSummarizeLogPath, larkArchiveSummarizeStatePath, prdCacheRoot } from './lark-paths.mjs'

export const ARCHIVE_SUMMARIZE_PER_DAY = 3
export const ARCHIVE_SUMMARIZE_STALE_MS = 6 * 3600_000

/** 配置 → { enabled, perDay, model }；写错的值按默认算（不让一个配置笔误把日报那串弄挂）。 */
export const archiveSummarizeConfig = (localConfig) => {
  const raw = localConfig?.archive && typeof localConfig.archive === 'object' ? localConfig.archive : {}
  const perDay = Number.isInteger(raw.summarizePerDay) && raw.summarizePerDay >= 0 ? raw.summarizePerDay : ARCHIVE_SUMMARIZE_PER_DAY
  const model = typeof raw.summarizeModel === 'string' && /^[\w.[\]-]+$/.test(raw.summarizeModel.trim()) ? raw.summarizeModel.trim() : null
  return { enabled: raw.summarize !== false && perDay > 0, perDay, model }
}

const localDay = (ms) => new Date(ms).toLocaleDateString('sv-SE')
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}
const readState = (path) => {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

export const startArchiveSummaries = ({
  localConfig, now = Date.now(), cacheRoot = prdCacheRoot, tool = P2C_ARCHIVE_SUMMARIZE_TOOL, statePath = larkArchiveSummarizeStatePath, logPath = larkArchiveSummarizeLogPath,
  spawn = nodeSpawn, isAlive = pidAlive, log = console.log,
} = {}) => {
  const say = (text) => log(`[lark-worker] 档案每日归纳：${text}`)
  try {
    const config = archiveSummarizeConfig(localConfig)
    if (!config.enabled) return { status: 'off' }
    // 测试进程（node --test）没换掉 spawn 时不真起归纳（会花钱、会写真实 ~/.prd-cache）。
    if (process.env.NODE_TEST_CONTEXT && spawn === nodeSpawn) return { status: 'off' }
    const state = readState(statePath)
    if (state.pid && isAlive(state.pid) && now - Date.parse(state.startedAt || 0) < ARCHIVE_SUMMARIZE_STALE_MS) {
      say(`上一轮（pid ${state.pid}）还在跑，这次不起`)
      return { status: 'running', pid: state.pid }
    }
    if (state.day === localDay(now)) return { status: 'today' }
    const args = [assertSharedPath(tool), '--cache-root', cacheRoot, '--limit', String(config.perDay), ...(config.model ? ['--model', config.model] : [])]
    mkdirSync(dirname(logPath), { recursive: true })
    const fd = openSync(logPath, 'a', 0o600)
    let child
    try {
      writeFileSync(fd, `\n=== ${new Date(now).toISOString()} archive-summarize --limit ${config.perDay}${config.model ? ` --model ${config.model}` : ''}\n`)
      child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', fd, fd] })
    } finally {
      closeSync(fd)
    }
    child.unref?.()
    child.on?.('error', (error) => say(`起不来：${String(error?.message || error).slice(0, 160)}`))
    writeFileSync(statePath, `${JSON.stringify({ day: localDay(now), pid: child.pid ?? null, startedAt: new Date(now).toISOString(), perDay: config.perDay }, null, 2)}\n`, { mode: 0o600 })
    say(`后台起了（pid ${child.pid ?? '?'}，今天最多 ${config.perDay} 个），输出看 ${logPath}`)
    return { status: 'started', pid: child.pid ?? null }
  } catch (error) {
    say(`没起成：${String(error?.message || error).slice(0, 200)}`)
    return { status: 'failed', reason: String(error?.message || error) }
  }
}
