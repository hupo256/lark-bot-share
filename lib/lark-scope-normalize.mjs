/**
 * 修改范围契约的归一化（从 lark-scope-contract 拆出，12-10 体量预算）：仓库相对路径、scope 的 targets / siblings 形状。纯函数、零 IO。
 * 核对与人工放行在 lib/lark-scope-contract.mjs，卡片文案在 lib/lark-scope-section.mjs。
 */

// 仓库相对路径归一：去首尾空白、反斜杠转正斜杠、去 `./` 与空段。拒绝绝对路径、`..`、通配符与目录。
// 刻意**不**拒绝 `[]` / `()`：Next.js 路由目录（`app/[lang]/(dashboard)/…`）是合法的真实路径。
// 返回 { path } 或 { error }，不抛。纯函数便于单测。
export const normalizeRepoPath = (raw) => {
  if (typeof raw !== 'string') return { error: `路径不是字符串：${JSON.stringify(raw)}` }
  const input = raw.trim().replace(/\\/g, '/')
  if (!input) return { error: '路径为空' }
  if (input.startsWith('/') || input.startsWith('~') || /^[A-Za-z]:\//.test(input)) return { error: `绝对路径：${raw}` }
  if (input.includes('*')) return { error: `含通配符（须具体到文件）：${raw}` }
  if (input.endsWith('/')) return { error: `是目录而非文件：${raw}` }
  const segments = input.split('/').filter((segment) => segment && segment !== '.')
  if (segments.includes('..')) return { error: `含 .. 越出仓库：${raw}` }
  if (!segments.length) return { error: `路径为空：${raw}` }
  return { path: segments.join('/') }
}

// 实测改动路径（来自 git）只做宽松归一：git 不会给出绝对路径或 `..`，万一给了也保留原样，
// 让它在子集判定里自然落进 outOfScope（fail-closed），而不是被悄悄丢掉。
export const normalizeActualPath = (raw) => normalizeRepoPath(raw).path || String(raw || '').trim()
export const uniqueActualPaths = (list) => [...new Set((Array.isArray(list) ? list : []).map(normalizeActualPath).filter(Boolean))]

const cleanStrings = (list) =>
  [...new Set((Array.isArray(list) ? list : []).filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean))]
export const cleanText = (value) => (typeof value === 'string' ? value.trim() : '')
export const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/**
 * 校验并归一化分析阶段输出的 scope。坏数据（null、结构不对、任一路径非法、没有任何要改的文件）
 * 一律返回 `{ missing: true, reason }`：一个带 `../x` 或绝对路径的契约说明分析阶段已经出错，
 * 整份不可信，而不是剔掉坏项后假装其余可用。
 *
 * 归一规则：路径按 normalizeRepoPath 处理后去重；同一 target 重复声明时合并 symbols、保留首条 reason；
 * 同一 sibling 重复声明时 include 取「或」（只要有一处说要改就纳入）。已是归一结果（missing:false）
 * 再传入是幂等的；已是 `{ missing: true }` 原样返回，保住原因。
 */
export const normalizeScope = (raw) => {
  if (raw == null) return { missing: true, reason: '分析阶段未给出 scope' }
  if (!isPlainObject(raw)) return { missing: true, reason: 'scope 不是对象' }
  if (raw.missing === true) return { missing: true, reason: cleanText(raw.reason) || 'scope 缺失' }
  if (!Array.isArray(raw.targets)) return { missing: true, reason: 'scope.targets 不是数组' }
  if (raw.siblings != null && !isPlainObject(raw.siblings)) return { missing: true, reason: 'scope.siblings 不是对象' }
  const rawSiblingItems = raw.siblings?.items ?? []
  if (!Array.isArray(rawSiblingItems)) return { missing: true, reason: 'scope.siblings.items 不是数组' }

  const badPaths = []
  const targets = new Map()
  for (const item of raw.targets) {
    if (!isPlainObject(item)) {
      badPaths.push('targets 中有非对象项')
      continue
    }
    const { path, error } = normalizeRepoPath(item.path)
    if (error) {
      badPaths.push(error)
      continue
    }
    const existing = targets.get(path)
    if (existing) {
      existing.symbols = cleanStrings([...existing.symbols, ...(item.symbols || [])])
      if (!existing.reason) existing.reason = cleanText(item.reason)
    } else {
      targets.set(path, { path, symbols: cleanStrings(item.symbols), reason: cleanText(item.reason) })
    }
  }

  const siblingItems = new Map()
  for (const item of rawSiblingItems) {
    if (!isPlainObject(item)) {
      badPaths.push('siblings.items 中有非对象项')
      continue
    }
    const { path, error } = normalizeRepoPath(item.path)
    if (error) {
      badPaths.push(error)
      continue
    }
    const include = item.include === true
    const existing = siblingItems.get(path)
    if (existing) {
      existing.include = existing.include || include
      if (!existing.reason) existing.reason = cleanText(item.reason)
    } else {
      siblingItems.set(path, { path, include, reason: cleanText(item.reason) })
    }
  }

  if (badPaths.length) return { missing: true, reason: `scope 含非法路径：${[...new Set(badPaths)].join('；')}` }
  const items = [...siblingItems.values()]
  if (!targets.size && !items.some((item) => item.include)) {
    return { missing: true, reason: 'scope 没有声明任何要改的文件（targets 为空且无 include=true 的兄弟位置）' }
  }
  return {
    missing: false,
    targets: [...targets.values()],
    siblings: { searchQueries: cleanStrings(raw.siblings?.searchQueries), items },
  }
}

// 契约内显式声明要改的文件 = targets ∪ include=true 的 siblings；declaredScopePaths 收原样 scope（不成形给 []）。
export const declaredPaths = (scope) => [
  ...scope.targets.map((target) => target.path),
  ...scope.siblings.items.filter((item) => item.include).map((item) => item.path),
]
export const declaredScopePaths = (raw) => ((normalized) => (normalized.missing ? [] : declaredPaths(normalized)))(normalizeScope(raw))
