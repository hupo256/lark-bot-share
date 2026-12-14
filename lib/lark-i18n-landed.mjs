/**
 * 文案 key 进没进语言包（i18n_landed 事件，按事项认的在等单，aven 12-09，docs/plan/plan-subject-waits-2026-12-09.md 4f）：
 * 「我找下翻译」许了下文、等的是某个文案 key 补齐——翻译没说话、直接把 key 加进语言包合进主分支，也要算等到了。
 * 看 acme-web 远端主分支（lib/lark-git-committed BASE_REF，默认 origin/online：Tolgee 的翻译由 Jenkins 每晚约 01:00 直接提交到 online，
 * 再流到 dev / test / pre），各应用 src/i18n/locales/<语种>/<命名空间>.json：
 *   · key 的写法同 lib/lark-i18n-keys（ns:a.b / ns.a.b / a.b）；
 *   · 用到它的应用（任一语种里有这个 key 的应用 + 命名空间）里，有这个命名空间文件的每个语种都有非空字符串值，才算进了（landed）；一个语种都没有 = 还没加。
 *
 * 接入点：网关挂起催办那一盘（lib/lark-parked-reminder remindParkedTasks，每 15 分钟，紧跟 watchSubjectBugs）调 watchSubjectI18n：
 * 开着的在等单里有文案 key 才动 git——fetch 一次 origin online（失败只记日志、照本机引用读），再 readI18nLanded。
 * git 走 lib/lark-git-committed runGit（异步 execFile + 超时，网关子进程白名单里的那个），在 consumerRoot（acme-web）里跑。
 * 算等到了 = 基线翻转：每张单记上次看到的（sessionWait.i18nSeen[key] = landed），第一次看只记不发（登记时就已经齐了的，等的多半不是它）；
 * 有单上次记的是没齐、这次齐了，才按 key 发一条 i18n_landed 事件（lib/lark-subject-waits publishSubjectEvent，按精确键扇给所有等这个 key 的单，
 * ref 按 key，同一张单只记一笔）。翻译每晚才进，所以最长要等到第二天。
 */
import { BASE_BRANCH, BASE_REF, BASE_REMOTE, runGit } from './lark-git-committed.mjs'
import { consumerRoot } from './lark-paths.mjs'
import { isSubjectWait, publishSubjectEvent, subjectsOfWait } from './lark-subject-waits.mjs'
import { isParked } from './lark-task-status.mjs'

const LOCALE_FILE_RE = /^(?:apps|packages)\/([^/]+)\/src\/i18n\/locales\/([^/]+)\/([^/]+)\.json$/

/** ls-tree 的一行路径 → { app, locale, ns, path }；不是语言包返回 null。纯函数。 */
export const localeFileOf = (path) => {
  const m = LOCALE_FILE_RE.exec(String(path || '').trim())
  return m ? { app: m[1], locale: m[2], ns: m[3], path: String(path).trim() } : null
}

/** key 的几种读法：[{ ns | null, path }]（ns:a.b 只有一种；ns.a.b 既可能是命名空间 ns 下的 a.b，也可能是不带命名空间的整串）。纯函数。 */
export const i18nKeyReadings = (key) => {
  const raw = String(key || '').trim()
  if (!raw) return []
  const colon = raw.indexOf(':')
  if (colon > 0) return [{ ns: raw.slice(0, colon), path: raw.slice(colon + 1) }]
  const dot = raw.indexOf('.')
  return dot > 0 ? [{ ns: raw.slice(0, dot), path: raw.slice(dot + 1) }, { ns: null, path: raw }] : []
}

/** json 里 path 那个值（先按嵌套找，再认扁平写的带点 key）。纯函数。 */
export const i18nValueAt = (json, path) => {
  if (!json || typeof json !== 'object') return undefined
  if (Object.hasOwn(json, path)) return json[path]
  let cur = json
  for (const part of String(path).split('.')) {
    if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined
    cur = cur[part]
  }
  return cur
}
const hasValue = (value) => typeof value === 'string' && value.trim() !== ''

/**
 * 这个 key 进没进（纯函数）。files = [{ app, locale, ns, json }]（读到的语言包）。
 * 返回 { landed, groups: [{ app, ns, missing: [语种] }] }：groups = 用到这个 key 的应用 + 命名空间；每组要齐的语种 = 这个应用里有这个命名空间文件的语种
 *（整个命名空间文件都没有的语种是这个应用没做那个语种的这一块，回落别的语种，不算缺——acme-web 里 admin 的 id-ID 就没有 common.json）。
 * landed = 至少一组、且每组都不缺。
 */
export const i18nLandedOf = ({ key, files = [] }) => {
  const groups = new Map()
  for (const { ns, path } of i18nKeyReadings(key)) {
    for (const file of files) {
      if ((ns && file.ns !== ns) || !hasValue(i18nValueAt(file.json, path))) continue
      const id = `${file.app}\u0000${file.ns}\u0000${path}`
      if (!groups.has(id)) groups.set(id, { app: file.app, ns: file.ns, path })
    }
  }
  const out = [...groups.values()].map(({ app, ns, path }) => ({
    app,
    ns,
    missing: files.filter((f) => f.app === app && f.ns === ns && !hasValue(i18nValueAt(f.json, path))).map((f) => f.locale).sort(),
  }))
  return { landed: out.length > 0 && out.every((g) => !g.missing.length), groups: out }
}

/** 开着的按事项认的在等单里等的文案 key：Map<key, wait[]>。纯函数。 */
export const subjectI18nWaitsOf = (tasks = []) => {
  const out = new Map()
  for (const wait of tasks) {
    if (!isSubjectWait(wait) || !isParked(wait.status)) continue
    for (const subject of subjectsOfWait(wait)) {
      if (subject.type !== 'i18n') continue
      const list = out.get(subject.key) || []
      if (!list.includes(wait)) out.set(subject.key, [...list, wait])
    }
  }
  return out
}

/** 开着的按事项认的在等单里等的文案 key（去重）。纯函数。 */
export const subjectI18nKeysOf = (tasks = []) => [...subjectI18nWaitsOf(tasks).keys()]

/** 进了的 key → i18n_landed 事件（每个 key 一条；ref 按 key，同一个 key 在等单上只记一笔）。纯函数。 */
export const i18nLandedEvents = ({ results, ref = BASE_REF, now = Date.now() }) => [...(results instanceof Map ? results : new Map(Object.entries(results || {})))]
  .filter(([, result]) => result?.landed)
  .map(([key, result]) => ({
    source: 'i18n_landed',
    subjects: [{ type: 'i18n', key }],
    verdict: 'done',
    evidence: `文案 key ${key} 已经进了 ${ref} 的语言包（${result.groups.map((g) => `${g.app}/${g.ns}`).join('、')}，各语种都有值）`,
    ref: `i18n_landed:${key}`,
    at: new Date(now).toISOString(),
  }))

/**
 * 读到的结果对这几张在等单意味着什么（纯函数）。waits = 任务列表（只看开着的按事项认的在等单），results = Map<key, { landed, groups }>（没读到的 key 不在里面）。
 * 返回 { seen: [{ wait, key, landed }]（要记的基线：第一次看到 / 变了）, events: i18n_landed 事件（每个翻转了的 key 一条）, keys: [{ key, landed, event, why }] }。
 * 翻转 = 有单上次记的是 false、这次 landed；第一次看（没记过）只记不发，登记时就齐了的不算。
 */
export const planI18nEvents = ({ waits = [], results, ref = BASE_REF, now = Date.now() }) => {
  const got = results instanceof Map ? results : new Map(Object.entries(results || {}))
  const seen = []
  const flipped = new Map()
  const keys = []
  for (const [key, list] of subjectI18nWaitsOf(waits)) {
    const result = got.get(key)
    if (!result) {
      keys.push({ key, landed: null, event: false, why: '没读到' })
      continue
    }
    const landed = Boolean(result.landed)
    let transitioned = false
    for (const wait of list) {
      const known = wait.sessionWait?.i18nSeen?.[key]
      if (known !== landed) seen.push({ wait, key, landed })
      if (known === false && landed) transitioned = true
    }
    if (transitioned) flipped.set(key, result)
    keys.push({ key, landed, event: transitioned, why: transitioned ? null : landed ? '登记前就齐了 / 已经报过' : '还没齐' })
  }
  return { seen, events: i18nLandedEvents({ results: flipped, ref, now }), keys }
}

const gitOk = (out) => out && (out.status === 0 || out.code === 0 || out.ok === true)

/**
 * 读远端主分支上的语言包、判这几个 key（异步，只读本机引用，不 fetch）。git(args) → { status, stdout }（调用方注入，在 acme-web 里跑）。
 * 只读这几个 key 可能落的命名空间文件（不带命名空间的读法要读全部）。返回 { ok, results: Map<key, { landed, groups }>, reason? }。
 */
export const readI18nLanded = async ({ keys = [], git, ref = BASE_REF }) => {
  if (!keys.length) return { ok: true, results: new Map() }
  if (typeof git !== 'function') return { ok: false, reason: '没有 git', results: new Map() }
  const listed = await git(['ls-tree', '-r', '--name-only', ref, '--', 'apps', 'packages'])
  if (!gitOk(listed)) return { ok: false, reason: `读不到 ${ref} 的文件列表`, results: new Map() }
  const all = String(listed.stdout || '').split('\n').map(localeFileOf).filter(Boolean)
  const readings = keys.flatMap(i18nKeyReadings)
  // 不带命名空间的读法：先用 git grep 按最后一段缩小到含它的文件（退出码 1 = 哪都没有），不把几百个语言包全读一遍。
  const grepped = new Set()
  for (const segment of [...new Set(readings.filter((r) => !r.ns).map((r) => r.path.split('.').at(-1)))]) {
    const hit = await git(['grep', '-l', '-F', '-e', `"${segment}"`, ref, '--', 'apps', 'packages'])
    for (const line of String(hit?.stdout || '').split('\n')) if (line.startsWith(`${ref}:`)) grepped.add(line.slice(ref.length + 1).trim())
  }
  const wanted = all.filter((file) => grepped.has(file.path) || readings.some((r) => r.ns === file.ns))
  const files = []
  for (const file of wanted) {
    const shown = await git(['show', `${ref}:${file.path}`])
    if (!gitOk(shown)) continue
    try {
      files.push({ ...file, json: JSON.parse(String(shown.stdout || '')) })
    } catch {
      // 读坏的文件当没有
    }
  }
  return { ok: true, results: new Map(keys.map((key) => [key, i18nLandedOf({ key, files })])) }
}

// runGit 返回 stdout 或 null（出错 / 非零退出）→ readI18nLanded 要的 { status, stdout }。
const gitAt = (root) => async (args) => {
  const stdout = await runGit(root, args)
  return stdout == null ? { status: 1, stdout: '' } : { status: 0, stdout }
}

/**
 * 网关那一盘：开着的在等单里有文案 key 才 fetch 一次、读语言包、记基线（sessionWait.i18nSeen）、翻转了的按 key 发 i18n_landed 事件。
 * 读失败只记日志。单测进程没注入 git 不真去跑。返回 [{ key, landed, event: bool, why }]。
 */
export const watchSubjectI18n = async ({ config = {}, store, now = Date.now(), deps = {} }) => {
  const tasks = store?.list?.() || []
  const keys = [...subjectI18nWaitsOf(tasks).keys()]
  if (!keys.length) return []
  if (!deps.git && process.env.NODE_TEST_CONTEXT) return []
  const git = deps.git || gitAt(consumerRoot)
  const publish = deps.publish || publishSubjectEvent
  const ref = deps.ref || BASE_REF
  const fetched = await git(['fetch', '-q', BASE_REMOTE, BASE_BRANCH])
  if (!gitOk(fetched)) console.warn(`[lark-gateway] 在等单的文案 key：fetch ${BASE_REF} 没成，照本机引用读`)
  const read = await readI18nLanded({ keys, git, ref })
  if (!read.ok) {
    console.warn(`[lark-gateway] 在等单的文案 key 没读成（下一盘再看）：${read.reason}`)
    return keys.map((key) => ({ key, landed: null, event: false, why: read.reason }))
  }
  const plan = planI18nEvents({ waits: tasks, results: read.results, ref, now })
  const touched = new Set()
  for (const { wait, key, landed } of plan.seen) {
    wait.sessionWait = { ...(wait.sessionWait || {}), i18nSeen: { ...(wait.sessionWait?.i18nSeen || {}), [key]: landed } }
    touched.add(wait)
  }
  for (const wait of touched) store.upsert(wait)
  for (const event of plan.events) {
    try {
      console.log(`[lark-gateway] 在等单等的文案 key：${event.evidence}，发 i18n_landed 事件`)
      await publish({ config, store, event, now })
    } catch (error) {
      console.warn(`[lark-gateway] 文案 key ${event.subjects[0].key} 的事件没发成（忽略）：${String(error?.message || error).slice(0, 160)}`)
    }
  }
  return plan.keys
}
