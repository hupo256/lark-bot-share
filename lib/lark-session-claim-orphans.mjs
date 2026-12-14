/**
 * 会话没交接就没了（lib/lark-session-claim，aven 12-04）：交给它、还挂着的单，接管已失效 / 换成了别的会话。挂在网关挂起那一拍（lark-gateway parkedTimer，15 分钟）：
 *   · 会话在单下回过话的：按处理掉结单（12-07）；
 *   · 换了别的会话盯着的：转给新会话（交给谁改成它、投它收件箱一行），不放回队列——放回去也是被新接管挡着；
 *   · 其余：bot 在同一工作区接着做（aven 12-09 R2，docs/plan/plan-bot-finish-work-2026-12-09.md）——记下会话怎么没的，按原工作单放回队列
 *     （store.resumeWithSupplement，和 --handback 交还同一条路，不重新过前台），执行器提示里带「会话做到哪了」（lib/lark-resume-context sessionTakeoverAt）。
 *     不再私信负责人问；接着做也做不下去，按执行器的挂起口径停。
 * 和接管本身分开放：lib/lark-session-claim 被任务库 import，不把发件簿这一串依赖带进去。
 */
import { listOutbox } from './lark-outbox.mjs'
import { claimEndOf, deliverClaimedTask, liveClaimOf, orphanedHolds, readClaim, sessionHeldOf, sessionReplyOf } from './lark-session-claim.mjs'

const firstLine = (text) => String(text || '').replace(/<at [^>]*>([^<]*)<\/at>/g, '@$1').split('\n').map((line) => line.trim()).find(Boolean)?.slice(0, 80) || ''

// 会话已在单下回过话的：按会话处理掉结单（completed_elsewhere，可「重开 <id>」）。结不掉的（状态不让结）留给接着做那一路。
const closeReplied = ({ store, orphans, listSent }) => orphans.filter((task) => {
  const reply = sessionReplyOf({ task, entries: listSent({ chatId: task.chatId, sinceMs: Date.parse(task.sessionHeld?.at || '') || 0 }) })
  if (!reply) return false
  const closed = store.closeAsExternallyResolved?.({ id: task.id, operator: 'session-orphan', closureReason: 'completed_elsewhere', note: `会话已在话题里回过（${reply.messageId}）：${firstLine(reply.text)}` })
  return Boolean(closed)
})

// 放回队列时补进正文的那句（resumeWithSupplement 要有补料；和 --handback 交还那句同一个意思）。会话做到哪了不写在这里，执行器开工时现取。
const RESUME_NOTE = '盯这个需求的会话没交接就结束了，bot 按原来的要求在同一工作区接着做：先看会话已有的提交和未提交改动，在它之上做剩下的'

export const resumeOrphanedHolds = async ({ store, now = new Date().toISOString(), deps = {} }) => {
  const claimOf = deps.claimOf || liveClaimOf
  const all = orphanedHolds({ tasks: store?.list?.() || [], claimOf })
  const closed = closeReplied({ store, orphans: all, listSent: deps.listOutbox || listOutbox })
  if (closed.length) console.log(`[lark-gateway] 会话没交接就结束了，但已在单下回过话，${closed.length} 张按会话处理掉结单：${closed.map((task) => task.id).join(',')}`)
  const moved = []
  const resumed = []
  for (const task of all.filter((item) => !closed.includes(item))) {
    const live = claimOf(task.sessionHeld.project)
    if (live) {
      task.sessionHeld = sessionHeldOf({ claim: live, now })
      store.upsert(task)
      ;(deps.deliverClaimedTask || deliverClaimedTask)({ claim: live, task, state: 'held' })
      moved.push(task.id)
      continue
    }
    const claim = (deps.readClaim || readClaim)(task.sessionHeld.project)
    // 记下怎么没的（提示里说清）和已经接着做了（endedAt：再挂起不再当会话的单；放回队列失败也记，免得每一拍重试）
    task.sessionHeld = { ...task.sessionHeld, endedAt: now, endedBy: claimEndOf({ claim: claim?.session?.id === task.sessionHeld.session ? claim : null, alive: deps.alive }) }
    store.upsert(task)
    const back = store.resumeWithSupplement({ id: task.id, supplementText: RESUME_NOTE, operator: 'session-orphan' })
    if (back) resumed.push(task.id)
    else console.warn(`[lark-gateway] 会话没交接就结束了，${task.id}（${task.status}）放不回队列，留着`)
  }
  if (moved.length) console.log(`[lark-gateway] 接管换了会话，${moved.length} 张交给新会话：${moved.join(',')}`)
  if (resumed.length) console.log(`[lark-gateway] 会话没交接就结束了，${resumed.length} 张由 bot 在同一工作区接着做：${resumed.join(',')}`)
  return { closed: closed.length, moved: moved.length, resumed: resumed.length }
}
