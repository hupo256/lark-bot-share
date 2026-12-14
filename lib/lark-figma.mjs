/**
 * Figma 预取：Worker 在跑 AI 之前，用 figma-read 技能的 REST 脚本（~/.ai-rules/skills/figma-read/scripts/figma-spec.mjs，唯一一份）把任务引用的
 * 设计稿几何/标注确定性地落盘，供 AI 必读。纯函数（链接提取、哨兵解析）便于单测；prefetchFigmaSpec
 * 触发子进程。读设计稿这件事全环境（worker / 交互式）收敛到同一个脚本。
 */

import { spawnSync } from 'node:child_process'

import { splitTaskTextByOrigin } from './lark-doc.mjs'
import { FIGMA_SPEC_TOOL } from './lark-paths.mjs'

// 与 figma-read 技能共用、只有一份（aven 11-13 去掉了本仓 vendored 副本）。
const figmaSpecScript = FIGMA_SPEC_TOOL
// 收尾遇空白 / 方括号 / 圆括号 / 反斜杠 / 引号 / 尖括号即止，markdown 链接 [URL](URL) 不会被吞成一个地址。
const FIGMA_URL_RE = /https?:\/\/(?:www\.)?figma\.com\/(?:design|file|proto|board)\/[^\s()[\]\\"'`<>]+/gi
const FIGMA_URL_START_RE = /^https?:\/\/(?:www\.)?figma\.com\/(?:design|file|proto|board)\//i
const defaultPrefetchTimeoutMs = Number(process.env.LARK_FIGMA_PREFETCH_TIMEOUT_MS || 120000)

// 任务正文里去重后的 figma 设计稿链接。与 buildTaskPrompt 的引用判定同口径。纯函数。
// 两个链接中间没空格粘在一起（aven 11-20 PR-02698：APP 稿和 WEB 稿贴成「…-1https://www.figma.com/…」）在第二个 http(s):// 处拆开。
export const extractFigmaUrls = (text) => {
  const matches = String(text || '').match(FIGMA_URL_RE) || []
  return [...new Set(matches.flatMap((u) => u.trim().split(/(?=https?:\/\/)/)).filter((u) => FIGMA_URL_START_RE.test(u)))]
}

// Figma 拒绝的是 bot 自己的 token（过期 / 无效），不是设计稿没给权限（aven 11-20 PR-02698：Token expired 被当成没权限去 @ 了设计）。纯函数。
export const isFigmaTokenFailure = (reason) => /Token (?:has )?expired|Invalid token/i.test(String(reason || ''))

// 任务是否引用了 Figma 设计稿。纯函数。
export const taskReferencesFigma = (text) => extractFigmaUrls(text).length > 0

// 从 figma-spec.mjs 的 stdout 里取 `FIGMA_SPEC_WRITTEN: <dir>` 哨兵指向的落盘目录；无则 null。纯函数。
export const parseSpecWrittenDir = (stdout) => {
  const m = String(stdout || '').match(/^FIGMA_SPEC_WRITTEN:\s*(.+)$/m)
  return m ? m[1].trim() : null
}

// 预取任务正文引用的所有 Figma 设计稿到 outDir：逐链接 spawn figma-spec.mjs，解析哨兵拿落盘目录。
// FIGMA_API_KEY 走子进程 env 继承（未注入时脚本自身报错 → ok:false → 上层 fail-closed 转人工，绝不虚报）。
// 与 Lark 文档同口径（10-23）：主消息（本条 / 被引用 / 负责人指示）里的设计稿读不到才 ok:false；上下文（之前的群消息、
// 话题其它回复）里的读不到记 skipped，不拦。返回 { referencesFigma, urls, specs:[{url,dir}], skipped:[{url,reason}], failures:[{url,reason}], ok, error }。
export const prefetchFigmaSpec = ({ text, outDir, timeoutMs = defaultPrefetchTimeoutMs } = {}) => {
  const urls = extractFigmaUrls(text)
  if (!urls.length) return { referencesFigma: false, tokenExpired: false, urls: [], specs: [], skipped: [], failures: [], ok: false, error: null }
  const primaryUrls = new Set(extractFigmaUrls(splitTaskTextByOrigin(text).primary))

  const specs = []
  const failures = []
  const skipped = []
  for (const url of urls) {
    const run = spawnSync('node', [figmaSpecScript, url, '--out', outDir], {
      encoding: 'utf8',
      timeout: timeoutMs,
      env: process.env,
    })
    const dir = run.status === 0 ? parseSpecWrittenDir(run.stdout) : null
    if (dir) {
      specs.push({ url, dir })
    } else {
      const reason = run.error
        ? run.error.message
        : (run.stderr || run.stdout || `figma-spec exit ${run.status}`).trim().split('\n').slice(-1)[0]
      ;(primaryUrls.has(url) ? failures : skipped).push({ url, reason: String(reason).slice(0, 160) })
    }
  }
  const ok = failures.length === 0
  return {
    referencesFigma: true,
    tokenExpired: [...failures, ...skipped].some((item) => isFigmaTokenFailure(item.reason)),
    urls,
    specs,
    skipped,
    failures,
    ok,
    error: ok ? null : `Figma 设计稿读取失败：${failures.map((item) => `${item.url} → ${item.reason}`).join('；')}`,
  }
}
