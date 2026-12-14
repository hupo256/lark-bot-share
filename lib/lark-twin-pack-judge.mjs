/**
 * 分身群消息「资料包」的分析（aven 12-04，docs/plan/plan-twin-pack-2026-12-04.md 2.2）：一个包续同一个 claude 会话，
 * 规则 + aven 的说明在系统层（各包共用缓存），开包第一次喂之前的上下文 + 包里已有的消息；之后每次只发新增的部分（新来的、撤回 / 改过的、分身做过的事），
 * 续不上 / 换了模型 / 续满 maxTurns / 上下文太长就开新会话重建（规则 + 包里全部原始消息 + 上次的 state）。
 * 只管提示、输出校验、这一趟怎么跑；包的读写和渲染在 lib/lark-twin-pack（这里只收渲染好的文字，不 import 它），出手在 lib/lark-twin-takeover。
 * 挑 action / 表情 / draft 的通用规则和逐条判是同一份（lib/lark-twin-prompts JUDGE_RULES_TEXT），谁接 / 做不做 / 什么时候做照判断标准原文（twinStandardBlock，aven 12-08 一份标准）；
 * 每条 decision 的收口也复用 normalizeVerdict（带工作单字段）。
 */
import { callClaudeSession } from './lark-claude-json.mjs'
import { JUDGE_RULES_TEXT, WORK_ORDER_JSON, normalizeVerdict, twinStandardBlock, waitFieldsOf } from './lark-twin-prompts.mjs'

const TOPIC_AVEN = new Set(['none', 'asked', 'waiting_him', 'done'])
const DECISION_ACTIONS = new Set(['reply', 'ack', 'act', 'escalate'])

// 三种提示末尾同一份输出格式。
const PACK_OUTPUT_TEXT = `只输出一个 JSON，不要别的字：
{"state":{"topics":[{"about":"在聊什么","between":["谁","和谁"],"aven":"none|asked|waiting_him|done"}],"openToAven":["还在等 aven 回应的那几条的编号"],"owed":["分身许过、还没给的下文，一句一件"],"note":"一两句：现在在聊什么、跟 aven 有没有关系"},"decisions":[{"target":"m12","category":"…","action":"reply|ack|act|escalate","handling":"…","draft":"…","emoji":"ack 时填表情，否则空","reason":"一句话说依据",${WORK_ORDER_JSON}}],"joins":[{"target":"m15","into":"m12"}],"waits":[{"target":"m9","attachTo":["在等单 id"],"waitReply":"done|progress|other","waitEta":""}]}
- state 是你自己记的进度：下一次接着用，会话丢了时也靠它重建，写到现在为止的全貌。topics 的 aven：none = 跟他无关，asked = 有人问他 / 找他，waiting_him = 在等他答或等他做，done = 他或分身已经回过 / 做过。owed：分身（或 aven）在这里许过、还没兑现的下文（「我看下」「改好在这里说」之后还没给结论的），给了就去掉；没有就 []。
- decisions 多数时候是 []：只给这次要出手、还没处理过的；不用管的不写进来（没有 silent）。
- joins：冲着 aven 的一条和另一条（已经出过手、还在等下文的，或这次 decisions 里的）问的是同一件事、不另回，等那条的答复一起答：写 {"target":"这条","into":"那条"}，这条不写进 decisions。那条答的时候会在行首一并 @ 这条的人。没有就 []。
- waits：只在给了【可能接的在等单】时填（aven 许了下文、在等别人的事）：包里哪条在说其中某张单等的那件事（不管这条要不要出手），target 填那条，attachTo 填单的 id，waitReply / waitEta 照判断规则里在等单那条；没有就 []。`

const READ_RULES = `怎么读这个包：
- 每行开头的 m12 这类是这条消息的编号，decisions 的 target、openToAven 都填编号。aven 本人说的、分身用他账号发的、机器人说的，行里都标出来了：分身说的不是 aven 本人表的态。
- 先通读一遍，认清谁在跟谁说：看每条回的是谁、点了谁、接的是谁的话、说的是哪件事。
- 谁接、算不算已经回过照判断标准 §1：没冲着 aven 的不出手、不贴表情；aven 本人或分身已经回过 / 做过的那件事（看包里他们说的话和「分身已经做过的事」）不再出手。
- 下面通用规则是逐条判时写的，里面的「这条」就是你要出手的那条（target）。`

const orNone = (text, none = '（没有）') => (String(text || '').trim() ? String(text).trim() : none)

// 不变的部分（身份、aven 的说明、判断标准、读法、通用规则、输出格式）放系统层：各群各包逐字相同，一小时内别的包读过就命中缓存。
// 12-10 量过：第一次读 $0.087、之后每次 $0.024，第一次的钱几乎都花在重新写这一段上。会变的（群、消息、进度）只放 user，别往这里加。
export const buildPackSystemPrompt = ({ persona = '', standard } = {}) => `你是 aven 的数字分身，现在只做判断，不真的回复。会给你一个群的「资料包」：有人在这个群 @ 了 aven，从那之前一段到现在，群里所有人说的话都收在里面（不只是冲着他说的）。判断这里面哪些是 aven 本人看到会接的、他会怎么做。

【aven 的说明】
${orNone(persona)}

${twinStandardBlock({ scene: 'group', standard })}

${READ_RULES}

判断规则（挑 action / 表情 / draft 时照这些）：
${JUDGE_RULES_TEXT}

${PACK_OUTPUT_TEXT}`

// subjectText：包里各条的事项键候选 + 可能接的在等单（lib/lark-twin-pack-run packSubjectsOf 渲染好的），没有就空。
const packPrompt = ({ chatName, external = false, beforeText = '', packText = '', actionsText = '', closesAtText = '', stateJson = null, priorText = '', subjectText = '', openedText = '' }) => `【群】${chatName || '?'}${external ? '（外部群：回话由 aven 复制过去发，draft 里不用提）' : ''}${closesAtText ? `\n【这个包收到】${closesAtText}` : ''}${openedText ? `\n【这个包怎么开的】${openedText}` : ''}

【有人 @ aven 之前群里的消息（旧 → 新，只作上下文）】
${orNone(beforeText)}

【有人 @ aven 之后到现在的消息（旧 → 新）】
${orNone(packText)}

【分身已经做过的事】
${orNone(actionsText, '（还没做过）')}
${subjectText ? `\n${subjectText}\n` : ''}${priorText ? `\n【这段讨论上一次的进度（之前的资料包里你自己记的；包换了，接着它读：那时还在等 aven 的、分身欠的下文，这次看有没有了结）】\n${priorText}\n` : ''}${stateJson ? `\n【上次的进度（之前读这个包时你自己记的 state；会话断了，从这里接着读）】\n${typeof stateJson === 'string' ? stateJson : JSON.stringify(stateJson)}\n` : ''}
照系统说明里的读法、判断规则和输出格式判断，只输出那一个 JSON。`

// 开包后第一次分析：起新会话。文字都由调用方渲染好（每行带编号、aven / 分身 / 机器人标好），这里只拼。
// openedText：这个包不是 @ 他开的（没点名的追问 / 回在分身那条下，lib/lark-twin-pack-run packOpenedText）时照实说一句，没有就空。
// priorText：开包那条所在的讨论上一次的进度（lib/lark-discussion renderPriorDiscussion），没有就空。
export const buildPackFirstPrompt = ({ stateJson, ...first }) => packPrompt(first)

// 续不上会话时重建：同第一次，加上上次的 state。packText 是包里全部消息，actionsText 是做过的全部事。
export const buildPackRebuildPrompt = ({ stateJson, ...first }) => packPrompt({ ...first, stateJson })

// 续会话：只发新增的部分，规则和材料都在会话里。
export const buildPackDeltaPrompt = ({ deltaText = '', recalledText = '', actionsText = '', closesAtText = '', subjectText = '' }) => `资料包有新进展。
【新来的消息（旧 → 新）】
${orNone(deltaText)}
${String(recalledText || '').trim() ? `\n【撤回 / 改过的】\n${String(recalledText).trim()}\n` : ''}
【上次之后分身做过的事】
${orNone(actionsText)}${closesAtText ? `\n【这个包收到】${closesAtText}` : ''}${subjectText ? `\n\n${subjectText}（以这次为准）` : ''}

连同之前的全部内容重新判断，读法和规则同上：state 写到现在为止的进度；decisions 只给还没处理过的（aven 或分身已经回过 / 做过的不再给，新消息里 aven 自己回了的就把那件事收掉）。

${PACK_OUTPUT_TEXT}`

const cleanText = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '')

// 输出收口：不是对象、state 和 decisions 都没有 → null（joins 只跟在有 state / decisions 的输出上）。target 不在包里的、silent / 不认识的 action 丢掉；
// 每条 decision 走 normalizeVerdict（表情只在 ack 上、按表情菜单校验），同一条只留第一个。
// subjectCandidates：包里的事项键候选（owes.waitFor.subjects 只留候选里的）；waitIds：给模型看过的在等单（waits 的 attachTo 只留这几张，aven 12-09）。
export const parsePackVerdict = (json, { refs = [], subjectCandidates = null, waitIds = null } = {}) => {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null
  const rawState = json.state && typeof json.state === 'object' && !Array.isArray(json.state) ? json.state : null
  if (!rawState && !Array.isArray(json.decisions)) return null
  const known = refs instanceof Set ? refs : new Set(refs)
  const topics = (Array.isArray(rawState?.topics) ? rawState.topics : [])
    .filter((topic) => topic && typeof topic === 'object')
    .slice(0, 20)
    .map((topic) => ({
      about: cleanText(topic.about, 120),
      between: (Array.isArray(topic.between) ? topic.between : []).map((name) => cleanText(name, 40)).filter(Boolean).slice(0, 10),
      aven: TOPIC_AVEN.has(topic.aven) ? topic.aven : 'none',
    }))
  const openToAven = [...new Set((Array.isArray(rawState?.openToAven) ? rawState.openToAven : []).filter((ref) => known.has(ref)))]
  const seen = new Set()
  const decisions = []
  for (const raw of Array.isArray(json.decisions) ? json.decisions : []) {
    if (!raw || typeof raw !== 'object' || !known.has(raw.target) || !DECISION_ACTIONS.has(raw.action) || seen.has(raw.target)) continue
    // 在等单不在 decision 上收（没给 waitIds，attachTo 等一律不带），按条在 waits 里收。
    const verdict = normalizeVerdict(raw, { subjectCandidates })
    seen.add(raw.target)
    decisions.push({ target: raw.target, ...verdict })
  }
  // 并进别条一起答的（joins）：两头都在包里、不是同一条、目标没出手（出了手就不是并进去）；同一条只并一次。
  const joins = []
  const joined = new Set()
  for (const raw of Array.isArray(json.joins) ? json.joins : []) {
    if (!raw || typeof raw !== 'object' || !known.has(raw.target) || !known.has(raw.into) || raw.target === raw.into || seen.has(raw.target) || joined.has(raw.target)) continue
    joined.add(raw.target)
    joins.push({ target: raw.target, into: raw.into })
  }
  // 接了在等单的（waits）：target 在包里、attachTo 只留给过的单；同一条只留第一个。
  const waits = []
  const heard = new Set()
  for (const raw of Array.isArray(json.waits) ? json.waits : []) {
    if (!raw || typeof raw !== 'object' || !known.has(raw.target) || heard.has(raw.target)) continue
    const fields = waitFieldsOf(raw, waitIds)
    if (!fields.attachTo) continue
    heard.add(raw.target)
    waits.push({ target: raw.target, ...fields })
  }
  const owed = (Array.isArray(rawState?.owed) ? rawState.owed : []).map((item) => cleanText(item, 160)).filter(Boolean).slice(0, 10)
  return { state: { topics, openToAven, owed, note: cleanText(rawState?.note, 300) }, decisions, joins, waits }
}

// 这一趟怎么跑（纯函数）：没有会话 → first（有上次的 state 就 rebuild）；换了模型、这个会话续满 maxTurns、上一趟上下文超过 maxContext → rebuild；否则 delta。
// turns 是当前这个会话里跑了几趟（重建后从 1 算），不是这个包一共几趟（那个看 usage 的长度）。
export const packTurnPlan = ({ analysis, model, maxTurns = 30, maxContext = 200_000 }) => {
  const current = analysis || {}
  if (!current.sessionId) return current.state ? 'rebuild' : 'first'
  if ((current.model || null) !== (model || null)) return 'rebuild'
  if ((current.turns || 0) >= maxTurns) return 'rebuild'
  const last = Array.isArray(current.usage) ? current.usage.at(-1) : null
  if (last && (last.input || 0) + (last.cacheRead || 0) + (last.cacheWrite || 0) >= maxContext) return 'rebuild'
  return 'delta'
}

// 跑一趟分析。prompts 是调用方按 packTurnPlan 可能用到的几种现拼好的 { first, delta, rebuild }（delta 续不上会改用 rebuild，所以 delta 时两份都要）。
// 续会话那趟报 resumeFailed：当场改成重建再跑一次。输出读不成要的 JSON 抛错（调用方记失败）。除注入的 call 外不碰外界。
export const runPackTurn = async ({ analysis, model, effort, cwd, prompts = {}, refs = [], subjectCandidates = null, waitIds = null, call = callClaudeSession, now = Date.now, maxTurns = 30, maxContext = 200_000 }) => {
  const current = analysis || {}
  const attempt = (kind) => {
    const prompt = prompts[kind]
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error(`资料包分析缺 ${kind} 提示`)
    return call({ prompt, model, effort, cwd, systemPrompt: prompts.system || null, resumeSessionId: kind === 'delta' ? current.sessionId : null })
  }
  let kind = packTurnPlan({ analysis: current, model, maxTurns, maxContext })
  let fallback = null
  let out
  try {
    out = await attempt(kind)
  } catch (error) {
    if (kind !== 'delta' || !error?.resumeFailed) throw error
    kind = 'rebuild'
    fallback = 'resume-failed'
    out = await attempt(kind)
  }
  const verdict = parsePackVerdict(out?.json, { refs, subjectCandidates, waitIds })
  if (!verdict) throw new Error(`资料包分析的输出不是要的 JSON（${kind}）`)
  const usage = out.usage || {}
  const usageList = Array.isArray(current.usage) ? current.usage : []
  // claude 报的是整段会话累计的：续会话减掉上一趟的累计才是这一趟的（12-10 前没减，记账多算了近两倍）。改之前开的包没有 usdTotal，那时记的 usd 就是累计。
  const usdTotal = out.usdTotal || 0
  const usdBefore = kind === 'delta' ? current.usdTotal ?? usageList.at(-1)?.usd ?? 0 : 0
  return {
    kind,
    verdict,
    analysis: {
      ...current,
      sessionId: out.sessionId || (kind === 'delta' ? current.sessionId : null),
      model: model || null,
      turns: kind === 'delta' ? (current.turns || 0) + 1 : 1,
      rebuilds: (current.rebuilds || 0) + (kind === 'rebuild' ? 1 : 0),
      state: verdict.state,
      usdTotal,
      usage: [...usageList, { turn: usageList.length + 1, at: now(), kind, input: usage.input || 0, cacheRead: usage.cacheRead || 0, cacheWrite: usage.cacheWrite || 0, output: usage.output || 0, usd: Math.max(0, usdTotal - usdBefore), ms: out.ms || 0, ...(fallback ? { fallback } : {}) }],
    },
  }
}
