/**
 * 人：名字 / 角色 → 谁、「这条消息 @ 谁」只在这里定（aven 11-19 盘乌龙：@ 谁原来散在 23 处，各有各的找法；
 * 11-26：bug 转交、等人拍板找产品又各自找人，收回这里——「同类逻辑只写一份」）。数据（名录、角色词表）在 lib/lark-people-directory。
 *
 * 一个点名怎么找 open_id（resolvePerson），来源固定按这个顺序，前面找到就不往后：
 *   1. 本身就是 open_id（ou_）；
 *   2. 这条对话里说过话的人（task.contextPeople：话题 / 群里前面的消息、引用的消息里的人）；
 *   3. 名录（配置 people + runtime/people.json）里名字 / 别名完全一样的人（不分大小写），不做包含匹配；
 *   4. 纯角色（「后端」「产品同学」）：这单所在需求里担这个角色的人（holdersOf：名录登记的 → 通配 "*" 的 → 产品再看 PRD）；
 *   5. 通讯录（lib/lark-name-lookup：负责人身份搜，显示名完全一样的恰好一个才认）。
 * 都没找到 = 认不出：名字原样留在正文里（不是真 @），放进 unresolved 给调用方记日志——绝不猜一个人去 @。
 * 「角色（名字）」「名字（角色）」两种括注都拆开：括号里外的人名都当候选，角色词不当人名去查。
 *
 * 在它上面的几种「@ 谁」：
 *   · holdersOf          需求里担某角色的人（bug 转交给后端、等产品拍板拉产品进负责RD）；
 *   · resolveFollowUps   结论里的待跟进（执行器写的 followUps）每人一行；
 *   · resolveAskTargets  找人要东西（要材料 / 对接文档 / 联调阻塞）：点名的 + 正文里提到的认识的人，一个都没有才回落 @ 发起人；
 *   · mentionOf / mergedAskersOf  对着说的当事人（提问人、本轮续跑那句话的人、并入的提单人）；
 *   · waitsFrom / waitsOf  这单在等谁（task.waits：群里 @ 了谁、等他做什么）——催办催的是他，不是当初提单的人。
 * 负责人本人（config.notifyOpenId）不在群里 @——他看私信；内部名单（名录 internal 的人）里的人不找他们要材料。
 * 查通讯录（lookup）、读 PRD（readPrd）可注入，不传用默认（单测进程里默认不查通讯录）。
 */

import { internalNamePattern, nameIn } from './lark-blocked-ask.mjs'
import { defaultNameLookup } from './lark-name-lookup.mjs'
import { holdersInDirectory, isRoleLabel, knownNames, personByName, personName, roleOfPerson, rolesOf } from './lark-people-directory.mjs'

const isOpenId = (value) => String(value || '').startsWith('ou_')
const lookupOf = (lookup) => (lookup === undefined ? defaultNameLookup() : lookup)

// 一个点名拆成候选：names 当人名找（整串、括号外、括号里，去掉角色词）；roles 是其中认得出的规范角色（后端 / 产品…）。
export const splitPersonLabel = (label) => {
  const text = String(label || '').trim()
  const m = text.match(/^(.*?)\s*[（(]([^（）()]*)[）)]\s*$/)
  const parts = [...new Set((m ? [text, m[1].trim(), m[2].trim()] : [text]).filter(Boolean))]
  return { names: parts.filter((part) => !isRoleLabel(part)), roles: [...new Set(parts.filter(isRoleLabel).flatMap(rolesOf))] }
}

// open_id → 名字：本单上下文里见过的人（contextPeople）或名录，查不到返回 null（不编）。
export const nameOfOpenId = ({ openId, task = null, config = {}, people } = {}) => {
  if (!openId) return null
  const said = Object.entries(task?.contextPeople || {}).find(([, id]) => id === openId)
  return said ? said[0] : personName(openId, { config, people })
}

// PRD 正文里写的产品——版本记录「2026/9/20,v0.1,Lena / 产品,…」那种「名字 / 产品」，取第一个。没有返回 null。纯函数。
export const productNameInPrd = (text) => String(text || '').match(/(?:^|[,，|\s])([A-Za-z][\w.-]{0,30}|[一-龥]{2,6})\s*[/／]\s*产品(?:经理)?(?=[,，|\s]|$)/m)?.[1]?.trim() || null
// 默认读本机 PRD 缓存（懒加载：lark-work-context 依赖多，别让人员模块一 import 就拖进来）。
const defaultReadPrd = async (project) => {
  const { prdCacheDocsFor } = await import('./lark-work-context.mjs')
  const { readFileSync } = await import('node:fs')
  try {
    return readFileSync(prdCacheDocsFor(project)[0] || '', 'utf8')
  } catch {
    return ''
  }
}

// 需求 project 里担 role 的人 → [{ id, name }]：名录登记的（配置 people.projects / aven 答过的）→ 产品再看 PRD 版本记录。都没有返回 []（调用方去问，不猜）。
export const holdersOf = async ({ project = null, role, task = null, config = {}, people, lookup, readPrd = defaultReadPrd } = {}) => {
  const listed = holdersInDirectory({ project, role, config, people })
  if (listed.length || !project || !rolesOf(role).includes('产品')) return listed
  const name = productNameInPrd(await readPrd(project))
  if (!name) return []
  const person = await resolvePerson(name, { task, config, people, lookup })
  return person?.openId ? [{ id: person.openId, name }] : []
}

// 一个点名 → { name, openId, via }；空串返回 null；认不出 openId 为 null（name 原样）。via：open_id / context / directory / role / contact / null。
export const resolvePerson = async (label, { task = null, config = {}, people, lookup, readPrd } = {}) => {
  const text = String(label || '').trim()
  if (!text) return null
  if (isOpenId(text)) return { name: nameOfOpenId({ openId: text, task, config, people }) || '', openId: text, via: 'open_id' }
  const { names, roles } = splitPersonLabel(text)
  const contextEntries = Object.entries(task?.contextPeople || {}).filter(([, id]) => isOpenId(id))
  const said = names.map((name) => contextEntries.find(([key]) => key === name) || contextEntries.find(([key]) => key.toLowerCase() === name.toLowerCase())).find(Boolean)
  if (said) return { name: text, openId: said[1], via: 'context' }
  const known = names.map((name) => personByName(name, { config, people })).find(Boolean)
  if (known) return { name: known.name, openId: known.openId, via: 'directory' }
  if (!names.length && roles.length) {
    const [holder] = await holdersOf({ project: task?.project || null, role: roles.join('/'), task, config, people, lookup, readPrd })
    if (holder) return { name: holder.name || text, openId: holder.id, via: 'role' }
  }
  const search = lookupOf(lookup)
  for (const name of search ? names : []) {
    const openId = await search(name)
    if (isOpenId(openId)) return { name: text, openId, via: 'contact' }
  }
  return { name: text, openId: null, via: null }
}

// 对着说的当事人（提问人 / 发起人 / 本轮续跑那句话的人）→ { name, openId, items: [] }；不是 ou_（群 id / bot / 空）返回 null。
// 负责人本人不在群里 @（他看私信），allowPrincipal 时照给（出口回落直发时要让他知道是对他说的）。名字查不到留空：只 @、不编名字。
export const mentionOf = (openId, { task = null, config = {}, name = null, allowPrincipal = false } = {}) => {
  const id = String(openId || '')
  if (!isOpenId(id) || (!allowPrincipal && id === config?.notifyOpenId)) return null
  return { name: name ?? nameOfOpenId({ openId: id, task, config }) ?? '', openId: id, items: [] }
}

// 结论里的待跟进（执行器写的 followUps：[{ owner, items }]）→ { mentions: [{ name, openId, items }], unresolved: [名字] }。
// 认不出的留在 mentions 里（openId 为 null：文案照写「@名字：事项」，只是文字）；同一个人只留第一条。
// 负责人本人不在这里去掉：调用方把他的事项改进给他的私信（群里不 @ 他）。
export const resolveFollowUps = async ({ followUps = [], task = null, config = {}, lookup } = {}) => {
  const seen = new Set()
  const mentions = []
  const unresolved = []
  for (const item of followUps || []) {
    const person = await resolvePerson(item?.owner, { task, config, lookup })
    if (!person || (person.openId && seen.has(person.openId))) continue
    if (person.openId) seen.add(person.openId)
    else unresolved.push(person.name)
    mentions.push({ name: person.name, openId: person.openId, items: Array.isArray(item.items) ? item.items : [] })
  }
  return { mentions, unresolved }
}

// 正文里写的「@名字」（「要产品（@Megan）确认」）。
const AT_NAME_RE = /@([^\s@，,。；;：:（）()、「」<>]+)/g

// 写好的话里自己点的名（「@Toby.c 好的，那 11 就不造了」）→ [{ name, openId, items: [] }]，交给出口换成真 @。
// 11-23 PR-02418：执行器回 Toby.c 的那句写了「@Toby.c」，这单不是答疑型、交付层没给 mentions，出口只换 mentions 里有的名字，群里成了纯文字。
// 认法：发这条消息的人（task.operator + operatorName，名字完全一样）先认，其余按 resolvePerson；认不出的、负责人本人、已在 exclude 里的不返回（文字原样留着）。
// 例外：点的正是发问人、而发问人就是负责人本人（aven 自己在群里 @bot 问），照样换成真 @——11-25 审批群 aven 问文件导出的评分规则，
// 回话写了「@Aven.t」，按「负责人不 @」跳过，群里成了一段纯文字（也不是群里显示的「Aven」，真 @ 由飞书按群名片显示）。
// 「@」前面紧挨字母数字的不算（邮箱 aven@example.org）。
const WRITTEN_AT_RE = /(?<![\w.])@([^\s@，,。；;：:（）()、「」<>!！?？]+)/g
export const writtenMentionsOf = async ({ text = '', task = null, config = {}, exclude = [], lookup } = {}) => {
  const labels = [...new Set([...String(text || '').matchAll(WRITTEN_AT_RE)].map((m) => m[1].trim()).filter(Boolean))]
  const skipIds = new Set([config?.notifyOpenId, ...exclude.map((m) => m?.openId)].filter(Boolean))
  const skipNames = new Set(exclude.map((m) => m?.name).filter(Boolean))
  const out = []
  for (const label of labels) {
    if (skipNames.has(label)) continue
    const asker = isOpenId(task?.operator) && task?.operatorName === label
    const person = asker ? { openId: task.operator } : await resolvePerson(label, { task, config, lookup })
    if (!person?.openId) continue
    if (skipIds.has(person.openId) && !(asker && person.openId === config?.notifyOpenId && !out.some((m) => m.openId === person.openId) && !exclude.some((m) => m?.openId === person.openId))) continue
    skipIds.add(person.openId)
    out.push({ name: label, openId: person.openId, items: [] })
  }
  return out
}

/**
 * 找人要东西时 @ 谁（要材料 / 对接文档 / 联调阻塞）。返回 { mentions, unresolved, fallback }。
 *   named：点了名的（责任人 owner、结果里的 askTo）；text：发出去的那段话——里面提到的认识的人（名录里的名字不分大小写、
 *   上下文里的人大小写一致——免得 Max 撞上 max-width）和写了「@名字」的也算点名。
 *   内部名单、负责人本人不 @；按 open_id 去重；认不出的不 @（进 unresolved）。
 *   一个可 @ 的都没有 → 回落 @ 发起人（task.operator；fallback=true），发起人是负责人 / 不是人就谁也不 @。
 * items 原样挂在每个人上（文案按人列事项时用）。
 * livesite 10-22 真机：「要 Howard、Desmond 或测试 Graystone.z 给一个…」一个都没 @，当事人看不到不会补；
 * 11-17 PR-02418：三条分别要 Toby、Megan、oakley 答的，群里只 @ 了 Toby。
 */
export const resolveAskTargets = async ({ task = null, config = {}, named = [], text = '', items = [], lookup } = {}) => {
  const internal = internalNamePattern(config)
  const said = String(text || '')
  const labels = [
    ...(named || []),
    ...knownNames({ config }).filter((name) => name && nameIn(said, name)),
    ...Object.keys(task?.contextPeople || {}).filter((name) => name && nameIn(said, name, { caseSensitive: true })),
    ...[...said.matchAll(AT_NAME_RE)].map((m) => m[1]),
  ].map((name) => String(name || '').trim()).filter((name) => name && !(internal && internal.test(name)))
  const seen = new Set()
  const mentions = []
  const unresolved = []
  for (const label of [...new Set(labels)]) {
    const person = await resolvePerson(label, { task, config, lookup })
    if (!person.openId) unresolved.push(person.name)
    else if (person.openId !== config?.notifyOpenId && !seen.has(person.openId)) {
      seen.add(person.openId)
      mentions.push({ name: person.name, openId: person.openId, items })
    }
  }
  if (mentions.length) return { mentions, unresolved, fallback: false }
  const asker = mentionOf(task?.operator, { task, config })
  return { mentions: asker ? [{ ...asker, items }] : [], unresolved, fallback: Boolean(asker) }
}

// 并入的别人的消息（lark-task-merge appended / rerun_after_done 只记 mergedFrom、结论仍回原消息；分身资料包并进来的记 joinedAsks）：
// 本轮结论 @ 那些提单人（正文没点名的补在行首，lib/lark-group-exit renderMentions），否则他们只得到一句「收到」
//（11-03 静态 review R8 后半）。按 mergedFrom 去 store 取 operator：去重，排除负责人、本任务提单人、bot、已在 @ 里的（exclude）、非 ou_ 的、已清掉的。
// 还欠一轮重跑（rerunAfterDone）时这轮没带上补充，留给重跑那轮；已经 @ 过的（task.mergedNotified）不再 @。
export const mergedAskersOf = ({ task, store, config = {}, exclude = [] }) => {
  if (task?.rerunAfterDone === true) return []
  const notified = new Set(task?.mergedNotified || [])
  const skip = new Set([config.botOpenId, task?.operator, ...exclude.map((m) => m?.openId)].filter(Boolean))
  const out = []
  const take = (id, operator) => {
    const person = notified.has(id) ? null : mentionOf(operator, { task, config })
    if (!person || skip.has(person.openId)) return
    skip.add(person.openId)
    out.push(person)
  }
  for (const id of task?.mergedFrom || []) take(id, store?.get?.(id)?.operator)
  // 分身资料包判并进本单一起答的那几条（task.joinedAsks，lib/lark-twin-joins；那条没建单，提问人记在挂上去的那一行里）。
  for (const ask of task?.joinedAsks || []) take(ask.messageId, ask.operator)
  return out
}

// ── 在等谁（task.waits）──────────────────────────────────
// aven 11-19 盘乌龙：「我这边合 dev 后再联调」之后没人做——结论里的待跟进、要材料 @ 的人原来渲染一次就没人记，催办催的还是当初提单的人。
// 每条 { openId, name, item（等他做什么）, askedAt, messageId（@ 他的那条消息）}；lark-delivery 每一代交付时整份写一次，这里只管形状和读取。
// 被等的人在话题里回一句，走的就是平常的收消息那条路（续跑 / 并入），不另设唤醒。
export const waitsFrom = ({ mentions = [], item = '', messageId = null, now = Date.now() }) => mentions.filter((m) => isOpenId(m?.openId)).map((m) => ({
  openId: m.openId,
  name: m.name || '',
  item: String(m.items?.length ? m.items.join('；') : item || '').slice(0, 300),
  askedAt: new Date(now).toISOString(),
  messageId: messageId || null,
}))
// 读：同一个人只留第一条。这次改动之前挂起的单只有 lastAskTo（上一轮 @ 的 open_id，逗号连着），照认。
export const waitsOf = (task) => {
  const list = Array.isArray(task?.waits)
    ? task.waits
    : String(task?.lastAskTo || '').split(',').map((openId) => ({ openId: openId.trim(), name: '', item: '', askedAt: null, messageId: null }))
  const seen = new Set()
  return list.filter((wait) => isOpenId(wait?.openId) && !seen.has(wait.openId) && seen.add(wait.openId))
}

// 只留担这个角色的人（aven 12-01 PR-02875：对接档 @ 了 App 端的 Conrad——会话从「下午跟 @Perry @Conrad 对齐」那句里抓的名单，没核角色）。
// 结构判定：名录里这个人在本需求 / 常任的角色（roleOfPerson）认得出、且不是要的角色 → 去掉；认不出的保留（不猜）。全被去掉时回落到名录里本需求
// 登记的这个角色的人（holdersInDirectory）。对接档 / 联调阻塞 / 等后端的登记都只问这一处。返回 { kept, dropped: [{ name, openId, role }] }。
export const keepRole = ({ mentions = [], role, project = null, config = {}, people } = {}) => {
  const wanted = new Set(rolesOf(role))
  if (!wanted.size) return { kept: mentions, dropped: [] }
  const kept = []
  const dropped = []
  for (const m of mentions) {
    const actual = m?.openId ? roleOfPerson({ openId: m.openId, project, config, people }) : null
    if (actual && !wanted.has(actual)) dropped.push({ name: m.name || personName(m.openId, { config, people }) || m.openId, openId: m.openId, role: actual })
    else kept.push(m)
  }
  if (kept.length || !dropped.length) return { kept, dropped }
  const fallback = holdersInDirectory({ project, role, config, people }).filter((h) => h.id !== config?.notifyOpenId).map((h) => ({ name: h.name, openId: h.id }))
  return { kept: fallback, dropped }
}

