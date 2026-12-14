/**
 * 发之后只核部署（docs/plan/plan-retest-fast-2026-11-26.md 第 4 步，目标 3 分钟内、不跑用例、不开模型）——IO 那一半：
 *   1. 版本：受影响的 C 端站点现在跑的构建（新站页面里的 /wn/<sha>/、老站 /version）包含这次的部署提交；
 *   2. 产物：从这次部署带上的改动里取特征（lib/lark-deploy-artifact），到这页实际加载的 JS 里搜——版本号对、产物旧的报出来，不报通过；
 *   3. 冒烟：每个受影响的应用开一页（PTC lib/smoke-spec 的模板），没有 5xx、没有页面报错。由 selftest 跟别的 spec 同一批跑，这里只备好 spec。
 * 页面地址：改的是路由文件就开那条路由；改的是组件就顺着 import 往上找到用它的路由（git grep，最多 4 层）；都找不到开首页。
 * 新站（web-next）路由在 dev / test / pre 没被网关接管时（原地址出的是老站），自动换成 exp-group 地址（rules/acme/where-new-work-goes.md）。
 * 只读：git 只查不改（业务主仓 lark-paths consumerRoot），站点只发 GET。所有外部调用可注入。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  ARTIFACT_APPS, artifactAppOf, artifactNote, checkableFile, chunkBaseOfModule, chunkBaseOfUrl, extractDiffFeatures, i18nJsonFile, judgeArtifact,
  jsRefsOf, keepDiscriminating, MAX_FEATURES_PER_APP, pageCandidatesOf, ROUTE_PARAM_PLACEHOLDER, routePathOfFile, vendorChunk,
} from './lark-deploy-artifact.mjs'
import { WEB_NEXT_VERSION_PATH, parseLegacyVersion, parseWebNextCommit, parseWebNextVersionPage } from './lark-env-version.mjs'
import { P2C_PAGE_OWNER_LIB, P2C_SMOKE_SPEC_LIB, consumerRoot, importShared } from './lark-paths.mjs'
import { isCodeRed, smokeRunsOf, smokeStateOf } from './lark-verdict.mjs'

const UA = 'Mozilla/5.0 (lark-bot deploy-check)'
// 下 JS 的上限：够搜十几个特征，又不至于把整站几百个 chunk 都拉下来
export const MAX_CHECK_FILES = 40
export const ARTIFACT_BUDGET = Object.freeze({ maxFiles: 120, maxBytes: 8 * 1024 * 1024, maxMs: 20_000, concurrency: 6 })

// 压缩后的静态 import：`import{n as e}from"./react-x.js"`、`import"./x.js"`（动态 `import("./x.js")` 不算）
const STATIC_IMPORT_RE = /(?:\bfrom|\bimport)\s*["'](\.\.?\/[^"']+?\.js)["']/g
const strip = (line, commit) => (line.startsWith(`${commit}:`) ? line.slice(commit.length + 1) : line)
const EXCLUDE_TESTS = [':(exclude,glob)**/test/**', ':(exclude,glob)**/__tests__/**', ':(exclude,glob)**/*.test.*', ':(exclude,glob)**/*.spec.*', ':(exclude,glob)**/*.stories.*']

/** 只读的 git（业务主仓）：取 diff、按固定字符串查有没有、找谁 import 了某个模块、提交先后。 */
export const realCheckGit = ({ repo = consumerRoot } = {}) => {
  const run = (args, timeoutMs = 30_000) => {
    const result = spawnSync('git', ['-C', repo, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 })
    return { ok: result.status === 0, code: result.status, out: result.stdout || '' }
  }
  let fetched = false
  const resolve = (ref) => {
    const sha = () => run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).out.trim() || null
    const found = sha()
    if (found || fetched) return found
    fetched = true
    run(['fetch', '-q', 'origin'], 60_000)
    return sha()
  }
  return {
    resolve,
    changedFiles: (from, to) => {
      const result = run(['diff', '--name-only', from, to])
      return result.ok ? result.out.split('\n').filter(Boolean) : null
    },
    diffText: (from, to, path) => {
      const result = run(['diff', from, to, '--', path])
      return result.ok ? result.out : null
    },
    // 哪些字符串在这个提交的应用源码里出现过（测试文件不算）。一个字符串一次 `git grep -q`、8 个并发：常见词第一处就退出，
    // 比一次 -o 列全部匹配快得多（11-26 实测 47 个词 13 秒 → 1 秒内）。出错的按「有」算（宁可少一个特征）。
    grepFixed: async ({ commit, patterns, root }) => {
      const hits = new Set()
      const queue = [...patterns]
      const one = (pattern) => new Promise((done) => {
        const child = spawn('git', ['-C', repo, 'grep', '-q', '-F', '-e', pattern, commit, '--', root, ...EXCLUDE_TESTS], { stdio: 'ignore' })
        child.on('close', (code) => done(code !== 1))
        child.on('error', () => done(true))
      })
      await Promise.all(Array.from({ length: 8 }, async () => {
        while (queue.length) {
          const pattern = queue.shift()
          if (await one(pattern)) hits.add(pattern)
        }
      }))
      return hits
    },
    // 一批模块各被谁 import（按 import 路径的末尾两段 / 同目录的相对路径认）：一层一次 git grep。返回 Map<文件, import 它的文件[]>
    importersOf: ({ commit, files, root }) => {
      const keys = files.map((file) => ({ file, ...importKeyOf(file) })).filter((k) => k.name)
      const out = new Map(files.map((file) => [file, []]))
      if (!keys.length) return out
      // 固定字符串（-F）比一长串正则快一个数量级（11-26 实测 4 层 9 秒 → 不到 1 秒）
      const patterns = [...new Set(keys.flatMap((k) => ["'", '"'].flatMap((q) => [`/${k.parent}/${k.name}${q}`, `./${k.name}${q}`])))]
      const result = run(['grep', '-o', '-F', ...patterns.flatMap((p) => ['-e', p]), commit, '--', root, ...EXCLUDE_TESTS, ':(exclude,glob)**/routeTree.gen.ts'])
      for (const line of result.ok ? result.out.split('\n').filter(Boolean) : []) {
        const rest = strip(line, commit)
        const at = rest.lastIndexOf(':')
        const importer = rest.slice(0, at)
        const hit = rest.slice(at + 1).replace(/['"]$/, '')
        for (const k of keys) {
          const same = hit === `/${k.parent}/${k.name}` || (hit === `./${k.name}` && dirOf(importer) === dirOf(k.file))
          if (same && importer !== k.file && !out.get(k.file).includes(importer)) out.get(k.file).push(importer)
        }
      }
      return out
    },
    isAncestor: (a, b) => run(['merge-base', '--is-ancestor', a, b]).ok,
  }
}

const getOnce = async (url) => {
  try {
    const response = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(10_000) })
    return { status: response.status, url: response.url || url, text: await response.text() }
  } catch (error) {
    return { status: null, url, text: '', error: String(error?.name || error) }
  }
}
// 网络没通（超时 / 连接被重置，11-26 test 时好时坏）再试一次；有状态码的不重试
const realGet = async (url) => {
  const first = await getOnce(url)
  return first.status == null ? getOnce(url) : first
}

// 页面由哪个工程提供：判据只有 PTC lib/page-owner 一份（共用清单 page-owner，aven 11-26：别抄一份）
const loadPageOwner = async () => (await importShared(P2C_PAGE_OWNER_LIB).catch(() => null))?.classifyServedApp || null

const dirOf = (path) => path.slice(0, path.lastIndexOf('/'))
// 一个文件被 import 时路径的末尾两段（index 文件按目录名认）
const importKeyOf = (file) => {
  const parts = file.replace(/\.[cm]?[jt]sx?$/, '').split('/')
  if (parts.at(-1) === 'index') parts.pop()
  const [parent, name] = parts.slice(-2)
  return { parent, name }
}

/**
 * 改动文件 → 用到它的路由文件：自己就是路由直接算；否则顺着 import 往上找（一层一次 git grep，最多 depth 层，每层最多 60 个文件），
 * 每个文件取离它最近的那几条路由。返回 Map<文件, 路由文件[]>。
 */
export const routeFilesOf = ({ files, commit, git, depth = 4 }) => {
  const graph = new Map()
  const root = ARTIFACT_APPS[artifactAppOf(files[0])]?.src
  let frontier = files.filter((file) => !routePathOfFile(file))
  for (let level = 0; level < depth && frontier.length && root && git.importersOf; level += 1) {
    const found = git.importersOf({ commit, files: frontier, root })
    for (const file of frontier) graph.set(file, found.get(file) || [])
    frontier = [...new Set(frontier.flatMap((file) => graph.get(file)))].filter((file) => !graph.has(file) && !routePathOfFile(file)).slice(0, 60)
  }
  const nearest = (file) => {
    if (routePathOfFile(file)) return [file]
    const seen = new Set([file])
    let level = [file]
    while (level.length) {
      const next = [...new Set(level.flatMap((f) => graph.get(f) || []))].filter((f) => !seen.has(f))
      next.forEach((f) => seen.add(f))
      const routes = next.filter((f) => routePathOfFile(f))
      if (routes.length) return routes
      level = next
    }
    return []
  }
  return new Map(files.map((file) => [file, nearest(file)]))
}

/** 一个应用这次改动的文件 → 每个文件的特征（git grep 滤掉之前就有的）和它所在的路由；再挑一条最多文件落到的路由当这次要核的页面。 */
export const planAppCheck = async ({ app, files, baseCommit, deployCommit, git }) => {
  const root = ARTIFACT_APPS[app].src
  const rows = files.map((path) => ({ path, features: extractDiffFeatures({ path, diffText: git.diffText(baseCommit, deployCommit, path) }) }))
  const candidates = [...new Set(rows.flatMap((row) => row.features.added.filter((f) => f.kind !== 'import').map((f) => f.value)))]
  const gone = [...new Set(rows.flatMap((row) => row.features.removed.map((f) => f.value)))]
  const [existedBefore, stillThere] = await Promise.all([
    git.grepFixed({ commit: baseCommit, patterns: candidates, root }),
    git.grepFixed({ commit: deployCommit, patterns: gone, root }),
  ])
  let budget = MAX_FEATURES_PER_APP
  // i18n json 是懒加载的命名空间 chunk，不挂页面（见 i18nJsonFile）
  const routesOf = routeFilesOf({ files: files.filter((file) => !i18nJsonFile(file)), commit: deployCommit, git })
  const withFeatures = rows.map((row) => {
    const kept = keepDiscriminating({ features: row.features, existedBefore, stillThere })
    const added = kept.added.slice(0, Math.max(0, budget))
    budget -= added.length
    return { ...row, features: { added, removed: kept.removed }, routes: (routesOf.get(row.path) || []).map(routePathOfFile).filter(Boolean) }
  })
  const counts = new Map()
  for (const row of withFeatures) for (const route of new Set(row.routes)) counts.set(route, (counts.get(route) || 0) + 1)
  // 落到的文件最多的那条；一样多时先挑不带 exp-group 的正式路由（没被网关接管时 resolvePage 会再换 exp-group）
  const expFirst = (path) => (path.startsWith('/exp-group') ? 1 : 0)
  const routePath = [...counts.entries()].sort((a, b) => b[1] - a[1] || expFirst(a[0]) - expFirst(b[0]))[0]?.[0] || '/'
  return { app, routePath, files: withFeatures.map((row) => ({ ...row, onPage: row.routes.includes(routePath) })) }
}

/** 开这条路由的页面：原地址出的不是这个应用（新站没被网关接管）就换 exp-group 地址。返回 { url, html, status, served, swapped }。 */
export const resolvePage = async ({ env, app, origin, routePath, get = realGet, classify = null }) => {
  const servedAppOf = classify || (await loadPageOwner()) || (() => 'unknown')
  const tried = []
  for (const candidate of pageCandidatesOf({ origin, app, routePath, env })) {
    const page = await get(candidate)
    const served = servedAppOf(page.text)
    tried.push({ ...page, served })
    if (served === app) return { url: candidate, html: page.text, status: page.status, served, swapped: tried.length > 1, tried: tried.length }
  }
  const first = tried[0] || {}
  // 都不是这个应用出的：写清每个地址拿到的是什么（老站出的 / 回 503 / 没连上），11-26 实测 test 新站重启时 exp-group 回 503
  const seen = tried.map((t) => {
    const path = (() => { try { return new URL(t.url).pathname } catch { return t.url } })()
    return `${path} ${t.status == null ? '没连上' : t.status >= 400 ? `回 ${t.status}` : t.served === 'unknown' ? '认不出是哪个站' : `是 ${t.served === 'web' ? '老站' : t.served} 出的`}`
  }).join('、')
  return { url: pageCandidatesOf({ origin, app, routePath, env })[0], html: first.text || '', status: first.status ?? null, served: first.served || 'unknown', swapped: false, tried: tried.length, mismatch: true, seen }
}

/** 下这页实际加载的 JS（加上和改动同名的 chunk），边下边判，判出 fresh 就停。返回 { judged, files, bytes, ms }。 */
export const fetchAndJudge = async ({ plan, page, get = realGet, budget = ARTIFACT_BUDGET, now = Date.now }) => {
  const started = now()
  // 一个特征都没取到（改的只是 `<${fiatSymbol}1k` 这种太短的字面）：下多少 JS 都判不了，不下（11-26 dev PR-02679 白下 100 个 JS、10 秒）
  if (!plan.files.some((row) => row.features.added.length || row.features.removed.length)) return { judged: judgeArtifact({ files: plan.files }), files: 0, bytes: 0, ms: 0 }
  // 改的文件自己的 chunk 要下（看它引用了谁）；被 import 的模块只要知道构建里有这个 chunk 名就够，不用下
  const moduleBases = new Set(plan.files.map((row) => chunkBaseOfModule(row.path)).filter(Boolean))
  const known = new Set()
  const queue = new Map() // url → { onPage, priority }
  const chunks = []
  const enqueue = (url, onPage) => {
    const base = chunkBaseOfUrl(url)
    if (base) known.add(base)
    if (vendorChunk(url)) return
    if (queue.has(url)) {
      // 先按同名 chunk 排进来、后来发现页面也静态引用它：改记在页面上
      if (onPage) {
        queue.get(url).onPage = true
        const got = chunks.find((c) => c.url === url)
        if (got) got.onPage = true
      }
      return
    }
    const named = base && moduleBases.has(base)
    if (!onPage && !named) return
    // 和改动同名的最先；入口（带动态 import 表）其次；页面上别的 chunk 最后
    const priority = named ? 0 : /^(app-initial|index|main|entry)/.test(base || '') ? 1 : 2
    queue.set(url, { onPage, priority })
  }
  for (const ref of jsRefsOf({ text: page.html, url: page.url })) enqueue(ref, true)
  const done = new Set()
  let bytes = 0
  let judged = judgeArtifact({ files: plan.files, chunks, knownBases: known })
  // 同名 chunk、入口（带动态 import 表）都下完了还判 fresh，后面的不会再改结论（page-missing 只会出在同名 chunk 上）
  const headDone = () => ![...queue.entries()].some(([url, meta]) => meta.priority <= 1 && !done.has(url))
  while (chunks.length < budget.maxFiles && bytes < budget.maxBytes && now() - started < budget.maxMs) {
    const batch = [...queue.entries()].filter(([url]) => !done.has(url)).sort((a, b) => a[1].priority - b[1].priority).slice(0, budget.concurrency)
    if (!batch.length) break
    const got = await Promise.all(batch.map(async ([url, meta]) => {
      done.add(url)
      const response = await get(url)
      return { url, onPage: meta.onPage, text: response.status === 200 ? response.text : '' }
    }))
    for (const chunk of got) {
      bytes += chunk.text.length
      chunks.push(chunk)
      // 页面上的 chunk 静态 import 的也在页面上；动态 import（懒加载、import 表）的只要和改动同名的
      const statics = new Set([...chunk.text.matchAll(STATIC_IMPORT_RE)].map((m) => new URL(m[1], chunk.url).href))
      for (const ref of jsRefsOf({ text: chunk.text, url: chunk.url })) enqueue(ref, chunk.onPage && statics.has(ref))
    }
    judged = judgeArtifact({ files: plan.files, chunks, knownBases: known })
    if (judged.verdict === 'fresh' && headDone()) break
  }
  const exhausted = ![...queue.keys()].some((url) => !done.has(url))
  // 没下完就没搜到：不能说产物旧（可能只是没轮到），按判不了
  if (!exhausted && ['stale', 'page-missing'].includes(judged.verdict)) judged = { ...judged, verdict: 'unknown', truncated: true }
  return { judged, files: chunks.length, bytes, ms: now() - started }
}

/** 站点现在跑的构建：web-next 先读 /wn-version 页、读不到再看这页的 /wn/<sha>/（pre / online 不走 CDN，页面里没有），apps/web 看 /version。 */
const liveShaOf = async ({ app, origin, pageHtml, get }) => {
  const base = String(origin).replace(/\/+$/, '')
  return app === 'web-next'
    ? parseWebNextVersionPage((await get(`${base}${WEB_NEXT_VERSION_PATH}`)).text) || parseWebNextCommit(pageHtml) || null
    : parseLegacyVersion((await get(`${base}/version`)).text) || null
}

/** 版本核对：站点的构建包含部署提交 → ok；不含 → false；本地认不出站点的提交 → null（不拦）。 */
export const versionCheck = ({ live, deployCommit, git }) => {
  if (!live || !deployCommit) return { live, ok: null }
  const full = git.resolve(live)
  if (!full) return { live, ok: null }
  return { live, ok: full.startsWith(deployCommit) || git.isAncestor(deployCommit, full) }
}

// ---- 冒烟 spec：每个受影响的应用一页（PTC lib/smoke-spec 的模板）；C 端开这次要核的那页 ----
const smokePageSpecName = (site) => `smoke-${site}-page`
// 模板生成的文件头（PTC lib/smoke-spec.mjs 第一行）：带它的是生成物，模板改了就跟着重写；不带的是人写的同名 spec，不覆盖
const GENERATED_SMOKE_RE = /lib\/smoke-spec\.mjs 生成/
/** 写一份模板生成的 spec：不在就写；在、是生成物、内容不一样就重写（PTC 改了模板，老文件不会自己更新）；人写的同名文件不动。 */
export const writeGeneratedSpec = ({ file, source, write = writeFileSync }) => {
  if (!existsSync(file)) return write(file, source)
  const current = readFileSync(file, 'utf8')
  if (current !== source && GENERATED_SMOKE_RE.test(current)) write(file, source)
}
/** 用 PTC 的模板生成，开这次要核的页面（模板的 path 参数，aven 11-26）。 */
export const smokeSpecWithPage = ({ lib, site, path }) => (path ? lib.smokeSpecSource(site, { path }) : null)
export const ensureCheckSmokeSpecs = async ({ specsDir, files, pages = {}, deps = {} }) => {
  const lib = deps.smokeLib || (await importShared(P2C_SMOKE_SPEC_LIB).catch(() => null))
  if (!lib?.sitesOfFiles) return []
  const write = deps.writeFile || writeFileSync
  return lib.sitesOfFiles(files).map((site) => {
    // 带参数的路由（活动页等）核产物时用的是占位参数，开出来是「活动不存在」那种状态，冒烟会误报：这种用模板自带的起始页
    const path = pages[site] && !pages[site].includes(ROUTE_PARAM_PLACEHOLDER) ? new URL(pages[site]).pathname : null
    const custom = path ? smokeSpecWithPage({ lib, site, path }) : null
    const name = custom ? smokePageSpecName(site) : lib.smokeSpecNameOf(site)
    const file = join(specsDir, `${name}.mjs`)
    // 按页开的每次按这次的页面重写，默认页的按当前模板（内容一样就不动）
    writeGeneratedSpec({ file, source: custom || lib.smokeSpecSource(site), write })
    return { name, site, page: path }
  })
}

/**
 * 核一次部署（selftest 之前）：版本 + 产物，备好冒烟 spec。返回
 * { verdict: 'ok' | 'version' | 'stale' | 'page-missing', stop, suspect, note, apps: [...], smokeSpecs: [{ name, site, page }], requests, ms }。
 * 硬事实才叫停，推断只当疑点（aven 11-27 PR-02679 dev：语言包是懒加载 chunk，特征没搜到就判「产物是旧的」叫停了整单，那条能证明已生效的用例没跑）：
 *   · stop = 站点版本不含这次的部署提交（页面里的 /wn/<sha>/、/version，读得到的事实）：后面的 spec 不用跑（跑的是旧代码），也不开模型；
 *   · suspect = 版本对、但产物里没搜到这次改动的特征（stale）/ 特征不在这页加载的 JS 里（page-missing）：是从压缩后的 JS 里搜字符串推断的，
 *     会取偏。不叫停，冒烟和这批用例照跑，跑完由 settleSuspect 按用例结果裁决。
 * 读不到的一律不拦（verdict ok，apps 里写明判不了）。deps：{ git, get, smokeLib, writeFile, now }。
 */
export const runDeployCheck = async ({ env, deployCommit, deployFiles = [], localConfig = {}, specsDir, deps = {} }) => {
  const now = deps.now || Date.now
  const started = now()
  const git = deps.git || realCheckGit()
  let requests = 0
  const baseGet = deps.get || realGet
  const get = async (url) => {
    requests += 1
    return baseGet(url)
  }
  const origin = String(localConfig?.envSites?.[env] || '').replace(/\/+$/, '')
  const baseCommit = deployCommit ? `${deployCommit}^1` : null
  const byApp = new Map()
  for (const file of deployFiles || []) {
    const app = artifactAppOf(file)
    if (app && checkableFile(file)) byApp.set(app, [...(byApp.get(app) || []), file])
  }
  // 合过 online 的分支一次能带进几百个文件：路由文件优先，每个应用最多看 MAX_CHECK_FILES 个（特征本来也只取 24 个）
  for (const [app, files] of byApp) byApp.set(app, [...files].sort((a, b) => Number(Boolean(routePathOfFile(b))) - Number(Boolean(routePathOfFile(a)))).slice(0, MAX_CHECK_FILES))
  const apps = []
  for (const [app, files] of byApp) {
    if (!origin || !deployCommit) break
    const plan = await planAppCheck({ app, files, baseCommit, deployCommit, git })
    const page = await resolvePage({ env, app, origin, routePath: plan.routePath, get })
    const version = versionCheck({ live: await liveShaOf({ app, origin, pageHtml: page.html, get }), deployCommit, git })
    const row = { app, page: page.url, swapped: page.swapped, served: page.served, version, features: plan.files.reduce((n, f) => n + f.features.added.length, 0) }
    if (page.mismatch || version.ok === false) {
      apps.push({ ...row, verdict: page.mismatch ? 'unknown' : 'version', note: page.mismatch ? `${env} 上没拿到 ${app} 出的页面（${page.seen}），产物没核` : `${env} ${app} 跑的是 ${version.live}，不含这次的部署提交 ${String(deployCommit).slice(0, 8)}` })
      continue
    }
    const fetched = await fetchAndJudge({ plan, page, get: (url) => get(url), now })
    const verdict = fetched.judged.verdict
    apps.push({ ...row, verdict, files: fetched.judged.files, download: { files: fetched.files, bytes: fetched.bytes, ms: fetched.ms, truncated: Boolean(fetched.judged.truncated) },
      note: artifactNote({ env, app, verdict, files: fetched.judged.files, page: page.url, live: version.live }) })
  }
  const pages = Object.fromEntries(apps.filter((a) => a.page && !['version'].includes(a.verdict) && a.served === a.app).map((a) => [a.app, a.page]))
  const hard = apps.find((a) => a.verdict === 'version')
  const soft = hard ? null : apps.find((a) => a.verdict === 'stale') || apps.find((a) => a.verdict === 'page-missing')
  const bad = hard || soft
  // 停下了就不跑冒烟：不备 spec，结论条目也不写「冒烟」（11-26 演练：版本不对时条目写成「版本 / 产物 / 冒烟」，冒烟其实没跑）
  const smokeSpecs = specsDir && !hard ? await ensureCheckSmokeSpecs({ specsDir, files: deployFiles || [], pages, deps }) : []
  return {
    env, deployCommit, verdict: bad ? bad.verdict : 'ok', stop: Boolean(hard), note: bad?.note || null,
    suspect: soft ? { verdict: soft.verdict, app: soft.app, note: soft.note, live: soft.version?.live || null, settled: null } : null,
    apps, smokeSpecs, requests, ms: now() - started,
  }
}

/**
 * 疑点（suspect）按这批用例在已部署环境的结果裁决。纯函数。runs：这批用例（不含冒烟）[{ spec, status, cause, apps: [应用…] | null }]，
 * apps 认不出（null）的算和哪个应用都有关；只看和疑点同一个应用的——一个应用的构建是一整份，它的用例过了就不是旧产物。
 *   · 有代码类的红（断言没过 / 页面归属）→ confirmed：疑点成立的可能大，结论保持（没生效），红的照常交给模型查，疑点那句一起带过去；
 *   · 没有代码类的红、有绿的 → overruled：用例在已部署环境验到了这次的改动，按已生效算（特征取偏了），备注写明；
 *   · 这个应用一条都没跑出结果 → unconfirmed：没法确认，记「没验到」并写清两种可能，不说「没生效」、不催重新构建。
 */
export const settleSuspect = ({ check, runs = [] }) => {
  const suspect = check?.suspect
  if (!suspect || suspect.settled) return check
  const mine = runs.filter((run) => !run.apps || run.apps.includes(suspect.app))
  // 只有代码类的红（lib/lark-verdict isCodeRed）能坐实疑点：环境 / 超时的红说明不了产物新旧
  const red = mine.filter(isCodeRed).map((run) => run.spec)
  const green = mine.filter((run) => run.status === 'passed').map((run) => run.spec)
  if (red.length) return { ...check, suspect: { ...suspect, settled: 'confirmed', specs: red } }
  const what = suspect.verdict === 'page-missing' ? '这次改动的特征不在这页加载的 JS 里' : '产物里没搜到这次改动的特征'
  if (green.length) {
    const note = `${check.env} ${suspect.app} ${what}，但这批用例在已部署环境过了（${green.slice(0, 3).join('、')}），按已生效算`
    return { ...check, verdict: 'ok', note: null, suspect: { ...suspect, settled: 'overruled', specs: green, settledNote: note } }
  }
  const note = `${check.env} ${suspect.app} 版本号对（${suspect.live || '?'}），但${what}，也没有用例能确认：可能是旧产物，也可能是特征没取准`
  return { ...check, verdict: 'unconfirmed', note, suspect: { ...suspect, settled: 'unconfirmed', settledNote: note } }
}

/**
 * 冒烟跑完并回结论（怎么判只在 lib/lark-verdict smokeStateOf：代码类的红才是 failed，环境 / 没跑成都是 unverified）。
 * specRuns：selftest 的 specs（settleRun 过）。每条冒烟并上自己的结果存回 smokeSpecs（每项改动按应用取相关的那条，lib/lark-verdict relatedRunsOf）。
 */
export const applySmokeResults = ({ check, specRuns = [] }) => {
  if (!check?.smokeSpecs?.length) return check
  const smokeSpecs = smokeRunsOf({ smokeSpecs: check.smokeSpecs, specRuns })
  const smoke = smokeStateOf(smokeSpecs)
  if (smoke.state === 'failed') return { ...check, smokeSpecs, smoke: 'failed', verdict: check.verdict === 'ok' ? 'smoke' : check.verdict, note: check.note || smoke.note, smokeNote: smoke.note }
  return { ...check, smokeSpecs, smoke: smoke.state, ...(smoke.note ? { smokeNote: smoke.note } : {}) }
}
