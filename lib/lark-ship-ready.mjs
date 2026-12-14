/**
 * 「可以发了」私信（aven 12-01：bot 自动发版统一关掉——dev / test / 修好重发 / 被拦下修好续发都不自动发；可以发了私信他，他说「发」才发）。
 * bot 自己发起发版的入口原来各自发（收口绿了自动发 test / dev、构建修好重发、被自测拦下修好接着发），现在都只走这里说一句：
 *   · 收口 bug 那轮绿了、bug 修复还没进环境（lib/lark-auto-ship autoShipAfterWave，原 bug 修好自动发 test）；
 *   · 被发版前自测拦下记了待发、修好绿了（lib/lark-wave-gate continuePendingShip，原 held 续发 / 构建修好重发）。
 * 他回的口令是发版整句固定命令「发 <环境> <需求号>」（lib/lark-ops-task 那条路：负责人当次说的发版单），和原来 pre 修好后「要发回我「发 pre PR-xxx」」同一条路，
 * 不另造口令、不读人话。
 * 不刷屏：同需求同环境只留一条——键 = 需求 + 环境 + 提交，同一个提交不重发（出口按幂等键去重）；新提交来了先发新的、再撤掉同需求同环境之前那几条
 *（lib/lark-group-exit recallSent：只撤发件簿里记着的）。新那条列的是这次要带进环境的全部（按 origin/<环境>..提交 算），不会少了旧那条的单。
 * 纯函数在前；发 / 读发件簿 / 撤回走 deps，缺省用真的。
 */

import { recallSent } from './lark-group-exit.mjs'
import { SENT_LOOKBACK_MS, listOutbox } from './lark-outbox.mjs'
import { taskKindOf } from './lark-outbound-routes.mjs'
import { isShippableId } from './lark-project-id.mjs'
import { deliverableOf, isDone } from './lark-task-status.mjs'

export const SHIP_READY_KIND = 'ship_ready'
const short = (sha) => String(sha || '').slice(0, 8)

/** 同需求同环境的键前缀 / 这一条的键（≤ 50 字，出口幂等键上限）。纯函数。 */
export const shipReadyPrefixOf = ({ project, env }) => `ship-ready-${project}-${env}-`
export const shipReadyKeyOf = ({ project, env, head }) => `${shipReadyPrefixOf({ project, env })}${short(head)}`.slice(0, 50)

/**
 * 私信正文。what：这次能发的是什么（「BUG-8441、BUG-8450 修好了」「t-1（标题）做完了」）；checked：发版前自测的结果（lib/lark-wave-gate shipCheckedOf）；
 * note：要补一句的（个别用例环境问题没验到…）。ready：发版前自测的结论够不够说「可以发了」（共用 canSayReadyToShip，调用方判）——
 * 不够的（没验全 / 红在后台接口上 / 一条都没验到）首行不说可以发，说没验全，没验到的在 checked 那行。最后一行是口令，整句照抄就发。纯函数。
 */
export const shipReadyText = ({ project, env, branch = null, head = null, what, checked = '', note = '', ready = true }) => [
  `${project} ${ready ? `可以发 ${env} 了` : `发 ${env} 前自测没验全，先不说可以发`}：${what}${branch || head ? `（${[branch, short(head)].filter(Boolean).join(' ')}）` : ''}。`,
  checked ? `- ${checked}` : null,
  note ? `- ${note}` : null,
  env === 'pre' ? '- 合进 pre 后要你去 Jenkins 点构建' : null,
  `要发回我「发 ${env} ${project}」（发时还会过一遍发之前本地自测 check.mjs，没过不发）；bot 不自动发版，你不说就不发。`,
].filter(Boolean).join('\n')

/** 发件簿里同需求同环境、别的提交、还没撤的「可以发了」：新的发出去之后要撤的。纯函数。 */
export const staleShipReadyOf = ({ entries = [], project, env, keepKey }) => {
  const prefix = shipReadyPrefixOf({ project, env })
  return entries.filter((entry) => entry?.phase === SHIP_READY_KIND && String(entry.key || '').startsWith(prefix) && entry.key !== keepKey && entry.messageId && !entry.recalled)
}

/**
 * 发一条「可以发了」，再撤掉同需求同环境的旧条。
 * deps：{ notify(text, { kind, key }) → { ok, messageId?, repeated? }, config（notifyOpenId：读发件簿用）, listSent?() → 发件簿条目, recall?({ messageId, chatId }), now? }。
 * 返回 { sent, key, recalled: [messageId] }。
 */
export const noteShipReady = async ({ project, env, head, text, deps }) => {
  const key = shipReadyKeyOf({ project, env, head })
  const sent = await deps.notify(text, { kind: SHIP_READY_KIND, key })
  const out = { sent: sent?.ok !== false, key, recalled: [] }
  if (!sent?.ok || sent.repeated) return out
  const now = (deps.now || Date.now)()
  const chatId = deps.config?.notifyOpenId || null
  const listSent = deps.listSent || (() => (chatId && !process.env.NODE_TEST_CONTEXT ? listOutbox({ chatId, sinceMs: now - SENT_LOOKBACK_MS }) : []))
  const recall = deps.recall || (({ messageId, chatId: at }) => recallSent({ messageId, chatId: at }))
  for (const entry of staleShipReadyOf({ entries: listSent(), project, env, keepKey: key })) {
    const res = await Promise.resolve(recall({ messageId: entry.messageId, chatId: entry.chatId })).catch((error) => ({ ok: false, reason: String(error?.message || error) }))
    if (res?.ok) out.recalled.push(entry.messageId)
    else console.warn(`[lark-ship-ready] ${project} ${env} 旧的「可以发了」${entry.messageId} 没撤成：${res?.reason || '原因不明'}`)
  }
  return out
}

// 接活改码做完的发版口令（aven 12-09 PR-02902「做好了…然后让我授权发布」，~/.ai-rules/rules/lark-outbound.md「接活改码：开工、做完、发完各回一句」）：
// 别人在群里 / 私聊派的改码单做完、真提交了，私信他那条末尾补一行口令，他说「发」才发（12-01 自动发版全关）。
// 不补的：bug 表 / 部署复测 / QA 用例这些自己有发版路的（去向表类别不是 group / twin_dm）；值班单（lib/lark-duty-delivery 有自己那行）；
// 原话里已经说了「改完发 X」、发版单跟着排了（shipQueued，lib/lark-ops-task companionShipTask）；没有需求号（口令带不上）。纯函数。
const TAKE_ON_KINDS = new Set(['group', 'twin_dm'])
export const changeShipLine = ({ task, status, outcome, shipQueued = false }) => {
  if (!task || task.duty || shipQueued || !TAKE_ON_KINDS.has(taskKindOf(task)) || deliverableOf(task) !== 'change') return null
  if (!isDone(status) || outcome?.change?.committed !== true || !isShippableId(task.project)) return null
  return `要发 dev 回我「发 dev ${task.project}」，直接上 test 回我「发 test ${task.project}」；你不说就不发。`
}

// 交付私信（lib/lark-delivery deliverOutcome）那条末尾补发版口令；没有要补的原样返回，私信本来没话说的单发这一行。
export const withChangeShipLine = ({ note, ...args }) => {
  const line = changeShipLine(args)
  if (!line) return note
  return note ? { ...note, text: `${note.text}\n${line}` } : { text: line, kind: 'done', voiced: true }
}
