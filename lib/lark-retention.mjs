/**
 * Lark 运行时数据保留期清扫（纯 IO，可注入 now/attachmentsRoot 自测）。
 *
 * 缺口背景：附件下载到 runtime/lark-attachments/<PR>/<messageId>/，此前**无任何清理**，单调膨胀；
 * 且任务 JSON 被 pruneTerminal 清掉后，其附件目录仍留成孤儿。故这里按**目录 mtime TTL** 清扫（不依赖任务状态，
 * 天然连孤儿一起回收），与 gateway 里既有的 store.pruneTerminal（清任务 JSON）互补。
 * 本地消息镜像（lib/lark-msg-mirror，11-21）也在这里清（createMirrorSweeper / sweepMirrorOnce）：<root>/<chatId>/<YYYY-MM-DD>.jsonl，
 * 文件名日期过期的整个删、不重写文件；挂在 gateway 附件清扫的定时器上，每 4 小时最多一次、只在空闲时、异步逐目录做，不挡读写。
 * 前台影子记录（runtime/lark-front-shadow.jsonl，lib/lark-front-desk，11-21）也在这里清（sweepJsonlByAt）：一个文件、一行一条，
 * 按每行的 at（记录时间，不按文件 mtime）留 15 天；同一个定时器上每小时看一眼，第一行没过期就什么都不做。
 * 收口自测按提交存的结果（lib/lark-wave-store，11-26）也在这里清（sweepWaveResults）：同一个定时器，文件 mtime 过 7 天删、每个需求环境最多留 50 份。
 * 分身旁观事件（runtime/lark-twin-shadow.jsonl，11-29）同一个办法留 90 天（和观察账一样）。
 * 分身代回的私聊单结束后，前台记录里那单的 text 换成占位（scrubJsonlRows，lib/lark-twin-dm-clear 调）。
 * 小件（aven 12-01，同一个定时器）：自修日志 runtime/lark-self-fix/*.log、命令行发版日志 runtime/lark-ship-cli/* 按文件 mtime 留 30 天（sweepFilesByMtime）；
 * 追加型账本按每行 at 清（sweepJsonlByAt）：时延账留 90 天、乌龙台账留 90 天（日报读）、终检检查账留 180 天
 *（拦截权的账：资格只数「最近一次拦错之后」的次数，降级看 14 天内，删 180 天前的行不改变任何一道检查的判定，见 RUNTIME_LEDGER_KEEP_DAYS）。
 */

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readdir, rm, rmdir } from 'node:fs/promises'
import { join } from 'node:path'

const subDirs = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
}

// 清扫根必须与下载落盘口径一致：lark-cli.downloadAttachments 写 attachmentsDirFor(project, messageId)
// = <larkAttachmentsRoot>/<PR>/<messageId>/（见 lark-paths），这里扫同一个根的 <PR>/<messageId>。
// 两边一旦分叉，下载的附件就永远清不掉。
// 删除各项目目录下 mtime 超过 maxAgeMs 的 <messageId> 目录。返回 { removed, freedDirs }。
export const sweepAttachments = ({ attachmentsRoot, maxAgeMs, now = Date.now() } = {}) => {
  const freedDirs = []
  if (!attachmentsRoot || !existsSync(attachmentsRoot) || !(maxAgeMs > 0)) return { removed: 0, freedDirs }
  const cutoff = now - maxAgeMs
  for (const project of subDirs(attachmentsRoot)) {
    const attachRoot = join(attachmentsRoot, project)
    if (!existsSync(attachRoot)) continue
    for (const msgDir of subDirs(attachRoot)) {
      const full = join(attachRoot, msgDir)
      let mtimeMs
      try {
        mtimeMs = statSync(full).mtimeMs
      } catch {
        continue
      }
      if (mtimeMs >= cutoff) continue
      try {
        rmSync(full, { recursive: true, force: true })
        freedDirs.push(full)
      } catch {
        // 删除失败（权限/占用）不阻塞，下轮再试
      }
    }
  }
  return { removed: freedDirs.length, freedDirs }
}

export const WAVE_KEEP_DAYS = 7
export const WAVE_KEEP_PER_KEY = 50
// 收口自测按提交存的结果（lib/lark-wave-store：<根>/<需求>-<环境>/<提交>.json）：mtime 超过 keepDays 天的删；每个需求环境再只留最新的 keepPerKey 份。
// 根目录下的文件（最近一轮 <需求>-<环境>.json）和子目录里不是按提交命名的记录（上次发的 spec 哈希、修了几轮、在等的发版、说了不等的提交）不动。返回 { removed }。
const WAVE_RESULT_FILE_RE = /^[0-9a-f]{7,64}\.json(?:\.[\w.-]*\.tmp)?$/
export const sweepWaveResults = ({ root, keepDays = WAVE_KEEP_DAYS, keepPerKey = WAVE_KEEP_PER_KEY, now = Date.now() } = {}) => {
  let removed = 0
  if (!root || !existsSync(root) || !(keepDays > 0)) return { removed }
  const cutoff = now - keepDays * 86_400_000
  for (const key of subDirs(root)) {
    const dir = join(root, key)
    let files
    try {
      files = readdirSync(dir).filter((name) => WAVE_RESULT_FILE_RE.test(name)).map((name) => ({ path: join(dir, name), mtimeMs: statSync(join(dir, name)).mtimeMs }))
    } catch {
      continue
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs)
    files.forEach((file, index) => {
      if (file.mtimeMs >= cutoff && index < keepPerKey) return
      try {
        rmSync(file.path, { force: true })
        removed += 1
      } catch {
        // 删不掉下轮再试
      }
    })
  }
  return { removed }
}

const pad2 = (n) => String(n).padStart(2, '0')
const localDayKey = (ms) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}
// <日期>.jsonl，以及写到一半留下的 <日期>.jsonl.<pid>.tmp
const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl(?:\.[\w.-]*\.tmp)?$/
// 过期线：「今天 − keepDays 天」（本机时区）的日期键；文件名日期早于它的整个删。纯函数。
export const mirrorCutoffKey = ({ now = Date.now(), keepDays }) => {
  const today = new Date(now)
  return localDayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - keepDays, 12).getTime())
}
const yieldLoop = () => new Promise((resolve) => setImmediate(resolve))

// 消息镜像清一轮（<root>/<chatId>/<YYYY-MM-DD>.jsonl）：按会话目录名排序，从 cursor 之后接着扫；文件名日期早于过期线的删整个文件，
// 会话目录删空了连目录删。全程 fs.promises、一个目录处理完让出一次事件循环；每个目录开始前问 shouldStop()，为真就停，返回停在哪（cursor）。
// 根目录下的文件（覆盖记录）、认不出日期的文件不动。返回 { done, removed, removedChats, cursor }。
export const sweepMirrorOnce = async ({ root, keepDays, now = Date.now(), shouldStop = () => false, cursor = null } = {}) => {
  const out = { done: true, removed: 0, removedChats: 0, cursor: null }
  if (!root || !(keepDays > 0)) return out
  let chats
  try {
    chats = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
  } catch {
    return out
  }
  const cutoff = mirrorCutoffKey({ now, keepDays })
  let last = cursor
  for (const chat of chats) {
    if (cursor && chat <= cursor) continue
    if (shouldStop()) return { ...out, done: false, cursor: last }
    const dir = join(root, chat)
    const names = await readdir(dir).catch(() => [])
    for (const name of names) {
      const day = name.match(DAY_FILE_RE)?.[1]
      if (!day || day >= cutoff) continue
      await rm(join(dir, name), { force: true }).then(() => { out.removed += 1 }, () => {})
    }
    if (!(await readdir(dir).catch(() => [null])).length) await rmdir(dir).then(() => { out.removedChats += 1 }, () => {}) // 刚好有新消息写进来就删不掉，下轮再看
    last = chat
    await yieldLoop()
  }
  return out
}

export const MIRROR_SWEEP_EVERY_MS = 4 * 3600_000
// 镜像清理的节奏（挂在 gateway 附件清扫的定时器上，不另开定时器）：每次定时器到点调 maybeRun()——距上次扫完满 everyMs、网关空闲
//（isIdle：没有在处理的入站事件）、没在扫，才开一轮；扫的过程中网关忙了或者有新事件进来（eventCount 变了）就停，下次接着扫，
// 扫完才算「上次扫完」。启动时不扫，等定时器第一次到点且空闲。now / isIdle / eventCount 可注入（单测）。
export const createMirrorSweeper = ({ root, keepDays, everyMs = MIRROR_SWEEP_EVERY_MS, isIdle = () => true, eventCount = () => 0, now = Date.now, log = console.log } = {}) => {
  const state = { lastDoneAt: null, cursor: null, running: false }
  const maybeRun = async () => {
    if (!root || state.running || !isIdle() || (state.lastDoneAt != null && now() - state.lastDoneAt < everyMs)) return null
    state.running = true
    const startCount = eventCount()
    try {
      const result = await sweepMirrorOnce({ root, keepDays, now: now(), cursor: state.cursor, shouldStop: () => !isIdle() || eventCount() !== startCount })
      state.cursor = result.done ? null : result.cursor
      if (result.done) state.lastDoneAt = now()
      if (result.removed || result.removedChats) log(`[lark-gateway] 清理过期消息镜像：${result.removed} 个天文件、${result.removedChats} 个空会话目录（保留 ${keepDays} 天）${result.done ? '' : '，有新消息进来先停，下次接着扫'}`)
      return result
    } finally {
      state.running = false
    }
  }
  return { maybeRun, state }
}

// 运行目录里按文件 mtime 清的小件（aven 12-01）：自修执行日志、命令行发版日志，留 30 天。
export const RUNTIME_LOG_KEEP_DAYS = 30
/**
 * 一个目录（不递归）里 mtime 早于 now − keepDays 天的文件删掉；match(name) 只挑名字对得上的（不给就全部文件）。子目录不动。返回 { removed }。
 */
export const sweepFilesByMtime = ({ dir, keepDays, match = () => true, now = Date.now() } = {}) => {
  let removed = 0
  if (!dir || !(keepDays > 0) || !existsSync(dir)) return { removed }
  const cutoff = now - keepDays * 86_400_000
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return { removed }
  }
  for (const entry of entries) {
    if (!entry.isFile() || !match(entry.name)) continue
    const path = join(dir, entry.name)
    try {
      if (statSync(path).mtimeMs >= cutoff) continue
      rmSync(path, { force: true })
      removed += 1
    } catch {
      // 删不掉下轮再试
    }
  }
  return { removed }
}

// 追加型账本按每行 at 留多久（sweepJsonlByAt）。
// check-ledger 是检查的账（lib/lark-check-ledger）：降级看 DEMOTE_DAYS（14）天内的拦错，删掉的行都比留下的早，不会凭空抹掉 14 天内的拦错；180 天是保守值。
export const RUNTIME_LEDGER_KEEP_DAYS = Object.freeze({ latency: 90, incidents: 90, checkLedger: 180 })

export const FRONT_SHADOW_KEEP_DAYS = 15
// 分身判断的原样输入（runtime/lark-twin-inputs.jsonl，lib/lark-twin-inputs，aven 12-08）：和前台记录一样，冻结候选题只看最近的。
export const TWIN_INPUTS_KEEP_DAYS = FRONT_SHADOW_KEEP_DAYS
// 分身旁观事件（runtime/lark-twin-shadow.jsonl）：和观察账（lib/lark-twin-ledger TWIN_KEEP_MS）同一个保留期，事件对着观察账里的消息。
export const TWIN_SHADOW_KEEP_DAYS = 90
const FIRST_LINE_PROBE_BYTES = 64 * 1024

const recordMs = (line) => {
  try {
    const value = JSON.parse(line)
    return Date.parse(value?.at) || null
  } catch {
    return null
  }
}

// 读文件开头一段，取第一行（探测「最早那条过没过期」，不整份读）。
const readFirstLine = (path) => {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(FIRST_LINE_PROBE_BYTES)
    const n = readSync(fd, buf, 0, buf.length, 0)
    return buf.subarray(0, n).toString('utf8').split('\n')[0]
  } finally {
    closeSync(fd)
  }
}

/**
 * 一行一条、带 at 的 jsonl（前台影子记录）按记录时间清：at 早于 now − keepDays 天的行删掉，其余原样留。
 * 记录是按时间追加的，第一行没过期就直接返回（每小时调一次也只读几十 KB）；要删才整份读、写临时文件再改名。
 * 认不出 at 的行（坏行、没有 at）当垃圾一起删。写回前再看一眼文件长度：读完之后别的进程（worker）追加进来的尾巴原样接上，不丢。
 * 返回 { removed, kept }。文件不在 / keepDays 不是正数什么都不做。afterRead：整份读完后调一次（单测模拟这时有人追加）。
 */
export const sweepJsonlByAt = ({ path, keepDays, now = Date.now(), afterRead = null } = {}) => {
  const out = { removed: 0, kept: 0 }
  if (!path || !(keepDays > 0) || !existsSync(path)) return out
  const cutoff = now - keepDays * 86_400_000
  const firstMs = recordMs(readFirstLine(path))
  if (firstMs != null && firstMs >= cutoff) return out
  const raw = readFileSync(path)
  afterRead?.()
  const lines = raw.toString('utf8').split('\n').filter((line) => line.trim())
  const kept = lines.filter((line) => {
    const ms = recordMs(line)
    return ms != null && ms >= cutoff
  })
  out.removed = lines.length - kept.length
  out.kept = kept.length
  if (!out.removed) return out
  rewriteKeepingTail({ path, raw, lines: kept })
  return out
}

// 整份读过的 jsonl 写回新的这些行：写临时文件，再看一眼文件长度——读完之后别的进程（worker）追加进来的尾巴原样接上，然后改名。
const rewriteKeepingTail = ({ path, raw, lines }) => {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, lines.map((line) => `${line}\n`).join(''), { mode: 0o600 })
  const size = statSync(path).size
  if (size > raw.length) {
    const fd = openSync(path, 'r')
    try {
      const tail = Buffer.alloc(size - raw.length)
      readSync(fd, tail, 0, tail.length, raw.length)
      writeFileSync(tmp, tail, { flag: 'a' })
    } finally {
      closeSync(fd)
    }
  }
  renameSync(tmp, path)
}

/**
 * 一行一条的 jsonl 里，id 在 ids 里的行把 field 换成 placeholder（分身代回的私聊单清正文，lib/lark-twin-dm-clear：前台记录里的 text）。
 * 别的行、认不出的行原样留；字段本来就是空的 / 已经是占位的不算。没有要换的就不写盘。返回 { scrubbed }。
 */
export const scrubJsonlRows = ({ path, ids = [], field, fields = field ? [field] : [], placeholder, afterRead = null } = {}) => {
  const out = { scrubbed: 0 }
  if (!path || !ids.length || !fields.length || !existsSync(path)) return out
  const wanted = new Set(ids)
  const raw = readFileSync(path)
  afterRead?.()
  const lines = raw.toString('utf8').split('\n').filter((line) => line.trim()).map((line) => {
    let value
    try {
      value = JSON.parse(line)
    } catch {
      return line
    }
    const dirty = value && wanted.has(value.id) ? fields.filter((key) => value[key] != null && value[key] !== '' && value[key] !== placeholder) : []
    if (!dirty.length) return line
    out.scrubbed += 1
    return JSON.stringify({ ...value, ...Object.fromEntries(dirty.map((key) => [key, placeholder])) })
  })
  if (out.scrubbed) rewriteKeepingTail({ path, raw, lines })
  return out
}
