#!/usr/bin/env node
/**
 * 说人话回放（lib/lark-voice，aven 11-19）：拿 bot 最近真发过的消息（发件簿 + 任务原文当上下文），按说话方式重写一遍，
 * 另一个模型盲评「像不像真人」「接没接住上下文 / 一眼看不看得懂」（1-5）和「事实丢没丢 / 编没编」。改 lib/lark-voice.mjs 或
 * runtime/persona/aven-voice.md / aven-examples.jsonl 后跑一次，看分有没有掉。只读，不发消息；结果写 /tmp/lark-voice-eval-<tag>.json。
 *   node scripts/lark-voice-eval.mjs [--n 30] [--tag v1] [--model claude-opus-5-5] [--effort low] < /dev/null
 *   node scripts/lark-voice-eval.mjs --principal [--days 7] [--per-kind 6] [--all-kinds] ...  私信负责人（11-20 计划 §5）
 * 群消息：草稿末行的「材料在这里：/ 详细见：<url>」按现在的出口拆出来当细节文档（docLink），和线上一致。
 * 私信负责人：发件簿里他那份（ou_<notifyOpenId>.jsonl）近 N 天的，按种类各取几条（默认只取表里 voice=principal 的，--all-kinds 连 keep 的一起看）；
 *   真实样本里没有的种类（疑似 / 分类失败 / 续跑有结论 / 判不处理 / 没人回）用最近的任务按 lib/lark-human-text 现拼几条（synthetic=true）。
 *   口令和任务 id 由 checkVoiced 程序校验（没过 = 线上会原样发草稿，记 why）；分种类汇总。
 * 11-19 基线（群，30 条）：像真人 2.50 → 4.13，接住上下文 3.13 → 3.57，事实保住 29/30，单条约 7 秒。
 * 11-21（细节文档改由出口带、口令校验后）群 30 条：像真人 2.41 → 4.07，接住 3.41 → 3.76，事实 28/29（1 条回落草稿），单条约 6.9 秒。
 * 11-21 私信负责人 44 条（真实 32 + 现拼 12，每类 ≤5）：像真人 2.00 → 3.86，看懂 3.00 → 3.77，事实 40/43，口令 14/14，单条约 3 秒；
 *   开始做 5 条事实只 2/5（往里加范围 / 读错群名），表里 start 不开，其余知会类事实全保住才开。
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { GROUP_PHASES, PRINCIPAL_KINDS } from '../lib/lark-group-phases.mjs'
import { chatLabel, sayIgnoredAfterAck, sayIntakeFailed, sayResumedPrincipal, saySuspected, sayUnanswered } from '../lib/lark-human-text.mjs'
import { larkRuntimeDir } from '../lib/lark-paths.mjs'
import { callClaudeJson } from '../lib/lark-twin-shadow.mjs'
import { DOC_LINK_SLOT, VOICE_EXAMPLES_PATH, VOICE_GUIDE_PATH, commandsOf, detailDocMarkdown, fillDocSlot, loadVoiceExamples, loadVoiceGuide, taskIdsOf, voiceRewrite } from '../lib/lark-voice.mjs'

const argv = process.argv.slice(2)
const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d)
const principal = argv.includes('--principal')
const tag = opt('--tag', principal ? 'principal' : 'v1')
const guide = loadVoiceGuide({ path: opt('--guide', VOICE_GUIDE_PATH) })
const examples = loadVoiceExamples({ path: opt('--examples', VOICE_EXAMPLES_PATH) })
if (!guide) throw new Error(`没有说话方式文件：${VOICE_GUIDE_PATH}`)
const outboxDir = join(larkRuntimeDir, 'lark-outbox')
const readJsonl = (file) => readFileSync(join(outboxDir, file), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
const readTask = (id) => { try { return JSON.parse(readFileSync(join(larkRuntimeDir, 'lark-tasks', `${id}.json`), 'utf8')) } catch { return null } }
const taskText = (id) => { const t = readTask(id); return t ? [t.operatorName ? `说话人：${t.operatorName}` : '', t.chatName ? `群：${t.chatName}` : '', t.text || ''].join('\n') : '' }
// 旧草稿末行拼的细节文档链接（11-20 前的出口）：拆出来按现在的出口走 docLink。
const DOC_TAIL_RE = /\n(?:材料在这里|详细见)：(https?:\/\/\S+)\s*$/

const groupRows = () => readdirSync(outboxDir).filter((f) => f.startsWith('oc_')).flatMap(readJsonl)
  .filter((r) => !r.gated && r.taskId && GROUP_PHASES[r.phase] && GROUP_PHASES[r.phase].voice !== 'keep')
  .sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, Number(opt('--n', '30')))
  .map((r) => ({ ...r, kind: r.phase, situation: GROUP_PHASES[r.phase].voice, draft: r.fullText || r.text, context: taskText(r.taskId) }))

const principalRows = () => {
  const config = JSON.parse(readFileSync(join(larkRuntimeDir, 'lark-bot.local.json'), 'utf8'))
  const since = new Date(Date.now() - Number(opt('--days', '7')) * 86_400_000).toISOString()
  const wanted = (kind) => PRINCIPAL_KINDS[kind] && (argv.includes('--all-kinds') || PRINCIPAL_KINDS[kind].voice === 'principal')
  // sendReply 落到他私信里的群消息（部署复测结论 phase=done、部署进展）不是 sendPrincipalNote 发的，不算
  const all = readJsonl(`${config.notifyOpenId}.jsonl`).filter((r) => !r.gated && r.at >= since && wanted(r.phase) && !String(r.taskId || '').startsWith('retest-') && (r.key || r.to === config.notifyOpenId))
  const perKind = Number(opt('--per-kind', '6'))
  const byKind = new Map()
  for (const r of all.sort((a, b) => (a.at < b.at ? 1 : -1))) if ((byKind.get(r.phase) || []).length < perKind) byKind.set(r.phase, [...(byKind.get(r.phase) || []), r])
  const real = [...byKind.values()].flat().map((r) => ({ ...r, kind: r.phase, draft: r.fullText || r.text, context: taskText(r.taskId) }))
  // 真实样本里没有的知会类：拿最近的群任务现拼（同一个函数，线上就发这句）
  const tasks = readdirSync(join(larkRuntimeDir, 'lark-tasks')).filter((f) => f.startsWith('om_')).map((f) => readTask(f.slice(0, -5))).filter((t) => t?.chatId?.startsWith('oc_') && t.text)
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))).slice(0, 3)
  const where = (t) => chatLabel(t, { chatNames: config.chatNames || {} })
  const make = {
    suspected: (t) => saySuspected({ task: t, chatLabel: where(t) }),
    intake_failed: (t) => sayIntakeFailed({ task: t, chatLabel: where(t) }),
    ignored_after_ack: (t) => sayIgnoredAfterAck({ task: t, chatLabel: where(t), reason: '对方是在跟同事说话，没要我做事' }),
    unanswered: (t) => sayUnanswered({ where: where(t), text: String(t.text).split('\n').find((l) => l.trim()) || '', taskId: t.id, minutes: 35 }),
    resumed: (t) => sayResumedPrincipal({ task: t, where: where(t), status: 'done', outcome: t.outcome, groupOutcome: { text: t.outcome?.groupReply || t.outcome?.summary || '好了' } }),
  }
  const synthetic = Object.entries(make).filter(([kind]) => wanted(kind) && (byKind.get(kind) || []).length < 2)
    .flatMap(([kind, fn]) => tasks.map((t) => ({ kind, taskId: t.id, at: t.updatedAt, synthetic: true, draft: fn(t), context: taskText(t.id) })))
  return [...real, ...synthetic].map((r) => ({ ...r, situation: 'principal' }))
}

const judgeGroup = ({ context, draft, after, doc }) => `飞书工作群里，一位前端同事要回下面这段上下文。给两版回复各打分：human = 读起来像不像真人同事在群里打的字（1 模板/机器腔 … 5 完全像真人）；fit = 有没有接住上下文、说的是对方需要的（1-5）。再判 B 相对 A 事实有没有丢 / 编（ok / 丢了重要的 / 编了）。B 里的详情文档链接若是新建的（内容附在后面），挪进详情文档的细节不算丢；A 里原有的链接 B 都应保留。\n上下文：\n${context.slice(-2000)}\n\nA：${draft}\n\nB：${after || '（无）'}\n${doc ? `\nB 的详情文档：\n${doc.slice(0, 4000)}\n` : ''}\n只输出 JSON {"A":{"human":n,"fit":n},"B":{"human":n,"fit":n},"facts":"ok|丢了重要的|编了","note":"一句话"}`
// 任务原文开头是「说话人 / 群」，只截尾巴会把群名截掉（盲评误判「群名是编的」）：头尾各留一段。
const headTail = (text) => (text.length > 1600 ? `${text.slice(0, 300)}\n…\n${text.slice(-1300)}` : text)
const judgePrincipal = ({ context, draft, after }) => `aven 是前端负责人，在手机上看他的机器人助手私信给他的一条消息。下面是同一件事的两版私信，给各打分：human = 读起来像不像一个真人助手发的私信（1 模板/机器腔 … 5 完全像真人）；fit = 他一眼能不能看懂发生了什么、要不要他做什么、做什么（1-5）。再判 B 相对 A 事实有没有丢 / 编（ok / 丢了重要的 / 编了；失败指纹、文件数这类内部细节省了不算丢，要他回的口令、任务 id、链接、群名、谁要做什么丢了算丢）。\n这单任务的原文（群里谁说了什么）：\n${headTail(context) || '（无）'}\n\nA：${draft}\n\nB：${after || '（无）'}\n\n只输出 JSON {"A":{"human":n,"fit":n},"B":{"human":n,"fit":n},"facts":"ok|丢了重要的|编了","note":"一句话"}`

const rows = principal ? principalRows() : groupRows()
const results = []
const queue = rows.map((r, i) => ({ r, i }))
const voiceConfig = { voice: { model: opt('--model', 'claude-opus-5-5'), effort: opt('--effort', 'low') } }
const FAKE_DOC = 'https://your-tenant.sg.larksuite.com/docx/Hk3XqB7mWoZr1PdLs9uYc2aNnEf'
await Promise.all(Array.from({ length: 5 }, async () => {
  while (queue.length) {
    const { r, i } = queue.shift()
    const tail = principal ? null : r.draft.match(DOC_TAIL_RE)
    const draft = tail ? r.draft.replace(DOC_TAIL_RE, '') : r.draft
    const docUrl = tail ? tail[1] : null
    try {
      const long = !principal && GROUP_PHASES[r.phase].overflow === 'to_doc' && draft.length > 500
      const v = await voiceRewrite({ draft, context: r.context, situation: r.situation, long, docLink: Boolean(docUrl), config: voiceConfig, deps: { guide: () => guide, examples: () => examples, callModel: callClaudeJson } })
      const after = v.ok ? (v.text.includes(DOC_LINK_SLOT) ? fillDocSlot(v.text, long ? FAKE_DOC : docUrl) : v.text) : null
      const shown = docUrl ? `${draft}\n详细见：${docUrl}` : draft
      const { json } = await callClaudeJson({ prompt: (principal ? judgePrincipal : judgeGroup)({ context: r.context, draft: shown, after, doc: v.doc ? detailDocMarkdown(v.doc, docUrl) : null }), model: 'claude-opus-5-5', effort: 'medium' })
      const commands = [...commandsOf(draft), ...taskIdsOf(draft)]
      results.push({ i, kind: r.kind, at: r.at, synthetic: Boolean(r.synthetic), draft: shown, after, why: v.reason, ms: v.ms, commands: commands.length, commandsKept: after ? commands.every((c) => after.includes(c)) : null, ...json })
    } catch (e) { results.push({ i, kind: r.kind, error: String(e.message).slice(0, 160) }) }
  }
}))
results.sort((a, b) => a.i - b.i)
const summarize = (list) => {
  const ok = list.filter((r) => !r.error && r.after)
  const avg = (f) => +(ok.reduce((s, r) => s + f(r), 0) / (ok.length || 1)).toFixed(2)
  return { n: list.length, rewritten: ok.length, fellBack: list.filter((r) => !r.error && !r.after).length, errors: list.filter((r) => r.error).length, beforeHuman: avg((r) => r.A?.human || 0), afterHuman: avg((r) => r.B?.human || 0), beforeFit: avg((r) => r.A?.fit || 0), afterFit: avg((r) => r.B?.fit || 0), factsOk: ok.filter((r) => r.facts === 'ok').length, withCommands: ok.filter((r) => r.commands).length, commandsKept: ok.filter((r) => r.commands && r.commandsKept).length, avgMs: avg((r) => r.ms || 0) }
}
const sum = summarize(results)
const byKind = Object.fromEntries([...new Set(results.map((r) => r.kind))].map((kind) => [kind, summarize(results.filter((r) => r.kind === kind))]))
writeFileSync(`/tmp/lark-voice-eval-${tag}.json`, JSON.stringify({ sum, byKind, results }, null, 1), { mode: 0o600 })
console.log(JSON.stringify(sum))
for (const [kind, s] of Object.entries(byKind)) console.log(`${kind}\tn=${s.n} 重写=${s.rewritten} 回落=${s.fellBack} 像真人 ${s.beforeHuman}→${s.afterHuman} 看懂/接住 ${s.beforeFit}→${s.afterFit} 事实 ${s.factsOk}/${s.rewritten} 口令 ${s.commandsKept}/${s.withCommands}`)
