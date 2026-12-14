/**
 * 对话层出口文案（计划 §4.1，aven 2026-11-01）：代码拼的话都在这里（纯函数），不套卡片模板。
 * 11-21 起执行器的结论 / 回话 / 找人要东西 / 给负责人的那句由执行器按 aven 口吻直接写（结果的 say，出口原样发）；这里只剩
 * 约定格式（部署复测结论、扣下的草稿、口令类私信、日报汇总）、执行器没写 say 时给出口改写的事实草稿（factsDraft）、和不经执行器的知会。
 * @ 人写成 `@名字`（发送前由 lark-group-exit.renderMentions 换成 post-md 的 <at user_id="ou_x">名</at>）。
 * 纯函数、零 IO；每格的字符串在 __tests__/lark-human-text.test.mjs 逐字钉住。
 */

import { isOwnDmTask, isTwinDmTask } from './lark-outbound-routes.mjs'
import { isFoldedDeployCheck } from './lark-deploy-check-item.mjs'
import { renderReport } from './lark-report-render.mjs'
import { isParked } from './lark-task-status.mjs'
import { clipText } from './lark-verdict.mjs'

// ---- 基础件 ----

// post-md 的 @ 写法（dry-run 实测 markdown 被包成 post md 段）；没名字渲染成空名标签，Lark 侧照样能 @ 到。@ 标签只在这里拼（送审那句、出口补 @ 都用它）。
export const mentionTag = (openId, name = '') => `<at user_id="${openId}">${name || ''}</at>`
// 反过来：正文里的 @ 标签换回「@名字」（at='' 只留名字，进文档用），旧卡片写法 <at id=ou_x></at> 直接去掉。给人看 / 存档 / 进提示的样子都用它，不各写一份正则。
export const atTagsToNames = (text, { at = '@' } = {}) => String(text || '').replace(/<at user_id="[^"]*">([^<]*)<\/at>/g, `${at}$1`).replace(/<at id=[^>]*><\/at>\s*/g, '')
const AT_TAG_RE = /<at user_id="(ou_[^"]*)">([^<]*)<\/at>( ?)/g
// 本行在这个位置之前只有 @ 标签和空白（行首那串 @）。
const LEADING_TAGS_RE = /^(?:\s|<at user_id="[^"]*">[^<]*<\/at>)*$/
// 同一个人 @ 两次只留第一个（livesite 2026-10-15 真机：「@Seth @Seth Seth 回复复测」）：行首对着说的人 + 待跟进里的负责人是同一人时。
// 重复的那个在行首那串 @ 里就删掉；在句子中间的（「要后端（@Toby.c）给」）换成名字原文，不删——
// 11-17 PR-02418 要材料：行首已 @ Toby.c，条目里那个整个删掉，群里成了「要后端（）给」。
export const dedupeMentions = (text) => {
  const seen = new Set()
  return String(text || '').replace(AT_TAG_RE, (tag, openId, name, space, offset, whole) => {
    if (!seen.has(openId)) {
      seen.add(openId)
      return tag
    }
    const lineBefore = whole.slice(whole.lastIndexOf('\n', offset - 1) + 1, offset)
    return LEADING_TAGS_RE.test(lineBefore) || !name ? '' : `${name}${space}`
  })
}

// 文案里的 `@名字` 换成 post-md 的 at 标签；mentions 里有、正文里没点到名的（没名字 / 文案没写）补在行首。
// 正文开头就是在叫这个人（「Perry，test 的接口好了没」）：补 @ 时把开头这声称呼换成 @，不叠成「@Perry Perry，…」（aven 12-07）。
const leadingCall = (text, name) => {
  if (!name || !text.startsWith(name)) return null
  const rest = text.slice(name.length)
  const m = /^[，,：:]\s*|^\s+/.exec(rest)
  return m ? rest.slice(m[0].length) : null
}
export const renderMentions = (text, mentions = []) => {
  let out = String(text || '')
  const missing = []
  for (const m of mentions) {
    if (!m?.openId) continue
    const tag = mentionTag(m.openId, m.name)
    if (m.name && out.includes(`@${m.name}`)) out = out.split(`@${m.name}`).join(tag)
    else if (!out.includes(`user_id="${m.openId}"`)) missing.push({ tag, name: m.name })
  }
  const lead = missing.findIndex((item) => leadingCall(out, item.name) != null)
  if (lead >= 0) out = leadingCall(out, missing[lead].name)
  return missing.length ? `${missing.map((item) => item.tag).join(' ')} ${out}` : out
}

export const trimPunct = (text) => String(text || '').trim().replace(/[。.！!；;，,\s]+$/, '')
// 第一个分句（第一行按 。；;！!？? 切），≤ 50 字：标题、引用概括用，不按字数硬截半句（aven 2026-10-22）。
export const firstClause = (text) => String(text || '').split('\n')[0].split(/[。；;！!？?]/)[0].trim().slice(0, 50)

// 任务一句话标题：执行器写的对象（report.subject）> 负责人私聊指示锚的群消息（anchorHead，私信原话不进群，C1）> 摘要第一个分句。
export const headline = (task) => task?.outcome?.report?.subject || (task?.privateOrigin?.anchorHead ? firstClause(task.privateOrigin.anchorHead) : '') || firstClause(task?.summary || task?.text || '')

// 日报「最贵」那行的标题：后来的 @ 并进了这张单（mergedFrom，同话题续接），钱多半花在后来的事上，
// 标题按执行器最后交的结论（outcome.summary 首句），不用最初那句话（aven 11-24：「6 点再提醒我」其实是改码单，标题误导）。
export const costHeadline = (task) => {
  if (task?.outcome?.report?.subject) return task.outcome.report.subject
  const merged = Array.isArray(task?.mergedFrom) && task.mergedFrom.length > 0
  return (merged && firstClause(task?.outcome?.summary)) || headline(task)
}

// 「分支 X · 改了 N 个文件」：缺哪项省哪项，都没有返回 ''。文件数先看结构化结果（outcome.changedFiles），再看任务上的。
export const changeFacts = (task) => {
  const files = task?.outcome?.changedFiles ?? task?.changedFiles
  const parts = []
  if (task?.branch) parts.push(`分支 ${task.branch}`)
  if (Array.isArray(files) && files.length) parts.push(`改了 ${files.length} 个文件`)
  return parts.join(' · ')
}

// 项目群名开头的排期（「11.16上OL [PR-02263] …」）是建群时的计划，不是现状：日报 / 私信里原样印出来读着像「已上 OL」
//（aven 11-11：「今天是上 test，还没正式提测呢」）。只摘「日期 + 上 / 发 + 环境」这一段，后面没剩东西就不摘。
const SCHEDULE_PREFIX_RE = /^\s*\d{1,2}[./-]\d{1,2}\s*(?:上|发)\s*(?:OL|online|线上?|pre|test|dev)\s*/i
const withoutSchedule = (name) => {
  const rest = String(name).replace(SCHEDULE_PREFIX_RE, '')
  return rest.trim() ? rest : name
}

// 群的叫法：群名表 > 私信 > 入队时记下的群名 > 项目标题 > 项目号 > chatId（11-02 真机：通知里出现裸 oc_ id）。
// 「私信」只说他自己私信 bot 发起的；别人私聊他、分身替他接的（去向表 isTwinDmTask）写成「<谁> 私聊你」——
// 原来两种都叫「私信」，扣下的草稿私信他时看不出是哪个人的私聊里的事（aven 11-28 批 2）。
export const chatLabel = (task, { chatNames = {} } = {}) => {
  const chatId = task?.chatId || ''
  if (isTwinDmTask(task)) return task.operatorName ? `${task.operatorName} 私聊你` : '有人私聊你'
  if (chatNames?.[chatId]) return withoutSchedule(chatNames[chatId])
  if (isOwnDmTask(task)) return '私信'
  return task?.chatName ? withoutSchedule(task.chatName) : task?.projectTitle || task?.project || chatId
}

// 旧文本结果（「已完成。\n1. …\n2. 判定：…」）→ 人话行：去掉定型首行、编号、加粗与机器口径的行。
// 只给没有 outcome 的旧任务兜底（第 3 批合入时在飞的任务回写缺 outcome）。「，待发布」是 10-22 前的旧首行，历史任务里还有，照样认。
const RESULT_HEADERS = /^(已完成(（有验证提醒）)?(，待发布)?。?|查询完成。?|无需改动。?|处理失败。?|已阻塞，需外部材料.*|需人工确认.*才能继续。?|需人工复核.*)$/
const MACHINE_LINES = /^(判定|分诊|依据|相关提交|失败类型|系统实测|Worker 终检|修改范围契约)[：:]/
export const humanizeLegacyResult = (text, { maxLines = 6 } = {}) => {
  const lines = String(text || '').split('\n').map((line) => line.trim()).filter(Boolean)
  const out = []
  let inContract = false
  for (const raw of lines) {
    if (RESULT_HEADERS.test(raw)) continue
    const line = raw.replace(/\*\*/g, '').replace(/^\d+[.、]\s*/, '').replace(/^[·•]\s*/, '')
    if (/^修改范围契约/.test(line)) {
      inContract = true
      continue
    }
    if (inContract && /^(契约目标|同因搜索词|排除的兄弟位置|纳入的兄弟位置|-\s|…另 \d+ 项)/.test(line)) continue
    inContract = false
    if (MACHINE_LINES.test(line)) continue
    out.push(line)
    if (out.length >= maxLines) break
  }
  return out
}

// ---- §4.1 各格 ----

export const who = (mentions = []) => mentions.map((m) => (m.name ? `@${m.name}` : mentionTag(m.openId))).join(' ')

// ack：分类器按上下文写的那句（有就用它），没有用固定句。
export const sayAck = ({ reply }) => (trimPunct(reply) ? `${trimPunct(reply)}。` : '好的，我看看')
// noted：@ 了 bot 但不用处理——不能没下文。
export const sayNoted = ({ reply }) => (trimPunct(reply) ? `${trimPunct(reply)}。` : '好，记下了')

// 细节文档的链接：草稿里不拼，出口（lib/lark-group-exit sendReply 的 docUrl）按说话方式重写时由模型自然地带一次；
// 没重写（模型关着 / 失败 / 没过校验）、扣下给负责人看的草稿，才用这句固定的末行。全仓只这一种写法（原来「详细见：」「材料在这里：」两套）。
export const withDocLink = (text, docUrl) => (docUrl && text ? `${text}\n详细见：${docUrl}` : String(text || ''))

// 执行器没写 say 时（旧任务 / 凭据没过被收回 / 没交）给出口改写的事实草稿（11-21 换掉 sayDoneChangeGroup / sayDoneAnswerGroup / sayNoChangeGroup /
// sayBlockedAsk 四段话术）：结构化结果原样列出——结论（report 渲染 / groupReply / summary）、逐条事项、待跟进每人一行；出口按 aven 的说话方式改写
//（lib/lark-voice），@ 谁由出口按 mentions 加。执行器写了 say 的，群里发的就是它那句，不走这里。
// lead：改码单的结论先说做了什么（摘要），条目跟在后面（复测条目不带 answer，摘要已是结论）。
export const factsDraft = ({ outcome, mentions = [], items = [], lead = null }) => {
  const report = lead && outcome?.report ? { ...outcome.report, answer: null } : outcome?.report
  const lines = [lead, renderReport(report) || outcome?.groupReply || (lead ? '' : outcome?.summary) || '', ...items.map((item) => `- ${item}`)]
  for (const m of mentions) if (m.items?.length) lines.push(`${who([m])}：${m.items.join('；')}`)
  return lines.filter(Boolean).join('\n')
}
// 待跟进里写给负责人本人的事项（群里不 @ 他，只在私信里列；fix10 review）。
const ownItemsLine = (items = []) => (items.length ? `你这边：${items.join('；')}` : '')
// 私信里「群里发没发」那行：已回（首行 ≤ 60 字）/ 扣下（回「就这样回」放行）/ 没发（原因）；没群结果（speak=silent）不写。
const groupOutcomeLine = (groupOutcome) => {
  if (groupOutcome?.ok) return `群里已回「${trimPunct(String(groupOutcome.text || '').split('\n')[0]).slice(0, 60)}」`
  if (groupOutcome?.held && groupOutcome.denied) return `群里没发（${groupOutcome.reason}），你复制过去发。`
  if (groupOutcome?.held) return `群里没发（${groupOutcome.reason}）。没问题就回「就这样回」，我按原文发群。`
  return groupOutcome?.reason ? `群里没发（${groupOutcome.reason}）。` : ''
}
// done · change（aven）：✅ 标题（群）· 事实，第二行群里发没发，末行他这边的事项。
export const sayDoneChangePrincipal = ({ task, chatLabel: where, groupOutcome = null, ownItems = [] }) => {
  const facts = changeFacts(task)
  return [`✅ ${headline(task)}（${where}）${facts ? `· ${facts}` : ''}`, groupOutcomeLine(groupOutcome), ownItemsLine(ownItems)].filter(Boolean).join('\n')
}
// 他这边的事项单发（aven）：群里没发成 / 不发群（speak=silent）/ 交付物本不私信（record）时，事项不能丢（fix16 review）。没事项空串。
export const sayOwnItemsPrincipal = ({ task, chatLabel: where, groupOutcome = null, ownItems = [] }) => (ownItems.length
  ? [`📌 ${headline(task)}（${where}）`, groupOutcomeLine(groupOutcome), ownItemsLine(ownItems)].filter(Boolean).join('\n')
  : '')
// 部署后复测结论（私信负责人，aven 11-13「要简洁，只说改了哪些东西，是否已生效」）：
// 第一行「<环境> <项目>：已生效 / 部分生效 / 没生效 / 没验证」，每项改动一行带结果；已生效的不带说明，没生效 / 没验证的带一句原因
//（11-13 首次真跑：「4027 上传：没生效」看不出是后端报错，得知道找谁）；不带限制、过程、文档链接。
// 首段固定（aven 11-26 16:20「这次改动的东西有没有上线，有没有起作用？这个才是最关键的信息，没给出来，要讲人话」、11-27 17:17「我要知道，
// 这回部署了哪些东西，以及他们是不是生效了」）：有「这回带上去的改动」那几项（条目带 deploy，lib/lark-deploy-changes 按合并提交打的）时，
// 首行先交代带上去几项、部署上没有、生效验没验到，下面每项一行「<改动>：<部署上没有>，<生效没有>」；没验到的原因都一样就只在首行说一次。
// 用例账里的用例排在这一段后面。
const RETEST_STATE = { ok: '已生效', not_usable: '没生效', not_done: '没验证', unverified: '没验证', deployed: '已部署，没用例验' }
const NO_CASE = RETEST_STATE.deployed
const reasonOf = (item, max = 60) => clipText(trimPunct(String(item.note || '').split(/[。；\n]/)[0]), max)
// 一项改动的两半：部署上没有 / 生效没有（各一个固定说法）；why = 要带的那句原因
const changeStateOf = (item) => {
  // 只改测试 / 文档的提交（lib/lark-verdict touchesRuntime）：不进线上包，不说部署、不说生效
  if (item.deploy === 'none') return { deploy: '不涉及上线', effect: null, why: '', bucket: 'offline' }
  if (item.deploy === 'no') return { deploy: '没部署上', effect: null, why: reasonOf(item), bucket: 'undeployed' }
  const deploy = item.deploy === 'yes' ? '已部署' : '部署没核成'
  if (item.mark === 'ok') return { deploy, effect: '已生效', why: '', bucket: 'ok' }
  if (item.mark === 'not_usable') return { deploy, effect: '没生效', why: reasonOf(item), bucket: 'bad' }
  return { deploy, effect: '生效没验到', why: reasonOf(item), bucket: 'unknown' }
}
const countText = (n, total, text) => (n === total ? `都${text}` : `${n} 项${text}`)
const changeLines = (changes) => {
  const states = changes.map(changeStateOf)
  const total = changes.length
  const count = (bucket) => states.filter((state) => state.bucket === bucket).length
  const undeployed = count('undeployed')
  const offline = count('offline')
  const unchecked = states.filter((state) => state.deploy === '部署没核成').length
  const deployed = total - undeployed - offline - unchecked
  const unknownWhys = [...new Set(states.filter((state) => state.bucket === 'unknown').map((state) => state.why))]
  // 没验到的原因都一样：只在首行说一次，各行不重复（aven 11-23：六项各写一遍同一个原因没有意义）
  const sharedWhy = count('unknown') > 1 && unknownWhys.length === 1 && unknownWhys[0] ? unknownWhys[0] : null
  const deployPart = [deployed ? countText(deployed, total, '已部署') : null, undeployed ? countText(undeployed, total, '没部署上') : null, unchecked ? countText(unchecked, total, '没核成部署') : null, offline ? countText(offline, total, '不涉及上线') : null].filter(Boolean).join('、')
  const onEnv = total - undeployed - offline
  const effectPart = !onEnv ? null : [count('ok') ? countText(count('ok'), onEnv, '验到生效') : null, count('bad') ? countText(count('bad'), onEnv, '没生效') : null, count('unknown') ? `${countText(count('unknown'), onEnv, '没验到生效')}${sharedWhy ? `（${sharedWhy}）` : ''}` : null].filter(Boolean).join('、')
  // 只有一项时不说「都…」：首行直接是它的两半
  const summary = total === 1 ? `这次带上去 1 项，${states[0].effect ? `${states[0].deploy}，${states[0].effect}` : states[0].deploy}` : `这次带上去 ${total} 项，${deployPart}${effectPart ? `；${effectPart}` : ''}`
  const lines = changes.map((item, i) => {
    const state = states[i]
    const why = state.why && !(sharedWhy && state.bucket === 'unknown') ? `（${state.why}）` : ''
    return `- ${item.name}：${state.effect ? `${state.deploy}，${state.effect}` : state.deploy}${why}`
  })
  return { summary, lines }
}
export const sayRetestResult = ({ task, outcome }) => {
  // 部署核对的结果已并进各项改动时不单列（lib/lark-archive-retest isFoldedDeployCheck）
  // na 不列（沿用上次的、这次没部署的应用）；改动条目里的 na 是「不涉及上线」（带 deploy = none），照列
  const all = (outcome?.report?.items || []).filter((item) => item.mark !== 'remark' && (item.mark !== 'na' || item.deploy) && !isFoldedDeployCheck(item))
  const changes = all.filter((item) => item.deploy)
  const items = all.filter((item) => !item.deploy)
  const states = items.map((item) => RETEST_STATE[item.mark] || '没验证')
  // 「已部署，没用例验」的照列，但不把首行拉成部分生效（aven 11-27）：首行只看验得了的那些；全是没用例验的就照说
  const judged = states.filter((s) => s !== NO_CASE)
  const verdict = !items.length ? null
    : !judged.length ? NO_CASE
      : judged.every((s) => s === '已生效') ? '已生效'
        : judged.includes('已生效') ? '部分生效'
          : judged.includes('没生效') ? '没生效' : '没验证'
  const head = `${task?.deployRetest?.env || ''} ${task?.project || task?.deployRetest?.branch || ''}`.trim()
  const fallback = trimPunct(String(outcome?.report?.answer || outcome?.summary || '').split(/[。\n]/)[0])
  const why = (item, state) => (state === '已生效' || state === NO_CASE || !item.note ? '' : `（${reasonOf(item)}）`)
  // 同一个原因没验的几项合成一句（aven 11-23 PR-02698：六项各写一遍「没验证（pre 后端还没上……）」没有意义）：
  // 「<原因>，所以 a、b、c 还没验」（只有一项也这么说，不写「没验证（…）」）；原因取 note 第一句（括号里的逗号不算断句）。
  const blockedGroups = new Map()
  items.forEach((item, i) => {
    if (states[i] !== '没验证' || !item.note) return
    const reason = retestReasonOf(item.note)
    blockedGroups.set(reason, [...(blockedGroups.get(reason) || []), i])
  })
  const lines = []
  items.forEach((item, i) => {
    const group = states[i] === '没验证' && item.note ? blockedGroups.get(retestReasonOf(item.note)) : null
    if (group) {
      if (group[0] === i) lines.push(`- ${retestReasonOf(item.note)}，所以${spaced(group.map((j) => items[j].name).join('、'))}还没验`)
      return
    }
    lines.push(`- ${item.name}：${states[i]}${why(item, states[i])}`)
  })
  if (!changes.length) return [`${head}：${verdict || fallback || '没拿到结论'}`, ...lines].join('\n')
  const first = changeLines(changes)
  return [`${head}：${first.summary}`, ...first.lines, ...(lines.length ? [`另外按用例账核的：${verdict}`, ...lines] : [])].join('\n')
}
// 中英文之间留空格（aven 说话习惯）：名字开头 / 结尾是英文数字时补空格。
const spaced = (text) => `${/^[A-Za-z0-9]/.test(text) ? ' ' : ''}${text}${/[A-Za-z0-9]$/.test(text) ? ' ' : ''}`
// note 的第一句：在括号外的第一个「，。；」或换行处断开（「pre 后端还没上（common/ip/info 没返回 isRegLogin），pre 不出提示条」→ 逗号前那句）。
const retestReasonOf = (note) => {
  let depth = 0
  const text = String(note || '').trim()
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '（' || ch === '(') depth += 1
    else if ((ch === '）' || ch === ')') && depth) depth -= 1
    else if (!depth && /[，,。；;\n]/.test(ch)) return trimPunct(text.slice(0, i))
  }
  return trimPunct(text)
}
// done · answer（aven，他不是提单人、或待跟进里有他的事项时）。
// detailUrl：群里只回了一句（回话形，lark-delivery replyOutcomeOf）时，细节文档只在这里给负责人。
export const sayDoneAnswerPrincipal = ({ chatLabel: where, firstLine, ownItems = [], detailUrl = null }) => [`💬 替你答了（${where}）：${firstLine}`, ownItemsLine(ownItems), detailUrl ? `细节：${detailUrl}` : null].filter(Boolean).join('\n')
// held draft（aven）：停下来了 / 没做成 + 群里只回过「收到」+ 草稿（回「就这样回」才发群）。
// unbacked：代他发的单结论里有没核到的（lib/lark-delivery twinUnbackedOf，做完了也扣）：做完的不说「停下来了」，另起一行说为什么没发；
// 执行器写给他的那句（say.principal）一并带上——扣下时不另发私信，不带就丢了。
// denied：你的账号在那个会话里发不了（外部群，飞书拒了，lib/lark-group-exit）——「就这样回」也发不出去，请他自己复制过去。
export const sayHeldDraft = ({ task, chatLabel: where, status, outcome, ackText = null, draft = '', unbacked = null, denied = false }) => {
  const lines = []
  const parked = status === 'blocked' || status === 'waiting_confirmation'
  if (status === 'failed') lines.push(`⛔ 没做成（${where}）：${outcome?.summary || headline(task)}`)
  else if ((unbacked || denied) && !parked) lines.push(`⏸ 代你回的${denied ? '发不出去' : '先没发'}（${where}）：${headline(task)}`)
  else {
    lines.push(`⏸ 停下来了（${where}）：${headline(task)}`)
    if (outcome?.blockers?.length) lines.push(`要：${outcome.blockers.join('；')}`)
  }
  if (unbacked) lines.push(`这句会从你的账号发出去，里面有没核到的（${unbacked}）。`, ...(outcome?.say?.principal ? [outcome.say.principal] : []))
  // 群里回过「收到」就如实说群里只有那句（livesite 10-23 #79：不再说「不会再补话」）；没回过、也没草稿（私信发起 / 没人可 @）只报停下来了。
  // 代答的私聊（别人私聊他、分身替他接的）：没有「群里」，草稿是从他的账号回给对方的。
  const twinDm = isTwinDmTask(task)
  const acked = ackText ? `${twinDm ? '那边' : '群里'}只回过「${trimPunct(ackText).slice(0, 60)}」，结论还没发。` : ''
  if (draft && denied) lines.push(`${acked}你的账号在那边发不了（外部群，飞书拒了），下面这段你复制过去发：`, draft)
  else if (draft) lines.push(`${acked}没问题就回「就这样回」，我把下面这段${twinDm ? '从你的账号原样回给对方' : '原样发群'}：`, draft)
  else if (acked) lines.push(acked)
  return lines.join('\n')
}
// 分类器那句自称做不了 / 推回给 aven，扣下没发（lib/lark-routes-intake，aven 11-24）：交给负责人定。
export const sayHeldHandback = ({ task, chatLabel: where, reason, draft }) => [
  isTwinDmTask(task) ? `⏸ ${where}：「${headline(task)}」` : `⏸ ${task?.operatorName || '有人'}在${where} @我：「${headline(task)}」`,
  `我想回的这句${reason}，先没发。要做就直接告诉我怎么做 / 怎么回；没问题回「就这样回」原样发：`,
  draft,
].join('\n')
export const sayHeldReleased = ({ task }) => `已按原文${isTwinDmTask(task) ? '回到那个私聊' : '回群'}（${headline(task)}）。`
// 执行器报工作单冲突（aven 12-08 判断标准收口：执行器不改工作单，不对就停下）：私信 aven 哪一项不对、为什么，群里一句没发。
const ORDER_FIELD = { handler: '谁来接', project: '归哪个需求', workspace: '在哪做（分支 / 底子）', when: '什么时候做', speak: '群里怎么说', owes: '欠的下文' }
export const sayContractConflict = ({ task, chatLabel: where, conflict }) => `⛔ ${headline(task)}（${where}）停下了：工作单里「${ORDER_FIELD[conflict?.field] || conflict?.field || '?'}」不对——${conflict?.why || '没写依据'}\n群里没发。定了回本单（比如「是 PR-xxxxx」「现在做」），我按你说的重判接着做。`
// 执行器的结果没写 speak（群里怎么说）：按规矩不发群，私信 aven 一句，带上执行器给他的那句 / 摘要。
export const sayMissingSpeak = ({ task, chatLabel: where, said = null, summary = null }) => [`📭 ${headline(task)}（${where}）群里没发：这轮没写群里怎么说（speak）。要回的话你直接在群里回，或回本单说怎么回。`, said || summary || ''].filter(Boolean).join('\n')
export const sayHeldStale = ({ task }) => `「${headline(task)}」这条已经发过更新的结论了，没有待放行的草稿。`
export const sayHeldFailed = ({ reason }) => `没发出去：${reason}。`

// reminder r2（aven）。r1（群里那句）不再由代码拼：按上下文现写（lib/lark-chase-say，aven 12-07 清模板腔）。
// groupChased：第 1 轮在群里催过没有（bug 表单群里静默，从来不在群里催——原来照样说「我不再催群里了」，是假话，11-28 盘催办）。
// discussed：问开出的话题里有人说过话、只是还没结论（aven 12-02：几个人讨论了一阵，说「对方还没回」是假话）。
export const sayReminderPrincipal = ({ task, chatLabel: where, groupChased = true, replyOnly = false, discussed = false }) => `⏰ 「${headline(task)}」（${where}）等了 ${groupChased ? '8' : '4'} 小时${discussed ? '，话题里说了几句还没结论' : replyOnly ? '对方还没回' : '没人补材料'}${groupChased ? '，我不再催群里了' : ''}。要关掉回「取消任务 ${task.id}」。`
// 到期私信带上等的是哪句（aven 12-08 PR-02875：私信只写「test 接口报错那个」，同群还有另一件也在等 Perry，对不上号）：
// 什么时候、对谁、原话摘要。优先在等的人那条（task.waits，item 是要他做的那件），没有就用提单那条（task.text）。
// 出口把这行接在改写后的正文后面原样发（sendPrincipalNote 的 quote），不交给改写——改写会把它压成「那个」。
const QUOTE_TIME = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dubai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const quoteTime = (iso) => {
  const ms = Date.parse(iso || '')
  if (!Number.isFinite(ms)) return ''
  const parts = Object.fromEntries(QUOTE_TIME.formatToParts(new Date(ms)).map((p) => [p.type, p.value]))
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`
}
export const sayReminderQuote = ({ task, waits = task?.waits || [] }) => {
  const wait = (waits || []).find((item) => item?.item) || null
  // task.text 可能是拼好的上下文（「【本条 @】明天\n\n【同话题前一单】…」）：只取本条那段。
  const own = wait ? wait.item : String(task?.text || '').split(/\n\s*\n/)[0].replace(/^【[^】]*】\s*/, '')
  const said = trimPunct(String(own || '').replace(/\s+/g, ' '))
  if (!said) return ''
  const when = quoteTime(wait ? wait.askedAt : task?.createdAt)
  const who = wait ? (wait.name ? `问 ${wait.name}` : '') : task?.operatorName ? `${task.operatorName} 说` : ''
  const head = [when, who].filter(Boolean).join(' ')
  return `原话${head ? `（${head}）` : ''}：${clipText(said, 80)}`
}
// 群里催办那句连着几次没写成（lib/lark-parked-reminder chaseUnwritten）：是模型 / 改写通道的问题，不用他定措辞，只让他知道这一轮群里没催。
export const sayChaseUnwritten = ({ task, chatLabel: where, times, reason }) => `⚠ 「${headline(task)}」（${where}）群里那句催办连着 ${times} 次没写成（${trimPunct(reason).slice(0, 120)}），是模型 / 改写通道的问题，不用你定措辞；这一轮群里先不催了。要关掉回「取消任务 ${task.id}」。`
// 问开出的话题里冲着我们的话、入口没读到（lib/lark-parked-reminder missedAskReplies，aven 12-02）：卡在哪（入口没收到、没读过）、谁说了什么、
// 他怎么回能接上（aven 12-04「写清楚卡在哪、建议怎么回，不要只甩原话」）。回这条私信锚回这个问（回执记在在等单上）。
export const sayAskMissed = ({ task, chatLabel: where, missed = [] }) => [
  `「${headline(task)}」（${where}）话题里有 ${missed.length} 句冲着这个问的话我没读到（入口当时没收到推送），所以没接：`,
  ...missed.slice(0, 5).map((item) => `- ${item.name || '有人'}${item.waited ? '（在等的人）' : ''}：${item.text || '（附件）'}`),
  `要接着办：直接回这条说怎么做，我按这个问接着做；不用管了回「取消任务 ${task.id}」。`,
].join('\n')
// 问有结论了（lib/lark-wait-reply noteWaitReply，在等单登记 then=principal）：谁答的、结论一句；要接着做直接回这条（主通道锚回这张讨论单）。
export const sayAskAnswered = ({ item, who, conclusion, chatLabel: where }) => `「${item}」${who || '对方'}回了（${where}）：${conclusion}\n要接着做直接回我这条。`

// suspected（aven）/ 过期合并。
// PTC 开工没过授权表（aven 12-01，ptc_start：只限 aven / Marlow / Ralph）：和疑似单同一个放行口令；who = 发起人名字（名录认不出给 null）。
export const sayPtcHeld = ({ task, chatLabel: where, who = null }) => `🛑 ${who || '有人'}发了 PRD 要开 PTC（${where}）：${headline(task)}\nPTC 只限你 / Marlow / Ralph 发起，我没开工。要做 → 回「继续任务 ${task.id} 做」；不做 → 回「取消任务 ${task.id}」。不回也不催，48 小时后自动关。`
export const saySuspected = ({ task, chatLabel: where }) => `❓ 可能是你的事（${where}）：${headline(task)}\n是 → 回「继续任务 ${task.id} 做」；不是 → 回「取消任务 ${task.id}」。不回也不催，48 小时后自动关。`
export const saySuspectedExpired = ({ tasks = [], chatNames = {} }) => (tasks.length
  ? [`🧹 这 ${tasks.length} 条疑似 48 小时没人认领，已关掉：`, ...tasks.map((task) => `- ${headline(task)}（${chatLabel(task, { chatNames })}）`)].join('\n')
  : '')

// 等材料的改码单需求已合进 online、自动结了（lib/lark-daily-digest settleShipped，aven 12-07）。
export const sayParkedShipped = ({ items = [], chatNames = {} }) => (items.length
  ? [`✅ 这 ${items.length} 条卡着等材料的单，需求已经合进 online 了，先结掉：`, ...items.map(({ task, merge }) => `- ${headline(task)}（${chatLabel(task, { chatNames })}）· 合并 ${merge.sha} · 任务 ${task.id}`), '结错了回「重开 <任务 id>」。'].join('\n')
  : '')

// ignored-after-ack（aven）。
export const sayIgnoredAfterAck = ({ task, chatLabel: where, reason }) => `🤔 群里 @我 的这条看了，判断不用我处理（${where}）：${headline(task)}\n理由：${reason || '未给出'}\n判错了回「继续任务 ${task.id} 做」。`
// intake-failed（aven，11-03 R6）：分类器非瞬时失败——群里不承诺（挂着的「收到」撤掉），只私信他看一眼；intake_failed 不能「继续任务」，所以不给指令。
export const sayIntakeFailed = ({ task, chatLabel: where }) => `⛔ 这条我没分出来是什么事，你看下（${where}）：${headline(task)}`
// overdue（aven）：答应了 4 小时没结论。
export const sayOverdue = ({ task, chatLabel: where, ackText }) => `⏰ 群里答应过「${trimPunct(ackText || '收到').slice(0, 60)}」（${where}），4 小时了还没结论，任务可能没跑完。要重跑回「继续任务 ${task.id}」，不用管就忽略。`
// unanswered（aven，b4 波 6 E3）：群里 @我 的一条过了半小时一句没回过（并进了别的单、回话被闸拦…）。
// lead：这条是怎么找来的（默认「群里 @我」；分身替他接的：「群里点名你」「私聊你」，调用方按任务结构给）。
export const sayUnanswered = ({ where, text, into = null, taskId = null, minutes, lead = '群里 @我' }) => [
  `🔕 ${lead} 的这条 ${minutes} 分钟了一句没回过（${where}）：「${trimPunct(text || '').slice(0, 60) || '（只有 @ / 附件）'}」`,
  into ? `它并进了「${headline(into) || into.id}」，结论没回到这条。` : null,
  taskId ? `要我接着做回「继续任务 ${taskId} 做」，不用管就忽略。` : '这条没建成任务，要接就让对方重新 @我，不用管就忽略。',
].filter(Boolean).join('\n')
// ops（aven）：原样，失败前加 ⛔。
export const sayOps = ({ text, failed = false }) => (failed ? `⛔ ${text}` : String(text || ''))
// failed · change（aven，群不发）：有完成旁证说「可能做成了」。
// worker 自己停下的（outcome.change 带 gate：哪道检查 / 提交那一步）照结构写一行停在哪、没提交——草稿里有这句，改写就不会拿上下文去补一个原因
//（12-09 TR-02342：草稿只有任务那行，改写编出「等 web 端给排期」，docs/plan/plan-bot-finish-work-2026-12-09.md R3）。
export const sayFailedPrincipal = ({ task, chatLabel: where, outcome, probablyDone = false }) => {
  const summary = outcome?.summary || headline(task)
  const lines = [probablyDone ? `⚠ 可能做成了、但没拿到结果（${where}）：${summary}` : `⛔ 没做成（${where}）：${summary}`]
  if (outcome?.change?.gate && outcome.change.committed === false) lines.push(`停在 ${outcome.change.gate}，没提交。`)
  if (outcome?.nextStep) lines.push(outcome.nextStep)
  return lines.join('\n')
}

// digest（aven 09:30）：各组条目已是 { headline, chatLabel, time }；全空返回 ''（不发）。
const DIGEST_GROUPS = [['suspected', '疑似'], ['held', '扣下的群回复'], ['overdue', '答应了没结论'], ['parked', '等材料超 24h']]
export const sayDigest = ({ suspected = [], held = [], overdue = [], parked = [] }) => {
  const groups = { suspected, held, overdue, parked }
  const total = Object.values(groups).reduce((sum, items) => sum + items.length, 0)
  if (!total) return ''
  const lines = [`等你决定的 ${total} 条`]
  for (const [key, label] of DIGEST_GROUPS) {
    if (!groups[key].length) continue
    lines.push(`${label}：`, ...groups[key].map((item) => `- ${item.headline}（${item.chatLabel}）· ${item.time}`))
  }
  return lines.join('\n')
}

// 负责人私信点名续跑的这一轮有结论了 / 又停下了（lib/lark-delivery resumedFromPrincipalDm 判是不是这一轮）。
export const sayResumedPrincipal = ({ task, where, status, outcome, groupOutcome }) => {
  const head = headline(task)
  if (isParked(status)) {
    const blockers = (outcome?.blockers || []).join('；')
    return [`⏸ 接着做的「${head}」又停下了（${where}），已在群里找人要材料`, blockers ? `要：${blockers.slice(0, 600)}` : null].filter(Boolean).join('\n')
  }
  return `📨 接着做的「${head}」有结论了（${where}），群里已回：${trimPunct(String(groupOutcome?.text || '').split('\n').find((line) => line.trim()) || '').slice(0, 200)}`
}
