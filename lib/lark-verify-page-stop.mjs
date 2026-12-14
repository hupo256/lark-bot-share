/**
 * 任务收尾停掉工作区的页面验证服务（只给 worker 用：收尾链上的一步，gateway 不需要它，也不该在 gateway 里起子进程停别人的服务）。
 * 异步（aven 11-25）：原来同步子进程停服务，配了 verify 的单收尾最多卡 worker 约 5 秒（超时 20 秒）；现在 await 异步子进程。
 */

import { spawnResult } from './lark-spawn-async.mjs'
import { VERIFY_PAGE_TOOL } from './lark-verify-page.mjs'

// 没起过服务就什么都不做。必须在提交、删临时工作区之前，调用方 await 完再往下走：服务边跑边删会删不干净
//（10-23 实测：依赖目录被删后 vite 在工作区根上另建 .vite 缓存，git worktree remove 报目录非空）。
// spawn 可注入（单测），同步 / 异步都行；返回 Promise，永不 reject（失败只记日志）。
export const stopVerifyServer = async (cwd, { spawn = spawnResult, log = console.log } = {}) => {
  if (!cwd) return
  try {
    const result = await spawn(process.execPath, [VERIFY_PAGE_TOOL, 'stop', '--cwd', cwd], { timeout: 20_000 })
    const out = String(result?.stdout || '').trim()
    if (out && !out.startsWith('这个工作区没有')) log(`[lark-worker] ${out}`)
  } catch (error) {
    log(`[lark-worker] 停验证服务失败（不影响收尾，3 小时后工具自动回收）：${String(error?.message || error).slice(0, 120)}`)
  }
}
