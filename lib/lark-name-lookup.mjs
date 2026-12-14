/**
 * 名字 → open_id 的通讯录这一路（lib/lark-people 的第 4 个来源；来源顺序、@ 谁都在那边，这里只管查通讯录 + 记账）。
 * aven 11-14，加固计划 E7 真发测试群时盘出来的：接口对接文档 / 联调阻塞要 @ 的后端（结果里的 askTo 名字）
 * 原来只在两处找得到 open_id——配置 ownerMap（线上是空的，11-26 并进名录 people）和这条对话里说过话的人（task.contextPeople）。
 * 后端没在这个话题里说过话（最常见）时，消息发出去一个 @ 都没有，「@相关人」落空。
 *
 * 这里补第三处：用负责人的用户身份查通讯录（lark-cli contact +search-user，只读；bot 身份没有这个接口，也没有读群成员的权限）。
 * 只认得准的才用：显示名与要找的名字（不分大小写）完全一样的恰好一个；否则只有一条结果也算；其余（重名、没搜到）一律不 @，名字照旧留在正文里。
 * 查到 / 查不到都记账（runtime/lark-name-lookup-state.json）：查到的 30 天内不再查，查不到的 1 天后再试。
 * 用户凭证掉了、限流、超时都按「这次没查到」处理，不记账、不抛错——少一个 @ 不该挡住消息。
 */

import { readFileSync } from 'node:fs'

import { runLarkCli } from './lark-cli.mjs'
import { larkNameLookupStatePath } from './lark-paths.mjs'
import { writeFileAtomic } from './lark-fs.mjs'

export const NAME_HIT_TTL_MS = 30 * 24 * 60 * 60_000
export const NAME_MISS_TTL_MS = 24 * 60 * 60_000

const norm = (text) => String(text || '').trim().toLowerCase()
// 通讯录一条结果的各个名字（不同版本字段名不一样：localized_name 是当前语言的显示名）。
const namesOf = (user) => [user?.localized_name, user?.name, user?.en_name, user?.nickname].flatMap((value) => (value && typeof value === 'object' ? Object.values(value) : [value])).map(norm).filter(Boolean)

// 名字比对只忽略大小写和空格 / 连字符 / 点（「Oak Ley」=「oakley」），别的一律按原样比。
const compact = (text) => norm(text).replace(/[\s\-_.·・]+/g, '')

// 从搜索结果里挑人（纯函数）：显示名与要找的名字一样（按 compact 比）的恰好一个 → 他；否则 null。外部租户的不要。
// 不再「只有一条结果就认」（aven 11-19 PR-02374：执行器写的「后端（oakley）」去括注后拿「后端」去搜，通讯录模糊搜出唯一一个
// 不相干的同事 Trevor，群里 @ 了他两天、部署复测私信也 @ 他）：通讯录搜索是模糊的，唯一一条结果不等于就是这个人。
export const pickUserByName = (users, name) => {
  const want = compact(name)
  const mine = (Array.isArray(users) ? users : []).filter((user) => String(user?.open_id || '').startsWith('ou_') && user.is_cross_tenant !== true)
  if (!want || !mine.length) return null
  const exact = mine.filter((user) => namesOf(user).map(compact).includes(want))
  return exact.length === 1 ? exact[0].open_id : null
}

const readCache = (path, read = readFileSync) => {
  try {
    const parsed = JSON.parse(read(path, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}
const writeCache = (path, cache) => {
  writeFileAtomic(path, `${JSON.stringify(cache, null, 2)}\n`)
}

/**
 * 建一个查名字的函数：lookup(name) → open_id 或 null（不抛）。
 * run / cachePath / now / save 可注入；cachePath 为 null 时不记账（单测）。
 */
export const createNameLookup = ({ run = (args) => runLarkCli(args, { identity: 'user' }), cachePath = larkNameLookupStatePath, now = Date.now, read, save = writeCache, log = console.log } = {}) =>
  async (name) => {
    const key = norm(name)
    if (!key) return null
    const cache = cachePath ? readCache(cachePath, read) : {}
    const hit = cache[key]
    if (hit && now() - Date.parse(hit.at || 0) < (hit.openId ? NAME_HIT_TTL_MS : NAME_MISS_TTL_MS)) return hit.openId || null
    let users
    try {
      const result = await run(['contact', '+search-user', '--query', String(name).trim(), '--format', 'json'])
      if (result?.code !== 0) throw new Error(String(result?.stderr || result?.stdout || `exit ${result?.code}`).replace(/\s+/g, ' ').slice(0, 120))
      const data = JSON.parse(result.stdout || '{}')?.data || {}
      users = data.users || data.items || []
    } catch (error) {
      log(`[lark-gateway] 查名字「${name}」没查成（这次不 @ 他，不记账）：${String(error?.message || error).slice(0, 120)}`)
      return null
    }
    const openId = pickUserByName(users, name)
    if (!openId) log(`[lark-gateway] 查名字「${name}」认不准（${users.length} 条结果），不 @`)
    if (cachePath) {
      try {
        save(cachePath, { ...cache, [key]: { openId, at: new Date(now()).toISOString() } })
      } catch { /* 记不了账下次再查，不影响这次 */ }
    }
    return openId
  }

// 单测进程里（node --test 设 NODE_TEST_CONTEXT）没注入就不查：测试绝不碰真实通讯录。
export const defaultNameLookup = () => (process.env.NODE_TEST_CONTEXT ? null : createNameLookup())
