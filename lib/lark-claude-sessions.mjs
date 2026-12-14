/**
 * bot 自己产生的 Claude Code 会话存档（~/.claude/projects/<cwd 编码>/<会话 id>.jsonl，子 agent 的在同名目录 <会话 id>/ 下）的定位与清理（aven 12-01）。
 * 只清 bot 自己的，不碰 aven 自己会话的目录：
 *   · 执行器会话：会话 id 从 bot 的审计日志取（init 事件，带 cwd），审计过期删掉的那一刻（lib/lark-worker-audit pruneStaleAudits，审计 7 天没动 ≈ 那单结单 7 天）
 *     把日志里出现过的会话文件一起删——只删按 id 点得出来的那几个文件，同一个 cwd 目录里 aven 自己的会话不动，目录本身也不删；
 *   · 回放台（scripts/bug-replay、分身回放，沙盒 home 在 ~/.bug-replay/runs、~/.twin-replay/runs，以及早年 runtime/lark-replay、runtime/livesite-replay-sim）：
 *     整个 cwd 目录都是沙盒跑出来的，15 天没动整个删（目录名认：含 -replay-runs-，或以 bot 运行目录下的 lark-replay / livesite-replay-sim 开头）。
 * 纯文件操作，不起子进程。
 */

import { readdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { claudeProjectsDir, larkRuntimeDir } from './lark-paths.mjs'

const DAY_MS = 24 * 3_600_000
// 单测进程里（node --test 设 NODE_TEST_CONTEXT）没给根就不碰真实的 ~/.claude/projects。
const defaultRoot = () => (process.env.NODE_TEST_CONTEXT ? null : claudeProjectsDir)
export const REPLAY_SESSION_KEEP_DAYS = 15
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** cwd → 存档目录名：非字母数字都换成 -（Claude Code 的编码）。纯函数。 */
export const claudeProjectDirName = (cwd) => String(cwd).replace(/[^a-zA-Z0-9]/g, '-')

/** claude 的会话存档：~/.claude/projects/<cwd 里非字母数字都换成 -> /<id>.jsonl。纯函数。 */
export const claudeSessionFileOf = ({ cwd, sessionId, home = homedir() }) => join(home, '.claude', 'projects', claudeProjectDirName(cwd), `${sessionId}.jsonl`)

/** 审计日志里所有主会话（顶层 init 事件，子 agent 的带 parent_tool_use_id 不算）的 { sessionId, cwd }，去重。纯函数。 */
export const sessionsInLog = (logText) => {
  const seen = new Map()
  for (const line of String(logText || '').split('\n')) {
    if (!line.includes('"subtype":"init"')) continue
    try {
      const event = JSON.parse(line)
      if (event?.type === 'system' && event.subtype === 'init' && !event.parent_tool_use_id && SESSION_ID_RE.test(event.session_id || '') && event.cwd) seen.set(event.session_id, { sessionId: event.session_id, cwd: event.cwd })
    } catch {
      // worker 追加的非 JSON 行、截断的半行：跳过
    }
  }
  return [...seen.values()]
}

/**
 * 删这几个会话的存档（<根>/<cwd 编码>/<id>.jsonl 和 <id>/）。id 不是 uuid 的不碰。返回删掉的会话数。
 * root 为空（单测进程里没注入）什么都不做。
 */
export const dropSessionFiles = ({ sessions = [], root = defaultRoot() }) => {
  if (!root) return 0
  let dropped = 0
  for (const { sessionId, cwd } of sessions) {
    if (!SESSION_ID_RE.test(sessionId || '') || !cwd) continue
    const dir = join(root, claudeProjectDirName(cwd))
    let hit = false
    for (const path of [join(dir, `${sessionId}.jsonl`), join(dir, sessionId)]) {
      try {
        statSync(path)
        rmSync(path, { recursive: true, force: true })
        hit = true
      } catch {
        // 不在 / 删不掉：跳过
      }
    }
    if (hit) dropped += 1
  }
  return dropped
}

/** 回放台跑出来的存档目录（按目录名认）。runtimeDir：bot 运行目录（早年回放沙盒在它下面）。纯函数。 */
export const isReplaySessionDir = (name, { runtimeDir = larkRuntimeDir } = {}) => {
  const runtimePrefix = `${claudeProjectDirName(runtimeDir)}-`
  return /-replay-runs-/.test(name) || name.startsWith(`${runtimePrefix}lark-replay-`) || name.startsWith(`${runtimePrefix}livesite-replay-sim`)
}

const newestMtime = (dir) => {
  let newest = statSync(dir).mtimeMs
  for (const name of readdirSync(dir)) {
    try {
      newest = Math.max(newest, statSync(join(dir, name)).mtimeMs)
    } catch {
      // 并发删了：跳过
    }
  }
  return newest
}

/** 回放台的存档目录：目录和它直接下面的文件都 keepDays 天没动就整个删。返回 { removed: [目录名…] }。root 为空什么都不做。 */
export const sweepReplaySessions = ({ root = defaultRoot(), keepDays = REPLAY_SESSION_KEEP_DAYS, now = Date.now(), runtimeDir = larkRuntimeDir } = {}) => {
  const out = { removed: [] }
  if (!root || !(keepDays > 0)) return out
  let names
  try {
    names = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return out
  }
  const cutoff = now - keepDays * DAY_MS
  for (const name of names.filter((n) => isReplaySessionDir(n, { runtimeDir }))) {
    const dir = join(root, name)
    try {
      if (newestMtime(dir) >= cutoff) continue
      rmSync(dir, { recursive: true, force: true })
      out.removed.push(name)
    } catch {
      // 删不掉下次再试
    }
  }
  return out
}
