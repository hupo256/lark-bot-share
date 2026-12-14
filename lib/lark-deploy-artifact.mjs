/**
 * 发之后只核部署（docs/plan/plan-retest-fast-2026-11-26.md 第 4 步）——产物核对的纯函数：
 * 版本号对不等于用户拿到的是新代码（11-26 PR-02374 邀请码：/wn/aa10319/ 对，活动页路由 JS 里却没有 useCode()）。
 * 从这次部署带上的改动里取几个压缩后还留得住的特征，到线上这页实际加载的 JS 里搜：
 *   · 字符串字面量（文案、接口路径、className、存储 key）——压缩不动内容，换成哪种引号都一样；
 *   · 对象属性名 / 成员访问（`.seoUrl`、`{ seoUrl }`）——属性名不会被压缩（局部变量名会，所以不取）；
 *   · i18n json 新加的 key 和英文值；
 *   · 新加的 import（web-next 是 Vite / rolldown：独立 chunk 按模块文件名命名 `useCode-<hash>.js`，改的那个文件自己是 chunk 时，
 *     它的 chunk 里应引用 `./useCode-<hash>.js`）——11-26 那次只加了一行 `useCode()`，靠的就是这一种；
 *   · 删掉的字符串（这次之后整个应用源码里都没了）还出现在这页的 JS 里 = 旧代码。
 * 只认这次之前应用源码里没有的（IO 层用 git grep 滤），否则搜到也说明不了什么。这是对代码 diff 的结构处理，不解释人话。
 * IO（git、下载 JS、判页面归属）在 lib/lark-deploy-check.mjs。
 */

// 能核产物的 C 端应用：web-next（Vite，chunk 按模块名命名）、apps/web（Next，只核字符串 / 属性）。后台没有能直接拿到的页面 JS，不核。
export const ARTIFACT_APPS = Object.freeze({
  'web-next': { root: 'apps/web-next/', src: 'apps/web-next/src/', routes: 'apps/web-next/src/routes/', chunkNames: true },
  web: { root: 'apps/web/', src: 'apps/web/src/', routes: 'apps/web/src/app/', chunkNames: false },
})
export const artifactAppOf = (path) => Object.keys(ARTIFACT_APPS).find((app) => String(path || '').startsWith(ARTIFACT_APPS[app].root)) || null

const TEST_FILE_RE = /(^|\/)(test|tests|__tests__|__mocks__|stories|e2e|mocks?)\/|\.(test|spec|stories|d)\.[cm]?[jt]sx?$/
const SOURCE_RE = /\.[cm]?[jt]sx?$/
const I18N_JSON_RE = /(^|\/)(i18n|locales?|lang|messages)\/.*\.json$/
/** 这个改动文件能不能拿来取特征：C 端应用里的业务源码 / i18n json（测试、类型声明、故事不算）。 */
export const checkableFile = (path) => Boolean(artifactAppOf(path)) && !TEST_FILE_RE.test(path) && (SOURCE_RE.test(path) || I18N_JSON_RE.test(path))
/**
 * i18n 文案 json：web-next 按命名空间懒加载（import.meta.glob，每个 json 一个 `<命名空间>-<hash>.js`），
 * 不跟着哪一页的静态 JS 走——只核构建里有没有，不拿它挑页面、不要求在这页上（11-27 PR-02679：errorCode.json 被 import 链挂到 /transfer，判成旧产物）。
 */
export const i18nJsonFile = (path) => I18N_JSON_RE.test(String(path || ''))

// 每个文件、每个应用最多取几个（搜几十 KB 的 JS 够用，多了只是拖慢）
export const MAX_FEATURES_PER_FILE = 6
export const MAX_FEATURES_PER_APP = 24
const MIN_STRING_LEN = 5
const MIN_PROP_LEN = 4

const STRING_RE = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g
const COMMENT_LINE_RE = /^\s*(\/\/|\/\*|\*|\{\s*\/\*)/
// 类型（编译后整行消失）：type / interface 块、readonly / 可选属性、没有尾逗号的「名字: 类型」（多行对象字面量 biome 一律带尾逗号）、联合类型的续行
const TYPE_START_RE = /^\s*(export\s+)?(declare\s+)?(type|interface)\s/
const TYPE_MEMBER_RE = /^\s*readonly\s|^\s*[\w$]+\?\s*:|^\s*[\w$]+\s*:\s*[^,{([]*[^,{([\s]\s*;?\s*$|^\s*\|/
// 成员访问 `.foo`（展开 `...foo`、方法调用 `.trim()` 不算——调用的多是内置 / 早就有的方法）
const MEMBER_RE = /(?<!\.)\.(?!\.)([A-Za-z_$][\w$]*)(?![\w$])(?!\s*\()/g
// 对象字面量的键只认行首或 `{` / `,` 之后的（三目 `a ? b : c` 的 b 不是键）
const KEY_RE = /(?:^|[{,])\s*([A-Za-z_$][\w$]*)\s*:(?!:)/g
const SHORTHAND_RE = /[{,]\s*([A-Za-z_$][\w$]*)\s*(?=[,}])/g
const JSON_PAIR_RE = /^\s*"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,?\s*$/
// 模块路径、URL 片段不当特征（会被打包解析掉）；文件名太泛的不当 chunk 名
const PATH_LIKE_RE = /^(\.{1,2}\/|#|@\/|~\/)/
const GENERIC_MODULE_NAMES = new Set(['index', 'route', 'routes', 'utils', 'util', 'types', 'type', 'constants', 'const', 'helpers', 'helper', 'hooks', 'config', 'main', 'app', 'page', 'layout'])

const unquote = (literal) => {
  const body = literal.slice(1, -1)
  if (literal[0] === '`' && body.includes('${')) return null
  return body.replace(/\\(['"`\\])/g, '$1')
}
// 一行去掉行尾注释（`//` 不在字符串里才算）
const stripTrailingComment = (line) => {
  const spans = [...line.matchAll(STRING_RE)].map((m) => [m.index, m.index + m[0].length])
  let from = 0
  for (;;) {
    const at = line.indexOf('//', from)
    if (at < 0) return line
    if (!spans.some(([a, b]) => at >= a && at < b) && line[at - 1] !== ':') return line.slice(0, at)
    from = at + 2
  }
}
const cjkCount = (text) => (text.match(/[㐀-鿿]/g) || []).length
const goodString = (text) => text != null && !PATH_LIKE_RE.test(text) && !/^https?:\/\/[^/]*$/.test(text)
  && (text.trim().length >= MIN_STRING_LEN || cjkCount(text) >= 2) && !/^\s*$/.test(text)

/** 一个模块路径 / 文件路径 → rolldown 给它的 chunk 名（去扩展名，`$` 换 `_`；index 取上一级目录名）；太泛的返回 null。 */
export const chunkBaseOfModule = (spec) => {
  const parts = String(spec || '').split('/').filter(Boolean)
  // i18n json 也按文件名出 chunk（errorCode.json → errorCode-<hash>.js）
  let name = (parts.pop() || '').replace(/\.([cm]?[jt]sx?|json)$/, '')
  if (name === 'index') name = parts.pop() || ''
  name = name.replace(/\$/g, '_')
  return name && !GENERIC_MODULE_NAMES.has(name) && /^[\w.()-]+$/.test(name) ? name : null
}

/** chunk 地址 → 去掉 hash 的名字（`.../campaign._activityId-DX3NTm6E.js` → `campaign._activityId`）；认不出返回 null。 */
export const chunkBaseOfUrl = (url) => /([^/]+)-[A-Za-z0-9_-]{8}\.js(?:\?.*)?$/.exec(String(url || ''))?.[1] || null

const braceDelta = (text) => {
  const bare = text.replace(STRING_RE, '""')
  return (bare.match(/[{(]/g) || []).length - (bare.match(/[})]/g) || []).length
}

/**
 * diff 的一侧（new：上下文 + 加的行；old：上下文 + 删的行）逐行标出：是不是这次改的、是不是 import / 类型 / 注释（不取字符串和属性）、
 * import 的模块路径（`import type` 的不算）。跟踪多行 import 和 type / interface 块；每个 hunk 开头重置。
 */
const sideLines = ({ diffText, side }) => {
  const mark = side === 'new' ? '+' : '-'
  const out = []
  let block = null
  for (const raw of String(diffText || '').split('\n')) {
    if (raw.startsWith('@@')) {
      block = null
      continue
    }
    if (raw.startsWith('+++') || raw.startsWith('---') || (raw[0] !== ' ' && raw[0] !== mark)) continue
    const text = raw.slice(1)
    const row = { text, changed: raw[0] === mark, skip: true, importSpec: null }
    if (block?.kind === 'import') {
      const from = /from\s+['"]([^'"]+)['"]/.exec(text)
      if (from) {
        row.importSpec = block.typeOnly ? null : from[1]
        block = null
      }
    } else if (block?.kind === 'type') {
      block.depth += braceDelta(text)
      if (block.depth <= 0) block = null
    } else if (/^\s*import[\s{]/.test(text)) {
      const typeOnly = /^\s*import\s+type\s/.test(text)
      const spec = /['"]([^'"]+)['"]\s*;?\s*$/.exec(text)
      if (spec) row.importSpec = typeOnly ? null : spec[1]
      else block = { kind: 'import', typeOnly }
    } else if (/^\s*export\s+(type\s+)?\{[^}]*$/.test(text)) block = { kind: 'import', typeOnly: true }
    else if (TYPE_START_RE.test(text)) {
      const depth = braceDelta(text)
      if (depth > 0) block = { kind: 'type', depth }
    } else row.skip = COMMENT_LINE_RE.test(text) || TYPE_MEMBER_RE.test(text) || /^\s*export\s.*\sfrom\s+['"]/.test(text)
    out.push(row)
  }
  return out
}

/**
 * 一个文件的 git diff 文本 → 特征。added：[{ kind: 'string' | 'prop' | 'import', value }]（import 的 value 是被引模块的 chunk 名）；
 * removed：[{ kind: 'gone', value }] 删掉的字符串（加回来的不算）。新文件也一样取（全是 + 行）。
 * 属性名不取大写开头的（多是类型 / 组件名，压缩后不一定在）。
 */
export const extractDiffFeatures = ({ path, diffText }) => {
  const added = []
  const seen = new Set()
  const add = (kind, value) => {
    const key = `${kind}:${value}`
    if (!value || seen.has(key)) return
    seen.add(key)
    added.push({ kind, value })
  }
  const changedOf = (side) => (/\.json$/.test(path)
    ? String(diffText || '').split('\n').filter((line) => line.startsWith(side === 'new' ? '+' : '-') && !/^(\+\+\+|---)/.test(line)).map((line) => ({ text: line.slice(1), changed: true, json: JSON_PAIR_RE.exec(line.slice(1)) }))
    : sideLines({ diffText, side }).filter((row) => row.changed))
  const stringsOf = (rows) => rows.flatMap((row) => (row.json ? [row.json[2]]
    : row.skip ? [] : [...stripTrailingComment(row.text).matchAll(STRING_RE)].map((m) => unquote(m[0])))).filter(goodString)
  const plus = changedOf('new')
  const minus = changedOf('old')
  const before = new Set(stringsOf(minus))
  for (const row of plus) {
    if (row.json) {
      const leaf = row.json[1].split('.').pop()
      if (leaf.length >= MIN_PROP_LEN && /^[a-z_$][\w$]*$/.test(leaf)) add('prop', leaf)
      if (goodString(row.json[2]) && !before.has(row.json[2])) add('string', row.json[2])
      continue
    }
    if (row.importSpec && !/^(react|@tanstack\/|effect)/.test(row.importSpec)) add('import', chunkBaseOfModule(row.importSpec))
    if (row.skip) continue
    const code = stripTrailingComment(row.text)
    for (const m of code.matchAll(STRING_RE)) {
      const text = unquote(m[0])
      if (goodString(text) && !before.has(text)) add('string', text)
    }
    const bare = code.replace(STRING_RE, '""')
    for (const re of [MEMBER_RE, KEY_RE, SHORTHAND_RE]) {
      for (const m of bare.matchAll(re)) if (m[1].length >= MIN_PROP_LEN && /^[a-z_$]/.test(m[1])) add('prop', m[1])
    }
  }
  const after = new Set(stringsOf(plus))
  const removed = [...new Set(stringsOf(minus))].filter((text) => !after.has(text) && text.length >= 6).map((value) => ({ kind: 'gone', value }))
  // import 最有区分度、长字符串其次、属性名最后
  const rank = { import: 0, string: 1, prop: 2 }
  added.sort((a, b) => rank[a.kind] - rank[b.kind] || (a.kind === 'string' ? b.value.length - a.value.length : 0))
  return { added: added.slice(0, MAX_FEATURES_PER_FILE * 3), removed: removed.slice(0, MAX_FEATURES_PER_FILE) }
}

/** 本地 git grep 滤过之后（existedBefore：这次之前应用源码里就有的；stillThere：这次之后应用源码里还有的），每个文件最多留几个。 */
export const keepDiscriminating = ({ features, existedBefore = new Set(), stillThere = new Set() }) => ({
  added: features.added.filter((f) => f.kind === 'import' || !existedBefore.has(f.value)).slice(0, MAX_FEATURES_PER_FILE),
  removed: features.removed.filter((f) => !stillThere.has(f.value)).slice(0, 2),
})

/**
 * 路由文件 → 页面路径（不带语言前缀）；不是路由文件返回 null。参数段换成占位值（SSR 照样按这条路由出页面、预加载它的 chunk）。
 *   web-next（TanStack 文件路由）：`(组)/` 去掉、`_` 开头的无路径布局去掉、`.` 分段、`$参数` 换占位、index / route 为空、尾 `_` 去掉；
 *   apps/web（Next app 路由）：只认 page / layout，`[locale]`、`(组)`、`@槽` 去掉，`[参数]` 换占位。
 */
export const ROUTE_PARAM_PLACEHOLDER = 'lark-check'
export const routePathOfFile = (path) => {
  const app = artifactAppOf(path)
  const routes = app && ARTIFACT_APPS[app].routes
  if (!routes || !String(path).startsWith(routes) || TEST_FILE_RE.test(path)) return null
  const rel = path.slice(routes.length).replace(/\.[cm]?[jt]sx?$/, '')
  if (app === 'web-next') {
    const segments = rel.split('/').filter((seg) => !/^\(.*\)$/.test(seg)).flatMap((seg) => seg.split('.'))
      .filter((seg) => seg && !seg.startsWith('_') && seg !== 'index' && seg !== 'route' && !seg.startsWith('-'))
      .map((seg) => (seg.startsWith('$') ? ROUTE_PARAM_PLACEHOLDER : seg.replace(/_$/, '')))
    return `/${segments.join('/')}`.replace(/\/+$/, '') || '/'
  }
  const parts = rel.split('/')
  if (!['page', 'layout'].includes(parts.pop())) return null
  const segments = parts.filter((seg) => !/^\(.*\)$/.test(seg) && !seg.startsWith('@') && seg !== '[locale]' && seg !== '[lang]')
    .map((seg) => (/^\[.*\]$/.test(seg) ? ROUTE_PARAM_PLACEHOLDER : seg))
  return `/${segments.join('/')}`.replace(/\/+$/, '') || '/'
}

// 新站还没在网关上接管的路径用 /exp-group/ 直达新站（~/.ai-rules/rules/acme/where-new-work-goes.md，aven 11-26 PR-02374）
export const EXP_GROUP_SEGMENT = 'exp-group'
export const EXP_GROUP_ENVS = ['dev', 'test', 'pre']
const LOCALE = 'zh-CN'
/** 一个应用的一条页面路径要试的地址：先原路径；web-next 在 dev / test / pre 上再备一个 exp-group 地址（原路径已带 exp-group 的不再加）。 */
export const pageCandidatesOf = ({ origin, app, routePath, env }) => {
  const base = String(origin || '').replace(/\/+$/, '')
  const path = routePath === '/' ? '' : routePath
  const plain = `${base}/${LOCALE}${path}`
  const exp = app === 'web-next' && EXP_GROUP_ENVS.includes(env) && !path.startsWith(`/${EXP_GROUP_SEGMENT}`)
    ? `${base}/${LOCALE}/${EXP_GROUP_SEGMENT}${path}` : null
  return [plain, exp].filter(Boolean)
}

/** 页面 HTML / JS 里引用的 JS 地址（script src、modulepreload、静态 import、动态 import 表里的 assets/…），解析成绝对地址。 */
export const jsRefsOf = ({ text, url }) => {
  const out = new Set()
  const body = String(text || '')
  for (const m of body.matchAll(/(?:src|href)\s*=\s*["']([^"']+?\.js)(?:\?[^"']*)?["']/g)) out.add(m[1])
  for (const m of body.matchAll(/["'`](\.{1,2}\/[\w.$()-]+\.js)["'`]/g)) out.add(m[1])
  // Vite 动态 import 表：相对构建根（chunk 在 <根>/assets/ 下）
  const root = /^(.*\/)assets\/[^/]+$/.exec(String(url || ''))?.[1]
  if (root) for (const m of body.matchAll(/["'`](assets\/[\w.$()-]+\.js)["'`]/g)) out.add(`${root}${m[1]}`)
  return [...out].map((ref) => {
    try {
      return new URL(ref, url).href
    } catch {
      return null
    }
  }).filter(Boolean)
}

// 第三方大包：不会有业务代码，不下
const VENDOR_CHUNK_RE = /^(react|react-dom|tanstack|effect|motion|vendor(-initial)?|rolldown-runtime|polyfills?|framework|webpack|main-app|main)$/
export const vendorChunk = (url) => VENDOR_CHUNK_RE.test(chunkBaseOfUrl(url) || '') || /\/_next\/static\/chunks\/(framework|main|webpack|polyfills)[-.]/.test(url)

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// 压缩器可能把非 ASCII 转成 \uXXXX（大小写都有）
const unicodeEscaped = (text, upper = false) => text.replace(/[^\x20-\x7e]/g, (ch) => {
  const hex = ch.charCodeAt(0).toString(16).padStart(4, '0')
  return `\\u${upper ? hex.toUpperCase() : hex}`
})

/** 一个特征在一段 JS 里在不在。import 特征另看（importReferenced）。 */
export const featureIn = ({ feature, text }) => {
  const body = String(text || '')
  if (feature.kind === 'prop') return new RegExp(`(?<![\\w$])${escapeRe(feature.value)}(?![\\w$])`).test(body)
  const value = feature.value
  return [value, unicodeEscaped(value), unicodeEscaped(value, true), JSON.stringify(value).slice(1, -1)].some((form) => body.includes(form))
}
/** 改的那个文件的 chunk 里引用了被 import 模块的 chunk（`./useCode-<hash>.js`）。 */
export const importReferenced = ({ module, text }) => new RegExp(`["'\`/]${escapeRe(module)}-[A-Za-z0-9_-]{8}\\.js`).test(String(text || ''))

/**
 * 判一个应用的产物。files：[{ path, features: { added, removed }, onPage }]（onPage：这页就是从这个文件推出来的路由，它的代码应该在这页上）；
 * chunks：[{ url, text, onPage }]（onPage：这页 HTML / 它的静态依赖里有）；knownBases：构建里所有 chunk 名（import 特征要被引模块有独立 chunk 才判）。
 * 每个特征：found-page（这页的 JS 里有）/ found-other（构建里有、这页没加载）/ missing / skip（判不了）。
 * 每个文件：ok（这页有）/ elsewhere（构建里有、但不在这页上，又不该在这页）/ page-missing（该在这页、构建里有、这页没加载）/
 *          stale（该在这页、哪都没有，或删掉的字符串这页还有）/ unknown。
 * 结论：有 page-missing → page-missing；没有一个文件 ok 而有 stale → stale；有 ok / elsewhere → fresh；否则 unknown（没有能核的特征，不拦）。
 */
export const judgeArtifact = ({ files = [], chunks = [], knownBases = new Set() }) => {
  const page = chunks.filter((c) => c.onPage)
  const other = chunks.filter((c) => !c.onPage)
  const where = (test) => (page.some(test) ? 'found-page' : other.some(test) ? 'found-other' : 'missing')
  const rows = files.map((file) => {
    const ownBase = chunkBaseOfModule(file.path)
    const checks = (file.features?.added || []).map((feature) => {
      if (feature.kind !== 'import') return { feature, at: where((c) => featureIn({ feature, text: c.text })) }
      const own = chunks.filter((c) => ownBase && chunkBaseOfUrl(c.url) === ownBase)
      if (!own.length || !knownBases.has(feature.value)) return { feature, at: 'skip' }
      const hit = own.filter((c) => importReferenced({ module: feature.value, text: c.text }))
      return { feature, at: hit.some((c) => c.onPage) ? 'found-page' : hit.length ? 'found-other' : 'missing' }
    })
    const gone = (file.features?.removed || []).map((feature) => ({ feature, at: page.some((c) => featureIn({ feature, text: c.text })) ? 'still-there' : 'skip' }))
    // import 特征最直接：判得了就只看它——改的文件自己的 chunk 有两份时（exp-group 下另有一份同名路由），
    // 别的特征（如两份都有的 className）不能把「这页加载的那份没引用」盖过去
    const imports = checks.filter((c) => c.feature.kind === 'import' && c.at !== 'skip')
    const ats = (file.onPage && imports.length ? imports : checks).map((c) => c.at)
    let status = 'unknown'
    if (ats.includes('found-page')) status = 'ok'
    else if (ats.includes('found-other')) status = file.onPage ? 'page-missing' : 'elsewhere'
    else if (ats.includes('missing') && file.onPage) status = 'stale'
    if (gone.some((g) => g.at === 'still-there') && status !== 'ok') status = 'stale'
    return { path: file.path, status, checks: [...checks, ...gone] }
  })
  // 一个应用的构建是一整份：有文件的新代码在这页上，就不是旧产物（个别文件没搜到多半是特征取偏了，记 unknown 不算）
  const has = (s) => rows.some((r) => r.status === s)
  if (has('ok') || has('elsewhere')) for (const row of rows) if (row.status === 'stale') row.status = 'unknown'
  const verdict = has('page-missing') ? 'page-missing' : has('stale') ? 'stale' : has('ok') || has('elsewhere') ? 'fresh' : 'unknown'
  return { verdict, files: rows }
}

const shortPath = (path) => String(path).replace(/^apps\/[^/]+\/src\//, '')
const featureText = (f) => (f.kind === 'import' ? `import ${f.value}` : f.kind === 'prop' ? `.${f.value}` : `「${f.value.slice(0, 30)}」`)
/** 结论一句话（条目备注 / 私信 / 交给模型都用这句）。page：核的页面地址；live：站点版本。 */
export const artifactNote = ({ env, app, verdict, files = [], page, live }) => {
  const pick = (status) => files.filter((f) => f.status === status)
  const lost = (row) => row.checks.filter((c) => ['missing', 'found-other', 'still-there'].includes(c.at)).slice(0, 2).map((c) => featureText(c.feature)).join('、')
  const path = (() => { try { return new URL(page).pathname } catch { return page || '页面' } })()
  // 结论放第一句（私信只取到第一个句号前 60 字），细节在后
  if (verdict === 'stale') {
    const row = pick('stale')[0]
    return `${env} ${app} 版本号对（${live || '?'}）、产物是旧的，请重新构建：${path} 加载的 JS 里没有这次的改动（${shortPath(row.path)}：${lost(row) || '特征都没搜到'}）`
  }
  if (verdict === 'page-missing') {
    const row = pick('page-missing')[0]
    return `${env} ${app} 这页没用上这次的改动：${path} 走的是另一份代码（如 exp-group 下另有一份同名路由），要两边都改；${shortPath(row.path)} 的 ${lost(row)} 在构建里、只是不在这页加载的 JS 里`
  }
  if (verdict === 'fresh') return `${env} ${app} 产物含这次的改动（${path}）`
  return `${env} ${app} 这次的改动没有能在产物里核的特征（只看了版本号）`
}

/** 一句话（审计 / 汇总行）。 */
export const deployCheckLine = (check) => {
  if (!check) return null
  const parts = check.apps.map((a) => `${a.app} ${a.verdict}${a.version?.live ? `@${a.version.live}` : ''}${a.swapped ? '（exp-group）' : ''}${a.download?.files ? ` 下了 ${a.download.files} 个 JS ${Math.round(a.download.bytes / 1024)}KB` : ''}`)
  return `部署核对 ${check.verdict}${parts.length ? `：${parts.join('、')}` : '（没有能核产物的 C 端改动）'}${check.smoke ? `；冒烟 ${check.smoke}` : ''}；${Math.round(check.ms / 1000)} 秒`
}
