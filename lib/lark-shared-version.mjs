/**
 * 共用件（与 PTC 共用、原件在 ai-rules 的工具 / 规则）的版本：让「共用件有新提交」也走 bot 的上线流程
 *（合并窗口 → 排空 → 自检 → 重启；aven 11-14，docs/plan/plan-hardening-2026-11-14.md 5.3 ③）。
 *
 * 为什么要有：共用的逻辑库（清单里 kind=lib）在 bot 进程启动时 import 进内存，ai-rules 那边提交了新版 bot 不知道、
 * 不重启，一直跑旧的。
 *
 * 只有进程启动时就装进内存的东西变了才触发重启（aven 11-28，PTC v1.14 O2）：
 *   · 共用逻辑库（kind=lib）各文件——importShared 进程内加载；
 *   · 清单里「id → 路径」那部分（roots.ptcScripts + 每项的 id / kind / path）——lib/lark-paths 在 import 时按它把每个 id 解析成常量。
 *     清单别的字段（usedBy / what / contract / tests）进程不用，改了不触发。
 * 命令行工具（kind=cli，每次起子进程）、规则 / 文档（kind=rule / doc，每次用时现读：lib/lark-outbound-rules、lib/lark-triage readBugTriageRules、
 * lib/lark-ship-run 的解冲突规则、提示里只给路径的文档）提交了下次用就是新的，不用重启——它们另算一个 liveHash，只记进上线记录、
 * 并进「自检红过的那版值得再试」的指纹，不参与要不要重启。
 * 起因：11-14 → 11-28 排空重启 235 次，83 次带共用件、16 次只因为共用件；rules/lark-outbound.md 两周改了 27 次，每次都让 bot
 * 排空 + 自检约 2.5 分钟不领单（labs/prd-to-commit/real-runs/2026-11-28-retro/facts-bot-side.md §1、§5 第 3 条）。
 * 规则文件改坏了（标题被改掉）靠三处兜：ai-rules 的提交钩子（shared-check 核标题）、现读的地方抽不到就停下私信不硬发 / 不硬判、
 * 每小时体检核一遍标题（sharedRuleProblems）；下一次因别的改动重启时自检的 shared-check 也会再核。
 *
 * 指纹和 bot 自己的同一个做法（lib/lark-runtime-version）：按**已提交的内容**——ai-rules HEAD 那棵树里、已提交的共用清单登记的
 * owner=ai-rules 的文件的 路径 + blob 哈希。没提交的改动不改变指纹；ai-rules 里和共用件无关的提交（读书笔记、别的 skill）也不改变。
 * 逻辑库按 import 关系连它相对 import 的同仓文件一起算（libClosureOf，11-29：原来只算清单登记的那几个）。
 * 逻辑库有没提交的改动另列（dirtyLibFiles），排空重启见到就不重启。
 *
 * 读不到（ai-rules 不是 git 仓库 / git 失败 / 已提交的清单读不到）一律按「未知」：不抛、不判 stale、不影响 bot 自己仓库的口径，
 * 只给一句 problem 让 health / 体检提示。gateway 也会走到这里，所以不碰子进程（git 读取口由 lark-git-committed 提供，可注入）。
 */

import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { pathToFileURL } from 'node:url'

export const SHARED_MANIFEST_PATH = 'shared/manifest.json'
// 自检要跑的检查命令：它变了，自检红过的那一版也值得再试。
const SHARED_CHECK_PATH = 'scripts/shared-check.mjs'
// 进程内加载的（变了要重启）/ 每次现读现起的（提交即生效，不用重启）
const RESTART_KINDS = new Set(['lib'])
const LIVE_KINDS = new Set(['cli', 'rule', 'doc'])
// 偶尔读不到（机器忙超时、正好在 gc）先沿用上一次读到的，连续这么多次读不到才报「未知」。
const FAIL_TOLERANCE = 3
// 文件列表里 ai-rules 的文件带这个前缀，和 bot 自己仓库的路径分开。
export const SHARED_FILE_LABEL = 'ai-rules:'
export const labelSharedFile = (path) => `${SHARED_FILE_LABEL}${path}`

const isText = (value) => typeof value === 'string' && value.trim() !== ''
const unique = (list) => [...new Set(list)].sort()

/**
 * 清单（已解析的 JSON）里哪些文件算共用件版本的一部分。纯函数。
 *   paths   触发重启的文件：owner=ai-rules 的逻辑库原件 + 清单自己（清单只有「id → 路径」那部分进指纹，见 routing；列在这里是给上线私信找提交用）
 *   libs    进程内加载的逻辑库（未提交改动要拦的那几个）
 *   routing 清单里进程启动时用到的部分（roots.ptcScripts + 各项 id / kind / path）的规整串
 *   live    现读现起的：命令行工具 / 规则 / 文档（不触发重启）
 *   tests   这些共用项的测试 + 检查命令（不进指纹，只让「自检红过的那版」在只修了测试的提交之后能再试）
 * data 是现读的配置、machine 是本机文件，文件内容都不算（data 的路径在 routing 里）。
 */
export const sharedFilesOf = (manifest) => {
  const owned = (Array.isArray(manifest?.items) ? manifest.items : []).filter((item) => item?.owner === 'ai-rules' && isText(item.path))
  const libs = unique(owned.filter((item) => RESTART_KINDS.has(item.kind)).map((item) => item.path))
  const items = owned.filter((item) => RESTART_KINDS.has(item.kind) || LIVE_KINDS.has(item.kind))
  return {
    paths: unique([SHARED_MANIFEST_PATH, ...libs]),
    libs,
    routing: JSON.stringify([isText(manifest?.roots?.ptcScripts) ? manifest.roots.ptcScripts : '', ...owned.map((item) => `${item.id}\0${item.kind}\0${item.path}`).sort()]),
    live: unique(owned.filter((item) => LIVE_KINDS.has(item.kind)).map((item) => item.path)),
    tests: unique([SHARED_CHECK_PATH, ...items.flatMap((item) => (Array.isArray(item.tests) ? item.tests.filter(isText) : []))]),
  }
}

// 逻辑库自己 import 的同仓文件（ship-gate.mjs → shell-pairs.mjs、archive.mjs → archive-index / archive-retest / archive-skeleton、
// code-map.mjs → code-map-scan.mjs…）一样在 bot 进程里：没登记在清单上，也得进指纹和「未提交」检查（11-29 复查 F1：改它们不触发重启、
// 没提交也不拦）。认相对路径的静态 import / export … from / 字面量的动态 import()（ESM 相对路径必带扩展名）；包名、node: 内置不算。
// 宁多勿少：注释里的写法也认。纯函数。
const RELATIVE_IMPORT_RE = /\b(?:import|export)\s*(?:[^'"`;()]*?\bfrom\s*)?['"](\.{1,2}\/[^'"\s]+?\.(?:mjs|js|cjs|json))['"]|\bimport\s*\(\s*['"`](\.{1,2}\/[^'"`$\s]+?\.(?:mjs|js|cjs|json))['"`]\s*\)/g
export const relativeImportsOf = ({ path, text }) => unique([...String(text || '').matchAll(RELATIVE_IMPORT_RE)]
  .map((m) => posix.normalize(posix.join(posix.dirname(path), m[1] || m[2])))
  .filter((file) => !file.startsWith('../') && file !== path))

// 按已提交的内容顺着相对 import 找全：libs 里每个文件（ai-rules HEAD 那棵树里的 blob）读出来、找它 import 的，一直找到底。
// 返回不在 libs 里的那些（排好序）。树里没有的（没提交的新文件）也列上：指纹记 missing，「未提交」检查会把它报出来。
// readBlob(sha) 读不到当它没有 import。importsBySha：按 blob 哈希缓存（内容定了 import 就定了）。
const importsBySha = new Map()
export const libClosureOf = async ({ libs, shaByPath, readBlob }) => {
  const seen = new Set(libs)
  const queue = [...libs]
  while (queue.length) {
    const path = queue.shift()
    const sha = shaByPath.get(path)
    if (!sha) continue
    if (!importsBySha.has(sha)) {
      let text = null
      try { text = await readBlob(sha) } catch { /* 读不到：当没有 import */ }
      if (text == null) continue
      importsBySha.set(sha, relativeImportsOf({ path, text }))
    }
    for (const file of importsBySha.get(sha)) {
      if (seen.has(file)) continue
      seen.add(file)
      queue.push(file)
    }
  }
  return unique([...seen].filter((file) => !libs.includes(file)))
}

const digest = (paths, shaByPath, seed = '') => {
  const hash = createHash('sha256')
  if (seed) hash.update(`${seed}\0`)
  // 清单登记了但 HEAD 里没有的文件也进 digest（记成 missing）：它被提交进来 / 被删掉都算变了。
  for (const path of paths) hash.update(`${path}\0${shaByPath.get(path) || 'missing'}\0`)
  return hash.digest('hex').slice(0, 8)
}

// 已提交的共用件指纹。entries = ai-rules HEAD 那棵树的 { path, sha }，manifest = 已提交的清单（已解析）。纯函数。
//   hash      触发重启的：逻辑库各文件（含它们相对 import 的，libDeps，见 libClosureOf）+ 清单的「id → 路径」
//   liveHash  现读现起的（命令行工具 / 规则 / 文档）：只记录，不触发
//   testHash  测试 + 检查命令 + 现读现起的那些：自检红过的那版，在这些变了之后值得再试（规则标题改坏让 shared-check 红了，修好规则要能重试）
export const sharedFingerprint = ({ entries, manifest, libDeps = [] }) => {
  const shaByPath = new Map(entries.map((entry) => [entry.path, entry.sha]))
  const files = sharedFilesOf(manifest)
  const libs = unique([...files.libs, ...libDeps])
  const paths = unique([...files.paths, ...libDeps])
  return { hash: digest(libs, shaByPath, files.routing), liveHash: digest(files.live, shaByPath), testHash: digest([...files.tests, ...files.live], shaByPath), fileCount: paths.length, libs, paths, live: files.live }
}

// 读一次 ai-rules 的已提交共用件：成功 { head, hash, testHash, fileCount, libs, paths }，读不到 { problem }。
export const readSharedCommitted = async ({ root, git, head = null }) => {
  head ||= await git.readHead(root)
  if (!head) return { problem: `${root} 不是 git 仓库，或 git 读不到` }
  const entries = await git.readTree(root, head)
  if (!entries) return { problem: `${root} 的已提交文件清单读不到（git ls-tree 失败）` }
  const manifestSha = entries.find((entry) => entry.path === SHARED_MANIFEST_PATH)?.sha
  if (!manifestSha) return { problem: `${root} 的 HEAD 里没有共用清单 ${SHARED_MANIFEST_PATH}` }
  let manifest = null
  try {
    manifest = JSON.parse(await git.readBlob(root, manifestSha))
  } catch { /* 下面按读不到报 */ }
  if (!Array.isArray(manifest?.items)) return { problem: `${root} 已提交的共用清单 ${SHARED_MANIFEST_PATH} 读不到或格式不对` }
  const libDeps = await libClosureOf({ libs: sharedFilesOf(manifest).libs, shaByPath: new Map(entries.map((entry) => [entry.path, entry.sha])), readBlob: (sha) => git.readBlob(root, sha) })
  return { head, ...sharedFingerprint({ entries, manifest, libDeps }) }
}

/**
 * 进程级的共用件观测器。启动时调一次 read() 记基线，之后每次 read(at) 返回：
 *   known        基线和当前都读到过（false = 未知，不参与 stale）
 *   hash / head  基线（进程启动时的；启动时读不到，就拿之后第一次读到的当基线——那之前变没变无从知道）
 *   liveHash / diskLiveHash  现读现起的那些（命令行工具 / 规则 / 文档）启动时 / 现在的指纹：只记录，不参与 stale
 *   diskHash / diskHead / diskTestHash  现在已提交的（这次读不到就沿用上一次读到的）
 *   stale        现在已提交的和基线不一样
 *   changedMs    看到当前指纹变的那一刻（合并窗口从这儿算；ai-rules 里无关的提交不推它）
 *   dirtyLibFiles 逻辑库里没提交的（相对 ai-rules 根；读不到为 null）
 *   problem      读不到的原因（连续 FAIL_TOLERANCE 次读不到、或从来没读到过才报），null = 正常
 */
export const createSharedObserver = ({ root, git }) => {
  let base = null
  let last = null // 最近一次读成功的 { head, hash, … }
  let cached = null // 按 HEAD 缓存：HEAD 没动不重跑 ls-tree / 读清单
  let failures = 0
  let changedMs = 0
  let problem = null

  const read = async (at) => {
    const head = await git.readHead(root)
    const now = head && cached?.head === head ? cached : await readSharedCommitted({ root, git, head })
    const dirty = now.problem || !now.libs.length ? [] : await git.readDirty(root, now.libs)
    if (now.problem || !dirty) {
      failures += 1
      if (!last || failures >= FAIL_TOLERANCE) problem = now.problem || `${root} 的未提交改动读不到（git status 失败）`
    } else {
      failures = 0
      problem = null
      cached = now
      if (last && last.hash !== now.hash) changedMs = at
      last = { ...now, dirtyLibFiles: dirty }
      base ||= last
    }
    return {
      known: Boolean(last),
      hash: base?.hash ?? null,
      head: base?.head ?? null,
      diskHash: last?.hash ?? null,
      diskHead: last?.head ?? null,
      diskTestHash: last?.testHash ?? null,
      liveHash: base?.liveHash ?? null,
      diskLiveHash: last?.liveHash ?? null,
      fileCount: last?.fileCount ?? 0,
      paths: last?.paths ?? [],
      stale: Boolean(last) && last.hash !== base.hash,
      changedMs,
      dirtyLibFiles: problem ? null : last.dirtyLibFiles,
      problem,
    }
  }
  return { read }
}

// 总指纹 = bot 自己的 + 共用件的，写成「<bot>+<共用件>」一个串（日志里一眼看得出是哪半边变了）。
// shared：undefined = 这个进程不看共用件（测试 / 非运行目录），只有 bot 那半；null = 看但读不到，记「?」。
export const joinCodeHash = (bot, shared) => (shared === undefined ? bot : `${bot}+${shared || '?'}`)

// 两个总指纹是不是同一版。共用件那半有一边是「?」（读不到）就只比 bot 那半——读不到共用件不能让谁永远 stale。
export const sameCodeHash = (a, b) => {
  const [botA, sharedA] = String(a).split('+')
  const [botB, sharedB] = String(b).split('+')
  return botA === botB && (sharedA === sharedB || sharedA === '?' || sharedB === '?')
}

/**
 * 重启前预检（scripts/lark-shared-preflight.mjs、排空重启的自检共用）：清单读得到，bot 进程内加载的共用逻辑库都能 import、
 * 清单列的导出名都在。返回 { problems（空 = 过）, checked（查了几个库） }。manifest = lark-paths 的 readSharedManifest() 结果；
 * resolvePath(id) 给出库的绝对路径；importLib 可注入。
 * 不过就别重启：新进程一启动就 import 这些库，缺一个导出就起不来，旧进程继续跑更好。
 */
export const checkSharedLibs = async ({ manifest, importLib = (file) => import(pathToFileURL(file).href), resolvePath }) => {
  if (manifest.error) return { problems: [manifest.error], checked: 0 }
  const problems = []
  const libs = [...manifest.items.values()].filter((item) => item?.kind === 'lib' && item.owner === 'ai-rules' && item.usedBy?.['lark-bot']?.length)
  for (const item of libs) {
    let file = ''
    try {
      file = resolvePath(item.id)
      const names = new Set(Object.keys(await importLib(file)))
      const missing = (item.contract?.exports || []).filter((name) => !names.has(name))
      if (missing.length) problems.push(`${item.id}（${file}）缺导出：${missing.join('、')}`)
    } catch (error) {
      problems.push(`${item.id}${file ? `（${file}）` : ''}加载不了：${String(error?.message || error).split('\n')[0].slice(0, 200)}`)
    }
  }
  return { problems, checked: libs.length }
}

/**
 * 规则类共用件（kind=rule）现在还抽不抽得到：清单登记的标题（contract.heading）在不在文件里。每小时体检用（lib/lark-doctor）——
 * 规则改了不再触发重启和自检，标题被改掉要有地方报出来（现读的那几处抽不到会停下私信，但那是用到的时候）。
 * manifest = lark-paths 的 readSharedManifest() 结果；resolvePath(id) 给绝对路径；read 可注入。返回问题列表（空 = 都在）。纯函数。
 */
export const sharedRuleProblems = ({ manifest, resolvePath, read }) => {
  if (manifest.error) return []
  const problems = []
  for (const item of [...manifest.items.values()].filter((entry) => entry?.kind === 'rule' && entry.owner === 'ai-rules' && entry.usedBy?.['lark-bot']?.length && isText(entry.contract?.heading))) {
    let text = null
    try {
      text = String(read(resolvePath(item.id)))
    } catch { /* 读不到：定位不了那一项会报，这里不重复 */ }
    if (text != null && !text.split('\n').some((line) => line.trim() === item.contract.heading)) problems.push(`规则 ${item.path} 里找不到「${item.contract.heading}」这一节（${item.id}）：bot 用到它的地方会停下`)
  }
  return problems
}
