/**
 * 停子进程连同它起的孙进程一起停（aven 12-09）：只有这一处。
 *
 * 起因：发版自测 runCheckTool 超时只给 check.mjs 发 SIGTERM，它下面 npx → vitest → 一串 fork worker 成了孤儿
 * （PPID=1），9 个各占 2–3.6GB、共约 24GB，16GB 的机器换页换到发烫卡死。
 * 所以凡是带超时、下面会再起子进程的（测试、check.mjs、装依赖、提交钩子、AI 执行器），一律：
 * - 起的时候 `detached: true`，子进程自成一个进程组（孙进程默认留在这个组里）；
 * - 停的时候用这里的 killGroup / stopGroup 给整组发信号（process.kill(-pid)），组没了（已退）再退回只杀它本人。
 */

/** 给 child 所在的整个进程组发信号；child 不是组长（没 detached）或已退出时退回 child.kill。 */
export const killGroup = (child, signal = 'SIGTERM') => {
  try {
    if (!child?.pid) throw new Error('no pid')
    process.kill(-child.pid, signal)
  } catch {
    try { child?.kill?.(signal) } catch { /* 已经退了 */ }
  }
}

/**
 * 先整组 signal（缺省 SIGTERM），graceMs 后组里还有活的就整组 SIGKILL。
 * 看「组里还有没有活的」而不是 child 退没退：子进程收到 SIGTERM 先走、孙进程不理也照样补刀。
 * 返回取消补刀的函数（调用方确认都退了可以不调，补刀对已不存在的组是空操作）。
 */
export const stopGroup = (child, { signal = 'SIGTERM', graceMs = 5_000 } = {}) => {
  killGroup(child, signal)
  if (signal === 'SIGKILL' || !(graceMs > 0)) return () => {}
  const timer = setTimeout(() => killGroup(child, 'SIGKILL'), graceMs)
  timer.unref?.()
  return () => clearTimeout(timer)
}

// 在跑的进程组：detached 的子进程不随本进程退出（也逃出 launchd 停服务时对原进程组的清理），所以登记下来，
// 本进程退出（优雅退出最后的 process.exit / 正常跑完）时整组 SIGKILL。11-28：worker 收 SIGTERM 退出时正在自检，全量单测那一组没人杀。
const runningGroups = new Set()
let exitHooked = false
const killRunningGroups = () => {
  for (const pid of runningGroups) {
    try { process.kill(-pid, 'SIGKILL') } catch { /* 已退出 */ }
  }
  runningGroups.clear()
}

/** 登记一个 detached 起的子进程组，它退出（close）时自动注销；返回手动注销的函数。 */
export const trackGroup = (child) => {
  const pid = child?.pid
  if (!pid) return () => {}
  runningGroups.add(pid)
  if (!exitHooked) {
    exitHooked = true
    process.once('exit', killRunningGroups)
  }
  const untrack = () => runningGroups.delete(pid)
  child.once?.('close', untrack)
  return untrack
}
