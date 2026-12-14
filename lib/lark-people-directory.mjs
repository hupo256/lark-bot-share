/**
 * 人员名录：谁是谁（名字 / open_id / 角色 / 别名）、谁在哪个需求担什么角色——数据只在这里读写（aven 11-26：「同类逻辑、配置，只写一份，再由多处调用」）。
 * 11-26 前同一类数据散成四份配置（ownerMap 名字→open_id、memberRoles 名字或 open_id→角色（两种形状）、projectOwners 需求→角色→人、
 * projectProducts 需求→产品）加 runtime/people.json 画像，各处各读各的。现在两个来源、一个形状：
 *   · 配置 config.people（aven 写的）：{ 名字: { openId?, role?, projects?: { 需求号 | "*": 角色 }, aliases?: [], internal? } }；
 *   · runtime/people.json（bot 累积的）：{ open_id: { openId, name, role, projects?, 画像字段… } }——@ 里学到的名字、找过 bot 的人、
 *     aven 答过的「需求 X 的后端是谁」（rememberHolder）。
 * 同一个人（open_id 相同）两边合成一条：配置写的字段优先，学到的显示名进别名，projects 合并（同一需求配置优先）。
 * projects 的值两种形状（aven 12-01 BUG-8370：Felix 是 App 端，名录里没登记，被当成后端 @ 了）：
 *   · 字符串「后端」——aven 写的 / 答过的（rememberHolder），最高，项目群同步不动它；
 *   · { role, source: 'group', evidence: om_…, at }——从项目群里项目管理发的排期 / 人员调整读出来的（lib/lark-project-roster），每次按需求整体重写。
 * 角色认不出就是认不出：不拿部门、结论去推，问 aven（aven 12-01：「不清楚某个人员，直接问我，不要猜」）。
 * 角色词表（ROLES：后端 / 前端 / 产品 / App / H5 / 测试 / 运维 / 设计，及各自在 bug 表「涉及端口」里对应的端）也只在这里一份。
 * 按名字 / 角色找人（含通讯录、PRD 产品）在 lib/lark-people（查找层）；这里只放数据与纯查询。
 * node --test 下没显式给 path 时不落盘（单测不把假人写进真实运行态）。
 */

import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { larkRuntimeDir } from './lark-paths.mjs'
import { withFileLock, writeFileAtomic } from './lark-fs.mjs'

export const PEOPLE_PATH = join(larkRuntimeDir, 'people.json')
const TOPICS_MAX = 10

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isOpenId = (value) => String(value || '').startsWith('ou_')
const text = (value) => (typeof value === 'string' ? value.trim() : '')

// 角色：规范名 → 别名（小写比对）与 bug 表「涉及端口」里的端（没有对应端的为 null：产品 / 测试 / 运维 / 设计不改端口）。
export const ROLES = Object.freeze({
  后端: { aliases: ['后端', 'be', '服务端', 'server', '接口'], port: 'BE' },
  前端: { aliases: ['前端', 'web', 'fe', 'web rd'], port: 'Web' },
  App: { aliases: ['app', '客户端', 'ios', 'android', '安卓'], port: 'App' },
  H5: { aliases: ['h5'], port: 'H5' },
  产品: { aliases: ['产品', 'pm', '产品经理'], port: null },
  测试: { aliases: ['测试', 'qa'], port: null },
  运维: { aliases: ['运维', 'ops'], port: null },
  设计: { aliases: ['设计', 'ui', 'ux'], port: null },
  // 项目管理（Wendy / Ruth Lane）：在项目群发排期、调人员，项目分工表从他们的消息读（lib/lark-project-roster）。
  项目管理: { aliases: ['项目管理', '项目经理'], port: null },
})
const ROLE_SUFFIX_RE = /(?:同学|负责人|同事)$/
// 业务前缀（「现货后端」「活动落地页后端」）：去掉后再认角色词。
const ROLE_PREFIX_RE = /^(?:现货|合约|活动(?:落地页)?|资金|增长|后台)\s*/

// 一个角色串拆段：「后端 / 运维」「产品（PM）」（括注当成并列的一段）→ 每段去业务前缀和「同学 / 负责人」后的小写串。
const roleParts = (label) => String(label || '').replace(/[（(]([^（）()]*)[）)]/g, '/$1').split(/\s*[\/／、,，]\s*/)
  .map((part) => part.trim().replace(ROLE_SUFFIX_RE, '').replace(ROLE_PREFIX_RE, '').trim().toLowerCase())
  .filter(Boolean)
const roleOfPart = (part) => Object.keys(ROLES).find((role) => ROLES[role].aliases.includes(part)) || null
// 一个角色串 → 规范角色列表（「后端 / 运维」「现货后端同学」「PM」「产品（PM）」）；认不出的段不算。整段比对，不做包含匹配。
export const rolesOf = (label) => [...new Set(roleParts(label).map(roleOfPart).filter(Boolean))]
// 整个串都是角色词（不是人名）：每一段都认得出角色。「后端（oakley）」不是。
export const isRoleLabel = (label) => {
  const parts = roleParts(label)
  return parts.length > 0 && parts.every((part) => roleOfPart(part))
}
export const portOfRole = (role) => ROLES[role]?.port || null
// 端 → 规范角色（BE → 后端、Web → 前端）；认不出的端（后台前端这类不在角色表里的）null。
export const roleOfPort = (port) => {
  const name = String(port || '').trim().toLowerCase()
  return (name && Object.keys(ROLES).find((role) => ROLES[role].port?.toLowerCase() === name)) || null
}

// projects 里一个需求的值 → 角色串（两种形状见文件头）；没有 / 认不出空串。
export const projectRoleOf = (value) => (typeof value === 'string' ? value : isPlainObject(value) ? text(value.role) : '')
// 这个值是 aven 定的（字符串形状，或 source 不是 group 的对象）：项目群同步不覆盖。
const isPrincipalSet = (value) => (typeof value === 'string' ? Boolean(value.trim()) : isPlainObject(value) && value.source !== 'group' && Boolean(text(value.role)))

// ── runtime/people.json ────────────────────────────────────
export const loadPeople = ({ path = PEOPLE_PATH } = {}) => {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return isPlainObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}
// 原子写 tmp+rename、0600（群里人名与聊的内容不该 world-readable）。
const savePeople = (people, file) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileAtomic(file, JSON.stringify(people, null, 2))
}
const writable = (path) => (path || (process.env.NODE_TEST_CONTEXT ? null : PEOPLE_PATH))

// 记一笔找过 bot 的人（upsert）：问过几次 +1、最近见到、主题新的在前最多 10 个（同主题去重）。角色不在这里记（配置里写的读时合并）。
// project：那张单的需求号（task.project），记在主题上给私聊定需求用（lib/lark-project-candidates peer 来源），没有就不记这个键；旧数据不迁移。
export const notePerson = ({ openId, name = null, topic = null, project = null, chatId = null, taskId = null, now = Date.now(), path } = {}) => {
  const file = writable(path)
  if (!openId || !file) return null
  return withFileLock(file, () => notePersonLocked({ openId, name, topic, project, chatId, taskId, now, file }))
}
// 名录 gateway（入口学名字、记找过 bot 的人）和 worker（问 aven 的回答记进来）都写：读改写在文件锁里（lib/lark-fs withFileLock）。
const notePersonLocked = ({ openId, name, topic, project, chatId, taskId, now, file }) => {
  const people = loadPeople({ path: file })
  const prev = isPlainObject(people[openId]) ? people[openId] : {}
  const at = new Date(now).toISOString()
  const cleanTopic = text(topic).slice(0, 60) || null
  const cleanProject = text(project)
  const topics = Array.isArray(prev.topics) ? prev.topics.filter((item) => item?.topic && item.topic !== cleanTopic) : []
  const entry = {
    ...prev,
    openId,
    name: name || prev.name || null,
    role: prev.role || null,
    askedCount: (Number(prev.askedCount) || 0) + 1,
    firstSeenAt: prev.firstSeenAt || at,
    lastSeenAt: at,
    lastChatId: chatId || prev.lastChatId || null,
    lastTaskId: taskId || prev.lastTaskId || null,
    topics: (cleanTopic ? [{ topic: cleanTopic, at, taskId: taskId || null, ...(cleanProject ? { project: cleanProject } : {}) }, ...topics] : topics).slice(0, TOPICS_MAX),
  }
  people[openId] = entry
  savePeople(people, file)
  return entry
}

// 名字从群消息的 @ 里学（aven 11-16）：事件不带发送人名字，别人 @ 谁时带着那人的名字，记进名录（只补 / 更新名字）。
// 进程内按文件缓存见过的名字：绝大多数消息 @ 的都是见过的人，不为它们读盘。skip：不记的 open_id（bot 自己）。返回这次新记 / 改了几个。
const nameCache = new Map()
export const noteMentionNames = ({ mentions = [], skip = [], path, now = Date.now() } = {}) => {
  const file = writable(path)
  if (!file) return 0
  const named = mentions.filter((mention) => isOpenId(mention?.id) && !skip.includes(mention.id) && text(mention.name))
  if (!named.length) return 0
  if (!nameCache.has(file)) nameCache.set(file, new Map(Object.values(loadPeople({ path: file })).map((person) => [person?.openId, person?.name])))
  const known = nameCache.get(file)
  const fresh = named.filter((mention) => known.get(mention.id) !== text(mention.name))
  if (!fresh.length) return 0
  withFileLock(file, () => {
    const people = loadPeople({ path: file })
    const at = new Date(now).toISOString()
    for (const mention of fresh) {
      const prev = isPlainObject(people[mention.id]) ? people[mention.id] : { openId: mention.id, role: null, askedCount: 0, firstSeenAt: at, topics: [] }
      people[mention.id] = { ...prev, name: text(mention.name) }
      known.set(mention.id, text(mention.name))
    }
    savePeople(people, file)
  })
  return fresh.length
}

// 记下「需求 project 的 role 是这个人」（aven 回答了 bot 的提问 / 别处定下来的）：之后同一问题不再问。返回写下的那条；node --test 下没给 path 不落盘。
export const rememberHolder = ({ project, role, openId, name = null, path, now = Date.now() } = {}) => {
  const file = writable(path)
  const [canonical] = rolesOf(role)
  if (!file || !project || !canonical || !isOpenId(openId)) return null
  return withFileLock(file, () => {
    const people = loadPeople({ path: file })
    const prev = isPlainObject(people[openId]) ? people[openId] : { openId, role: null, askedCount: 0, firstSeenAt: new Date(now).toISOString(), topics: [] }
    people[openId] = { ...prev, name: prev.name || name || null, projects: { ...(isPlainObject(prev.projects) ? prev.projects : {}), [project]: canonical } }
    savePeople(people, file)
    return people[openId]
  })
}

// 记下「这个人的常任角色是 role」（aven 纠错时亲口说的，lib/lark-self-fix-correction 把纠错单的人员提议搬进来）：写 runtime/people.json 那条的 role，
// 带 roleVia（出处：纠错单 id）/ roleAt。常任角色是「写明的」那一层：读时比项目群读出的需求角色优先（roleOfPerson / holdersInDirectory）。
// 配置 people 里写了角色的人以配置为准（同样是 aven 写的，读时合并配置优先）。返回写下的那条；node --test 下没给 path 不落盘。
export const rememberRole = ({ openId, role, name = null, via = null, path, now = Date.now() } = {}) => {
  const file = writable(path)
  const [canonical] = rolesOf(role)
  if (!file || !canonical || !isOpenId(openId)) return null
  return withFileLock(file, () => {
    const people = loadPeople({ path: file })
    const at = new Date(now).toISOString()
    const prev = isPlainObject(people[openId]) ? people[openId] : { openId, role: null, askedCount: 0, firstSeenAt: at, topics: [] }
    people[openId] = { ...prev, name: prev.name || text(name) || null, role: canonical, roleAt: at, ...(via ? { roleVia: String(via) } : {}) }
    savePeople(people, file)
    return people[openId]
  })
}

/**
 * 一个需求的分工按项目群读出的结果整体重写（lib/lark-project-roster）：holders [{ openId, name, role, evidence }]。
 * 名录里这个需求原来是项目群来的、这次不在 holders 里的删掉（换人 / 退群）；aven 定的（isPrincipalSet）一律不动、也不被盖。
 * 返回 [{ openId, name, from, to }]（from / to 为角色或 null），没变化空数组。node --test 下没给 path 不落盘。
 */
export const writeProjectRoster = ({ project, holders = [], path, now = Date.now() } = {}) => {
  const file = writable(path)
  if (!file || !project) return []
  return withFileLock(file, () => {
    const people = loadPeople({ path: file })
    const at = new Date(now).toISOString()
    const next = new Map(holders.filter((h) => isOpenId(h?.openId) && rolesOf(h.role).length).map((h) => [h.openId, h]))
    const changes = []
    for (const [openId, person] of Object.entries(people)) {
      const value = isPlainObject(person?.projects) ? person.projects[project] : undefined
      if (value === undefined || isPrincipalSet(value) || next.has(openId)) continue
      const { [project]: _gone, ...rest } = person.projects
      people[openId] = { ...person, projects: rest }
      changes.push({ openId, name: person.name || null, from: projectRoleOf(value) || null, to: null })
    }
    for (const [openId, h] of next) {
      const prev = isPlainObject(people[openId]) ? people[openId] : { openId, name: text(h.name) || null, role: null, askedCount: 0, firstSeenAt: at, topics: [] }
      const projects = isPlainObject(prev.projects) ? prev.projects : {}
      if (isPrincipalSet(projects[project])) continue
      const role = rolesOf(h.role)[0]
      const old = projects[project]
      if (projectRoleOf(old) === role && old?.evidence === (h.evidence || null)) continue
      people[openId] = { ...prev, name: prev.name || text(h.name) || null, projects: { ...projects, [project]: { role, source: 'group', evidence: h.evidence || null, at } } }
      if (projectRoleOf(old) !== role) changes.push({ openId, name: people[openId].name, from: projectRoleOf(old) || null, to: role })
    }
    savePeople(people, file)
    return changes
  })
}

// ── 合并后的名录 ─────────────────────────────────────────
// 没传 people 时读运行态那份；node --test 下读空（单测不受本机真实名录影响，和写盘同口径）。
const defaultPeople = () => (process.env.NODE_TEST_CONTEXT ? {} : loadPeople())

// 配置一条 → 名录形状。名字是配置的键。
const fromConfig = ([name, raw]) => {
  const entry = isPlainObject(raw) ? raw : {}
  return {
    name: text(name),
    openId: isOpenId(entry.openId) ? entry.openId : null,
    role: text(entry.role) || null,
    projects: isPlainObject(entry.projects) ? { ...entry.projects } : {},
    aliases: Array.isArray(entry.aliases) ? entry.aliases.map(text).filter(Boolean) : [],
    internal: entry.internal === true,
    source: 'config',
  }
}

// [{ name, openId, role, projects, aliases, internal }]：配置的人在前（有 open_id 的合进学到的那条），学到的其余人在后。
export const directoryOf = ({ config = {}, people = defaultPeople() } = {}) => {
  const learned = new Map(Object.values(isPlainObject(people) ? people : {}).filter((p) => isPlainObject(p) && isOpenId(p.openId)).map((p) => [p.openId, p]))
  const entries = Object.entries(isPlainObject(config?.people) ? config.people : {}).map(fromConfig).filter((entry) => entry.name)
  for (const entry of entries) {
    const seen = entry.openId ? learned.get(entry.openId) : null
    if (!seen) continue
    learned.delete(entry.openId)
    if (text(seen.name) && text(seen.name) !== entry.name) entry.aliases = [...new Set([...entry.aliases, text(seen.name)])]
    entry.role = entry.role || text(seen.role) || null
    entry.projects = { ...(isPlainObject(seen.projects) ? seen.projects : {}), ...entry.projects }
  }
  for (const seen of learned.values()) {
    entries.push({ name: text(seen.name), openId: seen.openId, role: text(seen.role) || null, projects: isPlainObject(seen.projects) ? { ...seen.projects } : {}, aliases: [], internal: false, source: 'learned' })
  }
  return entries
}

const namesOf = (entry) => [entry.name, ...entry.aliases].filter(Boolean)

// 名字（或别名）完全一样的人：先认大小写也一样的，再不分大小写。没有 / 没 open_id 返回 null。
export const personByName = (name, { config = {}, people } = {}) => {
  const wanted = text(name)
  if (!wanted) return null
  const dir = directoryOf({ config, people }).filter((entry) => entry.openId)
  return dir.find((entry) => namesOf(entry).includes(wanted)) || dir.find((entry) => namesOf(entry).some((n) => n.toLowerCase() === wanted.toLowerCase())) || null
}
export const personByOpenId = (openId, { config = {}, people } = {}) => (isOpenId(openId) ? directoryOf({ config, people }).find((entry) => entry.openId === openId) || null : null)

// open_id → 名字（配置里的叫法优先，其次学到的显示名）；查不到 null（不编）。
export const personName = (openId, { config = {}, people } = {}) => personByOpenId(openId, { config, people })?.name || null

// 「名字（角色）」/「名字」/「未登记成员（ou_…）」：角色用配置 / 名录里写的（需求里担的角色不算，那是按需求的）。
export const describePerson = (openId, { config = {}, people } = {}) => {
  const entry = personByOpenId(openId, { config, people })
  if (!entry?.name) return `未登记成员（${openId || '?'}）`
  return entry.role ? `${entry.name}（${entry.role}）` : entry.name
}

// 一个人在各需求里担过的角色（规范名，去重；exceptProject 不算这个需求自己的）。项目分工表做多了，谁是谁就学全了（aven 12-01）。
export const learnedRolesOf = (entry, { exceptProject = null } = {}) => [...new Set(Object.entries(entry?.projects || {})
  .filter(([key]) => key !== exceptProject && key !== '*').flatMap(([, value]) => rolesOf(projectRoleOf(value))))]

// 名录里一个人在需求 key 下登记的角色（规范名列表，没有为空），按来源排先后：aven 定的（isPrincipalSet）> 写明的常任角色（配置 / aven 纠正过的，rememberRole）>
// 项目群读出的（source=group）。项目群那份是模型从排期里读的，和写明的常任角色对不上时让给常任角色（aven 12-01「Quinn 的确是产品」：
// 群里一句「验收完通知一声」读不准，他说了是产品就是产品）。
const projectRolesIn = (entry, key) => {
  const value = entry?.projects?.[key]
  const roles = rolesOf(projectRoleOf(value))
  if (!roles.length || isPrincipalSet(value)) return roles
  const standing = rolesOf(entry.role)
  return standing.length ? standing : roles
}

// 一个人在某需求里担什么角色（规范名）：需求里登记的（项目群读出的让给写明的常任角色，见 projectRolesIn）→ 写明的常任角色 → 别的需求里一直是同一个角色（只有一个才算）；
// 都没有 null（不猜，调用方去问）。
export const roleOfPerson = ({ openId, project = null, config = {}, people } = {}) => {
  const entry = personByOpenId(openId, { config, people })
  if (!entry) return null
  const learned = learnedRolesOf(entry)
  return (project ? projectRolesIn(entry, project)[0] : null) || rolesOf(entry.role)[0] || (learned.length === 1 ? learned[0] : null)
}

// 需求 project 里担 role 的人（名录里登记过的）：[{ id, name }]。只认登记的，不拿「常任后端」去猜某个需求的后端。
// 所有需求都是同一个人的角色（运维这类）登记成 projects: { "*": 角色 }：需求里单独登记了的优先，没有才用通配；没给需求只看通配。
export const holdersInDirectory = ({ project = null, role, config = {}, people } = {}) => {
  const wanted = new Set(rolesOf(role))
  if (!wanted.size) return []
  const dir = directoryOf({ config, people }).filter((entry) => entry.openId)
  const pick = (key) => dir.filter((entry) => projectRolesIn(entry, key).some((r) => wanted.has(r))).map((entry) => ({ id: entry.openId, name: entry.name }))
  const specific = project ? pick(project) : []
  return specific.length ? specific : pick('*')
}

// 配置里登记的人的名字（含别名，有 open_id 的）：正文里提到他们时 @（lib/lark-people resolveAskTargets）。
// 只认 aven 配的人：bot 学到的显示名不在这里扫（短名字会撞上普通词，原来 ownerMap 也只有配的人）。
export const knownNames = ({ config = {}, people } = {}) => directoryOf({ config, people }).filter((entry) => entry.source === 'config' && entry.openId).flatMap(namesOf)

// 内部名单（前端同事 + 负责人本人的名字 / 别名，配置里 internal: true 的人）：不找他们要材料（lib/lark-blocked-ask）。
export const internalNames = ({ config = {} } = {}) => Object.entries(isPlainObject(config?.people) ? config.people : {}).map(fromConfig).filter((entry) => entry.internal).flatMap(namesOf)

// 项目管理的人（常任角色「项目管理」，配置 people 里登记：Wendy / Ruth Lane）：open_id 列表。项目分工表只读他们发的排期 / 调整（lib/lark-project-roster）。
export const projectManagerIds = ({ config = {}, people } = {}) => directoryOf({ config, people }).filter((e) => e.openId && rolesOf(e.role).includes('项目管理')).map((e) => e.openId)
