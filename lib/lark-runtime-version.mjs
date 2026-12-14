/**
 * 运行时版本指纹：回答「当前跑着的这个进程，是否还等于运行分支上已提交的代码」。
 *
 * 为什么必须有：gateway / worker 由 launchd 常驻，可连跑数周。合进新代码后如果没重启，进程仍跑着旧代码，
 * 而 /lark/health 的字段集、卡片文案、闸门策略全按旧版行为，**从外部完全不可发现**（曾实测：进程 08:36 启动，
 * routes.mjs 15:01 才改，health 里没有任何线索）。无人值守系统里这是元级故障——它会让后续所有修复看起来"改了没生效"。
 *
 * 判定方式（aven 11-14「只有提交才上线」）：指纹按**已提交的内容**算——HEAD 那棵树里源文件的 路径 + blob 哈希
 *（lib/lark-git-committed）。进程启动时记一次，之后 observe 时再读一次 HEAD，两者不等即 `codeStale`。
 * 没提交的改动（存盘到一半、改着玩的）不改变指纹；它们另列在 `dirtyFiles` 里，排空重启见到它们就不重启。
 * 原来按磁盘内容哈希：存一次盘就触发排空 + 全量自检，一周 62 次启动、13 次红，一部分是自检跑在半成品上。
 *
 * 不是 git 仓库 / git 读不到：回落到原来的内容哈希（启动时哈希一次磁盘，之后比磁盘），行为和改之前一样。
 * 配置文件不进仓库，始终按文件内容算。
 *
 * 共用件也算进来（plan-hardening 5.3 ③，lib/lark-shared-version）：与 PTC 共用的逻辑库在 ai-rules，进程启动时加载，
 * 那边提交了新版 bot 也要重启才生效。总指纹 = 「<bot 自己的>+<共用件的>」，两半各自按已提交的内容算、各自判 stale
 *（botCodeStale / sharedStale），codeStale 是两者之一；gateway / worker / 体检比的都是这个总指纹。
 * 共用件读不到按未知处理：不判 stale、不影响 bot 这半的口径。
 */

import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { gitReader } from './lark-git-committed.mjs'
import { aiRulesRoot, larkBotRoot } from './lark-paths.mjs'
import { createSharedObserver, joinCodeHash, labelSharedFile, readSharedCommitted, sameCodeHash } from './lark-shared-version.mjs'
import { writeFileAtomic } from './lark-fs.mjs'

export { larkBotRoot }

// 合并窗口：最后一次提交后这么久没有新提交才自检（连着提交几次只重启一次）。排空重启、health 文案、体检共用。
// 3 → 10 分钟（aven 12-01）：几个会话轮流提交，一天重启约 22 次，每次 worker 停约 30 秒、gateway 断线约 26 秒；
// 按近两周提交时间模拟，10 分钟约 15 次 / 天。一直有人接着提交也不会无限等：见 lark-drain-restart 的 COMMIT_WAIT_CAP_MS。
export const COMMIT_WINDOW_MS = 10 * 60_000
// git 偶尔读不到（机器忙超时、正好在 gc）先沿用上一次读到的；连续这么多次读不到才回落内容哈希。
const GIT_FAIL_TOLERANCE = 3
const TEST_DIR_PREFIX = '__tests__/'

// 只算「决定进程行为的源文件」。排除项各有理由：
//   · __tests__ / docs：改它们不改变运行行为，纳入会造成"改文档也提示重启"的噪音告警；
//   · lark-tasks / lark-attachments / lark-audits / *-state.json：运行态数据，每条任务都在变（审计本身就是
//     .json），纳入等于永远 stale；
//   · .git：独立仓库后仓根即 git 根，对象库与行为无关，且遍历很贵；
//   · lark-bot.local.json：配置，单独算 configHash（改配置与改代码的处置动作不同）；
//   · .claude：Claude Code 的会话 / 权限设置（settings.json 由审批动作随手写入），与 bot 行为无关——11-02 真机：
//     一次权限审批写了 .claude/settings.json，worker 就排空重启了一轮。
const SKIP_DIRS = new Set(['__tests__', 'docs', 'lark-tasks', 'lark-attachments', 'lark-audits', 'node_modules', '.git', '.claude'])
const SKIP_FILES = new Set(['lark-bot.local.json'])
// scripts/ 和 tools/ 只当子进程现起（命令行、执行器调用的工具），常驻的 gateway / worker / poller 不 import 它们：
// 提交即生效，不用为它们排空重启（aven 12-01，和 ai-rules 里命令行工具「提交即生效、不触发」一个口径；近两周约 1 次 / 天）。
// 它们 import 的 lib 仍按 lib 算。常驻进程哪天 import 了这两个目录里的文件，__tests__/lark-runtime-version.test.mjs 的 import 链检查会红。
export const SUBPROCESS_DIRS = new Set(['scripts', 'tools'])
const SOURCE_EXT_RE = /\.(?:mjs|json)$/
const STATE_FILE_RE = /-state\.json$/

/**
 * 一个相对仓根的路径（/ 分隔）算不算源文件。内容哈希（walk）和已提交清单（git ls-tree）共用这一份口径，
 * 两种算法圈的是同一批文件。
 */
export const isSourcePath = (path) => {
  const dirs = String(path).split('/')
  const name = dirs.pop()
  if (dirs.some((dir) => SKIP_DIRS.has(dir))) return false
  if (SUBPROCESS_DIRS.has(dirs[0])) return false
  // runtime/ 下的子目录全是运行态数据（任务 / 附件 / 审计 / 以后新增的状态目录），一律不算源码：
  // 原来逐个加进 SKIP_DIRS，漏一个就每写一次状态「代码变了」、health 误报落后磁盘。
  if (dirs[0] === 'runtime' && dirs.length > 1) return false
  if (SKIP_FILES.has(name) || STATE_FILE_RE.test(name)) return false
  // runtime/ 根下的 json 也全是运行态数据（项目群绑定表、bug 发现档位 / 断点、占用标记…，aven 11-01）：
  // 不靠 -state.json 命名约定逐个躲——bug-watch 每分钟写一次断点，算进源码会让「磁盘」永远不稳定、排空重启永远等不到。
  if (dirs[0] === 'runtime' && name.endsWith('.json')) return false
  return SOURCE_EXT_RE.test(name)
}

// 排空重启的自检会跑 __tests__，所以「运行目录干不干净」除了源文件还看测试目录（夹具不限扩展名）。
export const isCheckedPath = (path) => isSourcePath(path) || String(path).startsWith(TEST_DIR_PREFIX)

const walk = (dir, root, out) => {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      // 剪枝只为不白走运行态数据 / node_modules / .git；收不收由 isSourcePath 定。
      if (relative(root, dir) === 'runtime') continue
      if (!SKIP_DIRS.has(entry.name)) walk(full, root, out)
      continue
    }
    if (!entry.isFile()) continue
    const file = relative(root, full)
    if (isSourcePath(file)) out.push(file)
  }
  return out
}

// 源文件清单（相对 larkBotRoot，已排序）。排序是必须的：readdir 顺序不保证跨平台稳定，
// 顺序漂移会让同一份代码算出不同 hash → 假 stale。
export const listSourceFiles = (root = larkBotRoot) => walk(root, root, []).sort()

// 内容哈希：路径 + 内容一起进 digest，故新增/删除/改名文件也会改变 hash（只哈希内容会漏掉纯改名）。
export const computeCodeHash = (root = larkBotRoot) => {
  const files = listSourceFiles(root)
  const digest = createHash('sha256')
  for (const file of files) {
    digest.update(file)
    digest.update('\0')
    try {
      digest.update(readFileSync(join(root, file)))
    } catch {
      digest.update('<unreadable>')
    }
    digest.update('\0')
  }
  return { hash: digest.digest('hex').slice(0, 12), fileCount: files.length }
}

const digestEntries = (entries) => {
  const digest = createHash('sha256')
  for (const line of entries.map((entry) => `${entry.path}\0${entry.sha}\0`).sort()) digest.update(line)
  return digest.digest('hex').slice(0, 12)
}

// 已提交指纹：entries = HEAD 那棵树的 { path, sha }。hash 只算源文件；testHash 另算 __tests__（不参与 codeStale，
// 只让「自检红过的那一版」在只修了测试的提交之后能再试一次）。纯函数。
export const committedFingerprint = (entries) => {
  const source = entries.filter((entry) => isSourcePath(entry.path))
  return {
    hash: digestEntries(source),
    fileCount: source.length,
    testHash: digestEntries(entries.filter((entry) => entry.path.startsWith(TEST_DIR_PREFIX))),
  }
}

const readCommitted = async ({ root, git }) => {
  const head = await git.readHead(root)
  const entries = head ? await git.readTree(root, head) : null
  return entries ? { basis: 'commit', head, ...committedFingerprint(entries) } : null
}

// 看不看共用件：运行目录（缺省 root）看 ai-rules；别的 root（测试的临时目录）缺省不看，要看显式给 sharedRoot。
const defaultSharedRoot = (root) => (root === larkBotRoot ? aiRulesRoot : null)

// 此刻该跑的代码指纹（总指纹，算法同 createRuntimeVersion）：读得到 git 按已提交的算，读不到回落内容哈希；看共用件就拼上那半。
// gateway 不在时体检拿它和 worker 心跳比。
export const readDiskCode = async ({ root = larkBotRoot, git = gitReader, sharedRoot = defaultSharedRoot(root) } = {}) => {
  const bot = (await readCommitted({ root, git })) || { basis: 'content', head: null, testHash: null, ...computeCodeHash(root) }
  const shared = sharedRoot ? await readSharedCommitted({ root: sharedRoot, git }) : undefined
  return { ...bot, botHash: bot.hash, sharedHash: shared?.hash ?? null, sharedHead: shared?.head ?? null, hash: joinCodeHash(bot.hash, shared && (shared.hash || null)) }
}

export const hashFileContent = (path) => {
  try {
    return createHash('sha256').update(readFileSync(resolve(path))).digest('hex').slice(0, 12)
  } catch {
    return null
  }
}

// 磁盘上最新一次源码改动时间：内容哈希口径下 stale 时用来告诉人"磁盘比你这个进程新多久"，比只报 hash 不等更可操作。
export const latestSourceMtime = (root = larkBotRoot) => {
  let newest = 0
  for (const file of listSourceFiles(root)) {
    try {
      const { mtimeMs } = statSync(join(root, file))
      if (mtimeMs > newest) newest = mtimeMs
    } catch { /* 文件在遍历与 stat 之间被删，忽略 */ }
  }
  return newest || null
}

/**
 * 建一个进程级版本观测器（异步：要读 git）。启动时快照，之后带 TTL 缓存地重读。
 *   observe()  同步，返回最近一次快照；过了 TTL 就在后台重读（下一次调用拿到新的）。health / 心跳用。
 *   refresh()  异步，过了 TTL 就重读并等结果。排空重启做决定前用。
 * TTL 存在的理由：health 可被外部探活高频调用，每次起 git 没必要。
 * git 可注入（{ readHead, readTree, readDirty, readBlob }，见 lib/lark-git-committed），单测不依赖真实仓库。
 * sharedRoot：ai-rules 根（共用件那半指纹）；null = 不看共用件。
 */
export const createRuntimeVersion = async ({ configPath, root = larkBotRoot, ttlMs = 10_000, now = () => Date.now(), git = gitReader, sharedRoot = defaultSharedRoot(root) } = {}) => {
  const startedAtMs = now()
  // 内容基线先同步拍（= 本进程 import 进内存的那一版）：不是 git 仓库时它就是指纹；git 中途一直读不到时回落跟它比。
  const startupContent = computeCodeHash(root)
  let lastMtime = latestSourceMtime(root)
  let lastContent = startupContent
  const startupConfigHash = configPath ? hashFileContent(configPath) : null
  const startup = (await readCommitted({ root, git })) || { basis: 'content', head: null, testHash: null, ...startupContent }

  // 先比源码最新 mtime（stat 一遍，毫秒级），mtime 没变就沿用上次的哈希；原来每 10s 读 1MB 源码算一次 sha256。
  const contentDisk = () => {
    const mtime = latestSourceMtime(root)
    if (mtime !== lastMtime) {
      lastContent = computeCodeHash(root)
      lastMtime = mtime
    }
    return lastContent
  }

  let tree = startup // 已提交指纹按 HEAD 缓存：HEAD 没动不重跑 ls-tree
  let lastGit = null
  let gitFailures = 0
  const readDisk = async () => {
    if (startup.basis !== 'commit') return { basis: 'content', head: null, hash: contentDisk().hash, testHash: null, dirtyFiles: null }
    const head = await git.readHead(root)
    if (head !== tree.head) {
      const entries = head ? await git.readTree(root, head) : null
      if (entries) tree = { head, ...committedFingerprint(entries) }
    }
    // HEAD 读不到 / 这棵树读不到时 tree 还是上一棵，对不上，这一轮就算没读到
    const dirty = head === tree.head ? await git.readDirty(root) : null
    if (dirty) {
      gitFailures = 0
      lastGit = { basis: 'commit', head, hash: tree.hash, testHash: tree.testHash, dirtyFiles: dirty.filter(isCheckedPath) }
      return lastGit
    }
    gitFailures += 1
    if (lastGit && gitFailures < GIT_FAIL_TOLERANCE) return lastGit
    // git 一直读不到：回落到原来的做法，磁盘内容跟启动时的内容基线比。没变就还是启动那版；变了按内容哈希口径报 stale。
    const content = contentDisk()
    if (content.hash === startupContent.hash) return { basis: 'commit', head: startup.head, hash: startup.hash, testHash: startup.testHash, dirtyFiles: null }
    return { basis: 'content', head: null, hash: content.hash, testHash: null, dirtyFiles: null }
  }

  let lastHead = startup.head
  let headChangedMs = 0
  let cache = null
  // 启动那一刻运行目录里没提交的源文件（第一次读到时记下，之后不变）：进程加载的是磁盘上的内容，基线记的却是 HEAD，
  // 两者这时对不上——崩溃被 launchd 拉起、手动 restart 都可能赶上有人改到一半。只提示（health.notices），不拦。
  let startDirtyFiles = null
  const sharedObserver = sharedRoot ? createSharedObserver({ root: sharedRoot, git }) : null
  let shared = null
  // 共用件那半：不看 → undefined；看但读不到 → null（总指纹里记「?」）。
  const sharedPart = (hash) => (sharedObserver ? hash || null : undefined)
  const build = async (at) => {
    const disk = await readDisk()
    shared = sharedObserver ? await sharedObserver.read(at) : null
    startDirtyFiles ??= [...(disk.dirtyFiles || []).filter(isSourcePath), ...(shared?.dirtyLibFiles || []).map(labelSharedFile)]
    const diskConfigHash = configPath ? hashFileContent(configPath) : null
    const botCodeStale = disk.hash !== startup.hash
    const sharedStale = Boolean(shared?.stale)
    const codeStale = botCodeStale || sharedStale
    const configStale = startupConfigHash != null && diskConfigHash !== startupConfigHash
    // 「最后一次提交」取本进程看到 HEAD 变的那一刻（比真实提交晚不超过一个 TTL）：不用提交自带的时间，
    // 因为快进合并进来的提交可能是几小时前在别的 worktree 里提交的。
    if (disk.head !== lastHead) {
      lastHead = disk.head
      headChangedMs = at
    }
    // 改动时间：代码按提交口径看 HEAD 最后一次变，按内容口径看源文件最新 mtime；配置看配置文件 mtime。
    // 排空重启靠它们等「人提交完 / 存完盘」再自检。
    // 共用件看的是它那半指纹变的时刻（ai-rules 里无关的提交很多，不能让它们一直推合并窗口）。
    const botMs = !botCodeStale ? 0 : disk.basis === 'commit' ? headChangedMs : latestSourceMtime(root) || 0
    const codeMs = Math.max(botMs, sharedStale ? shared.changedMs : 0)
    let configMs = 0
    if (configStale) {
      try {
        configMs = statSync(configPath).mtimeMs
      } catch { /* 配置文件被删：没有改动时间，回落到观测时刻 */ }
    }
    const iso = (ms) => new Date(ms || at).toISOString()
    const value = {
      startedAt: new Date(startedAtMs).toISOString(),
      uptimeMs: at - startedAtMs,
      codeBasis: disk.basis,
      codeHash: joinCodeHash(startup.hash, sharedPart(shared?.hash)),
      codeFileCount: startup.fileCount,
      diskCodeHash: joinCodeHash(disk.hash, sharedPart(shared?.diskHash)),
      codeStale,
      head: startup.head,
      diskHead: disk.head,
      diskTestHash: [disk.testHash, shared?.diskTestHash].filter(Boolean).join('+') || null,
      // 只算 bot 自己仓库的测试：共用件那半含规则文档这类现读现起的（lib/lark-shared-version testHash），排空重启核「验的还是不是这版」时不看它（11-30）
      diskBotTestHash: disk.testHash || null,
      dirtyFiles: disk.dirtyFiles,
      startDirtyFiles,
      // 两半各自的：bot 自己仓库的代码 / 共用件（ai-rules）。文案、日志据此说清是哪半变了。
      botCodeHash: startup.hash,
      diskBotCodeHash: disk.hash,
      botCodeStale,
      sharedHash: shared?.hash ?? null,
      diskSharedHash: shared?.diskHash ?? null,
      sharedStale,
      sharedHead: shared?.head ?? null,
      diskSharedHead: shared?.diskHead ?? null,
      sharedDirtyFiles: shared?.dirtyLibFiles ?? null,
      sharedProblem: shared?.problem ?? null,
      configHash: startupConfigHash,
      diskConfigHash,
      configStale,
      codeChangedAt: codeStale ? iso(codeMs) : null,
      configChangedAt: configStale ? iso(configMs) : null,
      diskChangedAt: codeStale || configStale ? iso(Math.max(codeMs, configMs)) : null,
    }
    cache = { at, value }
    return value
  }

  let pending = null
  const refresh = () => {
    const at = now()
    if (cache && at - cache.at < ttlMs) return Promise.resolve(cache.value)
    if (!pending) pending = build(at).finally(() => { pending = null })
    return pending
  }
  await refresh()
  const observe = () => {
    refresh().catch(() => {})
    return cache.value
  }

  return {
    observe,
    refresh,
    // 总指纹。getter：共用件启动时读不到、之后才读到，基线是后补的，心跳要带补上之后的值。
    get codeHash() {
      return cache.value.codeHash
    },
    codeBasis: startup.basis,
    head: startup.head,
    // 进程加载的共用件版本（上线记录用）：{ hash, head, paths, liveHash }，不看 / 读不到为 null。
    // hash = 触发重启的那半（逻辑库 + 清单路径）；liveHash = 启动时现读现起的那些（命令行工具 / 规则 / 文档）的指纹，只记录。
    shared: () => (shared?.hash ? { hash: shared.hash, head: shared.head, paths: shared.paths, liveHash: shared.liveHash ?? null } : null),
    startedAt: new Date(startedAtMs).toISOString(),
  }
}

// 等着提交的文件：bot 运行目录里没提交的源码 / 测试，加 ai-rules 里没提交的共用逻辑库（带 ai-rules: 前缀）。
export const pendingDirtyFiles = (version) => [...(version?.dirtyFiles || []), ...(version?.sharedDirtyFiles || []).map(labelSharedFile)]

// 没提交的东西在哪：'运行目录' / 'ai-rules' / '运行目录和 ai-rules'。
export const dirtyWhere = (version) => [(version?.dirtyFiles?.length || !version?.sharedDirtyFiles?.length) && '运行目录', version?.sharedDirtyFiles?.length && 'ai-rules'].filter(Boolean).join('和 ')

// 落后的是哪半：'代码' / '共用件' / '代码和共用件'。老快照没有分开的字段，按代码算。
export const staleCodeParts = (version) => [(version?.botCodeStale ?? version?.codeStale) && '代码', version?.sharedStale && '共用件'].filter(Boolean).join('和')

// 「a、b、c 等 N 个」：最多列 limit 个。
export const listFiles = (files, limit) => `${files.slice(0, limit).join('、')}${files.length > limit ? ` 等 ${files.length} 个` : ''}`

// 没在排空时「该怎么办」那半句。提交口径下不叫人 restart：worker 在等合并窗口 / 等运行目录提交干净，到点自己来。
export const staleFixText = (version) => {
  if (version?.codeBasis !== 'commit') return '需 `lark-bot restart`'
  const dirty = pendingDirtyFiles(version).length
  if (dirty) return `${dirtyWhere(version)}还有 ${dirty} 个未提交的改动，worker 等它们提交（或撤掉）后自检、自动 restart；要立刻生效手动 \`lark-bot restart\``
  return `worker 等合并窗口（最后一次提交后 ${COMMIT_WINDOW_MS / 60_000} 分钟内没有新提交）过后排空、自检、自动 restart；排空重启关着时需 \`lark-bot restart\``
}

// 版本告警文案（health warnings 与 CLI 共用一句口径，避免两处措辞不一致）。
// draining：worker 正在排空、会自己 restart 时改口，不再叫人手动 restart（10-24 沙箱试跑：两句话互相矛盾）。
export const versionWarnings = (version, { draining = false } = {}) => {
  const warnings = []
  const fix = draining ? 'worker 已在排空，在飞任务跑完、自检绿会自动 restart' : staleFixText(version)
  if (version?.codeStale && version.codeBasis === 'commit') {
    warnings.push(
      `有已提交的${staleCodeParts(version)}还没上线（进程加载版 ${version.codeHash}，已提交 ${version.diskCodeHash}`
      + `${version.codeChangedAt ? `，最近一次提交 ${version.codeChangedAt}` : ''}）：${fix}`,
    )
  } else if (version?.codeStale) {
    warnings.push(
      `运行中的代码已落后磁盘（进程加载版 ${version.codeHash}，磁盘 ${version.diskCodeHash}`
      + `${version.diskChangedAt ? `，磁盘最后改动 ${version.diskChangedAt}` : ''}）`
      + `：本次会话对 lark-bot 的所有修改都尚未生效，${fix}`,
    )
  }
  if (version?.configStale) {
    warnings.push(`运行中的配置已落后磁盘（进程加载版 ${version.configHash}，磁盘 ${version.diskConfigHash}）：${fix}`)
  }
  return warnings
}

// 运行目录有没提交的源码 / 测试改动：只是提示（health.notices），不算异常——在运行目录里改着没提交是允许的，
// 只是它们不会上线，而且会挡住已提交的那部分重启。
export const dirtyNotice = (version) => {
  const files = version?.dirtyFiles || []
  if (!files.length) return null
  const blocked = version.codeStale || version.configStale ? '；已提交 / 已改的那部分也要等它们提交（或撤掉）后才自检重启' : ''
  return `运行目录有 ${files.length} 个未提交的源码 / 测试改动（${listFiles(files, 5)}）：没提交的不会上线${blocked}`
}

// health.notices：提示，不算异常。依次是：运行目录有未提交改动；ai-rules 里共用逻辑库有未提交改动；
// 共用件版本读不到（这时共用件变了 bot 不知道）；进程启动时就带着未提交的源码改动（见 startDirtyFiles）。
export const versionNotices = (version) => {
  const started = version?.startDirtyFiles || []
  const sharedDirty = version?.sharedDirtyFiles || []
  return [
    dirtyNotice(version),
    sharedDirty.length
      ? `ai-rules 有 ${sharedDirty.length} 个共用逻辑库改了没提交（${listFiles(sharedDirty, 5)}）：bot 进程里跑的还是启动时加载的那版；有改动等上线时也要等它们提交（或撤掉）后才自检重启`
      : null,
    version?.sharedProblem
      ? `共用件（ai-rules）的版本读不到（${version.sharedProblem}）：共用件有新提交时 bot 不会自动重启，改了共用逻辑库要手动 \`lark-bot restart\``
      : null,
    started.length
      ? `本进程启动时运行目录有 ${started.length} 个未提交的源码改动（${listFiles(started, 5)}）：现在跑的不一定是已提交的那版；它们提交后会自动自检重启，撤掉的话要手动 \`lark-bot restart\``
      : null,
  ].filter(Boolean)
}

/**
 * Worker 心跳：worker 不开 HTTP 端口，它的版本无从被外部观测——而它才是真正执行代码的那个进程。
 * 故 worker 定期把自己的 { pid, startedAt, codeHash } 落盘，由 gateway 的 /lark/health 汇总上报，
 * 让「gateway 已重启但 worker 还是旧的」这种半重启状态也能被发现（launchd 两个 label 是独立的）。
 *
 * 文件名刻意以 `-state.json` 结尾：它每分钟都在变，必须被 isSourcePath 的 STATE_FILE_RE 排除，
 * 否则内容哈希口径下 worker 自己的心跳会让 codeHash 永远漂移。
 */
export const workerHeartbeatPath = (runtimeDir) => join(runtimeDir, 'lark-worker-state.json')

// 心跳里的「在干什么」：自修工单也算一个在飞（排空 / 体检原来显示「在飞 0」，10-24 沙箱试跑发现），并带上工单 id 与开始时间。
// deployWait：有改动等上线但还没开始排空时 worker 在等什么（settle = 合并窗口 / 配置刚存完，dirty = 运行目录有未提交改动）；
// status / 体检据此知道「已经接手、在等」，不当成没人管的落后。
export const heartbeatActivity = ({ tasks = 0, selfFix = null, draining = false, deployWait = null }) => ({
  inFlight: tasks + (selfFix ? 1 : 0),
  selfFix: selfFix || null,
  draining: Boolean(draining),
  ...(deployWait ? { deployWait } : {}),
})

// 排空要以活着的心跳为准：心跳停了（worker 可能已死）不算排空。
export const workerDraining = (worker) => Boolean(worker?.draining && !worker.heartbeatStale)

export const writeWorkerHeartbeat = ({ runtimeDir, version, extra = {}, now = () => Date.now() }) => {
  const path = workerHeartbeatPath(runtimeDir)
  const payload = {
    pid: process.pid,
    startedAt: version.startedAt,
    codeHash: version.codeHash,
    // 指纹口径（commit / content）：gateway 拿自己的指纹和这里比之前先看口径对不对得上。老版本不带这个字段。
    ...(version.codeBasis ? { codeBasis: version.codeBasis } : {}),
    heartbeatAt: new Date(now()).toISOString(),
    ...extra,
  }
  try {
    // 原子写：health 可能正好在读；半截 JSON 会让 health 误报 worker 缺失。
    // mode 0o600：心跳含 pid / 代码指纹，且原子写的是新建的 .tmp——不带 mode 会按 umask 落 0644，
    // 把 gateway 启动时 hardenRuntimeFiles 收紧过的权限又改回去（rename 保留 tmp 的权限位）。
    writeFileAtomic(path, `${JSON.stringify(payload, null, 2)}\n`)
  } catch (error) {
    console.error(`[lark-worker] 写版本心跳失败（不影响任务执行）：${String(error).slice(0, 120)}`)
  }
  return payload
}

// 读取 worker 心跳并判定活性/版本一致性。心跳过期阈值取 3 倍写入间隔，容忍一次漏写。
// expectedCodeBasis：比的人自己的指纹口径。两边口径不同（一边按提交、一边读不到 git 回落了内容哈希）哈希必然不等，
// 没法比新旧——不判 stale（否则永远 stale），另标 codeBasisMismatch。心跳不带口径的是升级前的老 worker，照旧直接比。
export const readWorkerHeartbeat = ({ runtimeDir, expectedCodeHash, expectedCodeBasis = null, staleMs = 3 * 60_000, now = () => Date.now() }) => {
  let raw
  try {
    raw = JSON.parse(readFileSync(workerHeartbeatPath(runtimeDir), 'utf8'))
  } catch {
    return null
  }
  const heartbeatAgeMs = now() - Date.parse(raw.heartbeatAt || 0)
  const basisMismatch = Boolean(expectedCodeBasis && raw.codeBasis && raw.codeBasis !== expectedCodeBasis)
  return {
    ...raw,
    heartbeatAgeMs,
    heartbeatStale: !Number.isFinite(heartbeatAgeMs) || heartbeatAgeMs > staleMs,
    // 总指纹（bot + 共用件）：共用件那半有一边读不到时只比 bot 那半（sameCodeHash）。
    codeStale: expectedCodeHash != null && !basisMismatch && !sameCodeHash(raw.codeHash, expectedCodeHash),
    ...(basisMismatch ? { codeBasisMismatch: true } : {}),
  }
}

