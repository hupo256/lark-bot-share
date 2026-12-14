/**
 * 需求 worktree 整删前的「留下」（aven 12-01）：worker 每天清扫时把 15 天没动、要整删的 worktree 私信给负责人（lib/lark-worktree-gc），
 * 私信后满 24 小时、期间他没回「留下 <目录名>」才删。这里是两边共读的两份小文件和 gateway 收这句私信的那一段：
 *   · 清单（larkWorktreeGcStatePath，只 worker 写）：{ notified: { <路径>: { name, branch, head, lastTouchedMs, at } } }——私信过、在等 24 小时的；
 *   · 留下（larkWorktreeKeepPath，只 gateway 写）：{ keep: { <路径>: { name, at, keepUntil } } }——他说留下的，留 KEEP_DAYS（30）天不整删
 *     （依赖 / 构建产物照样 7 天清）；到期后还是 15 天没动，worker 照常重新私信清单、再等 24 小时（aven 12-01：「留下」不再永久）。
 *     老记录没写 keepUntil 的按 at + 30 天算。
 *   分成两个文件：两个进程各写各的，不会一边读改写把另一边刚写的盖掉。
 * 口令（整句，只认负责人私聊）：「留下 PR-02418」，几个一起用空格 / 逗号 / 顿号隔开。只认清单里在等的目录名（大小写不敏感、整名对上）；
 * 一个都对不上就不接，交给后面闲置群的「留下 群名里的几个字」（lib/lark-chat-retention）——群名里带需求号的群不会被这里抢走。
 * 纯文件读写，gateway 闭包可用（不起子进程）。
 */

import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

import { writeJsonAtomic } from './lark-fs.mjs'
import { canTrigger } from './lark-grants.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { larkWorktreeGcStatePath, larkWorktreeKeepPath } from './lark-paths.mjs'

export const WORKTREE_GC_KIND = 'worktree_gc'
// 说「留下」管多久（aven 12-01 统一规则：留下不永久，到期没动再问一次）
export const KEEP_DAYS = 30
const KEEP_MS = KEEP_DAYS * 24 * 3_600_000

/** 这条「留下」现在还算不算数：keepUntil（老记录按 at + 30 天）还没到。纯函数。 */
export const keepActive = (entry, now = Date.now()) => {
  if (!entry) return false
  const until = Date.parse(entry.keepUntil || '') || (Date.parse(entry.at || '') + KEEP_MS)
  return Number.isFinite(until) && now < until
}

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

// 单测进程里（NODE_TEST_CONTEXT）没给路径就不读不写真实运行目录。
const pathOr = (path, fallback) => path || (process.env.NODE_TEST_CONTEXT ? null : fallback)
export const readGcState = ({ path } = {}) => {
  const file = pathOr(path, larkWorktreeGcStatePath)
  return { notified: {}, ...(file ? readJson(file) || {} : {}) }
}
export const writeGcState = (state, { path } = {}) => {
  const file = pathOr(path, larkWorktreeGcStatePath)
  if (file) writeJsonAtomic(file, state, { trailingNewline: true })
}
export const readKeeps = ({ path } = {}) => {
  const file = pathOr(path, larkWorktreeKeepPath)
  return { keep: {}, ...(file ? readJson(file) || {} : {}) }
}
const writeKeeps = (keeps, { path } = {}) => {
  const file = pathOr(path, larkWorktreeKeepPath)
  if (file) writeJsonAtomic(file, keeps, { trailingNewline: true })
}

/** 「留下 a b」→ ['a', 'b']；不是这句返回 null。纯函数。 */
export const parseKeepNames = (text) => {
  const rest = String(text || '').trim().match(/^留下[\s:：]+(.+)$/)?.[1]
  if (!rest) return null
  const names = rest.split(/[\s,，、]+/).map((name) => name.replace(/^[「“"']+|[」”"'。.!！]+$/g, '').trim()).filter(Boolean)
  return names.length ? names : null
}

/** 口令里的名字 → 清单里在等的路径。返回 { hits: [{ path, name }], misses: [名字] }。纯函数。 */
export const matchNotified = ({ names, notified = {} }) => {
  const byName = new Map(Object.entries(notified).map(([path, entry]) => [String(entry?.name || basename(path)).toLowerCase(), { path, name: entry?.name || basename(path) }]))
  const hits = []
  const misses = []
  for (const name of names) {
    const hit = byName.get(name.toLowerCase())
    if (hit) hits.push(hit)
    else misses.push(name)
  }
  return { hits, misses }
}

/** ingest 在闲置群的「留下」之前调：负责人私聊、名字对得上清单里在等的 worktree 才接，回一句、返回 true；否则 false 往下走。 */
export const maybeHandleWorktreeKeepDirective = async ({ msg, config, now = Date.now(), statePath, keepPath, send = sendPrincipalNote }) => {
  if (!canTrigger({ action: 'worktree_keep', config, sender: msg?.senderOpenId, chatType: msg?.chatType })) return false
  const names = parseKeepNames(msg.text)
  if (!names) return false
  const { hits, misses } = matchNotified({ names, notified: readGcState({ path: statePath }).notified })
  if (!hits.length) return false
  const keeps = readKeeps({ path: keepPath })
  for (const hit of hits) keeps.keep[hit.path] = { name: hit.name, at: new Date(now).toISOString(), keepUntil: new Date(now + KEEP_MS).toISOString() }
  writeKeeps(keeps, { path: keepPath })
  const text = `好，${hits.map((hit) => hit.name).join('、')} 先留 ${KEEP_DAYS} 天不删（依赖 / 构建产物照样 7 天没动就清，要用时重装）；到期还没动再问你。${misses.length ? `\n${misses.join('、')} 不在要删的清单里，没动。` : ''}`
  await send({ config, text, kind: WORKTREE_GC_KIND, idempotencyKey: `${msg.messageId}-wk`.slice(0, 50) })
  return true
}
