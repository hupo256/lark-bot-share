/**
 * 部署复测按改动大小定范围（aven 11-25 PR-02374：删了 CampaignLuckyDraw.tsx 里一个 `{' '}`，用例账按文件把 5 个整页 spec 全拉进来，
 * 跑了 12 分钟、5 个假红）。纯函数，零 IO：
 *   · trivialFileDiff：一个文件的 git diff 是不是「只动展示」——成对改的行去掉字符串内容后一样（改文案、改 className），
 *     单独增删的只有空行、JSX 空白 `{' '}`、注释；i18n json 只改值不改键；改动行数有上限，超了一律算会运行的；
 *   · splitTrivialRuns：用例账挑出来的受影响用例里，关联的改动文件全是这种小改动的，不跑它的整页 spec，交给模型只核对那一点。
 * 其余（逻辑、条件、结构、新增文件）照旧跑 spec。宁可多跑：认不准的都算会运行的。
 */

import { specResultsOf, verifiedSpecsAt } from './lark-wave-store.mjs'

// 部署后只核部署、不跑用例的环境（aven 11-27：发版前自测过了，部署后不再复测）。
// 其余环境（pre）的部署复测同样先核部署，再只补验「发之前没有本地证据的改动」（necessaryRetestPlan，PR-02679 12-07）。
// 部署复测挑范围（lib/lark-archive-retest-run）和「部署好了」那句话的说法（lib/lark-deploy-watch）都问这一处。
export const CHECK_ONLY_ENVS = ['dev', 'test']

/**
 * 发版前没验到的那几条，发出去之后怎么办——对人说的那半句只在这里拼（12-01 复查：6 处还在许诺「部署后补验」，dev / test 11-27 起部署后只核部署、不补验）。
 * dev / test：只核部署、不补验，这几条算没验过；pre：部署后照旧按受影响的用例复测。n 给了就带条数。纯函数。
 */
export const postShipVerifyOf = (env, n = 0) => (CHECK_ONLY_ENVS.includes(env)
  ? `发到 ${env} 后只核部署、不补验${n ? `，这 ${n} 条算没验过` : '，算没验过'}`
  : `发到 ${env} 后复测会补验${n ? `这 ${n} 条` : ''}`)

// 一个文件最多改几行（增 + 删）还能算小改动
export const TRIVIAL_MAX_CHANGED_LINES = 12

const STRING_RE = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g
const JSX_SPACE_RE = /^\{\s*(['"`])\s*\1\s*\}$/
const COMMENT_RE = /^(?:\/\/|\/\*|\*|\{\s*\/\*)/
const SOURCE_RE = /\.(?:[cm]?[jt]sx?)$/i
const JSON_RE = /\.json$/i
const JSON_PAIR_RE = /^\s*("(?:[^"\\]|\\.)*")\s*:\s*("(?:[^"\\]|\\.)*")\s*,?\s*$/

// 一行去掉字符串内容（引号保留）。JSX 裸文本行不放宽：和 `return 1` 这种代码分不开，认不准就算会运行的
const skeleton = (line) => line.trim().replace(STRING_RE, (m) => `${m[0]}${m[0]}`)
const ignorable = (line) => {
  const body = line.trim()
  return body === '' || JSX_SPACE_RE.test(body) || COMMENT_RE.test(body)
}
const jsonKey = (line) => JSON_PAIR_RE.exec(line)?.[1] ?? null

// 一个 hunk 里的增删行配对：删的第 i 行对加的第 i 行，多出来的单独看
const hunkTrivial = ({ removed, added, json }) => {
  const pairs = Math.min(removed.length, added.length)
  for (let i = 0; i < pairs; i += 1) {
    if (json) {
      const key = jsonKey(removed[i])
      if (!key || key !== jsonKey(added[i])) return false
    } else if (skeleton(removed[i]) !== skeleton(added[i])) return false
  }
  if (json) return removed.length === added.length
  return [...removed.slice(pairs), ...added.slice(pairs)].every(ignorable)
}

/** 一个文件的 git diff 文本 → 是不是只动展示。新文件、删文件、改名、二进制、不认识的类型都算会运行的。 */
export const trivialFileDiff = ({ path, diffText }) => {
  const json = JSON_RE.test(path)
  if (!json && !SOURCE_RE.test(path)) return false
  const text = String(diffText || '')
  if (!text.trim() || /^(?:new file mode|deleted file mode|rename from|Binary files)/m.test(text)) return false
  let changed = 0
  let hunk = null
  const hunks = []
  for (const line of text.split('\n')) {
    if (line.startsWith('@@')) {
      hunk = { removed: [], added: [], json }
      hunks.push(hunk)
    } else if (hunk && line.startsWith('-') && !line.startsWith('---')) {
      hunk.removed.push(line.slice(1))
      changed += 1
    } else if (hunk && line.startsWith('+') && !line.startsWith('+++')) {
      hunk.added.push(line.slice(1))
      changed += 1
    } else if (hunk && line.startsWith(' ') && (hunk.removed.length || hunk.added.length)) {
      // 上下文行把一个 hunk 里的几段改动隔开：分段配对
      hunk = { removed: [], added: [], json }
      hunks.push(hunk)
    }
  }
  if (!changed || changed > TRIVIAL_MAX_CHANGED_LINES) return false
  return hunks.every(hunkTrivial)
}

/**
 * 用例账的计划里，关联改动全是小改动的用例拿出来（只看 reason=changed、有 base 和 matched 的）；它们的 spec 没有别的用例要跑就不跑。
 * diffTextOf({ from, to, path }) → 该文件的 diff 文本（读不到返回 null，按会运行的算）。返回 { plan, trivial }。
 */
export const splitTrivialRuns = ({ plan, deployCommit, diffTextOf }) => {
  if (!plan?.run?.length || !deployCommit) return { plan, trivial: [] }
  const keep = []
  const trivial = []
  for (const item of plan.run) {
    const files = Array.isArray(item.matched) ? item.matched : []
    const small = item.reason === 'changed' && item.base && files.length > 0
      && files.every((path) => trivialFileDiff({ path, diffText: diffTextOf({ from: item.base, to: deployCommit, path }) }))
    ;(small ? trivial : keep).push(small ? { ...item, note: `只改了展示（${files.join('、')}）` } : item)
  }
  if (!trivial.length) return { plan, trivial }
  const specs = (plan.specs || []).filter((spec) => keep.some((item) => item.spec === spec))
  return { plan: { ...plan, run: keep, specs }, trivial }
}

// ---- 这次没重新部署的应用：不复测（aven 11-26 PR-02374：只发 web-next 的一行改动，复测挑了 34 条后台用例、跑 16 分钟） ----
// 用例账按「上次验的提交 → 部署提交」的 diff 挑受影响用例，环境分支上别人合进来的后台改动也算进去；但这次 MR 只重建了 Label 对应的应用，
// 没重建的应用线上还是上次部署的那份，跑它的 spec 验不到任何新东西。部署改动里有 apps/ 以外的文件（packages、根配置）时认不准，照旧全跑。

const appOf = (file) => /^apps\/([^/]+)\//.exec(String(file || ''))?.[1] || null

/**
 * 计划里关联改动全落在「这次没部署的应用」里的用例拆出来，不跑 spec（notDeployed，报告里记沿用上次结论）。
 * deployFiles：这次部署带进来的文件（部署提交 ^1..部署提交）；读不到、为空或有 apps/ 以外的文件时原样返回。纯函数。
 * 返回 { plan, notDeployed, deployedApps }。
 */
export const splitByDeployedApps = ({ plan, deployFiles }) => {
  const files = Array.isArray(deployFiles) ? deployFiles : []
  if (!plan?.run?.length || !files.length || files.some((file) => !appOf(file))) return { plan, notDeployed: [], deployedApps: null }
  const deployedApps = [...new Set(files.map(appOf))]
  const keep = []
  const notDeployed = []
  for (const item of plan.run) {
    const apps = (item.matched || []).map(appOf)
    const outside = apps.length > 0 && apps.every((app) => app && !deployedApps.includes(app))
    ;(outside ? notDeployed : keep).push(outside ? { ...item, note: `这次只部署了 ${deployedApps.join('、')}，${[...new Set(apps)].join('、')} 没重新部署，不复测` } : item)
  }
  if (!notDeployed.length) return { plan, notDeployed, deployedApps }
  const specs = (plan.specs || []).filter((spec) => keep.some((item) => item.spec === spec))
  return { plan: { ...plan, run: keep, specs }, notDeployed, deployedApps }
}

// ---- A 档：本地连同一环境已验过、部署里这几个文件和本地验的那份内容一样 → 部署后只核部署，不再跑 spec（aven 11-25） ----
// 部署形态才会暴露的改动（SW、构建 / 路由配置、环境变量、依赖）一律不进 A 档，照跑 spec。
export const DEPLOY_RISK_FILE_RE = /(^|\/)(sw\.ts|serviceWorker[^/]*|vite\.config\.[cm]?[jt]s|next\.config\.[cm]?js|turbo\.json|package\.json|pnpm-lock\.yaml|middleware\.[jt]s|\.env[^/]*|nitro\.config\.[jt]s)$|(^|\/)(infra|config\/environments)\//

/**
 * 计划里的用例拆出「只核部署」的（plan-local-gate-deploy-check §4.5；plan-retest-fast 第 3 步按「内容 + spec」认）：
 * 这条用例的关联文件在哪轮收口验过的代码里和部署提交里内容一样（git diff 按 blob 比），那几轮里这个 spec 最近一次真跑是绿的，
 * 且不碰部署后才生效的文件。不要求收口的提交是部署提交的祖先：收口验的是本地合成的「需求分支合进 origin/<环境>」，部署的是 GitLab 合 MR
 * 出来的另一个合并提交；环境分支后来又进了别人的提交，只要没碰这几个文件也认（11-26 回放：按祖先认 36 条里 20 条认不上）。
 * 不看整轮状态：别的 spec 红了、正在跑的新一轮，都不影响这条（lib/lark-wave-store verifiedSpecsAt）。
 * waves：这个需求环境的几轮收口（lib/lark-wave-store listWaves，新旧格式都行）；git：{ changed(from, to, files) → 内容不一样的文件 | null }。
 * deployCheckOnly（dev / test 的部署复测，aven 11-27：「构建前要加自测，省掉部署后的复测」）：发之后一条用例都不跑，只核部署（版本 / 产物 / 冒烟）。
 *   找得到发出去的那轮：那轮发版前跑绿的记 localVerified（结论里算已验，证据是发版前那次）；其余和找不到那轮的都记 notRetested。
 *   原来（11-26）认不上那轮就按受影响的照跑，一次只发 web-next 跑了 32 条后台历史用例、红 16、16 分钟。
 * 返回 { plan, localVerified, notRetested }。
 */
export const splitByWave = ({ plan, view, env, deployCommit, waves = [], git, deployCheckOnly = false, necessary = null }) => {
  const shipped = deployCommit ? shippedWaveOf({ waves, deployCommit, git }) : null
  if (deployCheckOnly) return checkOnlyPlan({ plan, env, wave: shipped })
  if (shipped) return splitByShippedWave({ plan, view, env, wave: shipped })
  const byContent = splitByContent({ plan, view, env, deployCommit, waves, git })
  if (!necessary) return { ...byContent, notRetested: [] }
  // 找不到发出去的那轮（发版闸没有可跑的自测 / 说了不等）的部署复测：不回落到「受影响的全跑」（PR-02679 12-07 pre 跑了 11 个 spec），只补验没证据的改动
  const contentPassed = Object.fromEntries(byContent.localVerified.map((item) => [item.spec, 'passed']))
  const rest = necessaryRetestPlan({ plan: byContent.plan, env, ...necessary, results: { ...contentPassed, ...(necessary.results || {}) } })
  return { ...rest, localVerified: [...byContent.localVerified, ...rest.localVerified] }
}

// ---- 部署后只补验必要的（aven 11-25 / 11-30「发之前自测一次，发完不上环境复测」；PR-02679 12-07 pre 部署后把整套 spec 重跑了一遍） ----

/** 本地证据：发出去的那轮的结果 + 构建期间在合并提交上跑的历史用例（lib/lark-wave-regress）里绿的。纯函数。 */
export const localResultsOf = ({ wave = null, regress = null }) => ({
  ...Object.fromEntries(Object.entries(regress?.results || {}).filter(([, status]) => status === 'passed')),
  ...(wave ? specResultsOf(wave) : {}),
})

/**
 * 这回部署的改动里，发之前没有本地证据的那几项改到的文件（Set）。有证据 = 覆盖它的用例（本地跑时执行到的文件和它改的文件有交集）跑绿过，
 * 或发之前本地自测过（selfTestOf(change).ok，口径同 lib/lark-verdict judgeDeploy 的 local）。changes 读不到（不是数组）返回 null = 认不出、按都没验算。纯函数。
 */
export const unverifiedChangeFiles = ({ changes, coverage = new Map(), results = {}, selfTestOf = () => null }) => {
  if (!Array.isArray(changes)) return null
  const files = new Set()
  for (const change of changes) {
    const own = new Set(change.files || [])
    const covered = [...coverage.entries()].some(([spec, seen]) => results[spec] === 'passed' && [...seen].some((file) => own.has(file)))
    if (covered || selfTestOf(change)?.ok) continue
    for (const file of own) files.add(file)
  }
  return files
}

/** 本地跑时实际执行到这些文件的 spec（Set）；files 为 null 返回 null。纯函数。 */
export const coveringSpecsOf = ({ files, coverage = new Map() }) => (files
  ? new Set([...coverage.entries()].filter(([, seen]) => [...seen].some((file) => files.has(file))).map(([spec]) => spec))
  : null)

/**
 * pre 这类部署后还补验的环境（不在 CHECK_ONLY_ENVS）：计划里的用例只留这几种照跑——部署后补验（postDeploy）、碰部署形态文件的、
 * 关联改动落在「发之前没证据的改动」上的；spec 本地跑绿过的记 localVerified；其余（改动发之前都验过了）记 notRetested。
 * 按改动大小定范围：coveringSpecs（本地跑时执行到没证据改动的、能上部署环境的 spec）计划里有的，只跑它们，同文件的其余用例不跑；一个都没有才按关联文件跑。
 * unverifiedFiles 是 null（认不出改动）时，没证据的都照跑。返回 { plan, localVerified, notRetested }。纯函数。
 */
export const necessaryRetestPlan = ({ plan, env, results = {}, postDeploy = [], unverifiedFiles = null, coveringSpecs = null }) => {
  const post = new Set(postDeploy)
  const keep = []
  const localVerified = []
  const notRetested = []
  const hitsUnverified = (item) => !unverifiedFiles || (item.matched || []).some((file) => unverifiedFiles.has(file))
  const scoped = Boolean(unverifiedFiles && coveringSpecs?.size) && (plan?.run || []).some((item) => coveringSpecs.has(item.spec) && results[item.spec] !== 'passed' && hitsUnverified(item))
  for (const item of plan?.run || []) {
    const files = item.matched || []
    if (post.has(item.spec) || touchesDeployRisk(files)) keep.push(item)
    else if (results[item.spec] === 'passed') localVerified.push({ ...item, note: `本地连 ${env} 已验（发版前 / 构建期间在合并提交上跑过，绿），部署后只核部署` })
    else if (!hitsUnverified(item)) notRetested.push({ ...item, note: '这次的改动发之前已验过，发之后不复测' })
    else if (scoped && !coveringSpecs.has(item.spec)) notRetested.push({ ...item, note: '这次的改动由覆盖它的用例补验，同文件的其余用例不跑' })
    else keep.push(item)
  }
  if (!localVerified.length && !notRetested.length) return { plan, localVerified, notRetested }
  return { plan: { ...(plan || {}), run: keep, specs: [...new Set(keep.map((item) => item.spec))] }, localVerified, notRetested }
}

// 本地专用的 spec 不上部署环境：声明了 deployed = false，或 auth = false（不用真实会话，靠 fakeWebNextLogin + 登录接口 mock 假登录）。
// PR-02679 12-07 pre：side-updown / prediction-account / my-prediction-modal / share-label 这类假登录 spec 在部署站点上全超时、红一片；
// 用真实会话、只 mock 部分数据接口的（title-size、my-prediction-modal-figma）在 pre 上照样跑绿，留着。显式声明 deployed = true / 'both' / 'only' 的一律能跑。
const DEPLOYED_YES_RE = /^export const deployed\s*=\s*(?:true|(['"])(?:both|only)\1)\s*;?\s*$/m
const LOCAL_ONLY_RE = /^export const (?:deployed|auth)\s*=\s*false\b/m

/** spec 源码 → 能不能对已部署站点跑。读不到（null）按能跑算，交给 selftest 自己判。纯函数。 */
export const specDeployableOf = (source) => source == null || DEPLOYED_YES_RE.test(String(source)) || !LOCAL_ONLY_RE.test(String(source))

/** 计划里 spec 不能对已部署站点跑的用例拿出来（localOnly，记没复测），不跑。deployable(spec) → bool。纯函数。 */
export const splitByDeployable = ({ plan, deployable }) => {
  const keep = []
  const localOnly = []
  for (const item of plan?.run || []) {
    if (deployable(item.spec)) keep.push(item)
    else localOnly.push({ ...item, note: '本地专用 spec（假登录 / deployed = false），部署环境不跑' })
  }
  if (!localOnly.length) return { plan, localOnly }
  return { plan: { ...plan, run: keep, specs: (plan.specs || []).filter((spec) => keep.some((item) => item.spec === spec)) }, localOnly }
}

const touchesDeployRisk = (files) => files.some((file) => DEPLOY_RISK_FILE_RE.test(file))

/**
 * 发完之后、构建期间在合并提交上跑过的历史用例（lib/lark-wave-regress 记的那条，只记不拦）并进结论：
 * 跑绿的从「没复测」挪到「本地已验」；跑红的留在「没复测」，写明构建期间红了。regress 没有（没跑 / 还没跑完）原样返回。纯函数。
 */
export const withRegress = ({ localVerified = [], notRetested = [], regress = null, env }) => {
  const results = regress?.results || {}
  const verified = [...localVerified]
  const rest = []
  for (const item of notRetested) {
    if (results[item.spec] === 'passed') verified.push({ ...item, note: `本地连 ${env} 已验（发完之后、构建期间在合并提交上跑过，绿）` })
    else rest.push(results[item.spec] === 'failed' ? { ...item, note: `构建期间本地连 ${env} 跑红了（只记不拦，证据已私信）` } : item)
  }
  return { localVerified: verified, notRetested: rest }
}

/** 发之后不跑用例：发版前那轮跑绿的记 localVerified，其余记 notRetested，计划清空。纯函数。 */
export const checkOnlyPlan = ({ plan, env, wave = null }) => {
  const results = wave ? specResultsOf(wave) : {}
  const where = wave ? (wave.onto && wave.head && wave.head !== wave.commit ? `${String(wave.head).slice(0, 8)} 合进环境（${String(wave.onto).slice(0, 8)}）的结果` : String(wave.commit).slice(0, 8)) : ''
  const localVerified = []
  const notRetested = []
  for (const item of plan?.run || []) {
    if (results[item.spec] === 'passed') localVerified.push({ ...item, note: `本地连 ${env} 已验（发版前自测在 ${where} 上绿），部署的就是这份代码` })
    else notRetested.push({ ...item, note: '发之后不跑用例，只核部署' })
  }
  return { plan: { ...(plan || {}), run: [], specs: [] }, localVerified, notRetested }
}

const splitByContent = ({ plan, view, env, deployCommit, waves, git }) => {
  if (!plan?.run?.length || !deployCommit || !git?.changed || !waves.length) return { plan, localVerified: [] }
  const cases = new Map((view?.cases || []).map((item) => [item.key, item]))
  const keep = []
  const localVerified = []
  for (const item of plan.run) {
    const files = cases.get(item.key)?.files || []
    // 同一个 spec 挂在几条用例上：按这条用例自己的关联文件认
    const hit = files.length > 0 && !touchesDeployRisk(files)
      ? verifiedSpecsAt({ waves, target: deployCommit, specs: [item.spec], filesOf: () => files, git }).get(item.spec)
      : null
    ;(hit ? localVerified : keep).push(hit ? { ...item, note: `本地连 ${env} 已验（${waveWhere(hit)}上绿），部署里这几个文件内容一致` } : item)
  }
  if (!localVerified.length) return { plan, localVerified }
  const specs = (plan.specs || []).filter((spec) => keep.some((item) => item.spec === spec))
  return { plan: { ...plan, run: keep, specs }, localVerified }
}

// 验的是哪份：需求分支提交合进环境的结果，或那个提交本身（旧格式没有 head）
const waveWhere = (hit) => (hit.onto && hit.head !== hit.commit
  ? `收口自测在 ${String(hit.head).slice(0, 8)} 合进环境（${String(hit.onto).slice(0, 8)}）的结果`
  : `收口自测 ${String(hit.commit).slice(0, 8)} `)

// ---- 发出去的就是哪一轮验过的代码：只跑那轮记的部署后补验（aven 11-26「发布成功后，不用再一个个复测」）----

// 当轮口径（lib/lark-wave WAVE_PLAN_VERSION 6 起）写下的、跑完了的轮
const ROUND_VERSION = 6
const FINAL = new Set(['green', 'fixing', 'stuck'])
const stampOf = (wave) => Date.parse(wave?.finishedAt || wave?.startedAt || '') || 0

/**
 * 部署的就是哪一轮验过的代码：那轮验的提交就是部署提交（解完冲突直接推的），或部署提交（GitLab 合 MR 出的合并提交）的第二个父提交是那轮的需求分支提交。
 * git.resolve(ref) → 提交号 | null（拿第二个父提交）。找不到返回 null（说了不等、收口还没跑完就发了，或 11-26 之前的旧轮）。纯函数（git 注入）。
 */
export const shippedWaveOf = ({ waves = [], deployCommit, git = null }) => {
  const parent = git?.resolve?.(`${deployCommit}^2`) || null
  return waves
    .filter((wave) => (wave?.version || 0) >= ROUND_VERSION && FINAL.has(wave.status) && (wave.commit === deployCommit || (parent && (wave.head === parent || wave.commit === parent))))
    .sort((a, b) => stampOf(b) - stampOf(a))[0] || null
}

/**
 * 找到了发出去的那轮：计划里那轮验过的记 localVerified（只核部署）；那轮记了要部署后补验的（环境问题没验到、本地没跑成、只在部署后跑）
 * 和碰部署形态文件的照跑；当轮要补验、计划没挑到的（新写的 spec 还没登记关联文件）也补上；其余是没动过的历史用例，不复测（notRetested）。纯函数。
 */
export const splitByShippedWave = ({ plan, view, env, wave }) => {
  const cases = new Map((view?.cases || []).map((item) => [item.key, item]))
  const post = new Set(wave.postDeploy || [])
  const results = specResultsOf(wave)
  const where = wave.onto && wave.head && wave.head !== wave.commit ? `${String(wave.head).slice(0, 8)} 合进环境（${String(wave.onto).slice(0, 8)}）的结果` : String(wave.commit).slice(0, 8)
  const keep = []
  const localVerified = []
  const notRetested = []
  for (const item of plan?.run || []) {
    const files = [...(cases.get(item.key)?.files || []), ...(item.matched || [])]
    if (post.has(item.spec) || touchesDeployRisk(files)) keep.push(item)
    else if (results[item.spec] === 'passed') localVerified.push({ ...item, note: `本地连 ${env} 已验（发版前自测在 ${where} 上绿），部署的就是这份代码` })
    else notRetested.push({ ...item, note: '不是这轮改的用例，发之后不复测' })
  }
  for (const spec of post) {
    if (keep.some((item) => item.spec === spec)) continue
    const key = /^bug-(\d+)/.exec(spec) ? `BUG-${/^bug-(\d+)/.exec(spec)[1]}` : spec
    keep.push({ key, spec, reason: 'post-deploy', matched: [], note: '发版前没验到，部署后补验' })
  }
  const specs = [...new Set(keep.map((item) => item.spec))]
  return { plan: { ...(plan || {}), run: keep, specs }, localVerified, notRetested }
}
