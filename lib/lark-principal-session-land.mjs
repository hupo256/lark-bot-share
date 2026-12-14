/**
 * 负责人私信会话（lib/lark-principal-session）的结果 → 前台同形的分类结果（docs/plan/plan-principal-session-2026-12-10.md「接口约定」）：
 * 落地只有一处（lib/lark-intake-resolve + lib/lark-routes-intake），会话不另造一套——回话、排队、发版权限、并单都沿用。纯函数。
 *   done / ask  有话 → 当场答完那一条（self_answer 出口发、结单）；没话 → 只贴表情
 *   change      同一张单按改码排队，session.id 留在分类结果上，worktree 里续同一段会话（lib/lark-worker-run sessionToResume）
 *   ship        负责人的发版指令（command=ship），谁能发、等不等由发版那条路定
 *   legacy      null：这条退回前台
 */
import { isProjectId } from './lark-project-id.mjs'

const CHANGE_LIKE = new Set(['change', 'ship'])
// 会话要改的是 bot 自己（不进 acme-web，走自修工单）时 project 填这个。
export const BOT_SELF_PROJECT = 'lark-bot'

const summaryOf = (outcome) => String(outcome.summary || outcome.reply || outcome.act).replace(/\s+/g, ' ').trim().slice(0, 60)

export const classificationOfSession = ({ outcome, sessionId = null }) => {
  if (!outcome || outcome.act === 'legacy') return null
  const { act } = outcome
  const reply = outcome.reply || null
  const working = CHANGE_LIKE.has(act)
  const botSelf = act === 'change' && outcome.project === BOT_SELF_PROJECT
  const project = isProjectId(outcome.project) ? String(outcome.project).toUpperCase() : null
  return {
    decision: working ? (outcome.bug === true ? 'bug' : 'requirement') : reply ? 'question' : 'ignore',
    confidence: 'high',
    summary: summaryOf(outcome),
    reason: String(outcome.reason || `私信会话：${act}`).slice(0, 300),
    deliverable: working ? 'change' : reply ? 'answer' : null,
    forMe: true,
    selfAnswer: !working && Boolean(reply),
    botSelf,
    social: false,
    emoji: reply ? null : 'OK',
    reading: { to: 'bot', act: act === 'ship' || act === 'change' ? 'instruct' : 'ask', refersTo: null, wants: null, state: null },
    control: null,
    command: act === 'ship' ? { kind: 'ship', env: outcome.env, when: 'now', projectId: project } : null,
    needs: {},
    // 会话手里有当次查到的依据（did / 命令输出在审计里），不走前台「没依据就换掉那句」的兜底
    replyClaims: { asserts: false, source: null },
    reply,
    continues: working ? outcome.continues || null : null,
    relatedTaskId: null,
    voiced: true,
    lookups: [],
    workOrder: act === 'change' ? { handler: 'bot', project: project || (botSelf ? 'none' : null), when: 'now', waitFor: null, speak: 'report', owes: null } : null,
    session: { id: sessionId, act, project, did: outcome.did || [] },
  }
}

/** 这张单在动手时要续的会话：私信会话判成改码的（session.act=change），或群里 / 分身那段会话判成要动手的（heldSession，lib/lark-group-session）；没有返回 null。 */
export const sessionToResume = (task) => {
  const { session = null, heldSession = null } = task?.intake?.classification || {}
  const id = session ? session.act === 'change' && session.id : heldSession?.id
  return typeof id === 'string' && id ? id : null
}
