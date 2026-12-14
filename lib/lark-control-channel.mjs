/**
 * Lark Gateway 的任务控制通道：消息锚定到 Bot 卡片 / 原任务消息（回复回执卡、回复原 @、同话题唯一活动任务）时，这里只做「结构上就能定」的事：
 *   · 带任务 id 的固定口令（结单 / 取消任务 / 重开任务 / 继续任务 <id>）：照做；
 *   · 锚到的任务还没分类：本条并进去一起分类；
 *   · 锚到的任务挂着、本条没有话只有材料（附件 / 链接）：直接续跑；
 *   · 其余——只要带了人话——一律放行给分类器，带上锚点（lib/lark-reading【本条落在这张单上】）：是补料、提问、说做完了、不用做了、先放着、
 *     问进度还是寒暄，由模型结合上下文读（解读字段 control / continues / social），落地在 lib/lark-routes-intake。
 * 11-19 前这里在分类器前面用词表 / 正则判结单、暂停、重开、问进度、寒暄、「拿不准」，认一种说法补一条，补出过「好了」被当客气话、
 * 「已修复」被结单这类乌龙（docs/plan/plan-architecture-2026-11-19.md 不变式 1）。
 * 硬不变量照旧：锚定到活动态任务的回复不会变成孤儿任务——放行时必带 anchorTaskId，改码 / 对接类的由 routes-intake 并回原任务。
 */

import { mentionsBot, parseControlDirective, parseResumeDirective, textForParse } from './lark-message.mjs'
import { downloadAttachments, fetchThreadContext } from './lark-cli.mjs'
import { askBackText, linkMessageToTask, mappedLead, resolveDirectiveTarget } from './lark-directive-target.mjs'
import { sendPrincipalNote, sendReply, sendResumedAskerNotice } from './lark-group-exit.mjs'
import { headline } from './lark-human-text.mjs'
import { listOutbox, localHHMM } from './lark-outbox.mjs'
import { askBackTargetFor, isSessionWaitTask, isTwinDmTask, replyBehalfOf, replyInPlace, twinApproved } from './lark-outbound-routes.mjs'
import { nameOfOpenId, roundAskFromMessage } from './lark-round-ask.mjs'
import { canTrigger, isPrincipal, principalIds } from './lark-grants.mjs'
import { isScopeApprovalCommand } from './lark-scope-contract.mjs'
import { sendQueuedReceipt } from './lark-status.mjs'
import { isControlActiveStatus, isReopenableClosedTask } from './lark-task-status.mjs'
import { answeringColleague, buildResumeSupplement } from './lark-thread-link.mjs'
import { followupTargetOf, taskOfMessage } from './lark-followup-target.mjs'

// 控制通道的回话（结单 / 续跑 / 找不到任务…，11-01 起人话、不发卡）：回复本条消息、回在它所在的会话（去向表 replyInPlace）；锚到了任务就带上它（回这句还能锚回任务）。
// 锚到了任务也把本条消息记在任务上（linkMessageToTask）：之后有人拿这条消息的 id 下「继续任务 / 结单」能认回这条任务。
// 用谁的账号回跟着这条消息走（去向表 replyBehalfOf）：别人在分身代答的会话里接着说才用负责人的账号，负责人本人 / @ 了 bot / 别的会话里说的由 bot 回。
const talk = ({ msg, config, store, task = null, text, key, phase = 'notice' }) => (task?.id && linkMessageToTask({ store, taskId: task.id, messageId: msg.messageId }), sendReply({
  config,
  store,
  task: replyInPlace({ task, msg, onBehalf: replyBehalfOf({ task, msg, fromPrincipal: isPrincipal(config, msg.senderOpenId), mentionedBot: mentionsBot({ msg, config }) }) }),
  phase,
  text,
  idempotencyKey: `${msg.messageId}-${key}`.slice(0, 50),
}))
// 点名的任务认不出（askBackText）：按消息去重（ask_back），不按内容——同一句「继续任务 <id>」第二次也要回（11-04 b3 4f7de629 第二次被
// notice 的同内容闸拦掉，一声不吭）。负责人在群里下的指令认不出就私信问他，不在群里为一个猜不出的目标说话（11-04 b3 ep-1021-193c03）。
const askBackDirective = ({ msg, config, store, text, key }) => (askBackTargetFor({ msg, fromOwner: isPrincipal(config, msg.senderOpenId) }) === 'principal'
  ? sendPrincipalNote({ config, store, text, kind: 'private', idempotencyKey: `${msg.messageId}-${key}`.slice(0, 50) })
  : talk({ msg, config, store, text, key, phase: 'ask_back' }))
const head = (task) => headline(task) || task?.id || '那条'

// 续跑目标解析（带来源）。返回 { taskId, task, explicit } 表示识别出续跑意图；null 表示按新任务处理。
// 只在以下情形算续跑意图，避免把线程内的全新请求误当续跑而吞掉：
//   · 显式「继续任务 <id>」指令（强意图，即使目标不存在/不可续也要进 handleResume 明确回话）；
//   · 明确回复机器人回执卡（findByReceiptMessageId 命中）；
//   · 明确回复原任务消息且该任务仍待确认/阻塞；
//   · 无 reply_to、仅线程根 root_id 命中回执或原任务消息，且该任务仍待确认/阻塞。
// 11-02 复核：回复回执也只认仍挂起的任务——锚到活动 / 终态任务的回复已由控制通道按状态分流（补充并入 / 放行带锚点），
// 放行下来再按回执抓去 handleResume 只会回一句「现在是 queued，不在等材料，续不了」把补充吞掉。
export const resolveResumeTarget = ({ msg, store, resumeDirective }) => {
  // 会话登记的「在等别人」单（lib/lark-session-wait）挂着却没有活：回它的催办那句不是给它补料，不当续跑目标（照常建单交分类器，锚点仍带它）。
  const parked = (task) => Boolean(task) && (task.status === 'waiting_confirmation' || task.status === 'blocked') && !isSessionWaitTask(task)
  if (resumeDirective) {
    return { taskId: resumeDirective.taskId, task: store.get(resumeDirective.taskId), explicit: true }
  }
  // 认哪张只问 lib/lark-followup-target（回执不分代次 → 原消息 → 说过的话）；这里只管「挂着才算续跑」。直接回了一条消息就只看它，
  // 不再落到话题根（回在话题里别的消息下的话不一定是给这张单补料）。
  // 线程根就是那条原任务消息本身且任务仍卡着：人在话题里直接发一句补料（Lark 话题内发言不带 reply_to）就是这个形状（PR-01947 空转 3.5 小时的实际成因）。
  const id = msg.replyToDirect || msg.replyTo
  const task = taskOfMessage({ store, id })?.task || null
  return parked(task) ? { taskId: task.id, task, explicit: false } : null
}

// 隐式续跑门槛（没写「继续任务 <id>」：回复挂起卡 / 原消息、话题根命中、同话题唯一挂起）——只看结构，不看话：
//   ignore  回 bot 消息却只 @ 了负责人以外的同事（notForBotReason，11-04 livesite 回放：同事在 bot 卡片下的话题里互相说话）→ 静默；
//   pass    本条带了话（去掉 @ 和链接还有字）→ 交分类器，带锚点：是在问我们、补料 / 答复（continues 并回挂起任务续跑，照样记 roundAsk）、
//           说不用做了、还是只应一声，由模型结合话题和那张单判（11-17 PR-02418「前端的biz_type有枚舉嗎」被正则当补料续跑；
//           11-19 PR-02766「好了」被词表当客气话——aven：AI 应该可以判断上下文的）；
//   resume  负责人的私信；或没有话、只有材料（附件 / 链接），且 @ 了机器人 / 带材料 / 是提单人、负责人、bot 为这条 @ 过的人。
// 「私信一律续跑」只对负责人自己的私信成立（他对着挂起单说什么都是在答它）。别人私聊他、分身替他接的那张单上，对方在那个私聊里再说的话
//（inTwinDm：这条消息就发在那张单的会话里）和群里一样过下面的门槛——带了话的交分类器读，只有没话的材料才直接续（aven 11-28 批 2：
// 原来同事引用分身那句说什么——「不用了」「我再想想」——都被当补料直接续跑）。
const MATERIAL_LINK_RE = /https?:\/\/\S+/i
const MATERIAL_LINK_RE_G = /https?:\/\/\S+/gi
export const hasWords = (msg) => textForParse(msg).replace(MATERIAL_LINK_RE_G, ' ').trim().length > 0
// 回 bot 消息却不是对机器人说的——只按「@ 了谁」判：没 @ 机器人、没带材料、@ 的全是负责人以外的同事 → 'mentions_others'，
// 调用方不过分类、不建任务、不回话。寒暄 / 抄送这类要读话才知道的，交分类器（它判不是对机器人说的同样静默）。
// 不算的（返回 null）：私信、@ 了机器人、带材料、@ 了负责人 / @所有人、没配 bot id、没 @ 任何人。
export const notForBotReason = ({ msg, config }) => {
  if (msg.chatType === 'p2p') return null
  const botIds = [config?.botOpenId, config?.botAppId].filter(Boolean)
  const mentions = msg.mentions || []
  if (mentions.some((mention) => botIds.includes(mention?.id))) return null
  if ((msg.attachments || []).length || MATERIAL_LINK_RE.test(msg.text || '')) return null
  // 「@ 了负责人」只问 lib/lark-grants isPrincipal（12-01 C7：原来还并上 taskMentionOpenIds——那是「@ 谁算叫 bot」的入口配置，不是负责人名单）
  const callsOwner = (mention) => mention?.key === '@_all' || isPrincipal(config, mention?.id)
  return botIds.length && mentions.length && !mentions.some(callsOwner) ? 'mentions_others' : null
}
// bot 为这条任务在群里 @ 过的人（发件簿，blocked_ask「需要你们帮忙」等）：就是任务在等的人。
const askedOpenIds = (task) => listOutbox({ chatId: task?.chatId }).filter((entry) => entry.taskId === task.id && !entry.gated).flatMap((entry) => entry.mentions || [])
const inTwinDm = ({ msg, task }) => isTwinDmTask(task) && Boolean(msg.chatId) && msg.chatId === task.chatId
export const implicitResumeVerdict = ({ msg, config, task }) => {
  if (msg.chatType === 'p2p' && !inTwinDm({ msg, task })) return 'resume'
  if (notForBotReason({ msg, config })) return 'ignore'
  if (hasWords(msg)) return 'pass'
  const botIds = [config?.botOpenId, config?.botAppId].filter(Boolean)
  const mentions = msg.mentions || []
  if (mentions.some((mention) => botIds.includes(mention?.id))) return 'resume'
  if ((msg.attachments || []).length || MATERIAL_LINK_RE.test(msg.text || '')) return 'resume'
  if (mentions.length) return 'pass'
  const sender = msg.senderOpenId
  return canTrigger({ action: 'resume_bare', config, sender, target: task, asked: askedOpenIds(task) }) ? 'resume' : 'pass'
}

// 任务控制通道锚定：这条消息若明确回复了 Bot 卡片 / 原任务消息，或落在「恰好一条活动任务」的话题里，
// 就返回那条任务；否则 null（按新任务/续跑处理）。锚定用忽略代次的回执反查——续跑过(epoch++)后人回复旧卡
// 也要能定位回原任务。返回的任务可能是任意状态（含终态），由控制通道处理器按状态分流。
export const resolveControlTarget = ({ msg, store }) => followupTargetOf({ msg, store, steps: ['reply', 'thread'] })?.task || null

// 结单回群文案（按 closureReason 分流；取消类绝不写「已完成」）。负责人私信里关掉挂起任务（lark-principal-channel，R1）也用它。
const CLOSE_RECEIPT_COPY = {
  cancelled: (title) => `好，「${title}」取消了，不再做。`,
  no_longer_needed: (title) => `好，「${title}」不用做了，已关掉。`,
  completed_elsewhere: (title) => `好，「${title}」按已经处理掉结了。`,
}
export const closeReceiptText = (closureReason, title) => (CLOSE_RECEIPT_COPY[closureReason] || CLOSE_RECEIPT_COPY.completed_elsewhere)(title)

// 结单：把关联任务落终态并回执。已是终态则幂等回「已结束」，绝不重复操作、绝不新建任务。
// 口令结单 / 重开（带 id）和说「不用做了」同一口径：提单人或负责人才动那张单（授权表 close_task / reopen_task，aven 11-26），别人说的只回一句。
// 本来就动不了的（早结束了 / 不是人工结掉的）照旧回原因，不先拿身份挡。
const handleClose = async ({ msg, config, store, task, closureReason, lead = '' }) => {
  if (isControlActiveStatus(task.status) && !canTrigger({ action: 'close_task', config, sender: msg.senderOpenId, target: task })) {
    console.log(`[lark-gateway] 结单口令：${msg.senderOpenId} 不是 ${task.id} 的提单人 / 负责人，没结`)
    await talk({ msg, config, store, task, key: 'close', text: `${lead}「${head(task)}」不是你提的，我先没结；提单人说一声就行。` })
    return null
  }
  const outcome = store.closeAsExternallyResolved({
    id: task.id,
    operator: msg.senderOpenId,
    messageId: msg.messageId,
    closureReason,
  })
  if (!outcome) {
    await talk({ msg, config, store, task, key: 'close', text: `${lead}「${head(task)}」早就结束了，不用再结单；这句我没当成新任务。` })
    return null
  }
  const reason = outcome.closureReason
  console.log(`[lark-gateway] 人工结单：任务 ${task.id} 由 ${outcome.previousStatus} -> superseded（${reason}），本条不新建任务`)
  await talk({ msg, config, store, task, key: 'close', text: `${lead}${CLOSE_RECEIPT_COPY[reason](head(task))}` })
  return outcome
}

// 误结单可逆：把一条经人工结单(superseded + externalResolution)的任务复活重排。非可重开任务显式回话，
// 绝不 fall through 新建任务。复用原 task.id → 复用原分支/worktree。
const handleReopen = async ({ msg, config, store, task, supplementText = msg.text, lead = '' }) => {
  const notice = (text) => talk({ msg, config, store, task, key: 'reopen', text: `${lead}${text}` })
  if (isReopenableClosedTask(task) && !canTrigger({ action: 'reopen_task', config, sender: msg.senderOpenId, target: task })) {
    console.log(`[lark-gateway] 重开口令：${msg.senderOpenId} 不是 ${task.id} 的提单人 / 负责人，没重开`)
    await notice(`「${head(task)}」不是你提的，我先没重开；提单人说一声就行。`)
    return
  }
  const supplementAttachments = await downloadAttachments({
    project: task.project || config.project,
    messageId: msg.messageId,
    attachments: msg.attachments,
  })
  const reopened = store.reopenClosed({
    id: task.id,
    operator: msg.senderOpenId,
    messageId: msg.messageId,
    supplementText,
    supplementAttachments,
  })
  if (!reopened) {
    await notice(`「${head(task)}」现在是「${task.status}」，不是我结掉的那种，重开不了；这句没当成新任务。`)
    return
  }
  console.log(`[lark-gateway] 人工重开：任务 ${task.id} 复活重排（epoch=${reopened.epoch}），复用原分支/worktree`)
  await notice(`好，「${head(task)}」重开了，接着原来的分支做。`)
  await sendQueuedReceipt({ config, store, task: reopened })
}

// L3 显式控制指令（@应用 结单/取消任务/重开任务 <id> [残余]）：带显式 taskId、不依赖回复锚定。
// 一旦解析出合法指令即接管——目标缺失也显式回话并 return，绝不 fall through 新建任务（与续跑指令对称）。
export const maybeHandleControlDirective = async ({ msg, config, store }) => {
  const directive = parseControlDirective(msg.text)
  if (!directive) return false
  // id 在本仓没有 / 已并进别的任务（照着 livesite 卡片回的口令、抄错一位）：唯一对得上的按它做并说清认成了哪条，否则列候选问回去。
  const found = resolveDirectiveTarget({ msg, config, store, taskId: directive.taskId, action: directive.action, supplementText: directive.supplementText })
  const task = found.task
  if (!task) {
    await askBackDirective({ msg, config, store, key: 'ctl', text: askBackText({ taskId: directive.taskId, action: directive.action, candidates: found.candidates }) })
    return true
  }
  const lead = found.via === 'exact' ? '' : mappedLead({ taskId: directive.taskId, task, via: found.via })
  if (lead) console.log(`[lark-gateway] 控制指令点名 ${directive.taskId}，按 ${found.via} 认成 ${task.id}`)
  if (directive.action === 'reopen') {
    await handleReopen({ msg, config, store, task, supplementText: directive.supplementText, lead })
    return true
  }
  await handleClose({ msg, config, store, task, closureReason: directive.closureReason, lead })
  return true
}

// 任务控制通道：返回 { handled, anchorTaskId, supplement? }。handled=true 表示已接管（调用方必须 return）；
// anchorTaskId 是解析到的锚点任务 id（没锚到为 null），放行时带回去——分类器的材料里会有【本条落在这张单上】，落地时按它并回 / 结单 / 回话；
// supplement=true：锚到的任务还没分类，调用方把本条当话题补充并进去（lark-intake-ack mergeThreadSupplement，目标就是 anchorTaskId）。
export const maybeHandleControlChannel = async ({ msg, config, store }) => {
  // 写了「继续任务 <id>」的交给续跑指令那条路（lark-directive-target 认目标）：回复的卡片 / 所在话题只是旁证，盖不过点名的 id。
  if (parseResumeDirective(textForParse(msg))) return { handled: false, anchorTaskId: null }
  const target = resolveControlTarget({ msg, store })
  // 没锚到（含话题里有几张活动单、分不清说的是哪张）：不猜，交分类器从候选任务里认（continues）。
  if (!target) return { handled: false, anchorTaskId: null }
  if (target.status === 'received' || target.intake?.required === true) return { handled: false, anchorTaskId: target.id, supplement: true }
  if (target.status === 'waiting_confirmation' || target.status === 'blocked') {
    const gate = implicitResumeVerdict({ msg, config, task: target })
    if (gate === 'resume') {
      await handleResume({ msg, config, store, parentTask: { taskId: target.id, task: target, explicit: false } })
      return { handled: true, anchorTaskId: target.id }
    }
    if (gate === 'ignore') {
      console.log(`[lark-gateway] ${msg.messageId} 回的是挂起任务 ${target.id} 但只 @ 了别的同事，静默`)
      return { handled: true, anchorTaskId: target.id }
    }
  }
  return { handled: false, anchorTaskId: target.id }
}

// 隐式续跑的补料带上「挂起之后话题里的消息」（11-04：同事在话题里贴了材料、另一个人再 @bot「好了你看看」——原先只续这一句，材料丢了）。
// 从 lark-ingest 搬来（原先只有同话题唯一挂起那条路带，回挂起卡 / 原消息、话题里唯一活动单这些先被控制通道接走的续跑都没带）。
// 群里才拉（私信线程里只有负责人自己的话，每句都已单独处理过）；只拉一次话题；拉不到 / 没有新消息就原样续本条原话。
// 同一份话题也看本条是不是在回上一条 @ 了他的同事（answeringColleague，11-04 b3 ep-1019-57332a）：是就不续跑（answering 给出那人）。
const resumeTextWithThread = async ({ msg, config, task }) => {
  const anchor = msg.replyTo || msg.threadId
  if (msg.chatType === 'p2p' || !anchor) return { text: msg.text, answering: null }
  try {
    const items = await fetchThreadContext(anchor, { botOpenIds: [config.botOpenId, config.botAppId].filter(Boolean) })
    return { text: buildResumeSupplement({ msg, task, items }), answering: answeringColleague({ msg, items, principals: principalIds(config) }) }
  } catch (error) {
    console.warn(`[lark-gateway] ${msg.messageId} 续跑前拉话题失败（只续本条）：${String(error).slice(0, 120)}`)
    return { text: msg.text, answering: null }
  }
}

// 处理一次续跑：目标缺失 / 非待确认·阻塞 / 无补充内容都**显式回话并 return**，绝不 fall through 建新任务。
export const handleResume = async ({ msg, config, store, resumeDirective, parentTask, lead = '' }) => {
  const { taskId, task, explicit } = parentTask
  const notice = (text) => talk({ msg, config, store, task, key: 'resume', text: `${lead}${text}` })
  // 显式「继续任务 <id>」点名的 id 不在库里 / 已并走：按上下文认（lark-directive-target），认不出列候选问回去，不再只回「续不了」。
  if (explicit && !lead) {
    const found = resolveDirectiveTarget({ msg, config, store, taskId, action: 'resume', supplementText: resumeDirective?.supplementText || '' })
    if (!found.task) {
      await askBackDirective({ msg, config, store, key: 'resume', text: askBackText({ taskId, action: 'resume', candidates: found.candidates }) })
      return
    }
    if (found.via !== 'exact') {
      console.log(`[lark-gateway] 续跑指令点名 ${taskId}，按 ${found.via} 认成 ${found.task.id}`)
      return handleResume({ msg, config, store, resumeDirective, parentTask: { taskId: found.task.id, task: found.task, explicit }, lead: mappedLead({ taskId, task: found.task, via: found.via }) })
    }
  }
  if (!task) {
    await notice(`没找到任务 ${taskId}，续不了。看下 id，或直接 @我 重新发。`)
    return
  }
  // 点名「继续任务 <id>」谁能续：授权表 resume_task（12-01 B5 补登记，维持原范围：谁说都续）；隐式续跑在 implicitResumeVerdict 按 resume_bare 核过
  if (explicit && !canTrigger({ action: 'resume_task', config, sender: msg.senderOpenId })) {
    console.log(`[lark-gateway] ${msg.messageId} 点名续 ${task.id}，授权表不放行，不续`)
    return
  }
  // 负责人点名续一条没做成的任务（failed）= 重跑，补充一并带上（store.retry 有人工重试上限）。
  if (task.status === 'failed' && explicit && canTrigger({ action: 'retry_failed', config, sender: msg.senderOpenId })) return retryFailed({ msg, config, store, task, supplementText: resumeDirective?.supplementText || '', notice })
  if (task.status !== 'waiting_confirmation' && task.status !== 'blocked') {
    await notice(`「${head(task)}」现在是「${task.status}」，不在等材料，续不了；要新处理直接 @我 另说。`)
    return
  }
  const supplementAttachments = await downloadAttachments({
    project: task.project || config.project,
    messageId: msg.messageId,
    attachments: msg.attachments,
  })
  // 负责人单发「继续任务 <id>」= 放行（livesite 10-21：疑似单回「继续任务 <id>」不带「做」被当成没补充内容）。
  const principal = isPrincipal(config, msg.senderOpenId)
  const principalGoAhead = explicit && principal && !String(resumeDirective?.supplementText || '').trim()
  const threaded = explicit ? null : await resumeTextWithThread({ msg, config, task })
  if (threaded?.answering) return console.log(`[lark-gateway] ${msg.messageId} 在挂起任务 ${task.id} 的话题里回 ${threaded.answering}（上一条 @ 了他），不续跑、不回话`)
  const supplementText = principalGoAhead ? '负责人放行：按原消息开工' : explicit ? resumeDirective.supplementText : threaded.text
  if (!String(supplementText || '').trim() && !supplementAttachments.length) {
    await notice(`「${head(task)}」还在等材料，但这条没看到可用的补充。回我具体说明或截图就行。`)
    return
  }
  // 疑似单（分类拿不准、等负责人放行）只有负责人能放行（livesite review C3）：别人的回复只追加正文，任务继续等。
  if (task.suspected && !canTrigger({ action: 'release_suspect', config, sender: msg.senderOpenId })) {
    store.upsert({
      ...task,
      text: `${task.text || ''}\n\n【补充 ${localHHMM()}，待负责人放行】${String(supplementText || '').trim() || '（附件）'}`.trim(),
      attachments: [...(task.attachments || []), ...supplementAttachments],
      suspectedSupplements: [...(task.suspectedSupplements || []), { operator: msg.senderOpenId, at: new Date().toISOString() }].slice(-20),
    })
    await notice('记下了，这条我确认下再做')
    return
  }
  const approvalsBefore = (task.scopeApprovals || []).length
  // 补料整句就是「确认扩大范围」（可带文件路径）才算批准；带了别的话的有话就过分类器，不会走到这里（lark-scope-contract isScopeApprovalCommand）。
  // 只认负责人（授权表 approve_scope，aven 11-26）：别人说的只记在单上、不续跑（续了也还是被原契约拦回来），回一句等 aven 确认。
  const asksScope = isScopeApprovalCommand(explicit ? resumeDirective?.supplementText : textForParse(msg))
  if (asksScope && task.scopeRequest && !canTrigger({ action: 'approve_scope', config, sender: msg.senderOpenId })) {
    store.upsert({
      ...task,
      text: `${task.text || ''}\n\n【补充 ${localHHMM()}，${nameOfOpenId({ openId: msg.senderOpenId, task, config }) || msg.senderOpenId} 说确认扩大范围，待 aven 确认】`.trim(),
      attachments: [...(task.attachments || []), ...supplementAttachments],
    })
    console.log(`[lark-gateway] 确认扩大范围：${msg.senderOpenId} 不是负责人，${task.id} 记下不续跑`)
    await notice('记下了，扩大范围我确认下')
    return
  }
  const scopeApproved = asksScope && canTrigger({ action: 'approve_scope', config, sender: msg.senderOpenId })
  const resumed = store.resumeWithSupplement({ id: task.id, supplementText, supplementAttachments, operator: msg.senderOpenId, scopeApproved })
  if (!resumed) {
    // 前面已挡住 not-parked / empty；此处兜底并发竞态（状态刚被别的路径改掉）。
    await notice(`「${head(task)}」刚才状态变了，这次没续上；稍后再回我一句，或直接 @我 重新发。`)
    return
  }
  console.log(`[lark-gateway] resumed task ${resumed.id} with supplement（第 ${resumed.resumeCount} 次续跑）: ${msg.text?.slice(0, 60) || '(仅附件)'}`)
  // 负责人在私信里点名续跑：记下是这一代（resumeAsk），出口在群里回完 / 找人要材料后也私信他一句（lark-delivery resumedFromPrincipalDm）。
  if (msg.chatType === 'p2p' && principal) resumed.resumeAsk = { by: msg.senderOpenId, epoch: resumed.epoch || 0, at: new Date().toISOString() }
  else delete resumed.resumeAsk
  // 他本人续起一张扣在草稿道的代答单（「继续任务 <id> 做」）= 点了头：之后以他的身份说（lib/lark-outbound-routes twinApproved）。
  if (principal) Object.assign(resumed, twinApproved(resumed))
  // 本轮是群里这句话续起来的（lib/lark-round-ask，aven 11-17 PR-02418）：结论要先回这句。点名「继续任务 <id>」和私信里的不记（没有在等群里回话的句子）。
  const roundAsk = explicit || msg.chatType === 'p2p' ? null : roundAskFromMessage({
    messageId: msg.messageId, operator: msg.senderOpenId, operatorName: nameOfOpenId({ openId: msg.senderOpenId, task: resumed, config }),
    text: msg.text, inThread: Boolean(msg.threadId), epoch: resumed.epoch,
  })
  if (roundAsk) resumed.roundAsk = roundAsk
  else delete resumed.roundAsk
  store.upsert(resumed)
  const widened = (resumed.scopeApprovals || []).length > approvalsBefore
  // 单发「继续任务 <id>」没有补充可收（b3 ep-1023-9f0fd7：回「收到补充」对不上前文）；只是答「好的 / 行」的也不说。
  // 隐式续跑到这里的只剩没话的（材料 / 「好的」，implicitResumeVerdict）：有话的先过分类，问句由 AI 判、回话由分类器写（11-17 PR-02418）。
  await notice(widened
    ? `好，确认可以改 ${resumed.scopeApprovals.at(-1).paths.join('、') || '这些'}，接着做「${head(task)}」。`
    : principalGoAhead ? `好，接着做「${head(task)}」。` : `好，收到补充，接着做「${head(task)}」。`)
  // 负责人私信里续的：群里被要过材料的人先告诉一声不用再补（aven 11-19）。
  if (msg.chatType === 'p2p' && principal) await sendResumedAskerNotice({ config, store, task: resumed })
  await sendQueuedReceipt({ config, store, task: resumed })
}

const retryFailed = async ({ msg, config, store, task, supplementText, notice }) => {
  const retried = store.retry(task.id)
  if (!retried?.id) {
    // retry 只在到了人工重试上限时带 reason；null 是状态刚被别的路径改掉（前面刚判过 failed）
    await notice(`「${head(task)}」重跑不了：${retried ? retried.reason : '状态刚变了'}。`)
    return
  }
  const supplement = String(supplementText || '').trim()
  if (supplement) {
    retried.text = `${retried.text || ''}\n\n【补料】\n${supplement}`.trim()
    store.upsert(retried)
  }
  console.log(`[lark-gateway] 负责人点名续跑没做成的任务 ${task.id} → 重跑（第 ${retried.retryCount} 次人工重试）`)
  await notice(`好，「${head(task)}」上次没做成，${supplement ? '带上你这句' : ''}重跑一遍。`)
  await sendQueuedReceipt({ config, store, task: retried })
}
