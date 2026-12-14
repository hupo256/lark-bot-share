/**
 * Lark AI executor 的结构化结果解析层：读取各执行器落盘的结果 JSON 并逐字段校验，
 * 以及非 Codex 执行器使用的「把结果写入指定文件」prompt 指令。校验失败即抛，交由 executor 归因。
 */

import { readFileSync } from 'node:fs'

import { AI_RESULT_STATUSES, FAILURE_KINDS, TASK_STATES, ROOT_CAUSE_LAYERS, isOffFrontendRootCause } from './lark-status-meta.mjs'
import { apiBlockerError, apiDocError } from './lark-api-doc-shape.mjs'
import { normalizeAnalysisBlockers } from './lark-analysis-blockers.mjs'
import { emojiOf } from './lark-emoji.mjs'
import { isProjectId } from './lark-project-id.mjs'
import { isParked } from './lark-task-status.mjs'

// 非空字符串数组：checks / changedFiles / requirements 的公共校验口径。
const isNonEmptyStringArray = (value) =>
  Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim())

const readResultJson = (resultPath, invalidMessage) => {
  try {
    return JSON.parse(readFileSync(resultPath, 'utf8'))
  } catch (error) {
    throw new Error(`${invalidMessage}：${error.message}`)
  }
}

const executorLabel = (executor = 'codex') => String(executor).charAt(0).toUpperCase() + String(executor).slice(1)

// 模型常见的两种写法偏差，语义明确、不该让做成了的任务判失败（PR-02418 11-17 发 test：解冲突已完成，
// 只因 checks 写成 [{command, result}] 两次补写都不过，整单 failed）：
// ① checks / changedFiles / warnings 的对象项 → 把它的字符串 / 数字值用「：」连成一句；连不出内容的仍按不合法拒收。
// ② status=done 却列了 warnings → 按 done_with_warnings 收（warnings 照常展示，不丢）。
const flattenListItem = (item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.values(item).filter((v) => typeof v === 'string' || typeof v === 'number').map(String).join('：')
    : item
const normalizeAiResultShape = (result) => {
  if (!result || typeof result !== 'object') return result
  const out = { ...result }
  for (const key of ['checks', 'changedFiles', 'warnings']) if (Array.isArray(out[key])) out[key] = out[key].map(flattenListItem)
  if (out.status === 'done' && Array.isArray(out.warnings) && out.warnings.length) out.status = 'done_with_warnings'
  // 档案增量（可选，lib/lark-archive recordArchiveDelta 收尾时校验）：不是对象的整段去掉，不让它把做成了的任务判失败。
  if (out.archiveDelta != null && (typeof out.archiveDelta !== 'object' || Array.isArray(out.archiveDelta))) out.archiveDelta = null
  // 对人说的话（可选，lib/lark-report-render normalizeSay 回写时规整）：不是对象的整段去掉，出口按没写处理。
  if (out.say != null && (typeof out.say !== 'object' || Array.isArray(out.say))) out.say = null
  return out
}

export const parseStructuredAiResult = (resultPath, executor = 'codex') => {
  const label = executorLabel(executor)
  const result = normalizeAiResultShape(readResultJson(resultPath, `${label} 未返回合法结构化结果`))
  if (!AI_RESULT_STATUSES.includes(result.status) || typeof result.summary !== 'string' || !result.summary.trim()) {
    throw new Error(`${label} 结构化结果缺少合法 status/summary`)
  }
  if (!isNonEmptyStringArray(result.checks)) {
    throw new Error(`${label} 结构化结果 checks 必须是字符串数组`)
  }
  if (!isNonEmptyStringArray(result.changedFiles)) {
    throw new Error(`${label} 结构化结果 changedFiles 必须是字符串数组`)
  }
  if (!isNonEmptyStringArray(result.warnings)) {
    throw new Error(`${label} 结构化结果 warnings 必须是字符串数组`)
  }
  if (result.status === 'done_with_warnings' && !result.warnings.length) {
    throw new Error(`${label} done_with_warnings 结构化结果必须列出 warnings`)
  }
  if (result.status === 'done' && result.warnings.length) {
    throw new Error(`${label} done 结构化结果存在 warnings 时必须改用 done_with_warnings`)
  }
  // waiting_confirmation / blocked 必须带 blockers；owner 为可选补充字段。
  // 注意：此处 blockers 允许空字符串（与分析结果口径不同），故不复用 isNonEmptyStringArray。
  if (result.blockers != null && (!Array.isArray(result.blockers) || !result.blockers.every((item) => typeof item === 'string'))) {
    throw new Error(`${label} 结构化结果 blockers 必须是字符串数组`)
  }
  if (isParked(result.status) && !result.blockers?.length) {
    throw new Error(`${label} ${result.status} 结构化结果必须列出 blockers`)
  }
  if (result.owner != null && typeof result.owner !== 'string') {
    throw new Error(`${label} 结构化结果 owner 必须是字符串`)
  }
  if (result.failureKind != null && !FAILURE_KINDS.includes(result.failureKind)) {
    throw new Error(`${label} 结构化结果 failureKind 必须是 tool/env/permission/requirement 之一`)
  }
  if (result.nextStep != null && typeof result.nextStep !== 'string') {
    throw new Error(`${label} 结构化结果 nextStep 必须是字符串`)
  }
  // 防线1/2/4：诊断状态机 + 根因层 + 后端根因证据链（均向后兼容，字段缺省即旧形态，不强制缺陷分流）。
  if (result.taskState != null && !TASK_STATES.includes(result.taskState)) {
    throw new Error(`${label} 结构化结果 taskState 必须是 ${TASK_STATES.join('/')} 之一`)
  }
  if (result.rootCauseLayer != null && !ROOT_CAUSE_LAYERS.includes(result.rootCauseLayer)) {
    throw new Error(`${label} 结构化结果 rootCauseLayer 必须是 ${ROOT_CAUSE_LAYERS.join('/')} 之一`)
  }
  validateEvidenceForRootCause(result, label)
  validateBackendRootCauseCompletion(result, label)
  coerceReportItems(result)
  validateReportFields(result, label)
  return result
}

// report.items 条目的名字写在 text / title 里（系统层「交付到本地为止」那句只说了标 scope，模型常写成 { scope, text }）：
// 当成 name 收下，不为一个键名续会话补写一轮（11-28 回放台 BUG-8376 实测多花 1.7 分钟；线上 worker.log 一周 15 次）。
const coerceReportItems = (result) => {
  if (!Array.isArray(result?.report?.items)) return
  result.report.items = result.report.items.map((item) => {
    if (!item || typeof item !== 'object' || (typeof item.name === 'string' && item.name.trim())) return item
    const name = [item.text, item.title, item.label].find((v) => typeof v === 'string' && v.trim())
    return name ? { ...item, name } : item
  })
}

// 群回复相关字段（11-01 对话层；全部可选 / 可 null，旧结果文件没有这几个字段照常通过）。
// report 的形状在这里只查「能不能安全渲染」，mark 取值由 lark-report-render.normalizeReport 兜底（不认识的按 not_usable）。
// 不合约的地方一次全列出来（aven 11-24：原来只报第一处，补写修好一处又撞下一处）。
const validateReportFields = (result, label) => {
  const { report, groupReply, detailDoc, followUps } = result
  const problems = []
  if (report != null) {
    if (typeof report !== 'object' || Array.isArray(report) || !Array.isArray(report.items)) {
      problems.push('report 必须是 { subject, answer, items[] } 或 null')
    } else {
      const bad = report.items.some((item) => typeof item !== 'string' && (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name.trim()))
      if (bad) problems.push('report.items 每项须是字符串或带 name 的对象')
      for (const key of ['subject', 'answer']) {
        if (report[key] != null && typeof report[key] !== 'string') problems.push(`report.${key} 必须是字符串或 null`)
      }
    }
  }
  for (const [key, value] of [['groupReply', groupReply], ['detailDoc', detailDoc]]) {
    if (value != null && typeof value !== 'string') problems.push(`${key} 必须是字符串或 null`)
  }
  const apiDocProblem = apiDocError(result.apiDoc) || apiBlockerError(result.apiBlocker)
  if (apiDocProblem) problems.push(apiDocProblem)
  if (followUps != null) {
    const ok = Array.isArray(followUps) && followUps.every((item) => item && typeof item.owner === 'string' && Array.isArray(item.items) && item.items.every((line) => typeof line === 'string'))
    if (!ok) problems.push('followUps 必须是 [{ owner, items[] }] 或 null')
  }
  if (problems.length) throw new Error(problems.map((problem) => `${label} 结构化结果 ${problem}`).join('；'))
}

// 防线2：根因判定落在后端/跨层时，必须给出可核对的结构化证据链（用户所见/API 实际/契约期望/数据链首个出错位置）。
// 取不到证据就不能声称 backend-* 根因——应保持 taskState=diagnosing，禁止无证据的猜测式定性。
const EVIDENCE_FIELDS = ['userSeenValue', 'apiActualValue', 'contractExpectedValue', 'dataFlowFirstErrorLocation']
function validateEvidenceForRootCause(result, label) {
  if (!isOffFrontendRootCause(result.rootCauseLayer)) return
  const evidence = result.evidence
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    throw new Error(`${label} rootCauseLayer=${result.rootCauseLayer}（后端/跨层根因）必须给出 evidence 证据链，取不到证据请保持 taskState=diagnosing 而非猜测定性`)
  }
  const missing = EVIDENCE_FIELDS.filter((field) => typeof evidence[field] !== 'string' || !evidence[field].trim())
  if (missing.length) {
    throw new Error(`${label} 后端/跨层根因的 evidence 缺少：${missing.join('、')}（沿 API→schema/mapper→state→UI 定位首个出错位置）`)
  }
}

// 防线4：完成门禁。taskState=completed 且根因在后端/跨层时，不得靠前端凑数关单——必须要么已转交
// （blockers 列出转交项）、要么走 awaiting_owner_fix。文件数/typecheck/截图不构成根因证据，故不放行。
function validateBackendRootCauseCompletion(result, label) {
  if (result.taskState !== 'completed' || !isOffFrontendRootCause(result.rootCauseLayer)) return
  const handedOff = Array.isArray(result.blockers) && result.blockers.some((item) => typeof item === 'string' && item.trim())
  if (!handedOff) {
    throw new Error(`${label} 根因在 ${result.rootCauseLayer}（后端/跨层），不能标 taskState=completed 关单：请改用 awaiting_owner_fix，并在 blockers 列出已转交后端的缺陷项；前端不得自行补偿凑数`)
  }
}

// Claude/Pi/Cursor CLI 不使用 Codex 的 --output-schema/--output-last-message，改由 prompt 末尾给出具体结果文件路径，
// 指示它把符合约定字段的 JSON 写进该文件作为最后一步；Worker 随后按结构化结果统一回写。
export const buildClaudeResultFileInstruction = (resultPath) => `结果文件路径：${resultPath}
把上面「完成后」要求的最终结果 JSON 用你的文件写入能力覆盖写入这个文件，作为本次任务的最后一步；只写 JSON 本身，不要 markdown 代码围栏、不要多余文字。checks / changedFiles / warnings 每项是一句字符串（如 "pnpm biome check a.ts：通过"），不要写成对象；有 warnings 时 status 用 done_with_warnings。这一步是 Worker 判定任务结果的唯一依据，务必完成。
全程同步执行：你是一次性无头工单，本轮结束即进程退出。不要把命令放到后台（run_in_background）、不要用定时 / 唤醒 / 排程类工具「等一会再看」——命令都在前台跑完再写结果。预计超过工具单次上限（约 10 分钟）跑不完的命令，不要放后台硬等：把「需要 worker 直接执行 <完整命令>」如实写进结果文件（status 用 blocked，blockers 写命令和原因），绝不能不写结果就结束。`

// claude 只读分析的结果文件指令（aven 11-24 起分析不走 --json-schema，工具定义才能和实施一致、续会话读得到缓存）：
// schema 原文照给，形状约束和原来 CLI 校验的是同一份（codexAnalysisSchema）。
export const buildClaudeAnalysisResultFileInstruction = (resultPath, schemaText) => `结果文件路径：${resultPath}
这是只读分析：除了这个结果文件，不新建、不修改任何文件（写别的文件会被拒，也会让本单判违反只读）。
分析完，把上面「完成后」要求的 JSON 对象用 Write 工具写进这个文件，作为最后一步；只写 JSON 本身，不要 markdown 代码围栏、不要多余文字。
JSON 必须符合这份 schema：
${schemaText}
全程同步执行：不要把命令放到后台、不要用定时 / 唤醒类工具等待。这一步是 Worker 拿分析结论的唯一依据，绝不能不写就结束。`

// 分析结果文件缺失 / 不合法时续同一会话的补写指令：不重新分析，只把刚才的结论按 schema 写出来。
export const buildClaudeAnalysisRecoveryInstruction = (resultPath, reason = '', schemaText = '') => `上一轮你没有把分析结果文件写出来（或写得不合法）：${String(reason).slice(0, 600)}
现在只做一件事：根据你刚才的分析结论，把 JSON 对象覆盖写入 ${resultPath}。不要重新分析、不要改别的文件；只写 JSON 本身，不要代码围栏。
JSON 必须符合这份 schema：
${schemaText}`

// 结果文件缺失 / 不合法时续同一会话的补写指令：不重做任务，只根据已完成的工作把结果 JSON 写出来。
export const buildClaudeResultRecoveryInstruction = (resultPath, reason = '') => `上一轮你没有把结果文件写出来（或写得不合法）：${String(reason).slice(0, 600)}
现在只做一件事：根据你刚才实际做过的工作（已执行的命令、已改的文件、已确认的结果），把最终结果 JSON 覆盖写入 ${resultPath}。
不要重跑任务、不要再改代码、不要放后台或等待；只写 JSON 本身，不要 markdown 代码围栏、不要多余文字。
字段按原任务「完成后」的要求：status 必须是 done / done_with_warnings / waiting_confirmation / blocked / failed / no_change_needed 之一；summary 一句话；checks / changedFiles / warnings 都是字符串数组（没有就空数组），每项一句话，如 "pnpm biome check a.ts：通过"，不要写成对象；status 为 blocked / waiting_confirmation 时 blockers 列出原因；say / report / groupReply / detailDoc / followUps / images / apiDoc / apiBlocker / archiveDelta 有就照原任务要求写，没有填 null；其中 followUps 是 [{ "owner": "人名", "items": ["一句话"] }]（不是字符串数组），report.items 每项是字符串或带 name 的对象。只改上面报错的那处，其余照你上一版写。
做成了就写 done（或有保留意见写 done_with_warnings）；没做完就如实写 blocked，不要为了交差写 done。`

// 瞬时中断（事件流空闲被杀 / API 抖动退出）后续同一会话接着做（aven 11-25：PR-02374 test 复测卡 API 两次，
// 每次都从头登录、重跑用例）。原任务提示和已做过的步骤都在会话里，这里只说明中断、让它从断点续，并重申结果文件要求。
export const buildClaudeRetryContinueInstruction = ({ reason = '', resultFileInstruction = '' } = {}) => `上一轮执行被中断了（${String(reason).slice(0, 200)}），进程已被终止；原任务还没完成。
从中断的地方接着做：先看会话里最后一步——要是那条命令 / 工具调用没有返回结果，就重新执行这一步（长命令照旧前台跑，别放后台）；已经拿到结果、已经改好的不要重做，不要从头开始。
原任务的要求不变，做完按原要求写结果文件。
${resultFileInstruction}`.trim()

// claude 结构化输出的信封：--output-format json 是整段一个 JSON；stream-json（分析阶段，11-01 起）是逐行事件，取最后一个
// type=result 的事件（带 structured_output / session_id / usage）。都不是就抛原来的 JSON 解析错误。纯函数。
export const parseClaudeEnvelope = (stdout) => {
  const text = String(stdout || '').trim()
  try {
    return JSON.parse(text)
  } catch (error) {
    const lines = text.split('\n')
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index].trim()
      if (!line.startsWith('{') || !line.includes('"result"')) continue
      try {
        const event = JSON.parse(line)
        if (event?.type === 'result') return event
      } catch {
        // 尾部截断的半行：继续往前找
      }
    }
    throw error
  }
}

export const parseStructuredAnalysisResult = (resultPath, executor = 'codex') =>
  validateAnalysisResult(readResultJson(resultPath, `${executorLabel(executor)} 未返回合法分析结果`), executor)

// claude 只读分析走 --json-schema，结构化结果在 stdout envelope 里（与分诊同形），不落结果文件。
export const parseStructuredAnalysisValue = (value, executor = 'claude') =>
  validateAnalysisResult(parseStructuredValue(value, `${executorLabel(executor)} 未返回合法分析结果`), executor)

// 分析结果逐字段校验。scope 只校验「缺省 / null / 对象」三态：内容合法性由 lark-scope-contract 的 normalizeScope 裁决，
// 坏契约在收尾核对时 fail-closed（missingScope），而不是在这里抛错让整趟分析作废。
const validateAnalysisResult = (result, executor) => {
  const label = executorLabel(executor)
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error(`${label} 分析结果不是 JSON 对象`)
  if (result.scope !== undefined && result.scope !== null && (typeof result.scope !== 'object' || Array.isArray(result.scope))) {
    throw new Error(`${label} 分析结果 scope 必须是对象或 null`)
  }
  if (!['ready', 'blocked'].includes(result.status) || typeof result.summary !== 'string' || !result.summary.trim()) {
    throw new Error(`${label} 分析结果缺少合法 status/summary`)
  }
  if (!Array.isArray(result.applicableRules) || !result.applicableRules.every((item) =>
    item && typeof item.source === 'string' && item.source.trim() && typeof item.application === 'string' && item.application.trim())) {
    throw new Error(`${label} 分析结果 applicableRules 必须包含 source/application`)
  }
  if (!isNonEmptyStringArray(result.requirements)) {
    throw new Error(`${label} 分析结果 requirements 必须是字符串数组`)
  }
  // blockers 每项 { text, kind, sensitive, asks }（归类由模型交，lib/lark-analysis-blockers）；旧字符串形态照收、按 hard 归一。
  const blockers = normalizeAnalysisBlockers(result.blockers)
  if (!blockers || blockers.length !== result.blockers.length) {
    throw new Error(`${label} 分析结果 blockers 必须是 [{ text, kind, sensitive, asks }] 数组`)
  }
  if (result.status === 'blocked' && !blockers.length) {
    throw new Error(`${label} blocked 分析结果必须列出 blockers`)
  }
  const apiDocProblem = apiDocError(result.apiDoc)
  if (apiDocProblem) throw new Error(`${label} 分析结果 ${apiDocProblem}`)
  return { ...result, blockers }
}

// @指定负责人消息的前置意图分类。这里只决定是否进入任务队列，不承载任何实施结论。
// Claude CLI 的 --json-schema 结果会放在 envelope.result，且偶发地把完整
// JSON 包成 Markdown 代码围栏。只兼容“整段即 JSON”的窄形态；夹带解释文字仍拒绝。
const parseStructuredValue = (value, invalidMessage) => {
  if (typeof value !== 'string') return value
  try {
    const trimmed = value.trim()
    const fenced = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i)
    return JSON.parse(fenced ? fenced[1].trim() : trimmed)
  } catch (error) {
    throw new Error(`${invalidMessage}：${error.message}`)
  }
}

export const INTENT_DECISIONS = ['bug', 'requirement', 'api_reply', 'question', 'ignore']
export const INTENT_DELIVERABLES = ['change', 'verification', 'answer']
// 解读字段（11-19，docs/plan/plan-architecture-2026-11-19.md 不变式 1：人话只由模型理解一次，代码按结构化结果执行）：
//   control  对接着的那条任务（continues / 锚点）下的管理动作：close 结束 / 不做了、pause 先放着、reopen 结了又要做、progress 只是问进度或催；
//   command  负责人的指令（11-21 由 ops 扩成，docs/plan/plan-next-2026-11-20.md 第 2 步）：{ kind, env, when, projectId }。kind：
//            ship 发版（env + when: now | after_change）/ daily_pause · daily_resume · daily_send 日报停 / 恢复 / 发一份 / qa_run · qa_rerun
//            QA 用例实跑 / 重跑没过的 / correct 纠错（bot 已发的结论说错了）/ approve_scope 同意扩大修改范围 / premail_send 发 pre 邮件 /
//            recall 撤回 bot / 分身发出去的消息（撤哪条代码按结构定，lib/lark-recall-command）。
//            correct 另带 severity（aven 12-02，分身降级分轻重，lib/lark-twin-tally）：major 说错事实 / 许了不该许的承诺 / 越权替他拍板，其余 minor；没给为 null（记账时按重算）。
//            别人说的、问进度的填 null；身份由代码再核（lib/lark-intake-resolve commandOf）。旧结果只有 ops 的归一成 kind=ship。
//   needs    要做的事需要什么（11-21 第 3 步）：testData 要我们造测试数据 / browser 要页面视觉验证 / doc 要出一份给人的文档或点名找人 /
//            login 上下文给了能登录的账号。契约和提示块按它开（lib/lark-task-contract），原先是原话正则（造数 / 视觉 / 要文档 / 账号）。
//   replyClaims  reply 里有没有断言某环境上的状态（通了 / 修好了 / 有问题 / 对上了），有的话依据是哪条 bot 带时间的实测（source）；
//            断言了却没依据的，落地时整句换成不带断言的说法（lib/lark-intake-resolve，原先按句过 STATUS_CLAIM_RE）。
//   remind   要我们到某个时间提醒人（aven 11-24）：{ at 带时区的时间, who 被提醒的人名（发送人自己为 null）, text 到点说的那句 }，否则 null。
//   expects  对方要的是一句回话（reply）还是一份汇报（report）。
//   env      本条要在哪个环境做 / 答（aven 11-20 PR-02766：「正在 test 复测」并进 dev 联调单还跑 dev）：最新一句点名的为准，没点名沿用话题里
//            人最近点名的；不涉及环境 []。任务的 envTargets 以它为准（lib/lark-routes-intake intakeEnvTargets）。旧结果没有这个字段，归一成 null。
//   qaCases  QA 交来本需求的测试 / 冒烟用例文档、要我们照着过一遍（aven 12-07 PR-02653）：{ projectId, docUrl }，否则 null；落地走 lib/lark-qa-run（不是 command：发的人是 QA，不是负责人的指令）。
//   reading  先读局面（aven 11-19「不会分析上下文，张口就来、答非所问」）：这句对谁说、在做什么、接的是哪一句、对方现在等什么、事情眼下什么状况。
//            它是这条消息唯一的一份理解，往下传给执行器和出口（lib/lark-reading.mjs），不再各读各的。旧结果没有这块，归一成 null。
export const READING_TO = ['bot', 'principal', 'others']
export const READING_ACTS = ['ask', 'inform', 'instruct', 'manage', 'social']
const normalizeReading = (reading) => (reading && typeof reading === 'object' && READING_TO.includes(reading.to) && READING_ACTS.includes(reading.act)
  ? { to: reading.to, act: reading.act, refersTo: optionalLine(reading.refersTo, 120), wants: optionalLine(reading.wants, 80), state: optionalLine(reading.state, 120) }
  : null)
const optionalLine = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().replace(/\s+/g, ' ').slice(0, max) : null)
export const INTENT_CONTROLS = ['close', 'pause', 'reopen', 'progress']
export const INTENT_OPS_ENVS = ['dev', 'test', 'pre', 'uat', 'online']
export const INTENT_COMMAND_KINDS = ['ship', 'daily_pause', 'daily_resume', 'daily_send', 'qa_run', 'qa_rerun', 'correct', 'approve_scope', 'premail_send', 'recall', 'follow', 'bug_status']
// bug_status 能改成的处理状态（键同 lib/lark-bug-flow STATUS_KEYS，值从运行配置 bugTable 取）
export const BUG_STATUS_COMMAND_KEYS = ['notIssue', 'pending', 'inProgress', 'done', 'deployed', 'waiting']
export const CORRECTION_SEVERITIES = ['major', 'minor']
// 发版要有合法环境，when 缺省按 now；别的指令不带环境 / 时机。projectId 只收需求号形状（标识符，不是语义）。
const normalizeCommand = (command) => {
  if (!command || typeof command !== 'object' || !INTENT_COMMAND_KINDS.includes(command.kind)) return null
  const projectId = isProjectId(command.projectId) ? String(command.projectId).trim().toUpperCase() : null
  if (command.kind === 'correct') return { kind: 'correct', env: null, when: null, projectId, severity: CORRECTION_SEVERITIES.includes(command.severity) ? command.severity : null }
  if (command.kind === 'follow') return { kind: 'follow', env: null, when: null, projectId, until: optionalLine(command.until, 120) }
  if (command.kind === 'bug_status') return BUG_STATUS_COMMAND_KEYS.includes(command.status) ? { kind: 'bug_status', env: null, when: null, projectId, status: command.status } : null
  if (command.kind !== 'ship') return { kind: command.kind, env: null, when: null, projectId }
  return INTENT_OPS_ENVS.includes(command.env) ? { kind: 'ship', env: command.env, when: command.when === 'after_change' ? 'after_change' : 'now', projectId } : null
}
// 排空重启期间新旧代码并存、老审计回放：只有 ops 的结果按发版指令收。
const commandOfResult = (result) => (result.command !== undefined ? normalizeCommand(result.command) : normalizeCommand(result.ops ? { ...result.ops, kind: 'ship' } : null))
export const INTENT_NEEDS = ['testData', 'browser', 'doc', 'login']
const normalizeNeeds = (needs) => Object.fromEntries(INTENT_NEEDS.map((key) => [key, needs?.[key] === true]))
// 答 bot 的提问（lib/lark-ask，aven 11-26）：负责人私信里答了【bot 在等你答的问题】某一问才有；ask 是那一问的 id，value 是答案本身。
const normalizeAnswer = (answer) => (answer && typeof answer === 'object' && /^ask-[\w-]+$/.test(String(answer.ask || '').trim()) && optionalLine(answer.value, 80)
  ? { ask: String(answer.ask).trim(), value: optionalLine(answer.value, 80) }
  : null)
// 按时提醒（aven 11-24）：要我们到点提醒人才有；at 只收能解析的时间（能不能排、排给谁由 lib/lark-timed-remind 定）。
const normalizeRemind = (remind) => (remind && typeof remind === 'object' && Number.isFinite(Date.parse(String(remind.at || ''))) && optionalText(remind.text, 200)
  ? { at: String(remind.at).trim(), who: optionalLine(remind.who, 40), text: optionalText(remind.text, 200) }
  : null)
// 读消息时当场记的口径（aven 12-05 PR-02653，lib/lark-archive recordChatDecision）：key / text 都有才收；需求号、谁说的算由落地那一处核。
const normalizeArchiveDecision = (decision) => (decision && typeof decision === 'object' && optionalLine(decision.key, 80) && optionalText(decision.text, 300)
  ? { project: optionalLine(decision.project, 20), key: optionalLine(decision.key, 80), text: optionalText(decision.text, 300), supersedes: optionalLine(decision.supersedes, 160) }
  : null)
// QA 交来的用例文档（aven 12-07 PR-02653，lib/lark-qa-run）：需求号只收需求号形状（标识符），链接只收 http(s)；两样都没有不算。能不能开跑、谁说的算由落地那一处核（lib/lark-intake-resolve qaCasesOf）。
const normalizeQaCases = (value) => {
  if (!value || typeof value !== 'object') return null
  const projectId = isProjectId(value.projectId) ? String(value.projectId).trim().toUpperCase() : null
  const docUrl = /^https?:\/\/\S+$/.test(String(value.docUrl || '').trim()) ? String(value.docUrl).trim().slice(0, 300) : null
  return projectId || docUrl ? { projectId, docUrl } : null
}
const normalizeReplyClaims = (claims) => ({ asserts: claims?.asserts === true, source: optionalLine(claims?.source, 120) })
// 要动手的两类（bug / requirement）必须有交付物，模型漏填按改码收（11-21：原先由契约拿原话正则补 verification / change）。
const CHANGE_BY_DEFAULT = new Set(['bug', 'requirement'])
const normalizeEnv = (env) => (Array.isArray(env) ? [...new Set(env.filter((item) => INTENT_OPS_ENVS.includes(item)))] : null)
const optionalText = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null)

// 五类 + 交付物 + 接话字段（11-01 对话层）。旧三字段结果（bug / requirement / ignore + confidence + summary + reason）仍可解析，
// 新字段缺省归一成 null / false，老审计回放与排空重启期间新旧代码并存都不炸。
export const parseStructuredIntentResult = (value, executor = 'codex') => {
  const label = executorLabel(executor)
  const result = parseStructuredValue(value, `${label} 未返回合法意图分类结果`)
  if (!result || !INTENT_DECISIONS.includes(result.decision)) {
    throw new Error(`${label} 意图分类结果缺少合法 decision`)
  }
  if (!['high', 'medium', 'low'].includes(result.confidence)) {
    throw new Error(`${label} 意图分类结果缺少合法 confidence`)
  }
  if (typeof result.summary !== 'string' || !result.summary.trim()) {
    throw new Error(`${label} 意图分类结果缺少 summary`)
  }
  if (typeof result.reason !== 'string' || !result.reason.trim()) {
    throw new Error(`${label} 意图分类结果缺少 reason`)
  }
  if (result.deliverable != null && !INTENT_DELIVERABLES.includes(result.deliverable)) {
    throw new Error(`${label} 意图分类结果 deliverable 不合法：${result.deliverable}`)
  }
  if (result.forMe != null && typeof result.forMe !== 'boolean') {
    throw new Error(`${label} 意图分类结果 forMe 必须是布尔或 null`)
  }
  const { ops: _legacyOps, ...rest } = result
  return {
    ...rest,
    deliverable: result.deliverable ?? (CHANGE_BY_DEFAULT.has(result.decision) ? 'change' : null),
    forMe: result.forMe ?? null,
    selfAnswer: result.selfAnswer === true,
    botSelf: result.botSelf === true,
    social: result.social === true,
    emoji: emojiOf(result.emoji),
    reading: normalizeReading(result.reading),
    control: INTENT_CONTROLS.includes(result.control) ? result.control : null,
    command: commandOfResult(result),
    needs: normalizeNeeds(result.needs),
    replyClaims: normalizeReplyClaims(result.replyClaims),
    remind: normalizeRemind(result.remind),
    // 给模型看的名字是 askAnswer（aven 12-08：叫 answer 时前台约两成第一次把整份输出包进 answer 里交、被 schema 打回重交，多一轮、整份提示重发），
    // 下游（lib/lark-ask applyAnswer、intake）一律读 answer，只在这一处改名。
    answer: normalizeAnswer(result.askAnswer),
    // 在等的人回话是好了还是还在处理（lib/lark-wait-reply，只在材料带了【bot 在等他回】时有意义）
    waitReply: ['done', 'progress', 'other'].includes(result.waitReply) ? result.waitReply : null,
    // 还在处理时对方说的大概什么时候好（「明天」，lib/lark-wait-reply）：只收读得出的时间，到点由 lib/lark-wait-watch 去验
    waitEta: result.waitReply === 'progress' && Number.isFinite(Date.parse(String(result.waitEta || ''))) ? String(result.waitEta).trim() : null,
    archiveDecision: normalizeArchiveDecision(result.archiveDecision),
    qaCases: normalizeQaCases(result.qaCases),
    env: normalizeEnv(result.env),
    expects: result.expects === 'report' ? 'report' : result.expects === 'reply' ? 'reply' : null,
    reply: optionalText(result.reply, 200),
    continues: optionalText(result.continues, 80),
    relatedTaskId: optionalText(result.relatedTaskId, 80),
    topic: optionalText(result.topic, 40),
    waitsFor: optionalText(result.waitsFor, 120),
  }
}

export const TRIAGE_VERDICTS = ['frontend_fix', 'already_fixed_in_code', 'not_frontend', 'as_designed', 'needs_info']

// bug 修复前的只读分诊：决定「改不改代码」。非 frontend_fix 的判定会直接回群并跳过改代码，
// 所以必须带可核对的依据——没有依据的「不用改」和没有依据的「改了」一样不可信。
export const parseStructuredTriageResult = (value, executor = 'codex') => {
  const label = executorLabel(executor)
  const result = parseStructuredValue(value, `${label} 未返回合法分诊结果`)
  if (!result || !TRIAGE_VERDICTS.includes(result.verdict)) {
    throw new Error(`${label} 分诊结果缺少合法 verdict`)
  }
  if (typeof result.summary !== 'string' || !result.summary.trim()) {
    throw new Error(`${label} 分诊结果缺少 summary`)
  }
  for (const key of ['evidence', 'relatedCommits', 'questions']) {
    if (!isNonEmptyStringArray(result[key])) throw new Error(`${label} 分诊结果 ${key} 必须是字符串数组`)
  }
  if (result.verdict !== 'frontend_fix' && !result.evidence.length) {
    throw new Error(`${label} 分诊判定 ${result.verdict} 必须给出 evidence`)
  }
  if (result.verdict === 'needs_info' && !result.questions.length) {
    throw new Error(`${label} 分诊判定 needs_info 必须列出 questions`)
  }
  // 设计如此（aven 11-23，~/.ai-rules/rules/bug-triage.md）：要改 bug 表成「非缺陷」，必须带可核对的依据原文（PRD 原句 + 出处 / 群消息几点谁原话）。
  const basis = typeof result.basis === 'string' && result.basis.trim() ? result.basis.trim() : null
  if (result.verdict === 'as_designed' && !basis) {
    throw new Error(`${label} 分诊判定 as_designed 必须给出 basis（PRD 原句或群里确认的原话 + 出处）`)
  }
  // 被评论 @ 叫醒那一轮回到评论楼里的话（lib/lark-bug-mention-reply）；BUG-8370 12-01 分诊没这个字段，执行器把要贴的原话写进 nextStep，评论里只剩「原文已贴」
  const groupReply = typeof result.groupReply === 'string' && result.groupReply.trim() ? result.groupReply.trim() : null
  return { ...result, basis, groupReply }
}
