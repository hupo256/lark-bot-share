/**
 * 说人话（aven 11-19）：「发消息，无论是汇报还是回复，都要理解分析上下文，不要用模板语言去套，那样很不 AI；讲人话，跟真人一样」。
 *
 * 群里的话原先是代码拼的（「已…」「分支 … · 改了 N 个文件」「通了 2 项，没通 3 项」+ ✅/❌、「需要你们帮忙：」）。现在出口（lib/lark-group-exit sendReply）
 * 把拼好的草稿当「要说的事实」，连同这条消息的上下文、aven 的说话方式（runtime/persona/aven-voice.md，按他入职以来的飞书消息归纳）
 * 和他在相似场景里的真实回复（runtime/persona/aven-examples.jsonl，按上下文挑几条）交给模型，按他会怎么说重写一遍。
 *   · 只换说法不换事实：@ 标签、链接原样保留，校验不过就用草稿（宁可像模板，也不能说错 / 丢人）；
 *   · 回话（reply）一两句收住；汇报（report）草稿长的，群里留大纲 + 详情链接，详情文档也由它写成人话；
 *   · 哪种消息走这一遍只看出口规则表的 voice 列（lib/lark-group-phases），固定话术的（对接文档那句、联调阻塞首行）不走。
 * 两份 persona 文件是本机数据（runtime/ 不进仓库）；缺了就不改写，原样发。单测进程（NODE_TEST_CONTEXT）默认不调模型。
 * 11-21（plan-fast-accurate-cheap 第 5 节）：口吻改进写话那个模型的系统层（前台、执行器共用这里的 voiceBlocks / pickFixedExamples），它们写的话原样发；
 * 这一趟改写只剩代码拼的草稿（执行器没写 say 的回落、不经执行器的知会）。
 */

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { replyRulesBlock } from './lark-outbound-rules.mjs'
import { larkRuntimeDir } from './lark-paths.mjs'

export const VOICE_GUIDE_PATH = join(larkRuntimeDir, 'persona', 'aven-voice.md')
export const VOICE_EXAMPLES_PATH = join(larkRuntimeDir, 'persona', 'aven-examples.jsonl')
export const DOC_LINK_SLOT = '{{详情链接}}'
const GUIDE_MAX = 6000
const CONTEXT_MAX = 2500
const DRAFT_MAX = 6000

// 按 mtime 缓存：文件改了（重新归纳）下一条消息就用新的，不用重启。
const cache = new Map()
const readCached = (path, parse) => {
  try {
    const mtime = statSync(path).mtimeMs
    const hit = cache.get(path)
    if (hit && hit.mtime === mtime) return hit.value
    const value = parse(readFileSync(path, 'utf8'))
    cache.set(path, { mtime, value })
    return value
  } catch {
    return null
  }
}

// 单测进程没显式给路径就当没有（同 lark-persona）：别读本机 1.7MB 的例子库再挑例子——11-21 运行目录里交付测试因此 5 秒 → 14 秒，结果还随本机数据变。
const skipInTest = (path) => Boolean(process.env.NODE_TEST_CONTEXT) && (path === VOICE_GUIDE_PATH || path === VOICE_EXAMPLES_PATH)

export const loadVoiceGuide = ({ path = VOICE_GUIDE_PATH } = {}) => (skipInTest(path) ? null : readCached(path, (text) => text.trim() || null))

export const loadVoiceExamples = ({ path = VOICE_EXAMPLES_PATH } = {}) => (skipInTest(path) ? [] : readCached(path, (text) => text.split('\n').filter(Boolean).flatMap((line) => {
  try {
    const row = JSON.parse(line)
    return row && typeof row.reply === 'string' && row.reply.trim() ? [row] : []
  } catch {
    return []
  }
})) || [])

// 字二元组：中文没有空格分词，二元组重合度够挑出「同一类事」的例子（接口 / 部署 / bug / 排期 …）。
const bigrams = (text) => {
  const s = String(text || '').toLowerCase().replace(/\s+/g, '')
  const out = new Set()
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2))
  return out
}
const overlap = (a, b) => {
  if (!a.size || !b.size) return 0
  let hit = 0
  for (const gram of a) if (b.has(gram)) hit++
  return hit / Math.sqrt(a.size * b.size)
}

// 挑例子：同一种场景（situation）优先，再按上下文 + 草稿和例子上文的重合度排；同一句回复不重复。
export const pickExamples = ({ examples = [], query = '', situation = null, k = 8 }) => {
  const q = bigrams(query)
  const seen = new Set()
  return examples
    .map((example) => ({ example, score: overlap(q, bigrams(`${example.ctx || ''}\n${example.reply}`)) + (situation && example.situation === situation ? 0.15 : 0) + (example.q === 2 ? 0.05 : 0) }))
    .sort((a, b) => b.score - a.score)
    .filter(({ example }) => !seen.has(example.reply) && seen.add(example.reply))
    .slice(0, k)
    .map(({ example }) => example)
}

// ── 口吻进写话那个模型的系统层（前台 lib/lark-front-desk-prompt、执行器 lib/lark-worker-prompts 共用，plan-fast-accurate-cheap 第 5 节）──
// 系统层的固定例子：按场景挑，只取标过好的（q=2）、短的（aven 回话中位 15 字），按时间均匀取样——同一份例子库挑出来的永远是同一组，系统层才逐字稳定。纯函数。
// 前台写的是回话和追问（reply / ask）；执行器还写结论（report）。
// 12-09 16 / 8 → 10 / 5（判断标准进前台系统层后，前台每趟输入 token 中位要回到 25k 以内；相似例子在本条另给）。
export const FIXED_EXAMPLE_QUOTA = Object.freeze({ reply: 8, ask: 4 })
export const EXECUTOR_EXAMPLE_QUOTA = Object.freeze({ reply: 10, report: 8, ask: 6 })
export const pickFixedExamples = ({ examples = [], quota = FIXED_EXAMPLE_QUOTA } = {}) => Object.entries(quota).flatMap(([situation, n]) => {
  const pool = examples
    .filter((example) => example?.situation === situation && example.q === 2 && example.ctx && String(example.reply).length <= 40 && !/\[图片\]|https?:\/\//.test(example.reply))
    .sort((a, b) => String(a.t || a.k || '').localeCompare(String(b.t || b.k || '')))
  if (pool.length <= n) return pool
  const step = pool.length / n
  return Array.from({ length: n }, (_, i) => pool[Math.floor(i * step)])
})
const SYSTEM_GUIDE_MAX = 8000
const EXAMPLE_CTX_MAX = 220
const EXAMPLE_REPLY_MAX = 80
// 上文里的链接 / 文件 key 只占字数：例子是给口气看的，模型不会去打开，截完再换成「[链接]」「[文件]」（例子库 ctx 里约 13% 是链接，12-09）。
const exampleCtxOf = (ctx) => String(ctx).replace(/\s+/g, ' ').slice(0, EXAMPLE_CTX_MAX)
  .replace(/https?:\/\/\S+/g, '[链接]')
  .replace(/\[Media: [^\]]*\]?|<(?:video|img|file)\b[^>]*>?/g, '[文件]')
export const exampleLine = (example, index) => `${index + 1}. ${example.ctx ? `上文：${exampleCtxOf(example.ctx)}\n   ` : ''}aven：${String(example.reply).replace(/\n+/g, ' / ').slice(0, EXAMPLE_REPLY_MAX)}`
// 本机的 persona / 说话方式文件（runtime/persona，不改内容）按二级标题整节去掉：纯函数。
export const withoutSections = (markdown, headings) => headings.reduce(
  (text, heading) => text.replace(new RegExp(`^## ${heading}[^\\n]*\\n(?:(?!## )[^\\n]*\\n?)*`, 'm'), ''),
  String(markdown),
).trim()
// 说话方式文件里「给 bot 的额外约束」一节是 bot 回话规则的手抄（能不能发图、只说核实过的、从他账号说第一人称），和 lark-outbound 打过架
//（它写「bot 不能发截图」，规则是 bot 能发图）。回不回、回什么只认 lark-outbound §6（12-09 收口），进提示时整节去掉，只留他本人的口气。
export const VOICE_BOT_RULES_SECTION = '给 bot 的额外约束'
const ownVoiceOf = (guide) => withoutSections(guide, [VOICE_BOT_RULES_SECTION])
// 三块：回话规则（lark-outbound §6 原文，lib/lark-outbound-rules replyRulesBlock 拼好的）+ 说话方式 + 固定例子。
// 没有 persona 文件就说话方式和例子都不带（单测进程默认读不到，见 skipInTest）；rule 由调用方现读后传进来。
export const voiceBlocks = ({ rule = null, guide = null, fixedExamples = [] } = {}) => [
  rule || '',
  guide ? `【aven 的说话方式（从他入职以来的飞书消息归纳）】\n${ownVoiceOf(guide).slice(0, SYSTEM_GUIDE_MAX)}` : '',
  fixedExamples.length ? `【aven 在群里真实回过的话（上文 → 他的回复），照这个口气写 say】\n${fixedExamples.map(exampleLine).join('\n')}` : '',
].filter(Boolean)
// 执行器系统层用的那份（worker 起会话前读一次）：回话规则（§6 核心原文）+ 说话方式 + 按执行器场景挑的固定例子；没有说话方式文件返回 null（不带）。
// 回话规则抽不到 = 规则缺失：抛错，这一轮不跑（不拿旧口径顶，同前台 / 分身）。deps.rule 可注入（单测）。
export const loadExecutorVoice = (deps = {}) => {
  const guide = (deps.guide || loadVoiceGuide)()
  if (!guide) return null
  const rule = deps.rule ?? replyRulesBlock()
  return { rule, guide, fixedExamples: pickFixedExamples({ examples: (deps.examples || loadVoiceExamples)(), quota: EXECUTOR_EXAMPLE_QUOTA }) }
}

const SITUATION_HINT = {
  reply: '这是回话：对方在跟你说事（告诉你好了 / 部署了 / 问一句 / 给材料 / 定了口径），你回他，照【回话规则】第 2、3 条。过程细节省掉不算丢事实（那是给负责人看的），但还要对方做的事、还卡着的点不能丢。',
  report: '这是汇报：把结果告诉大家。最要紧的结论和要别人做的事写在前面（两三行大纲），长细节不进群。',
  ask: '这是找人要东西 / 请人处理：直接对那个人说要他做什么、为什么，一两句；客气但不啰嗦。',
  chase: '这是催一下：轻一点，一两句，首句就说还差什么；对方回过什么、已经问过几次按上下文照实带上。别把任务标题加引号塞进句子，不用「还等你回：」「还在等你补：」「补上回我一句就继续」这类套话。',
  // 私信负责人（aven 11-20 计划 §5）：读的人是 aven 本人，老板在手机上看。
  principal: '这是私信 aven 本人：他是老板、在手机上看，你是他的助手在跟他说。第一行就是结论；要他做什么（回哪句口令、定什么）紧跟在第一行说清，不用他做的就别让他觉得要做。整条短，三四行内收住；不加 🛠 ✅ ⏸ ⛔ 💬 ⏰ 这类表情标题，不写「（群名）」这种括注格式，群名自然地带一句就行。'
    + '分清谁是谁：草稿里的「我」是机器人自己，「你」是 aven；「群里 @我」是有人 @ 机器人，机器人答应过 / 做过 / 回过的话别说成 aven 的，也别说成别人的。'
    + '上下文只用来读懂这是哪件事，草稿里没有的（谁回了什么、改动范围、原因、进展）一个字都不加；草稿里被截断的半句原话不补全、不猜后半句，要么原样引，要么只说是哪件事。',
}

const AT_TAG = /<at user_id="[^"]*">[^<]*<\/at>/g
// 链接到空白、右括号或第一个中文字 / 中文标点为止（「…/page，返回里还没有」不能把后面的中文算进链接）。
const URL_RE = /https?:\/\/[^\s)）\]」>，。；、！？\u4e00-\u9fff]+/g
// 只认 @ 的是谁（user_id）：模型常把标签里的显示名改掉（「Leon.I」→「Leon.I（后端）」），名字以草稿为准、发前换回去（restoreTags）。
const AT_ID = /<at user_id="([^"]*)">[^<]*<\/at>/g
const tagsOf = (text) => [...String(text || '').matchAll(AT_ID)].map((m) => m[1]).sort()
const restoreTags = (text, draft) => {
  const original = new Map([...String(draft || '').matchAll(AT_ID)].map((m) => [m[1], m[0]]))
  return String(text || '').replace(AT_ID, (tag, id) => original.get(id) || tag)
}
const urlsOf = (text) => [...String(text || '').matchAll(URL_RE)].map((m) => m[0]).sort()
// 要他回的口令（「回「继续任务 <id> 做」」「回复「就这样回」」）和任务 id：bot 靠这几个字认他的回复，改写一个字都会让他照着回却对不上。
// 只认「回 / 回复 / 回我」后面紧跟的「…」——引用别人的原话（群里只回过「收到…」）不算口令，改写可以换说法。
// 「返回「已报名」」「退回「草稿」」「群里已回「…」」这类是在说别的，前一个字是返 / 退 / 收 / 撤 / 已…的不算。
const COMMAND_RE = /(?<![返退收撤召挽带找拿寄传驳打已])回(?:复|我)?\s*「([^「」\n]+)」/g
const TASK_ID_RE = /\b(?:om_[0-9a-z]{16,}|sf-\d{8}-[0-9a-z]+|retest-[0-9a-z-]+\d)/gi
export const commandsOf = (text) => [...new Set([...String(text || '').matchAll(COMMAND_RE)].map((m) => `「${m[1]}」`))]
export const taskIdsOf = (text) => [...new Set(String(text || '').match(TASK_ID_RE) || [])]
const slotCount = (text) => String(text || '').split(DOC_LINK_SLOT).length - 1

// 长汇报另写的详情文档：执行时建好的细节文档（执行记录、接口证据）挂在末尾，群里仍只一个链接。出口和回放共用。
export const detailDocMarkdown = (doc, docUrl = null) => (docUrl ? `${doc}\n\n---\n执行记录和证据原文：${docUrl}` : String(doc || ''))
// 占位换成链接本身：前面的说法（「细节在这：」）由模型写，系统不再加「详情：」——11-20 群里出现「详情：详情：<url>」，
// 模型已经写了「详情：{{详情链接}}」、这里又换成「详情：<url>」。万一模型自己写重了（「详情：详情：」）也收成一个。
const DOUBLE_LABEL_RE = /(详情|细节|材料|详细见|完整内容)([：:]\s*)\1[：:]\s*/g
export const fillDocSlot = (text, url) => String(text || '').replace(DOC_LINK_SLOT, url).replace(DOUBLE_LABEL_RE, '$1$2')
// 写好的话（执行器的 say、前台的 say，出口原样发）带细节文档：写了占位就换成链接；没写就把链接单独放在末行（不加「详细见：」这类标签）；
// 没有链接（文档没建成）就把占位去掉。纯结构操作，不改一个字。
export const placeDocLink = (text, url) => {
  const body = String(text || '')
  if (body.includes(DOC_LINK_SLOT)) return url ? fillDocSlot(body, url) : body.replace(DOC_LINK_SLOT, '').replace(/[ \t]*[：:]?[ \t]*$/gm, '').trim()
  return url && body ? `${body}\n${url}` : body
}

// 开头那段「你是谁、对谁说」：群里是替 aven 说话（学他的口吻）；私信负责人是对 aven 本人说（他是读的人，称「你」）；
// 分身从他的账号发的（asPrincipal，aven 11-28）：就是 aven 本人在说，第一人称，不留「等 aven 安排」这种第三人称。只在这种消息上换，别的场景逐字不变。
const AS_PRINCIPAL_ROLE = '这句话会从 aven 本人的飞书账号发出去（他的数字分身替他发），你就是 aven（【回话规则】第 6 条）：下面「要说的事」是系统按模板拼出来的草稿，事实都对，但读起来像机器。请按他平时真实的说话方式，结合上下文，把它重写成他会发的那句话，不留「等 aven 安排」这种第三人称。'
const roleOf = (situation, asPrincipal = false) => (asPrincipal && situation !== 'principal' ? AS_PRINCIPAL_ROLE : situation === 'principal'
  ? '你是 Aven.bot——aven（Acme Web 前端）的机器人助手，这条是私信给 aven 本人的。下面「要说的事」是系统按模板拼出来的草稿，事实都对，但读起来像机器。请用 aven 自己平时说话的那种口气（短、口语、先说结论），结合上下文，把它重写成一条他一眼就看懂的私信。称呼他「你」；群里别人说的话、别人要做的事照实说是谁。'
  : '你是 Aven.bot——aven（Acme Web 前端）的机器人，替他在飞书里说话，口吻学他本人。下面「要说的事」是系统按模板拼出来的草稿，事实都对，但读起来像机器。请按 aven 平时真实的说话方式，结合上下文，把它重写成他会发的那句话。你不是 aven 本人：草稿里留给 aven 定的事（「等 aven 安排」）保持第三人称。')
// 第 5 条：链接占位怎么写。long = 草稿太长要拆大纲 + 新写一份详情文档；docLink = 已经有一份细节文档（执行时建好的）要带上。
const docRuleOf = ({ long, docLink }) => {
  const slot = `占位 ${DOC_LINK_SLOT} 系统会换成链接本身（不带任何前缀），所以它前面的说法你自己写、写一次（如「细节在这：${DOC_LINK_SLOT}」「我把细节放文档里了 ${DOC_LINK_SLOT}」），别写成「详情：详情」；占位只出现一次。`
  if (long) return `5. 草稿很长：群里只写两三行大纲（结论 + 要谁做什么），末行带上 ${DOC_LINK_SLOT}（详情文档链接）；${slot}另外把全部细节写成一份给人看的详情文档 doc（markdown，先一句结论，再按事情分段说清，说人话，接口请求 / 返回这类证据原样保留）。`
  if (docLink) return `5. 这条有一份已经建好的细节文档，在合适的位置（一般是末尾）带上 ${DOC_LINK_SLOT}；${slot}不用另写详情文档，doc 填 null。`
  return '5. 不需要详情文档，doc 填 null；不要写链接占位。'
}

// feedback：上一版没过的原因（写出来还带套话，lib/lark-chase-say rewriteClean），带上让模型按上下文重写；没有就不出这段。
// rule：回话规则块（lark-outbound §6 核心原文，voiceRewrite 现读后传进来）。
export const buildVoicePrompt = ({ rule = '', guide, examples = [], context = '', draft, situation = 'reply', long = false, docLink = false, asPrincipal = false, feedback = null }) => `${roleOf(situation, asPrincipal)}
${rule ? `\n${rule}\n` : ''}
【aven 的说话方式（从他入职以来的飞书消息归纳）】
${ownVoiceOf(guide || '').slice(0, GUIDE_MAX)}

【aven 在相似场景里真实说过的话（上文 → 他的回复）】
${examples.map((example, i) => `${i + 1}. ${example.ctx ? `上文：${String(example.ctx).slice(0, 300)}\n   ` : ''}aven：${String(example.reply).slice(0, 300)}`).join('\n') || '（无）'}

【这条消息的上下文（群 / 话题里前面在聊什么、谁在跟谁说话）】
${String(context || '').slice(0, CONTEXT_MAX) || '（无）'}

【要说的事（草稿）】
${String(draft || '').slice(0, DRAFT_MAX)}

【这次是哪种话】
${SITUATION_HINT[situation] || SITUATION_HINT.reply}
${feedback ? `\n【上一版的问题，这次要改掉】\n${String(feedback).slice(0, 600)}\n` : ''}
要求：
1. 先读懂上下文：对方说了什么、现在实际是什么状况，再决定说什么；照【回话规则】写，不套「已…」「需要你们帮忙：」这类模板句，${situation === 'principal' ? '分支名、任务 id、群名照留（他要靠它们找东西），文件数、内部状态名、失败指纹这类可以省' : situation === 'report' ? '不写分支名、文件数、内部状态名；提交号、版本号只在确有必要时写' : '内部过程不写（【回话规则】第 3 条）'}。
1c. 草稿里要人回的口令（回「…」里的那句，如「继续任务 <id> 做」「取消任务 <id>」「就这样回」）连同「」一字不改原样保留，任务 id 一个都不能少——bot 靠这几个字认回复。
2. 只换说法不换事实：不编草稿里没有的事，不承诺草稿里没说会做的事；对方要做的事、还卡着的点不能丢（回话里的测试过程细节可以省，见下面「这次是哪种话」）。
3. 草稿里的 @ 标签（<at user_id="…">名字</at>）原样保留，不新增 @；位置照 aven 的习惯：要对方回答 / 点名回应放开头，请人做事 / 知会放句尾。草稿里的每个链接都原样保留（一个都不能少）。
4. 像 aven 本人在飞书里打字：短句、口语、先说结论；不补草稿里没有的客套尾巴（「多谢~」「群里说一声哈」）和下一步承诺，只有真在请对方做事时才用一次「麻烦…」；不把碎句理顺成工整长句；表情最多一个。
${docRuleOf({ long, docLink })}
${situation === 'chase' ? `6. 先看上下文里被催的人是不是已经回应过这件事（哪怕是在别的话题里、话没直接点到这件事）：说了什么时候弄、在弄、在等别人；或者从他的话能看出这件事眼下不会有进展（比如要等的那一步他说了明天才做、这件事又正卡在那一步上）——这些都算回应过，这次不催，text 填空串、skip 填一句理由（谁在哪说了什么、为什么现在催没用）；完全看不出他接过这件事，skip 填 null。
只输出 JSON：{"text": "要发的消息", "doc": null, "skip": null}` : `只输出 JSON：{"text": "要发的消息", "doc": ${long ? '"详情文档 markdown"' : 'null'}}`}`

// 校验：@ 标签与链接一个不少、不多出 @；要人回的口令和任务 id 原样都在；有大纲占位就要有 doc；
// 要带链接（long / docLink）的占位恰好一个，不带的不许有；长度不超过上限。不过返回原因（调用方用草稿）。
export const checkVoiced = ({ draft, text, doc = null, long = false, docLink = false, max = 600 }) => {
  const out = String(text || '').trim()
  if (!out) return '空'
  if (tagsOf(out).join('|') !== tagsOf(draft).join('|')) return '@ 对不上'
  const outUrls = new Set(urlsOf(out))
  const missing = urlsOf(draft).filter((url) => !outUrls.has(url))
  if (missing.length && !(long && doc && missing.every((url) => String(doc).includes(url)))) return `链接丢了：${missing[0]}`
  const lostCommand = commandsOf(draft).find((command) => !out.includes(command))
  if (lostCommand) return `口令改了 / 丢了：${lostCommand}`
  const lostId = taskIdsOf(draft).find((id) => !out.includes(id))
  if (lostId) return `任务 id 丢了：${lostId}`
  const slots = slotCount(out)
  if (long && !slots) return '草稿很长，没留详情链接的位置（细节会丢）'
  if (long && !String(doc || '').trim()) return '有详情占位却没写详情文档'
  if (docLink && !long && !slots) return '有细节文档，没留链接的位置'
  if (!long && !docLink && slots) return '短消息不该有详情占位'
  if (slots > 1) return `详情占位写了 ${slots} 次`
  if (out.replace(DOC_LINK_SLOT, '').length > max) return `太长（${out.length} 字）`
  return null
}

const defaultCallModel = async (args) => {
  if (process.env.NODE_TEST_CONTEXT) throw new Error('test')
  const { callClaudeJson } = await import('./lark-twin-shadow.mjs')
  return callClaudeJson(args)
}

// 「发之前再看一眼」（原 freshThreadLines：出口改写前现拉一次话题，起 lark-cli 子进程）11-24 删了：发前核这一串只在出口 preSendCheck 一处
// （lib/lark-group-exit，读本机镜像，有新消息就交回去重判），执行器交结果前续原会话核一遍（lib/lark-late-messages）。

// 重写一条。返回 { ok, text, doc, reason, ms }（催办读成「对方已回应过」时是 { ok: true, skip, text: null }）：ok=false 时调用方原样发草稿（改写失败、超时、没过校验都回落草稿，不会因为它发不出去）。config.voice = { enabled, model, effort, timeoutMs }。
// docLink：这条要带一份已建好的细节文档（出口把占位换成它的链接）。
export const voiceRewrite = async ({ draft, context = '', situation = 'reply', long = false, docLink = false, asPrincipal = false, feedback = null, config = {}, deps = {} }) => {
  const started = Date.now()
  const voice = config.voice || {}
  if (voice.enabled === false) return { ok: false, reason: '关着（voice.enabled=false）', ms: 0 }
  const guide = (deps.guide || loadVoiceGuide)()
  if (!guide) return { ok: false, reason: '没有说话方式文件', ms: 0 }
  // 回话规则抽不到 = 规则缺失：这一遍不改写（调用方照常回落草稿，代码拼的事实不受影响），不拿旧口径顶。
  let rule
  try {
    rule = deps.rule ?? replyRulesBlock()
  } catch (error) {
    return { ok: false, reason: String(error?.message || error), ms: 0 }
  }
  const examples = pickExamples({ examples: (deps.examples || loadVoiceExamples)(), query: `${context}\n${draft}`, situation, k: voice.examples || 14 })
  const prompt = buildVoicePrompt({ rule, guide, examples, context, draft, situation, long, docLink, asPrincipal, feedback })
  // 模型偶尔先「想出声」不给 JSON（claude 退出 0 却读不出结果）：再要一次。
  const ask = async () => {
    const call = () => (deps.callModel || defaultCallModel)({ prompt, model: voice.model || 'claude-opus-5-5', effort: voice.effort || 'low', timeoutMs: voice.timeoutMs || 120_000 })
    try {
      return await call()
    } catch (error) {
      if (process.env.NODE_TEST_CONTEXT && !deps.callModel) throw error
      return call()
    }
  }
  try {
    const { json } = await ask()
    // 催办（situation=chase）读上下文判断对方已经回应过：不写句子，返回理由（lib/lark-chase-say composeChase → 这轮不催，aven 12-07）。
    const skip = situation === 'chase' && typeof json?.skip === 'string' && json.skip.trim() ? json.skip.trim().slice(0, 200) : null
    if (skip) return { ok: true, skip, text: null, doc: null, reason: null, ms: Date.now() - started }
    const text = restoreTags(String(json?.text || '').trim(), draft)
    const doc = typeof json?.doc === 'string' && json.doc.trim() ? json.doc.trim() : null
    const bad = checkVoiced({ draft, text, doc, long, docLink })
    if (bad) return { ok: false, reason: `改写没过校验：${bad}`, ms: Date.now() - started }
    return { ok: true, text, doc, reason: null, ms: Date.now() - started }
  } catch (error) {
    return { ok: false, reason: `改写失败：${String(error?.message || error).slice(0, 160)}`, ms: Date.now() - started }
  }
}
