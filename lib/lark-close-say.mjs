/**
 * 终端结单（lark-bot close → POST /lark/tasks/:id/close）时给提问人的下文（aven 11-28）。
 *
 * 事故（11-27 PR-02679）：Perry 在群里提了一句，bot 贴了 OK 表示接了；机器合盖、醒来重领，之后会话替 bot 把活做完、用 lark-bot close 结了单。
 * 结单只改状态，群里没有任何下文——回复义务那边一直记着「答应了没结论」，结单时没人看它。Perry 次日追问三条，bot 先回「在改了」再回「昨晚已经修了」。
 *
 * 做法（发话只走出口 lib/lark-group-exit，欠不欠只读回复义务 lib/lark-reply-obligation，这里不另记账）：
 *   · 结单带了一句（--say）：回在原消息下。这句是负责人这边写好的原文，走阶段表 held_release 一行——原样发、不再核这一串、算下文，
 *     发成了出口把回复义务结掉。只发群里的单（私信发起的没有「群里的提问人」；bug 表的单出口照旧拦下）；
 *   · 没带、而群里还欠着：结单照常成功，返回里带 owes + hint，命令行把提示打出来。不替他编一句发出去；
 *   · 已经人工结掉的单再带 --say 调一次：不改状态，只补发那句（先结了单、看到提示再补）。
 * 欠不欠只看结构：有别人在等的单（群里的、别人私聊负责人由分身代答的；去向表原会话出口开着——他自己私信发起的、bug 表静默的、负责人私聊指示都不算）、
 * 提问人不是负责人、回复义务停在许诺了没下文（acked：回过「收到」/ 贴过 OK）或那一轮没给出结论（owed）。并进来、这轮一并答的那几条（answerFor）同样看。
 *
 * 同一种事的另一个入口（aven 11-28）：他在私信里对一张别人的单说「不用做了 / 不归我们」，bot 把它结掉（lib/lark-routes-intake 私聊指示那段）。
 * 他明说了怎么回的，那句已经回到原消息下（去向表 principalRelayOf，发成了那条的义务一并结掉）；没说的，原来提问人收不到任何下文——
 * 现在结掉后同样问 closeOwesOf，还欠着就在回他的那句私信里问「要回什么」（closeOwesAsk），不替他编一句发出去。
 */

import { createHash } from 'node:crypto'

import { isPrincipal } from './lark-grants.mjs'
import { replyKeyFor, sendReply } from './lark-group-exit.mjs'
import { isOwnDmTask, isPrivateInstruction, isTwinDmTask, originExitOf } from './lark-outbound-routes.mjs'
import { nameOfOpenId } from './lark-people.mjs'
import { getObligation } from './lark-reply-obligation.mjs'

const OWING = new Set(['acked', 'owed'])
// 结单那句用的 phase（lib/lark-group-phases.mjs）。
export const CLOSE_SAY_PHASE = 'held_release'

// 有别人在原会话里等的单：群里的、代答的私聊（别人私聊负责人、分身替他接的）；他自己私信 bot 发起的没有「别人」。
const othersWaitIn = (task) => String(task?.chatId || '').startsWith('oc_') && !isOwnDmTask(task)
const placeOf = (task) => (isTwinDmTask(task) ? '私聊里' : '群里')

// 这张单在原会话里还欠谁一句结论：[{ openId, name, messageId, promisedAt }]，不欠返回 []。
export const closeOwesOf = ({ task, config = {} }) => {
  if (!othersWaitIn(task) || originExitOf(task) !== 'open' || isPrivateInstruction(task)) return []
  const ids = [...new Set([task.id, ...(task.answerFor || [])].filter(Boolean))]
  return ids
    .map((id) => getObligation({ id, chatId: task.chatId }))
    .filter((item) => item && OWING.has(item.state) && item.asker && !isPrincipal(config, item.asker))
    .map((item) => ({
      openId: item.asker,
      name: nameOfOpenId({ openId: item.asker, task, config }) || (item.asker === task.operator ? task.operatorName || null : null),
      messageId: item.id,
      promisedAt: item.promisedAt || item.ackedAt || null,
    }))
}

const whoOf = (owes) => [...new Set(owes.map((item) => item.name || item.openId))].join('、')
export const closeOwesHint = ({ id, owes, task = null }) => `${placeOf(task)}还欠 ${whoOf(owes)} 一句结论，补一句：lark-bot close ${id} --say "<回给提问人的那句>"`

// 负责人私信里把别人的单结掉之后问他的那句（固定格式，拼在回他的私信里）：还欠着才有，不欠返回 null。
// 他接着说怎么回（引用不引用都行，那条私信的回执类型是在问他的），就按私聊指示回到原消息下。
export const closeOwesAsk = ({ task, config = {} }) => {
  const owes = closeOwesOf({ task, config })
  return owes.length ? `${placeOf(task)}还欠 ${whoOf(owes)} 一句，要回什么？直接告诉我怎么回，我回到原消息下。` : null
}

// 把那句回在原消息下。返回 { ok, messageId, reason }。
const sayOnClose = async ({ config, store, task, say, deps }) => {
  if (!othersWaitIn(task)) return { ok: false, messageId: null, reason: '不是群里的单，这句没发' }
  // 幂等键带这句话的指纹：同一句重试不发第二遍，补一句不一样的照发。
  const mark = createHash('sha1').update(say).digest('hex').slice(0, 6)
  const sent = await (deps.sendReply || sendReply)({ config, store, task, phase: CLOSE_SAY_PHASE, text: say, voiced: true, idempotencyKey: replyKeyFor(task, 'cls', `-${mark}`), deps })
  return { ok: Boolean(sent.ok), messageId: sent.messageId || null, reason: sent.ok ? null : sent.reason || '发送失败' }
}

// 网关 /close 的处理：返回 { status, body }。body = { operator, closureReason, note, say }。
export const closeFromCli = async ({ config = {}, store, id, body = {}, deps = {} }) => {
  const say = String(body.say || '').trim()
  const before = store.get(id)
  const closed = store.closeAsExternallyResolved({ id, operator: body.operator || 'cli', closureReason: body.closureReason || 'completed_elsewhere', note: body.note || '' })
  const already = !closed && say && before?.status === 'superseded' && before.externalResolution ? before : null
  if (!closed && !already) return { status: 409, body: { ok: false, error: 'task not found or not closable' } }
  const task = closed?.task || already
  const said = say ? await sayOnClose({ config, store, task, say, deps }) : null
  if (said) console.log(`[lark-gateway] 终端结单 ${id} 带的那句：${said.ok ? `已回在原消息下（${said.messageId || '无 id'}）` : `没发出去（${said.reason}）`}`)
  // 那句发成了出口已把义务结掉，这里再读就是空的；没带 / 没发成的照实报还欠着谁。
  const owes = closeOwesOf({ task, config })
  if (owes.length && !say) console.log(`[lark-gateway] 终端结单 ${id}：${closeOwesHint({ id, owes, task })}`)
  return {
    status: 200,
    body: { ok: true, ...(closed || { task, alreadyClosed: true }), ...(said ? { said } : {}), ...(owes.length ? { owes, hint: closeOwesHint({ id, owes, task }) } : {}) },
  }
}
