/**
 * Lark Gateway 的事件摄入层：把长连接事件归一为任务。
 *
 * 11-01 对话层：每条 @bot / aven 私信 / 回复 bot 消息都先建 `received` 任务、挂起「收到」，由 worker 的分类器
 *（只 @ 负责人 / @所有人 的消息 11-02 起不再处理，见 ingestWhitelistedEvent 开头）
 *（五类 + 交付物 + 接话）决定开跑 / 自答 / 追问 / 疑似 / 只记一笔 / 忽略（lib/lark-routes-intake.mjs）。只有显式控制指令
 *（取消 / 结单 / 重开 / 继续任务 <id>、绑定 PR-x）和负责人的运维指令不过模型。顺序：
 *   触发 / 白名单（记群活跃）→ 项目群指令 → 显式控制指令 → 日报指令 / 退群指令 / 运维指令（负责人私信）→ 负责人私信主通道（锚到上一条通知）
 *   → 控制通道（回复 bot 消息 = 结单 / 续跑 / 确认）→ 续跑指令 / 同话题挂起归并 → 话题补充并入未分类任务
 *   → 上下文包（引用 / 话题 / 最近 20 条 / 对话数据）→ 建任务 → 挂「收到」。
 * 控制通道等已拆到 lib/lark-control-channel.mjs；含并发占位防 TOCTOU 双跑。
 * 分身代答的外场单（批 2 / 批 3，aven 11-28：别人私聊负责人、bot 不在的群里点名他）不走上面这条链：ingestTwinOutside 单走一段
 *（不过白名单、不认任何指令、用他的身份读上下文、私聊落盘前打码），只和它共用最后「上下文包 → 建任务」那一段（createReceivedTask）。
 */

import { createHash } from 'node:crypto'
import { configTitleFor } from './lark-config.mjs'
import { parseAiExecutorDirective, resolveGatewayAiExecutor } from './lark-ai-executor-select.mjs'
import {
  isWhitelisted,
  mentionsBot,
  normalizeMessage,
  parseCommandType,
  parseResumeDirective,
  resolveMessageTrigger,
  summarize,
  textForParse,
} from './lark-message.mjs'
import { PEER_RECENT_MS, collectProjectCandidates, localPeerInputs, readLocalProjectFacts, soleProjectOf } from './lark-project-candidates.mjs'
import { maybeHandleProjectChatDirective } from './lark-project-chat-sync.mjs'
import { OPS_COMMAND_TYPE, resolveOpsCommandType } from './lark-ops-task.mjs'
import { listWatches } from './lark-deploy-watch.mjs'
import { larkDeployWatchDir } from './lark-paths.mjs'
import { appendLatency, ingestLatencyRecordOf } from './lark-latency.mjs'
import { preMailConfirmTarget, preMailPreviewOf } from './lark-pre-release.mjs'
import { maybeHandleDailyDirective } from './lark-daily-schedule.mjs'
import { maybeHandleQaRunDirective } from './lark-qa-run.mjs'
import { recordChatActivity } from './lark-chat-activity.mjs'
import { maybeHandleRetentionDirective } from './lark-chat-retention.mjs'
import { maybeHandleWorktreeKeepDirective } from './lark-worktree-keep.mjs'
import { maybeHandleSelfFixDirective } from './lark-self-fix-directive.mjs'
import { isChatMember, resolveChatName } from './lark-cli.mjs'
import { handleResume, implicitResumeVerdict, maybeHandleControlChannel, maybeHandleControlDirective, notForBotReason, resolveControlTarget, resolveResumeTarget } from './lark-control-channel.mjs'
import { buildConversationBundle } from './lark-conversation-bundle.mjs'
import { DEFAULT_ACK_TIMEOUT_MS, intakeTiming, isCompleteMessage, isUnfinishedMessage, markAckPending, mergeThreadSupplement, pickAwaitingRestTarget, pickSupplementTarget, resolveIntakeLane, resolveIntakeNotBefore } from './lark-intake-ack.mjs'
import { deliverAck } from './lark-delivery.mjs'
import { readWorkerHeartbeat } from './lark-runtime-version.mjs'
import { maybeHandlePrincipalChannel } from './lark-principal-channel.mjs'
import { principalSessionEnabled } from './lark-principal-session-mode.mjs'
import { canTrigger, isPrincipal } from './lark-grants.mjs'
import { seenMessages } from './lark-seen-messages.mjs'
import { findThreadPredecessor } from './lark-thread-link.mjs'
import { followupTargetOf, repliesToUs } from './lark-followup-target.mjs'
import { loadPeople, personName } from './lark-people-directory.mjs'
import { isOnBehalfTask } from './lark-outbound-routes.mjs'
import { isOwnSentMessage, isTwinSent, listOutbox } from './lark-outbox.mjs'
import { anchorTaskSnapshot } from './lark-reading.mjs'
import { noteAddressed } from './lark-reply-obligation.mjs'
import { askDiscussionTarget } from './lark-wait-reply.mjs'
import { knownSecretsCache, redactDmText } from './lark-twin-dm.mjs'
import { readTwinObservations } from './lark-twin-ledger.mjs'
import { maybeHandleTwinAskAnswer } from './lark-twin-ask.mjs'
import { maybeHandleTwinLabel } from './lark-twin-label.mjs'
import { notePackFromPush } from './lark-twin-watch.mjs'
import { followUpIntakeOf, landFollowUpTask } from './lark-twin-owes.mjs'
import { readTwinSwitch, twinEnabled } from './lark-twin-lanes.mjs'
import { observeForTwin } from './lark-twin-observe.mjs'
import { checkLateDelivery } from './lark-late-delivery.mjs'
import { recordMirrorEvent } from './lark-msg-mirror.mjs'
import { stageClock, ingestLatencyPath, redactTexts, describeIngestTiming } from './lark-ingest-timing.mjs'
import { baseCandidatesInput, subjectCandidatesOfMsg, createOpsTask } from './lark-ingest-ops.mjs'
// 拆到 lib/lark-ingest-timing.mjs 的（体量预算），原名在这里再导出，调用方不用改。
export { describeIngestTiming } from './lark-ingest-timing.mjs'

// 控制通道（结单 / 重开 / 续跑 / 确认）已搬到 lark-control-channel.mjs（11-01）；这里 re-export 兼容既有测试与调用点。
export { resolveControlTarget, resolveResumeTarget } from './lark-control-channel.mjs'

// auto 成员制白名单需查 bot 是否在该群（仅群消息且 auto 模式才查，避免无谓网络调用）
const resolveMembership = async ({ msg, config }) =>
  config.allowedChatIds === 'auto' && msg.chatType !== 'p2p' ? isChatMember(msg.chatId) : false

// 正在摄入中的 messageId（同步占位，防 TOCTOU 双跑）：lark-cli 可能把同一事件投递两次，
// 两个 onLine 并发进 ingest 会各自在 `store.has` 后、`store.upsert` 前的 await 窗口里都判为「新」。
// 此 Set 在任何 await 前同步占位，只有首个能进入；持久化后由 store.has 接管去重。
// 任务跑完 24h 被清掉之后 store.has 就不认了：建过任务的消息另记进「见过的消息」账本（lib/lark-seen-messages，留 7 天），
// 迟到重推 / 补拉再送来同一条也不再建一遍。seen 可注入（单测；node --test 里默认那本是关的）。
const ingestingMessageIds = new Set()
// 网关空闲 = 没有在处理的入站事件（消息镜像的清理只在空闲时跑，lib/lark-retention createMirrorSweeper）。
export const ingestIdle = () => ingestingMessageIds.size === 0

// 认「落在哪个问的范围里」读本机镜像，出错不挡摄入（当没有）。
const askReplyOf = ({ store, msg, config }) => {
  try {
    return followupTargetOf({ store, msg, config, steps: ['ask'] })?.awaited || null
  } catch (error) {
    console.warn(`[lark-gateway] ${msg.messageId} 认问的范围出错（当不在）：${String(error?.message || error).slice(0, 120)}`)
    return null
  }
}

// 本条是在回我们吗：只问 lib/lark-followup-target repliesToUs（aven 12-09 R4）。
export const isRegisteredBotReceiptReply = repliesToUs

// onBehalf：分身代答送进来的（lib/lark-twin-takeover，'principal' = 这条是找负责人的、替他接）；长连接来的不带。
// contextDeps：外场（bot 读不到的会话：别人私聊负责人、bot 不在的群）代答时，用他的身份读上下文 / 下附件 / 查群名的一组 deps
//（lib/lark-twin-context userContextDeps）；bot 自己在的会话不传。
// twin：代答挑选时的 { venue（场所，建单时写成 task.twinVenue、只写这一次）, verdict（旁观判断 { category, action }，落地定道时取更严的那条，lib/lark-twin-intake）,
//   followUp（放行草稿后接着做的 { draft, gist, owes }，写成 task.twinFollowUp，带 owes 的建单即排队、不过前台，lib/lark-twin-owes）, workOrder（判的那一方写的工作单，原样带上）}。
export const ingestLarkEvent = async ({ raw, config, store, seen = seenMessages, onBehalf = null, contextDeps = null, twin = null }) => {
  const msg = normalizeMessage(raw)
  // 外场的代答单（ingestTwinOutside）：替负责人接的私聊（给没给 contextDeps 都算——它进不了下面那条链），和给了 contextDeps 的群消息。
  const outside = Boolean(msg) && onBehalf === 'principal' && (msg.chatType === 'p2p' || Boolean(contextDeps))
  // 本地消息镜像（lib/lark-msg-mirror）：收到的每条都记，重推的也记（读的时候按 id 去重）；写失败不挡摄入。
  // 代答的私聊不写（aven 11-28 定：私聊正文只以打码后的任务文字落盘）。
  if (msg && !(outside && msg.chatType === 'p2p')) recordMirrorEvent(raw)
  // 资料包（aven 12-04，lib/lark-twin-pack-feed）：内部群推送来的任何一条，这个群有开着的包就追加（含分身 / 负责人自己说的），重推的按 id 去重。
  if (msg && !outside && msg.chatType !== 'p2p') notePackFromPush({ msg, config, store })
  if (!msg) return
  const known = (id) => store.has(id) || ingestingMessageIds.has(id) || seen.has(id)
  // 接着做的下文单（twin.followUp.owes，lib/lark-twin-takeover openDraftFollowUp）送回来的原消息多半早建过单 / 记过已见
  //（前台判的单本身就是这条、在等单等到了再送一遍、进展又送一遍）：按原消息 id 去重会把下文单静静吞掉。
  // 这种换成派生 id（原 id + 这份 owes 的指纹）：同一份 owes 重推仍去重，不同的下文各建各的；回复目标、消息 id 照旧是原消息。
  const taskId = onBehalf && twin?.followUp?.owes && known(msg.messageId) ? followUpTaskIdOf(msg.messageId, twin.followUp.owes) : msg.messageId
  if (known(taskId)) return // 非消息事件 / 幂等 / 并发占位 / 建过任务（已清）
  ingestingMessageIds.add(taskId)
  const derived = taskId !== msg.messageId ? { taskId } : {}
  try {
    await (outside ? ingestTwinOutside({ msg, config, store, contextDeps, twin, ...derived }) : ingestWhitelistedEvent({ msg, config, store, onBehalf, twin, ...derived }))
    if (store.has(taskId)) seen.note(taskId)
  } finally {
    ingestingMessageIds.delete(taskId)
  }
}

/** 下文单的派生 id（纯函数）：原消息 id + owes 内容的短指纹；形状仍过任务 id 校验（om_ 开头、小写字母数字 - _）。 */
export const followUpTaskIdOf = (messageId, owes) => `${messageId}-fu-${createHash('sha1').update(JSON.stringify({ todo: owes?.todo || '', when: owes?.when || '' })).digest('hex').slice(0, 10)}`

// 触发 → 分类器眼里的入口类型：私信 / 直接 @bot / 回复 bot 消息 / 只 @ 负责人。
// 回我们的问（ask_reply）在分类器眼里就是「回 bot 的话、没 @ 它」：同一套「是不是在跟同事说」的读法、同样不急着回「收到」。
const intakeTriggerOf = ({ msg, trigger }) => {
  if (trigger === 'task_mention') return 'task_mention'
  if (trigger === 'bot_reply' || trigger === 'ask_reply') return 'bot_reply'
  return msg.chatType === 'p2p' ? 'dm' : 'bot_mention'
}

/**
 * 分身代答的外场单（批 2 / 批 3，aven 11-28；代答 lib/lark-twin-takeover 判完按道表送进来，带 onBehalf=principal）：
 * 别人私聊负责人，或 bot 不在的群里点名他。bot 不在这个会话里、说话的是同事——私聊那种和「负责人私信 bot」只是会话形态一样，
 * 所以单走一段，不进 ingestWhitelistedEvent 那条链：
 *   · 不过白名单：私聊白名单就是负责人名单（lib/lark-grants），同事不在里面、也不能加——加了等于给他发版 / 结单的权限；
 *     群白名单认的是 bot 在不在群。接不接在代答那边按道表 / 试点名单 / 排除名单定；
 *   · 整段指令都不认：项目群绑定、结单 / 取消 / 重开 <id>、发日报、跑用例、留群、自修单上线、分身标注 / 分身停、发版等运维指令、
 *     私信主通道、控制通道的续跑（私聊里回一句就续）、继续任务 <id>——这些认的是负责人本人或提单人对 bot 说的话；同事在这里
 *     打出同样的字只是一句普通的话，建成任务交模型读。往后的权限照旧按 operator / fromPrincipal 核，这里都不是负责人；
 *   · 不查迟到（那一步用 bot 的身份读话题，读不到）：新不新由代答管（判完 30 分钟内、发出 2 小时内，发出前另核「他回了没有」）；
 *   · 负责人本人说的话不该到这里（观察账只把别人发的记成找他的）：到了就丢——权限只认他对 bot 说的，这是第二道；
 *   · 上下文用他的身份读（contextDeps）；私聊落盘的文字（上下文包、标题、对话数据）先打码（lib/lark-twin-dm redactDmText：
 *     键值形状的 token / 密码 + 本机已知的密钥原值；自由排版的账号密码、图片里的字盖不住）。群消息照常，不打码。
 * 留下的只有两步看结构的：同一个人连发 / 回在还没读的那条上 → 并进去一起读（一串话只回一次）；回在分身之前那张单上 → 把那张单带给模型看。
 * 建出来的单带 twinOutside（出口据此用他的身份核「这条之后有没有新消息」）；群里的按「点名找它的群消息」记（bot_mention、mentionedBot）。
 */
const dmKnownSecrets = knownSecretsCache()
const ingestTwinOutside = async ({ msg, config, store, contextDeps = null, twin = null, taskId = null }) => {
  const clock = stageClock(msg)
  const p2p = msg.chatType === 'p2p'
  if (isPrincipal(config, msg.senderOpenId) || isOwnSentMessage({ chatId: msg.chatId, messageId: msg.messageId })) return console.log(`[lark-gateway] ${msg.messageId} 是负责人本人 / 我们自己在${p2p ? '别人私聊' : ' bot 不在的群'}里说的，代答不接（丢弃）`)
  if (msg.senderType === 'bot' || msg.senderType === 'app') return
  if (p2p && !msg.text && !msg.attachments.length && !msg.replyTo) return
  if (!contextDeps) console.warn(`[lark-gateway] ${msg.messageId} 代答私聊没给用他身份读上下文的 deps：上下文按 bot 身份读，多半是空的`)
  const known = p2p ? dmKnownSecrets() : []
  const redact = p2p ? (text) => redactDmText(text, { known }) : null
  // 只认同一个会话里替他接的单（别的会话 / 负责人自己的单不碰）。
  const own = (task) => (task && task.chatId === msg.chatId && isOnBehalfTask(task) ? task : null)
  const anchor = own(resolveControlTarget({ msg, store }))
  const unread = anchor && (anchor.status === 'received' || anchor.intake?.required === true) ? anchor : null
  const timing = intakeTiming(config)
  // 放行草稿的下文单（owes，lib/lark-twin-owes）判过了，不并进别的单。
  const target = twin?.followUp?.owes ? null : unread || own(pickAwaitingRestTarget({ msg, store, maxWaitMs: timing.maxWaitMs })) || own(pickSupplementTarget({ msg, store, quietGapMs: timing.quietGapMs }))
  if (target && await mergeThreadSupplement({ msg: redact ? { ...msg, text: redact(msg.text) } : msg, config, store, addressedToBot: true, target, ...(contextDeps?.downloadAttachments ? { download: contextDeps.downloadAttachments } : {}) })) return
  clock.lap('directivesMs')
  // 开一条「找他的、要有下文」的回复义务（和群里 @bot 同一本账）：链路中途卡住 / 分类失败 / 发不出去，30 分钟一句没回过就私信他（lib/lark-delivery
  // deliverUnansweredAddressed）。原来外场单不开，卡住了没人知道（11-28 批 2 / 3 合并时盘出）。私聊的原话过打码再记。
  noteAddressed({ chatId: msg.chatId, messageId: msg.messageId, asker: msg.senderOpenId, text: redact ? redact(msg.text) : msg.text })
  await createReceivedTask({ msg, config, store, clock, trigger: 'direct', onBehalf: 'principal', twin, twinOutside: true, anchorTaskId: anchor?.id || null, contextDeps, redact, taskId })
}

const ingestWhitelistedEvent = async ({ msg, config, store, onBehalf = null, twin = null, taskId = null }) => {
  const clock = stageClock(msg)
  // 我们自己发出去的消息（发件簿里有它的 message_id）一律当 bot 自己的话：不处理、不进分身观察账。现在 bot 只用自己的身份发，
  // 这本来就由 senderType 挡着；分身走到用 aven 的账号代发后（plan-twin-takeover 阶段 ④），这些消息的发送人是他的账号，
  // 不挡的话发版只认他、结单认他这些权限会被 bot 自己的话触发（aven 11-21）。权限认的是他本人，不是他的账号。
  // 第二道（aven 11-28 起分身真的用他的账号发了）：推送可能比发件簿记账先到一瞬——「是不是分身发的」只问 lib/lark-outbox isTwinSent。
  if (isOwnSentMessage({ chatId: msg.chatId, messageId: msg.messageId }) || isTwinSent({ chatId: msg.chatId, messageId: msg.messageId, senderId: msg.senderOpenId, text: msg.text, principal: config.notifyOpenId })) return console.log(`[lark-gateway] ${msg.messageId} 是我们自己发出去的，不当输入`)
  // 代答送进来的却是他本人账号发的（aven 12-07 分身安全）：代答只替他接别人找他的话，他账号发出的不该从这条路进来；
  // 一旦进来，发版 / 运维 / 私信主通道都按负责人放行（发件人认成了他）。按结构挡掉，不当输入。
  if (onBehalf && isPrincipal(config, msg.senderOpenId)) return console.log(`[lark-gateway] ${msg.messageId} 代答送进来的是负责人账号发的，不当输入`)
  // 放行了许下文的草稿、现在接着做的单（工作单 owes，lib/lark-twin-takeover openDraftFollowUp）：判过了，直接建单排队，不过指令 / 锚定 / 迟到这些读法。
  if (onBehalf && twin?.followUp?.owes) return await createReceivedTask({ msg, config, store, clock, trigger: 'direct', onBehalf, twin, taskId })
  const isBotReceiptReply = isRegisteredBotReceiptReply({ msg, store })
  const rawTrigger = resolveMessageTrigger({ msg, config, isBotReceiptReply })
  // aven 11-02：只处理 @bot / 私信 / 回复 bot 三种。只 @ 负责人本人或 @所有人（task_mention）的消息不再送分类——实践下来这条路
  // 判「是不是负责人的活」太复杂、准确性低，没有更好的办法之前先关掉；这些消息只作为后续 @bot 时的上下文（最近 20 条）。
  const baseTrigger = rawTrigger === 'task_mention' ? null : rawTrigger
  // 第三种结构触发（aven 12-02 PR-02374：oakley 在话题里答了 bot 的问，没 @ bot、也不是回任务回执，只进了镜像，第二天才有人回他）：
  // 本条落在一个还开着的问的范围里（我们在话题里问过、登记了，lib/lark-wait-reply awaitedReplyOf：同话题 / 引用那条、在问之后、不是负责人本人）
  // ——没 @ bot 也是在回我们，进分类；是不是在答、有没有结论由模型读（waitReply）。
  const askReply = !baseTrigger && msg.chatType !== 'p2p' && msg.senderType !== 'bot' ? askReplyOf({ store, msg, config }) : null
  const trigger = baseTrigger || (askReply ? 'ask_reply' : null)
  // 数字分身的观察账（aven 11-16）：群里别人 @ 负责人的话、负责人自己说的话只记一行，不处理、不调接口（lib/lark-twin-ledger）；顺手从 @ 里学名字。
  const supplementing = !trigger && msg.senderType !== 'bot' && Boolean(pickSupplementTarget({ msg, store, quietGapMs: intakeTiming(config).quietGapMs }))
  observeForTwin({ msg, config, store, toBot: Boolean(trigger), supplementing })
  // 没叫机器人的群消息：绝大多数直接丢（不查群成员、不拉上下文）；只有「同一人 / 同话题还有一条没分类的任务」时并进去一起分类（去抖）。
  if (!trigger) {
    if (!supplementing) return
    if (!isWhitelisted({ msg, config, isMember: await resolveMembership({ msg, config }) })) return
    await mergeThreadSupplement({ msg, config, store, addressedToBot: false })
    return
  }
  const isMember = await resolveMembership({ msg, config })
  clock.lap('membershipMs')
  if (!isWhitelisted({ msg, config, isMember })) return
  // 私信空消息丢掉；群里光一条「@bot」（没正文、没附件、没引用）照样进分类——人在自己上一条后面单独 @ 一下是常见的催 / 接话
  //（11-03 livesite 回放 10-26：两条这样的 @ 直接被丢，livesite 当时接上了前文）。上下文包会带最近 20 条。
  if (!msg.text && !msg.attachments.length && !msg.replyTo && msg.chatType === 'p2p') return
  // 迟到的（飞书重推 / 补拉送来的）先看原话题：bot 或负责人之后已经说过话就不再回（lib/lark-late-delivery，aven 11-18 PR-02418：
  // 会话里手动回过的 @，6 小时后被重推又回了两遍）。任务库外回过的只有这里看得见。
  // 负责人之后说过话也算接了，但私信里、以及这条本来就是负责人发的不算（他接着补一句不等于这句已经办了）。
  const principalAnswers = msg.chatType !== 'p2p' && !isPrincipal(config, msg.senderOpenId)
  const late = await checkLateDelivery({ msg, config, isPrincipalId: (openId) => principalAnswers && isPrincipal(config, openId) })
  if (late.skip) return console.log(`[lark-gateway] ${msg.messageId} 迟到 ${Math.round((Date.now() - msg.createTimeMs) / 60_000)} 分钟才送到，${late.reason}，不再处理`)
  if (late.late) console.log(`[lark-gateway] ${msg.messageId} 迟到 ${Math.round((Date.now() - msg.createTimeMs) / 60_000)} 分钟才送到，${late.reason}`)
  clock.lap('lateCheckMs')
  // 群里有人 @bot / 回复 bot：记一笔群活跃（自动退死群算一次动静，lib/lark-chat-retention.mjs）。后面不管走哪条路都算；私聊不记。
  recordChatActivity({ chatId: msg.chatId, chatType: msg.chatType })
  // 项目群绑定指令（绑定 / 解绑 / 项目群列表）：只认负责人，先于任务指令处理。
  if (await maybeHandleProjectChatDirective({ msg, config, store })) return
  // 群里直接 @bot 的：开一条回复义务，30 分钟一句没回过私信负责人（不变量巡检，b4 波 6 E3）。下面几条刻意静默的路（回同事 / 寒暄 / 抄送）
  // 都要求没 @ bot（notForBotReason、answeringColleague 有 @ 就不判），@bot 的走不到，不用另记。
  // 回我们的问也开一条（aven 12-02）：答了我们的问就欠对方一句，30 分钟没接私信负责人；读成还在讨论 / 不是在说这件事的由巡检收（lib/lark-delivery）。
  if (msg.chatType !== 'p2p' && (mentionsBot({ msg, config }) || trigger === 'ask_reply')) noteAddressed({ chatId: msg.chatId, messageId: msg.messageId, asker: msg.senderOpenId, text: msg.text })

  // L3 显式控制指令（结单/取消任务/重开任务 <id>）：带显式 taskId，最强意图，先于回复锚定处理（锚错了回「取消任务 id」就靠它）。
  if (await maybeHandleControlDirective({ msg, config, store })) return

  // 负责人私信「发日报 / 重发日报」（整句才算）：直接排日报任务，不过分类（lib/lark-daily-schedule.mjs）。
  if (await maybeHandleDailyDirective({ msg, config, store })) return

  // 负责人私信 / @bot「PR-xxxx 跑用例 <用例文档链接>」/「PR-xxxx 重跑没过的用例」：QA 用例在 dev 上全量实跑，报告只私信（lib/lark-qa-run.mjs，aven 11-16）。
  if (await maybeHandleQaRunDirective({ msg, config, store })) return
  // 负责人私信「留下 <worktree 目录名>」：整删前私信过的需求 worktree 不删了（lib/lark-worktree-keep.mjs，aven 12-01），只接清单里在等的目录名；
  // 对不上的往下交给自动退死群的「留下 群名里的几个字」/「退群列表」（lib/lark-chat-retention.mjs）。
  if (await maybeHandleWorktreeKeepDirective({ msg, config })) return
  if (await maybeHandleRetentionDirective({ msg, config })) return
  // 负责人私信「上线 / 丢弃 <自修工单 id>」：合进运行分支 / 丢弃（lib/lark-self-fix-directive.mjs，11-04）。
  if (await maybeHandleSelfFixDirective({ msg, config, store })) return

  // 负责人回分身兜底提醒「该回 / 不用回」：记标注（lib/lark-twin-label.mjs，aven 11-16）。
  if (await maybeHandleTwinLabel({ msg, config, store })) return

  // 负责人引用分身「问你实情」的私信回了一句（不是口令）：照着重判、回对方（lib/lark-twin-ask.mjs，aven 12-06）。
  if (await maybeHandleTwinAskAnswer({ msg, config, store })) return

  // 直接回复 pre 邮件预览私信（aven 11-13，lib/lark-pre-release.mjs）：整句「发」= 发这封，改写成「发 pre 邮件 <项目号>」走下面的运维指令，
  // 身份校验、执行、回执都照旧；带了别的话的不走私信主通道的锚定（预览不挂在任务上，会被当成「对不上的回复」），建任务交分类器读
  //（command=premail_send），回的是哪封记在任务上（quotedPreMail，lib/lark-intake-resolve premailCommandText）。
  const preMailWatches = canTrigger({ action: 'premail_reply', config, sender: msg.senderOpenId, chatType: msg.chatType }) && msg.replyToDirect ? listWatches({ dir: larkDeployWatchDir }) : []
  const preMailPreview = preMailPreviewOf({ replyTo: msg.replyToDirect, watches: preMailWatches })
  const preMailConfirmed = preMailConfirmTarget({ text: msg.text, replyTo: msg.replyToDirect, watches: preMailWatches })
  if (preMailConfirmed) msg = { ...msg, text: `发 pre 邮件${preMailConfirmed.projectId ? ` ${preMailConfirmed.projectId}` : ''}` }

  // 运维指令（负责人私信或群里 @bot）：显式「运维：」或整句就是固定命令（「发 dev PR-02374」「部署 pre」）才在这里直接排队；
  // 带着别的话的发版说法交分类器读（解读字段 command kind=ship，落地在 lib/lark-intake-resolve / lark-routes-intake）。
  const ops = resolveOpsCommandType({ config, msg, classified: { type: parseCommandType(textForParse(msg)), source: 'explicit' }, text: textForParse(msg), mentionedBot: mentionsBot({ msg, config }) })
  if (ops.type === OPS_COMMAND_TYPE) return await createOpsTask({ msg, config, store, commandTypeSource: ops.source })

  // 负责人引用放行草稿后回他的那条私信说了一句（下文在等别人的东西，lib/lark-twin-owes）：当成回这张在等单，进前台读有没有等到（waitReply），不走私信主通道。
  const noteReply = !preMailPreview && msg.chatType === 'p2p' && msg.replyToDirect && isPrincipal(config, msg.senderOpenId) ? askReplyOf({ store, msg, config }) : null
  if (noteReply) return await createReceivedTask({ msg, config, store, clock, trigger, onBehalf, twin, askId: noteReply.waitId })

  // 负责人私信主通道：锚到 bot 上一条私信通知 → 续跑 / 放行草稿 / 建指示任务；锚不到放行（独立私信任务）。
  if (!preMailPreview && await maybeHandlePrincipalChannel({ msg, config, store })) return
  // 负责人私信会话开着：固定命令上面都办了，剩下的不再锚到挂起单续跑 / 并话题，建成他自己的私信单交给会话（lib/lark-principal-session）；他连着发的照旧并。
  if (!preMailPreview && principalSessionEnabled(config) && msg.chatType === 'p2p' && isPrincipal(config, msg.senderOpenId) && !onBehalf && !parseResumeDirective(textForParse(msg))) {
    return await mergeThreadSupplement({ msg, config, store, addressedToBot: true }) || await createReceivedTask({ msg, config, store, clock, trigger, twin })
  }
  // 同一人刚发了半句、还在等后半句（awaitingRest）：本条就是后半句，并进去一起分类——不过控制通道，也不按「@ 的是别的同事」静默
  //（11-04 b3 ep-1031-f8065f：后半句「…请给 @Julian 打个电话」@ 了别人，单独看会被当成跟同事说话丢掉）。
  const rest = pickAwaitingRestTarget({ msg, store, maxWaitMs: intakeTiming(config).maxWaitMs })
  if (rest) {
    if (mentionsBot({ msg, config })) rest.intake.mentionedBot = true
    if (await mergeThreadSupplement({ msg, config, store, addressedToBot: true, target: rest })) return
  }

  // 任务控制通道：这条消息锚到了哪张单（回复的卡 / 原消息 / 话题里唯一的活动单）。只有没话的材料在这里直接续跑；带了话的一律放行给分类器，
  // 带回锚点任务 id——是客气话、做完了、不用做了、问进度还是补料，由模型结合那张单读，落地时并回 / 结单 / 贴表情（lib/lark-routes-intake.mjs）。
  const { handled: controlHandled, anchorTaskId, supplement } = await maybeHandleControlChannel({ msg, config, store })
  if (controlHandled) return
  // 回 bot 消息却只 @ 了别的同事（notForBotReason，只看 @ 了谁）：不过分类、不建任务、不并进别的单、不回「收到」。
  const notForBot = trigger === 'bot_reply' ? notForBotReason({ msg, config }) : null
  if (notForBot) return console.log(`[lark-gateway] ${msg.messageId} 回 bot 消息但 @ 的是别的同事，静默、不分类`)
  // 回复了「收到」、原任务还没分类（11-02 复核）：当话题补充并进去一起分类，不回第二句、不走续跑（续跑会回「不在等材料，续不了」）。
  if (supplement && await mergeThreadSupplement({ msg, config, store, addressedToBot: true, target: store.get(anchorTaskId) })) return

  // waiting_confirmation / blocked 续任务：显式「继续任务 <id>」/ 回复原任务消息 / 话题根命中仍挂起的任务 → 补料续跑，不建孤儿任务。
  // 没写「继续任务」的隐式续跑过门槛（implicitResumeVerdict，11-04 livesite 回放）：同事在挂起卡片的话题里互相说话不算补料——
  // 寒暄 / 抄送静默丢；@ 了别人 / 旁人搭话放行到下面的分类（是补料的分类器判 continues 照样并进去）。
  const resumeDirective = parseResumeDirective(textForParse(msg))
  const resumeTarget = resolveResumeTarget({ msg, store, resumeDirective })
  const resumeGate = resumeTarget && !resumeTarget.explicit ? implicitResumeVerdict({ msg, config, task: resumeTarget.task }) : 'resume'
  // 隐式续跑的补料（带上挂起之后话题里的消息）在 handleResume 里拼，控制通道那条路也一样带。
  if (resumeTarget && resumeGate === 'resume') return await handleResume({ msg, config, store, resumeDirective, parentTask: resumeTarget })
  if (resumeGate === 'ignore') return console.log(`[lark-gateway] ${msg.messageId} 回挂起任务 ${resumeTarget.taskId} 但只 @ 了别的同事，静默`)

  // 同话题归并：本条落在一个「仍挂起且唯一」的话题里，像是对机器人说的（同一道门槛）才当那条挂起任务在等的补料。
  const threadRoot = msg.threadRootId || msg.replyTo
  const parkedSiblings = resumeTarget ? [] : store.listParkedByThread(threadRoot, { excludeId: msg.messageId })
  const siblingGate = parkedSiblings.length === 1 ? implicitResumeVerdict({ msg, config, task: parkedSiblings[0] }) : null
  if (siblingGate === 'ignore') return console.log(`[lark-gateway] ${msg.messageId} 挂起任务 ${parkedSiblings[0].id} 话题里只 @ 了别的同事，静默`)
  if (siblingGate === 'resume') {
    const sibling = parkedSiblings[0]
    console.log(`[lark-gateway] 同话题归并：本条 @ 并入挂起任务 ${sibling.id}（thread=${threadRoot}）`)
    return await handleResume({ msg, config, store, parentTask: { taskId: sibling.id, task: sibling, explicit: false } })
  }

  // 同一个问已经有一张还没读完的讨论单（不管是谁说的）：并进去作废重读，一段讨论只回一次（lib/lark-wait-reply askDiscussionTarget）。
  const askTarget = askReply ? askDiscussionTarget({ store, waitId: askReply.waitId }) : null
  if (askTarget && await mergeThreadSupplement({ msg, config, store, addressedToBot: true, target: askTarget })) return

  // 还没分类的任务有后续（同话题 / 同人连发）：并进去一起分类。
  if (await mergeThreadSupplement({ msg, config, store, addressedToBot: true })) return

  clock.lap('directivesMs')
  await createReceivedTask({ msg, config, store, clock, trigger, onBehalf, twin, anchorTaskId, parkedSiblings, preMailPreview, askId: askReply?.waitId || null })
}

// 用给的读法查群名（外场：负责人的身份）；查不到当没有群名，不挡建单。
const chatNameVia = async (resolve, chatId) => {
  try {
    return await resolve(chatId)
  } catch {
    return ''
  }
}

// 上下文包 → 建 received 任务 → 挂「收到」。两条路共用：@bot / 私信 / 回复 bot（ingestWhitelistedEvent）和外场的代答（ingestTwinOutside）。
// 外场的代答单（twinOutside）才给 contextDeps / redact：上下文、群名用负责人的身份读；私聊落盘的文字先打码。
const createReceivedTask = async ({ msg, config, store, clock, trigger, onBehalf = null, twin = null, twinOutside = false, anchorTaskId = null, parkedSiblings = [], preMailPreview = null, contextDeps = null, redact = null, askId = null, taskId = null }) => {
  const stored = redact || ((text) => text)
  const storedData = (value) => (redact ? redactTexts(value, redact) : value)
  // 群名只查一次（chat-list 缓存）：既给项目号线索，也记在任务上给私信通知当群的叫法；私信不查。bot 不在的群它的群列表里没有，用给的那个查。
  const chatName = msg.chatType === 'p2p' ? null : (contextDeps?.resolveChatName ? await chatNameVia(contextDeps.resolveChatName, msg.chatId) : await resolveChatName(msg.chatId)) || null
  clock.lap('chatNameMs')
  const twinDm = twinOutside && msg.chatType === 'p2p'
  // 回我们登记的问（askId）：需求号跟那个问走（aven 12-07 PR-02875：群名带两个号，答复单被记成 02838），是候选里的 ask，入口直接用。
  const askProject = askId ? store.get?.(askId)?.project : null
  // 同话题前一单（任何状态，含已关 / blocked，11-04）：上下文包带上它和它之后话题里的消息；没有别的锚点时把它当锚点。它的需求号也是候选（thread）。
  const predecessor = findThreadPredecessor({ msg, store })
  if (predecessor) console.log(`[lark-gateway] 同话题前一单：${msg.messageId} 关联 ${predecessor.id}（${predecessor.status}）`)
  const local = readLocalProjectFacts()
  const baseInput = baseCandidatesInput({ msg, chatName, askProject, predecessor })
  const early = soleProjectOf(collectProjectCandidates({ ...baseInput, local }))
  const bundle = await buildConversationBundle({ msg, config, store, project: early.project, predecessor, ...(contextDeps ? { deps: contextDeps } : {}) })
  clock.lap('bundleMs')
  // 上下文包读回来后补两路：被引用那条；代答私聊再加上下文正文、对方最近在聊的、他最近提的单（只读本机）。
  const atMs = msg.createTimeMs || Date.now()
  const peerInput = twinDm ? { contextTexts: [bundle.text], ...localPeerInputs({ sender: msg.senderOpenId, atMs, observations: readTwinObservations({ sinceMs: atMs - PEER_RECENT_MS }), store, excludeId: msg.messageId }) } : {}
  const projectCandidates = collectProjectCandidates({ ...baseInput, quote: bundle.refText || '', ...peerInput, local })
  const sole = soleProjectOf(projectCandidates)
  const project = sole.project
  if (projectCandidates.length > 1 && !project) console.log(`[lark-gateway] ${msg.messageId} 需求候选好几个（${projectCandidates.map((row) => `${row.id}:${row.from.join('/')}`).join(' · ')}），入口不填、交前台挑`)
  // 事项键候选（aven 12-09，lib/lark-subject-keys）：本条正文 + 引用里固定格式、确实存在的键，前台许了要等的下文时从里面挑（waitFor.subjects）。
  // 文案 key 要查 acme-web 语言包，正文里有像 key 的词才建索引。
  const subjectCandidates = subjectCandidatesOfMsg({ msg, quote: bundle.refText || '' })
  // 回 bot 卡片的话题里，其实在回上一条 @ 了他的同事（lib/lark-thread-link answeringColleague）：不建任务、不分类、不回话。
  if (trigger === 'bot_reply' && bundle.answering) return console.log(`[lark-gateway] ${msg.messageId} 在话题里回 ${bundle.answering}（上一条 @ 了他），不是对机器人说的，静默、不分类`)
  // 本条落在哪张单上（控制通道锚到的 / 同话题前一单 / 同话题唯一挂起的）：把那张单的现状拍进上下文（lib/lark-reading），分类器先看它再读这句话。
  const people = loadPeople()
  const anchorTask = store.get(anchorTaskId || predecessor?.id || (parkedSiblings.length === 1 ? parkedSiblings[0].id : '')) || null
  const anchorSnapshot = anchorTask ? anchorTaskSnapshot({ task: anchorTask, outboxEntries: listOutbox({ chatId: anchorTask.chatId }), nameOf: (openId) => personName(openId, { config, people }), senderOpenId: msg.senderOpenId }) : null
  const addressedToBot = true // 三种触发都是对 bot 说的（task_mention 已在上面关掉）
  // 分身代答送进来的（onBehalf）一律不算负责人发起（aven 12-07 分身安全）：代答的是别人找他的话，就算发件人认成了他（共用 open_id、发件簿漏记），
  // 也不能拿负责人的权限去建单。
  const fromPrincipal = !onBehalf && isPrincipal(config, msg.senderOpenId)
  const receivedAt = new Date().toISOString()
  // 替谁接的（去向表 senderIdentityOf 按它定用谁的账号回）：分身代答送进来的；或者别人接着分身那张单往下说（回它的话 / 同话题前一单是它）——
  // 负责人本人说的、明着 @ 了 bot 的不算（那是在找 bot）。
  // 只继承「替他说」这件事和场所（同一个会话），道不继承：落地时按这条的读法重新问道表（lib/lark-twin-intake，11-29 复查：上级回分身一句曾被自动回）。
  const behalf = onBehalf || (!fromPrincipal && !mentionsBot({ msg, config }) && (anchorTask?.onBehalf || predecessor?.onBehalf)) || null
  const owed = Boolean(behalf && twin?.followUp?.owes)
  const twinVenue = behalf ? twin?.venue || (anchorTask?.onBehalf ? anchorTask : predecessor)?.twinVenue || null : null
  // 线上 bug 群值班收进来的（twin.duty，lib/lark-duty-watch）：带着走；同话题后来的话接着前一单（同 twinVenue 的继承）。
  const duty = behalf ? twin?.duty || (anchorTask?.onBehalf ? anchorTask : predecessor)?.duty || null : null
  const draft = { addressedToBot, fromPrincipal, ...(behalf ? { onBehalf: behalf } : {}), ...(twinVenue ? { twinVenue } : {}), ...(duty ? { duty } : {}), ...(behalf && twin?.verdict ? { twinVerdict: twin.verdict } : {}), ...(behalf && twin?.followUp ? { twinFollowUp: { draft: twin.followUp.draft || null, gist: twin.followUp.gist || twin.verdict?.gist || null, ...(twin.followUp.owes ? { owes: twin.followUp.owes } : {}) } } : {}), ...(behalf && twin?.workOrder ? { workOrder: twin.workOrder } : {}), ...(twinOutside ? { twinOutside: true } : {}), quotedOwnCard: bundle.quotedOwnCard, ...(bundle.quotedTaskId ? { quotedTaskId: bundle.quotedTaskId } : {}), ...(preMailPreview ? { quotedPreMail: preMailPreview } : {}) }
  const lane = resolveIntakeLane({ task: draft })
  const unfinished = isUnfinishedMessage({ msg })
  const notBefore = resolveIntakeNotBefore({ lane, complete: isCompleteMessage({ msg }), unfinished, firstReceivedAt: receivedAt, intake: intakeTiming(config) })
  const commandType = parseCommandType(textForParse(msg)) // 只认本条原话里的显式前缀；要不要只读由分类器 + 契约决定
  clock.lap('restMs')
  const ingestTiming = clock.done({ context: bundle.timing || null })
  const task = store.upsert({
    // 下文单撞上已有的单时用派生 id（ingestLarkEvent followUpTaskIdOf），且只在带 owes 的下文单上用；别的一律是消息 id。
    id: (owed && taskId) || msg.messageId,
    source: 'lark',
    chatId: msg.chatId,
    chatType: msg.chatType || null,
    messageId: msg.messageId,
    // 回复目标：回复原消息。inThread 记原消息本来在不在话题里；群里出口（lib/lark-group-exit sendReply）一律开话题回，私信才看它。
    replyTarget: { messageId: msg.messageId, inThread: Boolean(msg.threadId) },
    // 话题稳定身份：同话题的后续 @ 与「兄弟任务完成收尾」都靠它归并（见 listParkedByThread）。
    threadRootId: msg.threadRootId || msg.replyTo || null,
    // 直接回复的那条（纠错按它认是哪一单，lib/lark-intake-commands）。
    ...(msg.replyToDirect ? { replyToDirect: msg.replyToDirect } : {}),
    operator: msg.senderOpenId,
    operatorName: personName(msg.senderOpenId, { config, people }), // 补充 / 提示里说清是谁说的（11-05）
    project: project || null,
    // 需求候选（lib/lark-project-candidates）：前台从里面挑；入口填的那个记来源（候选恰好一个时的来源）。
    projectCandidates,
    ...(project ? { projectVia: sole.via } : {}),
    ...(subjectCandidates.length ? { subjectCandidates } : {}),
    commandType,
    commandTypeSource: commandType ? 'explicit' : null,
    projectTitle: configTitleFor(project, config),
    chatName, // 私信通知里叫「（群名）」而不是 oc_ id（11-02 真机）
    text: stored(bundle.text),
    summary: stored(summarize(msg.text?.trim() ? msg.text : bundle.refText || '')),
    attachments: bundle.attachments,
    ...(bundle.threadSpeakers.length ? { threadSpeakers: bundle.threadSpeakers } : {}),
    ...(Object.keys(bundle.contextPeople || {}).length ? { contextPeople: bundle.contextPeople } : {}),
    ...(bundle.conversation?.anchor ? { anchor: storedData(bundle.conversation.anchor) } : {}),
    ...(predecessor ? { threadPredecessorId: predecessor.id } : {}),
    // 回的是哪个问（会话登记的在等单 id）：同一个问后面的话并进这张单重读（askDiscussionTarget）。
    ...(askId ? { askId } : {}),
    conversation: storedData(anchorSnapshot ? { ...(bundle.conversation || {}), anchorTask: anchorSnapshot } : bundle.conversation),
    ...draft,
    aiExecutor: resolveGatewayAiExecutor({ requestedExecutor: parseAiExecutorDirective(textForParse(msg)), config }),
    ...(owed ? followUpIntakeOf({ owes: twin.followUp.owes, verdict: twin.verdict, enabled: twinEnabled(config, readTwinSwitch()) }) : {
    status: 'received',
    intake: {
      required: true,
      trigger: intakeTriggerOf({ msg, trigger }),
      // 回复 bot 消息却没 @ 它：分类器先判是不是在跟同事说（lib/lark-classify-prompt addressedBlock）。外场的群消息点名的是负责人、替他接的：按点了名算。
      mentionedBot: mentionsBot({ msg, config }) || (twinOutside && msg.chatType !== 'p2p'),
      mentionedOpenIds: msg.mentions.map((mention) => mention.id).filter((id) => config.taskMentionOpenIds?.includes(id)),
      lane,
      notBefore,
      ...(unfinished ? { awaitingRest: true } : {}),
      receivedAt,
      anchorTaskId: anchorTask?.id || null,
    },
    }),
    createdAt: receivedAt,
    messageCreatedAt: msg.createTimeMs ? new Date(msg.createTimeMs).toISOString() : null, // 飞书侧发出时间：端到端时延的起点（lib/lark-latency）
    ingestTiming,
  })
  console.log(`[lark-gateway] ${task.id} 建任务耗时 ${describeIngestTiming(ingestTiming)}`)
  // 建任务这一刻就记进时延账（同一个文件、按 id 对上交付那一行，aven 11-24）：只贴表情 / 不用处理的单也有「读上下文」的数。
  appendLatency(ingestLatencyRecordOf(task), { path: ingestLatencyPath() })
  // 下文单判过了、已排上队（lib/lark-twin-owes）：算契约、看接管，不等分类、不挂「收到」（放行那句就是回执）。
  if (owed) return landFollowUpTask({ task, store })
  // 「收到」等分类器写的那句再发（到点没分类也不发固定句，接着等，aven 11-23）；只 @ 负责人的不回，判 ignore 时群里零噪声。
  // 等后半句的：「收到」的兜底时限从开始分类算起，别在等的时候先发固定句。
  // 回 bot 卡片却没 @ 它的：多半是跟同事说 / 只甩截图，兜底时限放到慢道上限，等分类器定了再说（b4 ep-1030-337e3d c7683910：aven 回卡只发截图，
  // 分类 107 秒，45 秒时先发了固定句「收到，稍后回你」，随后判不处理，群里留了空头承诺）。
  const ackWaitMs = task.intake.trigger === 'bot_reply' && !task.intake.mentionedBot ? intakeTiming(config).maxWaitMs : DEFAULT_ACK_TIMEOUT_MS
  // 11-07：worker 心跳停了（反复重启过不了就绪检查）立即告知，不让用户干等
  if (addressedToBot) {
    // 这里只看心跳停没停，不比版本（原来每条 @bot 都为了一个用不上的 codeStale 把全部源码哈希一遍）。
    const workerHeartbeat = readWorkerHeartbeat({ runtimeDir: config.runtimeDir, staleMs: 60_000 })
    // 替负责人接的单不发这句：它会从他的账号发给同事。
    if (workerHeartbeat?.heartbeatStale && !behalf) {
      console.log(`[lark-gateway] ${task.id} worker 心跳已停 ${Math.floor((workerHeartbeat.heartbeatAgeMs || 0) / 60_000)} 分钟，立即回复重启中`)
      await deliverAck({ config, store, task, reply: 'bot 正在重启，请稍等片刻。' })
    } else {
      markAckPending({ store, task, timeoutMs: ackWaitMs + Math.max(0, Date.parse(notBefore) - Date.now()) })
    }
  }
  console.log(`[lark-gateway] received ${task.intake.trigger}${askId ? `（回问 ${askId}）` : ''} ${task.id}（${project || 'adhoc'}，${lane}），等待意图分类: ${task.summary}`)
}
