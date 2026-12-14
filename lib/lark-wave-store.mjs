/**
 * 收口自测的结果怎么存、怎么认（docs/plan/plan-retest-fast-2026-11-26.md 第 3 步，aven 11-26）。
 *   存：一个提交一份 runtime/lark-wave/<需求>-<环境>/<提交>.json；另写一份 <需求>-<环境>.json 当「最近一轮」（体检、降级连续次数读它，
 *     也是 11-26 之前只存一份时的位置）。新一轮开跑只写新提交那份，旧提交上跑绿的结果不作废（原来新一轮一开跑状态就是 running，上一轮的绿作废）。
 *     7 天清（lib/lark-retention sweepWaveResults，挂在 gateway 的清扫定时器上）。
 *   认：按「内容 + spec」认，不看整轮状态，也不看提交的祖先关系——某 spec 关联的文件在哪轮验过的代码里和目标提交里内容一样
 *     （git diff 比的是 blob），那几轮里最近一次真跑出结果的是绿的，就算已验。发之前复用（lib/lark-wave，不跑第二遍）和发之后只核部署
 *    （lib/lark-retest-scope splitByWave）同一个口径。收口验的是「需求分支合进 origin/<环境>」的合并结果（本地合成的提交，lib/lark-wave-merge），
 *     部署的是 GitLab 合 MR 产生的另一个合并提交，两者没有祖先关系，只能按内容认（aven 11-26 回放：20 / 36 条因为按祖先认不上只能部署后照跑）。
 *     11-26 之前按祖先认的结果照样能用：祖先提交上验过、文件之后没变，内容自然一样。
 * 纯函数在前，读写盘在后。
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { writeFileAtomic } from './lark-fs.mjs'
import { join } from 'node:path'

import { larkDeployWatchDir, larkWaveDir } from './lark-paths.mjs'

export const WAVE_DIR = larkWaveDir
// 一个需求环境最多看最近几轮（按时间）：够覆盖一次发版前后的几个提交，读盘也就几十个小文件
export const WAVE_HISTORY_LIMIT = 30
// 11-26 之前的旧格式（没有逐 spec 的 results）从这个口径起才可信：3 = 红了重跑 + 对照线上，deferred = 第一趟没真跑绿的
const LEGACY_MIN_VERSION = 3

// ---------- 纯函数 ----------

const stampOf = (state) => Date.parse(state?.finishedAt || state?.startedAt || '') || 0

/**
 * 一轮里每个 spec 的结果 { [spec]: 'passed' | 'failed' | 'not-run' }。新格式直接用 results；正在跑的一律不算。
 * 旧格式（没有 results）：specs − failed − deferred 是第一趟真跑绿的（v3 起 deferred 收的是红的、没跑成的），其余不知道、不列。
 */
export const specResultsOf = (state) => {
  if (!state || state.status === 'running') return {}
  if (state.results && typeof state.results === 'object') return state.results
  if ((state.version || 0) < LEGACY_MIN_VERSION || !['green', 'red'].includes(state.status)) return {}
  const notPassed = new Set([...(state.failed || []), ...(state.deferred || [])])
  return Object.fromEntries((state.specs || []).filter((spec) => !notPassed.has(spec)).map((spec) => [spec, 'passed']))
}

/**
 * 目标提交上哪些 spec 已验。纯函数。
 *   waves：各轮状态（新旧格式都行，顺序不限）；target：目标提交；specs：要认的 spec；filesOf(spec) → 它关联的文件（没有 = 认不了）；
 *   git：{ changed(from, to, files) → 内容不一样的文件（git diff 按 blob 比，不要求祖先关系），git 失败返回 null（按不一样算） }。
 * 同一个提交上的结果直接认（不看文件）。
 * 每个 spec 从新到旧找第一轮「真跑出了结果、且关联文件和目标提交内容一样」的（没跑成的轮、内容不一样的轮跳过——正在跑的新一轮、
 * 别的合并结果都不影响），那轮是绿才算；那轮是红就不算（同样的代码最近一次是红，不拿更早的绿顶）。
 * specHashOf(spec) → spec 文件现在的内容哈希（给了就只认用同一份 spec 跑出来的结果：那轮记了 specHashes 且对得上；spec 改过的、没记哈希的旧轮都不认，aven 11-26 当轮口径）。
 * 返回 Map spec → { commit（验过的那份代码）, head（那轮的需求分支提交）, onto（合进的环境提交，没合为 null）, at }。
 */
export const verifiedSpecsAt = ({ waves = [], target, specs = [], filesOf, git, specHashOf = null }) => {
  const out = new Map()
  if (!target || !git?.changed) return out
  const sameCache = new Map()
  const sameContent = (commit, files) => {
    if (commit === target) return true
    if (!files.length) return false
    const key = `${commit}\n${files.join('\n')}`
    if (!sameCache.has(key)) sameCache.set(key, (git.changed(commit, target, files) ?? ['?']).length === 0)
    return sameCache.get(key)
  }
  const ordered = waves.filter((wave) => wave?.commit).sort((a, b) => stampOf(b) - stampOf(a))
  for (const spec of new Set(specs)) {
    const files = filesOf(spec) || []
    for (const wave of ordered) {
      const result = specResultsOf(wave)[spec]
      // 同一个提交上跑过的直接认；别的提交要关联文件内容一样（没登记关联文件的认不了）；spec 自己改过的那轮不算
      if ((result !== 'passed' && result !== 'failed') || !sameContent(wave.commit, files)) continue
      if (specHashOf && (!wave.specHashes?.[spec] || wave.specHashes[spec] !== specHashOf(spec))) continue
      if (result === 'passed') out.set(spec, { commit: wave.commit, head: wave.head || wave.commit, onto: wave.onto || null, at: wave.finishedAt || wave.startedAt || null })
      break
    }
  }
  return out
}

// ---------- 读写盘 ----------

const keyOf = ({ project, env }) => `${project}-${env}`
/** 最近一轮（旧位置）。 */
export const waveFileOf = ({ project, env, dir = WAVE_DIR }) => join(dir, `${keyOf({ project, env })}.json`)
/** 某个提交那一轮。 */
export const waveCommitFileOf = ({ project, env, commit, dir = WAVE_DIR }) => join(dir, keyOf({ project, env }), `${commit}.json`)

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}
// 先写临时文件再改名：发版那边（lark-ship 另一个进程）随时在读
const writeJson = (path, value) => {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * 不带 commit：最近一轮；带 commit：那个提交（验过的那份代码）那一轮（没有就看旧文件是不是正好是它）；
 * 带 head：这个需求分支提交最近的一轮（验的可能是它合进环境的结果，提交号不同；旧格式没有 head 的按 commit 认）。读不到返回 null。
 */
export const readWave = ({ project, env, commit = null, head = null, dir = WAVE_DIR }) => {
  if (!commit && head) return listWaves({ project, env, dir }).find((state) => (state.head || state.commit) === head) || null
  if (!commit) return readJson(waveFileOf({ project, env, dir }))
  const own = readJson(waveCommitFileOf({ project, env, commit, dir }))
  if (own) return own
  const latest = readJson(waveFileOf({ project, env, dir }))
  return latest?.commit === commit ? latest : null
}

/** 写这一轮：提交那份 + 最近一轮。 */
export const writeWave = ({ state, dir = WAVE_DIR }) => {
  mkdirSync(join(dir, keyOf(state)), { recursive: true })
  if (state.commit) writeJson(waveCommitFileOf({ ...state, dir }), state)
  writeJson(waveFileOf({ ...state, dir }), state)
}

/** 这个需求环境最近几轮（新的在前；旧文件那轮没有提交那份的也算上）。 */
export const listWaves = ({ project, env, dir = WAVE_DIR, limit = WAVE_HISTORY_LIMIT }) => {
  const sub = join(dir, keyOf({ project, env }))
  let names = []
  try {
    names = readdirSync(sub).filter((name) => name.endsWith('.json'))
  } catch {
    names = []
  }
  const states = names.map((name) => readJson(join(sub, name))).filter((state) => state?.commit)
  const latest = readJson(waveFileOf({ project, env, dir }))
  if (latest?.commit && !states.some((state) => state.commit === latest.commit)) states.push(latest)
  return states.sort((a, b) => stampOf(b) - stampOf(a)).slice(0, limit)
}

// ---------- 这批改动的凭据：上次发这个环境之后新写的 spec（aven 11-27，docs/plan/plan-bug-flow-2026-11-27.md）----------
// spec 在 ~/.prd-cache/<需求>/browser-specs/；_ 开头的是共用的工具文件、smoke- 是部署核对生成的冒烟页，都不是这轮写的用例。
const SPEC_FILE_RE = /^(?!_|smoke-)[\w.-]+\.mjs$/

/** browser-specs 里每个用例文件的内容哈希、创建时间 → { hashes: { spec: sha1 }, births: { spec: ms } }。目录读不到返回空的。 */
// spec 引的同目录文件（静态 import 和动态 import()，路径是 ./ 开头的 .mjs），存在的才算、只看一层。纯读。
// 不只 _ 开头的共用 helper：薄壳用例常把步骤放在另一个用例文件里动态 import（11-28 PR-02374 bug-8450.mjs → deployed-1125-bug8450-8453.mjs），
// 只认 helper 时改了步骤文件哈希不变，退回的修复改了用例也当成没改、判修不好。
export const helpersOf = ({ specsDir, source }) => [...new Set([...String(source || '').matchAll(/(?:from\s+|import\s*\(\s*)['"]\.\/([\w.-]+\.mjs)['"]/g)].map((m) => join(specsDir, m[1])))].filter((file) => existsSync(file))

export const specFilesOf = ({ specsDir }) => {
  const hashes = {}
  const births = {}
  let names = []
  try {
    names = readdirSync(specsDir).filter((name) => SPEC_FILE_RE.test(name))
  } catch {
    names = []
  }
  for (const name of names) {
    const path = join(specsDir, name)
    try {
      const spec = name.slice(0, -4)
      // 哈希连它引的同目录文件（共用 helper、放步骤的另一个用例，一层）一起算：复用只认「同一份 spec + helper」跑出来的结果
      const parts = [path, ...helpersOf({ specsDir, source: readFileSync(path, 'utf8') })]
      const hash = createHash('sha1')
      for (const file of parts) hash.update(readFileSync(file))
      hashes[spec] = hash.digest('hex').slice(0, 16)
      // 这个用例文件自己是什么时候写的（不看 helper）；文件系统不给创建时间就用修改时间
      const own = statSync(path)
      births[spec] = own.birthtimeMs || own.mtimeMs
    } catch {}
  }
  return { hashes, births }
}

/**
 * 上次发这个环境之后新写的 spec（纯函数）：上次发的时候还没有这个文件（shipped.hashes 里没有）；
 * 没记过（这个口径上线前发的）就看文件创建时间晚于上次发这个环境（lastShipAt）；一次都没发过的需求不算（首次发环境前由写它的会话自己验）。
 * 改过的旧 spec 不算（aven 11-27）：11-26 一次改等待方式动了共用 helper，21 个历史用例全进了发版闸，跑了一个多小时、红的都是并发跑出来的。
 * 没动过和改过的历史用例都不拦发版。
 */
export const newSpecsOf = ({ hashes = {}, births = {}, shipped = null, lastShipAt = null }) => {
  const names = Object.keys(hashes).sort()
  if (shipped?.hashes) return names.filter((spec) => !(spec in shipped.hashes))
  if (lastShipAt) return names.filter((spec) => (births[spec] || 0) > lastShipAt)
  return []
}

const sideFileOf = ({ project, env, dir = WAVE_DIR, name }) => join(dir, keyOf({ project, env }), name)
const writeSide = (args, value) => {
  mkdirSync(join(args.dir || WAVE_DIR, keyOf(args)), { recursive: true })
  writeJson(sideFileOf(args), value)
}
const dropSide = (args) => rmSync(sideFileOf(args), { force: true })

/** 上次发这个环境时的 spec 哈希（lark-ship 发成功、验过才发的那次记；说「不等了」发的不记，没验的改动下次照算这轮）。 */
export const readShippedSpecs = ({ project, env, dir = WAVE_DIR }) => readJson(sideFileOf({ project, env, dir, name: 'shipped-specs.json' }))
export const writeShippedSpecs = ({ project, env, dir = WAVE_DIR, hashes, mergeSha = null, at = new Date().toISOString() }) => writeSide({ project, env, dir, name: 'shipped-specs.json' }, { project, env, mergeSha, at, hashes })

/**
 * 退回修了几轮（runtime/lark-wave/<需求>-<环境>/fixes.json，{ [spec]: { rounds, taskId, head, at } }）：
 * 每退回一次修复记一轮，满 2 轮还红就停下私信 aven（lib/lark-wave-red）；跑绿了就清掉。
 */
export const readFixes = ({ project, env, dir = WAVE_DIR }) => readJson(sideFileOf({ project, env, dir, name: 'fixes.json' })) || {}
export const writeFixes = ({ project, env, dir = WAVE_DIR, fixes }) => writeSide({ project, env, dir, name: 'fixes.json' }, fixes)

/**
 * 在等修好再发的那次发版（pending-ship.json，{ project, env, branch, headSha, at, by }）：发版被「在修 / 修不好」拦下时记，
 * 修好、收口绿了 worker 私信「可以发了」（aven 12-01 起不接着发；同一次要求只说一次，24 小时内有效）；说了「不等了」或私信过了就清掉。
 */
export const PENDING_SHIP_TTL_MS = 24 * 3600_000
export const readPendingShip = ({ project, env, dir = WAVE_DIR }) => readJson(sideFileOf({ project, env, dir, name: 'pending-ship.json' }))
// 记录上的 origin（11-29）：谁要的发版被拦下（principal / session / bot），「可以发了」私信按它说是哪一次（lib/lark-wave-gate continuePendingShip）。
// 原来还记 grant（接着发要哪一行授权），12-01 自动发全关后不再用。
// 一个环境只有一份：人要的那次还在等，又来了 bot 的（构建不过记的「修好重发」）——留人要的来源，不让 bot 的把它盖掉
// 没写来源的老记录：构建不过记的「修好重发」是 bot 发起的，其余是人要的发版被拦下
export const pendingOriginOf = (row) => row?.origin || (row?.why === 'build-broken-in-env' ? 'bot' : 'principal')
const explicitOrigin = (row) => ['principal', 'session'].includes(pendingOriginOf(row))
export const mergePendingShip = ({ existing, next, now = Date.now() }) => {
  const live = existing && now - Date.parse(existing.at || 0) <= PENDING_SHIP_TTL_MS
  if (!live || !explicitOrigin(existing) || explicitOrigin(next)) return next
  return { ...next, origin: pendingOriginOf(existing) }
}
export const writePendingShip = ({ project, env, dir = WAVE_DIR, ...rest }) => writeSide({ project, env, dir, name: 'pending-ship.json' }, mergePendingShip({ existing: readPendingShip({ project, env, dir }), next: { project, env, ...rest } }))
export const clearPendingShip = ({ project, env, dir = WAVE_DIR }) => dropSide({ project, env, dir, name: 'pending-ship.json' })

/**
 * 环境接口报错、后端说好了（lib/lark-env-down-post resumeEnvDown，aven 11-30）：在同一个需求提交上重跑一次发版前自测（rerun.json，{ at, why }）。
 * worker 的收口跑道（lib/lark-wave createWaveRunner）看到它比最近一轮的结束时刻新就再跑一轮；跑过就不再算（按时刻比，不用清）。
 */
export const requestWaveRerun = ({ project, env, why = '', dir = WAVE_DIR, at = new Date().toISOString() }) => {
  writeSide({ project, env, dir, name: 'rerun.json' }, { project, env, at, why })
  return true
}
export const readWaveRerun = ({ project, env, dir = WAVE_DIR }) => readJson(sideFileOf({ project, env, dir, name: 'rerun.json' }))

/**
 * 这一轮跑完之后的事（接着发在等的那次发版、自动发）办完了：在那个提交的记录上记 afterDone（lib/lark-wave createWaveRunner）。
 * 没记的轮 worker 每分钟会再办一次——跑完到办完之间 worker 重启了（排空重启一天好几次）、或者有构建在跑先攒着，都靠它接上。
 * 只改提交那份；「最近一轮」那份只有还是同一个提交时才跟着改（别把后来的一轮盖掉）。
 */
export const markWaveSettled = ({ project, env, commit, dir = WAVE_DIR, at = new Date().toISOString() }) => {
  const own = readJson(waveCommitFileOf({ project, env, commit, dir }))
  if (!own) return false
  writeJson(waveCommitFileOf({ project, env, commit, dir }), { ...own, afterDone: at })
  const latest = readJson(waveFileOf({ project, env, dir }))
  if (latest?.commit === commit) writeJson(waveFileOf({ project, env, dir }), { ...latest, afterDone: at })
  return true
}

// ---------- 发完之后、构建期间跑的历史用例（lib/lark-wave-regress，aven 11-27 晚：只记不拦） ----------
// 待办（regress-pending.json，一个需求环境一份、里面是一个队列）：lark-ship 发成功时加一条，worker 每分钟看一眼、空了就跑；按状态对账，worker 重启不丢。
// 同一个需求环境连着发几次，各记各的（按合并提交认），最多留最近 REGRESS_PENDING_KEEP 条——11-27 PR-02374 半小时内发了两次 test，
// 原来只留最新一条，前一条红的还没重跑完就被顶掉了，没落记录也没私信。
const REGRESS_PENDING_KEEP = 3
const pendingListOf = ({ project, env, dir = WAVE_DIR }) => {
  const raw = readJson(sideFileOf({ project, env, dir, name: 'regress-pending.json' }))
  // 兼容 11-27 晚头几个小时写下的单条格式
  return (Array.isArray(raw?.jobs) ? raw.jobs : raw?.mergeSha ? [raw] : []).filter((job) => job?.mergeSha)
}
const savePendingList = ({ project, env, dir = WAVE_DIR }, jobs) => {
  if (!jobs.length) return dropSide({ project, env, dir, name: 'regress-pending.json' })
  return writeSide({ project, env, dir, name: 'regress-pending.json' }, { project, env, jobs })
}
/** 读一条待办：给 mergeSha 读那一条，不给读最早的一条。没有返回 null。 */
export const readRegressPending = ({ project, env, mergeSha = null, dir = WAVE_DIR }) => {
  const jobs = pendingListOf({ project, env, dir })
  return (mergeSha ? jobs.find((job) => job.mergeSha === mergeSha) : jobs[0]) || null
}
/** 加一条 / 更新一条（按 mergeSha 认）。 */
export const writeRegressPending = ({ project, env, dir = WAVE_DIR, ...rest }) => {
  const jobs = pendingListOf({ project, env, dir }).filter((job) => job.mergeSha !== rest.mergeSha)
  const next = [...jobs, { project, env, ...rest }].sort((a, b) => String(a.at).localeCompare(String(b.at))).slice(-REGRESS_PENDING_KEEP)
  savePendingList({ project, env, dir }, next)
}
/** 清一条（给 mergeSha）或整份（不给）。 */
export const clearRegressPending = ({ project, env, mergeSha = null, dir = WAVE_DIR }) => savePendingList({ project, env, dir }, mergeSha ? pendingListOf({ project, env, dir }).filter((job) => job.mergeSha !== mergeSha) : [])
export const listRegressPending = ({ dir = WAVE_DIR } = {}) => {
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names.flatMap((name) => {
    const raw = readJson(join(dir, name, 'regress-pending.json'))
    return (Array.isArray(raw?.jobs) ? raw.jobs : raw?.mergeSha ? [raw] : []).filter((job) => job?.project && job.env && job.mergeSha)
  })
}
// 结果（regress.json，{ [合并提交]: 记录 }，留最近 10 次）：部署核对的结论里按它写「构建期间本地跑过」
const REGRESS_KEEP = 10
export const readRegress = ({ project, env, commit, dir = WAVE_DIR }) => (readJson(sideFileOf({ project, env, dir, name: 'regress.json' })) || {})[commit] || null
export const noteRegress = ({ project, env, commit, record, dir = WAVE_DIR }) => {
  const all = { ...(readJson(sideFileOf({ project, env, dir, name: 'regress.json' })) || {}), [commit]: record }
  const kept = Object.entries(all).sort(([, a], [, b]) => String(b?.at).localeCompare(String(a?.at))).slice(0, REGRESS_KEEP)
  writeSide({ project, env, dir, name: 'regress.json' }, Object.fromEntries(kept))
}

/** 说「不等了」发出去的需求分支提交（skipped.json，{ [head]: at }）：那一轮之后查出代码没改对的 bug 留「待处理」、不标待推版。 */
export const readSkipped = ({ project, env, dir = WAVE_DIR }) => readJson(sideFileOf({ project, env, dir, name: 'skipped.json' })) || {}
export const noteSkipped = ({ project, env, head, dir = WAVE_DIR, at = new Date().toISOString() }) => {
  const now = Date.parse(at)
  const kept = Object.fromEntries(Object.entries(readSkipped({ project, env, dir })).filter(([, when]) => now - Date.parse(when) < 7 * 24 * 3600_000))
  writeSide({ project, env, dir, name: 'skipped.json' }, { ...kept, [head]: at })
}

/** 上次发这个环境是什么时候（部署等待登记 runtime/lark-deploy-watch 的 startedAt，没记 spec 哈希时按修改时间判当轮用例用）。没发过返回 null。 */
export const lastShipAtOf = ({ project, env, dir = larkDeployWatchDir }) => {
  let names = []
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return null
  }
  const stamps = names.map((name) => readJson(join(dir, name))).filter((watch) => watch?.projectId === project && watch.env === env && watch.status !== 'failed').map((watch) => Date.parse(watch.startedAt) || 0)
  return stamps.length ? Math.max(...stamps) : null
}
