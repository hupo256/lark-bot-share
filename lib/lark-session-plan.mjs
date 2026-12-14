/**
 * 会话定下的方案，bot 开工时看得到（aven 12-04 PR-02838：会话定了「判定收成单一 useHidePositions() hook」，只在对话里，
 * bot 新起的任务按话题自己理解写偏了；会话手写了 ~/.prd-cache/PR-02838/feedback/2026-12-04-hide-positions-scope.md 才补上）。
 *
 * 惯例（PTC SKILL「记来源原话到 feedback/」）：方案落 <PRD 缓存>/<需求号>/feedback/<日期>-<slug>.md，再在档案「定过的事」记一条（source 指向这份 md），
 * INDEX.md 由档案账生成（共用库 appendArchiveDelta 是唯一写入点，INDEX 不手改）。两边 bot 都读：
 *   · 读：recentFeedback 列 feedback/ 下最近 14 天改过的 5 份（新的在前，带标题行），随需求档案目录一起进执行器提示（lib/lark-archive readArchiveIndex →
 *     lib/lark-worker-prompts buildArchiveIndexBlock）；INDEX.md 里「定过的事」照旧整页带着。
 *   · 写：会话一条命令 scripts/lark-plan.mjs（recordSessionPlan）：写 md + 记一条定过的事（刷新 INDEX.md），不另造写档案的路。
 */
import { existsSync, mkdirSync, openSync, readSync, closeSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { isProjectId } from './lark-project-id.mjs'

export const FEEDBACK_DIR = 'feedback'
export const FEEDBACK_LIMIT = 5
export const FEEDBACK_MAX_AGE_DAYS = 14
const DAY = 86_400_000
const text = (value) => String(value ?? '').trim()

export const feedbackDirOf = ({ cacheRoot, id }) => join(cacheRoot, id, FEEDBACK_DIR)

// 文件开头那段里的标题：第一行 # 标题，没有就第一行非空字（纯函数）。
export const titleOfHead = (head) => {
  const lines = String(head || '').split('\n').map((line) => line.trim()).filter(Boolean)
  const line = lines.find((l) => l.startsWith('#')) || lines[0] || ''
  return line.replace(/^#+\s*/, '').slice(0, 80)
}

const readHead = (path, bytes = 2048) => {
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(bytes)
    const n = readSync(fd, buffer, 0, bytes, 0)
    return buffer.subarray(0, n).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/** feedback/ 下最近改过的几份（新的在前）：[{ file, path, mtimeMs, title }]；不是需求号 / 没目录 / 读不到给 []。deps 可注入（单测）。 */
export const recentFeedback = ({ cacheRoot, id, now = Date.now(), limit = FEEDBACK_LIMIT, maxAgeDays = FEEDBACK_MAX_AGE_DAYS, deps = {} }) => {
  if (!cacheRoot || !isProjectId(String(id || ''))) return []
  const dir = feedbackDirOf({ cacheRoot, id })
  try {
    const files = (deps.readdir || readdirSync)(dir).filter((name) => name.endsWith('.md') && !name.startsWith('.'))
    return files
      .map((file) => ({ file, path: join(dir, file), mtimeMs: (deps.stat || statSync)(join(dir, file)).mtimeMs }))
      .filter((item) => now - item.mtimeMs <= maxAgeDays * DAY)
      .sort((a, b) => b.mtimeMs - a.mtimeMs || (a.file < b.file ? 1 : -1))
      .slice(0, limit)
      .map((item) => ({ ...item, title: titleOfHead((deps.head || readHead)(item.path)) }))
  } catch {
    return []
  }
}

const mmddhhmm = (ms) => {
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 进执行器提示的那块（纯函数；没有返回 ''）。驾驶的那半句跟着数据走：没有会话方案就不占提示。 */
export const renderFeedbackBlock = (feedback = [], { dir = '' } = {}) => {
  if (!feedback.length) return ''
  return [
    `会话定下的方案（${dir || 'feedback/'}，负责人在会话里拍板的做法，新的在前）：动手前先读跟本单有关的那几份全文；和你从话题里读出的做法对不上以它为准（本单原话明说推翻的除外），拿不准就停下问。`,
    ...feedback.map((item) => `- ${item.file}（${mmddhhmm(item.mtimeMs)} 改）${item.title}`),
  ].join('\n')
}

// ── 写（scripts/lark-plan.mjs）──────────────────────────────────────────────

// slug：标题里的字母数字，连字符相连；标题全是中文就用时分（纯函数）。
export const planSlugOf = ({ slug = null, title = '', now = Date.now() }) => {
  const given = text(slug).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  if (given) return given
  const fromTitle = text(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  if (fromTitle.replace(/-/g, '').length >= 3) return fromTitle
  const d = new Date(now)
  return `plan-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`
}

const ymd = (ms) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
export const feedbackFileName = ({ now = Date.now(), slug }) => `${ymd(now)}-${slug}.md`

// md 正文：没有 # 标题就补上标题行；末尾记谁定的（纯函数）。
export const planMarkdownOf = ({ title, body, sessionId = null, now = Date.now() }) => {
  const trimmed = text(body)
  const head = trimmed.startsWith('#') ? '' : `# ${text(title)}\n\n`
  return `${head}${trimmed}\n\n（${sessionId ? `会话 ${sessionId} ` : '会话'}定，${ymd(now)} ${mmddhhmm(now).slice(6)}）\n`
}

// 「定过的事」那一条（纯函数）：key = plan-<日期>-<slug>，source 第一条指向 md，别的来源（msg:om_… 等）跟在后面。
export const planDecisionOf = ({ path, summary, slug, sessionId = null, sources = [], supersedes = null, now = Date.now() }) => ({
  key: `plan-${ymd(now).replace(/-/g, '')}-${slug}`,
  text: text(summary),
  by: sessionId ? `会话 ${sessionId}` : '会话',
  source: [`file:${path}`, ...sources.map(text).filter(Boolean)],
  at: new Date(now).toISOString(),
  ...(text(supersedes) ? { supersedes: text(supersedes) } : {}),
})

/**
 * 写一份会话方案：md 落 feedback/，再经共用库唯一写入点记一条定过的事（刷新 INDEX.md）。
 * 已有同名文件且内容不同不覆盖（force 才覆盖）；内容一样照记（档案那边同一条重复记会跳过）。
 * 返回 { ok, path, key, added, indexPath } / { ok: false, error }。lib = 共用库 prd-archive（单测可注入）。
 */
export const recordSessionPlan = ({ cacheRoot, id, title, body, summary, slug = null, sessionId = null, sources = [], supersedes = null, force = false, now = Date.now(), lib }) => {
  if (!isProjectId(String(id || ''))) return { ok: false, error: `--project 要是需求号（PR-xxxxx），收到 ${id || '(空)'}` }
  if (!text(title)) return { ok: false, error: '--title 要写方案标题' }
  if (!text(body)) return { ok: false, error: '方案正文是空的（--file / --text）' }
  if (!text(summary)) return { ok: false, error: '--summary 要写一句方案摘要（进 INDEX.md「定过的事」，bot 开工必看）' }
  if (!existsSync(join(cacheRoot, id))) return { ok: false, error: `${join(cacheRoot, id)} 不存在：这个需求还没有 PRD 缓存目录` }
  if (!lib?.appendArchiveDelta) return { ok: false, error: '共用库 prd-archive 读不到，没写' }
  const planSlug = planSlugOf({ slug, title, now })
  const name = feedbackFileName({ now, slug: planSlug })
  const dir = feedbackDirOf({ cacheRoot, id })
  const path = join(dir, name)
  const content = planMarkdownOf({ title, body, sessionId, now })
  if (existsSync(path) && !force && readFileSync(path, 'utf8') !== content) return { ok: false, error: `${path} 已有、内容不同：换个 --slug，或确认要覆盖加 --force` }
  const decision = planDecisionOf({ path, summary, slug: planSlug, sessionId, sources, supersedes, now })
  // 先过一遍档案的单条校验再落 md：缺字段、像带了密码这类拒收的什么都不写（key 重复 / supersedes 不对要读账才知道，由 appendArchiveDelta 报）
  const problems = lib.validateEntry ? lib.validateEntry({ book: 'decisions', entry: decision }) : []
  if (problems.length) return { ok: false, error: `没写：${problems.join('；')}` }
  mkdirSync(dir, { recursive: true })
  writeFileSync(path, content)
  const out = lib.appendArchiveDelta({ cacheRoot, id, delta: { decisions: [decision] } })
  if (!out?.ok) return { ok: false, path, error: `md 已写，定过的事没记上：${(out?.errors || []).map((e) => `${e.key || ''} ${(e.problems || []).join('；')}`).join(' / ') || '原因不明'}` }
  return { ok: true, path, key: decision.key, added: out.added?.decisions || 0, indexPath: out.indexPath || null }
}
