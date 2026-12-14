/**
 * 负责人对分身私信的固定回话（aven 11-16 立，11-29 复查收紧）：分身私信他的两种——兜底提醒「⏰ 还没回：…」、草稿 / 要他定的私信（lib/lark-twin-draft）
 * ——他**引用那条私信**、整句就是固定口令才在这里办（12-09 起不再有升级问询「同意」，lib/lark-twin-takeover）：
 *   · 「发」：放行引用的那条草稿（从他的账号发出去）；
 *   · 「该回」/「不用回」：记标注（runtime/lark-twin-labels.json，算分时以他的标注为准）；引用的是还开着的草稿、说「不用回」→ 草稿结掉。
 * 只认结构：谁发的（负责人私信）、引用了哪条（那条私信记在旁观事件 / 断点上）、整句是不是口令（去掉 @、空白、句末标点后逐字相等）。
 * 不认开头像口令的句子（原来「要回滚吗」被读成「该回」、「不用管它，先做 PR-1」被读成「不用回」，还会结掉一条不相干的草稿），
 * 也不拿「最近一条」去猜引用的是哪条。带了别的话的、引用了这几种私信却不是口令的，一律放行给后面的私信主通道交分类器读（主通道见到引用的是
 * 分身私信也不去对任务，lib/lark-principal-channel）。
 * 没引用、整句是「发」/「该回」/「不用回」：12 小时内只开着一条就是它；开着好几条不办，回一句让他引用那条（发错人撤不回）；一条没有就放行。
 * 「分身停 / 继续」是总开关，不用引用（lib/lark-twin-lanes 读）。
 * gateway 侧：只读写本机文件 + 私信一句（异步 lark-cli）。断点 / 标注只有 gateway 这一个进程写，同步读改写，中间不 await。
 */
import { existsSync, readFileSync } from 'node:fs'

import { writeJsonAtomic } from './lark-fs.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { larkTwinLabelsPath, larkTwinWatchStatePath } from './lark-paths.mjs'
import { canTrigger } from './lark-grants.mjs'
import { clearHeldDraft } from './lark-reply-obligation.mjs'
import { dismissTwinDraft, openDraftsOf, pickDraftTarget, releaseNoteText, releaseTwinDraft, settleMergedDrafts } from './lark-twin-draft.mjs'
import { openDraftFollowUp } from './lark-twin-takeover.mjs'
import { owesOfDrafted } from './lark-twin-owes.mjs'
import { maybeHandleSessionSwitch } from './lark-session-switch.mjs'
import { noteIdOf, readShadowEvents, readTwinLabels, reduceShadow } from './lark-twin-shadow-state.mjs'

export const LABEL_WINDOW_MS = 12 * 3_600_000
// 整句口令（去掉 @、空白、句末标点后逐字相等）。
const bare = (text) => String(text || '').replace(/@[^\s@]+/g, '').replace(/[\s。.!！~～]/g, '')
const LABEL_COMMANDS = Object.freeze({ 该回: 'should_reply', 要回: 'should_reply', 应该回: 'should_reply', 漏回了: 'should_reply', 不用回: 'should_silent', 不回: 'should_silent', 别回: 'should_silent', 不需要回: 'should_silent', 无需回复: 'should_silent' })
const LABEL_TEXT = { should_reply: '该回', should_silent: '不用回' }

// 「该回」/「不用回。」→ { label }；不是整句口令返回 null。
export const parseTwinLabel = (text) => (Object.hasOwn(LABEL_COMMANDS, bare(text)) ? { label: LABEL_COMMANDS[bare(text)] } : null)

const isReminder = (event) => (event?.kind === 'reminded' || event?.kind === 'drafted') && !event.silent && event.id
// 标的是哪条：只认引用的那条提醒 / 草稿私信（超过 12 小时也认）；没引用、引用对不上都是 null。
// 私信那条的 id 记在 noteId（旧日志叫 messageId，noteIdOf 两个都认）。
export const pickLabelTarget = ({ events = [], replyTo = null }) => (replyTo ? events.findLast((event) => isReminder(event) && noteIdOf(event) === replyTo)?.id || null : null)

// 「分身停」/「分身暂停」→ 停代答；「分身继续」/「分身恢复」→ 恢复（只管代答，旁观打分和提醒照常）。
export const parseTakeoverSwitch = (text) => {
  const value = bare(text)
  if (/^分身(?:停|暂停|先停|停掉)$/.test(value)) return 'pause'
  if (/^分身(?:继续|恢复|开)$/.test(value)) return 'resume'
  return null
}

// 放行草稿的口令：整句就是「发」或「回」（草稿私信里告诉他的那两个字；aven 12-02 引用草稿私信回「回」原来落到「没有扣下的草稿」）。
// 带了别的话的不算，交给后面的通道。
const RELEASE_WORDS = new Set(['发', '回', '回吧', '发吧'])
export const isReleaseCommand = (text) => RELEASE_WORDS.has(bare(text))
// 同意升级的口令：整句就是「同意」（升级问询里告诉他的那个词）。

const readJson = (path) => {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) || {} : {}
  } catch {
    return {}
  }
}

// 这条消息 id 是不是分身私信他的那几种（提醒 / 草稿）：返回 'reminder' / 'draft' / null。只看结构（旁观事件里记的私信 id）。
// 私信主通道据此不拿它去对任务（lib/lark-principal-channel）。
export const twinNoteKindOf = (messageId, { events = null } = {}) => {
  if (!messageId) return null
  // 扣下的草稿（via=held）不算：引用它说的话照旧交私信主通道（「就这样回」那条路）。
  const hit = (events || readShadowEvents()).find((event) => isReminder(event) && event.via !== 'held' && noteIdOf(event) === messageId)
  return hit ? (hit.kind === 'drafted' ? 'draft' : 'reminder') : null
}

// 没引用就回了口令、而确实有开着的：回他这句（固定格式），列出还开着的（最多 5 条）。
export const quoteFirstText = ({ command, open = [] }) => [
  `要${command === '发' ? '发' : `标「${command}」`}的是哪条？开着好几条，引用那条${command === '发' ? '草稿' : '提醒 / 草稿'}私信再回「${command}」（免得发错人）。还开着的：`,
  ...open.slice(0, 5).map((event) => `- ${event.senderName || '对方'}（${event.source === 'p2p' ? '私聊' : event.chatName ? `「${event.chatName}」` : '群里'}）${event.draft ? `：${String(event.draft).replace(/\s+/g, ' ').trim().slice(0, 40)}` : ''}`),
  ...(open.length > 5 ? [`…还有 ${open.length - 5} 条`] : []),
].join('\n')

// 12 小时内还能标的：没了结的草稿私信（拟没拟回话都算）+ 没标过的提醒；新的在前。
const openTargets = ({ states, labels, now }) => [
  ...openDraftsOf({ states, now, windowMs: LABEL_WINDOW_MS, needText: false }).filter((event) => !labels[event.id]),
  ...[...states.values()].map((state) => state.reminded).filter((event) => isReminder(event) && !labels[event.id] && now - Date.parse(event.at || '') <= LABEL_WINDOW_MS),
].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))

/**
 * 放行一条还开着的草稿并接着做许下的下文（私信口令「发」和负责人会话的 release 动作共用，lib/lark-principal-actions）。
 * note(sent)：发完、建下文之前告诉他的那句，返回它的消息 id（他引用那句说「东西来了」也算等到）；没有就是 null。
 * 返回 { sent, followUp }：sent 是出口的结果（heldTwin = 没真发）；followUp 是下文建单的 Promise（{ ok, reason, waitId }），没有下文为 null。
 */
export const releaseDraftAndFollowUp = async ({ config, store, drafted, now = Date.now(), note = async () => null, deps = {} }) => {
  const sent = await (deps.release || releaseTwinDraft)({ config, store, drafted, now })
  const noteMessageId = (await note(sent)) || null
  console.log(`[lark-gateway] 分身草稿放行：${drafted.id} ${sent?.ok ? (sent.heldTwin ? `没真发（${sent.heldTwin}）` : '已发') : `没发出去（${sent?.reason || '?'}）`}`)
  // 许了下文的（工作单 owes，lib/lark-twin-owes）：真发出去了就接着做——现在做的建单排队，要等的登记在等（他引用刚回他的这条说一句也算等到）。
  const owes = sent?.ok && !sent.heldTwin ? owesOfDrafted(drafted) : null
  return { sent, owes, followUp: owes ? Promise.resolve().then(() => (deps.followUp || openDraftFollowUp)({ config, store, drafted, noteMessageId })) : null }
}

/**
 * 给一条旁观消息记标注（该回 / 不用回）；标「不用回」而草稿还开着就一并结掉（私信口令和负责人会话的 drop 动作共用）。
 * 标注只有 gateway 这一个进程写，同步读改写、中间不 await。返回 { dismissed }：这次有没有结掉草稿。
 */
export const applyTwinLabel = ({ target, label, states, labels, now = Date.now(), deps = {} }) => {
  ;(deps.save || writeJsonAtomic)(deps.labelsPath || larkTwinLabelsPath, { ...labels, [target]: { label, at: new Date(now).toISOString(), by: 'aven' } })
  // 标的是一条还开着的草稿、他说不用回：草稿结掉（之后再回「发」不会把它发出去）。
  const open = label === 'should_silent' ? states.get(target) : null
  const dismissed = Boolean(open?.drafted && !open.released && !open.dismissed)
  if (dismissed) (deps.dismiss || dismissTwinDraft)({ drafted: open.drafted, now })
  // 降级扣下的那组：回复义务上扣着的草稿一起清掉，之后再回「发」不会把它发出去。
  if (label === 'should_silent' && open?.drafted?.cell && open.drafted.taskId && open.drafted.chatId) (deps.clearHeld || clearHeldDraft)({ task: { id: open.drafted.taskId, chatId: open.drafted.chatId } })
  return { dismissed }
}

export const maybeHandleTwinLabel = async ({ msg, config, store, now = Date.now(), deps = {} }) => {
  if (!canTrigger({ action: 'twin_label', config, sender: msg?.senderOpenId, chatType: msg?.chatType })) return false
  const statePath = deps.statePath || larkTwinWatchStatePath
  // about：这句说的是发出去的哪条（放行后的「发了。」）——他引用它说撤回时按它找到那条（lib/lark-recall-command）。
  const say = (text, key, about = null) => (deps.send || sendPrincipalNote)({ config, store, text, kind: 'private', idempotencyKey: `${msg.messageId}-${key}`.slice(0, 50), ...(about ? { about } : {}) })
  if (await maybeHandleSessionSwitch({ msg, config, say, ...(deps.switchPath ? { path: deps.switchPath } : {}) })) return true
  const toggle = parseTakeoverSwitch(msg.text)
  if (toggle) {
    ;(deps.save || writeJsonAtomic)(statePath, { ...readJson(statePath), takeoverPaused: toggle === 'pause' })
    await say(toggle === 'pause' ? '好，分身停了：不再用你的账号回任何人，在跑的单有结果只私信你。旁观和提醒照常。要恢复说「分身继续」。' : '好，分身恢复了：找你的消息接着按原来的道接。', 'twin-switch')
    console.log(`[lark-gateway] 分身代答${toggle === 'pause' ? '停' : '恢复'}`)
    return true
  }
  const release = isReleaseCommand(msg.text)
  const label = release ? null : parseTwinLabel(msg.text)
  if (!release && !label) return false
  let replyTo = msg.replyToDirect || null
  const events = (deps.readEvents || readShadowEvents)()
  const states = reduceShadow(events)
  const labels = label || !replyTo ? (deps.readLabels || readTwinLabels)({ path: deps.labelsPath || larkTwinLabelsPath }) : {}

  // 没引用：12 小时内只开着一条，整句口令就是对它说的（结构上唯一，不是猜；11-28 起草稿道就是这么用的：只有一条时回「发」放行、多条不引用不放行）。
  // 开着好几条：不挑，回一句让他引用那条（发错人撤不回）。一条都没有就放行。
  if (!replyTo) {
    const open = release ? openDraftsOf({ states, now, windowMs: LABEL_WINDOW_MS }) : openTargets({ states, labels, now })
    if (!open.length) return false
    if (open.length === 1 && noteIdOf(open[0])) replyTo = noteIdOf(open[0])
    else {
      await say(quoteFirstText({ command: release ? '发' : LABEL_TEXT[label.label], open }), release ? 'twin-rel' : 'twin-label')
      console.log(`[lark-gateway] 分身私信口令「${bare(msg.text)}」没引用、有 ${open.length} 条开着：没办，让他引用`)
      return true
    }
  }

  if (release) {
    // 连发并进后面那条的旧草稿过期了，先结掉（挑的时候本来就不算它开着）。
    const stale = (deps.settleMerged || settleMergedDrafts)({ states, now })
    if (stale.length) console.log(`[lark-gateway] 分身草稿：${stale.length} 条被连发并掉的旧草稿结掉（${stale.join('、')}）`)
    const { drafted, quoted } = pickDraftTarget({ states, replyTo })
    // 引用的不是草稿私信（pre 邮件预览也认「发」，那条要引用预览）：放行给后面的通道。
    if (!quoted) return false
    if (!drafted) {
      await say('这条草稿已经了结了（发过 / 回过「不用回」/ 被他后面那条并掉），没再发。', 'twin-rel')
      return true
    }
    // 出口没真发、改投了他私信的（演练档 / 分身停着，sent.heldTwin）不说「发了」，照实说（lib/lark-twin-draft releaseNoteText）。
    const { owes, followUp } = await releaseDraftAndFollowUp({
      config, store, drafted, now, deps,
      note: async (sent) => (await say(releaseNoteText({ sent, drafted }), 'twin-rel', sent?.messageId ? [sent.messageId] : null))?.messageId,
    })
    // 下文后台跑，不挡这条私信；没接上私信他一句。
    followUp?.then((out) => { if (!out?.ok) return say(`「${owes.todo}」没接上（${out?.reason || '?'}），这件事要你自己跟一下。`, 'twin-fu') })
      .catch((error) => console.warn(`[lark-gateway] 分身草稿下文建单失败：${String(error?.message || error).slice(0, 160)}`))
    return true
  }

  const target = pickLabelTarget({ events, replyTo })
  if (!target) return false
  applyTwinLabel({ target, label: label.label, states, labels, now, deps })
  await say(`记下了：这条${LABEL_TEXT[label.label]}。分身算分按你说的，同类的以后也照这个判。`, 'twin-label')
  console.log(`[lark-gateway] 分身标注：${target} → ${label.label}`)
  return true
}
