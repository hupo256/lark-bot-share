/**
 * 负责人私信说「跟到 XX 为止」（aven 12-08，docs/plan/plan-backend-wait-style-2026-12-08.md R3）：提醒过就不跟是他的常设口径
 *（lib/lark-session-wait FOLLOW_BY_KIND），要跟到底只听他明说。跟不跟由模型读一次（command.kind=follow，until 跟到什么为止），
 * 跟哪件这里只凭结构定，不读原话：
 *   · 他引用的那条：就是某张在等单问的那条（sw-<om_>），或是那张单私信过他的（回执）；
 *   · 没引用：他点了需求号就取这个需求最近登记、还挂着的那张；都没有、而全库只挂着一张提醒过的单，就是它；其余认不出，回他一句、不动。
 * 改成 chase（lib/lark-session-wait markFollowUntil），之后由挂起催办按原节奏催，直到有结论。已经结掉的单不复活，回他一句。
 * 权限：授权表 follow_until（只负责人、只私信）。回他一句走出口 sendPrincipalNote（kind=follow）。
 */

import { sendPrincipalNote } from './lark-group-exit.mjs'
import { canTrigger } from './lark-grants.mjs'
import { headline } from './lark-human-text.mjs'
import { isOwnDmTask, isSessionWaitTask } from './lark-outbound-routes.mjs'
import { followOf, markFollowUntil } from './lark-session-wait.mjs'
import { waitOfMessage } from './lark-followup-target.mjs'
import { isParked } from './lark-task-status.mjs'

const newest = (tasks) => [...tasks].sort((a, b) => String(b.sessionWait?.registeredAt || b.createdAt || '').localeCompare(String(a.sessionWait?.registeredAt || a.createdAt || '')))[0] || null

// 跟哪件（纯结构）：返回 { wait, via } 或 { wait: null, via }。
export const pickFollowTarget = ({ store, quotedId = null, projectId = null }) => {
  const waits = (store?.list?.() || []).filter(isSessionWaitTask)
  // 引用的那条是哪张在等单：只问 lib/lark-followup-target（aven 12-09 R4）。
  const quoted = waitOfMessage({ store, id: quotedId })
  if (quoted) return quoted
  const parked = waits.filter((task) => isParked(task.status))
  if (projectId) return { wait: newest(parked.filter((task) => task.project === projectId)), via: 'project' }
  const reminded = parked.filter((task) => followOf(task) === 'remind')
  return reminded.length === 1 ? { wait: reminded[0], via: 'only_one' } : { wait: null, via: reminded.length ? 'ambiguous' : 'none' }
}

export const followNoteText = ({ wait, until, closed = false, via = null }) => {
  if (!wait) return via === 'ambiguous' ? '在等别人的单不止一张，没认出是哪件；回那件的私信或带上需求号再说一次「跟到 … 为止」。' : '没找到在等别人的那件，先没动。'
  const name = headline(wait) || wait.id
  if (closed) return `「${name}」已经结掉了，这次没法接着跟；要再问一次的话直接说。`
  return `好，「${name}」我接着跟${until ? `，跟到${until}为止` : ''}：没回照原来的节奏在原话题追、8 小时私信你。`
}

// 落地（lib/lark-intake-commands applyPrincipalCommand 调）。deps 可注入（测试）：sendPrincipalNote。
export const applyFollowCommand = async ({ config = {}, store, task, command = {}, now = Date.now(), log = () => {}, deps = {} }) => {
  const origin = task?.privateOrigin || null
  const inDm = Boolean(origin) || isOwnDmTask(task)
  const sender = origin?.senderOpenId || task?.operator || null
  const note = (text) => (deps.sendPrincipalNote || sendPrincipalNote)({ config, store, text, kind: 'follow', idempotencyKey: `${task.id}-flw`.slice(0, 50) })
  if (!canTrigger({ action: 'follow_until', config, sender, chatType: inDm ? 'p2p' : task?.chatType || 'group' })) {
    log('跟到为止：不是负责人私信里说的，没动')
    return { command: 'follow', refused: true }
  }
  const { wait, via } = pickFollowTarget({ store, quotedId: origin ? origin.replyToDirect || null : task.replyToDirect || null, projectId: command.projectId || null })
  const closed = Boolean(wait) && !isParked(wait.status)
  if (wait && !closed) store.upsert(markFollowUntil(wait, { until: command.until || null, by: sender, now }))
  await note(followNoteText({ wait, until: command.until || null, closed, via }))
  log(`跟到为止（${via}）：${wait ? `${wait.id}${closed ? ' 已结掉，没动' : ` 改成 chase${command.until ? `，跟到${command.until}` : ''}`}` : '没认出是哪件'}`)
  return { command: 'follow', waitId: wait && !closed ? wait.id : null }
}
