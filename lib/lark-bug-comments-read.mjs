/**
 * 读 bug 表的记录评论（aven 11-25：「评论、备注中有信息显示其他端先改完了」要能看到评论）。
 * 飞书只能按整张表列评论（按时间正序、一页 ≤100 条，11-25 实测 36 页 3450 条、全扫 93 秒），不能按记录查。
 * 所以做增量缓存 runtime/lark-bug-comments.json：记下最后一页的翻页令牌，下次从那一页接着往后拉，按 reply_id 去重、按记录归档。
 * 令牌失效（报错）就从头扫一遍。已知缺口：老评论下面新加的回复不在后面的页里，增量扫不到（等下次全扫）。
 * best-effort：读不到返回 { ok:false }，调用方当作「没有评论证据」。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { runLarkCli } from './lark-cli.mjs'
import { larkRuntimeDir } from './lark-paths.mjs'
import { writeFileAtomic } from './lark-fs.mjs'

export const bugCommentsPath = () => join(process.env.LARK_RUNTIME_DIR || larkRuntimeDir, 'lark-bug-comments.json')
const MAX_PAGES = 80
// 缓存口径一改就加一，旧缓存当没有、从头扫（v2：记评论带的图 images、@ 了谁 mentions；v3：正文里 @ 记 open_id；v4：记所在评论楼 comment，回话用，aven 11-26）
export const COMMENTS_CACHE_VERSION = 4
const TEXT_MAX = 500

// 纯函数：一条回复的正文（文字 + @ 的人记成 @open_id，展示时再换名字，lib/lark-bug-comments-context）。
export const replyText = (reply) => (reply?.content?.elements || [])
  .map((el) => el?.text_run?.text || (el?.person ? `@${el.person.user_id || ''}` : '') || el?.docs_link?.url || '')
  .join('')
  .trim()

// 纯函数：一页评论按记录归档进 byRecord（按 reply_id 去重）。返回新增条数。
export const absorbCommentPage = ({ byRecord, seen, items = [] }) => {
  let added = 0
  for (const item of items) {
    for (const reply of item?.reply_list?.replies || []) {
      const record = reply?.extra?.notify_extra?.record
      if (!record || !reply.reply_id || seen.has(reply.reply_id)) continue
      seen.add(reply.reply_id)
      const images = (reply.extra?.image_list || []).filter((token) => typeof token === 'string' && token)
      // @ 了谁（认「评论 @ bot」用，lib/lark-bug-mention）
      const mentions = [...new Set((reply.content?.elements || []).map((el) => el?.person?.user_id).filter(Boolean))]
      ;(byRecord[record] ||= []).push({ id: reply.reply_id, comment: item.comment_id || null, user: reply.user_id || '', at: Number(reply.create_time) || 0, text: replyText(reply).slice(0, TEXT_MAX), ...(images.length ? { images } : {}), ...(mentions.length ? { mentions } : {}) })
      added += 1
    }
  }
  return added
}

const readState = (path) => {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
  } catch {
    return null
  }
}

const listPage = async ({ bug, token, run }) => {
  const args = ['drive', '+list-comments', '--type', 'bitable', '--token', bug.appToken, '--page-size', '100', '--solved-status', 'all', '--format', 'json']
  if (token) args.push('--page-token', token)
  const result = await run(args)
  if (result.code !== 0) return { ok: false, reason: String(result.stderr || result.stdout || '').slice(0, 160) }
  try {
    const data = JSON.parse(result.stdout).data || {}
    return { ok: true, items: data.items || [], hasMore: Boolean(data.has_more), next: data.page_token || null }
  } catch (error) {
    return { ok: false, reason: `解析评论失败：${String(error?.message || error).slice(0, 80)}` }
  }
}

// 同一进程里并发调用合成一次扫描。
let inflight = null

/** 增量扫一遍评论，返回 { ok, byRecord }。deps：run、path 可注入（单测）。 */
export const scanBugComments = ({ config = {}, run = runLarkCli, path = bugCommentsPath() } = {}) => {
  inflight ||= (async () => {
    const bug = config.bugTable || {}
    if (!bug.appToken) return { ok: false, reason: 'bug 表没配齐', byRecord: {} }
    const state = readState(path)
    const fresh = !state || state.appToken !== bug.appToken || state.version !== COMMENTS_CACHE_VERSION
    const byRecord = fresh ? {} : state.byRecord || {}
    const seen = new Set(Object.values(byRecord).flat().map((c) => c.id))
    let token = fresh ? null : state.lastToken || null
    let lastToken = token
    let restarted = false
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const got = await listPage({ bug, token, run })
      if (!got.ok) {
        if (token && !restarted) { restarted = true; token = null; lastToken = null; continue } // 令牌失效：从头扫
        return { ok: false, reason: got.reason, byRecord }
      }
      absorbCommentPage({ byRecord, seen, items: got.items })
      lastToken = token
      if (!got.hasMore || !got.next) break
      token = got.next
    }
    try {
      writeFileAtomic(path, JSON.stringify({ version: COMMENTS_CACHE_VERSION, appToken: bug.appToken, lastToken, at: new Date().toISOString(), byRecord }))
    } catch (error) {
      console.warn(`[lark-gateway] 评论缓存没写上（不阻塞）：${String(error?.message || error).slice(0, 80)}`)
    }
    return { ok: true, byRecord }
  })().finally(() => { inflight = null })
  return inflight
}

/** 一条记录的评论（按时间正序）→ { ok, comments: [{ id, user, at, text, images? }] }。 */
export const readRecordComments = async ({ config = {}, recordId, run, path }) => {
  const scanned = await scanBugComments({ config, ...(run ? { run } : {}), ...(path ? { path } : {}) })
  return { ok: scanned.ok, reason: scanned.reason || null, comments: [...(scanned.byRecord?.[recordId] || [])].sort((a, b) => a.at - b.at) }
}
