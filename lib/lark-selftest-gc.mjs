/**
 * 自测服务 worktree 的每日清理（aven 12-01；只给 worker：要起子进程）。原件在 ai-rules：PTC 的 selftest-service.mjs gc（共用清单 selftest-service），
 * 没在跑、7 天没用的 ~/github/.p2c-selftest/<需求号>-<环境> 整个删（停 dev server、git worktree remove）——删什么、怎么判「没在跑」全在那边。
 * bot 只负责每天日报后跑一次 `gc --days 7` 并记一行日志（同 lib/lark-prd-cache-gc 的模式）。任何失败只记日志，不抛错、不影响日报。
 * 返回 { status: done | partial | failed, removed: [目录名] }。
 */

import { spawnSync } from 'node:child_process'

import { P2C_SELFTEST_SERVICE_TOOL, assertSharedPath, consumerRoot } from './lark-paths.mjs'

export const SELFTEST_GC_DAYS = 7
export const SELFTEST_GC_TIMEOUT_MS = 5 * 60_000

const lastJson = (stdout) => {
  const line = String(stdout || '').trim().split('\n').reverse().find((l) => l.startsWith('{'))
  try {
    return line ? JSON.parse(line) : null
  } catch {
    return null
  }
}

export const cleanSelftestWorktrees = ({ tool = P2C_SELFTEST_SERVICE_TOOL, repo = consumerRoot, days = SELFTEST_GC_DAYS, spawn = spawnSync, log = console.log } = {}) => {
  const say = (text) => log(`[lark-worker] 自测服务清理：${text}`)
  // 单测进程里没注入 spawn 不碰真实的自测目录
  if (process.env.NODE_TEST_CONTEXT && spawn === spawnSync) return { status: 'off', removed: [] }
  try {
    const out = spawn(process.execPath, [assertSharedPath(tool), 'gc', '--days', String(days), '--repo', repo], { encoding: 'utf8', timeout: SELFTEST_GC_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] })
    const result = lastJson(out.stdout)
    const removed = result?.removed || []
    if ((out.status === 0 || out.status === 1) && result) {
      const failed = (result.failed || []).map((item) => `${item.name}（${item.reason}）`)
      say(`删了 ${removed.length} 个${removed.length ? `：${removed.join('、')}` : ''}，留 ${(result.kept || []).length} 个${failed.length ? `；没删掉：${failed.join('；')}` : ''}`)
      return { status: out.status === 0 ? 'done' : 'partial', removed }
    }
    const reason = out.error?.message || String(out.stderr || '').trim().split('\n').slice(-2).join(' / ').slice(0, 200) || `退出码 ${out.status ?? '无'}`
    say(`没跑成：${reason}`)
    return { status: 'failed', removed: [] }
  } catch (error) {
    say(`没跑成：${error.message}`)
    return { status: 'failed', removed: [] }
  }
}
