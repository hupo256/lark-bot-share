/**
 * QA 测试用例实跑（aven 11-16）——网关这一半：认负责人的指令、取用例文档、建一轮、每分钟推进一轮、收口私信报告。
 * 拆用例 / 切批 / 任务正文 / 推进规则 / 报告渲染都是纯函数，在 lib/lark-qa-cases.mjs；这里只管读写落盘和收发。
 * 一轮一个状态文件（runtime/lark-qa-run/<runId>.json），只有网关写；任务结论从任务记录（task.outcome.report）里收。
 * 网关闭包不许同步子进程（__tests__/lark-gateway-purity）：lark-cli 全走异步 runLarkCli。
 * QA 交来用例文档开的轮（aven 12-07 PR-02653，带 origin = QA 原消息）：文档里嵌的表格展开、原文落盘 qa-cases/（lib/lark-qa-doc），
 * 收口不问发不发群，交 lib/lark-qa-followup（修复单 / 回 QA / 修好发 test、部署好回 QA）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { writeFileAtomic } from './lark-fs.mjs'
import { join } from 'node:path'

import { fetchReferencedContext, runLarkCli } from './lark-cli.mjs'
import { extractLarkDocUrls } from './lark-doc-url.mjs'
import { publishMarkdownDoc } from './lark-docs.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { mentionsBot } from './lark-message.mjs'
import { larkQaRunDir, prdCacheRoot } from './lark-paths.mjs'
import { ask as askPrincipal } from './lark-ask.mjs'
import { canTrigger } from './lark-grants.mjs'
import { expandQaSheets, parseQaTableCases, saveQaDoc } from './lark-qa-doc.mjs'
import { QA_FOLLOWUP_STAGES, finishOriginQaRun, tickQaFollowup } from './lark-qa-followup.mjs'
import {
  DEFAULT_MAX_PARALLEL, QA_RUN_ENV, advanceQaRun, casesFileOf, findPrdUrl, qaRunTargetOf, laneDirOf, parseQaCases, parseQaRunDirective, planBatches, qaRunHeadline,
  renderCasesFile, renderQaReport, sayQaRunDone,
} from './lark-qa-cases.mjs'

// ── 状态文件 ──────────────────────────────────────────────

const fileOf = (dir, id) => join(dir, `${String(id).replace(/[^\w.-]+/g, '_')}.json`)

export const writeQaRun = ({ dir = larkQaRunDir, run }) => {
  mkdirSync(dir, { recursive: true })
  const path = fileOf(dir, run.id)
  writeFileAtomic(path, `${JSON.stringify(run, null, 2)}\n`)
  return run
}

export const listQaRuns = ({ dir = larkQaRunDir } = {}) => {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => name.endsWith('.json')).flatMap((name) => {
    try {
      return [JSON.parse(readFileSync(join(dir, name), 'utf8'))]
    } catch {
      return []
    }
  }).sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)))
}

// ── 取用例文档 ────────────────────────────────────────────

const parseJson = (stdout) => {
  try {
    return JSON.parse(stdout || '')
  } catch {
    return null
  }
}

/** 抓文档正文（负责人身份，读他看得到的文档），嵌的表格展开成 markdown 表（lib/lark-qa-doc）。返回 { ok, content, tables, reason }。 */
export const fetchQaDoc = async ({ url, run = runLarkCli }) => {
  const result = await run(['docs', '+fetch', '--doc', url], { identity: 'user', timeoutMs: 120_000 })
  const data = parseJson(result.stdout)
  const content = data?.data?.document?.content
  if (result.code !== 0 || !content) return { ok: false, content: null, tables: [], reason: String(data?.error?.message || result.stderr || '读不到').slice(0, 160) }
  const expanded = await expandQaSheets({ content, run })
  return { ok: true, content: expanded.content, tables: expanded.tables, reason: null }
}

/** 消息里没给链接：先看回复 / 话题的那条（QA 发用例的原消息），再按「<需求号> 测试用例」搜文档标题。 */
export const resolveQaDocUrl = async ({ msg, projectId, run = runLarkCli, fetchParent = fetchReferencedContext }) => {
  for (const id of [...new Set([msg.replyToDirect, msg.threadRootId].filter(Boolean))]) {
    const parent = await fetchParent(id).catch(() => null)
    // QA 那条常同时挂「测试用例」和「提测单」两个链接，用例在前（PR-02374 11-16 那条）
    const urls = extractLarkDocUrls(parent?.text)
    if (urls.length && /测试用例|test.?case/i.test(String(parent?.text || ''))) return urls[0]
  }
  const result = await run(['docs', '+search', '--query', `${projectId} 测试用例`], { identity: 'user', timeoutMs: 60_000 })
  const hits = parseJson(result.stdout)?.data?.results || []
  const plain = (value) => String(value || '').replace(/<\/?h>/g, '')
  const hit = hits.find((item) => plain(item.title_highlighted).includes(projectId) && /测试用例/.test(plain(item.title_highlighted)))
  return hit?.result_meta?.url || null
}

// ── 建一轮 ────────────────────────────────────────────────

const stamp = (now) => new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 12)

/** 建一轮：只写状态文件（stage=new），排任务 / 私信开跑由下一轮 tick 做（网关指令和本机脚本 scripts/lark-qa-run.mjs 共用）。返回 run。 */
// origin：QA 交来用例文档那条（lib/lark-intake-commands qaOriginOf），收口交 lib/lark-qa-followup；docFile：落盘的用例文档原文。
export const createQaRun = ({ projectId, docUrl, prdUrl = null, cases, config = {}, dir = larkQaRunDir, cacheRoot = prdCacheRoot, now = Date.now(), prev = null, origin = null, docFile = null }) => {
  const maxParallel = Math.max(1, Number(config.qaRun?.maxParallel) || DEFAULT_MAX_PARALLEL)
  const id = `${projectId.toLowerCase()}-${stamp(now)}`
  return writeQaRun({
    dir,
    run: {
      id,
      dir: join(cacheRoot, projectId, 'qa-run', id),
      projectId,
      docUrl,
      prdUrl: prdUrl || prev?.prdUrl || null,
      envSite: config.envSites?.[QA_RUN_ENV] || null,
      target: prev?.target || qaRunTargetOf(config),
      startedAt: new Date(now).toISOString(),
      finishedAt: null,
      stage: 'new',
      maxParallel,
      cases,
      batches: planBatches(cases),
      nextBatch: 0,
      lanes: {},
      results: {},
      fixture: null,
      ...(prev ? { rerunOf: prev.id, prevFixture: prev.fixture?.ok ? prev.fixture : null } : {}),
      checkDone: Boolean(prev), // 重跑不再查一遍用例
      check: prev?.check || null,
      conflicts: prev?.conflicts || {}, // 重跑沿用上轮的冲突清单：照样按 PRD 判
      ...(origin ? { origin } : {}),
      ...(docFile || prev?.docFile ? { docFile: docFile || prev.docFile } : {}),
    },
  })
}

/** 一轮的落盘目录：并行位工作目录（worker 的 cwd，得先存在）+ 用例清单（用例检查读它）。 */
const ensureRunDirs = (run) => {
  for (const lane of ['fixture', ...Array.from({ length: run.maxParallel || DEFAULT_MAX_PARALLEL }, (_, index) => index)]) mkdirSync(laneDirOf(run, lane), { recursive: true })
  if (!existsSync(casesFileOf(run))) writeFileSync(casesFileOf(run), `${renderCasesFile(run)}\n`)
}

/** 指令 / 脚本共用：给了链接就用，没给按父消息 / 标题搜；抓文档、拆用例、建轮。返回 { run } 或 { error }。 */
export const startQaRun = async ({ projectId, docUrl = null, msg = null, origin = null, config = {}, dir = larkQaRunDir, cacheRoot = prdCacheRoot, now = Date.now(), deps = {} }) => {
  const url = docUrl || await (deps.resolveDocUrl || resolveQaDocUrl)({ msg: msg || {}, projectId })
  if (!url) return { error: `${projectId} 没找到测试用例文档：把用例文档链接发我（「${projectId} 跑用例 <链接>」）。` }
  const doc = await (deps.fetchDoc || fetchQaDoc)({ url })
  if (!doc.ok) return { error: `${projectId} 用例文档读不到（${doc.reason}）：${url}` }
  const docFile = saveQaDoc({ cacheRoot, projectId, name: stamp(now), docUrl: url, content: doc.content, now })
  const mapped = parseQaCases(doc.content)
  const cases = mapped.length ? mapped : parseQaTableCases(doc.tables || [])
  if (!cases.length) return { error: `${projectId} 用例文档里没拆出用例（认的格式：脑图里每条「TC-模块-编号 测试点 P0」+「步骤 …」+「预期 …」，或表头带「操作 / 步骤」「预期」两列的表格）：${url}${docFile ? `（原文已存 ${docFile}）` : ''}` }
  const run = createQaRun({ projectId, docUrl: url, prdUrl: findPrdUrl(doc.content), cases, config, dir, cacheRoot, now, origin, docFile })
  console.log(`[lark-gateway] QA 用例实跑 ${run.id}：${cases.length} 条、${run.batches.length} 批`)
  return { run }
}

const activeRunOf = (runs, projectId) => runs.find((run) => run.projectId === projectId && run.stage !== 'done')

/**
 * 执行一条 QA 用例实跑指令（{ mode: run | rerun, projectId, docUrl }），回执一律私信。固定命令（maybeHandleQaRunDirective）和
 * 分类器读出的指令（解读字段 command qa_run / qa_rerun，lib/lark-intake-commands）共用这一个。
 * msg 只读 messageId / replyToDirect / threadRootId（没给链接时按回复的那条找用例文档）。
 * 建轮只写状态文件，开跑私信由下一轮 tick 发（≤ 1 分钟）。deps 可注入 fetchDoc / resolveDocUrl / note / sendPrincipalNote（测试用）。
 * taskId：这句指令落在哪张单上（分类器读出来的那条路才有）——私信登记成它的回执，他回这条私信能锚回那张单
 *（aven 11-27 PR-02679：群里「测试用例来了，请全量跑一下」没拆出用例，报错私信没带单号，单子判了不处理，他回「继续任务…做」只能手抄 id）。
 * 这次要新跑一轮却没建成（没找到 / 读不到用例文档、没拆出用例）返回 { ok: false, error }，其余 { ok: true }。
 */
export const runQaDirective = async ({ directive, msg, config, store, taskId = null, now = Date.now(), dir = larkQaRunDir, cacheRoot = prdCacheRoot, deps = {} }) => {
  const note = (text) => (deps.note ? deps.note(text) : (deps.sendPrincipalNote || sendPrincipalNote)({ config, store, text, taskId, kind: 'qa_run', idempotencyKey: `${msg.messageId}-qa`.slice(0, 50) }))
  const runs = listQaRuns({ dir })
  const active = activeRunOf(runs, directive.projectId)
  if (active) {
    await note(`${directive.projectId} 这轮用例实跑还没完（${active.stage === 'fixing' ? `在修跑出来的问题（${active.fixTaskId}）` : QA_FOLLOWUP_STAGES.includes(active.stage) ? `修好了在发 test（${active.shipTaskId}）` : ['new', 'prepare'].includes(active.stage) ? '在建准备活动' : `排到第 ${Math.min(active.nextBatch, active.batches.length)}/${active.batches.length} 批`}），跑完会私信你报告。`)
    return { ok: true }
  }
  if (directive.mode === 'rerun') {
    const last = [...runs].reverse().find((run) => run.projectId === directive.projectId && run.stage === 'done')
    if (!last) {
      await note(`${directive.projectId} 还没跑过用例，没有可重跑的。要跑发「${directive.projectId} 跑用例 <用例文档链接>」。`)
      return { ok: true }
    }
    const cases = last.cases.filter((item) => !['ok', 'na'].includes(last.results?.[item.id]?.mark))
    if (!cases.length) {
      await note(`${directive.projectId} 上轮（${last.id}）没有没过的用例，不用重跑。`)
      return { ok: true }
    }
    createQaRun({ projectId: directive.projectId, docUrl: last.docUrl, cases, config, dir, cacheRoot, now, prev: last })
    return { ok: true }
  }
  const started = await startQaRun({ projectId: directive.projectId, docUrl: directive.docUrl || null, msg, origin: directive.origin || null, config, dir, cacheRoot, now, deps })
  if (!started.error) return { ok: true }
  await note(started.error)
  return { ok: false, error: started.error }
}

/** ingest 在分类之前调：只认负责人本人，私信或群里 @ 了机器人，整句固定命令（parseQaRunDirective）。认出来就处理，返回 true。 */
export const maybeHandleQaRunDirective = async ({ msg, config, store, now = Date.now(), dir = larkQaRunDir, cacheRoot = prdCacheRoot, deps = {} }) => {
  if (!canTrigger({ action: 'qa_run', config, sender: msg.senderOpenId, chatType: msg.chatType, mentionedBot: mentionsBot({ msg, config }) })) return false
  const directive = parseQaRunDirective(msg.text)
  if (!directive) return false
  await runQaDirective({ directive, msg, config, store, now, dir, cacheRoot, deps })
  return true
}

// ── 每分钟一轮 ────────────────────────────────────────────

/** 推进所有没收口的轮。deps：store、config、dir、now()、note(text)、publish({ title, markdown })。返回本轮收口的 runId。 */
export const runQaRunTick = async ({ deps }) => {
  const { store, config, dir = larkQaRunDir, now = Date.now } = deps
  const finished = []
  for (const run of listQaRuns({ dir }).filter((item) => item.stage !== 'done')) {
    if (QA_FOLLOWUP_STAGES.includes(run.stage)) {
      const next = await tickQaFollowup({ run, deps })
      if (next) writeQaRun({ dir, run: next })
      continue
    }
    if (run.stage === 'new') ensureRunDirs(run)
    const out = advanceQaRun({ run, getTask: (id) => (id ? store.get(id) : null), config, now: now() })
    for (const task of out.enqueue) store.upsert(task)
    for (const id of out.close) store.closeAsExternallyResolved?.({ id, operator: 'qa-run', closureReason: 'completed_elsewhere', note: `QA 用例实跑 ${run.id} 已收下这条的结论` })
    for (const text of out.notes) await deps.note(text)
    if (!out.finished) {
      writeQaRun({ dir, run: out.run })
      continue
    }
    const done = { ...out.run, finishedAt: new Date(now()).toISOString() }
    const doc = await deps.publish({ title: `${run.projectId} QA 用例实跑报告 ${done.finishedAt.slice(0, 10)}`, markdown: renderQaReport(done) })
    const url = doc?.ok ? doc.url : null
    if (done.origin) {
      writeQaRun({ dir, run: await finishOriginQaRun({ run: { ...done, reportUrl: url }, url, deps }) })
      console.log(`[lark-gateway] QA 用例实跑 ${run.id} 收口（QA 交来的）：${qaRunHeadline(done)}`)
      finished.push(run.id)
      continue
    }
    const body = sayQaRunDone({ run: done, url })
    // 收口要他定发不发群：走 lib/lark-ask（qa_publish），他回「发群」由那一问发进项目群；问不成退回普通私信
    const asked = deps.ask ? await deps.ask({ question: 'qa_publish', params: { project: run.projectId, runId: run.id, headline: qaRunHeadline(done), url, body } }).catch(() => null) : null
    if (!asked?.ok) await deps.note(body)
    writeQaRun({ dir, run: { ...done, stage: 'done', reportUrl: doc?.ok ? doc.url : null } })
    console.log(`[lark-gateway] QA 用例实跑 ${run.id} 收口：${qaRunHeadline(done)}`)
    finished.push(run.id)
  }
  return finished
}

export const startQaRunWatch = ({ config, store, intervalMs = 60_000 }) => {
  let running = false
  const deps = {
    store,
    config,
    now: Date.now,
    note: (text) => sendPrincipalNote({ config, store, text, kind: 'qa_run' }),
    ask: ({ question, params }) => askPrincipal({ config, store, question, params }),
    publish: ({ title, markdown }) => publishMarkdownDoc({ title, markdown, identity: config.docIdentity || 'user' }),
  }
  const tick = async () => {
    if (running) return []
    running = true
    try {
      return await runQaRunTick({ deps })
    } catch (error) {
      console.warn(`[lark-gateway] QA 用例实跑一轮出错：${String(error?.message || error).slice(0, 200)}`)
      return []
    } finally {
      running = false
    }
  }
  const timer = setInterval(tick, intervalMs)
  timer.unref?.()
  return { stop: () => clearInterval(timer), tick }
}
