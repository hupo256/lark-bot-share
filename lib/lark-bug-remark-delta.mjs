/**
 * bug 表备注只写新的（aven 11-27 PR-02374 BUG-8443 / 8482：「备注有很多重复，这种写法很不 AI，不要无脑往下加。没有新的内容，直接不写；
 * 有新的内容 / 进展，就只加新的，不要重复」）。
 *
 * 原来 appendRemark 只拦「正文逐字相同」：模型每轮换个说法，同一个结论就又写一段（8443 oakley 两次把 Aven 加回负责RD，bot 两次重写
 * 同一个判定；8482 一下午三段更正接更正）。写表只有 writeBugRecord 一处，就在那里、写之前把「现有备注 + 这次要加的一段」交给模型
 * 比一次（同类只写一份：各处拼段落的代码不用各自判重）：
 *   · 没有新东西 → 不写（状态 / 负责RD 照常改）；
 *   · 有新东西 → 只写新的那部分，按 QA Paula 评论的写法：第一句就是结论 + 状态，带凭据，不复述前面写过的；
 *   · 这段把前面 bot 写的某段接上了（「已发 test」→「部署核对通过」）或推翻了（更正）→ 前面那段删掉，以这段为准（只删 bot 的段，人写的不动）。
 * 认不准、超时、没过校验 → 回落原来的追加（宁可多一段，不能丢一段）。单测进程（NODE_TEST_CONTEXT）不调模型。
 */

import { BOT_CONT_RE, BOT_HEAD_RE } from './lark-bug-flow.mjs'
import { appendRemark } from './lark-bug-remark.mjs'

const PREVIOUS_MAX = 8000

// 备注 → 段：「【…】」开头的一行起一段；bot 段只连着它的续行（1. 待定项、原因：/ 修复：），别的行各自成段（人写的，不能删）。
export const remarkSegments = (remark = '') => {
  const segments = []
  for (const line of String(remark || '').split('\n')) {
    if (!line.trim()) continue
    const last = segments.at(-1)
    if (last?.bot && !line.startsWith('【') && BOT_CONT_RE.test(line)) last.lines.push(line)
    else if (last && !last.bot && !line.startsWith('【')) last.lines.push(line)
    else segments.push({ bot: BOT_HEAD_RE.test(line), lines: [line] })
  }
  return segments.map((seg, index) => ({ ...seg, index: index + 1, text: seg.lines.join('\n') }))
}

// 模型写的新段整理成 bot 段的样子：头用代码给的（时间是写的那一刻），续行只留 1. / 原因：/ 修复：，其余并回上一行——
// 否则 bugRecordChangeOf 会把它们当人新加的行，再触发一轮。
export const normalizeEntry = ({ head, text }) => {
  const lines = String(text || '').trim().replace(/^【[^】]*】\s*/, '').split('\n').map((l) => l.trim()).filter(Boolean)
  if (!lines.length) return ''
  const out = [`${head}${lines[0]}`]
  for (const line of lines.slice(1)) {
    if (BOT_CONT_RE.test(line)) out.push(line)
    else out[out.length - 1] += ` ${line}`
  }
  return out.join('\n')
}

export const buildRemarkDeltaPrompt = ({ segments, entry }) => `你在维护飞书 bug 表里一条 bug 的「备注」列。备注是这单的进展记录，QA / 后端 / 产品都会看。bot（aven.bot）这次要往后加一段，你来决定：加不加、加哪些话、前面 bot 的哪几段可以删掉。

现有备注（按段编号；bot=true 是 bot 自己写的，false 是人写的）：
<<<REMARK
${segments.map((s) => `[#${s.index} bot=${s.bot}] ${s.text}`).join('\n').slice(-PREVIOUS_MAX)}
REMARK

这次要加的一段（草稿）：
<<<DRAFT
${entry}
DRAFT

规则（照 QA Paula 的写法）：
1. 只写现有备注里没有的新事实、新进展。结论、原因、待定的问题和前面一样，只是换了说法，或者只是有人改了负责RD / 状态而结论没变 → skip=true，不写。
2. 有新的就只写新的那部分，不复述前面写过的判定、原因、问题清单；要提前面的就说「见 11-26 07:11」。
3. 第一句就是结论（例如「不是前端问题，归后端」「前端已修，待推版」「test 复测通过」「待 Lena 定」）；状态、负责RD、涉及端口这次改了就在同一段写一句；带能核对的凭据（接口 / 字段 / 返回码 / 版本号 / 提交号 / 时间），草稿里没有的不编。
4. 不写内部流程：复现 spec / 骨架 / 门槛、worktree / 分支 / 合并冲突、改动超范围的文件、「请回跳过门槛」这类；不写这单自己的 bug 号；前缀不叠（「修复：已修：」写成「修复：」，「不是前端问题：这是后端的问题：」写成「不是前端问题，归后端：」）。
5. 这段是前面某段 bot 段的接续（「已发 test」后面的「部署核对通过」）或推翻了它（更正、前面判断有误）→ 把那几段的编号放进 drop，新段写合并后 / 更正后对的说法，不写「更正上一条」。只能 drop bot=true 的段。
6. 新段写成一行；待定问题才用「1. 」「2. 」分行；修好的单可以用「原因：」「修复：」两行。不要写开头的【时间 aven.bot】，代码会加。

只输出 JSON：{"skip": true/false, "text": "新段正文（skip 时为空串）", "drop": [要删的段编号]}`

const defaultCallModel = async (args) => {
  if (process.env.NODE_TEST_CONTEXT) throw new Error('test')
  const { callClaudeJson } = await import('./lark-twin-shadow.mjs')
  return callClaudeJson(args)
}

/**
 * 现有备注 + 要加的一段 → { remark: 写进去的整段备注, mode: 'skip' | 'delta' | 'append', reason }。
 * previousRemark 是表里原值；返回的 remark 和原来一样（trim 后）就表示不用写。config.bugRemark = { enabled, model, effort, timeoutMs }。
 */
export const remarkWithDelta = async ({ previousRemark = '', entry = '', config = {}, deps = {} }) => {
  const fallback = (reason) => ({ remark: appendRemark({ previousRemark, entry }), mode: 'append', reason })
  const draft = String(entry || '').trim()
  if (!draft) return { remark: appendRemark({ previousRemark, entry: '' }), mode: 'skip', reason: '没有要加的' }
  const base = appendRemark({ previousRemark, entry: '' })
  if (!base) return fallback('原来没有备注')
  const opts = config.bugRemark || {}
  if (opts.enabled === false) return fallback('关着（bugRemark.enabled=false）')
  const head = /^【[^】]*】/.exec(draft)?.[0] || ''
  if (!BOT_HEAD_RE.test(head)) return fallback('不是 bot 段')
  const segments = remarkSegments(base)
  try {
    const { json } = await (deps.callModel || defaultCallModel)({ prompt: buildRemarkDeltaPrompt({ segments, entry: draft }), model: opts.model || 'claude-opus-5-5', effort: opts.effort || 'low', timeoutMs: opts.timeoutMs || 120_000 })
    if (!json || typeof json !== 'object') return fallback('模型没给 JSON')
    const drop = new Set((Array.isArray(json.drop) ? json.drop : []).map(Number).filter((n) => segments.find((s) => s.index === n)?.bot))
    if (json.skip === true) return { remark: base, mode: 'skip', reason: '没有新内容' }
    const text = normalizeEntry({ head, text: json.text })
    if (!text) return fallback('模型给了空段却没说 skip')
    const kept = segments.filter((s) => !drop.has(s.index)).map((s) => s.text)
    return { remark: [...kept, text].join('\n'), mode: 'delta', reason: drop.size ? `删了 bot 段 #${[...drop].join('、#')}` : null }
  } catch (error) {
    return fallback(`比对失败：${String(error?.message || error).slice(0, 120)}`)
  }
}
