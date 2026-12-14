/**
 * YApi 接口文档预取（aven 11-11「给你 YApi 文档，能读到并开始对接吗」）：任务正文引用 YApi 接口链接时，
 * Worker 在跑 AI 前用 prd-to-commit 的 scripts/yapi.mjs 把接口契约（方法 / 路径 / 参数 / 返回字段 / 枚举）落成 markdown，
 * 提示里要求先读、以它为契约。账号与 cookie 只在 Worker 进程这一步用（accounts.json 的 yapi 段），AI 子进程碰不到，
 * 也不用给出网核对放行 YApi 主机。口径同 Figma / Lark 文档（lark-task-prefetch）：主消息里的读不到实施任务停下，
 * 上下文里的、只读任务的读不到记 skipped。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { splitTaskTextByOrigin } from './lark-doc.mjs'
import { P2C_YAPI_LIB, P2C_YAPI_TOOL, importShared, p2cAccountsPath, prdCacheRoot } from './lark-paths.mjs'

const defaultPrefetchTimeoutMs = Number(process.env.LARK_YAPI_PREFETCH_TIMEOUT_MS || 90_000)

// YApi 链接口径（/project/<项目>/interface/api[/<接口 ID> | /cat_<分类 ID>]）只在 PTC lib/yapi.mjs 一份，直接用它的。
export const { extractYapiUrls, YAPI_URL_RE } = await importShared(P2C_YAPI_LIB)

// 只写了接口号没给链接（aven 11-19 PR-02374：oakley 发截图「7117 有更新」，bot 正文写着「YApi 7117」却没预取，AI 自己 curl 被出网核对拦了，
// 回群说「访问 YApi 被出网策略拦了」）：「YApi 7117」「yapi 接口 7135」「YApi#7117」这类按接口号补成链接一起预取。
// 项目号从 ~/.prd-cache 里之前落过的 yapi-<项目>-<接口>.md 找；找不到用 0（单个接口按 ID 读，项目号只影响项目名和文件名）。
// 链接主机取 accounts.json 的 yapi.base（凭证只发给它）；没配就不补。补出来的读不到只记 skipped、不拦（「YApi 403 项目」这类误认不能卡住任务）。
const YAPI_ID_RE = /yapi[^\S\n]*(?:接口[^\S\n]*)?(?:id[^\S\n]*)?[:：#]?[^\S\n]*(\d{3,6})(?![\d.])(?![^\S\n]*项目)/gi
export const extractYapiIds = (text) => [...new Set([...String(text || '').matchAll(YAPI_ID_RE)].map((m) => m[1]))]

const readYapiBase = (path = p2cAccountsPath) => {
  try {
    return existsSync(path) ? String(JSON.parse(readFileSync(path, 'utf8'))?.yapi?.base || '').replace(/\/+$/, '') || null : null
  } catch {
    return null
  }
}

// ~/.prd-cache/<需求>/**/yapi-<项目>-<接口>.md（最多往下 3 层）→ { 接口号: 项目号 }。
export const knownYapiProjects = ({ root = prdCacheRoot, depth = 3 } = {}) => {
  const map = {}
  const walk = (dir, left) => {
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const hit = entry.isFile() && entry.name.match(/^yapi-(\d+)-(\d+)\.md$/)
      if (hit) map[hit[2]] = hit[1]
      else if (entry.isDirectory() && left > 0 && !entry.name.startsWith('.') && entry.name !== 'node_modules') walk(join(dir, entry.name), left - 1)
    }
  }
  walk(root, depth)
  return map
}

// 正文里的接口号 → 链接（已经有同一接口链接的不重复补）。
export const yapiUrlsFromIds = ({ text, base = readYapiBase(), projects = null } = {}) => {
  const ids = extractYapiIds(text)
  if (!ids.length || !base) return []
  const linked = new Set(extractYapiUrls(text).map((url) => url.match(/\/interface\/api\/(\d+)/)?.[1]).filter(Boolean))
  const fresh = ids.filter((id) => !linked.has(id))
  if (!fresh.length) return []
  const known = projects || knownYapiProjects()
  return fresh.map((id) => `${base}/project/${known[id] || 0}/interface/api/${id}`)
}

export const taskReferencesYapi = (text) => extractYapiUrls(text).length > 0 || extractYapiIds(text).length > 0

// 脚本输出：成功 `YAPI_WRITTEN: <路径>（N 个接口）`，失败 stderr `YAPI_FAILED: <链接> → <原因>`。纯函数。
export const parseYapiRun = ({ stdout = '', stderr = '' } = {}) => ({
  path: String(stdout).match(/^YAPI_WRITTEN:\s*(.+?)(?:（\d+ 个接口）)?\s*$/m)?.[1] || null,
  reason: String(stderr).match(/^YAPI_FAILED:\s*.*? → (.+)$/m)?.[1] || null,
})

// YApi 账号没开这个项目的权限（接口返回 406 没有权限）：不管链接在主消息还是话题回复里都算 failures、实施任务停下报给负责人去开权限——
// 接口文档就是对接的契约，后端常在话题里贴，当「上下文没读到」照常跑只会靠猜（aven 11-16 PR-02418：Toby.c 话题里给的 3103/6307 读不到，bot 没报、照常开工）。
export const isYapiPermissionDenied = (reason) => /没有权限|无权限|\b406\b/.test(String(reason || ''))
const yapiProjectId = (url) => String(url).match(/\/project\/(\d+)\//)?.[1] || null

// App 原生接口所在的 YApi 项目（Leon 11-18：「app http://…/project/61/…」）。acme-web 只做 Web 与后台，App 的接口直接略过：
// 不读、不算读不到、不因没权限停单，也不进任何回执（aven 11-19 PR-02766：「对于 app 的东西，原则上直接略过……之后不要再出现了」；
// 11-18 bot 读不到 7258 整单停下就是它）。只写接口号、能按已知项目补成项目 61 链接的同样略过。
export const APP_YAPI_PROJECTS = new Set(['61'])
export const isAppYapiUrl = (url) => APP_YAPI_PROJECTS.has(yapiProjectId(url))

// 逐链接跑脚本（cookie 有缓存，多个链接只登录一次）；正文只写了接口号的按 yapiUrlsFromIds 补成链接一起读。返回 { referencesYapi, urls, docs:[{url,path}], skipped, failures, denied:[{url,reason,projectId}], ok, error }。
export const prefetchYapiDocs = ({ text, outDir, timeoutMs = defaultPrefetchTimeoutMs, tool = P2C_YAPI_TOOL, spawn = spawnSync, idUrls = yapiUrlsFromIds } = {}) => {
  const fromIds = new Set(idUrls({ text }))
  const urls = [...extractYapiUrls(text), ...fromIds].filter((url) => !isAppYapiUrl(url))
  if (!urls.length) return { referencesYapi: false, urls: [], docs: [], skipped: [], failures: [], denied: [], ok: false, error: null }
  const primaryUrls = new Set(extractYapiUrls(splitTaskTextByOrigin(text).primary))
  const docs = []
  const skipped = []
  const failures = []
  const denied = []
  for (const url of urls) {
    const run = spawn('node', [tool, url, '--out', join(outDir, 'yapi')], { encoding: 'utf8', timeout: timeoutMs, env: process.env })
    const { path, reason } = parseYapiRun(run)
    if (run.status === 0 && path) {
      docs.push({ url, path })
      continue
    }
    const why = run.error?.code === 'ETIMEDOUT' ? `${Math.round(timeoutMs / 1000)} 秒没读完` : reason || run.error?.message || String(run.stderr || run.stdout || `yapi.mjs exit ${run.status}`).trim().split('\n').slice(-1)[0]
    const item = { url, reason: String(why).slice(0, 160) }
    if (isYapiPermissionDenied(why)) denied.push({ ...item, projectId: yapiProjectId(url) })
    ;(!fromIds.has(url) && (primaryUrls.has(url) || isYapiPermissionDenied(why)) ? failures : skipped).push(item)
  }
  const ok = failures.length === 0
  return { referencesYapi: true, urls, docs, skipped, failures, denied, ok, error: ok ? null : `YApi 接口文档读取失败：${failures.map((item) => `${item.url} → ${item.reason}`).join('；')}` }
}
