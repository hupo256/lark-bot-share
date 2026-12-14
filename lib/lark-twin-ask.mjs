/**
 * 私聊缺他才知道的事，他回一句实情之后接着回对方（aven 12-06 私聊草稿改进 A 第 3 条）。
 * 判断判成交给他（escalate）时私信写「对方问了什么 + 要你定什么」（drafted.ask，lib/lark-twin-draft；12-09 起能接的话先从他账号回了，posted）。他**引用那条私信**回的话
 * （整句口令「发 / 不用回 / 该回…」已在 lib/lark-twin-label 办掉，到这里的都不是口令）就是给分身的实情：不在这里解读，原样交给私聊判断提示
 * （lib/lark-twin-dm-judge，【aven 刚私信告诉你的实情】），模型读一次，判出回什么。然后按道表走原来的路：
 *   · 回一句 / 贴表情、落在自动道 → 从他的账号回 / 贴（lib/lark-twin-draft sendTwinReply / 出口 reactAsPrincipal），回他一句「照你说的回了：…」；
 *   · 落在草稿道（只剩演练中的场所要动手的，aven 12-09）→ 照常发一条新草稿给他，他回「发」才发；
 *   · 判成不回（他说的是不用回 / 他自己回）→ 这条结掉；还缺东西（又判成交给他）→ 回他还差什么，这条留着、可以再引用它回；
 *   · 草稿里有被打码的（他给的是账号密码这类）→ 不代发，让他自己回。
 * 只认结构：谁发的（负责人私信，lib/lark-grants twin_ask_answer）、引用了哪条（旁观事件里带 ask 的 drafted 记着私信那条的 id）。
 * gateway 侧：入口同步认引用、马上返回，重判和发送在后台跑（不挡别的私信）。
 */
import { reactAsPrincipal, sendPrincipalNote } from './lark-group-exit.mjs'
import { canTrigger } from './lark-grants.mjs'
import { fetchJudgeContext, judgeMaterialOf } from './lark-twin-context.mjs'
import { dismissTwinDraft, pickAskTarget, sendTwinDraft, sendTwinReply } from './lark-twin-draft.mjs'
import { laneOf, readTwinSwitch } from './lark-twin-lanes.mjs'
import { appendShadow, readShadowEvents, reduceShadow } from './lark-twin-shadow-state.mjs'

// 打码打掉的地方（lib/lark-twin-dm redactDmText 换成 ***）：这句里有他给的密钥，分身不代发。
const REDACTED_MARK = '***'

// 他回的实情 → 判断 → 按道表发。返回 { done: 'replied' | 'reacted' | 'drafted' | 'silent' | 'still_missing' | 'secret' | 'watch' | 'failed', text }：text 是回他的那句。
export const answerTwinAsk = async ({ config, store, drafted, fact, now = Date.now(), deps = {} }) => {
  const record = { messageId: drafted.id, chatId: drafted.chatId, sender: drafted.sender || null, senderName: drafted.senderName || null, source: 'p2p', at: drafted.askedAt || drafted.at, chatName: drafted.chatName || null }
  const ctx = await (deps.judgeContext || fetchJudgeContext)({ record, config })
  const material = judgeMaterialOf({ ctx, record, principal: config.notifyOpenId || null, fallbackName: record.senderName })
  // 判断模块用到时才加载（同 lib/lark-voice 调 callClaudeJson）：本文件被 lark-ingest 静态引进 gateway，
  // 静态 import 会把模型调用 / worker 专属模块带进 gateway 闭包（__tests__/lark-gateway-purity.test.mjs）。
  const judge = deps.judgeDm ? { judgeDm: deps.judgeDm, REAL_DM_JUDGE_DEPS: null } : await import('./lark-twin-dm-judge.mjs')
  const { verdict } = await judge.judgeDm({ record, material, config, untilMs: now, principalFact: fact, senderName: record.senderName, deps: deps.judgeDeps || judge.REAL_DM_JUDGE_DEPS })
  const who = record.senderName || '对方'
  const append = deps.appendEvent || appendShadow
  if (verdict.action === 'silent') {
    dismissTwinDraft({ drafted, now, deps: { appendEvent: append } })
    return { done: 'silent', text: `好，${who}这条不回了。` }
  }
  if (verdict.action === 'escalate') return { done: 'still_missing', text: `还差一点：${verdict.ask || '我还是拿不准怎么回'}。再引用那条私信回我。` }
  const draft = String(verdict.draft || '').trim()
  if (draft.includes(REDACTED_MARK)) return { done: 'secret', text: `要回的话里有账号密码这类，我不代发，你直接回${who}吧。` }
  const lane = (deps.laneOf || laneOf)({ category: verdict.category, action: verdict.action, venue: 'p2p', chatId: record.chatId, sender: record.sender, config, state: (deps.readSwitch || readTwinSwitch)() })
  if (lane === 'watch') return { done: 'watch', text: `分身停着，没发。要回${who}的话是：${draft || `[${verdict.emoji}]`}` }
  if (lane === 'draft' || (!draft && verdict.action !== 'ack')) {
    const sent = await (deps.draft || sendTwinDraft)({ config, store, record, verdict, venue: 'p2p', outside: true, now, deps: { appendEvent: append } })
    return sent?.ok ? { done: 'drafted', text: null } : { done: 'failed', text: `照你说的拟好了，但草稿私信没发出去（${sent?.reason || '?'}）：${draft}` }
  }
  if (!draft) {
    const reacted = await (deps.react || reactAsPrincipal)({ config, messageId: record.messageId, chatId: record.chatId, emoji: verdict.emoji || 'Get', venue: 'p2p' })
    if (reacted?.ok) append({ kind: 'released', id: record.messageId, at: new Date(now).toISOString(), category: verdict.category, venue: 'p2p', via: 'ask', reacted: reacted.emoji || verdict.emoji })
    return reacted?.ok ? { done: 'reacted', text: `照你说的，给${who}那条贴了 [${reacted.emoji || verdict.emoji}]。` } : { done: 'failed', text: `表情没贴上（${reacted?.reason || '?'}），你直接回${who}吧。` }
  }
  const sent = await (deps.reply || sendTwinReply)({ config, store, record, verdict, venue: 'p2p', outside: true, now, deps: { appendEvent: append } })
  if (sent?.principalAnswered && !sent.unchecked) {
    dismissTwinDraft({ drafted: { ...drafted, reason: 'answered' }, now, deps: { appendEvent: append } })
    return { done: 'silent', text: '你已经在那段私聊里自己回过了，这句没发。' }
  }
  if (!sent?.ok) return { done: 'failed', text: `没发出去（${sent?.reason || '?'}），要回的是：${draft}` }
  // 这条问实情的私信到此了结（不算放行草稿：ask 的私信没有草稿原文，升级评定本来就不计它）。
  append({ kind: 'released', id: record.messageId, at: new Date(now).toISOString(), category: verdict.category, venue: 'p2p', via: 'ask', messageId: sent.messageId || null, ...(sent.heldTwin ? { held: sent.heldTwin } : {}) })
  return { done: 'replied', text: sent.heldTwin ? `没真发（${sent.heldTwin}），原本会回${who}：${draft}` : `照你说的回了${who}：${draft}` }
}

// 入口（lib/lark-ingest，排在分身固定口令之后）：返回 true = 认出是对问实情私信的回话、已接管。
export const maybeHandleTwinAskAnswer = async ({ msg, config, store, now = Date.now(), deps = {} }) => {
  if (!msg?.replyToDirect || !String(msg.text || '').trim()) return false
  if (!canTrigger({ action: 'twin_ask_answer', config, sender: msg.senderOpenId, chatType: msg.chatType })) return false
  const { drafted, quoted } = pickAskTarget({ states: reduceShadow((deps.readEvents || readShadowEvents)()), replyTo: msg.replyToDirect })
  if (!quoted) return false
  const say = (text, key) => (text ? (deps.send || sendPrincipalNote)({ config, store, text, kind: 'private', idempotencyKey: `${msg.messageId}-${key}`.slice(0, 50) }) : null)
  if (!drafted) {
    await say('这条已经了结了（回过 / 结掉了 / 他后面又发了新的），没再回。', 'twin-ask')
    return true
  }
  Promise.resolve()
    .then(() => (deps.answer || answerTwinAsk)({ config, store, drafted, fact: msg.text, now, deps }))
    .then((out) => {
      console.log(`[lark-gateway] 分身接实情：${drafted.id} → ${out?.done}`)
      return say(out?.text, 'twin-ask')
    })
    .catch((error) => {
      console.warn(`[lark-gateway] 分身接实情失败：${String(error?.message || error).slice(0, 160)}`)
      return say(`照你说的重判没跑成（${String(error?.message || error).slice(0, 60)}），你直接回对方吧。`, 'twin-ask-err')
    })
  return true
}
