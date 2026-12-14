/**
 * PRD 缓存的每日清理（aven 11-16「.prd-cache 会不会没有上限」；只给 worker：要起子进程）。
 * 挂在日报出口、紧跟每日备份之后（lib/lark-ops-run.mjs）：备份先把当天的文本提交进缓存根的 git，再清。
 * 删什么不在这里定，全在 PTC 的 gc.mjs（共用清单 ptc-gc）：旧运行截图（每个 spec 留最近 2 次）、旧 profile / profile 缓存、
 * 过期 dev 日志、30 天没动的项目里的图片 / 视频 / 压缩包，以及需求档案柜的生命周期（护住用例账引用的证据、压实账进 attic、
 * 挪归档 spec 进 browser-specs/_attic/、重出 INDEX 判结项）。bot 只负责每天跑一次 `--apply --cache-root <prdCacheRoot>` 并记一行日志。
 * 任何失败只记日志，不抛错、不影响日报。返回 { status: done | partial | failed, summary }。
 */

import { spawnSync } from 'node:child_process'

import { P2C_GC_TOOL, assertSharedPath, prdCacheRoot } from './lark-paths.mjs'

export const PRD_GC_TIMEOUT_MS = 5 * 60_000

const lastLines = (text, n = 3) => String(text || '').trim().split('\n').slice(-n).join(' / ').slice(0, 300)

export const cleanPrdCache = ({ root = prdCacheRoot, tool = P2C_GC_TOOL, spawn = spawnSync, log = console.log } = {}) => {
  const say = (text) => log(`[lark-worker] PRD 缓存清理：${text}`)
  try {
    const out = spawn(process.execPath, [assertSharedPath(tool), '--apply', '--cache-root', root], { encoding: 'utf8', timeout: PRD_GC_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] })
    const lines = String(out.stdout || '').split('\n')
    const summary = lines.find((line) => line.startsWith('删除：'))?.trim() || ''
    // 档案柜那行（gc 有账的需求才打）只进日志，汇总仍是「删除：」那行。
    const archive = lines.find((line) => line.startsWith('档案：'))?.trim()
    if (out.status === 0) {
      say(`${summary || '没有输出汇总行'}${archive ? `；${archive}` : ''}`)
      return { status: 'done', summary }
    }
    if (out.status === 1) {
      say(`${summary}；有项没删掉：${lastLines(out.stdout)}`)
      return { status: 'partial', summary }
    }
    const reason = out.error?.message || lastLines(out.stderr) || `退出码 ${out.status ?? '无'}`
    say(`没跑成：${reason}`)
    return { status: 'failed', summary: reason }
  } catch (error) {
    say(`没跑成：${error.message}`)
    return { status: 'failed', summary: error.message }
  }
}
