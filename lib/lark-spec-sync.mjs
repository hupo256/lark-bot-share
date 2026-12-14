/**
 * 改码后同步历史用例（aven 12-08 PR-02418：c4516a4 按 YApi 把理财持有数 / 链上挂单数挪到独立接口、3 个一键写接口换了路径和入参，
 * 但 browser-specs/deployed-mock-reversal-add 还在往 get-user-info 塞旧字段、拦旧路径，发 test 后构建期间跑历史用例红了一条）。
 *
 * 做法（和规范闸同一个形状：先按结构扫，命中了才让 AI 定向改一趟）：
 *   · 扫这单的 diff（对开工时的 HEAD）：删掉的行里的接口路径段（`/write-off/redeem-finance` → redeem-finance）和带引号的驼峰字段名
 *     （"financePosCount"），加进来的行里没有、工作区其余代码里也不再以同样的引号 / 路径形式出现的，算「这次改掉的契约」；
 *   · 本需求 ~/.prd-cache/<需求号>/browser-specs/*.mjs 里还写着这些词的，就是可能断言旧契约的历史用例；
 *   · 有命中才起一趟 AI：逐个看，断言旧契约的照新代码改用例（只改契约相关的 mock / 拦截 / 断言），只是同名不相关的不动，不改业务代码。
 * 不跑用例、不拦提交：改得对不对由发版后构建期间跑历史用例（lib/lark-wave-regress）验。
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { execAiExecutor, resolveAiExecutor } from './lark-ai-executor.mjs'
import { prdCacheRoot } from './lark-paths.mjs'
import { gitAt } from './lark-worker-git.mjs'

// 这些文件里删掉的词不算契约（测试 / 文档 / 用例自己）
const NON_CONTRACT_FILE_RE = /(?:^|\/)__tests__\/|\.(?:test|spec)\.[cm]?[jt]sx?$|\.md$|(?:^|\/)docs\/|(?:^|\/)browser-specs\//
// 字符串里的接口路径：至少两段，取最后一段；段里带 - 或够长才算（太短的 list / get 到处都是）
const PATH_LITERAL_RE = /["'`](?:\/?[A-Za-z0-9_-]+)?(?:\/[A-Za-z0-9_-]+)+/g
// 带引号的驼峰标识（字段名）：小写开头、中间有大写、6 位以上
const QUOTED_FIELD_RE = /["'`]([a-z][a-z0-9]*[A-Z][A-Za-z0-9]{2,})["'`]/g
export const SPEC_SYNC_MAX_TOKENS = 30

const pathTokenOk = (seg) => seg.length >= 6 && (seg.includes('-') || /[A-Z_]/.test(seg))

/** 一行里的契约词：路径最后一段 + 带引号的驼峰字段名。 */
export const contractTokensOfLine = (line) => {
  const out = new Set()
  for (const match of String(line).matchAll(PATH_LITERAL_RE)) {
    const seg = match[0].split('/').pop()
    if (seg && pathTokenOk(seg)) out.add(seg)
  }
  for (const match of String(line).matchAll(QUOTED_FIELD_RE)) out.add(match[1])
  return out
}

/**
 * 纯函数：unified diff → 这次删掉的契约词（删的行里有、加的行里没有）。
 * 只看业务代码文件（NON_CONTRACT_FILE_RE 以外）；加的行在哪个文件都算「还在」。
 */
export const removedContractTokensOf = (diffText) => {
  const removed = new Set()
  const added = new Set()
  let file = null
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = line.replace(/^diff --git a\/\S+ b\//, '')
      continue
    }
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) for (const token of contractTokensOfLine(line.slice(1))) added.add(token)
    else if (line.startsWith('-') && file && !NON_CONTRACT_FILE_RE.test(file)) for (const token of contractTokensOfLine(line.slice(1))) removed.add(token)
  }
  return [...removed].filter((token) => !added.has(token))
}

// 词在文本里作为完整的词出现（前后不是字母数字 _ -）
const tokenRe = (token) => new RegExp(`(?:^|[^A-Za-z0-9_-])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^A-Za-z0-9_-])`)

/** 纯函数：specs [{ name, text }] 里哪些还写着这些词 → [{ name, tokens }]。 */
export const staleSpecHitsOf = ({ tokens = [], specs = [] }) => {
  if (!tokens.length) return []
  const res = tokens.map((token) => [token, tokenRe(token)])
  return specs
    .map(({ name, text }) => ({ name, tokens: res.filter(([, re]) => re.test(text || '')).map(([token]) => token) }))
    .filter((hit) => hit.tokens.length)
}

/** 工作区（已含这单的改动）里还以同样的引号 / 路径形式出现的词：没删干净，不算改掉的契约。git grep 只看业务代码。 */
export const stillUsedTokens = ({ cwd, tokens, git = gitAt }) => {
  if (!tokens.length) return new Set()
  const formsOf = (token) => [`"${token}"`, `'${token}'`, `\`${token}\``, `/${token}"`, `/${token}'`, `/${token}\``, `/${token}?`]
  const args = ['grep', '-h', '-o', '-F', ...tokens.flatMap(formsOf).flatMap((p) => ['-e', p]), '--', '.', ':(exclude)**/__tests__/**', ':(exclude)**/*.test.*', ':(exclude)**/*.md']
  const matched = new Set((git(cwd, args).stdout || '').split('\n').map((line) => line.trim()).filter(Boolean))
  return new Set(tokens.filter((token) => formsOf(token).some((form) => matched.has(form))))
}

const readSpecs = ({ projectId, root = prdCacheRoot, read = readdirSync, readText = (p) => readFileSync(p, 'utf8') }) => {
  if (!projectId) return []
  const dir = join(root, projectId, 'browser-specs')
  let files = []
  try {
    files = read(dir).filter((file) => file.endsWith('.mjs'))
  } catch {
    return []
  }
  return files.map((file) => {
    try {
      return { name: file.replace(/\.mjs$/, ''), path: join(dir, file), text: readText(join(dir, file)) }
    } catch {
      return null
    }
  }).filter(Boolean)
}

export const buildSpecSyncPrompt = ({ cwd, projectId, hits, specDir }) =>
  `你刚在 ${cwd} 改完代码，这次改动删掉了一些接口路径 / 字段名（旧契约），需求 ${projectId} 的历史浏览器用例（${specDir}）里还有这几条写着它们：

${hits.map((hit) => `- ${hit.name}.mjs：${hit.tokens.join('、')}`).join('\n')}

逐条打开看，再对照 \`git diff\` 里这次的改动：
- 用例在 mock / 拦截 / 断言旧契约（旧路径、旧字段、旧入参、旧的取数来源）的，照新代码改用例：mock 挪到新的接口、拦截换新路径、请求体按新入参断言；每次现生成的值（幂等号、时间戳）只核格式。文件头的说明一起改对。
- 只是同名、和这次改动无关的，不动。
- 只改上面这几个用例文件；不改业务代码、不放松和这次改动无关的断言、不跑用例。改完不必回写 Gateway。`

/**
 * 起一趟同步：有命中才调 AI。返回 { ran, tokens, hits, changed }（changed：AI 跑完内容变了的用例名）。
 * base：扫描基线（lib/lark-runner-steps taskScanBaseOf，开工时的 HEAD）。deps 可注入（单测）。
 */
export const syncHistoricalSpecs = async (workerConfig, task, workContext, auditContext, { base = null, deps = {} } = {}) => {
  const { git = gitAt, exec = execAiExecutor, specsOf = readSpecs, root = prdCacheRoot } = deps
  const cwd = workContext.cwd
  const projectId = workContext.projectId
  const empty = { ran: false, tokens: [], hits: [], changed: [] }
  if (!cwd || !projectId) return empty
  const specs = specsOf({ projectId, root })
  if (!specs.length) return empty
  git(cwd, ['add', '-A', '-N'])
  const removed = removedContractTokensOf(git(cwd, ['diff', base || 'HEAD']).stdout || '').slice(0, SPEC_SYNC_MAX_TOKENS)
  const used = stillUsedTokens({ cwd, tokens: removed, git })
  const tokens = removed.filter((token) => !used.has(token))
  const hits = staleSpecHitsOf({ tokens, specs })
  if (!hits.length) return { ...empty, tokens }
  console.warn(`[lark-worker] ${task.id} 改掉的契约 ${tokens.join('、')} 还在历史用例里：${hits.map((hit) => hit.name).join('、')}，起一趟同步`)
  try {
    await exec({
      executor: resolveAiExecutor(workerConfig, task),
      promptText: buildSpecSyncPrompt({ cwd, projectId, hits, specDir: join(root, projectId, 'browser-specs') }),
      cwd,
      localConfig: workerConfig.localConfig,
      auditLogPath: auditContext?.logPath,
    })
  } catch (error) {
    console.warn(`[lark-worker] 用例同步执行异常（不影响提交）：${error.message}`)
  }
  const before = new Map(specs.map((spec) => [spec.name, spec.text]))
  const changed = specsOf({ projectId, root }).filter((spec) => before.has(spec.name) && before.get(spec.name) !== spec.text).map((spec) => spec.name)
  return { ran: true, tokens, hits, changed }
}
