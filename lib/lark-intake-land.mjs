/**
 * 分类结果落地前要定的几件事（从 lark-routes-intake 拆出，12-10 体量预算）：点名的环境、本条管的是哪张单、负责人私信对上哪件事、
 * 指示单退回成他自己的私信任务。落地的流程在 lib/lark-routes-intake.mjs。
 */

import { resolveTaskEnvTargets } from './lark-env-target.mjs'
import { ownMessageText } from './lark-message.mjs'
import { canTrigger } from './lark-grants.mjs'
import { companionShipTask } from './lark-ops-task.mjs'
import { linkMessageToTask } from './lark-directive-target.mjs'
import { latencyRecordOf } from './lark-latency.mjs'
import { privateInstructionHomeOf } from './lark-outbound-routes.mjs'
import { isControlActiveStatus, isParked, isQueuedOrRunning } from './lark-task-status.mjs'
import { ENV_SCOPED_DELIVERABLES, mergeableTarget } from './lark-merge-target.mjs'

// 只是催 / 重复同一个请求（lark-task-merge isNudgeFollowUp）：在跑的这轮就在做它，结论出来一起 @ 它；结论刚发在它之前的，指过去，不重跑。
export const NUDGE_RUNNING_ACK_REPLY = '在做了，有结果一起回你'

// 点名的环境（aven 11-02 起；11-20 PR-02766 改成以分类器读出来的为准）：aven 在 dev 联调单的话题里说「接口联调好了，现在正在 test 复测」，
// 原先只拿原话 / 概括过环境词表——「test 复测」没认出来，本条 envTargets 为空，并进 dev 那单重开后还按 dev 跑、回了一份 dev 报告；
// 之后「请再 check 一下上面的问题」又跑了 dev。现在：
//   1. 分类器的 env（本条点名的；没点名沿用话题里人最近点名的，bot 自己报告里的环境不算）非空就用它——人话只由模型读一次；
//   2. 旧结果没有 env / 填了空：退回原来认原话 / 概括（老审计回放、排空重启期间新旧并存）；
//   3. 还没有、本条是去环境上看 / 答（实测 / 答疑）：沿用同话题前一单（ingest 记的 threadPredecessorId）的——话题里最近点名的那句。
// 定下来的环境再交给并入（compatibleContinuation 环境不相交另起；task-merge 重开 / 续跑跟新消息走），不再被旧单的环境盖掉。
export const intakeEnvTargets = ({ task, cls, store = null, envSites = null }) => {
  if (cls?.env?.length) return [...cls.env]
  const named = resolveTaskEnvTargets({ ownText: ownMessageText(task.text), texts: [cls?.summary, task.summary], envSites })
  if (named.length || !ENV_SCOPED_DELIVERABLES.has(task.contract?.deliverable || cls?.deliverable)) return named
  const predecessor = task.threadPredecessorId && task.threadPredecessorId !== task.id ? store?.get?.(task.threadPredecessorId) || null : null
  return predecessor?.envTargets?.length ? [...predecessor.envTargets] : []
}

// 「改完发 X」的发版单：from 是说这句话的那条消息（负责人说的才算，解读字段 command kind=ship、when=after_change），source 是实际去改代码的那张单。
export const queueShipAfter = ({ store, config, from, source, log }) => {
  const command = from.intake?.classification?.command || null
  if (command?.kind !== 'ship' || command.when !== 'after_change' || !canTrigger({ action: 'ship_after_change', config, sender: from.operator })) return null
  const ship = companionShipTask({ task: source, env: command.env, operator: from.operator })
  if (!ship || store.get(ship.id)) return null
  store.upsert(ship)
  log(`原话带「改完发 ${command.env}」，顺带入队发版单 ${ship.id}（跟着 ${source.id}）`)
  return ship
}

// 只记一笔（api_reply、前端不用动）且接着的是一条挂起的单（continues，没写就是控制通道 / 话题锚到的）：说话人是那单的提单人或负责人，
// 就把那单按「已在别处完成」结掉——控制通道不再凭「已解决 / 搞定了」词表结单（aven 11-19 PR-02766），提单人说「已经解决了，不用看了」
// 由分类器判成只记一笔再在这里结；别人（被 bot 请去修的后端等）说的不结，那单照旧等着（他说修好了分类器会判复测、并入续跑）。
export const recordOnlyClosesParked = ({ task, store, config = {} }) => {
  const cls = task.intake?.classification || null
  const target = mergeableTarget({ store, id: cls?.continues || task.intake?.anchorTaskId || null, selfId: task.id })
  if (!target || !isParked(target.status)) return null
  if (!canTrigger({ action: 'close_task', config, sender: task.operator, target })) return null
  return store.closeAsExternallyResolved?.({ id: target.id, operator: task.operator, messageId: task.id, closureReason: 'completed_elsewhere' })
}

// 负责人私聊指示判 ignore 时，只有他明确说不做 / 不归我们才把锚点一并结掉（11-03 合入前 review：aven 对「🛠 开始做」私信回「收到 / 知道了」
// 也会被锚到在跑任务、建成指示任务，寒暄不能把在跑的锚点结掉）。是拒绝还是寒暄由分类器结合那张单读（解读字段 control=close / social），
// 不再拿他的原话过否定词表和寒暄词表（原 isPrincipalDecline / isPrincipalAckOnly，各补过两轮）。
export const privateInstructionDeclines = ({ task }) => task?.intake?.classification?.control === 'close'
export const isPrincipalAckOnly = (task) => { const cls = task?.intake?.classification; return cls?.social === true || cls?.reading?.act === 'social' }

// 分类器一句就答完（自答 / 追问）也记时延（批 1.1）：原来只在 worker 回写结果时记，群里大半问答走这里、线上指标里看不到。
// 第一句就是这句：没记到「收到」时间的，首句按这句发出的时刻算。
export const selfReplyLatencyRecord = ({ task, kind, now = new Date().toISOString() }) => {
  const record = latencyRecordOf({ task, status: kind === 'ask_back' ? 'waiting_confirmation' : 'answered', reportedAt: now, deliveredAt: now })
  return { ...record, deliverable: kind, ackMs: record.ackMs ?? record.totalMs }
}

// 本条只是在管它接着的那张单（解读字段 control，lark-intake-resolve controlOnlyOf）：动作落到那张单上，回话用分类器结合上下文写的那句。
// 原先这些由控制通道在分类前凭词表 / 正则定（结单语族、暂停、问进度、「拿不准，确认结束回取消任务 id」的追问），现在一律是模型读完上下文的结论，
// 这里只核权限和状态（docs/plan/plan-architecture-2026-11-19.md 不变式 1）：
//   close     说话人是那张单的提单人或负责人、那张单还没了结 → 结掉；没权限不结（这句照常记一笔、私信负责人看一眼）；
//   pause     只回话，不动那张单（要取消另说）；
//   progress  那张单在跑 / 在排 → 并进去当催（这轮结论出来一起 @ 他）；别的状态只回话（那张单走到哪，分类器从【本条落在这张单上】读得到）。
export const controlTargetOf = ({ task, store }) => {
  const cls = task.intake?.classification || null
  const id = cls?.continues || task.intake?.anchorTaskId || null
  return id && id !== task.id ? store.get(id) || null : null
}

// quietReact：前台没写话时贴它挑的表情（调用方给；旧链路没有）。
export const applyControl = async ({ config, store, task, control, reply, say, log, quietReact = null }) => {
  const noted = async (text) => (!text && quietReact ? quietReact() : say.noted({ config, store, task, reply: text }))
  const target = controlTargetOf({ task, store })
  // 这句是对那张单说的：记在那张单上，之后有人拿这条消息的 id 下「继续任务 / 结单」认得回它（lark-directive-target）。
  if (target) linkMessageToTask({ store, taskId: target.id, messageId: task.id })
  await say.flush({ config, store, task, reply: null, send: false, reason: `control:${control}` })
  if (control === 'close') {
    const allowed = Boolean(target) && canTrigger({ action: 'close_task', config, sender: task.operator, target })
    const closed = allowed && isControlActiveStatus(target.status)
      ? store.closeAsExternallyResolved({ id: target.id, operator: task.operator, messageId: task.id, closureReason: 'no_longer_needed' })
      : null
    await noted(allowed || !target ? reply : null)
    if (target && !allowed && !task.fromPrincipal) await say.ignoredAfterAck({ config, store, task, reason: `他说不用做了，但不是「${target.summary || target.id}」的提单人，没替他结` })
    log(closed ? `结单：${target.id} 由 ${closed.previousStatus} 结掉` : target ? (allowed ? `结单：${target.id} 已经是 ${target.status}，只回话` : `结单：说话人不是 ${target.id} 的提单人 / 负责人，没结`) : '结单：没找到接着的那张单，只回话')
    return { control, ...(closed ? { anchorClosed: target.id } : {}) }
  }
  if (control === 'progress' && target && isQueuedOrRunning(target.status)) {
    const merged = store.mergeIntoTask({ fromId: task.id, intoId: target.id })
    if (merged) {
      await noted(reply || (quietReact ? null : NUDGE_RUNNING_ACK_REPLY)) // 固定句只给旧链路
      log(`问进度 / 催：并进 ${target.id}（${merged.mode}）`)
      return { control, mergedInto: target.id, mode: merged.mode }
    }
  }
  await noted(reply)
  log(`${control === 'pause' ? '先放着' : '问进度 / 催'}：${target ? `${target.id}（${target.status}）` : '没找到接着的那张单'}，只回话`)
  return { control }
}

// 负责人私信说的是哪件最近私信过他的群里的事：分类器填的 continues 在候选里（task.conversation.notified）才算。纯函数。
export const principalReplyTarget = ({ task, store, cls }) => {
  if (task?.privateOrigin || task?.intake?.trigger !== 'dm' || task?.fromPrincipal !== true || !cls?.continues) return null
  if (!(task.conversation?.notified || []).some((item) => item.id === cls.continues)) return null
  return store.get(cls.continues) || null
}

// 他没引用、按「最近一条在问他的私信」猜成对某张单的指示（privateOrigin.via=recent），分类器却读出不是在答它（continues 不是那张单）：
// 这句是件新的事——退回成他自己的私信任务重分类（aven 12-01：私信派活被粘到最近一条草稿 / 疑似单上，回给了群里的人或判成不用动手）。
// 只看结构字段：via 和分类器填的 continues。引用回复 / 点名任务的不退（那就是对它说的）。纯函数。
export const recentMisanchored = (task, cls) => Boolean(task?.privateOrigin?.via === 'recent' && task.privateOrigin.anchorId && cls && cls.continues !== task.privateOrigin.anchorId)
const INSTRUCTION_HEAD = '【aven 私聊指示】'

// 指示单 → 他自己的私信任务：会话、发令人、回复目标归回他的私信（同去向表 privateInstructionHomeOf），正文只留他那句话，锚点那张单带来的字段去掉。纯函数。
export const ownDmFromInstruction = (task) => {
  const raw = String(task.text || '')
  const own = raw.startsWith(INSTRUCTION_HEAD) ? raw.slice(INSTRUCTION_HEAD.length).split('\n\n【指示针对的群消息')[0].trim() : raw
  const { privateOrigin: _origin, operatorName: _name, twinVenue: _venue, twinLane: _lane, project: _project, projectTitle: _title, chatName: _chat, conversation: _conversation, answerFor: _answers, ...rest } = task
  const { anchorTaskId: _anchorTaskId, classification: _cls, resolvedAt: _resolvedAt, ...intake } = task.intake || {}
  return {
    ...rest,
    ...privateInstructionHomeOf(task),
    onBehalf: null,
    project: null,
    text: own,
    summary: own.split('\n')[0].slice(0, 60) || task.summary,
    attachments: (task.attachments || []).filter((item) => !item?.origin),
    intake: { ...intake, trigger: 'dm', reclassify: true },
  }
}
