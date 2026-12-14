/**
 * 工程地图（L1，docs/plan/plan-fast-accurate-cheap-2026-11-21.md 3.2）的 bot 侧：地图本身由 PTC 的共用件生成和读
 * （清单 code-map-lib / code-map，原件在 ~/.ai-rules），放在 prdCacheRoot/_maps/<应用>.md，另有 <应用>.routes.md（路由 → 页面文件）、
 * <应用>.api.md（接口路径 → 定义文件:行）两张附表。这里只做四件事，都不抛错、不挡任务：
 *   - codeMapIndexBlock({ projectApp })：给执行器系统层的一段（「先看地图再按路径读」+ 地图清单）；没有地图 / 共用库读不到返回 ''。
 *   - codeMapFor(app)：读单份地图 { app, path, text }；没有返回 null。
 *   - refreshCodeMaps()：每天日报后跑一次增量刷新（--fetch --summarize；结构化部分秒级、不调模型，新模块才调一次模型补说明）。
 *   - ensureFreshCodeMaps()：执行器开工前按需：地图核对到的提交落后源分支就先增量刷一次（不 fetch、不调模型）。
 * 源分支跟 worker 的基线一致（lib/lark-worker-git BASE_REF，默认 origin/online）。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { P2C_CODE_MAP_LIB, P2C_CODE_MAP_TOOL, assertSharedPath, consumerRoot, importShared, prdCacheRoot } from './lark-paths.mjs'
import { BASE_REF } from './lark-worker-git.mjs'

export const CODE_MAP_DAILY_TIMEOUT_MS = 10 * 60_000
export const CODE_MAP_ENSURE_TIMEOUT_MS = 60_000

const codeMapLib = await importShared(P2C_CODE_MAP_LIB).catch(() => null)

/** 系统层那一段；projectApp 可以是应用名或数组（如 'web-next'、['admin', 'legacy-admin']），给了就点名「本单涉及」 */
export const codeMapIndexBlock = ({ projectApp = null, cacheRoot = prdCacheRoot, lib = codeMapLib } = {}) => {
  if (!lib || !cacheRoot) return ''
  try {
    return lib.renderCodeMapIndex({ cacheRoot, projectApp }) || ''
  } catch {
    return ''
  }
}

/** 单份地图 */
export const codeMapFor = (app, { cacheRoot = prdCacheRoot, lib = codeMapLib } = {}) => {
  if (!lib || !cacheRoot || !app) return null
  try {
    return lib.readCodeMap({ cacheRoot, app: String(app) })
  } catch {
    return null
  }
}

const lastLine = (text) => String(text || '').trim().split('\n').filter(Boolean).pop() || ''

/**
 * 跑一次生成命令（增量）。extra：额外参数（每日 ['--fetch', '--summarize']）。
 * 返回 { status: done | failed, summary }，summary 是命令输出的 CODE_MAP 那一行或失败原因；只记日志。
 */
export const refreshCodeMaps = ({ extra = ['--fetch', '--summarize'], repo = consumerRoot, ref = BASE_REF, root = prdCacheRoot, tool = P2C_CODE_MAP_TOOL, spawn = spawnSync, timeout = CODE_MAP_DAILY_TIMEOUT_MS, log = console.log } = {}) => {
  const say = (text) => log(`[lark-worker] 工程地图：${text}`)
  try {
    const out = spawn(process.execPath, [assertSharedPath(tool), '--repo', repo, '--ref', ref, '--cache-root', root, '--quiet', ...extra], { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] })
    const line = String(out.stdout || '').split('\n').find((l) => l.startsWith('CODE_MAP:'))?.trim() || ''
    if (out.status === 0) {
      say(line || '没有输出汇总行')
      return { status: 'done', summary: line }
    }
    const reason = out.error?.message || lastLine(out.stderr) || line || `退出码 ${out.status ?? '无'}`
    say(`没刷成：${reason}`)
    return { status: 'failed', summary: reason }
  } catch (error) {
    say(`没刷成：${error.message}`)
    return { status: 'failed', summary: error.message }
  }
}

/**
 * 执行器开工前按需：地图过期（没生成过 / 源分支有新提交 / 生成器版本变了）才增量刷一次，不 fetch（worker 备 worktree 时已 fetch 过）、不调模型。
 * 返回 { refreshed: bool, status, behind }。
 */
export const ensureFreshCodeMaps = ({ repo = consumerRoot, ref = BASE_REF, cacheRoot = prdCacheRoot, lib = codeMapLib, refresh = refreshCodeMaps, log = console.log } = {}) => {
  if (!lib) return { refreshed: false, status: 'no-lib', behind: null }
  let st
  try {
    st = lib.codeMapStatus({ cacheRoot, repo, ref })
  } catch (error) {
    return { refreshed: false, status: `status-failed: ${error.message}`, behind: null }
  }
  if (!st.stale) return { refreshed: false, status: 'fresh', behind: st.behind }
  const res = refresh({ extra: [], repo, ref, root: cacheRoot, timeout: CODE_MAP_ENSURE_TIMEOUT_MS, log })
  return { refreshed: res.status === 'done', status: res.status, behind: st.behind }
}

/**
 * 开工前给这一单备好工程地图，返回放进 user 的一段（'' = 没有地图）。不抛错、不挡任务。
 *   1. online 地图过期就先增量刷（ensureFreshCodeMaps，不 fetch、不调模型）；
 *   2. 这单在需求自己的分支上干活（工作目录 HEAD ≠ 基线）：对这个工作目录现生成一份分支地图，放 <缓存根>/<需求号>/_maps/
 *      （分支上新加的模块 / 路由 / 接口 online 地图看不到，11-21 验收：分支地图能答上 98%、online 的 86%）；同一提交生成过就是 noop（十几毫秒），
 *      第一次约 3.5 秒；模块中文说明先从 online 地图的缓存拷一份，不调模型。分支地图每次覆盖，不进备份（缓存根白名单不收）。
 *   3. 目录（地图清单 + 「先看地图再按路径读」）放 user，不进系统层：它带提交号，每天 / 每个分支都变，放系统层会打掉提示缓存。
 */
export const prepareTaskCodeMap = ({ projectId = null, cwd = null, cacheRoot = prdCacheRoot, lib = undefined, refresh = refreshCodeMaps, ensure = ensureFreshCodeMaps, git = spawnSync, log = console.log } = {}) => {
  // 单测进程没注入 lib 就不碰真实缓存根、不起子进程（同 lark-voice / lark-persona 的口径）
  if (lib === undefined) lib = process.env.NODE_TEST_CONTEXT ? null : codeMapLib
  if (!lib || !cacheRoot) return ''
  try {
    ensure({ cacheRoot, lib, refresh, log })
    const branchRoot = projectId && cwd ? branchMapRootFor({ projectId, cwd, cacheRoot, git }) : null
    if (branchRoot) {
      seedSummaries({ from: cacheRoot, to: branchRoot })
      const res = refresh({ extra: [], repo: cwd, ref: 'HEAD', root: branchRoot, timeout: CODE_MAP_ENSURE_TIMEOUT_MS, log })
      const branchIndex = res.status === 'done' ? lib.renderCodeMapIndex({ cacheRoot: branchRoot }) : ''
      if (branchIndex) return `${branchIndex}\n（这份按本单工作目录的当前提交生成，含分支上新加的；online 基线的地图在 ${join(cacheRoot, '_maps')}）`
    }
    return lib.renderCodeMapIndex({ cacheRoot }) || ''
  } catch (error) {
    log(`[lark-worker] 工程地图：开工前没备好（${error.message}），这单不带地图`)
    return ''
  }
}

// 工作目录是 git 仓库、HEAD 和基线不是同一个提交 → 分支地图的缓存根；否则 null（用 online 的）。需求号只认安全格式（拼路径）。
export const branchMapRootFor = ({ projectId, cwd, cacheRoot, git = spawnSync, baseRef = BASE_REF }) => {
  if (!/^[A-Za-z]+-\d+$/.test(String(projectId))) return null
  const rev = (ref) => {
    const out = git('git', ['-C', cwd, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { encoding: 'utf8' })
    return out.status === 0 ? String(out.stdout).trim() : null
  }
  const head = rev('HEAD')
  if (!head || head === rev(baseRef)) return null
  return join(cacheRoot, String(projectId))
}

// 分支地图没有模块中文说明的缓存时，从 online 地图拷一份（不调模型）；已有就不动。
const seedSummaries = ({ from, to }) => {
  const src = join(from, '_maps', '.cache', 'summaries.json')
  const dst = join(to, '_maps', '.cache', 'summaries.json')
  if (existsSync(dst) || !existsSync(src)) return
  mkdirSync(dirname(dst), { recursive: true })
  copyFileSync(src, dst)
}
