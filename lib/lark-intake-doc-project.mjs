/**
 * 被引用文档标题里的需求号（11-30 PR-02875）：Lena 发的插队需求转到 aven 私信，正文里只有 PRD 链接，群名是「12.04发版 [PR-02838]… [PR-02698]…」，
 * 入口定不出需求号（私信没群名、群名里两个），bot 用了群名里的号、对接档和审计都挂不对。PRD 标题「【PR-02875】…」就是这条要做的需求，
 * 是比群名更直接的结构来源：本条 / 被引用消息里链到的 Lark 文档，标题里恰好一个需求号。
 *
 * 只在入口没定出需求号（task.project 为空）时补；入口定出的（正文恰好一个 / 群绑定 / 群名恰好一个）不改。
 * 标题从 lark-cli docs +fetch 的正文头 `<title>` 取（同 lib/lark-doc 的预取命令，只读闸 validateSource），和分类并行跑、不加等待；
 * 读不到 / 超时 / 好几个号都当没有，不挡分类。只认需求号这种固定格式（lib/lark-project-id），不解释人话（四条不变式第 1 条）。
 *
 * 11-30 起也是「这单走不走 PTC」的依据（aven 11-30 拍板，纯结构，lib/lark-work-context isPtcTask）：
 *   · 一份文档的需求号：标题里的；标题里没有，看正文开头那段（前言 / 背景，取正文前 DOC_HEAD_CHARS 个字）里的。几份文档合起来恰好一个才算；
 *   · 入口定出了需求号也照读（不补 project，只交出文档的号，网关记在 task.docProject），和 task.project 对不上的由 isPtcTask 判不走 PTC。
 */

import { execFile } from 'node:child_process'

import { larkCliEnv } from './lark-cli-output.mjs'
import { primaryDocUrlsOf } from './lark-doc-url.mjs'
import { sourceTypeFromLarkUrl } from './lark-doc.mjs'
import { isProjectId, matchProjectIds } from './lark-project-id.mjs'
import { validateSource } from './vendor/lark-command.mjs'

export const DOC_TITLE_PROBE_TIMEOUT_MS = 15_000
// 本条 / 被引用消息里链到的、能读的 Lark 文档链接（最多 3 个）挪到 lib/lark-doc-url（网关闭包也要用），这里转出、旧引用不变。
export { primaryDocUrlsOf }

// docs +fetch 的 markdown 正文头一行 `<title>…</title>`。纯函数。
export const docTitleOf = (content) => {
  const match = String(content || '').match(/<title>([^<]*)<\/title>/i)
  return match ? match[1].trim() : ''
}

// 正文开头那段（前言 / 背景）：去掉 <title> 行后的前 DOC_HEAD_CHARS 个字。纯函数。
export const DOC_HEAD_CHARS = 1000
export const docHeadOf = (content) => String(content || '').replace(/<title>[^<]*<\/title>/i, '').trim().slice(0, DOC_HEAD_CHARS)

// 一份文档的需求号：标题里的，标题没有看开头那段。docs 每项 { title, head } 或只有标题的字符串（旧调用）。
// 几份文档合起来恰好一个才算（两份文档各一个不同的号 = 定不出）。纯函数。
const idsOfDoc = (doc) => {
  const { title = '', head = '' } = typeof doc === 'string' ? { title: doc } : doc || {}
  const fromTitle = matchProjectIds(title)
  return fromTitle.length ? fromTitle : matchProjectIds(head)
}
export const docProjectOf = (docs = []) => {
  const ids = [...new Set(docs.flatMap(idsOfDoc))]
  return ids.length === 1 && isProjectId(ids[0]) ? ids[0] : null
}

const EMPTY_DOC = Object.freeze({ title: '', head: '' })
const fetchDoc = (url, { timeoutMs }) => new Promise((resolve) => {
  let command
  try {
    command = validateSource({ type: sourceTypeFromLarkUrl(url), url })
  } catch {
    resolve(EMPTY_DOC)
    return
  }
  execFile(command[0], command.slice(1), { encoding: 'utf8', timeout: timeoutMs, env: larkCliEnv(), maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
    if (error) return resolve(EMPTY_DOC)
    try {
      const content = JSON.parse(stdout)?.data?.document?.content
      resolve({ title: docTitleOf(content), head: docHeadOf(content) })
    } catch {
      resolve(EMPTY_DOC)
    }
  })
})
// fetch 返回 { title, head }，或只有标题的字符串（单测）。
const docOf = (value) => (typeof value === 'string' ? { title: value.trim(), head: '' } : { title: String(value?.title || '').trim(), head: String(value?.head || '') })

/**
 * 返回 { project, titles }，或 null（没有能读的文档链接）。project = 文档定出的唯一需求号（标题，标题没有看开头那段），定不出 null；
 * 入口定出了需求号也照读（网关只在 task.project 为空时拿它补，另记 task.docProject 给 isPtcTask）。
 * fetch 可注入（单测）；node --test 下默认不真去读（同 lib/lark-project-candidates 的名录）。永不抛。
 */
const defaultFetch = (url, opts) => (process.env.NODE_TEST_CONTEXT ? EMPTY_DOC : fetchDoc(url, opts))
export const probeDocProject = async ({ task, fetch = defaultFetch, timeoutMs = DOC_TITLE_PROBE_TIMEOUT_MS } = {}) => {
  if (!task) return null
  const urls = primaryDocUrlsOf(task.text)
  if (!urls.length) return null
  const docs = await Promise.all(urls.map(async (url) => docOf(await Promise.resolve(fetch(url, { timeoutMs })).catch(() => EMPTY_DOC))))
  return { project: docProjectOf(docs), titles: docs.map((doc) => doc.title).filter(Boolean) }
}
