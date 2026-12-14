/**
 * 前台（docs/plan/plan-fast-accurate-cheap-2026-11-21.md 第 8 节第 4 步）：一个模型调用读懂这条 + 用 aven 的口吻写好要回的那句。
 * 提示怎么摆见 lib/lark-front-desk-prompt.mjs；这里管调用、读回结果、开关和前台记录。
 *
 * 每条要判的消息都走前台（11-24 切正式；旧分类器和 frontDesk.mode=off 退路 12-09 删了）：回话 say 就是发出去的那句，出口只做结构检查
 *（去向、@ 谁、断言凭据、不重复），不再走 lib/lark-voice 改写；每趟记一行进 runtime/lark-front-shadow.jsonl（frontRecordOf）。
 * 配置 runtime/lark-bot.local.json 的 frontDesk = { model, effort }：模型默认 Opus（claude-opus-5-5）、强度 medium（aven 11-21 定）。
 * 工作单（aven 12-08 判断标准收口，lib/lark-work-order）：前台按判断标准 §1–§5 填 workOrder，原样带进分类结果，落地在 lib/lark-intake-resolve。
 * 读回来：say {text, asserts, source} 映射回分类结果的 reply / replyClaims（下游语义不变），另记 voiced=true——这句是前台按 aven 口吻写好的成品。
 * 按需读（aven 11-23，docs/plan/plan-context-2026-11-23.md 2.2）：默认材料不够时前台自己读本条提示里【还能读什么】列的本机路径
 *（规则在 lib/lark-front-desk-prompt LOOKUP_RULES，目录在 lib/lark-readables）；读了什么记在结果的 lookups 里、落进影子记录。
 * 读的轮数有硬上限（FRONT_DESK_MAX_TURNS），超了 / 超时不算失败：同一条不带工具重跑一次，按已有的材料判断。
 * 回话断言了没依据（asserts=true、source 空）：打回前台重写一次（lib/lark-front-desk-prompt unsupportedSayNote）；再不行由原有的兜底规则处理
 *（lib/lark-intake-resolve unsupportedClaim，换成不带断言的说法、voiced 不再算数）。
 */

import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parseClaudeEnvelope, parseStructuredIntentResult } from './lark-ai-result.mjs'
import { CLAUDE_QUIET_ENV, claudeModelArgs, resolveClaudeSettingSources } from './lark-claude-args.mjs'
import { readPersona } from './lark-classify-prompt.mjs'
import { executorReadableDirs } from './lark-executor-dirs.mjs'
import { frontDeskModelOf } from './lark-front-desk-mode.mjs'
import { HANDLERS, SPEAKS, WHENS } from './lark-work-order.mjs'
import { MAX_SUBJECTS } from './lark-subject-keys.mjs'
import { LOOKUP_FOR, LOOKUP_MAX, buildFrontDeskSystemPrompt, buildFrontDeskUserPrompt, pickFixedExamples, unsupportedSayNote } from './lark-front-desk-prompt.mjs'
import { applyIntakeClassification, isReplyWithoutAt } from './lark-intake-resolve.mjs'
import { replayInputOf } from './lark-intake-replay.mjs'
import { larkBotRoot, larkFrontShadowPath } from './lark-paths.mjs'
import { loadVoiceExamples, loadVoiceGuide } from './lark-voice.mjs'
import { killGroup } from './lark-process-group.mjs'

export { FRONT_DESK_EFFORT, FRONT_DESK_MODEL, frontDeskModelOf } from './lark-front-desk-mode.mjs'
export const FRONT_SHADOW_PATH = larkFrontShadowPath
const FRONT_DESK_TIMEOUT_MS = Number(process.env.LARK_FRONT_DESK_TIMEOUT_MS || 120_000)
// 按需读的上限（docs/plan/plan-context-2026-11-23.md 2.2，11-23 实测 claude -p 2.1.322 能做到的）：
//   · 轮数：--max-turns。一轮 = 模型发一批工具调用；不读要 2 轮（交结构化输出也算一轮），读 n 轮要 n + 2。所以带 Read 的那一趟给 LOOKUP_MAX + 2。
//     一轮里并行读几个文件拦不住（只有提示里那句「合计最多读 4 次」管）；超了 claude 直接报 error_max_turns、没有输出。
//   · 时间：没有「读了几秒」的开关，只能给整趟设时限（带 Read 的那一趟 FRONT_DESK_READ_TIMEOUT_MS，平时一趟约 10 秒）。
//     时限从 claude 报 init（进程起来了）开始算，不从起进程算：11-24 17:20 那趟两个 claude 进程（旧分类器 + 前台）在自己开始计时前都卡了约 59 秒，
//     那段不是在读、杀掉重起只会再卡一遍。起进程到 init 另给 FRONT_DESK_STARTUP_TIMEOUT_MS。
//   · 计时器晚到：worker 的事件循环被同步调用占住（11-25 11:16 那趟是 bug 并行修复的 git cherry-pick，spawnSync 跑提交钩子约 45 秒），
//     解开后计时器先于「进程已退出」触发，把早已跑完的那趟当成超时扔掉、再不带工具重跑。所以进程交回了完整结果就用它，不管计时器响没响。
//   超轮数 / 超时都不算失败：不带工具重跑一次（NO_READ_MAX_TURNS），按已有的材料判断（lib/lark-front-desk-prompt NO_READ_NOTE）。
export const FRONT_DESK_MAX_TURNS = LOOKUP_MAX + 2
export const NO_READ_MAX_TURNS = 3
const FRONT_DESK_READ_TIMEOUT_MS = Number(process.env.LARK_FRONT_DESK_READ_TIMEOUT_MS || 45_000)
const FRONT_DESK_STARTUP_TIMEOUT_MS = Number(process.env.LARK_FRONT_DESK_STARTUP_TIMEOUT_MS || 60_000)

// 一次调用的 token 数（claude 信封 / 流里每条 assistant 消息的 usage）。cacheWrite1h / cacheWrite5m：写缓存按哪种时长记的（-p 写的是 1 小时）。
export const usageOf = (usage = {}) => ({
  input: usage.input_tokens ?? null,
  cacheWrite: usage.cache_creation_input_tokens ?? null,
  cacheRead: usage.cache_read_input_tokens ?? null,
  output: usage.output_tokens ?? null,
  cacheWrite1h: usage.cache_creation?.ephemeral_1h_input_tokens ?? null,
  cacheWrite5m: usage.cache_creation?.ephemeral_5m_input_tokens ?? null,
})
// 被杀掉的那趟没有信封：按流里已经回来的 assistant 消息加总（同一条消息分几块回来，按消息 id 去重）。一条都没有返回 null。
export const partialUsageOf = (messages) => {
  const list = [...messages.values()]
  if (!list.length) return null
  const sum = (key) => list.reduce((acc, u) => acc + (Number(u?.[key]) || 0), 0)
  return { input: sum('input_tokens'), cacheWrite: sum('cache_creation_input_tokens'), cacheRead: sum('cache_read_input_tokens'), output: sum('output_tokens'), partial: true }
}

// 前台的输出 schema：分类结果那份（schemas/lark-intent-classification.schema.json，唯一一份）去掉 reply / replyClaims / waitsFor，
// 加 workOrder（判断标准每问一个结论；waitsFor 由 workOrder.waitFor 派生，不让模型写两遍）、lookups，末尾加 say。
// say 放最后：先读局面、判完字段，再写那句话。
const INTENT_SCHEMA_PATH = join(larkBotRoot, 'schemas', 'lark-intent-classification.schema.json')
export const SAY_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['text', 'asserts', 'source'],
  properties: { text: { type: ['string', 'null'], maxLength: 200 }, asserts: { type: 'boolean' }, source: { type: ['string', 'null'], maxLength: 120 } },
})
// lookups：这一趟读了什么（按需读，lib/lark-front-desk-prompt LOOKUP_RULES）。放在 say 前面：先判、先读，最后写那句话。
export const LOOKUPS_SCHEMA = Object.freeze({
  type: 'array',
  maxItems: 8,
  items: { type: 'object', additionalProperties: false, required: ['path', 'for'], properties: { path: { type: 'string', maxLength: 300 }, for: { type: 'string', enum: [...LOOKUP_FOR] } } },
})
const nullable = (schema) => ({ ...schema, type: [schema.type, 'null'] })
// subjects：等的是哪几件事（事项键 type:key，只能从本条的【事项键候选】里挑，没有填 null；落地按候选核，lib/lark-work-order waitForOf，aven 12-09）。
const WAIT_FOR_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['who', 'what', 'subjects'],
  properties: { who: { type: ['string', 'null'], maxLength: 60 }, what: { type: ['string', 'null'], maxLength: 200 }, subjects: { type: ['array', 'null'], maxItems: MAX_SUBJECTS, items: { type: 'string', maxLength: 170 } } },
})
// workOrder：取值与 lib/lark-work-order 同一份（HANDLERS / WHENS / SPEAKS）；project 是字符串（候选里的号 / "none"）或 null，核候选在落地时做。
export const WORK_ORDER_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['handler', 'project', 'when', 'waitFor', 'speak', 'owes'],
  properties: {
    handler: { type: ['string', 'null'], enum: [...HANDLERS, null] },
    project: { type: ['string', 'null'], maxLength: 20 },
    when: { type: ['string', 'null'], enum: [...WHENS, null] },
    waitFor: nullable(WAIT_FOR_SCHEMA),
    speak: { type: ['string', 'null'], enum: [...SPEAKS, null] },
    owes: { type: ['object', 'null'], additionalProperties: false, required: ['todo', 'when', 'waitFor'], properties: { todo: { type: 'string', maxLength: 200 }, when: { type: 'string', enum: [...WHENS] }, waitFor: nullable(WAIT_FOR_SCHEMA) } },
  },
})
const DROPPED = new Set(['reply', 'replyClaims', 'waitsFor'])
export const frontDeskSchemaOf = (intentSchema) => {
  const { $schema: _meta, properties, required, ...rest } = intentSchema
  const keep = Object.keys(properties).filter((key) => !DROPPED.has(key))
  return {
    ...rest,
    title: 'Lark front desk: reading + work order + the reply in aven\'s voice',
    required: [...required.filter((key) => keep.includes(key)), 'workOrder', 'lookups', 'say'],
    properties: { ...Object.fromEntries(keep.map((key) => [key, properties[key]])), workOrder: WORK_ORDER_SCHEMA, lookups: LOOKUPS_SCHEMA, say: SAY_SCHEMA },
  }
}
let schemaTextCache = null
const frontDeskSchemaText = () => (schemaTextCache ||= JSON.stringify(frontDeskSchemaOf(JSON.parse(readFileSync(INTENT_SCHEMA_PATH, 'utf8')))))
// 会话版（lib/lark-group-session）：同一份字段，多一个 answered（这一趟已经答完），排在 say 前面。
export const sessionSchemaText = () => {
  const { properties: { say, ...properties }, required, ...rest } = JSON.parse(frontDeskSchemaText())
  return JSON.stringify({ ...rest, required: [...required.filter((key) => key !== 'say'), 'answered', 'say'], properties: { ...properties, answered: { type: 'boolean' }, say } })
}

// 前台的原始输出 → 分类结果（与分类器同形，下游一律读 reply / replyClaims）+ voiced。
// lookups 收口：只留形状对的（path 字符串、for 是四问之一）。
export const lookupsOf = (list) => (Array.isArray(list) ? list : []).filter((item) => typeof item?.path === 'string' && item.path.trim() && LOOKUP_FOR.includes(item.for)).map((item) => ({ path: item.path.trim().slice(0, 300), for: item.for }))
// workOrder 原样带着（形状在落地时由 lib/lark-work-order normalizeWorkOrder 收口、核候选）；waitsFor（只展示）按 workOrder.waitFor 拼一句。
const waitsForOf = (workOrder) => {
  if (workOrder?.when !== 'after') return null
  const who = typeof workOrder.waitFor?.who === 'string' ? workOrder.waitFor.who.trim() : ''
  const what = typeof workOrder.waitFor?.what === 'string' ? workOrder.waitFor.what.trim() : ''
  return [who, what].filter(Boolean).join('：') || null
}
export const classificationOfFront = (raw, executor = 'claude') => {
  const { say, lookups, workOrder, ...rest } = raw && typeof raw === 'object' ? raw : {}
  const text = typeof say?.text === 'string' && say.text.trim() ? say.text.trim() : null
  const order = workOrder && typeof workOrder === 'object' ? workOrder : null
  const cls = parseStructuredIntentResult({ ...rest, waitsFor: waitsForOf(order), reply: text, replyClaims: { asserts: say?.asserts === true, source: say?.source ?? null } }, executor)
  return { ...cls, voiced: true, lookups: lookupsOf(lookups), workOrder: order }
}
export const unsupported = (cls) => cls?.replyClaims?.asserts === true && !cls.replyClaims.source && Boolean(cls.reply)

// 读法跟着 persona 文件走（lib/lark-voice 按 mtime 缓存），系统层逐字稳定。
// deps.readables(task)：【还能读什么】的目录（回放指到 fixture 目录）；noRead：这一趟不许读（读超限后的重跑）。
export const frontDeskPrompts = ({ task, localConfig = {}, retryNote = null, noRead = false, session = null, deps = {} }) => {
  const guide = (deps.guide || loadVoiceGuide)()
  const examples = (deps.examples || loadVoiceExamples)()
  const fixedExamples = pickFixedExamples({ examples })
  const persona = deps.persona !== undefined ? deps.persona : readPersona()
  const system = buildFrontDeskSystemPrompt({ localConfig, guide, fixedExamples, persona, session, ...(deps.capabilities !== undefined ? { capabilities: deps.capabilities } : {}) })
  const user = buildFrontDeskUserPrompt(task, { localConfig, examples, fixedExamples, retryNote, noRead, ...(deps.readables ? { readables: deps.readables(task) } : {}) })
  return { system, user }
}

// 一趟 claude -p：严格只读（只有 Read 一个工具，dontAsk 下只读得到工作目录和 --add-dir 里的文件、含附件截图），系统层走 --system-prompt（替掉自带的那份；跨消息逐字相同、吃提示缓存）。
// 和分类器不同：不关提示缓存（分类器关了是因为单发提示下次读不到；前台的系统层每条都一样，第二条起就是缓存读）。
// noRead：不带工具（读超限后的重跑）。带 Read 的那一趟有轮数上限和较短的时限；超了以 error.code = 'max_turns' / 'timeout' 拒绝，
// 由 runFrontDesk 不带工具重跑（错误带 phase：startup 起不来 / read 起来后跑超了，和已经回来的 usage）。
// 返回 { raw, ms, usd, usage, turns, timing: { startMs 起进程到 init, cliMs claude 自己记的整趟, apiMs }, lateTimer? }。
// 输出用 stream-json：拿 init 的时刻和被杀那趟已经花掉的 token；最后一行 result 就是原来的信封。
export const callFrontDesk = ({ system, user, localConfig = {}, signal = null, noRead = false, timeoutMs = noRead ? FRONT_DESK_TIMEOUT_MS : FRONT_DESK_READ_TIMEOUT_MS, startupTimeoutMs = FRONT_DESK_STARTUP_TIMEOUT_MS, maxTurns = noRead ? NO_READ_MAX_TURNS : FRONT_DESK_MAX_TURNS, spawnImpl = spawn, bin = process.env.LARK_CLAUDE_BIN || 'claude' }) => new Promise((resolve, reject) => {
  if (process.env.NODE_TEST_CONTEXT && spawnImpl === spawn) return reject(new Error('单测进程不起真模型'))
  const { model, effort } = frontDeskModelOf(localConfig)
  const settingSources = resolveClaudeSettingSources(localConfig).value
  const dirs = executorReadableDirs()
  const args = [
    // 只读靠工具清单（只有 Read）+ dontAsk（工作目录和 --add-dir 之外的读一律拒、不问；plan 模式反倒放行 ~/ 下任意文件，12-09 实测）。
    // 不用 plan 模式还因为它往每趟消息里注入约 4k 字的「写计划文件、派 Explore / Plan 子代理、最后调 ExitPlanMode」说明：
    // 前台一样都用不上，每趟白吃约 1.6k token，还和「只交结构化结果」打架。
    '-p', '--safe-mode', '--permission-mode', 'dontAsk', '--tools', noRead ? '' : 'Read', '--max-turns', String(maxTurns),
    ...claudeModelArgs({ model, effort }),
    '--strict-mcp-config', ...(settingSources ? ['--setting-sources', settingSources] : []),
    // --add-dir 是变长参数：后面必须紧跟另一个 -- 选项
    ...(dirs.length ? ['--add-dir', ...dirs] : []),
    '--no-session-persistence',
    // 整个替掉 Claude Code 自带的系统提示（12-09）：前台只读、只交结构化结果，那份写代码用的说明用不上，每趟多约 2k token。
    '--system-prompt', system,
    '--json-schema', frontDeskSchemaText(),
    '--output-format', 'stream-json', '--verbose',
  ]
  const { DISABLE_PROMPT_CACHING: _off, ...inherited } = process.env
  const env = { ...inherited, ...CLAUDE_QUIET_ENV }
  const started = Date.now()
  const child = spawnImpl(bin, args, { cwd: larkBotRoot, stdio: ['pipe', 'pipe', 'pipe'], env, detached: true })
  let stdout = ''
  let stderr = ''
  let pending = ''
  let startMs = null
  const messages = new Map()
  const kill = () => killGroup(child, 'SIGTERM')
  let timedOut = null
  let timer = setTimeout(() => { timedOut = 'startup'; kill() }, startupTimeoutMs)
  const fail = (error, code = null) => reject(Object.assign(error, { ms: Date.now() - started, startMs, ...(code ? { code } : {}), ...(timedOut ? { phase: timedOut, usage: partialUsageOf(messages) } : {}) }))
  const onAbort = () => kill()
  signal?.addEventListener?.('abort', onAbort, { once: true })
  const onEvent = (line) => {
    if (!line.startsWith('{')) return
    let event
    try { event = JSON.parse(line) } catch { return }
    if (event.type === 'system' && event.subtype === 'init' && startMs === null && !timedOut) {
      startMs = Date.now() - started
      clearTimeout(timer)
      timer = setTimeout(() => { timedOut = 'read'; kill() }, timeoutMs)
    }
    if (event.type === 'assistant' && event.message?.usage) messages.set(event.message.id || messages.size, event.message.usage)
  }
  child.stdout.on('data', (chunk) => {
    stdout += chunk
    pending += chunk
    let at
    while ((at = pending.indexOf('\n')) >= 0) { onEvent(pending.slice(0, at).trim()); pending = pending.slice(at + 1) }
  })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.on('error', (error) => { clearTimeout(timer); reject(error) })
  child.on('close', (code) => {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
    let envelope = null
    try { envelope = parseClaudeEnvelope(stdout) } catch { envelope = null }
    // 进程交回了完整结果就用它：计时器晚到（事件循环被占住）时，那一趟其实早跑完了。
    const done = envelope?.type === 'result' || envelope?.subtype === 'success'
    const finished = done && !envelope.is_error && envelope.subtype !== 'error_max_turns' && (envelope.structured_output != null || envelope.result)
    if (timedOut && !finished) {
      return fail(new Error(timedOut === 'startup' ? `前台 ${Math.round(startupTimeoutMs / 1000)} 秒没起来` : `前台 ${Math.round(timeoutMs / 1000)} 秒没跑完`), 'timeout')
    }
    try {
      if (!envelope) throw new Error('no envelope')
      if (envelope.subtype === 'error_max_turns') return fail(new Error(`前台读超了轮数（上限 ${maxTurns}）`), 'max_turns')
      if ((code !== 0 && !timedOut) || envelope.is_error) throw new Error(`claude 退出 ${code}：${String(envelope.result || stderr).slice(0, 200)}`)
      const raw = envelope.structured_output ?? JSON.parse(envelope.result)
      resolve({
        raw, ms: Date.now() - started, turns: envelope.num_turns ?? null, apiMs: envelope.duration_api_ms ?? null, usd: Number(envelope.total_cost_usd) || 0, usage: usageOf(envelope.usage || {}),
        timing: { startMs, cliMs: envelope.duration_ms ?? null, apiMs: envelope.duration_api_ms ?? null },
        ...(timedOut ? { lateTimer: true } : {}),
      })
    } catch (error) {
      fail(error.message?.startsWith('claude 退出') ? error : new Error(`前台输出读不了（退出 ${code}）：${(stderr || stdout).slice(-200)}`))
    }
  })
  child.stdin.end(user)
})

// 跑一次前台：读回分类结果；回话断言没依据的打回重写一次。返回 { classification, ms, usd, calls, retried, usage, turns, readOverrun }。
// 按需读超了轮数 / 超时（callFrontDesk 以 code 拒绝）：不算失败，同一条不带工具重跑一次、按已有的材料判断；readOverrun 记是哪种。
export const runFrontDesk = async ({ task, localConfig = {}, signal = null, deps = {} }) => {
  const call = deps.call || callFrontDesk
  const attempt = async (retryNote = null) => {
    try {
      return await call({ ...frontDeskPrompts({ task, localConfig, retryNote, deps }), localConfig, signal })
    } catch (error) {
      if (!['max_turns', 'timeout'].includes(error?.code) || signal?.aborted) throw error
      console.warn(`[lark-worker] ${task?.id || ''} ${error.message}，不带工具重跑一次、按已有的材料判断`)
      const plain = await call({ ...frontDeskPrompts({ task, localConfig, retryNote, noRead: true, deps }), localConfig, signal, noRead: true })
      // 被杀那趟已经花掉的 token 也记上（usage 数组里排在重跑那趟前面）。
      return { ...plain, ms: plain.ms + (error.ms || 0), readOverrun: error.code, ...(error.phase ? { overrunPhase: error.phase } : {}), killedUsage: error.usage || null, killedStartMs: error.startMs ?? null }
    }
  }
  const one = await attempt()
  let classification = classificationOfFront(one.raw)
  let total = {
    ms: one.ms, usd: one.usd, calls: 1, usage: [...(one.killedUsage ? [one.killedUsage] : []), one.usage], turns: one.turns ?? null,
    ...(one.readOverrun ? { readOverrun: one.readOverrun, ...(one.overrunPhase ? { overrunPhase: one.overrunPhase } : {}), killedStartMs: one.killedStartMs } : {}),
    ...(one.timing ? { timing: one.timing } : {}), ...(one.lateTimer ? { lateTimer: true } : {}),
  }
  if (unsupported(classification)) {
    try {
      const two = await attempt(unsupportedSayNote(classification.reply))
      const rewritten = classificationOfFront(two.raw)
      total = { ...total, ms: total.ms + two.ms, usd: total.usd + two.usd, calls: 2, usage: [...total.usage, ...(two.killedUsage ? [two.killedUsage] : []), two.usage] }
      classification = { ...rewritten, lookups: [...(classification.lookups || []), ...(rewritten.lookups || [])], sayRetried: { first: classification.reply } }
    } catch (error) {
      console.warn(`[lark-worker] 前台重写回话失败（用第一版，交兜底规则）：${String(error?.message || error).slice(0, 160)}`)
    }
  }
  return { classification, ...total, retried: total.calls > 1 }
}

// ── 影子对比 ──────────────────────────────────────────────

// 这条分类结果落地会是什么动作（不碰任务库：在副本上跑 lib/lark-intake-resolve 的落地规则，并入哪张单要看库，不算）。纯函数。
export const intakeActionOf = (task, cls) => {
  if (!cls) return 'error'
  const copy = JSON.parse(JSON.stringify(task || {}))
  const out = applyIntakeClassification(copy, { classification: cls, lookup: () => null })
  if (out.ops) return `ops:${out.command}`
  if (out.command) return `command:${out.command}`
  if (out.qaCases) return 'qa_cases'
  if (out.control) return `control:${out.control}`
  if (out.selfAnswer) return 'self_answer'
  if (out.askBack) return 'ask_back'
  if (out.actionable) return `start:${cls.deliverable || '-'}`
  if (out.suspected) return 'suspected'
  // 前台没话（voiced 且 reply 空）或挑了表情没写话的「记下了」「不用处理」只贴表情（lib/lark-routes-intake quiet）。
  const quiet = (cls.voiced === true || Boolean(cls.emoji)) && !cls.reply
  if (out.recordOnly) return quiet ? 'react' : 'noted'
  if (copy.privateOrigin) return 'principal_instruction'
  if (task?.addressedToBot && !isReplyWithoutAt(task)) return cls.social === true || quiet ? 'react' : 'noted'
  return 'silent'
}

// 前台记录里留哪些字段（对比脚本按这几个比；老的影子记录 old / new 两边也是这几个）。
const sideOf = (cls) => (cls
  ? { lookups: cls.lookups || [], reading: cls.reading, decision: cls.decision, confidence: cls.confidence, deliverable: cls.deliverable, control: cls.control, command: cls.command, expects: cls.expects, social: cls.social, selfAnswer: cls.selfAnswer, continues: cls.continues, env: cls.env, needs: cls.needs, reply: cls.reply, emoji: cls.emoji ?? null, answer: cls.answer ?? null, qaCases: cls.qaCases ?? null, replyClaims: cls.replyClaims, summary: cls.summary }
  : null)

// 旧分类器那一趟的花费：执行器把 claude 的 json 信封原样记进审计日志，取最后一个（回放脚本跑旧分类器那一边用，mode=off 回退期留着）。
export const lastEnvelopeCost = (logPath) => {
  try {
    const text = readFileSync(logPath, 'utf8')
    const usd = [...text.matchAll(/"total_cost_usd":([0-9.]+)/g)].at(-1)?.[1]
    const apiMs = [...text.matchAll(/"duration_api_ms":([0-9]+)/g)].at(-1)?.[1]
    return { usd: usd ? Number(usd) : null, apiMs: apiMs ? Number(apiMs) : null }
  } catch {
    return { usd: null, apiMs: null }
  }
}

export const appendFrontShadow = (record, { path = null } = {}) => {
  if (!path && process.env.NODE_TEST_CONTEXT) return
  try {
    appendFileSync(path || FRONT_SHADOW_PATH, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  } catch (error) {
    console.warn(`[lark-worker] 前台记录写入失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
  }
}

// 前台记录（11-24 切正式后：原来的影子对比只剩前台这一边）：每趟前台记一行进 runtime/lark-front-shadow.jsonl（文件名沿用，老记录还在里面），
// 「读上下文」统计的按需读次数（lib/lark-context-metrics）和 scripts/lark-front-shadow-report.mjs 都读它。纯函数 + 追加写。
export const frontRecordOf = ({ task, result = null, error = null, startedAt, localConfig = {} }) => ({
  at: new Date().toISOString(),
  startedAt,
  id: task.id,
  epoch: task.epoch || 0,
  chatId: task.chatId || null,
  chatType: task.chatType || null,
  trigger: task.intake?.trigger || null,
  fromPrincipal: task.fromPrincipal === true,
  operatorName: task.operatorName || null,
  messageCreatedAt: task.messageCreatedAt || null,
  createdAt: task.createdAt || null,
  // 全文 + 能回放的输入（aven 12-08：出了乌龙原样冻结成题，lib/lark-fixture-candidates；原来只存前 1500 字）。
  text: String(task.text || ''),
  input: replayInputOf(task),
  new: error
    ? { action: 'error', error: String(error?.message || error).slice(0, 300), ...frontDeskModelOf(localConfig) }
    : { ...sideOf(result.classification), action: intakeActionOf(task, result.classification), ms: result.ms, usd: result.usd, calls: result.calls, turns: result.turns ?? null, ...(result.via ? { via: result.via } : {}), ...(result.readOverrun ? { readOverrun: result.readOverrun, overrunPhase: result.overrunPhase || null, killedStartMs: result.killedStartMs ?? null } : {}), ...(result.timing ? { timing: result.timing } : {}), ...(result.lateTimer ? { lateTimer: true } : {}), usage: result.usage, sayRetried: result.classification.sayRetried || null, ...frontDeskModelOf(localConfig) },
})
