/**
 * Acme 规则路由在 bot 这边的唯一入口（编码规则整改 S3，aven 11-29）：
 *   · 改动路径 → 工程类型（appKindOf，只按路径前缀，原件在 ~/.ai-rules 共用库 acme-rule-routes）；
 *   · 工程 × 场景 → 这单要读的规则 ref（rulesFor，路由表 acme-rule-routes-table）；
 *   · 工程 → 样式 token 来源文件（路由表 apps.<kind>.tokens），给规范闸核对 class 用。
 * 库是进程启动时加载的（kind=lib，改了走排空重启）；路由表是数据，每次用都现读，提交即生效。
 * 库 / 表读不到不抛：返回 error，调用方降级（规则上下文出 warning，规范闸不判失效色类）。
 */

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { ACME_RULE_ROUTES_LIB, ACME_RULE_ROUTES_TABLE, importShared } from './lark-paths.mjs'

let libError = null
const routesLib = await importShared(ACME_RULE_ROUTES_LIB).catch((error) => {
  libError = `规则路由库读不到：${String(error?.message || error).split('\n')[0].slice(0, 200)}`
  return null
})

// 路由表所在的 ai-rules 根（表在 <根>/shared/acme-rule-routes.json）：ref 的 root=ai-rules 相对它。
export const ruleRoutesAiRulesRoot = () => resolve(dirname(ACME_RULE_ROUTES_TABLE), '..')

/** 现读路由表：{ lib, routes, aiRulesRoot, error }；读不到 routes=null、error 写原因。 */
export const loadRoutes = ({ lib = routesLib } = {}) => {
  if (!lib) return { lib: null, routes: null, aiRulesRoot: null, error: libError || '规则路由库读不到' }
  const aiRulesRoot = ruleRoutesAiRulesRoot()
  try {
    return { lib, routes: lib.loadRuleRoutes({ aiRulesRoot }), aiRulesRoot, error: null }
  } catch (error) {
    return { lib, routes: null, aiRulesRoot, error: `规则路由表读不到：${String(error?.message || error).split('\n')[0].slice(0, 200)}` }
  }
}

/**
 * 读 ~/.ai-rules 里的一份规则：读已提交的内容（git show HEAD:<相对路径>），和审计里记的 aiRulesRevision（HEAD）对得上；
 * 工作区里没提交的改动不进任务（11-29 复查 P10，和共用件「提交才生效」同一个口径）。读不到 git（不是仓库 / 文件没提交过）退回读工作区；
 * 都没有返回 null。不在 aiRulesDir 下的路径（业务仓规范、测试给的绝对路径）直接读文件。
 */
// 已提交的文件清单（路径 → blob 哈希），每个 ai-rules 目录按 HEAD 缓存、TREE_TTL_MS 内不再问 git：
// 原来每读一份规则起一个 git show，体检一次 33 个、每张单开工一串，测试和线上都慢了几秒（11-29 复查）。
const TREE_TTL_MS = 30_000
const treeCache = new Map()
const committedTree = (dir, spawn, now) => {
  const cached = treeCache.get(dir)
  if (cached && now - cached.at < TREE_TTL_MS) return cached
  const git = (args) => spawn('git', ['--no-optional-locks', '-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe', timeout: 5000, maxBuffer: 16 * 1024 * 1024 })
  try {
    const head = git(['rev-parse', 'HEAD'])
    if (head.status !== 0) return null
    const sha = String(head.stdout).trim()
    if (cached?.head === sha) return treeCache.set(dir, { ...cached, at: now }).get(dir)
    const tree = git(['ls-tree', '-r', '-z', 'HEAD'])
    if (tree.status !== 0) return null
    const blobs = new Map()
    for (const record of String(tree.stdout).split('\0')) {
      const tab = record.indexOf('\t')
      if (tab > 0) blobs.set(record.slice(tab + 1), record.slice(0, tab).split(' ')[2])
    }
    return treeCache.set(dir, { at: now, head: sha, blobs, shown: new Map() }).get(dir)
  } catch {
    return null
  }
}
const blobShaOf = (buffer) => createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex')

/**
 * 读 ~/.ai-rules 里的一份规则：读已提交的内容，和审计里记的 aiRulesRevision（HEAD）对得上；
 * 工作区里没提交的改动不进任务（11-29 复查 P10，和共用件「提交才生效」同一个口径）。
 * 工作区文件和已提交的 blob 一样就直接用它（进程内算 blob 哈希，不起子进程）；不一样才 git show 取已提交那份。
 * 读不到 git（不是仓库）/ 文件没提交过：退回读工作区；都没有返回 null。不在 aiRulesDir 下的路径（业务仓规范、测试给的绝对路径）直接读文件。
 */
export const readRuleFile = (file, { aiRulesDir = ruleRoutesAiRulesRoot(), spawn = spawnSync, now = Date.now() } = {}) => {
  const rel = aiRulesDir ? relative(aiRulesDir, file).split('\\').join('/') : null
  let working = null
  try {
    working = existsSync(file) ? readFileSync(file) : null
  } catch {}
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    const tree = committedTree(aiRulesDir, spawn, now)
    const sha = tree?.blobs.get(rel)
    if (sha && !(working && blobShaOf(working) === sha)) {
      if (!tree.shown.has(sha)) {
        try {
          const shown = spawn('git', ['--no-optional-locks', '-C', aiRulesDir, 'cat-file', 'blob', sha], { encoding: 'utf8', stdio: 'pipe', timeout: 5000, maxBuffer: 8 * 1024 * 1024 })
          tree.shown.set(sha, shown.status === 0 ? String(shown.stdout ?? '') : null)
        } catch {
          tree.shown.set(sha, null)
        }
      }
      if (tree.shown.get(sha) != null) return tree.shown.get(sha)
    }
  }
  return working ? working.toString('utf8') : null
}

const hasHeading = (text, heading) => heading == null || String(text).split('\n').some((line) => line.trim() === heading)

/**
 * 规则路由体检（11-29 复查 P5：库 / 表读不到时任务只带 L1、claude 执行器还把 L1 当宿主已加载剔掉，等于一条工程规则都没注入，
 * 原来只在任务里出一条 warning、体检看不见）。查三样：路由库加载了、路由表读得到、表里所有 root=ai-rules 的 ref 文件在、标题在
 *（按任务实际读的已提交内容，readRuleFile）。root=repo 的是业务仓各分支自己的，不在这里查。
 * 返回 { ok, level: 'ok' | 'warn' | 'bad', problems: [...], refs }：库 / 表读不到 bad（所有任务都没有工程规则），个别 ref 读不到 warn。
 */
export const ruleRoutesHealth = ({ loaded = loadRoutes(), read = readRuleFile } = {}) => {
  if (!loaded.routes) return { ok: false, level: 'bad', problems: [loaded.error || '规则路由读不到'], refs: 0 }
  const { routes, aiRulesRoot } = loaded
  const refs = [
    ...(routes.always || []),
    ...Object.values(routes.apps || {}).flatMap((app) => app.refs || []),
    ...Object.values(routes.scenes || {}).flatMap((scene) => Object.values(scene).flat()),
  ].filter((ref) => ref?.root === 'ai-rules')
  const problems = []
  const texts = new Map()
  const seen = new Set()
  for (const ref of refs) {
    const key = `${ref.file}#${ref.heading ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    let file
    try {
      file = loaded.lib.resolveRuleRef(ref, { aiRulesRoot })
    } catch (error) {
      problems.push(`${ref.file}：${String(error?.message || error).slice(0, 120)}`)
      continue
    }
    if (!texts.has(file)) texts.set(file, read(file, { aiRulesDir: aiRulesRoot }))
    const text = texts.get(file)
    if (text == null) problems.push(`~/.ai-rules/${ref.file} 读不到`)
    else if (!hasHeading(text, ref.heading)) problems.push(`~/.ai-rules/${ref.file} 没有「${ref.heading}」`)
  }
  return { ok: !problems.length, level: problems.length ? 'warn' : 'ok', problems, refs: seen.size }
}

/** 一条路径属于哪类工程（判不出 / 库读不到 null）。 */
export const appKindOfPath = (path, { lib = routesLib, routes } = {}) => (lib ? lib.appKindOf(path, routes ? { routes } : {}) : null)

// ---- 样式 token 来源（规范闸「失效色类」用）----
// 只认结构：文件 → 工程 → 路由表里这类工程的 tokens 文件 → 里面定义了哪些颜色名。拿不准一律返回 null（不判），
// 宁可漏判也不错判：判出来的失效色类会交回模型定向纠正一轮、残留的进结论（lib/lark-check-policy quality-color，只记）。

const CSS_COLOR_VAR_RE = /--color-([A-Za-z0-9_-]+)\s*:/g
const CSS_RELATIVE_IMPORT_RE = /@import\s+(?:url\()?["']((?:\.{1,2}\/)?[\w./-]+\.css)["']/g
// JS 配置（tailwind.config.js / preset）：对象里出现过的键名都算「定义过」（偏宽：多认不会错拦）。
const JS_OBJECT_KEY_RE = /(?:^|[\s{,])["']?([A-Za-z_][\w-]*)["']?\s*:/gm

/** 一份 token 源码里定义过的颜色名（CSS：--color-<name>；JS：出现过的对象键）。认不出返回 null。纯函数。 */
export const parseTokenColors = (text, source) => {
  const names = new Set()
  const re = /\.css$/.test(source) ? CSS_COLOR_VAR_RE : JS_OBJECT_KEY_RE
  for (const match of String(text || '').matchAll(re)) names.add(match[1])
  return names.size ? names : null
}

// CSS 主题（Tailwind 4）可能分在同目录几份文件里、互相 @import（business-system 的 colors.css、web-next 的 styles.css）：
// 读 token 文件、它相对 @import 的文件、同目录的其它 .css，并起来算。
const readCssTokenTexts = (file) => {
  const files = new Set([file])
  const queue = [file]
  while (queue.length && files.size < 20) {
    const current = queue.shift()
    let text = ''
    try {
      text = readFileSync(current, 'utf8')
    } catch {
      continue
    }
    for (const match of text.matchAll(CSS_RELATIVE_IMPORT_RE)) {
      const next = resolve(dirname(current), match[1])
      if (!files.has(next)) (files.add(next), queue.push(next))
    }
  }
  try {
    for (const name of readdirSync(dirname(file))) if (name.endsWith('.css')) files.add(join(dirname(file), name))
  } catch {
    // 目录读不到就只用上面那几份
  }
  return [...files].map((path) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return ''
    }
  }).join('\n')
}

/**
 * 规范闸用的 token 解析器：file（仓库相对路径）→ { kind, source, colors } | null。
 * null 的情况：工程判不出、这类工程路由表没写 tokens、token 文件在 apps/<dir>/ 下而改动文件不在同一个 apps/<dir>/
 *（admin-next 三个后台各有各的 tailwind.config.js，表里只写了 apps/admin 那份）、本单 worktree 里读不到、一个颜色名都认不出。
 */
export const createTokenResolver = ({ repoRoot, loaded = loadRoutes() } = {}) => {
  const cache = new Map()
  return (file) => {
    if (!repoRoot || !loaded.routes) return null
    const kind = appKindOfPath(file, { lib: loaded.lib, routes: loaded.routes })
    const source = kind ? loaded.routes.apps[kind]?.tokens : null
    if (!source) return null
    const appDir = source.match(/^apps\/[^/]+\//)?.[0]
    if (appDir && !String(file).replace(/^\.\//, '').startsWith(appDir)) return null
    if (!cache.has(source)) {
      const abs = join(repoRoot, source)
      let text = ''
      try {
        text = !existsSync(abs) ? '' : /\.css$/.test(source) ? readCssTokenTexts(abs) : readFileSync(abs, 'utf8')
      } catch {
        text = ''
      }
      cache.set(source, parseTokenColors(text, source))
    }
    const colors = cache.get(source)
    return colors ? { kind, source, colors } : null
  }
}
