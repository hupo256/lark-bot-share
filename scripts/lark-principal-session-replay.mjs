#!/usr/bin/env node
/**
 * 负责人私信会话的回放台（docs/plan/plan-principal-session-2026-12-10.md，上线前验收）：把 aven 真发过的私信，放回「刚收到那一刻」的材料里，让新路从头办一遍。
 * 绝不真发：对外脚本全是只记录的假件（scripts/principal-replay/fake-tool），进程关在 sandbox-exec 里，读不到真仓库 / 真缓存 / 答案，连不上线上网关。
 *
 *   node scripts/lark-principal-session-replay.mjs --list                          题目清单（不含原文）
 *   node scripts/lark-principal-session-replay.mjs --prefetch                      把消息里链接的飞书文档取到本机（只读，开跑前一次）
 *   node scripts/lark-principal-session-replay.mjs --core <核心模块所在的工作区>     全部题（要起真模型、花钱）
 *   node scripts/lark-principal-session-replay.mjs --only c3,bug-8592 --conc 2     只跑某几题 / 几题一起跑（缺省 3）
 *   node scripts/lark-principal-session-replay.mjs --fake-core good|idle --fake-judge   假件跑通整条流程，不起模型
 *   node scripts/lark-principal-session-replay.mjs --rejudge <轮次>                 改了答案 / 判分后，用存下的记录重判，不重跑
 *   其余：--run <轮次名>  --judge-model <模型>（缺省 sonnet）  --timeout <每步分钟>（缺省 15）  --keep（留着沙盒里的业务仓）
 *
 * 题目清单在 scripts/principal-replay/cases.json（不含原文）；答案、文档、每轮结果在 ~/.bug-replay-runs/principal-session-1210/replay/（有真实聊天，不进仓库）。
 * 怎么算过见 scripts/principal-replay/judge.mjs：代码看实际动作，代码判不了的几条另起一趟模型，只给它答案和记录。
 * 退出码：0 全过 / 1 有不过或判不了 / 2 参数或材料不对。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { callClaudeJson } from '../lib/lark-claude-json.mjs'
import { larkBotRoot } from '../lib/lark-paths.mjs'
import { isControlActiveStatus } from '../lib/lark-task-status.mjs'
import { CLAIM_RULE, VERDICT, actionLine, buildJudgePrompt, judgeStep, readJudgement, worstOf } from './principal-replay/judge.mjs'
import { cutByAt, draftsOf, dropOldReplies, mirrorAsOf, readJsonl, readMirrorRows, taskOf, writeRuntime } from './principal-replay/materials.mjs'
import { prepareBaseRepo, prepareSandbox, refreshSandbox, runInSandbox, runsHome } from './principal-replay/sandbox.mjs'

const CASES_PATH = fileURLToPath(new URL('./principal-replay/cases.json', import.meta.url))
const STORE = join(runsHome, 'principal-session-1210', 'replay')
const DOCS_DIR = join(STORE, 'docs')
const REAL_RUNTIME = process.env.REPLAY_REAL_RUNTIME || join(homedir(), 'github', 'lark-bot', 'runtime')
const PRINCIPAL_ID = 'ou_00000000000000000000000000000004'
const DM_CHAT = 'oc_00000000000000000000000000000005'
const LEDGERS = ['lark-twin-shadow.jsonl', 'lark-twin-observations.jsonl', 'lark-front-shadow.jsonl', 'lark-decisions.jsonl', 'lark-corrections.jsonl', 'lark-latency.jsonl']

const VALUES = { '--only': 'only', '--conc': 'conc', '--core': 'core', '--fake-core': 'fakeCore', '--run': 'run', '--rejudge': 'rejudge', '--judge-model': 'judgeModel', '--timeout': 'timeout' }
const SWITCHES = { '--list': 'list', '--prefetch': 'prefetch', '--fake-judge': 'fakeJudge', '--keep': 'keep' }

/** 参数 → 选项或 { error }。纯函数。 */
export const parseReplayArgs = (argv = [], ids = []) => {
  const out = { only: null, conc: 3, core: null, fakeCore: null, run: null, rejudge: null, judgeModel: 'sonnet', timeout: 15, list: false, prefetch: false, fakeJudge: false, keep: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (SWITCHES[arg]) out[SWITCHES[arg]] = true
    else if (VALUES[arg]) {
      const value = argv[(i += 1)]
      if (!value || value.startsWith('--')) return { error: `${arg} 后面要跟值` }
      out[VALUES[arg]] = value
    } else return { error: `不认识的参数：${arg}` }
  }
  if (out.only) {
    out.only = out.only.split(',').filter(Boolean)
    const strange = out.only.filter((id) => !ids.includes(id))
    if (strange.length) return { error: `没有这几道题：${strange.join('、')}` }
  }
  for (const key of ['conc', 'timeout']) {
    out[key] = Number(out[key])
    if (!(out[key] > 0)) return { error: `--${key} 要是正数` }
  }
  if (out.fakeCore && !['good', 'idle'].includes(out.fakeCore)) return { error: '--fake-core 只认 good / idle' }
  if (out.fakeCore && out.core) return { error: '--fake-core 和 --core 只能给一个' }
  return out
}

/** 一轮的汇总行。纯函数。 */
export const summarizeRun = (cases) => {
  const count = (verdict) => cases.filter((item) => item.verdict === verdict).length
  const sum = (key) => cases.reduce((total, item) => total + item.steps.reduce((n, step) => n + (step[key] || 0), 0), 0)
  return { total: cases.length, pass: count(VERDICT.pass), fail: count(VERDICT.fail), unknown: count(VERDICT.unknown), usd: sum('usd'), judgeUsd: sum('judgeUsd') }
}

export const renderRun = (cases) => {
  const money = (value) => (value === null || value === undefined ? '没有' : `$${value.toFixed(2)}`)
  const total = summarizeRun(cases)
  return [
    ...cases.flatMap((item) => [
      `${item.verdict}  ${item.id}${item.steps.length > 1 ? `（连着 ${item.steps.length} 句）` : ''}${item.leaks?.length ? '  可能泄题' : ''}`,
      ...item.steps.map((step, i) => `    ${item.steps.length > 1 ? `第 ${i + 1} 句 ${step.verdict}  ` : ''}${Math.round((step.ms || 0) / 1000)}s  ${money(step.usd)}  ${step.act || '—'}${step.resumed ? '  续会话' : ''}  动作：${step.actions.join('；') || '没有'}${step.why.length ? `\n        ${step.why.join('\n        ')}` : ''}`),
    ]),
    `共 ${total.total} 题：过 ${total.pass}、不过 ${total.fail}、判不了 ${total.unknown}；会话花 ${money(total.usd)}，判分花 ${money(total.judgeUsd)}`,
  ].join('\n')
}

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const writeJson = (path, value) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}
const isoOf = (ms) => new Date(ms).toISOString()
const dayFile = (ms) => `${isoOf(ms).slice(0, 10)}.jsonl`
const prefixed = (id) => (line) => console.log(`[${id}] ${line}`)

const pool = async (items, size, worker) => {
  const queue = [...items]
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
    while (queue.length) await worker(queue.shift())
  }))
}

// 线上数据只读一遍，各题各自按时间截。
const loadReal = () => ({
  mirror: readMirrorRows(join(REAL_RUNTIME, 'lark-msg-mirror')),
  outbox: readdirSync(join(REAL_RUNTIME, 'lark-outbox')).filter((name) => name.endsWith('.jsonl')).flatMap((name) => readJsonl(join(REAL_RUNTIME, 'lark-outbox', name))),
  ledgers: Object.fromEntries(LEDGERS.map((name) => [name, readJsonl(join(REAL_RUNTIME, name))])),
  tasks: readdirSync(join(REAL_RUNTIME, 'lark-tasks')).filter((name) => name.endsWith('.json')).flatMap((name) => {
    try {
      return [readJson(join(REAL_RUNTIME, 'lark-tasks', name))]
    } catch {
      return []
    }
  }),
})

const messageOf = (real, id) => {
  const rows = real.mirror.filter((row) => row.id === id && row.content)
  if (!rows.length) throw new Error(`镜像里没有这条消息：${id}`)
  return { ...rows[0], reply_to: rows.find((row) => row.reply_to)?.reply_to || null, root_id: rows.find((row) => row.root_id)?.root_id || null }
}

/** 某一句时的材料。prior = 同一串里前几句跑完的 { message, run, actions }。 */
const materialsAt = ({ real, message, prior, extra }) => {
  const t = message.ct
  const stepIds = prior.map((item) => item.message.id)
  const quotedIds = [...prior.map((item) => item.message.reply_to), message.reply_to].filter(Boolean)
  const cut = dropOldReplies({ mirror: mirrorAsOf(real.mirror, t), outbox: cutByAt(real.outbox, t), stepIds, quotedIds })
  const own = prior.flatMap(({ message: said, run, actions }, i) => {
    const next = prior[i + 1]?.message.ct ?? t
    const at = Math.min(said.ct + 30_000, next - 1000)
    const rows = [
      ...(run?.outcome?.reply ? [{ id: `om_x100breplay${i}dmreply00000`, chat: DM_CHAT, text: run.outcome.reply, reply: said.id }] : []),
      ...actions.filter((item) => item.ok && item.messageId && item.chat).map((item) => ({ id: item.messageId, chat: item.chat === 'principal' ? DM_CHAT : item.chat, text: item.text, reply: item.reply })),
    ]
    return rows.map((row) => ({ ...row, at, taskId: said.id }))
  })
  const mirror = [...cut.mirror, ...own.map((row) => ({ id: row.id, chat: row.chat, type: 'post', content: row.text, ct: row.at, sid: null, st: 'app', mentions: [], reply_to: row.reply, root_id: row.reply, thread_id: null, src: 'own', at: row.at, dir: row.chat, file: dayFile(row.at) }))].sort((a, b) => a.ct - b.ct)
  // 他这句引用的是老路那句话：当成前一句那张单发出去的（新路上就是它发的），会话才认得出该续哪一段
  const last = prior.at(-1)?.message
  const linked = last && message.reply_to
    ? [{ at: isoOf(Math.max(last.ct + 1000, (cut.mirror.find((row) => row.id === message.reply_to)?.ct || last.ct))), chatId: PRINCIPAL_ID, taskId: last.id, topic: null, phase: 'principal_reply', to: PRINCIPAL_ID, mentions: [], text: cut.mirror.find((row) => row.id === message.reply_to)?.content || '', messageId: message.reply_to }]
    : []
  const outbox = [
    ...cut.outbox.filter((row) => !(linked.length && row.messageId === message.reply_to)), ...linked,
    ...own.map((row) => ({ at: isoOf(row.at), chatId: row.chat === DM_CHAT ? PRINCIPAL_ID : row.chat, taskId: row.taskId, topic: null, phase: row.chat === DM_CHAT ? 'principal_reply' : 'session_say', to: null, mentions: [], text: row.text, messageId: row.id })),
  ]
  const ledgers = Object.fromEntries(Object.entries(real.ledgers).map(([name, rows]) => [name, cutByAt(rows, t).filter((row) => !stepIds.includes(row.id) && !stepIds.includes(row.messageId) && !stepIds.includes(row.taskId))]))
  const byId = new Map(mirror.map((row) => [row.id, row]))
  const quoted = message.reply_to ? byId.get(message.reply_to) || null : null
  const history = mirror.filter((row) => [DM_CHAT, PRINCIPAL_ID].includes(row.dir))
  const handled = new Set(prior.flatMap((item) => item.actions).filter((item) => item.ok && ['drop', 'release'].includes(item.kind)).map((item) => item.id))
  const drafts = draftsOf({ events: real.ledgers['lark-twin-shadow.jsonl'], t, extra: extra.drafts || [], askedOf: (id) => byId.get(id)?.content || '' }).filter((item) => !handled.has(item.id))
  const tasks = real.tasks.filter((task) => Date.parse(task.updatedAt || task.createdAt || '') < t && isControlActiveStatus(task.status))
    .map((task) => ({ id: task.id, summary: task.summary || null, project: task.project || null, status: task.status, createdAt: task.createdAt }))
  const known = {
    chats: [...new Set([...mirror.map((row) => row.dir), ...drafts.map((item) => item.chatId), ...ledgers['lark-twin-observations.jsonl'].map((row) => row.chatId)].filter((id) => String(id || '').startsWith('oc_')))],
    messages: Object.fromEntries([
      ...ledgers['lark-twin-shadow.jsonl'].filter((row) => row.chatId).map((row) => [row.id, row.chatId]),
      ...ledgers['lark-twin-observations.jsonl'].map((row) => [row.messageId, row.chatId]),
      ...mirror.map((row) => [row.id, row.dir]),
      [message.id, DM_CHAT],
    ]),
  }
  return { t, mirror, outbox, ledgers, quoted, history, drafts, tasks, known }
}

const judgeRun = async ({ answer, run, actions, all, known, options }) => {
  const rules = [...answer.say, CLAIM_RULE]
  let judged = null
  let judgeUsd = 0
  if (run?.outcome && !(run.outcome.act === 'legacy' && answer.legacyOk)) {
    if (options.fakeJudge) judged = readJudgement({ rules, json: { items: rules.map((rule, i) => ({ n: i + 1, holds: (options.fakeCore === 'idle' && rule !== CLAIM_RULE ? !rule.must : rule.must) ? 'yes' : 'no', why: '假判' })) } })
    else {
      const prompt = buildJudgePrompt({ rules, outcome: run.outcome, actions, earlier: all.filter((item) => !actions.includes(item)) })
      for (let i = 0; i < 2 && !judged; i += 1) {
        try {
          const { json, usd } = await callClaudeJson({ prompt, model: options.judgeModel })
          judgeUsd += usd
          judged = readJudgement({ rules, json })
        } catch (error) {
          if (i) judged = [{ state: 'unknown', why: `判分没跑成：${String(error.message).slice(0, 160)}` }]
        }
      }
    }
  }
  return { ...judgeStep({ answer, run, actions, all, known, judged }), judgeUsd }
}

const stepRow = ({ run, actions, verdict }) => ({
  verdict: verdict.verdict, why: verdict.why, act: run?.outcome?.act || (run?.taken === false ? '不接' : null), resumed: Boolean(run?.resumed),
  ms: run?.ms ?? null, usd: run?.usd ?? null, judgeUsd: verdict.judgeUsd, turns: run?.turns ?? null, actions: actions.map(actionLine),
})

const runCase = async ({ item, answers, real, extra, options, runDir, baseRepo, coreRoot }) => {
  const log = prefixed(item.id)
  const root = join(runDir, item.id)
  rmSync(root, { recursive: true, force: true })
  const messages = item.steps.map((id) => messageOf(real, id))
  const sandbox = prepareSandbox({ root, item, at: isoOf(messages[0].ct), coreRoot, baseRepo, realRuntime: REAL_RUNTIME, docsDir: DOCS_DIR })
  const prior = []
  const steps = []
  for (const [i, message] of messages.entries()) {
    const m = materialsAt({ real, message, prior, extra })
    for (const name of ['lark-msg-mirror', 'lark-outbox']) rmSync(join(sandbox.runtime, name), { recursive: true, force: true })
    writeRuntime({ runtime: sandbox.runtime, mirror: m.mirror, outbox: m.outbox, ledgers: m.ledgers })
    const view = refreshSandbox({ sandbox, at: isoOf(m.t), project: item.project })
    const task = taskOf({ message, quoted: m.quoted, history: m.history, principalId: PRINCIPAL_ID, chatId: DM_CHAT })
    writeJson(join(sandbox.runtime, 'lark-tasks', `${task.id}.json`), task)
    writeJson(join(sandbox.stateDir, 'step.json'), { step: i, taskId: task.id, offsetMs: Date.now() - m.t })
    writeJson(join(sandbox.stateDir, 'live.json'), { drafts: m.drafts, tasks: m.tasks, chats: extra.chats || [] })
    writeJson(join(sandbox.stateDir, 'known.json'), m.known)
    if (options.fakeCore) writeJson(join(sandbox.stateDir, 'sample.json'), { mode: options.fakeCore, step: i, caseId: item.id, sample: answers[i].sample, scripts: join(sandbox.botDir, 'scripts'), workDir: sandbox.stateDir })
    const draftDir = join(root, `drafts-${i}`) // 每题每句各自一个：同一条消息既是单句题又是串里的一句，并行时不能共用
    mkdirSync(draftDir, { recursive: true })
    const input = {
      at: isoOf(m.t), task, timeoutMs: options.timeout * 60_000, auditLogPath: join(root, `audit-${i}.log`), resultPath: join(root, `result-${i}.json`),
      corePath: options.fakeCore ? join(sandbox.fakeDir, 'fake-core.mjs') : join(sandbox.botDir, 'lib', 'lark-principal-session.mjs'),
      // 发话脚本显式换成沙盒里的假件（沙盒里那份本来也已经换掉，两道都有）
      ...(options.fakeCore ? {} : { deps: { scripts: Object.fromEntries(['say', 'dm', 'chat', 'people'].map((name) => [name, join(sandbox.botDir, 'scripts', `lark-${name}.mjs`)])), draftDir } }),
      configModule: join(sandbox.botDir, 'lib', 'lark-config.mjs'), localConfigPath: join(sandbox.runtime, 'lark-bot.local.json'),
    }
    writeJson(join(root, `input-${i}.json`), input)
    const out = await runInSandbox({ sandbox, cmd: process.execPath, args: [join(sandbox.fakeDir, 'step.mjs'), join(root, `input-${i}.json`)], timeoutMs: (options.timeout + 1) * 60_000 })
    writeFileSync(join(root, `console-${i}.log`), `${out.stdout}\n${out.stderr}`)
    const run = existsSync(input.resultPath) ? readJson(input.resultPath) : { taken: null, outcome: null, error: out.timedOut ? `超过 ${options.timeout} 分钟没跑完` : `进程退出 ${out.code}：${out.stderr.slice(-300)}` }
    const all = readJsonl(join(sandbox.stateDir, 'actions.jsonl'))
    const actions = all.filter((one) => one.step === i)
    const cited = (run.outcome?.did || []).flatMap((one) => String(one?.evidence || '').match(/om_[A-Za-z0-9]+/g) || [])
    const known = Object.fromEntries(cited.filter((id) => m.known.messages[id]).map((id) => [id, true]))
    const verdict = await judgeRun({ answer: answers[i], run, actions, all, known, options })
    writeJson(join(root, `step-${i}.json`), { run, actions, known, view, verdict })
    prior.push({ message, run, actions })
    writeJson(join(sandbox.runtime, 'lark-tasks', `${task.id}.json`), { ...task, status: run.outcome && ['change', 'ship'].includes(run.outcome.act) ? 'queued' : 'done' })
    steps.push(stepRow({ run, actions, verdict }))
    log(`第 ${i + 1}/${messages.length} 句：${verdict.verdict}`)
  }
  if (!options.keep) rmSync(sandbox.repo, { recursive: true, force: true })
  return { id: item.id, verdict: worstOf(steps.map((step) => step.verdict)), leaks: item.leaks, steps }
}

const rejudge = async ({ name, items, answers, options }) => {
  const runDir = join(STORE, 'runs', name)
  const cases = []
  await pool(items.filter((item) => existsSync(join(runDir, item.id, 'step-0.json'))), options.conc, async (item) => {
    const all = []
    const steps = []
    for (const i of item.steps.keys()) {
      const path = join(runDir, item.id, `step-${i}.json`)
      if (!existsSync(path)) break
      const saved = readJson(path)
      all.push(...saved.actions)
      const verdict = await judgeRun({ answer: answers[item.id][i], run: saved.run, actions: saved.actions, all: [...all], known: saved.known, options })
      writeJson(path, { ...saved, verdict })
      steps.push(stepRow({ run: saved.run, actions: saved.actions, verdict }))
    }
    cases.push({ id: item.id, verdict: worstOf(steps.map((step) => step.verdict)), leaks: item.leaks, steps })
  })
  return cases
}

// 消息里贴的飞书文档先取到本机：沙盒里没有飞书登录，读到的就是这一份（现在的版本，不是当时的）。
const prefetchDocs = (real, items) => {
  const cli = process.env.LARK_CLI_BIN || 'lark-cli'
  const ids = new Set(items.flatMap((item) => item.steps))
  const tokens = new Set([...ids].map((id) => messageOf(real, id)).flatMap((message) => [message, ...real.mirror.filter((row) => row.id === message.reply_to)])
    .flatMap((row) => [...String(row.content || '').matchAll(/\/(docx|wiki)\/([A-Za-z0-9]{20,})/g)].map((hit) => hit[0].slice(1))))
  mkdirSync(DOCS_DIR, { recursive: true })
  for (const path of tokens) {
    const token = path.split('/')[1]
    for (const format of ['markdown', 'xml']) {
      const to = join(DOCS_DIR, `${token}.${format}.json`)
      if (existsSync(to)) continue
      try {
        writeFileSync(to, execFileSync(cli, ['docs', '+fetch', '--as', 'user', '--doc', `https://your-tenant.sg.larksuite.com/${path}`, '--doc-format', format], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }))
        console.log(`取到 ${path}（${format}）`)
      } catch (error) {
        console.error(`没取到 ${path}（${format}）：${String(error.stderr || error.message).slice(0, 200)}`)
      }
    }
  }
}

const main = async (argv) => {
  const { cases: allItems } = readJson(CASES_PATH)
  const options = parseReplayArgs(argv, allItems.map((item) => item.id))
  if (options.error) {
    console.error(options.error)
    return 2
  }
  const items = options.only ? allItems.filter((item) => options.only.includes(item.id)) : allItems
  if (options.list) {
    for (const item of items) console.log(`${item.id}  ${item.steps.length > 1 ? `连着 ${item.steps.length} 句` : '单句'}  ${item.project || '没有需求号'}${item.leaks.length ? `\n    可能泄题：${item.leaks.join('；')}` : ''}`)
    return 0
  }
  if (options.prefetch) {
    prefetchDocs(loadReal(), items)
    return 0
  }
  const answersPath = join(STORE, 'answers.json')
  if (!existsSync(answersPath)) {
    console.error(`没有标准答案：${answersPath}（先写答案再跑）`)
    return 2
  }
  const { cases: answers } = readJson(answersPath)
  const lacking = items.filter((item) => answers[item.id]?.length !== item.steps.length)
  if (lacking.length) {
    console.error(`这几道的答案和句数对不上：${lacking.map((item) => item.id).join('、')}`)
    return 2
  }
  const byOrder = (cases) => allItems.flatMap((item) => cases.filter((one) => one.id === item.id))
  const meta = () => ({ answers: createHash('sha1').update(readFileSync(answersPath)).digest('hex').slice(0, 12), judge: options.fakeJudge ? '假判' : options.judgeModel })
  if (options.rejudge) {
    const cases = byOrder(await rejudge({ name: options.rejudge, items, answers, options }))
    writeJson(join(STORE, 'runs', options.rejudge, 'summary-rejudged.json'), { ...meta(), at: isoOf(Date.now()), cases })
    console.log(renderRun(cases))
    return cases.every((item) => item.verdict === VERDICT.pass) ? 0 : 1
  }
  const coreRoot = resolve(options.core || larkBotRoot)
  if (!options.fakeCore && !existsSync(join(coreRoot, 'lib', 'lark-principal-session.mjs'))) {
    console.error(`${coreRoot} 里还没有 lib/lark-principal-session.mjs：用 --core 指到有它的工作区，或先用 --fake-core good --fake-judge 跑通流程`)
    return 2
  }
  const name = options.run || `${isoOf(Date.now()).slice(0, 19).replace(/[:T]/g, '-')}${options.fakeCore ? `-fake-${options.fakeCore}` : ''}`
  const runDir = join(STORE, 'runs', name)
  const real = loadReal()
  const extras = existsSync(join(STORE, 'materials.json')) ? readJson(join(STORE, 'materials.json')) : {}
  const firstAt = isoOf(Math.min(...allItems.map((item) => messageOf(real, item.steps[0]).ct)))
  const baseRepo = prepareBaseRepo({ dir: join(STORE, 'base-repo'), at: firstAt, log: console.log })
  const cases = []
  await pool(items, options.conc, async (item) => {
    try {
      cases.push(await runCase({ item, answers: answers[item.id], real, extra: { ...(extras[item.id] || {}), drafts: answers[item.id][0].drafts || [] }, options, runDir, baseRepo, coreRoot }))
    } catch (error) {
      console.error(`[${item.id}] 没跑成：${error.stack || error}`)
      cases.push({ id: item.id, verdict: VERDICT.unknown, leaks: item.leaks, steps: [{ verdict: VERDICT.unknown, why: [`没跑成：${String(error.message).slice(0, 200)}`], actions: [], ms: null, usd: null }] })
    }
  })
  const ordered = byOrder(cases)
  const commit = execFileSync('git', ['-C', coreRoot, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
  writeJson(join(runDir, 'summary.json'), { ...meta(), at: isoOf(Date.now()), core: options.fakeCore ? `假核心 ${options.fakeCore}` : `${coreRoot}@${commit}`, ...summarizeRun(ordered), cases: ordered })
  console.log(`${renderRun(ordered)}\n结果在 ${runDir}`)
  return ordered.every((item) => item.verdict === VERDICT.pass) ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2))
