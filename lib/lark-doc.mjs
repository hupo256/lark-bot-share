/**
 * Lark 文档预取：Worker 在跑 AI 之前，把任务正文引用的 Lark 文档（PRD / Wiki）用 lark-cli 抓成本地
 * markdown 落盘，供 AI 必读。跑 AI 的 worktree 沙箱没有 lark-cli 凭证读不到，宿主机（Worker）有 user
 * 凭证读得到——这段把差距补上，与 Figma 预取（lark-figma.mjs）完全同构。
 *
 * 纯函数（链接提取、类型判定、文件名）便于单测；prefetchLarkDocs 触发子进程 + 落盘。抓取只走
 * validateSource 的只读安全闸（+fetch/+read/+search，禁写），凭证是 --as user、只能读该用户可访问的文档。
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { larkCliEnv, larkCliErrorText, stripLarkCliNotice } from './lark-cli-output.mjs'
import { extractLarkDocUrls, isBitableUrl, isCompleteLarkDocUrl, splitTaskTextByOrigin } from './lark-doc-url.mjs'
import { validateSource } from './vendor/lark-command.mjs'
import { parseLarkDocumentPayload } from './vendor/lark-prd-drift.mjs'

// 链接提取挪到 lark-doc-url.mjs（纯函数，网关闭包也能用；这里有 spawnSync，网关不能 import），这里转出去保持原调用方不变。
export { extractLarkDocUrls, isBitableUrl, isCompleteLarkDocUrl, splitTaskTextByOrigin }

const defaultPrefetchTimeoutMs = Number(process.env.LARK_DOC_PREFETCH_TIMEOUT_MS || 120000)

// 任务是否引用了 Lark 文档。纯函数。
export const taskReferencesLarkDocs = (text) => extractLarkDocUrls(text).length > 0

// 链接类型判定（与 project-scaffold::sourceTypeFromPrd 同口径）：/wiki/ → wiki，其余（docx/docs/doc）→ doc。
// validateSource 内部会把 wiki/doc 都归一到 docs 服务的 +fetch，此处只需给出它接受的 type。纯函数。
export const sourceTypeFromLarkUrl = (url) => (/\/wiki\//i.test(String(url || '')) ? 'wiki' : 'doc')

// 从链接末段 token 生成安全落盘文件名（lark-doc-<token>.md）。非法字符替换为下划线，防路径穿越。纯函数。
export const larkDocSlug = (url) => {
  const token = String(url || '').split(/[?#]/)[0].split('/').filter(Boolean).pop() || 'doc'
  return `lark-doc-${token.replace(/[^\w.-]/g, '_')}.md`
}

// 只读 / 单趟（代答、实测）：规则路由只看负责人本条与 summary，不把「之前的消息」里 API/卡片文档当信号（否则 cursor 提示膨胀、简单 git 问也要跑很久）。
export const taskTextForRuleRouting = (task, { lean = false } = {}) => {
  const raw = String(task?.text ?? '')
  if (!lean) return raw
  const summary = String(task?.summary ?? '').trim()
  if (summary) return summary
  const { primary } = splitTaskTextByOrigin(raw)
  const trimmed = primary.trim()
  return trimmed || raw
}

// 抓取失败的原因：结构化 error 优先（lark-cli 1.0.98 把失败信封多行打在 stderr，原来取最后一行只拿到一个「}」）；
// 没有信封再取剥掉升级提示后的最后一行（lib/lark-cli-output，11-14）。纯函数。
export const docFetchFailure = (run) =>
  larkCliErrorText(run) || (stripLarkCliNotice(run.stderr).trim() || String(run.stdout || '').trim() || `lark-cli exit ${run.status}`).split('\n').slice(-1)[0]

// 预取任务正文引用的 Lark 文档到 outDir：逐链接走 validateSource 的只读闸构造命令、spawn lark-cli、
// 解析 JSON envelope 拿 markdown 正文落盘。主消息里的链接读不到 → ok:false，上层 fail-closed 转负责人（绝不让 AI
// 缺 PRD 硬做）；上下文里的读不到、或残缺的半截链接只记进 skipped，照常跑，提示里告诉 AI 哪些没读到。
// 返回 { referencesLarkDocs, urls, docs:[{url,path}], skipped:[{url,reason}], ok, error }。
export const prefetchLarkDocs = ({ text, outDir, timeoutMs = defaultPrefetchTimeoutMs } = {}) => {
  const urls = extractLarkDocUrls(text)
  if (!urls.length) return { referencesLarkDocs: false, urls: [], docs: [], skipped: [], failures: [], ok: false, error: null }
  const primaryUrls = new Set(extractLarkDocUrls(splitTaskTextByOrigin(text).primary))

  mkdirSync(outDir, { recursive: true })
  const docs = []
  const failures = []
  const skipped = []
  for (const url of urls) {
    // 嵌在 wiki 里的多维表格（bug 表链接 wiki/…?table=…&view=…）不是文档，按文档读必失败；bug 内容已在任务正文里，跳过不拦（10-22 Bug-4927）。
    if (isBitableUrl(url)) {
      skipped.push({ url, reason: '多维表格，不是文档' })
      continue
    }
    if (!isCompleteLarkDocUrl(url)) {
      ;(primaryUrls.has(url) ? failures : skipped).push({ url, reason: '链接不完整（被截断）' })
      continue
    }
    try {
      const command = validateSource({ type: sourceTypeFromLarkUrl(url), url })
      if (!command) throw new Error('未构造出远程抓取命令（疑似被判为本地 markdown）')
      const run = spawnSync(command[0], command.slice(1), { encoding: 'utf8', timeout: timeoutMs, env: larkCliEnv() })
      if (run.error) throw run.error
      if (run.status !== 0) throw new Error(docFetchFailure(run))
      const { content } = parseLarkDocumentPayload(run.stdout)
      const path = join(outDir, larkDocSlug(url))
      writeFileSync(path, content)
      docs.push({ url, path })
    } catch (error) {
      ;(primaryUrls.has(url) ? failures : skipped).push({ url, reason: String(error.message || error).slice(0, 160) })
    }
  }
  const ok = failures.length === 0
  return {
    referencesLarkDocs: true,
    urls,
    docs,
    skipped,
    failures,
    ok,
    error: ok ? null : `Lark 文档读取失败：${failures.map((item) => `${item.url} → ${item.reason}`).join('；')}`,
  }
}
