/**
 * 复测按用例账走——跑的那一半（规则与条目在 lib/lark-archive-retest.mjs，挑用例在共用库 prd-archive 的 planRetest）：
 *   git：取该环境的部署提交（部署复测用合并提交，实测单用 origin/<环境>），各用例上次结论的提交到它 diff --name-only；
 *   登录：开跑前一次拿好——C 端 bot 号、后台号都走 tools/env-login.mjs（C 端 20 分钟内复用、过了重登；后台由登录模块探活、失效才重登，
 *        和 PTC 同一份会话文件），再把会话文件交给 selftest，几组 spec 同时跑也不各登各的互相踢；
 *        跑完有 spec 因登录态失效记 not-covered 的，--fresh 重登一次、只重跑那几个；
 *   跑：一次 PTC selftest.mjs --deployed --only <受影响的 spec> --jobs 3，一个全局并发池：--only 按各 spec 在该环境上次的耗时降序排
 *        （没有历史的排最前），selftest 按这个顺序取，最长的先开跑；spec 登记的 runEnv（测试券号等）由 selftest 按用例账自己带。
 *        并发轮里超时类的红（首个失败步骤 errorName=TimeoutError），selftest 在并发轮结束后逐个单跑确认一次（单跑绿以单跑为准、
 *        注明「并发下超时、单跑通过」，单跑仍红才算红交给模型）；断言失败、前提不成立这类确定性的红不单跑，直接交给模型；
 *        这里不再重试。结果它自己记进用例账（单一写入点，两次都记）。
 * 不读人话：挑什么、跑什么只看用例账里的结构（关联文件、spec、结果的环境 / 提交）。所有外部调用可注入（单测、模拟脚本）。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { deployChangeItems } from './lark-deploy-changes.mjs'
import { COMMIT_TASK_TRAILER_FORMAT, withTaskTag } from './lark-commit-tag.mjs'
import { commitSelfTestOf } from './lark-selftest-record.mjs'
import { P2C_ARCHIVE_LIB, P2C_SELFTEST_TOOL, P2C_SMOKE_SPEC_LIB, consumerRoot, importShared, larkTasksDir, prdCacheRoot } from './lark-paths.mjs'
import { archiveRetestEnvOf, failureFactsOf, lastSpecDurations, orderSpecsLongestFirst, parseRunDirName, postDeployReasonOf, rerunCommandOf, retestEvidenceOf, sortRetestRuns } from './lark-archive-retest.mjs'
import { applySmokeResults, runDeployCheck, settleSuspect, writeGeneratedSpec } from './lark-deploy-check.mjs'
import { envDownNote, envDownOfRuns, settleRun, smokeRunsOf, smokeStateOf } from './lark-verdict.mjs'
import { CHECK_ONLY_ENVS, coveringSpecsOf, localResultsOf, shippedWaveOf, specDeployableOf, splitByDeployable, splitByDeployedApps, splitByWave, splitTrivialRuns, unverifiedChangeFiles, withRegress } from './lark-retest-scope.mjs'
import { listWaves, readRegress } from './lark-wave-store.mjs'
import { killGroup, trackGroup } from './lark-process-group.mjs'

const archiveLib = await importShared(P2C_ARCHIVE_LIB).catch(() => null)

export const SELFTEST_TIMEOUT_MS = 20 * 60_000
// 复测一共开几个浏览器（一个全局池，不再按 runEnv 分组各开各的）
export const RETEST_JOBS = 3

const gitRun = ({ cwd, args, timeoutMs = 60_000 }) => {
  const result = spawnSync('git', ['-C', cwd, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 })
  return result.status === 0 ? result.stdout : null
}

/**
 * 真实的 git 依赖：取提交、diff 改动文件（认不出返回 null）。本地认不出的提交才 fetch 一次（合并提交是 lark-ship 在本机合的，
 * 一般本地就有；远端连不上时 fetch 要卡到超时，所以不每次都 fetch）。
 */
/** git log --format=%x1e%H%x1f%s[%x1f<lark-task trailer>] --name-only 的输出 → [{ sha, subject, files }]；trailer 里的任务 id 接回标题末尾（新旧提交都认）。纯函数。 */
export const parseCommitLog = (text) => String(text || '').split('\x1e').map((block) => block.trim()).filter(Boolean).map((block) => {
  const [head, ...files] = block.split('\n')
  const [sha, subject = '', trailer = ''] = head.split('\x1f')
  return { sha, subject: withTaskTag(subject, trailer), files: files.map((line) => line.trim()).filter(Boolean) }
})

const RUN_DIR_PREFIX_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/
/**
 * 各 spec 最近一次本地跑实际执行到的源文件（report.json 的 coveredFiles，PTC 本地模式才有；部署后跑的没有）→ Map<spec, Set<file>>。
 * 最近那次没收到覆盖的往前找；都没有的不在里面。空数组也算没收到（aven 11-30 PR-02679：发版闸在合并后的代码上跑，
 * coveredFiles 记成 []，把之前本地跑收到的 603 个文件盖掉，7 项改动全报「生效没验到」；web 用例不可能一个源文件都不执行）。
 */
export const readSpecCoverage = ({ browserDir, specs = [], list = readdirSync, read = readFileSync }) => {
  const coverage = new Map()
  let dirs = []
  try {
    dirs = list(browserDir)
  } catch {
    return coverage
  }
  for (const spec of specs) {
    const runs = dirs.filter((dir) => RUN_DIR_PREFIX_RE.test(dir) && dir.replace(RUN_DIR_PREFIX_RE, '') === spec).sort().reverse()
    for (const dir of runs) {
      let files = null
      try {
        files = JSON.parse(read(join(browserDir, dir, 'report.json'), 'utf8')).coveredFiles
      } catch {
        files = null
      }
      if (Array.isArray(files) && files.length) {
        coverage.set(spec, new Set(files))
        break
      }
    }
  }
  return coverage
}

/** bug 表记录 ID → bug 编号（bot 接单时记在任务正文「bug 编号：」里）；没有返回 null。 */
export const realBugNoOf = (recordId) => {
  try {
    return /bug 编号：(\S+)/.exec(JSON.parse(readFileSync(join(larkTasksDir, `${recordId}.json`), 'utf8')).text || '')?.[1] || null
  } catch {
    return null
  }
}

/** 部署复测：这回部署的每项改动的结论（lib/lark-deploy-changes）；不是部署复测、合并提交不是合并（快进）、git 读不到时为空。 */
const deployChangesOf = ({ task, git, deployCommit, waves, regress = null, cacheRoot, projectId, env, specRuns = [], deployCheck = null, envDown = null, deps = {} }) => {
  if (!task.deployRetest || !deployCommit || !git.commits) return []
  const changes = git.commits(`${deployCommit}^1`, `${deployCommit}^2`) || []
  if (!changes.length) return []
  // 本地证据：发出去的那轮 + 构建期间在合并提交上跑绿的历史用例（同挑范围那边 lib/lark-retest-scope localResultsOf，PR-02679 12-07）
  const results = localResultsOf({ wave: shippedWaveOf({ waves, deployCommit, git }), regress })
  const gate = Object.keys(results).length ? { results } : null
  const specs = [...new Set([...Object.keys(gate?.results || {}), ...specRuns.map((run) => run.name)])]
  const coverage = (deps.readCoverage || readSpecCoverage)({ browserDir: join(cacheRoot, projectId, 'browser'), specs })
  const selfTestOf = deps.selfTestOf || ((change) => commitSelfTestOf({ project: projectId, env, sha: change.sha, subject: change.subject }))
  return deployChangeItems({ changes, bugNoOf: deps.bugNoOf || realBugNoOf, project: projectId, env, coverage, gate, specRuns, deployCheck, envDown, selfTestOf })
}

export const realGit = ({ repo = consumerRoot, lib, fetchTimeoutMs = 30_000 }) => {
  let fetched = false
  const revParse = (ref) => gitRun({ cwd: repo, args: ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`] })?.trim() || null
  return {
    fetchEnv: (env) => {
      fetched = true
      return gitRun({ cwd: repo, args: ['fetch', '-q', 'origin', env], timeoutMs: fetchTimeoutMs }) != null
    },
    resolve: (ref) => {
      const sha = revParse(ref)
      if (sha || fetched) return sha
      fetched = true
      gitRun({ cwd: repo, args: ['fetch', '-q', 'origin'], timeoutMs: fetchTimeoutMs })
      return revParse(ref)
    },
    diff: (from, to) => {
      const text = gitRun({ cwd: repo, args: ['diff', '--name-only', from, to] })
      return text == null ? null : lib.parseNameOnlyDiff(text)
    },
    // 一个文件的 diff 文本（按改动大小定复测范围，lib/lark-retest-scope）；认不出返回 null
    diffText: (from, to, path) => gitRun({ cwd: repo, args: ['diff', from, to, '--', path] }),
    // 只核部署那一档（lib/lark-retest-scope splitByWave）：收口自测的提交在不在部署里、那几个文件之后变没变
    isAncestor: (a, b) => spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', a, b]).status === 0,
    // 合并提交带上环境的提交（lib/lark-deploy-changes）：[{ sha, subject, files }]，旧的在前；认不出返回 null
    commits: (from, to) => {
      const text = gitRun({ cwd: repo, args: ['log', '--no-merges', '--reverse', `--format=%x1e%H%x1f%s%x1f${COMMIT_TASK_TRAILER_FORMAT}`, '--name-only', `${from}..${to}`] })
      return text == null ? null : parseCommitLog(text)
    },
    changed: (from, to, files) => {
      const text = gitRun({ cwd: repo, args: ['diff', '--name-only', from, to, '--', ...files] })
      return text == null ? null : text.split('\n').filter(Boolean)
    },
  }
}

const runNode = ({ script, args, env = {}, timeoutMs }) => new Promise((done) => {
  // 自成进程组、超时整组杀（lib/lark-process-group）：复测脚本起的浏览器 / 测试不留孤儿
  const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  trackGroup(child)
  let out = ''
  const timer = setTimeout(() => killGroup(child, 'SIGKILL'), timeoutMs)
  child.stdout.on('data', (chunk) => { out += chunk })
  child.stderr.on('data', (chunk) => { out += chunk })
  child.on('close', (code) => {
    clearTimeout(timer)
    done({ code: code ?? 1, out })
  })
})

// 开跑前探的关键接口（spec 打开活动页 / 登录都要过的公共接口；11-25 test 间歇 503 的就是这几个）
export const PROBE_API_PATHS = ['common/public_info_v4', 'common/ip/info', 'common/user_info_v1']

// 后台站点（spec 的 `export const site`）：开跑前不看 C 端站点和 C 端公共接口
const ADMIN_SITES = new Set(['admin', 'legacy-admin', 'futures-legacy-admin', 'futures-admin'])
// 后台开跑前探哪一页：只登记确定正常时回 200 的（Next 后台登录页；后台根路径正常也回 500，不能探）。
// legacy 后台部署后的页面地址没登记，不探，直接跑它自己的 spec（跑的时候接口挂了由 envDownOfRuns 按 selftest 归的原因认）。
const ADMIN_PROBE_PAGES = { admin: { host: 'cmsadmin', path: '/zh-CN/login' } }
const SPEC_SITE_RE = /^export const site\s*=\s*['"]([\w-]+)['"]/m

/** 这批 spec 跑在哪些站点（读 spec 文件的 `export const site`）；读不到的记 null（按 C 端探，同原来）。 */
export const specSitesOf = ({ specsDir, specs = [], read = readFileSync }) => [...new Set(specs.map((name) => {
  try {
    return SPEC_SITE_RE.exec(read(join(specsDir, `${name}.mjs`), 'utf8'))?.[1] ?? null
  } catch {
    return null
  }
}))]

/**
 * 开跑前看一眼站点打不打得开（只看 HTTP 状态）：被 IP 拦（403「IP Prohibition」）、宕机时整组 spec 都会红，
 * 既白跑十几分钟、又往用例账里记一堆假失败。打不开就不跑，整单停下报环境问题（aven 11-25：不反复浪费时间，人去催后端）。
 * 只探这批 spec 要用的站点（sites，见 specSitesOf）：有 C 端（或认不出站点）的 spec 才探 C 端站点和公共接口，后台 spec 探后台的页
 * （aven 11-27 PR-02374：只发了 admin，C 端 common/ip/info 503 让 admin 冒烟没跑、报成「没生效」）。
 * 返回 { ok, status, paths }：paths 是回 5xx 的接口。
 */
export const realProbe = async ({ env, localConfig, sites = [null], fetchImpl = fetch }) => {
  const base = String(localConfig?.envSites?.[env] || '').replace(/\/+$/, '')
  if (!base) return { ok: true, status: null, paths: [] }
  const headers = { 'User-Agent': 'Mozilla/5.0 (lark-bot retest)' }
  const open = (url) => fetchImpl(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(10_000) })
  try {
    let status = null
    if (sites.some((site) => !ADMIN_SITES.has(site))) {
      const response = await open(`${base}/zh-CN/login`)
      if (response.status >= 400) return { ok: false, status: response.status, paths: [] }
      // 页面开得了不等于后端活着（aven 11-24 PR-02698：test 页面 200、接口全 503，spec 靠 mock 全绿）：再看关键公共接口，任一 5xx 就不跑。
      // 只认 5xx：curl 直打接口常被网关回 403（缺客户端头），那不是环境挂了。
      const bad = []
      for (const path of PROBE_API_PATHS) {
        const api = await open(`${base}/fe-ex-api/${path}`).catch(() => null)
        if (api && api.status >= 500) bad.push(`${path} ${api.status}`)
      }
      if (bad.length) return { ok: false, status: `接口 ${bad.join('、')}`, paths: bad }
      status = response.status
    }
    for (const { host, path } of new Set(sites.map((site) => ADMIN_PROBE_PAGES[site]).filter(Boolean))) {
      const origin = base.replace(/\/\/www\./, `//${host}.`)
      if (origin === base) continue
      const response = await open(`${origin}${path}`)
      if (response.status >= 400) return { ok: false, status: `${host} ${response.status}`, paths: [] }
      status = status ?? response.status
    }
    return { ok: true, status, paths: [] }
  } catch (error) {
    return { ok: false, status: String(error?.name || 'error'), paths: [] }
  }
}

/** 冒烟 spec：按改动文件认受影响的站点，browser-specs/smoke-<站点>.mjs 按 PTC 模板生成（模板改了跟着重写，人写的同名文件不动）。返回 spec 名。 */
export const ensureSmokeSpecs = async ({ specsDir, files, deps = {} }) => {
  const lib = deps.smokeLib || (await importShared(P2C_SMOKE_SPEC_LIB).catch(() => null))
  if (!lib?.sitesOfFiles) return []
  return lib.sitesOfFiles(files).map((site) => {
    const name = lib.smokeSpecNameOf(site)
    writeGeneratedSpec({ file: join(specsDir, `${name}.mjs`), source: lib.smokeSpecSource(site), write: deps.writeFile || writeFileSync })
    return name
  })
}

/** spec 的报告（<outDir>/report.json）；没有 / 读不了给 null。 */
export const readReport = (outDir) => {
  if (!outDir) return null
  try {
    return JSON.parse(readFileSync(join(outDir, 'report.json'), 'utf8'))
  } catch {
    return null
  }
}
/** spec 报告里的失败请求（「<状态码> <地址>」）；没报告给 []。 */
export const readFailedRequests = (outDir) => {
  const report = readReport(outDir)
  return Array.isArray(report?.failedRequests) ? report.failedRequests : []
}
const hhmm = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })

/**
 * 跑一批 spec：返回 { specs: summary.specs, timings: summary.timings, verdict: summary.verdict }（selftest --summary-json，结构见共用清单 selftest 的 contract：
 * 每条 spec 自己带 status / cause / causeNote，整轮带 verdict；bot 只读这份结构，不看退出码和输出文字）。
 * 汇总读不到（selftest 被超时掐掉 / 用法错误——它自己异常退出也会写汇总，verdict = error）：这一批都记「没验到」（not-covered，cause = other），
 * 不记成失败——没有结论不等于红（11-23 两次复测：一条 spec 让 selftest 没出汇总，同一轮 13 / 14 条全被记成 failed，连坐 27 条，交给模型白查）。
 */
// 部署版本的核对：bot 这边由部署等待核站点换没换上这次的构建（lib/lark-deploy-rollout）、部署核对核版本和产物（lib/lark-deploy-check），不让 selftest 再核——
//   · 知道部署提交（合并提交）就传 --deployed-commit：selftest 按它记提交、不拿 worktree 的 HEAD 核；
//   · 不知道（实测单、origin/<环境> 认不出）显式传 --expect-commit none：selftest v1.14 起 --deployed 默认核 ~/github/<需求号> 的 HEAD，
//     而那个 worktree 常有还没发的本地提交（bot 复测的是环境上已经部署的版本），按 HEAD 核会把整批 spec 记成「部署版本不含」没验到。
// 按合并提交 --expect-commit 也不行：这次没重新构建的站点（如只动了后台）的 spec 会被误记 not-covered。
export const selftestArgsOf = ({ projectId, env, specs, deployCommit = null, jobs = RETEST_JOBS, summaryPath }) => [
  projectId, '--deployed', '--env', env, '--only', specs.join(','), '--jobs', String(jobs), '--summary-json', summaryPath,
  ...(deployCommit ? ['--deployed-commit', deployCommit] : ['--expect-commit', 'none']),
]
/**
 * selftest 没出汇总（被超时掐掉 / 异常退出）时，按各 spec 这一轮自己写下的报告（<browserDir>/<开跑时间>-<spec>-deployed-<环境>/report.json，
 * 开跑时间不早于 sinceMs 的最近一份）把结果捞回来（PR-02679 12-07 pre：跑了 20 分钟被掐，跑完的 11 个报告——含覆盖这次改动、8/8 绿的那条和冒烟——
 * 全被记成「没验到」，私信成「生效没验到」）。步骤全过的记 passed；有红步骤 / 登录失效的不下结论（没经过 selftest 归因和单跑确认），记 not-covered；
 * 没报告的照旧 not-covered。纯函数（list / read 注入）。
 */
export const recoverSpecRuns = ({ browserDir, specs = [], env, sinceMs = 0, note, list = readdirSync, read = readFileSync }) => {
  let dirs = []
  try {
    dirs = list(browserDir)
  } catch {
    dirs = []
  }
  const missing = (name) => ({ name, status: 'not-covered', cause: 'other', causeNote: note, note, outDir: null, failedSteps: [] })
  return specs.map((name) => {
    const dir = dirs.map((d) => ({ d, parsed: parseRunDirName(d) }))
      .filter(({ parsed }) => parsed && parsed.spec === name && parsed.env === env && parsed.startedMs >= sinceMs)
      .sort((a, b) => b.parsed.startedMs - a.parsed.startedMs)[0]?.d
    if (!dir) return missing(name)
    const outDir = join(browserDir, dir)
    let report = null
    try {
      report = JSON.parse(read(join(outDir, 'report.json'), 'utf8'))
    } catch {
      return missing(name)
    }
    const steps = Array.isArray(report?.steps) ? report.steps : []
    const failedSteps = steps.filter((step) => step && !step.ok).map((step) => String(step.label || '')).slice(0, 4)
    if (steps.length && !failedSteps.length && !report.loginInvalid) return { name, status: 'passed', outDir, failedSteps: [], note: 'selftest 没出汇总，按这条自己的报告算（步骤全过）' }
    const why = report.loginInvalid ? '登录态失效' : `报告里 ${failedSteps.length} 步红、没经过归因和单跑确认`
    return { ...missing(name), causeNote: `${note}；${why}`, note: `${note}；${why}`, outDir, failedSteps }
  })
}

export const realSelftest = async ({ projectId, env, specs, deployCommit, jobs = RETEST_JOBS, timeoutMs = SELFTEST_TIMEOUT_MS, run = runNode, browserDir = join(prdCacheRoot, projectId, 'browser'), now = Date.now, list, read }) => {
  // 汇总读完就删（12-02：原来从不删，每次复测在系统临时目录留一个 lark-retest-*）
  const summaryDir = mkdtempSync(join(tmpdir(), 'lark-retest-'))
  const summaryPath = join(summaryDir, 'summary.json')
  // 报告目录名的开跑时间只到秒
  const sinceMs = Math.floor(now() / 1000) * 1000
  try {
    const { code, out } = await run({ script: P2C_SELFTEST_TOOL, args: selftestArgsOf({ projectId, env, specs, deployCommit, jobs, summaryPath }), timeoutMs })
    try {
      const summary = JSON.parse(readFileSync(summaryPath, 'utf8'))
      return { specs: summary.specs || [], timings: summary.timings || null, verdict: summary.verdict || null }
    } catch {
      const reason = out.trim().split('\n').slice(-2).join(' / ').slice(0, 200)
      const note = `selftest 没出汇总（退出码 ${code}），没验到：${reason}`
      return { specs: recoverSpecRuns({ browserDir, specs, env, sinceMs, note, ...(list ? { list } : {}), ...(read ? { read } : {}) }), timings: null, verdict: 'error' }
    }
  } finally {
    try { rmSync(summaryDir, { recursive: true, force: true }) } catch {}
  }
}

/**
 * 各 spec 在该环境上次跑了多久（排队用）：读 <cacheRoot>/<ID>/browser/ 下已部署模式的报告目录，目录名是开跑时间，
 * report.json 的修改时间当结束时间、steps 全过算通过；登录态失效的那次（loginInvalid，半路就退了）不算。每个 spec 只看最近 5 次有效的。
 * 读不了返回空表（都当没有历史）。
 */
export const realSpecDurations = ({ cacheRoot, projectId, env, specs }) => {
  const dir = join(cacheRoot, projectId, 'browser')
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return new Map()
  }
  const wanted = new Set(specs)
  const bySpec = new Map()
  for (const name of names) {
    const parsed = parseRunDirName(name)
    if (parsed && parsed.env === env && wanted.has(parsed.spec)) bySpec.set(parsed.spec, [...(bySpec.get(parsed.spec) || []), { ...parsed, name }])
  }
  const readRun = (run) => {
    const reportFile = join(dir, run.name, 'report.json')
    try {
      const endedMs = statSync(reportFile).mtimeMs
      const report = JSON.parse(readFileSync(reportFile, 'utf8'))
      if (report.loginInvalid) return null
      const steps = report.steps
      return { spec: run.spec, env: run.env, startedMs: run.startedMs, endedMs, ok: Array.isArray(steps) ? steps.length > 0 && steps.every((step) => step.ok) : null }
    } catch {
      return null
    }
  }
  const runs = [...bySpec.values()].flatMap((list) => list.sort((a, b) => b.startedMs - a.startedMs).map(readRun).filter(Boolean).slice(0, 5))
  return lastSpecDurations({ runs, env })
}

/** spec 源码；读不到给 null（specDeployableOf 按能跑算）。 */
const readSpecSource = ({ specsDir, name, read = readFileSync }) => {
  try {
    return read(join(specsDir, `${name}.mjs`), 'utf8')
  } catch {
    return null
  }
}

/**
 * 「只补验必要的」要的证据（lib/lark-retest-scope necessaryRetestPlan）：本地跑绿的用例（构建期间那轮）、这回部署的改动里发之前没证据的那几项改到的文件。
 * 改动读不到（快进合并 / git 不认）时 unverifiedFiles = null，没证据的照跑。
 */
const necessaryInputsOf = ({ git, deployCommit, regress, specs = [], cacheRoot, projectId, env, deps = {} }) => {
  const results = localResultsOf({ regress })
  const changes = deployCommit && git.commits ? git.commits(`${deployCommit}^1`, `${deployCommit}^2`) : null
  const coverage = (deps.readCoverage || readSpecCoverage)({ browserDir: join(cacheRoot, projectId, 'browser'), specs: [...new Set([...specs, ...Object.keys(results)])] })
  const selfTestOf = deps.selfTestOf || ((change) => commitSelfTestOf({ project: projectId, env, sha: change.sha, subject: change.subject }))
  const unverifiedFiles = unverifiedChangeFiles({ changes, coverage, results, selfTestOf })
  const covering = coveringSpecsOf({ files: unverifiedFiles, coverage })
  const specsDir = join(cacheRoot, projectId, 'browser-specs')
  const coveringSpecs = covering && new Set([...covering].filter((spec) => specDeployableOf(readSpecSource({ specsDir, name: spec, read: deps.readSpec }))))
  return { results, unverifiedFiles, coveringSpecs }
}

/** 部署核对没过（版本 / 产物不对）时的结果：不登录、不跑 spec、不开模型；受影响的用例都记没验证，原因是部署核对那句。 */
const deployCheckStopped = ({ env, projectId, deployCommit, plan, trivial, waveVerified, notDeployed, deployCheck, changeItems = [], view, specsDir, localConfig, started, now, timings }) => {
  const note = '部署核对没过，没复测'
  const blocked = [...plan.run, ...trivial, ...waveVerified].map((item) => ({ ...item, outDir: null, failedSteps: [], note }))
  return {
    env, projectId, deployCommit, plan, order: [], specRuns: [], green: [], red: [], blocked, carry: plan.carry, notDeployed, trivial: [], localVerified: [], envDown: null,
    unknown: plan.unknown, uncovered: plan.uncovered, deployCheck, changeItems,
    evidence: retestEvidenceOf({ env, envSites: localConfig.envSites, ranCount: 0, probeCalls: deployCheck.requests || 0 }),
    view, specsDir, ms: now() - started, timings,
  }
}

/**
 * 按用例账复测一轮。返回 null = 这单不走（不是 dev / test、没需求号、没建用例账、共用库读不到）。
 * 返回 { env, projectId, deployCommit, plan, order, specRuns, green, red, blocked, carry, notDeployed, unknown, uncovered, deployCheck, evidence, ms, timings }。
 * deployCheck：部署复测才有（lib/lark-deploy-check），stop = 站点版本不含这次的提交、整单停下；suspect = 产物里没搜到特征，不停、按这批用例的结果裁决；
 *   red 的每条带 facts / rerun / why（交给模型用）。
 * order：[{ spec, lastMs }] 实际开跑顺序与上次耗时；timings：{ plan, login, selftest, pool, retry, relogin } 毫秒
 * （pool / retry 是 selftest 报的并发轮 / 单跑确认；relogin 是登录态失效后重登 + 补跑那几个，没有为 null）。
 * deps：{ lib, git, login, selftest, durations, now, deployCheck, readReport, checkOnlyEnvs }，缺的用真的（checkOnlyEnvs 缺省 CHECK_ONLY_ENVS）。
 * planOnly：只出计划（手动脚本 --plan-only）——照样核部署（只读 GET），但不写冒烟 spec、不探站点、不跑 selftest，冒烟不下结论（没跑不等于没过）。
 */
export const runArchiveRetest = async ({ task, projectId, localConfig = {}, planOnly = false, deps = {} }) => {
  const lib = deps.lib || archiveLib
  const env = archiveRetestEnvOf(task)
  if (!lib?.planRetest || !env || !projectId) return null
  const now = deps.now || Date.now
  const started = now()
  const cacheRoot = deps.cacheRoot || prdCacheRoot
  const view = lib.archiveView(lib.readArchive({ cacheRoot, id: projectId }))
  if (!view.cases.length) return null
  const git = deps.git || realGit({ lib })
  const selftest = deps.selftest || realSelftest
  const mergeSha = task.deployRetest?.mergeSha || null
  // 部署复测：合并提交本地有就不 fetch；实测单要看 origin/<环境> 的最新，先 fetch（连不上就用本地记的）。
  if (!mergeSha) git.fetchEnv(env)
  const deployCommit = mergeSha ? git.resolve(mergeSha) : git.resolve(`origin/${env}`)
  const deployFiles = mergeSha && deployCommit ? git.diff(`${deployCommit}^1`, deployCommit) : null
  const specsDir = join(cacheRoot, projectId, 'browser-specs')
  const fullPlan = lib.planRetest({
    view,
    env,
    deployCommit,
    diffSince: (base) => (deployCommit && git.resolve(base) ? git.diff(base, deployCommit) : null),
    deployFiles,
    specExists: (name) => existsSync(join(specsDir, `${name}.mjs`)),
  })
  // 关联改动只是展示（文案 / 空格 / className）的用例不跑整页 spec，交给模型只核那一点（lib/lark-retest-scope）
  // A 档：本地连同一环境已验、合并后文件一致的不再跑 spec，只核部署（aven 11-25）；再拆小改动
  // dev / test 的部署复测只核部署、不跑用例（aven 11-27）；pre 和人叫的实测单照旧按受影响的跑
  const deployCheckOnly = Boolean(task.deployRetest) && (deps.checkOnlyEnvs || CHECK_ONLY_ENVS).includes(env)
  const waves = (deps.listWaves || listWaves)({ project: projectId, env })
  // 发完之后、构建期间在合并提交上跑过的历史用例（只记不拦）：绿的算本地已验，红的写明（lib/lark-wave-regress）
  const regress = deployCommit ? (deps.readRegress || readRegress)({ project: projectId, env, commit: deployCommit }) : null
  // pre 这类部署后还补验的环境：找不到发出去的那轮时只补验发之前没证据的改动（PR-02679 12-07：发版闸没有可跑的自测，部署后回落成受影响的全跑）
  const necessary = task.deployRetest && !deployCheckOnly ? necessaryInputsOf({ git, deployCommit, regress, specs: fullPlan.specs, cacheRoot, projectId, env, deps }) : null
  const split = splitByWave({ plan: fullPlan, view, env, deployCommit, waves, git: git.changed ? git : null, deployCheckOnly, necessary })
  const afterWave = split.plan
  const { localVerified: waveVerified, notRetested: notRetestedByWave } = withRegress({ localVerified: split.localVerified, notRetested: split.notRetested, regress, env })
  // 再去掉这次没重新部署的应用的用例（只发 web-next 时不跑后台 spec）；本地已验的留在上一档，算通过证据
  const { plan: afterLocal, notDeployed } = splitByDeployedApps({ plan: afterWave, deployFiles })
  const { plan: afterTrivial, trivial } = splitTrivialRuns({
    plan: afterLocal,
    deployCommit,
    diffTextOf: ({ from, to, path }) => (git.diffText && git.resolve(from) ? git.diffText(from, to, path) : null),
  })
  // 本地专用的 spec（假登录 auth = false / deployed = false）不上部署环境跑（PR-02679 12-07 pre 一片超时）
  const { plan, localOnly } = splitByDeployable({ plan: afterTrivial, deployable: (spec) => specDeployableOf(readSpecSource({ specsDir, name: spec, read: deps.readSpec })) })
  const notRetested = [...notRetestedByWave, ...localOnly]
  const timings = { plan: now() - started, selftest: 0, pool: null, retry: null, deployCheck: null }
  // 部署复测先核部署（plan-retest-fast 第 4 步）：版本含这次的提交、这页加载的 JS 里有这次的改动，备好每个受影响应用的冒烟 spec。
  // 版本 / 产物不对就停：跑的是旧代码，spec 和模型都白费（lib/lark-deploy-check）。读不到的一律不拦。
  let deployCheck = null
  if (task.deployRetest && deployCommit && deployFiles) {
    const mark = now()
    try {
      const checkDeps = planOnly ? { ...deps.deployCheckDeps, writeFile: () => {} } : deps.deployCheckDeps || {}
      deployCheck = await (deps.deployCheck || runDeployCheck)({ env, deployCommit, deployFiles, localConfig, specsDir, deps: checkDeps })
    } catch (error) {
      // 核对自己出错不拦复测：照没核过的老路走（spec 照跑、冒烟只给本地已验的开）
      console.warn(`[lark-worker] ⚠ ${task.id} 部署核对出错，照老路复测：${String(error?.message || error).slice(0, 160)}`)
    }
    timings.deployCheck = now() - mark
  }
  if (deployCheck?.stop) {
    const changeItems = deployChangesOf({ task, git, deployCommit, waves, regress, cacheRoot, projectId, env, deployCheck, deps })
    return deployCheckStopped({ env, projectId, deployCommit, plan, trivial, waveVerified, notDeployed, deployCheck, changeItems, view, specsDir, localConfig, started, now, timings })
  }
  // 冒烟：核过部署的由它备好（C 端开这次要核的那页，新站没被网关接管时走 exp-group）；没核的（实测单）照旧只给「本地已验」的那几条开一页
  const smokeSpecs = deployCheck
    ? deployCheck.smokeSpecs.map((spec) => spec.name)
    : waveVerified.length ? (await ensureSmokeSpecs({ specsDir, files: waveVerified.flatMap((item) => view.cases.find((c) => c.key === item.key)?.files || []), deps: planOnly ? { ...deps, writeFile: () => {} } : deps })) : []
  const runList = [...plan.specs, ...smokeSpecs]
  // 上次耗时长的先跑（没有历史的排最前）
  const durations = runList.length ? (deps.durations || realSpecDurations)({ cacheRoot, projectId, env, specs: runList }) : new Map()
  const order = orderSpecsLongestFirst({ specs: runList, durations }).map((spec) => ({ spec, lastMs: durations.get(spec) ?? null }))
  let specRuns = []
  let envDown = null
  const probe = runList.length && !planOnly ? await (deps.probe || realProbe)({ env, localConfig, sites: specSitesOf({ specsDir, specs: runList, read: deps.readSpec }) }) : { ok: true }
  if (runList.length && !probe.ok) {
    envDown = { at: hhmm(now()), status: String(probe.status), paths: probe.paths || [], stage: 'probe' }
    specRuns = runList.map((name) => ({ name, status: 'not-covered', note: `${env} 站点 / 关键接口不通（${probe.status}，${envDown.at} 查的），没跑`, outDir: null, failedSteps: [] }))
  } else if (runList.length && !planOnly) {
    // 登录交给 selftest（PTC lib/session-store，aven 11-26）：C 端主号 sessions/<env>.json、后台 sessions/<env>-admin.json，
    // 带锁续期、页面判失效就换一份重跑一次。这里不再先登、也不在锁外强制重登（原来 env-login --fresh 会把别的进程正在跑的 spec 踢下线），
    // 也不再传 bot 自己那份会话（bot 号是调接口查数据用的，过期了没人换，部署复测整批「登录失效」没跑成）。
    let mark = now()
    // 一个全局池：按排好的顺序一次交给 selftest（它按 --only 的顺序取、并发轮红的自己单跑确认一次）
    const runBatch = async (specs) => {
      const out = await selftest({ projectId, env, specs, deployCommit, jobs: RETEST_JOBS })
      return Array.isArray(out) ? { specs: out, timings: null } : out
    }
    const first = await runBatch(order.map((row) => row.spec))
    specRuns = first.specs
    Object.assign(timings, { pool: first.timings?.pool ?? null, retry: first.timings?.retry ?? null })
    timings.selftest = now() - mark
  }
  // 结论怎么判只在 lib/lark-verdict（aven 12-04）：这里只读 selftest 的结构化结论（cause / envErrors），不再自己翻失败请求、认错误文字。
  // 绿了但期间本环境接口大面积 5xx 的先改记没验到（settleRun）；红的都红在环境上（cause = env）就整单停下、回群 @ 后端（envDownOfRuns，跑绿的照算绿）
  specRuns = specRuns.map(settleRun)
  envDown = envDown || envDownOfRuns({ specRuns, at: hhmm(now()) })
  // 部署核对的疑点（版本对、产物里没搜到特征）按这批用例的结果裁决：代码类的红坐实、过了推翻、都没有记没验到（lib/lark-deploy-check settleSuspect）
  if (deployCheck?.suspect && !planOnly) {
    const appsOf = (spec) => {
      const files = plan.run.filter((item) => item.spec === spec).flatMap((item) => [...(item.matched || []), ...(view.cases.find((c) => c.key === item.key)?.files || [])])
      const apps = [...new Set(files.map((file) => /^apps\/([^/]+)\//.exec(String(file))?.[1]).filter(Boolean))]
      return apps.length ? apps : null
    }
    deployCheck = settleSuspect({ check: deployCheck, runs: specRuns.filter((run) => plan.specs.includes(run.name)).map((run) => ({ spec: run.name, status: run.status, cause: run.cause, apps: appsOf(run.name) })) })
  }
  if (deployCheck && !planOnly) deployCheck = applySmokeResults({ check: deployCheck, specRuns })
  // 本地已验的那几条只核部署：冒烟没过 / 没验到时不算通过，原因同冒烟那句（lib/lark-verdict smokeStateOf）
  const smoke = planOnly ? null : smokeStateOf(deployCheck ? deployCheck.smokeSpecs : smokeRunsOf({ smokeSpecs, specRuns }))
  const localVerified = envDown || (smoke && smoke.state !== 'passed') ? [] : waveVerified
  const smokeBlocked = waveVerified.length && !localVerified.length
    ? waveVerified.map((item) => ({ ...item, failedSteps: [], outDir: null, note: envDown ? envDownNote({ env, envDown }) : smoke.note }))
    : []
  // 环境挂了：红的不算红（不是代码问题），一律记没验证、写明哪个接口几点
  const sortedRuns = sortRetestRuns({ plan, specRuns })
  // 红的交给模型时把已知事实一起交过去（第 6 步）：失败那步的截图、失败请求、页面报错、重跑命令、为什么发之后还要跑
  sortedRuns.red = sortedRuns.red.map((row) => ({
    ...row,
    facts: failureFactsOf((deps.readReport || readReport)(row.outDir)),
    rerun: rerunCommandOf({ tool: P2C_SELFTEST_TOOL, projectId, env, spec: row.spec }),
    why: postDeployReasonOf({ item: row, view }),
  }))
  const sorted = envDown
    ? { green: sortedRuns.green, red: [], blocked: [...sortedRuns.blocked, ...sortedRuns.red.map((row) => ({ ...row, note: envDownNote({ env, envDown }) })), ...smokeBlocked] }
    : { ...sortedRuns, blocked: [...sortedRuns.blocked, ...smokeBlocked] }
  // 这回部署的每项改动各自生没生效（aven 11-27：私信按改动列，不只列用例账里的用例）
  const changeItems = planOnly ? [] : deployChangesOf({ task, git, deployCommit, waves, regress, cacheRoot, projectId, env, specRuns, deployCheck, envDown, deps })
  const ranCount = specRuns.filter((run) => run.outDir && (run.status === 'passed' || run.status === 'failed')).length
  return {
    env,
    projectId,
    deployCommit,
    plan,
    order,
    specRuns,
    ...sorted,
    carry: plan.carry,
    notDeployed,
    trivial,
    localVerified,
    notRetested,
    envDown,
    unknown: plan.unknown,
    uncovered: plan.uncovered,
    deployCheck,
    changeItems,
    evidence: retestEvidenceOf({ env, envSites: localConfig.envSites, ranCount, localVerified: localVerified.length + changeItems.filter((item) => item.evidence === 'local').length, probeCalls: deployCheck?.requests || 0 }),
    view,
    specsDir,
    ms: now() - started,
    timings,
  }
}
