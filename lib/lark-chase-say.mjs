/**
 * 群里催人的那句按上下文现写（aven 12-07：「清理掉这类的模板腔，都改成按上下文的人话回复」）。
 * 原来是 lib/lark-human-text sayReminderGroup 拼的「@X 「任务标题」还等你回：<登记时的 item 原文>。」「还在等你补：…补上回我一句就继续。」——
 * 标题加引号塞进句子、冒号后硬接登记原文，就是模板腔。现在交给出口改写那条模型通道（lib/lark-voice voiceRewrite：同一个模型调用、
 * aven 的说话方式 + 相似场景的真实回复），喂这件事是什么、催谁、在等他什么、话题里已经说过什么、这是第几次问，写一两句他会发的话。
 * 写出来还带套话（含「「标题」」）：带着反馈（命中哪句、为什么不行）再按上下文重写，最多再试 2 次（rewriteClean），过了就发——
 * aven 12-07 晚：「写出来还带套话，你就根据上下文改成人话再发，要自动化、智能化，足够 AI，不要老是停下来问我」。
 * 真写不成（模型关着 / 超时 / 重试完仍是套话）不退回模板、也不问他：催办这一轮先不发、下一轮扫描再试（lib/lark-parked-reminder，累计有上限）；
 * 出口最后一道闸（lib/lark-group-exit sendReply）同样当场按上下文改写后发，写不成按发送失败返回。
 */

import { senderIdentityOf } from './lark-outbound-routes.mjs'
import { voiceRewrite } from './lark-voice.mjs'
import { atTagsToNames } from './lark-human-text.mjs'

// 给别人看的话里不许再出现的固定套话（原 sayReminderGroup / reminderAsk 的几段）。只收确定是模板腔的字面量，别的说法交给模型。
export const TEMPLATE_PHRASES = Object.freeze(['还等你回：', '还等你回:', '还等你回一下', '还在等你补', '补上回我一句就继续'])
// 命中哪一句（没命中返回 null）。headline：这单的标题——「「标题」还…」这种把标题加引号塞进句子的也算（只在催办现写时查，出口不按标题查）。
export const templateHitOf = (text, { headline = '' } = {}) => {
  const body = String(text || '')
  const hit = TEMPLATE_PHRASES.find((phrase) => body.includes(phrase))
  if (hit) return hit
  return headline && body.includes(`「${headline}」`) ? `「${headline}」` : null
}

// 镜像行的正文（content 可能是飞书原始 JSON）。
const rowText = (row) => {
  const raw = String(row?.content || '')
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed?.text === 'string') return parsed.text
  } catch {}
  return raw
}
const INTERNAL_ID_RE = /\b(?:om_[0-9a-z]{16,}|oc_[0-9a-z]{16,}|ou_[0-9a-z]{16,}|sf-\d{8}-[0-9a-z]+)\b/gi
const clean = (text, max) => atTagsToNames(text).replace(INTERNAL_ID_RE, '').replace(/\s+/g, ' ').trim().slice(0, max)

// 镜像行是谁说的：负责人本人 / 我们发出去的（发件簿那份 src=own 没有 sid）标「aven」，其余用镜像里的名字。
const speakerOf = (row, principal) => ((row.sid && row.sid === principal) || (!row.sid && row.src === 'own') ? 'aven' : row.sname || '有人')

// 要他东西的那条所在话题里最近说过的话（谁：说了什么），给模型读懂「对方回过什么、我们问过几次」。rows 已剔掉分身发的（parked-reminder mirrorRowsOf）。
export const threadLinesOf = ({ rows = [], askedIn = null, principal = null, max = 8 }) => {
  if (!askedIn || !rows.length) return []
  const ask = rows.find((row) => row.id === askedIn)
  const inThread = (row) => row.id === askedIn || (ask?.thread_id && row.thread_id === ask.thread_id) || row.reply_to === askedIn || row.root_id === askedIn
  return rows.filter(inThread).filter((row) => row.type !== 'system').slice(-max).map((row) => `${speakerOf(row, principal)}：${clean(rowText(row), 160) || '（附件）'}`)
}

// 被催的人在这个群里别处（不在问开出的话题里）最近说过的话（aven 12-07 PR-02875：18:12 话题里问 Perry test 接口 500，18:55 他在对接档那个话题里回了句「明天」，
// 催办只看问的那串、看不到，22:24 照催）。给模型读懂「他是不是已经回应过这件事」，回应过就不催（composeChase 的 skip）。只按结构挑：人 + 问之前 1 小时起 + 不在问的那串；
// 每条带上它回在哪（话题首条 / 前一句），「明天」单看读不懂。rows 不剔分身发的（前一句多半是 aven 自己说的）；principal：负责人 open_id，他说的标「aven」。
export const ELSEWHERE_LOOKBACK_MS = 3_600_000
export const elsewhereLinesOf = ({ rows = [], askedIn = null, people = [], principal = null, max = 6 }) => {
  const ask = askedIn ? rows.find((row) => row.id === askedIn) : null
  if (!ask || !people.length) return []
  const who = (row) => speakerOf(row, principal)
  const inAskThread = (row) => row.id === askedIn || (ask.thread_id && row.thread_id === ask.thread_id) || row.reply_to === askedIn || row.root_id === askedIn
  const theirs = rows.filter((row) => people.includes(row.sid) && row.ct >= ask.ct - ELSEWHERE_LOOKBACK_MS && row.type !== 'system' && !inAskThread(row)).slice(-max)
  return theirs.map((row) => {
    const rootId = row.root_id || row.reply_to
    const root = rootId ? rows.find((other) => other.id === rootId) : null
    const before = row.thread_id ? rows.filter((other) => other.thread_id === row.thread_id && other.ct < row.ct && other.id !== row.id).at(-1) : null
    const where = [root ? `回在「${clean(rowText(root), 80) || '附件'}」那串` : null, before && before.id !== root?.id ? `前一句 ${who(before)}：${clean(rowText(before), 120)}` : null].filter(Boolean).join('；')
    return `${who(row)}：${clean(rowText(row), 160) || '（附件）'}${where ? `（${where}）` : ''}`
  })
}

// 要说的事（给模型的事实，不是句子）：只放催这一句要用的，不放任务 id / hash / 内部任务名（改写校验会要求原样保留 id，放进来就甩不掉）。
// asked：上次在话题里问他的原话（aven 12-09 PR-02418：第二天催 oakley 那句和前一天问的几乎一字不差，连「12.21 要上 OL，留一两天」都照抄）。
export const chaseFacts = ({ names = [], blocker = null, replyOnly = false, round = 1, asked = '' }) => [
  `要提醒的人：${names.length ? names.join('、') : '提这件事的人'}`,
  `在等他：${clean(blocker, 300) || (replyOnly ? '回一句' : '补材料')}`,
  replyOnly ? '等的是他回话（不是补完材料我接着做）' : '他补上之后我这边接着做',
  round > 1 ? `这是第 ${round} 次提醒` : '这是第一次提醒（之前在话题里问过一次）',
  asked ? `上次问他的原话：「${clean(asked, 200)}」——已经说过的理由、背景不再说一遍，也别换个说法把同一句再问一次；更短，只问进度或卡在哪` : null,
].filter(Boolean).join('\n')

// 上下文：这件事的原文（入口拼好的本条 + 话题首条…）、话题里已经说过什么。
export const chaseContext = ({ task, threadLines = [], elsewhereLines = [] }) => [
  task?.chatName ? `群：${task.chatName}` : null,
  `这件事（当初的原文）：\n${clean(task?.text || task?.summary || '', 1200) || '（无）'}`,
  threadLines.length ? `问开出的话题里说过的话（时间正序）：\n${threadLines.join('\n')}` : '问开出的话题里还没人说话',
  elsewhereLines.length ? `被催的人这段时间在群里别处说过的话（时间正序，可能就是在回这件事）：\n${elsewhereLines.join('\n')}` : null,
].filter(Boolean).join('\n')

// 命中套话时给模型的反馈：哪句、为什么不行。
const feedbackOf = (text, hit) => `上一版写成了：${String(text || '').slice(0, 300)}\n里面的「${hit}」${hit.startsWith('「') ? '是把任务标题加引号塞进句子' : '是固定套话'}，读着像机器按模板拼的。按上下文换成 aven 自己会说的话：事实不变，不用这类说法，也不出现任务标题原文加引号。`
export const CLEAN_RETRIES = 2

/**
 * 按上下文写一句、写出来还带套话就带着反馈重写（最多再试 retries 次）。返回 { ok: true, text, doc, tries } 或 { ok: false, reason, tries }。
 * first：已经写出来的那版（出口闸：改写过 / 执行器写好的仍命中套话）——直接从带反馈的重写开始。args 原样传给 voiceRewrite（draft / context / situation / docLink…）。
 */
export const rewriteClean = async ({ headline = '', first = null, retries = CLEAN_RETRIES, deps = {}, ...args }) => {
  const rewrite = deps.voiceRewrite || voiceRewrite
  let current = first ? { ok: true, text: first } : await rewrite({ ...args, deps: deps.voiceDeps || {} })
  let tries = first ? 0 : 1
  for (;;) {
    if (!current?.ok) return { ok: false, reason: current?.reason || '改写失败', tries }
    if (current.skip) return { ok: true, skip: current.skip, text: null, tries }
    const hit = templateHitOf(current.text, { headline })
    if (!hit) return { ok: true, text: current.text, doc: current.doc || null, tries }
    if (tries >= retries + (first ? 0 : 1)) return { ok: false, reason: `重写 ${retries} 次仍带套话（${hit}）`, tries }
    current = await rewrite({ ...args, feedback: feedbackOf(current.text, hit), deps: deps.voiceDeps || {} })
    tries += 1
  }
}

/**
 * 现写催的那句。返回 { ok: true, text }、{ ok: true, skip }（模型读上下文判断对方已经回应过、这次不催，skip 是理由）或 { ok: false, reason }（这一轮先不发，调用方下一轮再试）。
 * people：被催的人的 open_id（挑他们在别处说过的话）；contextRows：挑别处的话用的镜像行（不剔分身发的），不给用 rows。
 * headline：这单的标题（写出来把它加引号塞进句子也算套话）。deps：voiceRewrite（单测换）。task 是要发的那份（带 onBehalf 时从他账号发，改写按「你就是 aven」）。
 */
export const composeChase = async ({ config = {}, task, names = [], people = [], blocker = null, replyOnly = false, round = 1, rows = [], contextRows = null, askedIn = null, headline = '', deps = {} }) => {
  const facts = chaseFacts({ names, blocker, replyOnly, round, asked: askedIn ? rowText(rows.find((row) => row.id === askedIn)) : '' })
  const elsewhereLines = elsewhereLinesOf({ rows: contextRows || rows, askedIn, people, principal: config.notifyOpenId || null })
  const context = chaseContext({ task, threadLines: threadLinesOf({ rows, askedIn, principal: config.notifyOpenId || null }), elsewhereLines })
  const got = await rewriteClean({ draft: facts, context, situation: 'chase', config, asPrincipal: senderIdentityOf(task) === 'user', headline, deps })
  if (got.ok && got.skip) return { ok: true, skip: got.skip }
  return got.ok ? { ok: true, text: got.text } : { ok: false, reason: `催的那句没写成：${got.reason}` }
}
