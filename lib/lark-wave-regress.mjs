/**
 * 发完之后、构建期间并行跑这次改动碰到的历史用例——只记不拦（aven 11-27 晚定，docs/plan/plan-bug-flow-2026-11-27.md 5.7）。
 * 为什么不放进发版闸：回放 PR-02679 发一次 test（改 6 个文件）要跑 7 个历史用例，每周 30 次的 test 发版每次多等 5–10 分钟；
 * 而 11-26 那 338 次用例里历史用例没拦下过一个真问题。放到 Jenkins 构建那十几分钟里跑，不占发版时间；红了在构建还没完的时候就知道。
 * 流程（按状态对账，不靠一次性触发）：
 *   lark-ship 发成功 → 记一条待办（lib/lark-wave-store writeRegressPending，同一需求环境连着发几次各记各的、排队跑）→ worker 每分钟看一眼，发版前自测那边空着就跑
 *   → 在合并提交上、本地连目标环境跑（共享自测服务，和发版闸同一个入口）→ 红的重跑一次 → 结果记下来（regress.json + 检查的账）。
 *   还红的：看结构是环境问题（登录失效 / 接口 5xx）记没验到；其余私信负责人一条，带证据。不退回修复、不拦、不动 bug 表。
 * 挑哪些（affectedSpecsOf，纯函数，只看用例账）：
 *   · 这次发的改动（合并提交相对它的第一个父提交）碰到了这条用例的关联文件；只动展示的文件（改文案 / className / 空白）不算；
 *   · 这条用例最近一次结果是绿的——「回归」就是原来是好的。最近一次就是红的、没跑出过结果的不挑（只在部署后成立的断言、数据早变了、
 *     取证用的一次性用例都在这一类，11-26 的 132 次红里约 126 次是它们）；
 *   · 本地连这个环境、在同样的内容上已经跑绿过的沿用（会话开发时自己跑的 selftest 也记在用例账里，env = local-<环境>）；
 *   · 发版闸这一轮已经跑过的（bug 检查、新写的用例）不重复；一次最多 REGRESS_MAX_SPECS 个，多出来的记数、不跑（不长时间占着自测服务）。
 * 部署后的结论里（lib/lark-archive-retest-run）按这里的结果写「构建期间本地跑过」。
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { readFailedRequests } from './lark-archive-retest-run.mjs'
import { bugGateModeOf, isBugCase, runSpecsOnCommit } from './lark-bug-selftest-gate.mjs'
import { appendLedgerRows, failureFieldsOf, readLedger, summarizeLedger } from './lark-check-ledger.mjs'
// ship-regression 试运行攒多少次私信一次账面数字（11-27 夜立、11-30 aven 看过定维持只记）；12-09 起检查表不再按次数自动升成拦，这个数只管私信
const PROMOTE_MIN_RUNS = 10
import { P2C_ARCHIVE_LIB, consumerRoot, importShared, prdCacheRoot } from './lark-paths.mjs'
import { trivialFileDiff } from './lark-retest-scope.mjs'
import { specNameOf } from './lark-wave.mjs'
import { evidenceOf, notRunWhyOf, structuralEnvOf } from './lark-wave-red.mjs'
import { WAVE_DIR, clearRegressPending, listRegressPending, listWaves, noteRegress, readRegressPending, writeRegressPending } from './lark-wave-store.mjs'

export const REGRESS_MAX_SPECS = 12
// 待办多久没跑成就不跑了（构建早完了，结论没人等）；同一条自己出错最多几次（worker 重启打断的不算）
export const REGRESS_TTL_MS = 2 * 3600_000
export const REGRESS_MAX_ATTEMPTS = 2
// 这次发版动了这么多文件就不逐个看「是不是只动展示」了（每个文件一次 git diff）
const TRIVIAL_SCAN_MAX_FILES = 60

// 只改了测试 / 文档不算碰到（运行时行为没变）；和共用库 planRetest 同一口径
const NON_RUNTIME_RE = /(?:^|\/)__tests__\/|\.test\.[cm]?[jt]sx?$|\.md$|(?:^|\/)docs\//
const stampOf = (result) => Date.parse(result?.at || '') || 0
const short = (sha) => String(sha || '').slice(0, 8)
// 用例账里的提交号有长有短（selftest 记 10 位），按前缀认
const sameCommit = (a, b) => Boolean(a && b) && (String(a).startsWith(String(b)) || String(b).startsWith(String(a)))

/** 本地连某环境跑的结果，在用例账里记成哪个 env（selftest.mjs：连 dev 记 local，连 test / pre 记 local-<环境>）。 */
export const ledgerEnvOf = (env) => (env === 'dev' ? 'local' : `local-${env}`)

/**
 * view：archiveView 的结果；lib：共用库（linkedFilesOf / pathTouches / specNameOf）；shipFiles：这次发版碰到的文件；
 * diffSince(commit) → 从那个提交到这次发的代码改过的文件，认不出返回 null；specExists(name)；skip：发版闸这一轮已经跑过的 spec。
 * 返回 { run: [{ spec, key, matched }], carried: [{ spec, key, commit }], stale: [{ spec, key, why }] }：
 *   run 要跑的（最近绿过的在前）；carried 同样内容上本地已经跑绿过、沿用；stale 碰到了但不挑的。
 */
export const affectedSpecsOf = ({ view, env, lib, shipFiles = [], diffSince = () => null, specExists = () => true, skip = [] }) => {
  const out = { run: [], carried: [], stale: [] }
  const files = (shipFiles || []).filter((file) => !NON_RUNTIME_RE.test(file))
  if (!files.length || !lib?.linkedFilesOf || !lib?.pathTouches) return out
  const ledgerEnv = ledgerEnvOf(env)
  const skipped = new Set(skip)
  const seen = new Set()
  const touchedBy = (linked, list) => list.filter((file) => !NON_RUNTIME_RE.test(file) && linked.some((pattern) => lib.pathTouches({ pattern, file })))
  for (const item of view?.cases || []) {
    if (item.status === 'retired' || isBugCase(item)) continue
    const linked = lib.linkedFilesOf({ item, assets: view.assets, specExists })
    if (!linked?.by) continue
    const matched = touchedBy(linked.files, files)
    if (!matched.length) continue
    const results = Object.values(item.results || {}).filter((result) => result?.spec).sort((a, b) => stampOf(b) - stampOf(a))
    const latest = results[0] || null
    const spec = latest ? lib.specNameOf(latest.spec) : null
    if (!spec || skipped.has(spec) || seen.has(spec)) continue
    seen.add(spec)
    if (latest.ok !== true) {
      out.stale.push({ spec, key: item.key, why: '最近一次不是绿的' })
      continue
    }
    if (!specExists(spec)) {
      out.stale.push({ spec, key: item.key, why: '用例文件不在了' })
      continue
    }
    const anchor = results.find((result) => result.env === ledgerEnv && result.ok === true && lib.specNameOf(result.spec) === spec && result.commit)
    const since = anchor ? diffSince(anchor.commit) : null
    if (since && !touchedBy(linked.files, since).length) out.carried.push({ spec, key: item.key, commit: anchor.commit })
    else out.run.push({ spec, key: item.key, matched, at: stampOf(latest) })
  }
  out.run.sort((a, b) => b.at - a.at)
  return out
}

/**
 * 重来时用：清单里哪些 spec 上一趟已经在这个合并提交上、本地连这个环境跑绿了（用例账里记着），不用再跑。纯函数。
 * 为什么要把清单记在待办上、重来照清单办（11-27 PR-02679 发 dev）：用例账里一个 spec 在一个环境只留最近一次结果，
 * 头一趟跑红的把原来的绿盖掉了；被 worker 重启打断后重新挑，这几个就成了「最近一次不是绿」、不挑，红的没人知道。
 */
export const ownGreenOf = ({ view, env, lib, target, specs = [] }) => {
  const wanted = new Set(specs)
  const ledgerEnv = ledgerEnvOf(env)
  const out = new Set()
  for (const item of view?.cases || []) {
    for (const result of Object.values(item.results || {})) {
      if (result?.env !== ledgerEnv || result.ok !== true || !sameCommit(result.commit, target)) continue
      const spec = lib.specNameOf(result.spec)
      if (wanted.has(spec)) out.add(spec)
    }
  }
  return out
}

/** 还红的那几条，私信负责人的话：第一句说清是什么、不影响发版，再列证据。纯函数。 */
export const regressNote = ({ project, env, mergeSha, ran, reds }) => [
  `${project} 发 ${env} 之后（构建期间），本地连 ${env} 跑了这次改动碰到的 ${ran} 个历史用例，${reds.length} 个红（重跑还红）。只记不拦，这次发版照常走；是真问题就改了再发，是用例过期就改用例。`,
  ...reds.map((ev) => `- ${ev.spec}：红在 ${(ev.failedSteps || []).length ? ev.failedSteps.slice(0, 2).join(' ｜ ') : '见报告'}${(ev.requests || []).length ? `；失败请求 ${ev.requests.slice(0, 2).join('；')}` : ''}；报告 ${ev.outDir || '无'}`),
  `验的是合并提交 ${short(mergeSha)}。`,
].join('\n')

/**
 * 试运行的收尾（aven 11-27 夜「次数够了会告诉我结果吗」）：按发版算攒够 PROMOTE_MIN_RUNS 次的那一回，私信一次账面数字，拦不拦由人定。
 * sum：summarizeLedger 里 ship-regression 那一项。纯函数。
 */
export const enoughRunsNote = (sum) => {
  const verdict = sum.unjudged
    ? `还有 ${sum.unjudged} 次红的没判是不是真问题，判完才看得出要是拦会不会拦错（node scripts/lark-check-ledger.mjs 下面列着）。`
    : sum.notReal
      ? `要是拦，会拦错 ${sum.notReal} 次。`
      : sum.failed
        ? '红的都是真问题，要是拦不会拦错。'
        : '一次都没红过：拦了不会拦错，也没抓到过问题。'
  return `发完之后、构建期间跑历史用例这道检查（现在只记不拦），按发版算攒够 ${PROMOTE_MIN_RUNS} 次了：跑 ${sum.runs} 次、红 ${sum.failed} 次——真问题 ${sum.real}、不是真问题 ${sum.notReal}、没判 ${sum.unjudged}${sum.notRun ? `；另有 ${sum.notRun} 次没跑成不算` : ''}。${verdict}要不要改成拦你定。`
}
const ledgerSummary = () => summarizeLedger(readLedger()).find((item) => item.id === 'ship-regression') || null

const git = (cwd, args) => {
  try {
    // 带超时：fetch 连不上别把 worker 卡住（挑用例整段实测 2–5 秒，一次发版一回）
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024, timeout: 30_000 })
  } catch {
    return null
  }
}
const realGit = (repo) => ({
  fetch: (env) => git(repo, ['fetch', '-q', 'origin', env]),
  files: (from, to) => {
    const out = git(repo, ['diff', '--name-only', from, to])
    return out === null ? null : out.split('\n').filter(Boolean)
  },
  diffText: (from, to, path) => git(repo, ['diff', from, to, '--', path]),
})

/**
 * 跑一条待办。job：{ project, env, mergeSha, head }。返回记下的那条记录（没东西可跑也记一条，status 说明原因）。
 * deps：{ lib?, git?, runNode?, readFailedRequests?, notify(text, { kind, key })?, listWaves?, specExists?, appendLedger?, dir?, now? }。
 */
export const runRegress = async ({ job, localConfig = {}, deps = {} }) => {
  const { project, env, mergeSha, head = null } = job
  const dir = deps.dir || WAVE_DIR
  const now = deps.now || Date.now
  const g = deps.git || realGit(consumerRoot)
  const save = (record) => {
    const full = { at: new Date(now()).toISOString(), head, ...record }
    noteRegress({ project, env, commit: mergeSha, record: full, dir })
    return full
  }
  g.fetch?.(env)
  const shipFiles = g.files(`${mergeSha}^1`, mergeSha)
  if (!shipFiles) return save({ status: 'skipped', why: '认不出合并提交改了哪些文件' })
  const lib = deps.lib || (await importShared(P2C_ARCHIVE_LIB).catch(() => null))
  if (!lib?.archiveView) return save({ status: 'skipped', why: '用例账读不到' })
  const view = lib.archiveView(lib.readArchive({ cacheRoot: prdCacheRoot, id: project }))
  const specsDir = join(prdCacheRoot, project, 'browser-specs')
  const specExists = deps.specExists || ((name) => existsSync(join(specsDir, `${name}.mjs`)))
  // 只动展示的文件（改文案 / className / 空白）不算碰到：11-25 删一个 JSX 空白拉进来 5 个整页用例、5 个假红
  const runtimeFiles = shipFiles.length <= TRIVIAL_SCAN_MAX_FILES ? shipFiles.filter((path) => !trivialFileDiff({ path, diffText: g.diffText?.(`${mergeSha}^1`, mergeSha, path) || '' })) : shipFiles
  const gateWave = (deps.listWaves || listWaves)({ project, env, dir }).filter((wave) => head && (wave?.head || wave?.commit) === head).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0]
  // 头一趟：挑，并把清单记在待办上；被打断后重来：照记下的清单办，上一趟已经跑绿的不再跑（见 ownGreenOf）
  let specs = Array.isArray(job.picked) ? job.picked : null
  let base = job.pickedBase || { carried: [], stale: 0, capped: 0 }
  const resumed = Boolean(specs)
  if (!specs) {
    const picked = affectedSpecsOf({ view, env, lib, shipFiles: runtimeFiles, diffSince: (commit) => g.files(commit, mergeSha), specExists, skip: [...(gateWave?.round || []), ...(gateWave?.specs || [])] })
    specs = picked.run.slice(0, REGRESS_MAX_SPECS).map((row) => row.spec)
    base = { carried: picked.carried.map((row) => row.spec), stale: picked.stale.length, capped: picked.run.length - specs.length }
    deps.savePlan?.({ picked: specs, pickedBase: base })
  }
  if (!specs.length) return save({ status: 'none', specs: [], results: {}, ...base })
  const doneBefore = resumed ? ownGreenOf({ view, env, lib, target: mergeSha, specs }) : new Set()
  const todo = specs.filter((spec) => !doneBefore.has(spec))

  const run = (list) => runSpecsOnCommit({ d: deps, projectId: project, env, commit: mergeSha, specs: list, repo: consumerRoot, localConfig })
  const first = todo.length ? await run(todo) : { passed: [], failed: [], specRuns: [] }
  if (first.kind === 'unsupported' || first.kind === 'env-down' || first.noResult) return save({ status: 'skipped', why: first.detail || '自测服务没给结果', specs, results: {}, ...base })
  const runs = new Map((first.specRuns || []).map((row) => [row.name, row]))
  const passed = new Set([...doneBefore, ...(first.passed || [])])
  const firstRed = [...new Set((first.failed || []).map(specNameOf))]
  // 没出结果的（跑到一半机器睡了 / 进程被掐）和红的一起重跑一次：11-27 PR-02679 发 dev，一条跑到第 9 步机器合盖，整条记成了「绿（跑 3 个）」
  // 合并后的代码构建不过（selftest 汇总的 buildErrors）：站点起不来、用例一条没跑，重跑也一样（11-27 PR-02679 发 dev 86d753e5：白等两趟 6 分钟，还记成了「green」）。
  // 这里不私信：发之前有发版前自测的构建检查（lib/lark-wave-build），发之后 Jenkins 会挂、部署那头报
  const broken = (first.buildErrors || [])[0] || null
  const firstLost = todo.filter((spec) => !passed.has(spec) && !firstRed.includes(spec))
  const retry = [...firstRed, ...(broken ? [] : firstLost)]
  let stillRed = []
  if (retry.length) {
    const again = await run(retry).catch(() => null)
    for (const row of again?.specRuns || []) runs.set(row.name, row)
    for (const spec of again?.passed || []) passed.add(spec)
    const redAgain = new Set((again?.failed || []).map(specNameOf))
    stillRed = again ? retry.filter((spec) => redAgain.has(spec)) : []
  }
  const noted = []
  const notVerified = []
  for (const spec of stillRed) {
    const runRow = runs.get(spec) || null
    const ev = evidenceOf({ spec, run: runRow, failedRequests: runRow ? (deps.readFailedRequests || readFailedRequests)(runRow.outDir) : [], specsDir })
    const reason = structuralEnvOf({ run: runRow })
    if (reason) notVerified.push({ spec, reason })
    else noted.push(ev)
  }
  const red = new Set(noted.map((ev) => ev.spec))
  // 重跑一次还是没结果的：记没验到，不算绿。原因照 selftest 汇总里这条的结论写（登录失效、dev server 起不来、部署版本不含……，lib/lark-wave-red notRunWhyOf），
  // 汇总里没有这条才写「没给结果」
  for (const spec of specs) if (!passed.has(spec) && !red.has(spec) && !notVerified.some((row) => row.spec === spec)) notVerified.push({ spec, reason: broken ? `合并后的代码构建不过：${String(broken.message || '').slice(0, 160)}${broken.file ? `（${broken.file}${broken.line ? `:${broken.line}` : ''}）` : ''}` : notRunWhyOf(runs.get(spec) || null) })
  const results = Object.fromEntries(specs.map((spec) => [spec, red.has(spec) ? 'failed' : passed.has(spec) ? 'passed' : 'not-run']))
  // 一条都没验到（全是没跑成 / 环境原因）不叫绿
  const record = save({ status: noted.length ? 'red' : passed.size ? 'green' : 'unverified', specs, results, noted: noted.map((ev) => ({ spec: ev.spec, step: ev.failedSteps[0] || null, outDir: ev.outDir })), notVerified, ...base })
  // 记账前后各看一眼次数：正好跨过 PROMOTE_MIN_RUNS 的那一回私信一次（补跑同一次发版次数不变，不会再发）
  const sumOf = () => {
    try {
      return (deps.ledgerSummary || ledgerSummary)()
    } catch {
      return null
    }
  }
  const before = sumOf()
  // 记进检查的账（只记不拦）：一个用例一行，同一次发版带同一个 run（合并提交）、账上算一次；攒够次数、看红的里有几次是真问题，再决定要不要让它拦发版
  try {
    // 红的 / 没跑成的带上原因（红在哪一步、没验到的原因）和用例产物目录（failureFieldsOf 截、拼）
    const whyOf = (spec) => noted.find((ev) => ev.spec === spec)?.failedSteps?.[0] || notVerified.find((row) => row.spec === spec)?.reason || ''
    ;(deps.appendLedger || appendLedgerRows)(specs.map((spec) => ({ at: record.at, taskId: `regress-${project}-${env}`, epoch: 0, id: 'ship-regression', status: results[spec], enforce: 'note', blocked: false, diffHash: `${spec}@${mergeSha}`, run: mergeSha, ...failureFieldsOf({ status: results[spec], reason: whyOf(spec), evidence: runs.get(spec)?.outDir || null }) })))
  } catch (error) {
    console.warn(`[lark-worker] 历史用例的结果没记进检查账（不影响）：${String(error?.message || error).slice(0, 120)}`)
  }
  const after = sumOf()
  if ((before?.runs || 0) < PROMOTE_MIN_RUNS && (after?.runs || 0) >= PROMOTE_MIN_RUNS) await deps.notify?.(enoughRunsNote(after), { kind: 'wave_result', key: `ship-regression-enough-${PROMOTE_MIN_RUNS}`, ask: { question: 'check_promote', params: { check: 'ship-regression' } } })
  if (noted.length) await deps.notify?.(regressNote({ project, env, mergeSha, ran: specs.length, reds: noted }), { kind: 'wave_regress', key: `regress-${project}-${env}-${short(mergeSha)}` })
  return record
}

/**
 * worker 用的调度：每分钟 tick 一次，一次只跑一条；发版前自测那边在跑（isBusy）就让它先。
 * 跑成了清掉待办；跑的过程出错不清，下一分钟再试（出错最多 REGRESS_MAX_ATTEMPTS 次，worker 重启打断的不算）；过了 REGRESS_TTL_MS 的直接清。
 * deps：{ localConfig, notify, isBusy?, dir?, now?, run? }（其余透传给 runRegress）。
 */
export const createRegressRunner = (deps) => {
  let current = null
  const dir = deps.dir || WAVE_DIR
  const tick = async () => {
    if (current || deps.isBusy?.() || bugGateModeOf(deps.localConfig) === 'off') return
    const now = (deps.now || Date.now)()
    let job = null
    for (const row of listRegressPending({ dir }).sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
      if (now - (Date.parse(row.at) || 0) > REGRESS_TTL_MS || (row.attempts || 0) >= REGRESS_MAX_ATTEMPTS) clearRegressPending({ project: row.project, env: row.env, mergeSha: row.mergeSha, dir })
      else job ||= row
    }
    if (!job) return
    current = job
    console.log(`[lark-worker] 构建期间跑历史用例：${job.project} ${job.env} 合并提交 ${short(job.mergeSha)}`)
    // 这条待办现在的样子（跑的过程中清单会记上去）；被清掉了（过期）返回 null
    const mine = () => readRegressPending({ project: job.project, env: job.env, mergeSha: job.mergeSha, dir })
    const savePlan = (plan) => mine() && writeRegressPending({ ...mine(), dir, ...plan })
    ;(deps.run || runRegress)({ job, localConfig: deps.localConfig, deps: { ...deps, savePlan } })
      .then((record) => {
        console.log(`[lark-worker] 构建期间跑历史用例：${job.project} ${job.env} ${record.status}（跑 ${(record.specs || []).length} 个${record.carried?.length ? `，沿用 ${record.carried.length} 个` : ''}${record.capped ? `，超上限没跑 ${record.capped} 个` : ''}${record.noted?.length ? `，红 ${record.noted.map((row) => row.spec).join('、')}` : ''}${record.notVerified?.length ? `，没验到 ${record.notVerified.map((row) => row.spec).join('、')}` : ''}${record.why ? `；${record.why}` : ''}${record.notVerified?.[0]?.reason && record.status === 'unverified' ? `；${record.notVerified[0].reason}` : ''}）`)
        clearRegressPending({ project: job.project, env: job.env, mergeSha: job.mergeSha, dir })
      })
      .catch((error) => {
        console.warn(`[lark-worker] 构建期间跑历史用例出错（${job.project} ${job.env}，下一分钟再试）：${String(error?.message || error).slice(0, 200)}`)
        // 只有自己出错才记一次；worker 重启打断的不记（11-27 晚一晚上重启十几次，头一条待办跑了 8 分钟被重启打断），留给 2 小时的时限兜底
        if (mine()) writeRegressPending({ ...mine(), dir, attempts: (job.attempts || 0) + 1 })
      })
      .finally(() => {
        current = null
      })
  }
  return { tick, busy: () => Boolean(current), current: () => current }
}
