// 分类落地时把改码单挂起的几种落法（从 lib/lark-routes-intake 拆出）：
// 判定（holdPtcStart / holdForSessionClaim）留在调用处的同步段里改 task（再 await 一下 worker 就可能领走），这里只管挂起之后说什么、投到哪。
import { chatLabel, headline, sayPtcHeld } from './lark-human-text.mjs'
import { needsProjectAsk, workOrderOf } from './lark-work-order.mjs'
import { personName } from './lark-people-directory.mjs'
import { deliverClaimedTask } from './lark-session-claim.mjs'
// 判定（同步段里改 task）在调用处，原样再导出，调用方一处引（lib/lark-routes-intake 体量预算）。
export { askSessionClaim, claimBlocking, holdForSessionClaim } from './lark-session-claim.mjs'
import { noteWaitReply } from './lark-wait-reply.mjs'

// PTC 开工只限授权表 ptc_start 里的人（aven 12-01）：落疑似单、私信负责人放行。返回 { suspected: true }。
export const landPtcHeld = async ({ config = {}, store, task, say }) => {
  await say.flush({ config, store, task, reply: null, send: false, reason: 'ptc_held' })
  const note = await say.principal({ config, store, text: sayPtcHeld({ task, chatLabel: chatLabel(task, { chatNames: config.chatNames || {} }), who: personName(task.operator, { config }) }), taskId: task.id, kind: 'suspected' })
  console.log(`[lark-gateway] 分类落地 ${task.id}：要按 PTC 开工，发起人 ${task.operator || '-'} 不在授权表 ptc_start 里，落疑似单、私信负责人放行${note?.ok ? '' : '（没发出去）'}`)
  return { suspected: true }
}

// 定不出归哪个需求又要动手（改码 / 验）：停下私信 aven 问，不猜、不落默认项目、不走草稿（aven 12-08 judgment.md §2 第 3 条，PR-02875 挂错三次）。
// 判定（同步段里改 task，store.resolveIntake 刚排上队）：单上的需求号前台和入口都没定出（lib/lark-project-candidates projectAfterFront）+ 工作单 project=null +
// 交付 change / verification（lib/lark-work-order needsProjectAsk）。在续一张已有的单（会并进去，需求跟那张走）不拦。返回 true = 改成了挂起单。
// 停法复用疑似单：只有负责人能放行，他回「继续任务 <id> <需求号>」按那个号做（lib/lark-task-store resumeWithSupplement 读），回「继续任务 <id> 无需求」照原样做。
export const holdProjectAsk = (task, { continues = () => null, now = new Date().toISOString() } = {}) => {
  if (task?.status !== 'queued' || task.project) return false
  const workOrder = workOrderOf(task)
  if (!needsProjectAsk({ workOrder, deliverable: task.intake?.classification?.deliverable || null })) return false
  if (continues()) return false
  Object.assign(task, {
    status: 'waiting_confirmation',
    suspected: true,
    projectAskHeld: true,
    parkedAt: now,
    parkedRemindedRound: 99,
    waitRound: (task.waitRound || 0) + 1,
    result: `定不出归哪个需求（候选：${(task.projectCandidates || []).map((row) => row.id).join(' / ') || '无'}），先问负责人：${task.summary || ''}`.trim(),
    updatedAt: now,
  })
  return true
}
// 问句（纯函数）：候选里的号原样列出（他直接挑），口令原样保住。
export const sayProjectAsk = ({ task, chatLabel: where }) => {
  const ids = (task?.projectCandidates || []).map((row) => row.id)
  const question = ids.length > 1 ? `这条是 ${ids.slice(0, -1).join('、')} 还是 ${ids.at(-1)}？` : ids.length === 1 ? `这条是 ${ids[0]} 吗？` : '这条归哪个需求？我没认出来。'
  const example = ids[0] || 'PR-0xxxx'
  return `❓ ${question}（${where}）：${headline(task)}\n回「继续任务 ${task.id} ${example}」按那个需求做；不属于需求回「继续任务 ${task.id} 无需求」；不做回「取消任务 ${task.id}」。`
}
export const landProjectAsk = async ({ config = {}, store, task, say }) => {
  await say.flush({ config, store, task, reply: null, send: false, reason: 'project_ask' })
  const note = await say.principal({ config, store, text: sayProjectAsk({ task, chatLabel: chatLabel(task, { chatNames: config.chatNames || {} }) }), taskId: task.id, kind: 'project_ask' })
  console.log(`[lark-gateway] 分类落地 ${task.id}：定不出归哪个需求（候选 ${(task.projectCandidates || []).map((row) => row.id).join(' / ') || '无'}），停下私信负责人问${note?.ok ? '' : '（没发出去）'}`)
  return { suspected: true, projectAsk: true }
}

// 这个需求有会话盯着（lib/lark-session-claim，aven 12-04 PR-02838）：已挂成交给会话，不开工、不私信负责人，投进它的收件箱。
// 群里分身只贴个表情接住、不替他说范围 / 做法（06:36 前台替他答应「历史仓位也藏」被会话推翻）：前台草拟的那句写进收件箱，会话定了自己回。
// 回我们的问的照记到在等单上，只是不再另投一行 ask_reply（这一行全带了）。返回 { sessionHeld: true }。
export const landSessionHeld = async ({ config = {}, store, task, cls, claim, say, deps = {} }) => {
  if (task.askId) noteWaitReply({ store, task, verdict: task.intake?.waitReply || 'done', cls, deps: { deliverToSession: () => null } })
  await say.flush({ config, store, task, reply: null, send: false, reason: 'session_held' })
  await say.ackReact({ store, task })
  const delivered = (deps.deliverClaimedTask || deliverClaimedTask)({ claim, task, draft: cls?.reply || null })
  console.log(`[lark-gateway] 分类落地 ${task.id}：${claim.project} 由会话 ${claim.session.id} 接管着，交给会话${delivered.ok ? '' : `（收件箱没投进：${delivered.error}）`}，不开工、不私信、群里只贴表情`)
  return { sessionHeld: true }
}
