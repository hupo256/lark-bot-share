/**
 * 复测按用例账走（docs/plan/plan-fast-accurate-cheap-2026-11-21.md 3.3）——纯函数部分：哪些任务走、结论条目怎么出、红的怎么交给模型。
 * 跑的那一半（git diff、登录、selftest）在 lib/lark-archive-retest-run.mjs；挑用例的规则在共用库（prd-archive 的 planRetest）。
 *
 *   部署后复测（task.deployRetest，网关建的）/ 实测单（契约 verification，是否触发仍由分类器的 deliverable 定）：
 *     1. 代码：各用例在该环境上次结论的提交 → 本次部署提交，git diff 挑受影响的用例；没受影响的沿用上次结论；没登记关联文件的判不了；
 *     2. 代码：登录态有效就用，过期先续；
 *     3. 代码：直接跑受影响用例登记的 spec，绿的就是结论；
 *     4. 只有红的（和没 spec 能跑的、这次改了却没有用例覆盖的文件）交给模型，提示里带这些用例的账；
 *     5. 结论出口不变：代码跑的这一轮算本轮实测记录（evidence 的 browserCalls），证据规则照旧核。
 * 部署后复测全绿、改动都有用例覆盖时不开模型，直接交结论；实测单（群里有人问）总是交给模型答，只是不用再从头跑。
 */

import { deployCheckLine } from './lark-deploy-artifact.mjs'
import { hostOf } from './lark-env-target.mjs'
import { DEPLOY_RISK_FILE_RE } from './lark-retest-scope.mjs'
import { DEPLOY_CHECK_FOLDED, DEPLOY_CHECK_ITEM_PREFIX } from './lark-deploy-check-item.mjs'
import { clipText, envDownNote, judgeDeploy, relatedRunsOf } from './lark-verdict.mjs'

// selftest --deployed 只支持这两个环境（PTC browser-sites.json 的 _envHosts）；pre / online 不跑会真写的自动化。
// pre 11-25 加进来（aven：pre 是独立预发库，能自动的尽量实测，和 test 一样）
export const ARCHIVE_RETEST_ENVS = ['dev', 'test', 'pre']

/** 这单要按用例账复测的环境：部署复测取登记的环境；实测单取唯一点名的环境。不走返回 null。 */
export const archiveRetestEnvOf = (task) => {
  if (task?.deployRetest) return ARCHIVE_RETEST_ENVS.includes(task.deployRetest.env) ? task.deployRetest.env : null
  if (task?.contract?.deliverable !== 'verification') return null
  const targets = [...new Set(task.envTargets || [])]
  return targets.length === 1 && ARCHIVE_RETEST_ENVS.includes(targets[0]) ? targets[0] : null
}

// ---- 排队：上次耗时长的先开跑 ----
// selftest 的并发池按 --only 的顺序取 spec：最长的最先开跑，墙钟才贴近 max(最长, 总时长 / 并发)（11-21 PR-02374：b-full 418 秒排在后面开跑，
// 墙钟被拖到 677 秒）。上次耗时取 PTC 的浏览器报告目录：~/.prd-cache/<ID>/browser/<开跑 UTC 时间>-<spec>-deployed-<环境>/report.json，
// 目录名是开跑时间、report.json 跑完才写（取它的修改时间当结束时间）。

const RUN_DIR_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(.+)-deployed-([a-z]+)$/
// 单个 spec 超过 10 分钟 selftest 就判失败（P2C_SPEC_TIMEOUT_MIN）；超过 1 小时的算时间戳不可信（目录被拷过 / 改过）。
const MAX_PLAUSIBLE_MS = 60 * 60_000

/** 已部署模式的报告目录名 → { spec, env, startedMs }；不是这种目录返回 null。 */
export const parseRunDirName = (name) => {
  const match = RUN_DIR_RE.exec(String(name || ''))
  if (!match) return null
  const startedMs = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`)
  return Number.isFinite(startedMs) ? { spec: match[5], env: match[6], startedMs } : null
}

/**
 * 各 spec 在该环境上次跑了多久。runs：[{ spec, env, startedMs, endedMs, ok }]（ok 不知道为 null）。
 * 取最近一次通过的（失败的可能半路就退了、偏短）；没通过过取最近一次。返回 Map<spec, ms>，没有历史的不在里面。
 */
export const lastSpecDurations = ({ runs = [], env }) => {
  const bySpec = new Map()
  for (const run of runs) {
    const ms = run.endedMs - run.startedMs
    if (run.env !== env || !(ms > 0 && ms <= MAX_PLAUSIBLE_MS)) continue
    bySpec.set(run.spec, [...(bySpec.get(run.spec) || []), { ...run, ms }])
  }
  const out = new Map()
  for (const [spec, list] of bySpec) {
    const latest = list.sort((a, b) => b.startedMs - a.startedMs)
    out.set(spec, (latest.find((run) => run.ok === true) || latest[0]).ms)
  }
  return out
}

/** 上次耗时长的排前面；没有历史的排最前（未知当长的），同类之间保持原顺序。durations：Map<spec, ms>。 */
export const orderSpecsLongestFirst = ({ specs = [], durations = new Map() }) => specs
  .map((spec, index) => ({ spec, index, ms: durations.has(spec) ? durations.get(spec) : Infinity }))
  .sort((a, b) => b.ms - a.ms || a.index - b.index)
  .map((row) => row.spec)

const short = (sha) => String(sha || '').slice(0, 8) || '?'
// 条目名：用例号 + 标题（长标题截到 24 字，细节在账里）。
const caseName = (item) => {
  const title = String(item.title || '').replace(/\s+/g, ' ').trim()
  return `${item.key} ${title.length > 24 ? `${title.slice(0, 24)}…` : title}`.trim()
}
const firstLine = (text, max = 60) => clipText(String(text || '').split('\n')[0].replace(/\s+/g, ' ').trim(), max)

/**
 * 跑完的 spec 结果 → 各条受影响用例的去向。specRuns：selftest --summary-json 的 specs（{ name, status, cause, causeNote, note, outDir, failedSteps }）。
 * green：spec 过了；red：spec 自己失败（一条失败不连坐同一轮别的 spec——每条只看汇总里自己那条的 status）；
 * blocked：not-covered / 跳过 / 没跑（登录态、部署版本不含本次提交、selftest 没出汇总等），带原因。
 */
export const sortRetestRuns = ({ plan, specRuns = [] }) => {
  const bySpec = new Map(specRuns.map((run) => [run.name, run]))
  const green = []
  const red = []
  const blocked = []
  for (const item of plan?.run || []) {
    const run = bySpec.get(item.spec)
    // cause / causeNote：selftest 给这条归的原因（红：assert / timeout / env / page-owner / spec / unknown；没验到：login / build / deploy-mismatch……），原样带着
    const row = { ...item, outDir: run?.outDir || null, failedSteps: run?.failedSteps || [], note: run?.note || '', ...(run?.cause ? { cause: run.cause, causeNote: run.causeNote || '' } : {}) }
    if (run?.status === 'passed') green.push(row)
    else if (run?.status === 'failed') red.push(row)
    else blocked.push({ ...row, note: run ? run.note || run.status : 'spec 没跑' })
  }
  return { green, red, blocked }
}

// 「环境挂了」「代码类的红」怎么认、环境那句话怎么说只在 lib/lark-verdict（唯一判定处，aven 12-04）；这里转出去给收口自测（lib/lark-bug-selftest-gate）等老调用方。
export { ENV_FAILED_CAUSES, envDownNote, envDownOfRuns, isEnvRed } from './lark-verdict.mjs'

/**
 * 还要不要模型：有红的、只核小改动的，或者不是部署复测（群里问的要模型答）。环境挂了、部署核对没过（版本 / 产物不对）一律不要。
 * 部署复测核过部署（plan-retest-fast 第 4 步）就不再为「改了没用例覆盖 / 受影响却没 spec」开模型：发之后只核部署，覆盖是发之前那一步的事；
 * 没核部署的（旧任务、读不到合并提交）照旧。
 */
export const needsModel = ({ task, result }) => {
  if (result.envDown || result.deployCheck?.stop) return false
  if (!task?.deployRetest || result.red.length > 0 || (result.trivial || []).length > 0) return true
  if (result.deployCheck) return false
  return result.uncovered.length > 0 || result.unknown.some((u) => u.reason !== 'no-files')
}

// ---- 发之后还得跑的那几条（第 6 步）：红了交给模型时，代码把已知事实一起交过去，模型不用再自己翻报告找 ----
/** 一份 spec 报告（PTC browser.mjs 的 report.json）→ 失败那几步的截图、失败请求（去重 ≤5）、页面报错（≤3）、页面归属不一致。读不到给 null。 */
export const failureFactsOf = (report) => {
  if (!report || typeof report !== 'object') return null
  const failed = (Array.isArray(report.steps) ? report.steps : []).filter((step) => step && !step.ok)
  return {
    screenshots: failed.map((step) => step.screenshot).filter(Boolean).slice(0, 3),
    failedRequests: [...new Set(Array.isArray(report.failedRequests) ? report.failedRequests : [])].slice(0, 5),
    pageErrors: [...new Set((Array.isArray(report.pageErrors) ? report.pageErrors : []).map((e) => String(e).replace(/\s+/g, ' ').slice(0, 200)))].slice(0, 3),
    ownerMismatches: (Array.isArray(report.ownerMismatches) ? report.ownerMismatches : []).slice(0, 2),
  }
}
const shellArg = (value) => (/^[\w./@:=,+-]+$/.test(String(value)) ? String(value) : `'${String(value).replace(/'/g, "'\\''")}'`)
/** 单独重跑这条 spec 的完整命令（和这一轮同样的会话文件）。--expect-commit none：和这一轮一样不让 selftest 拿本机 worktree 的 HEAD 核部署版本（部署核对已经核过）。 */
export const rerunCommandOf = ({ tool, projectId, env, spec, session = null, adminSession = null }) => [
  'node', tool, projectId, '--deployed', '--env', env, '--expect-commit', 'none', '--only', spec,
  ...(session ? ['--session', session] : []), ...(adminSession ? ['--admin-session', adminSession] : []),
].map(shellArg).join(' ')
/** 这条为什么发之后还要跑：碰了只在部署后才生效的文件（SW、构建 / 路由配置、环境变量、依赖）/ 发之前没验到（说了不等、收口没覆盖）。 */
export const postDeployReasonOf = ({ item, view = null }) => {
  const files = [...(item?.matched || []), ...((view?.cases || []).find((c) => c.key === item?.key)?.files || [])]
  return files.some((file) => DEPLOY_RISK_FILE_RE.test(file)) ? '碰了只在部署后才生效的文件' : '发之前没验到'
}

/**
 * 代码这一轮的实测记录（给证据规则）：跑出报告的 spec 数算页面调用，部署核对发的 GET 算探针（probeCalls），主机是该环境站点（后台同主域）；
 * localVerified = A 档条数（证据在用例账）。
 */
export const retestEvidenceOf = ({ env, envSites, ranCount, localVerified = 0, probeCalls = 0 }) => (ranCount || localVerified || probeCalls
  ? { probeCalls, browserCalls: ranCount, hosts: [hostOf(envSites?.[env] || '')].filter(Boolean), ...(localVerified ? { localVerified } : {}) }
  : null)

/** 合并两份本轮实测记录（代码跑的 + 模型会话里的）。 */
export const mergeEvidence = (a, b) => {
  if (!a) return b || null
  if (!b) return a
  return { ...b, probeCalls: (a.probeCalls || 0) + (b.probeCalls || 0), browserCalls: (a.browserCalls || 0) + (b.browserCalls || 0), hosts: [...new Set([...(a.hosts || []), ...(b.hosts || [])])], ...((a.localVerified || b.localVerified) ? { localVerified: (a.localVerified || 0) + (b.localVerified || 0) } : {}) }
}

/**
 * 代码能下的结论条目：绿的 ok（evidence=browser，证据规则按本轮记录核）、没跑成的 not_done、沿用的 na（「沿用 <提交> 的结论」，私信里不列）。
 * 红的不在这里：交给模型查原因后由它写。
 */
// 部署核对那一项（核了什么就写什么）：怎么判只在 lib/lark-verdict judgeDeploy（subject = deploy：只说部署本身——版本 / 产物 / 冒烟），
// 这里只备好证据：整个部署的冒烟都算相关、不看用例。
// 这一项名字的开头只在这里定：bug 表回写靠它认「部署核对」那一项（lib/lark-bug-retest-mark，aven 11-27）。
export { DEPLOY_CHECK_ITEM_PREFIX }
const deployCheckItems = ({ check, folded = false, env = '', envDown = null }) => {
  if (!check) return []
  const parts = [...(check.apps.length ? ['版本', '产物'] : []), ...(check.smokeSpecs?.length ? ['冒烟'] : [])]
  if (!parts.length) return []
  const name = `${DEPLOY_CHECK_ITEM_PREFIX}（${parts.join(' / ')}${folded ? `，${DEPLOY_CHECK_FOLDED}` : ''}）`
  const verdict = judgeDeploy({ subject: 'deploy', env, check, runs: relatedRunsOf({ smokeRuns: check.smokeSpecs || [] }), envDown })
  return [{ mark: verdict.mark, name, note: firstLine(verdict.note, 200), evidence: 'pre' }]
}

export const retestReportItems = (result) => [
  // 这回部署的每项改动在最前（lib/lark-deploy-changes）；部署核对那项照留（bug 表回写按它认），有改动条目时私信不单列
  ...(result.changeItems || []),
  ...deployCheckItems({ check: result.deployCheck, folded: Boolean(result.changeItems?.length), env: result.env, envDown: result.envDown }),
  ...result.green.map((item) => ({ mark: 'ok', name: caseName(item), note: '', evidence: 'browser' })),
  ...(result.localVerified || []).map((item) => ({ mark: 'ok', name: caseName(item), note: item.note, evidence: 'local' })),
  ...result.blocked.map((item) => ({ mark: 'not_done', name: caseName(item), note: firstLine(item.note), evidence: 'none' })),
  ...result.carry.map((item) => ({
    mark: 'na',
    name: caseName(item),
    note: `沿用 ${short(item.result?.commit)} 的结论（${item.result?.ok ? '通过' : `没过${item.result?.cause ? `：${item.result.cause}` : ''}`}，关联文件这次没改）`,
    evidence: 'none',
  })),
  ...(result.notDeployed || []).map((item) => ({ mark: 'na', name: caseName(item), note: item.note, evidence: 'none' })),
]

/** 一句话说明这一轮怎么挑的（给 summary / 审计）。 */
export const retestSummaryLine = (result) => {
  const parts = [
    `按用例账复测 ${result.env}（部署提交 ${short(result.deployCommit)}）：受影响用例 ${result.plan.run.length} 条，挑了 ${result.plan.specs.length} 个 spec（跑出报告 ${result.specRuns.filter((run) => run.outDir).length} 个）`,
    `绿 ${result.green.length}、红 ${result.red.length}、没跑成 ${result.blocked.length}`,
    `沿用上次结论 ${result.carry.length} 条`,
    (result.notDeployed || []).length ? `这次没部署的应用、不复测 ${result.notDeployed.length} 条` : null,
    (result.notRetested || []).length ? `发之后不跑用例 ${result.notRetested.length} 条` : null,
    (result.trivial || []).length ? `只改展示、不跑整页 spec ${result.trivial.length} 条` : null,
    (result.localVerified || []).length ? `本地连 ${result.env} 已验、只核部署 ${result.localVerified.length} 条` : null,
    result.envDown ? `环境挂了停下：${envDownNote({ env: result.env, envDown: result.envDown })}` : null,
    result.deployCheck ? deployCheckLine(result.deployCheck) : null,
    result.unknown.length ? `判不了 ${result.unknown.length} 条（没登记关联文件 / 没有能跑的 spec）` : null,
    result.uncovered.length ? `这次改了、没有用例覆盖的文件 ${result.uncovered.length} 个` : null,
    `用时 ${Math.round(result.ms / 1000)} 秒`,
  ]
  return parts.filter(Boolean).join('；')
}

/**
 * 环境挂了（关键接口 5xx / 站点打不开）时的结果：不开模型，blocked，写清哪个接口、几点，下一步是后端恢复后重新复测。
 * 带上 envDown（部署核对没叫停的才带）：网关交付时照常私信负责人，另回项目群 @ 后端、等他修好再复测（lib/lark-env-down-post，aven 11-30）。
 */
export const envDownAiResult = (result) => {
  const line = envDownNote({ env: result.env, envDown: result.envDown })
  return {
    status: 'blocked',
    summary: line,
    checks: result.specRuns.filter((run) => run.outDir).map((run) => `selftest ${run.name}：${run.status}（${run.outDir}）`),
    changedFiles: [],
    warnings: [],
    blockers: [`${line}，请后端看一下`],
    owner: '后端',
    nextStep: `后端修好 ${result.env} 后重新复测（私信 bot「复测 ${result.env}」）`,
    envDown: result.deployCheck?.stop ? null : { env: result.env, ...result.envDown },
    report: { subject: `${result.env} 复测（环境不可用，已停）`, answer: `${line}。已停下，不再重跑 / 排查。`, items: [...retestReportItems(result), ...(result.trivial || []).map((item) => ({ mark: 'not_done', name: caseName(item), note: line, evidence: 'none' }))] },
  }
}

/** 部署核对没过、整单停下的（站点版本不含这次的提交；11-27 起产物的疑点不再叫停，这里的 stale / page-missing 只为旧任务留着）：不跑 spec、不开模型，blocked 报出来。 */
export const deployCheckStopAiResult = (result) => {
  const check = result.deployCheck
  const app = check.apps.find((a) => a.verdict === check.verdict)
  const next = {
    stale: `重新构建 ${app?.app || ''} 并部署 ${result.env} 后，私信 bot「复测 ${result.env}」`,
    'page-missing': `把这次的改动补到 ${app?.page || '这页'} 实际用的那份代码（如 exp-group 下的同名路由），再发 ${result.env}`,
    version: `等 ${result.env} 换上包含 ${short(result.deployCommit)} 的构建（或重新部署）后再复测`,
  }[check.verdict] || '看部署核对的结论'
  return {
    status: 'blocked',
    summary: check.note,
    checks: check.apps.map((a) => `部署核对 ${a.app}：${a.verdict}（${a.page}${a.version?.live ? `，站点版本 ${a.version.live}` : ''}）`),
    changedFiles: [],
    warnings: [],
    blockers: [check.note],
    nextStep: next,
    report: { subject: `${result.env} 复测（部署核对没过，已停）`, answer: `${check.note}。没跑用例。`, items: retestReportItems(result) },
  }
}

/** 全绿（部署复测、不用模型）时的结果：和执行器交的结果同形，交给 buildOutcome 走同一个证据规则。 */
export const archiveRetestAiResult = (result) => ({
  status: 'done',
  summary: retestSummaryLine(result),
  checks: result.specRuns.filter((run) => run.outDir).map((run) => `selftest ${run.name}：${run.status}（${run.outDir}）`),
  changedFiles: [],
  warnings: [],
  blockers: [],
  report: {
    subject: `${result.env} 复测`,
    answer: result.plan.run.length ? null : `这次改动没碰到已登记用例的关联文件，${result.carry.length} 条用例沿用上次结论`,
    items: retestReportItems(result),
  },
})

/** 模型跑完后把代码这一轮的条目并进它的 report（同名的以代码跑的为准），实测记录合并。就地改 aiRun.result.report。 */
export const applyArchiveRetest = ({ task, aiRun, evidence }) => {
  const result = task?.archiveRetest
  if (!result || !aiRun?.result) return evidence
  const items = retestReportItems(result)
  const names = new Set(items.map((item) => item.name))
  const report = aiRun.result.report && typeof aiRun.result.report === 'object' ? aiRun.result.report : { subject: `${result.env} 复测`, answer: null, items: [] }
  aiRun.result.report = { ...report, items: [...items, ...(Array.isArray(report.items) ? report.items : []).filter((item) => !names.has(item?.name))] }
  return mergeEvidence(result.evidence, evidence)
}

const resultLine = (r) => `${r.env} ${r.ok ? '✅' : '❌'}${r.cause ? `（${r.cause}${r.causeNote ? `：${r.causeNote}` : ''}）` : ''} ${short(r.commit)} ${String(r.at || '').slice(0, 16)} 证据 ${r.evidence}`

/**
 * 交给模型的那一段：代码已经跑过什么、只剩哪些要它管。红的每条带用例账（spec、本轮失败步骤、这轮证据、以前的结果、该环境的经验）。
 * view：archiveView（取以前的结果和经验）；specsDir：spec 所在目录。
 */
export const buildArchiveRetestBlock = ({ result, view = null, specsDir = '' }) => {
  if (!result) return ''
  const cases = new Map((view?.cases || []).map((item) => [item.key, item]))
  const pitfalls = (view?.pitfalls || []).filter((p) => !p.env || String(p.env).split(/[,\s]+/).includes(result.env))
  const redLines = result.red.flatMap((item) => [
    `- ${caseName(item)}｜spec ${specsDir ? `${specsDir}/` : ''}${item.spec}.mjs｜本轮证据 ${item.outDir || '（没出报告）'}${item.why ? `｜发之后还跑它：${item.why}` : ''}`,
    ...item.failedSteps.slice(0, 4).map((step) => `  失败步骤：${step}`),
    ...(item.facts?.screenshots || []).map((path) => `  失败那步的截图：${path}`),
    item.facts?.failedRequests?.length ? `  失败请求：${item.facts.failedRequests.join('；')}` : null,
    item.facts?.pageErrors?.length ? `  页面报错：${item.facts.pageErrors.join('；')}` : null,
    item.facts?.ownerMismatches?.length ? `  页面归属：${item.facts.ownerMismatches.join('；')}` : null,
    item.cause ? `  自测工具归的原因：${item.cause}${item.causeNote ? `（${String(item.causeNote).slice(0, 200)}）` : ''}` : null,
    item.rerun ? `  重跑这条：${item.rerun}` : null,
    ...Object.values(cases.get(item.key)?.results || {}).filter((r) => r.env !== 'local').sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 3).map((r) => `  以前：${r.spec} ${resultLine(r)}`),
  ])
  const check = result.deployCheck
  const checked = check && judgeDeploy({ subject: 'deploy', env: result.env, check, runs: relatedRunsOf({ smokeRuns: check.smokeSpecs || [] }), envDown: result.envDown }).mark === 'ok'
  const doubt = check?.suspect?.settled === 'confirmed' ? `- 部署核对的疑点（先看红的是不是这个原因）：${check.suspect.note}` : null
  return [
    `按用例账的复测（代码已做完，${retestSummaryLine(result)}）：`,
    checked ? `- 部署提交 ${short(result.deployCommit)} 已由代码核对（站点版本含它${check.apps.some((a) => a.verdict === 'fresh') ? '、这页加载的 JS 里有这次的改动' : ''}${check.smoke === 'passed' ? '、冒烟过了' : ''}），不用再查部署 / 版本。` : null,
    doubt,
    result.green.length ? `- 已绿（不用重跑、不用列，worker 会并进结论）：${result.green.map(caseName).join('；')}` : null,
    (result.localVerified || []).length ? `- 本地连 ${result.env} 已验、部署核对一致（不用测、不用列）：${result.localVerified.map(caseName).join('；')}` : null,
    result.blocked.length ? `- 没跑成（worker 记没验证）：${result.blocked.map((item) => `${caseName(item)}（${firstLine(item.note, 40)}）`).join('；')}` : null,
    result.carry.length ? `- 沿用上次结论（关联文件这次没改，不测）：${result.carry.length} 条` : null,
    (result.notDeployed || []).length ? `- 关联改动在这次没重新部署的应用里（不测、不用列）：${result.notDeployed.length} 条` : null,
    (result.trivial || []).length ? `- 关联改动只是展示（文案 / 空格 / className）的用例，不跑整页 spec：只打开页面核对改的那一点，每条一项写进 report.items（name 用用例名）：${result.trivial.map((item) => `${caseName(item)}（${item.note}）`).join('；')}` : null,
    result.red.length ? '红了的（你只查这些。每条下面已列出失败那步的截图、失败请求、页面报错和重跑命令，先看这些判原因——产品 bug / 脚本问题 / 环境 / 数据，不用再翻报告目录找；脚本问题就修 spec 再用列出的命令重跑一次；结论按用例名写进 report.items，原因写进 archiveDelta 给那次结果补 cause）：' : null,
    ...redLines.filter(Boolean),
    result.unknown.filter((u) => u.reason === 'no-spec').length ? `- 受这次改动影响、但没有现成 spec 的用例（照原来的办法测，测完把 spec 和用例登记进 archiveDelta）：${result.unknown.filter((u) => u.reason === 'no-spec').map(caseName).join('；')}` : null,
    result.uncovered.length ? `- 这次改了、没有任何用例登记的文件（只测这些改动，测完把关联文件登记进 archiveDelta 的 cases）：${result.uncovered.slice(0, 20).join('、')}` : null,
    pitfalls.length && result.red.length ? `${result.env} 上记过的坑：\n${pitfalls.slice(0, 8).map((p) => `- ${firstLine(p.text, 200)}`).join('\n')}` : null,
    '别的都别重测；已绿的不要再写进 items。',
    `测的过程中再遇到环境的关键公共接口（/fe-ex-api/common/…）回 5xx：立刻停，status=blocked，blockers 写哪个接口、几点、状态码，不重跑、不排查、不改 spec（后端恢复后会重新复测）。`,
  ].filter(Boolean).join('\n')
}
