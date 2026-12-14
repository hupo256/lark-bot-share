/**
 * 一条 @bot / 私信的上下文包（网关 IO；11-01 对话层，母本是 livesite lark-ingest 的上下文段）。
 * 默认带哪些（aven 11-23，docs/plan/plan-context-2026-11-23.md 2.1；规则在 lib/lark-context-stream，取在 lib/lark-context-fetch）：
 *   · 【被引用消息】：只有对方真点了「回复」的那条；在话题里直接说话不算引用，话题第一条不单拎（原来的【话题首条】块没有了，
 *     它落在最近那几条里才出现，和别的消息一样）；
 *   · 本条所在的那一串——在话题里是【话题其它回复】，不在是【群里这条之前的消息】：最近 20 条 + 我们最后一次说话起的全部，上限 60 条，
 *     超出在块头写明没带多少；含 bot 自己说的（对方的短句常接 bot 上一句，livesite #23）；
 *   · 在话题里而话题不满 20 条：【群里这条之前的消息】装群里说的几条（本条之前几小时内的 + 话题开头之前几小时内的，块头写明
 *     这几条不在话题里），够 20 条就不带群里的；
 *   · 对话数据（lib/lark-conversation）：默认锚点、这个人正在进行的事、本群 7 天候选任务——落在 task.conversation，由分类提示渲染；
 *   · 别人贴 bot 以前说过的话来回复：按发件簿找回原消息（lib/lark-quote-lookup）；
 *   · 附件按来源标记（本条 / 被引用 / 话题回复 / 群里之前的消息），先发文档后单独 @bot 的把那份文档带上（#54 / #80）。
 * 任何一路拉取失败都退成空，绝不挡住建任务。
 * 11-21 感知层：引用 / 话题 / 最近群聊先读本地消息镜像、缺口才调接口，三路同时取（lib/lark-context-fetch）；附件各路同时下。
 * 返回里带 timing（各段耗时、每路是镜像还是接口），ingest 记到任务上（task.ingestTiming）。
 */

import { buildConversationData } from './lark-conversation.mjs'
import { expandOwnBotMessages, pickEarlierDoc, pickRecentAttachments, shortTime, applyRecentWindow, RECENT_CONTEXT_HOURS } from './lark-chat-context.mjs'
import { downloadAttachments } from './lark-cli.mjs'
import { principalIds } from './lark-grants.mjs'
import { fetchConversationContext } from './lark-context-fetch.mjs'
import { FILL_NOTE, isOwnItem, omittedNote, repliesOnlyThreadRoot } from './lark-context-stream.mjs'
import { hasDocAttachment, stripMentionNames } from './lark-message.mjs'
import { listOutbox } from './lark-outbox.mjs'
import { buildQuotedBotBlock } from './lark-quote-lookup.mjs'
import { answeringColleague, renderPredecessorBlock, renderSinceBlock, splitThreadSince } from './lark-thread-link.mjs'
import { readAskBasis, readLiveDecisions } from './lark-ask-basis.mjs'
import { followupTargetOf } from './lark-followup-target.mjs'

// 本条 @ 了别人：正文里的「@名字」在归一时已剥掉（lib/lark-message stripMentions），分类器看不出是在跟谁说——「@Bruno 麻烦在这里补信息吧」
// 只剩「麻烦在这里补信息吧」、「cc @Desmond」只剩「cc」，在 bot 卡片下的话题里就被当成对 bot 说（11-04 livesite 回放）。只 @ 机器人的不标（默认就是对它说）。
export const mentionNote = ({ mentions = [], botOpenIds = [] }) => {
  const names = [...new Set(mentions.filter((m) => !botOpenIds.includes(m?.id)).map((m) => (m?.key === '@_all' ? '所有人' : m?.name || m?.id)).filter(Boolean))]
  if (!names.length) return ''
  return mentions.some((m) => botOpenIds.includes(m?.id)) ? `（同时 @ 了 ${names.join('、')}）` : `（@ 的是 ${names.join('、')}，没 @ 机器人）`
}

// 上下文里出现过的真人：名字 → open_id（被引用 / 话题 / 群里之前的消息；负责人和 bot 除外，后出现的排后，最多 limit 个）。
// 阻塞要材料时执行器点名的人不在名录里也能 @ 到他（lib/lark-people resolveAskTargets；11-05 b3 ep-1027-5e6172：
// Figma 走查卡在「请 Ian 说明 02 / 03」，Ian 就是被引用那条的发送人，却不在名录（当时的 ownerMap）里，群里一句没要）。纯函数。
export const pickContextPeople = ({ items = [], exclude = [], limit = 20 }) => {
  const skip = new Set(exclude.filter(Boolean))
  const people = new Map()
  for (const item of items) {
    const name = String(item?.sender || '').trim()
    const openId = String(item?.senderOpenId || '')
    if (!name || item.bot || !openId.startsWith('ou_') || skip.has(openId)) continue
    people.delete(name)
    people.set(name, openId)
  }
  return Object.fromEntries([...people].slice(-limit))
}

export { repliesOnlyThreadRoot } from './lark-context-stream.mjs'

const withOrigin = (list, origin) => (list || []).map((item) => ({ ...item, origin: item.origin || origin }))

// predecessor：同话题前一单（lib/lark-thread-link findThreadPredecessor，11-04）：带上它是哪一单、它之后话题里大家说了什么（当本单补充要求）。
export const buildConversationBundle = async ({ msg, config, store, project = null, predecessor = null, deps = {} }) => {
  const download = deps.downloadAttachments || downloadAttachments
  const botOpenIds = [config?.botOpenId, config?.botAppId].filter(Boolean)
  const safe = async (run, fallback) => {
    try {
      return await run()
    } catch (error) {
      console.warn(`[lark-gateway] ${msg.messageId} 上下文拉取失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
      return fallback
    }
  }
  // 引用的那条 / 本条所在的那一串（话题或群主消息流）/ 话题太短时群里的前因：同时取。
  const { refCtx, threadCtx, recentCtx: fetchedRecent, stream = {}, timing } = await fetchConversationContext({ msg, config, deps })
  const { before: threadBefore, since: threadSince } = splitThreadSince({ items: threadCtx, predecessor, msg })
  // 群主消息流的时间窗（lark-chat-context.applyRecentWindow，aven 11-02「只取近几小时」；配 0 = 不截）：近 recentContextHours 小时全留，
  // 更早的只留 bot 自己的话和本人的话；「我们最后一次说话起的」不受它限制（那几句就是回应我们的）。
  // 在话题里、话题太短从群里补的那几条：取的时候已经按同一个时间窗挑过（lib/lark-context-stream fillFromGroup），这里不再截。
  const recentHours = Number(config?.recentContextHours ?? RECENT_CONTEXT_HOURS)
  const inThreadStream = stream.kind === 'thread'
  const lastOwn = inThreadStream ? -1 : fetchedRecent.findLastIndex(isOwnItem)
  const windowed = inThreadStream ? fetchedRecent : [
    ...applyRecentWindow(lastOwn >= 0 ? fetchedRecent.slice(0, lastOwn) : fetchedRecent, { beforeMs: msg.createTimeMs, windowMs: recentHours * 3_600_000, senderOpenId: msg.senderOpenId }),
    ...(lastOwn >= 0 ? fetchedRecent.slice(lastOwn) : []),
  ]
  // bot 自己被转进文档的长结论按发件簿展开回原文（最近两条，lark-chat-context expandOwnBotMessages）。
  const outbox = windowed.some((item) => item.ownBot) ? await safe(() => (deps.listOutbox || listOutbox)({ chatId: msg.chatId, sinceMs: msg.createTimeMs - 7 * 86_400_000 }), []) : []
  const recentCtx = expandOwnBotMessages(windowed, { entries: outbox })
  if (recentCtx.length < fetchedRecent.length) console.log(`[lark-gateway] ${msg.messageId} 群里之前的消息：${fetchedRecent.length} 条里去掉 ${fetchedRecent.length - recentCtx.length} 条 ${recentHours} 小时前的（bot 和本人的话留着）`)
  const threadReplies = threadBefore.filter((item) => item.text).map((item) => `${item.sender ? `${item.sender}：` : ''}${item.text}`).join('\n')
  const refLabel = [refCtx?.sender, shortTime(refCtx?.createTime)].filter(Boolean).join(' ')
  const atNote = mentionNote({ mentions: msg.mentions || [], botOpenIds })
  // 只是在话题里说（没点「回复」某条）：不算引用，话题第一条不单拎——aven 11-23「话题聊到后面，任务常和第一句没关系甚至相反」。
  // 11-19 PR-02698 的乌龙（话题第一条是 Ruth 的时间计划，aven 在话题里发「cc @bot」，被拼成「【被引用消息】时间计划 + cc」）当时改成单标
  //【话题首条】；现在连单标也不要：它落在这个话题最近那几条里才出现，和别的消息同等对待，本条用【本条 @】标出来。
  const rootOnly = repliesOnlyThreadRoot(msg)
  const quotedBlock = refCtx?.text
    ? `【被引用消息】${refLabel ? `（${refLabel}）` : ''}\n${refCtx.text}\n\n【本条 @】${msg.text || '（无附言）'}${atNote}`
    : rootOnly ? `【本条 @】${msg.text || '（无附言）'}${atNote}`
    : msg.text ? `${msg.text}${atNote}` : atNote ? `【本条】（无附言）${atNote}` : !msg.replyTo && !msg.attachments?.length ? '【本条 @】（无附言，只 @ 了机器人）' : '' // 光 @ 没正文：标出来给分类器（11-03）；引用拉不到的照旧空
  const recentBlock = recentCtx.map((item) => `${item.sender || ''}${item.time ? `（${item.time}）` : ''}${item.sender || item.time ? '：' : ''}${item.text}`).join('\n')
  const linkBlock = [renderPredecessorBlock(predecessor), renderSinceBlock({ since: threadSince, predecessor })].filter(Boolean).join('\n\n')
  // 块头备注（结构）：这一串超出上限没带的条数；从群里补的写明是话题开头之前的。块名不变（下游按块名认前文，lib/lark-doc 等）。
  const streamNote = omittedNote(stream)
  const threadHead = `【话题其它回复】${inThreadStream ? streamNote : ''}`
  const recentHead = `【群里这条之前的消息】${inThreadStream ? FILL_NOTE : streamNote}`
  const mergedText = `${quotedBlock}${linkBlock ? `\n\n${linkBlock}` : ''}${threadReplies ? `\n\n${threadHead}\n${threadReplies}` : ''}${recentBlock ? `\n\n${recentHead}\n${recentBlock}` : ''}`.trim()
  const quotedBotBlock = buildQuotedBotBlock({ ownText: msg.text, chatIds: [msg.chatId] })
  if (quotedBotBlock) console.log(`[lark-gateway] ${msg.messageId} 复制了 bot 之前的话，带上原消息`)
  const conversation = buildConversationData({ store, msg, principalOpenId: config?.notifyOpenId || null })
  // 本条在回一张在等单（lib/lark-wait-reply，aven 11-30）：带上【bot 在等他回】，模型判他是说好了还是还在处理。
  try {
    const awaitedReply = followupTargetOf({ store, msg, config, steps: ['ask'] })?.awaited || null
    if (awaitedReply) conversation.awaitedReply = { ...awaitedReply, basis: readAskBasis({ project: awaitedReply.project }) }
  } catch (error) {
    console.warn(`[lark-gateway] ${msg.messageId} 认在等单出错（不带这块）：${String(error?.message || error).slice(0, 120)}`)
  }
  // 本条所在需求和已定的口径（lib/lark-ask-basis readLiveDecisions，aven 12-05）：模型判本条是不是在定口径、推翻哪条（archiveDecision）。
  try {
    const decisions = readLiveDecisions({ project })
    if (decisions) conversation.decisions = decisions
  } catch (error) {
    console.warn(`[lark-gateway] ${msg.messageId} 读已定口径出错（不带这块）：${String(error?.message || error).slice(0, 120)}`)
  }
  if (conversation.anchor) console.log(`[lark-gateway] 默认锚点：${msg.messageId} 接 bot 对他说的（任务 ${conversation.anchor.taskId}）`)

  const attachmentProject = project || config?.project
  // 先发文档、后单独 @bot：从群里之前的消息补上最近那份文档，只认本条确实在接的（同一人紧接着 / 原话提到文档）。
  const hasOwnDoc = [msg.attachments, refCtx?.attachments, ...threadCtx.map((item) => item.attachments)].some((list) => hasDocAttachment(list || []))
  const earlierDoc = !hasOwnDoc && !msg.replyTo
    ? pickEarlierDoc(recentCtx, { excludeSenders: principalIds(config), senderOpenId: msg.senderOpenId, ownText: stripMentionNames(msg.text || '', msg.mentions) })
    : null
  const recentPicked = pickRecentAttachments(recentCtx, { maxImages: 8, maxFiles: 4 })
  // 各路附件同时下（按本条 → 被引用 → 话题 → 早先文档 → 群里之前的顺序发起、结果也按这个顺序排）。
  const downloadStart = Date.now()
  const jobs = [
    download({ project: attachmentProject, messageId: msg.messageId, attachments: withOrigin(msg.attachments, '本条') }),
    refCtx?.attachments?.length
      ? download({ project: attachmentProject, messageId: msg.replyTo, attachments: withOrigin(refCtx.attachments, `被引用消息${refLabel ? ` · ${refLabel}` : ''}`) })
      : [],
    ...threadCtx.filter((item) => item.attachments?.length)
      .map((item) => download({ project: attachmentProject, messageId: item.messageId, attachments: withOrigin(item.attachments, `话题回复 · ${item.sender || ''}`.trim()) })),
    earlierDoc
      ? download({ project: attachmentProject, messageId: earlierDoc.messageId, attachments: withOrigin(earlierDoc.docs, `群里之前的消息 · ${earlierDoc.sender || ''} ${earlierDoc.time || ''}`.trim()) })
      : [],
    ...recentPicked.map(({ item, attachments }) =>
      download({ project: attachmentProject, messageId: item.messageId, attachments: withOrigin(attachments, `群里之前的消息 · ${item.sender || ''} ${item.time || ''}`.trim()) })),
  ]
  const downloaded = (await Promise.all(jobs.map((job) => safe(async () => job, [])))).flat()
  timing.downloadMs = Date.now() - downloadStart
  timing.downloads = downloaded.length

  const quoted = msg.replyTo ? store.findTaskByAnyReceipt?.(msg.replyTo) || store.findByReceiptMessageId?.(msg.replyTo) || null : null
  return {
    text: [mergedText, quotedBotBlock].filter(Boolean).join('\n\n'),
    attachments: downloaded,
    threadSpeakers: threadCtx.map((item) => item.senderOpenId).filter(Boolean).slice(-10),
    contextPeople: pickContextPeople({ items: [...recentCtx, ...threadCtx, refCtx], exclude: [...principalIds(config), ...botOpenIds] }),
    // 话题里在回同事（上一条是别人 @ 了他）：回的是 bot 卡片也不是对 bot 说的，ingest 据此静默（11-04 b3 ep-1019-57332a）。
    answering: answeringColleague({ msg, items: threadCtx, principals: principalIds(config) }),
    conversation,
    // 本条没写字时任务标题拿什么顶：真引用的那条；只是在话题里空 @ 的，拿话题里别人最近说的那句（原来拿话题第一条）。
    refText: refCtx?.text || (rootOnly ? threadCtx.findLast((item) => !item.bot && item.text)?.text : null) || null,
    // 引用的是 bot 自己的消息（回执索引能查到）：分类走快道，上下文里也已带着那条。
    quotedOwnCard: Boolean(quoted),
    // 那条出自哪单（被归并的顺着 supersededBy 找到出结论的那单）：开跑时带上那单的结论和请求记录（lib/lark-intake-resolve quotedConclusion）。
    quotedTaskId: quoted ? quotedOwnerId({ store, task: quoted }) : null,
    timing,
  }
}

const QUOTED_HOPS_MAX = 5
const quotedOwnerId = ({ store, task }) => {
  let current = task
  for (let hop = 0; current?.status === 'superseded' && current.supersededBy && hop < QUOTED_HOPS_MAX; hop += 1) current = store.get?.(current.supersededBy) || null
  return (current || task)?.id || null
}
