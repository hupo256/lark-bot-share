/**
 * 分身旁观的对分（从 lark-twin-shadow 拆出，12-10 体量预算）：机器人在群里的话标来源、对得上的纠错 / 提交、按配置让模型打分。
 * 判断、提醒和什么时候对分在 lib/lark-twin-shadow.mjs。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { callClaudeJson } from './lark-claude-json.mjs'
import { carriesTwinTag } from './lark-outbound-routes.mjs'
import { SENT_LOOKBACK_MS } from './lark-outbox.mjs'
import { consumerRoot } from './lark-paths.mjs'
import { TWIN_WHO } from './lark-twin-context.mjs'
import { BOT_ORIGIN_TEXT, buildFactsPrompt, buildGradePrompt } from './lark-twin-prompts.mjs'
import { deriveGrade, isUnsure, majorityFields, splitFields } from './lark-twin-shadow-state.mjs'

/**
 * 机器人在群里的一句话是谁让发的（只看结构，aven 11-23）：发件簿里这条消息 → 它属于哪张单（单的 id = 来源消息的 id）/ 回的是哪条（anchor）。
 *   principal：那张单的来源消息、或它回的那条，是 aven 自己说的（他在群里 @ 机器人的话记在观察账 said；私信机器人的话当场拉）——按他的交代发的；
 *              或任务库里那张单标着是他交办的（别人的单、他后来补了指示并进去的也算）。words = 对上的那句原话（对不上具体哪句为 null）。
 *   twin：那张单是分身代答送进去的（旁观账里这条消息有 takeover）。
 *   bot：发件簿里有、以上都不是——机器人自己接的（消息同时 @ 了它）。
 *   session：发件簿里没有这条，而它还在发件簿的保留期内——机器人进程发消息只有一个出口、发出去必记发件簿（lib/lark-group-exit，单测保证），
 *            所以不是机器人进程发的，是 aven 在工作会话里让 Claude 用机器人身份发的（lark-cli --as bot）。算他本人的回应，那句话本身就是他的做法。
 *            11-23 核过近 7 天 64 条 @ 之后机器人身份的 146 句：81 句在发件簿；不在的 65 句全在保留期内，63 句在会话记录里找得到当时的发送结果，
 *            另 2 句是 11-17 / 11-18 机器人进程发的（催补料、更正）——那时出口还没收口（11-19 的 223b3de 之前），有不记发件簿的直发。
 *   null：发件簿里没有、而且已经过了保留期（发件簿清掉了），来源没记。线上对分满 24 小时就做，机器人的话最多一天前，不会落到这一种；
 *         只有对分被耽搁了 6 天以上、或重对更早的历史才会。
 */
// 发件簿留 7 天（lib/lark-outbox）；消息时刻可能只到分钟，留一小时余量。
export const OUTBOX_KEPT_MS = SENT_LOOKBACK_MS - 3_600_000

export const botLineOrigin = ({ line, entries = [], principalWords = new Map(), takeoverIds = new Set(), taskOf = () => null, now = Date.now(), keptMs = OUTBOX_KEPT_MS }) => {
  const entry = entries.find((item) => item.messageId && item.messageId === line?.id)
  if (!entry) return { origin: Number.isFinite(line?.atMs) && now - line.atMs < keptMs ? 'session' : null, words: null, by: null }
  const by = [entry.taskId, entry.anchor].filter(Boolean).find((id) => principalWords.has(id)) || null
  if (by) return { origin: 'principal', words: principalWords.get(by), by }
  if (entry.taskId && takeoverIds.has(entry.taskId)) return { origin: 'twin', words: null, by: null }
  if (entry.taskId && taskOf(entry.taskId)?.fromPrincipal === true) return { origin: 'principal', words: null, by: null }
  return { origin: 'bot', words: null, by: null }
}

// 对分用的两块：after 里机器人的话标上来源；aven 对机器人说的话（群里 @ 它的 + 私信它的），对上了的那句后面注明机器人据此发了哪条。
export const labelBotLines = ({ after = [], principal = null, entries = [], principalWords = new Map(), takeoverIds = new Set(), taskOf = () => null, now = Date.now() }) => {
  const used = new Map()
  const lines = after.map((line) => {
    // 分身用他的账号代发的（aven 11-28）：发送人是他，但不是他本人说的——发件簿里记着 as=user，或结尾是我们的标记。放行的草稿是他看过点头的，算他的回应；
    // 自动道发的算分身代答（他没交代），不拿它当他的做法。
    if (line.senderId && line.senderId === principal) {
      const entry = entries.find((item) => item.messageId && item.messageId === line.id && item.as === 'user')
      if (!entry && !carriesTwinTag(line.text) && line.who !== TWIN_WHO) return line
      const released = entry?.phase === 'twin_release'
      return { ...line, origin: released ? 'principal' : 'twin', who: `aven 的分身（用他的账号代发）〔${released ? '这条是 aven 看过草稿后点头发的，算他本人的回应' : BOT_ORIGIN_TEXT.twin}〕` }
    }
    if (!line.own || line.who === 'aven' || !line.senderId) return line
    const { origin, words, by } = botLineOrigin({ line, entries, principalWords, takeoverIds, taskOf, now })
    if (by && !used.has(by)) used.set(by, line)
    const tag = origin ? BOT_ORIGIN_TEXT[origin] : '来源没记'
    return { ...line, origin, who: `${line.who}〔${tag}${words ? `：「${String(words).replace(/\s+/g, ' ').trim().slice(0, 120)}」` : ''}〕` }
  })
  return { lines, used }
}

export const orderLines = ({ said = [], botDm = [], used = new Map() }) => [
  ...said.map((item) => ({ ...item, where: '群里 @ 机器人' })),
  ...botDm.map((item) => ({ ...item, where: '私信机器人' })),
].sort((a, b) => (a.atMs || 0) - (b.atMs || 0)).map((item) => {
  const hit = used.get(item.id)
  return `${String(item.at || '').slice(5, 16)} aven（${item.where}）: ${String(item.text || '').replace(/\s+/g, ' ').trim().slice(0, 300)}${hit ? ` → 机器人据此在群里发了 ${String(hit.at || '').slice(5, 16)} 那条` : ''}`
})

// 对得上这条的纠错（纠错台账：私信「纠错」/ 会话里 lark-twin-correct 记的）：纠错点名的消息 id / 链接 / 任务 id 里带着这条 @、或机器人回应它的那几条消息、那几张单。测试纠错不算。
export const correctionsFor = ({ record, corrections = [], botLineIds = [], taskIds = [] }) => {
  const targets = [record?.messageId, ...botLineIds, ...taskIds].filter(Boolean).map(String)
  return corrections.filter((item) => item?.status !== 'test').filter((item) => {
    const refs = [item.task?.id, ...(item.messageIds || []), ...(item.links || [])].filter(Boolean).map(String)
    return refs.some((ref) => targets.some((target) => ref.includes(target)))
  }).map((item) => `${String(item.at || '').slice(5, 16)} aven 纠正: ${String(item.body || item.text || '').replace(/\s+/g, ' ').trim().slice(0, 400)}`)
}

// aven 在 [startMs, endMs) 里提交说明带这些需求号的提交（业务主仓所有分支，含合并到环境分支）；没有需求号 / git 失败返回 []。
const runGit = promisify(execFile)

export const fetchCommitLines = async ({ requirements = [], startMs, endMs, author = 'aven', repo = consumerRoot, git = runGit }) => {
  if (!requirements.length) return []
  try {
    const { stdout } = await git('git', ['-C', repo, 'log', '--all', `--author=${author}`, '-i', `--since=${new Date(startMs).toISOString()}`, `--until=${new Date(endMs).toISOString()}`, '--format=%ad|%s', '--date=iso-strict'], { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 })
    return String(stdout).split('\n').filter((line) => requirements.some((id) => line.toUpperCase().includes(id)))
      .slice(0, 12)
      .map((line) => {
        const at = line.indexOf('|')
        return `${line.slice(5, 16)} ${line.slice(at + 1, at + 161)}`
      })
  } catch {
    return []
  }
}

/**
 * 对分怎么跑（aven 11-23：单次整体打分重跑一遍近一半条目有字段变，成熟门槛量不准；量法和各配置的数见 scripts/lark-twin-grade-stability.mjs）。
 *   mode：facts = 模型只标事实（他怎么回应的、处理方式、是不是只能本人答），一致不一致由代码按固定对照表算（lib/lark-twin-shadow-state deriveGrade）；
 *         holistic = 原来的整体打分（模型自己判一致不一致）。
 *   votes：同一份提示跑几次、逐字段取多数（1 / 3）。
 *   unsure：跑了几次、决定分数的三项票不齐的，标成拿不准、不计分（votes = 1 时没有这回事）。
 * 11-23 实测（64 条、材料冻结、同一份提示反复跑，两遍之间「决定分数的三项至少一项不同」的条目占比）：
 *   整体打分单次（原来的做法）10% 上下；只标事实单次 9%；只标事实三次取多数 4.7%（直接量），再把票不齐的单列后，两边都算分的条目里 0 条翻。
 * 默认 = 只标事实 + sonnet 三次取多数 + 票不齐算拿不准。运行配置可切回原来的：twin.gradeMode='holistic'、twin.gradeVotes=1；
 * 另有 twin.gradeModel / twin.gradeEffort / twin.gradeUnsure=false。
 */
export const GRADE_DEFAULTS = Object.freeze({ mode: 'facts', votes: 3, model: 'claude-sonnet-5-5', unsure: true })

export const gradeConfigOf = (twin = {}) => ({
  mode: ['facts', 'holistic'].includes(twin?.gradeMode) ? twin.gradeMode : GRADE_DEFAULTS.mode,
  votes: [1, 3].includes(Number(twin?.gradeVotes)) ? Number(twin.gradeVotes) : GRADE_DEFAULTS.votes,
  model: twin?.gradeModel || GRADE_DEFAULTS.model,
  effort: twin?.gradeEffort || null,
  unsure: twin?.gradeUnsure !== false,
})

// 一条按配置对分：同一份提示跑 votes 次，逐字段取多数；facts 再由代码推出一致不一致。有一次成功就算数，全失败抛最后那个错。
// 先跑一次、其余的等它回来再并行：提示逐字相同，后面几次读得到提示缓存（实测三次的花费约是单次的 1.5 倍，不是 3 倍）。
// 几次的结果在决定分数的三项上不齐：grade.unsure = true（算分时单列「拿不准」，不进分母）。
// 返回 { grade, usd, via: { mode, votes, got, split } }——got = 成功了几次，split = 票不齐的字段。
export const gradeByConfig = async ({ material, grade: gradeConfig = GRADE_DEFAULTS, callModel = callClaudeJson }) => {
  const { mode, votes, model, effort, unsure: flagUnsure } = { ...GRADE_DEFAULTS, ...gradeConfig }
  const prompt = (mode === 'facts' ? buildFactsPrompt : buildGradePrompt)(material)
  const call = () => callModel({ prompt, model, ...(effort ? { effort } : {}) })
  const first = await Promise.allSettled([call()])
  const settled = [...first, ...(await Promise.allSettled(Array.from({ length: votes - 1 }, call)))]
  const done = settled.filter((item) => item.status === 'fulfilled' && item.value?.json && typeof item.value.json === 'object').map((item) => item.value)
  if (!done.length) throw settled.find((item) => item.status === 'rejected')?.reason || new Error('对分结果不是 JSON')
  const raws = done.map((item) => item.json)
  const toGrade = (raw) => (mode === 'facts' ? deriveGrade({ verdict: material.verdict || {}, facts: raw }) : raw)
  const split = splitFields(raws)
  const unsure = flagUnsure !== false && raws.length > 1 && isUnsure(raws.map(toGrade))
  return {
    grade: { ...toGrade(majorityFields(raws)), ...(unsure ? { unsure: true } : {}) },
    usd: done.reduce((sum, item) => sum + (Number(item.usd) || 0), 0),
    // facts：几次标注的事实原样留着（不带 note）——以后算一致不一致的口径再变，拿它重算，不用重跑模型。
    via: { mode, votes, got: done.length, ...(split.length ? { split } : {}), ...(mode === 'facts' ? { facts: raws.map(({ note: _note, ...rest }) => rest) } : {}) },
  }
}
