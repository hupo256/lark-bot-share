/**
 * 发版登记收拾（worker 里，11-29 起的「发版执行器」只剩这一半）：aven 12-01 bot 自动发版全关，bot 自己发起的发版（修好接着发 held、
 * bug 自动发 test、自动发 dev）不再记进登记簿排队；12-01 后续把执行器的发版种类表、在排开发版那一半整块删了。
 * 现在只做两件事（worker 启动一次 + 每分钟一拍）：
 *   1. 收拾主人进程没了的发版登记（任务库发版单 / PTC 会话命令行，lib/lark-ship-registry createShipLane 当场记的）：
 *      合到一半的（stage critical）按意图核（lib/lark-ship-finish reconcileIntent）——合进去了补登记（真补了登记才私信一句）；
 *      没合进去 / 还没到合并的记中断（任务库发版单由任务库重领重跑；命令行的私信一句）；核不了的重试 5 次再私信。
 *   2. 登记簿里还留着的旧在排（queued，自动发版时代记的）一律丢掉、记日志；发完的按留存期清掉。
 * 排空不用等这里：人要的发版本来就是任务库里在飞的单 / 命令行自己的进程。
 */

const RECONCILE_MAX_TRIES = 5

/**
 * deps：{ reconcile(entry) → { merged, wrote?, text?, error? }, notify(text, { kind, key }), log(line) }。
 * 返回 { tick, recover }。
 */
export const createShipExecutor = ({ registry, deps }) => {
  let ticking = false
  const log = deps.log || (() => {})
  const iso = () => new Date(registry.now()).toISOString()
  const finish = (entry, state, extra = {}) => registry.patch(entry.id, { state, finishedAt: iso(), ...extra })

  // 1. 主人进程没了的
  const recover = async () => {
    for (const entry of registry.list()) {
      if (!['waiting', 'running'].includes(entry.state) || registry.isLive(entry)) continue
      if (entry.stage !== 'critical') {
        finish(entry, 'interrupted', { reason: '还没到合并就中断了' })
        log(`[lark-worker] 发版登记 ${entry.id}：主人进程没了、还没到合并，记中断`)
        continue
      }
      let seen
      try {
        seen = await deps.reconcile(entry)
      } catch (error) {
        seen = { error: String(error?.message || error).slice(0, 160) }
      }
      if (seen?.error) {
        const tries = (entry.reconcileTries || 0) + 1
        registry.patch(entry.id, { reconcileTries: tries, reconcileError: seen.error })
        if (tries < RECONCILE_MAX_TRIES) continue
        finish(entry, 'interrupted', { reason: `核不了合没合进去：${seen.error}` })
        await deps.notify?.(`发 ${entry.env}（${entry.branch}）合到一半中断了，核了 ${tries} 次都核不了合没合进去（${seen.error}），去 GitLab 看一下；合进去了的话部署等待没登记，要发再说一次「发 ${entry.env} ${entry.project || entry.branch}」。`, { kind: 'wave_result', key: `ship-reconcile-${entry.id}` })
        continue
      }
      if (seen?.merged) {
        const text = seen.text || `已合进 ${entry.env}：${entry.branch}`
        finish(entry, 'done', { result: { status: 'done', text: text.slice(0, 300) }, reconciled: true })
        if (seen.wrote) await deps.notify?.(text, { kind: 'wave_result', key: `ship-reconcile-${entry.id}` })
        log(`[lark-worker] 发版登记 ${entry.id}：合到一半中断，${text}`)
        continue
      }
      finish(entry, 'interrupted', { reason: '合到一半中断，没合进去' })
      // 任务库的发版单会被重领重跑；命令行发的没人接着跑，说一句
      if (entry.origin === 'session') await deps.notify?.(`PTC 会话发 ${entry.env}（${entry.branch}）合到一半中断了，没合进去；要发再说一次「发 ${entry.env}」。`, { kind: 'wave_result', key: `ship-reconcile-${entry.id}` })
    }
  }

  const tick = async () => {
    if (ticking) return
    ticking = true
    try {
      await recover()
      // 2. 旧在排（自动发版时代记的）丢掉
      for (const req of registry.list().filter((row) => row.state === 'queued')) {
        finish(req, 'dropped', { reason: 'bot 不自动发版（aven 12-01），旧在排丢掉' })
        log(`[lark-worker] 发版登记 ${req.id}（${req.kind} ${req.env} ${req.branch}）丢掉：bot 不自动发版，旧在排`)
      }
      registry.prune()
    } finally {
      ticking = false
    }
  }

  return { tick, recover }
}
