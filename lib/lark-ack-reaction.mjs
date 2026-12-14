/**
 * 贴表情回应（aven 11-17 / 11-18 / 11-23）：能用表情说清的就只贴表情——寒暄 / 夸 / 道谢 / 知会，以及要动手的单的回执（OK，代替「好的，我看看」）。
 *
 * 贴哪个由读这条消息的模型挑（分类结果的 emoji，菜单与规则在 lib/lark-emoji.mjs），这里只管「贴」这个动作。
 * 贴上了算不算答过（回复义务）由出口 lib/lark-group-exit reactOnTask 按阶段表 react_ack / react_social 的 commit 列记（12-01 C5），这里不记。
 * 11-19 前分类器前面有一条客气话词表快路，11-23 前这里还有一张按原话挑表情的正则表（夸 → 👍 / 辛苦 → 碰拳…），都删了
 *（docs/plan/plan-architecture-2026-11-19.md 不变式 1）。
 */

import { ackEmojiOf, emojiOf } from './lark-emoji.mjs'
import { runLarkCliWithRetry } from './lark-cli.mjs'

// 贴表情。emoji 不在菜单里（模型没挑 / 旧结果）用 fallback。run / wait：lark-cli 与失败重试的退避（单测桩）。
export const reactToMessage = async ({ messageId, emoji: given = null, fallback = 'OK', run, wait } = {}) => {
  const emoji = emojiOf(given) || fallback
  const args = ['im', 'reactions', 'create', '--message-id', messageId, '--data', JSON.stringify({ reaction_type: { emoji_type: emoji } }), '--format', 'json']
  const sent = await runLarkCliWithRetry(args, { logPrefix: `reaction ${emoji} -> ${messageId}`, ...(run ? { run } : {}), ...(wait ? { wait } : {}) })
  return { ...sent, emoji }
}

const classifiedEmoji = (task) => task?.intake?.classification?.emoji || null

// 不用回字的（寒暄 / 夸 / 道谢 / 知会，或模型判只贴表情）：贴分类挑的那个；旧结果没挑的寒暄默认 👍。
export const reactToSocial = ({ task, run, wait } = {}) =>
  reactToMessage({ messageId: task.messageId || task.id, emoji: classifiedEmoji(task), fallback: 'THUMBSUP', run, wait })

// 要动手的单的回执（OK / Get；模型挑了 👍 之类的按 OK，aven 11-26）：贴上了就算「群里回过了」（ackedInGroup：执行完必须有下文，lib/lark-group-reply-pass 兜底），
// 记 ackReaction 不记 ackReply——ackReply 是「群里说过的那句话」，执行器会去兑现里面答应的事，表情没答应具体的事。
export const reactAsAck = async ({ store, task, run, wait } = {}) => {
  const sent = await reactToMessage({ messageId: task.messageId || task.id, emoji: ackEmojiOf(classifiedEmoji(task)), fallback: 'OK', run, wait })
  if (sent.ok) {
    Object.assign(task, { ackedInGroup: true, ackedAt: task.ackedAt || new Date().toISOString(), ackReaction: sent.emoji })
    store?.upsert?.(task)
  }
  return sent
}
