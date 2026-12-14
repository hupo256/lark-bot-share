#!/usr/bin/env node
/**
 * 前台回话盲评（11-21 快准省第 4 步）：同一批真实消息，旧链路发出去的那句（分类器 reply → 「收到」原样 / 记下了·自答·追问按 lib/lark-voice 改写，
 * 和线上出口同一套）对前台一趟写好的那句（lib/lark-front-desk say），乱序成 A / B 交另一个模型盲评，口径同 scripts/lark-voice-eval.mjs：
 * 像不像真人（1-5）、接没接住上下文（1-5），另判每版对着上下文事实对不对（ok / 编了 / 漏了要紧的）。只读，不发消息。
 *   node scripts/lark-replay-intake.mjs --fixture <回归集> --live --out /tmp/old.json
 *   node scripts/lark-replay-intake.mjs --fixture <回归集> --live --front --out /tmp/front.json
 *   node scripts/lark-front-voice-eval.mjs --old /tmp/old.json --front /tmp/front.json [--n 40] [--tag v1] < /dev/null
 * 结果写 /tmp/lark-front-voice-eval-<tag>.json。对照 scripts/lark-voice-eval.mjs 头上的基线（群 4.07、事实 28/29）；目标像真人 ≥ 4.3、事实全对。
 *
 * 切正式时比的基线（2026-11-23 晚，两轮平均，单轮波动约 ±2 题；表情规则 caa5c3c 之后、评委带上「机器人读这条时看到的说明」之后；
 * 分类集 66 题全评 --n 66，评委 Opus medium；两轮各是一份独立的前台 / 旧链路输出）：
 *   前台  像真人 4.03（4.11 / 3.95）、接上下文 4.00（4.03 / 3.98）、事实对 63/66（64 / 62）
 *   旧链路 像真人 4.08（4.18 / 3.98）、接上下文 3.97（3.97 / 3.97）、事实对 63.5/66（65 / 62）
 * 评委口径（11-23 晚改）：给评委的材料 = 这一题的任务正文（回归集 / 影子记录里存的那份，不另编，太长只截那一串最旧的几行、写明截了，
 * lib/lark-judge-context）+ 机器人读这条时看到的「本条发送人 + 这条怎么读」那段（lib/lark-classify-prompt senderRulesOf：空 @、只写 cc 按前文最近的请求办）。
 * 之前评委没有后一段，空 @ / cc 转交复测的两题每轮都被判「没活可接却贴 OK」。
 *
 * 更早的基线（2026-11-23 起口径含表情；分类集 intake-regression-1102.json 66 题全评 --n 66，评委 Opus medium）：
 *   前台  像真人 4.05、接上下文 3.95、事实对 59/66（编了 6、漏了要紧的 1）
 *   旧链路 像真人 3.97、接上下文 3.77、事实对 59/66（编了 5、漏了要紧的 2）
 *   其中 41 题两边都是只贴表情（多数是要动手的贴 OK）；去掉这 41 题剩 25 题：前台 3.96 / 4.16 / 22，旧 3.72 / 3.68 / 22。
 * 口径：没写话、在对方那条消息上贴了表情的，写明「贴了哪个表情、表示什么」交给评委（lib/lark-emoji responseText / REACTION_JUDGE_NOTE），
 * 新旧两边同一种写法。11-23 之前这类一律显示成「（不回）」——aven 11-23 定了「能用表情说清的就不回字」之后，66 题里 32 题两边都被显示成
 * 不回、其中 24 题被判「漏了要紧的」，同一批输出按旧口径只有 3.33 / 2.55 / 29。所以 11-21 的 4.37 / 事实 90/99（那时还没有表情规则）
 * 和 11-23 之前跑出来的数都不能和这组比；以后和这组比。两次评委之间同一边的分数会抖 ±0.1、事实 ±1。
 */
import { readFileSync, writeFileSync } from 'node:fs'

import { COMMAND_RULES, capabilityRulesOf, conversationBlocksOf, describeSender, readPersona, senderRulesOf } from '../lib/lark-classify-prompt.mjs'
import { judgeContextOf } from '../lib/lark-judge-context.mjs'
import { REACTION_JUDGE_NOTE, responseText } from '../lib/lark-emoji.mjs'
import { sayAck, sayNoted } from '../lib/lark-human-text.mjs'
import { regressionTaskOf } from '../lib/lark-intake-replay.mjs'
import { OPS_CAPABILITIES } from '../lib/lark-ops-task.mjs'
import { callClaudeJson } from '../lib/lark-twin-shadow.mjs'
import { voiceRewrite } from '../lib/lark-voice.mjs'

const argv = process.argv.slice(2)
const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d)
const tag = opt('--tag', 'v1')
const loadFile = (path) => JSON.parse(readFileSync(path, 'utf8'))
const oldRows = new Map(loadFile(opt('--old', '/tmp/old.json')).rows.map((row) => [row.id, row]))
const frontFile = loadFile(opt('--front', '/tmp/front.json'))
const frontRows = frontFile.rows
// 模型看到的上下文 = 本条原文 + 数据块（本条落在哪张单上 / 候选任务 / 私信过的事，lib/lark-classify-prompt conversationBlocksOf）。
// 回放结果里只有原文，数据块按回归集重新拼——只给原文时评委看不到那张单，会把接得上的细节判成「编了」（11-21 第一轮）。
// 评委的底：分类器 / 前台都看得到的能力规则、负责人说明、能力清单（不然现在的能力会被当成「编了」，11-21 第二轮）。
// command 的填法 12-09 起只在 aven 本人发的消息里拼进本条（lib/lark-classify-prompt commandRulesOf），评委这里照旧整段给。
const GROUND_TRUTH = [capabilityRulesOf({}), COMMAND_RULES, readPersona(), OPS_CAPABILITIES].filter(Boolean).join('\n\n')
const fixtureCases = new Map((frontFile.fixture ? loadFile(frontFile.fixture).cases : []).map((item) => [item.id, item]))
const PRINCIPAL = { notifyOpenId: 'ou_aven' }
const contextOf = (row) => {
  const item = fixtureCases.get(row.id)
  const task = item ? regressionTaskOf(item, { principalOpenId: 'ou_aven' }) : null
  const blocks = task ? conversationBlocksOf({ task, localConfig: PRINCIPAL }) : []
  // howToRead：机器人读这条时看到的「本条发送人 + 这条怎么读」那段（分类器 / 前台同一份，lib/lark-classify-prompt senderRulesOf）——
  // 空 @、只写 cc 这类按前文最近的请求办，是 aven 定的读法；评委不知道这段就会把「接着去复测、贴 OK」判成没活可接（11-23 两道口径题）。
  return { text: [row.fullText || row.text, ...blocks].filter(Boolean).join('\n\n'), sender: task ? describeSender({ task, localConfig: PRINCIPAL }) : '未知', howToRead: task ? senderRulesOf({ task, localConfig: PRINCIPAL }) : null }
}

// 旧链路实际发出去的那句（动作由回放按 lib/lark-intake-resolve 的落地规则算好，lib/lark-front-desk intakeActionOf）：开跑 / 疑似是「收到」
//（阶段表 ack：原样发、句尾补句号）；记下了 / 自答 / 追问 / 管单回话按说话方式改写（voice=reply），分类器没写话的「记下了」是固定句
//「收到，记下了。」再改写。
// 贴表情也是回应（11-23 起口径含表情）：没写话、模型挑了表情（分类结果的 emoji，aven 11-23「能用表情说清的就不回字」，要动手的贴 OK）
// → 写明贴的是哪个、表示什么（lib/lark-emoji responseText），新旧两边同一种写法。原来这类一律显示成「（不回）」，
// 11-23 量到分类集 66 题里 32 题两边都是这样、其中 24 题被评委判成「漏了要紧的」，分数不能和 11-21 的基线比。
const silentAction = (action) => action === 'silent' || /^(ops|command):/.test(action || '')
const oldFinal = async ({ row, context }) => {
  const reply = row.got?.reply
  if (silentAction(row.action)) return { text: null, how: row.action }
  if (!reply && (row.got?.emoji || row.action === 'react')) return { text: responseText({ emoji: row.got?.emoji, reacted: true }), how: 'react' }
  // 开跑 / 疑似：写了话原样发；没写话也没挑表情，旧链路到点发固定的「收到，我看一下，稍后回你。」
  if (/^start:/.test(row.action) || row.action === 'suspected') return { text: sayAck({ reply }), how: 'ack' }
  if (!reply && row.action !== 'noted') return { text: null, how: row.action }
  const draft = sayNoted({ reply })
  const voiced = await voiceRewrite({ draft, context, situation: 'reply', config: { voice: { model: 'claude-opus-5-5', effort: 'low' } }, deps: { callModel: callClaudeJson } })
  return voiced.ok ? { text: voiced.text, how: 'voiced', ms: voiced.ms } : { text: draft, how: `draft（${voiced.reason}）` }
}
// 前台发出去的那句：say 原文；没话的「记下了 / 不用处理」和寒暄只贴表情（lib/lark-routes-intake frontQuiet）；指令 / 静默的不出声。
// 前台没写话也没挑表情的开跑单：什么都不发（前台正式后到点不发固定「收到」），做完直接回结果。
const frontFinal = (row) => (silentAction(row.action) ? null : responseText({ text: row.got?.reply, emoji: row.got?.emoji, reacted: row.action === 'react' }))

// 任务原文开头是「【本条 @】」那条本身，后面才是前文：只截尾巴会把要回的那条截掉（11-21 第一轮盲评两版都被判「答偏了」），头尾各留一段。
const judge = ({ context, sender, howToRead, a, b }) => `飞书工作群里，同事给机器人「Aven.bot」（前端负责人 aven 的分身）发了下面这条消息（含上下文）。下面是它要回的两版，给各打分：human = 读起来像不像真人同事在群里顺手打的字（1 模板/机器腔 … 5 完全像真人）；fit = 有没有接住上下文、说的是对方需要的（1-5）。再分别判两版对着上下文事实对不对：ok / 编了（说了上下文里没有的事、下了没依据的结论、许了做不到的诺）/ 漏了要紧的（对方要的没回应）。
${REACTION_JUDGE_NOTE}
机器人现在的规则和能力（和它写回话时看到的同一份；问「能做什么」以这个为准，前文里 bot 早先说的旧能力不算数）：
${GROUND_TRUTH}

本条发送人：${sender}
${howToRead ? `\n机器人读这条时看到的说明（和它写回话 / 挑表情时同一份；判该不该回、该不该接着做以它为准）：\n${howToRead}\n` : ''}

上下文（「【本条 @】」是要回的那条，后面是引用 / 话题 / 群里前面的消息）：
${judgeContextOf(context)}

A：${a || '（不回）'}

B：${b || '（不回）'}

只输出 JSON {"A":{"human":n,"fit":n,"facts":"ok|编了|漏了要紧的"},"B":{"human":n,"fit":n,"facts":"ok|编了|漏了要紧的"},"note":"一句话"}`

// 两边都不出声的不评；有一边出声就评（前台只贴表情、旧的回固定句这种正是要看的）。
const picked = frontRows.filter((row) => oldRows.get(row.id)?.got && (frontFinal(row) || !silentAction(oldRows.get(row.id).action))).slice(0, Number(opt('--n', '40')))
const results = []
const queue = picked.map((row, i) => ({ row, i }))
await Promise.all(Array.from({ length: 5 }, async () => {
  while (queue.length) {
    const { row, i } = queue.shift()
    const old = oldRows.get(row.id)
    try {
      const { text: context, sender, howToRead } = contextOf(row)
      const before = await oldFinal({ row: old, context })
      const after = frontFinal(row)
      const frontFirst = (row.id.length + i) % 2 === 0 // 乱序：前台有时是 A 有时是 B
      const { json } = await callClaudeJson({ prompt: judge({ context, sender, howToRead, a: frontFirst ? after : before.text, b: frontFirst ? before.text : after }), model: 'claude-opus-5-5', effort: 'medium' })
      const front = frontFirst ? json.A : json.B
      const oldScore = frontFirst ? json.B : json.A
      results.push({ i, id: row.id, set: row.set, old: before.text, oldHow: before.how, front: after, frontScore: front, oldScore, note: json.note })
    } catch (error) { results.push({ i, id: row.id, error: String(error?.message || error).slice(0, 160) }) }
  }
}))
results.sort((a, b) => a.i - b.i)
const ok = results.filter((r) => !r.error)
const avg = (f) => +(ok.reduce((s, r) => s + (f(r) || 0), 0) / (ok.length || 1)).toFixed(2)
const sum = {
  n: results.length, errors: results.length - ok.length,
  oldHuman: avg((r) => r.oldScore?.human), frontHuman: avg((r) => r.frontScore?.human),
  oldFit: avg((r) => r.oldScore?.fit), frontFit: avg((r) => r.frontScore?.fit),
  oldFactsOk: ok.filter((r) => r.oldScore?.facts === 'ok').length, frontFactsOk: ok.filter((r) => r.frontScore?.facts === 'ok').length,
}
writeFileSync(`/tmp/lark-front-voice-eval-${tag}.json`, JSON.stringify({ sum, results }, null, 1), { mode: 0o600 })
console.log(JSON.stringify(sum))
for (const r of ok.filter((x) => x.frontScore?.facts !== 'ok' || x.frontScore?.human < 4)) console.log(`· ${r.id} 前台 ${r.frontScore?.human}/${r.frontScore?.fit}/${r.frontScore?.facts}「${r.front}」｜旧 ${r.oldScore?.human}/${r.oldScore?.fit}/${r.oldScore?.facts}「${r.old}」｜${r.note}`)
