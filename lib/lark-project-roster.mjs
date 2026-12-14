/**
 * 项目分工表：谁在这个需求担什么，按需求号绑进名录（aven 12-01：BUG-8370 把 App 端的 Felix 当后端 @ 了，同类第三次——11-19 Trevor、
 * 12-01 PR-02875 Conrad。名录里每个需求只零星登记了几个人，其余靠猜）。
 *
 * aven 12-01 定的做法（别再搞复杂）：
 *   1. 项目开始时项目管理（Wendy / Ruth Lane，名录里常任角色「项目管理」）会在项目群发一条排期，里面就是人员和分工（「综合：@oakley」「App：@Felix」）；
 *   2. 人员调整也在群里：项目管理再发一条（「QA 改为 @Paula」），或者有人回在排期那条的话题里（Dana：「联调部分需要由 aven 接手 @Wendy」）；
 *   3. 所以只读这两样：项目群里项目管理发的消息 + 这些消息话题里的回复，按时间交给模型读出当前分工（读两遍、一致的才记）；人得是群成员（模型从成员表里选 open_id）；
 *   4. 读不出来的不猜，名录里没有就问 aven（lib/lark-ask，转交 bug 时找不到某端的人就问「PR-x 的后端是谁」）。
 * 不轮询：群里来了项目管理的消息、或回在他们消息话题里的回复时（gateway 收群消息那一步，noteRosterMessage）才重读这个需求；
 * 一个需求还没读过的，gateway 起来时读一次、新绑项目群时读一次。每次整需求重读（项目管理的消息不多，一趟模型），aven 定的永远优先（writeProjectRoster）。
 */

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { runLarkCli } from './lark-cli.mjs'
import { writeFileAtomic } from './lark-fs.mjs'
import { readKnowledge } from './lark-knowledge.mjs'
import { larkKnowledgeDir, larkRuntimeDir } from './lark-paths.mjs'
import { loadProjectChats, projectForChat } from './lark-project-chats.mjs'
import { CORRECTION_KNOWLEDGE_FILE } from './lark-self-fix-correction.mjs'
import { directoryOf, learnedRolesOf, projectManagerIds, ROLES, rolesOf, writeProjectRoster } from './lark-people-directory.mjs'

const HISTORY_DAYS = 365
export const rosterStatePath = () => join(process.env.LARK_RUNTIME_DIR || larkRuntimeDir, 'lark-project-roster.json')
const isOpenId = (value) => String(value || '').startsWith('ou_')
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const ROLE_NAMES = Object.keys(ROLES).filter((role) => role !== '项目管理')

// ── 纯函数 ──────────────────────────────────────────────
// 项目管理发的、没删的消息（按发送人，不看内容）。
export const pickManagerMessages = (messages = [], managers = []) => {
  const ids = new Set(managers)
  return messages.filter((m) => m?.message_id && !m.deleted && ids.has(m.sender?.id))
}

// 负责人定过的事实里提到群成员的那几行（runtime/knowledge：纠错单补的「Quinn 是产品」这类）：交给模型认角色时以它为准。
// 名字按整词认（英文名前后不能紧挨字母数字，免得 Al 认进 Felix），最多 30 行。
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export const factsAboutMembers = (knowledge = '', members = []) => {
  const names = members.map((u) => String(u?.name || '').trim()).filter((name) => name.length >= 2)
  if (!names.length) return []
  const re = new RegExp(`(?<![A-Za-z0-9])(?:${names.map(escapeRe).join('|')})(?![A-Za-z0-9])`, 'i')
  return String(knowledge).split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('<!--') && re.test(line)).slice(0, 30)
}

const lineOf = (m) => `[${m.create_time || ''}] ${m.sender?.name || '?'}：${String(m.content || '').slice(0, 2500)}`
export const buildRosterPrompt = ({ project = '', messages = [], members = [], facts = [] }) => `下面是一个需求${project ? `（${project}）` : ''}项目群里项目管理发的消息（排期、人员调整），以及回在这些消息话题里的回复，按时间排好。读出这个需求**现在**每个角色由谁负责。

规则：
1. 排期里写的分工就是人员分工：「综合 / 服务端 / 现货 / 合约：@某人」写成「后端」，「Web」写成「前端」，「App / Flutter」写成「App」，「测试 / QA」写成「测试」，「产品 / 产品验收」写成「产品」。
2. 后面的消息改了人（「QA 改为 @Paula」「联调部分需要由 aven 接手」），以后面的为准，原来的人就不算了。
3. 角色只能是：${ROLE_NAMES.join(' / ')}。大数据、运营这类不在表里的不输出；只是 cc、只被要求「通知一声」「看一下」、被问问题的人不算分工。但项目管理点名让某人在这个需求里做事（「@X web和app你验收完后在群里通知一声」「@X 今天你也能开发完吗」），说明他在这个需求里干这件事，算分工，按第 5 条认角色。
4. openId 只能从下面的群成员表里选（消息里写的名字可能是简写 / 小写，对着成员表认）；认不准的人不输出，写进 unclear。
5. 排期那一行没写端（只写「研发、联调」）、或被点名做的事分不出是哪个角色（验收可能是产品也可能是测试，开发可能是前端 / 后端 / App）时：先看下面「负责人定过的」，写了这个人是什么角色就按它；再看成员表括号里他的常任角色 / 在别的需求里担过的角色，一直是同一个角色就按它；都没有或担过不同角色就不输出，写进 unclear。
6. 「负责人定过的」是负责人亲口定的事实，和消息里的读法冲突时以它为准；写了这个需求谁担什么的直接照记（人得在成员表里）。

群成员（括号里是名录里写明的常任角色、他在别的需求里担过的角色）：
${members.map((u) => `- ${u.name}  ${u.id}${u.known?.length ? `（${u.known.join(' / ')}）` : ''}`).join('\n')}

${facts.length ? `负责人定过的：\n${facts.map((line) => `- ${line.replace(/^-\s*/, '')}`).join('\n')}\n\n` : ''}消息：
${messages.map((m) => [lineOf(m), ...(m.thread_replies || []).filter((r) => !r.deleted).map((r) => `    └ 话题回复 ${lineOf(r)}`)].join('\n')).join('\n\n')}

只输出 JSON：{"roster":[{"role":"后端","openId":"ou_…","evidence":"依据的那条消息原话（短）"}],"unclear":["认不准的地方，一句话"]}`

// 模型输出 → { holders: [{ openId, role, evidence }], unclear }：人得是群成员、角色得在角色表里。
export const validateRoster = ({ json, members = [] }) => {
  const ids = new Set(members.map((u) => u.id))
  const holders = []
  for (const r of Array.isArray(json?.roster) ? json.roster : []) {
    const [role] = rolesOf(r?.role)
    if (!role || role === '项目管理' || !ids.has(r?.openId) || holders.some((h) => h.openId === r.openId && h.role === role)) continue
    holders.push({ openId: r.openId, role, evidence: String(r.evidence || '').slice(0, 80) || null })
  }
  return { holders, unclear: (Array.isArray(json?.unclear) ? json.unclear : []).map(String).filter(Boolean) }
}

// 两遍读的结果取一致的：同一个人同一个角色两遍都有才留（依据用第一遍的）；只有一遍有的写进 unclear；unclear 两遍合并去重。
export const agreeRosters = (a, b, { nameOf = (id) => id } = {}) => {
  const key = (h) => `${h.openId}|${h.role}`
  const inB = new Set(b.holders.map(key))
  const inA = new Set(a.holders.map(key))
  const shaky = [...a.holders.filter((h) => !inB.has(key(h))), ...b.holders.filter((h) => !inA.has(key(h)))]
    .map((h) => `${nameOf(h.openId)} 是不是${h.role}：两遍读法不一致，没记`)
  return { holders: a.holders.filter((h) => inB.has(key(h))), unclear: [...new Set([...a.unclear, ...b.unclear, ...shaky])] }
}

// ── 状态文件：{ projects: { 需求号: { chatId, builtAt, roots: [项目管理那几条的 message_id], unclear } } } ──
export const loadRosterState = ({ path = rosterStatePath() } = {}) => {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return isPlainObject(parsed?.projects) ? parsed : { projects: {} }
  } catch {
    return { projects: {} }
  }
}

// ── 读飞书（负责人身份，只读）────────────────────────────
const userRun = (args) => runLarkCli(args, { identity: 'user', timeoutMs: 120_000 })
const jsonOf = (outcome) => {
  if (outcome?.code !== 0) return null
  try {
    const parsed = JSON.parse(outcome.stdout || '')
    return parsed?.ok === false ? null : parsed
  } catch {
    return null
  }
}
const listHistory = async ({ chatId, start, run }) => jsonOf(await run(['im', '+chat-messages-list', '--chat-id', chatId, '--start', new Date(start).toISOString(), '--order', 'asc', '--page-all', '--page-limit', '60', '--no-reactions']))?.data?.messages || null
// mget 带话题回复（thread_replies）；一次最多 50 条。
const getWithReplies = async ({ ids, run }) => {
  const out = []
  for (let i = 0; i < ids.length; i += 50) out.push(...(jsonOf(await run(['im', '+messages-mget', '--message-ids', ids.slice(i, i + 50).join(','), '--no-reactions']))?.data?.messages || []))
  return out
}
export const listMembers = async ({ chatId, run = userRun }) => {
  const users = jsonOf(await run(['im', '+chat-members-list', '--chat-id', chatId, '--page-all']))?.data?.users
  return Array.isArray(users) ? users.map((u) => ({ id: u?.member_id, name: u?.name || '' })).filter((u) => isOpenId(u.id)) : null
}

const defaultCallModel = async (args) => {
  if (process.env.NODE_TEST_CONTEXT) throw new Error('test')
  const { callClaudeJson } = await import('./lark-claude-json.mjs')
  return callClaudeJson(args)
}

/**
 * 读一个需求的分工：群成员 + 项目管理发的消息（带话题回复）→ 模型读一趟 → 写名录。
 * deps：run（lark-cli 桩）、callModel、statePath、peoplePath、people（名录，单测）。返回 { ok, reason?, changes, holders, unclear }。
 */
export const buildProjectRoster = async ({ project, chatId, config = {}, deps = {}, now = Date.now() }) => {
  const run = deps.run || userRun
  const fail = (reason) => ({ ok: false, reason, changes: [], holders: [], unclear: [] })
  const managers = projectManagerIds({ config, people: deps.people })
  if (!managers.length) return fail('名录里没登记项目管理（配置 people 里 role: 项目管理）')
  const members = await listMembers({ chatId, run })
  if (!members) return fail('读不到群成员')
  const history = await listHistory({ chatId, start: now - HISTORY_DAYS * 24 * 60 * 60_000, run })
  if (!history) return fail('读不到群消息')
  const roots = pickManagerMessages(history, managers)
  const messages = roots.length ? await getWithReplies({ ids: roots.map((m) => m.message_id), run }) : []
  const statePath = deps.statePath || rosterStatePath()
  const state = loadRosterState({ path: statePath })
  const save = (entry) => {
    state.projects[project] = { chatId, builtAt: new Date(now).toISOString(), ...entry }
    writeFileAtomic(statePath, JSON.stringify(state, null, 2))
  }
  if (!messages.length) {
    save({ roots: [], unclear: ['群里没找到项目管理发的消息'] })
    return { ok: true, changes: [], holders: [], unclear: state.projects[project].unclear }
  }
  const dir = new Map(directoryOf({ config, people: deps.people }).filter((e) => e.openId).map((e) => [e.openId, e]))
  // 括号提示：名录里写明的常任角色 + 别的需求里担过的。
  const hinted = members.map((u) => ({ ...u, known: [...new Set([...rolesOf(dir.get(u.id)?.role), ...learnedRolesOf(dir.get(u.id), { exceptProject: project })])] }))
  const facts = factsAboutMembers(deps.knowledge ?? (process.env.NODE_TEST_CONTEXT ? '' : readKnowledge({ maxChars: 200_000 })), members)
  // 读两遍、两遍都读出来的才算（agreeRosters）：12-01 PR-02779 Wendy「@Quinn web和app你验收完后在群里通知一声」，一遍读成产品、一遍读成没分工——
  // 边界上模型会摇摆，摇摆的那条不记、写进读不准，用到时问 aven。只在项目管理发消息时才重读，多一趟不贵。
  // （Quinn 其实就是产品，aven 12-01 纠正：摇摆是因为成员表里没有他的角色、「验收」分不出产品还是测试，被点名做事又被当成「被提醒」；
  //  所以提示里带上常任角色和负责人定过的事实，被点名做事算分工，见 buildRosterPrompt 第 3 / 5 / 6 条。）
  let read
  try {
    const ask = () => (deps.callModel || defaultCallModel)({ prompt: buildRosterPrompt({ project, messages, members: hinted, facts }), model: config.roster?.model || 'claude-sonnet-5-5', effort: config.roster?.effort || 'low', timeoutMs: 3 * 60_000 })
    const [first, second] = await Promise.all([ask(), ask()])
    read = agreeRosters(validateRoster({ json: first.json, members }), validateRoster({ json: second.json, members }), { nameOf: (id) => members.find((u) => u.id === id)?.name || id })
  } catch (error) {
    return fail(`读分工的模型失败：${String(error?.message || error).slice(0, 120)}`)
  }
  const nameOf = new Map(members.map((u) => [u.id, u.name]))
  const holders = read.holders.map((h) => ({ ...h, name: nameOf.get(h.openId) || null }))
  const changes = writeProjectRoster({ project, holders, path: deps.peoplePath, now })
  save({ roots: messages.map((m) => m.message_id), unclear: read.unclear })
  return { ok: true, changes, holders, unclear: read.unclear }
}

// ── 触发（gateway，不轮询）─────────────────────────────
// 同一需求串行：在读就记一笔「读完再读一次」，不叠跑。
const running = new Map()
export const queueRosterBuild = ({ project, chatId, config, why, build = buildProjectRoster, log = console.log }) => {
  if (running.has(project)) {
    running.get(project).again = true
    return running.get(project).promise
  }
  const slot = { again: false, promise: null }
  const loop = async () => {
    do {
      slot.again = false
      const result = await build({ project, chatId, config }).catch((error) => ({ ok: false, reason: String(error?.message || error).slice(0, 160), changes: [] }))
      if (!result.ok) log(`[lark-gateway] 分工表 ${project}（${why}）没读成：${result.reason}`)
      else if (result.changes.length) log(`[lark-gateway] 分工表 ${project}（${why}）：${result.changes.map((c) => `${c.name || c.openId} ${c.from || '-'}→${c.to || '-'}`).join('，')}`)
    } while (slot.again)
  }
  slot.promise = loop().finally(() => running.delete(project))
  running.set(project, slot)
  return slot.promise
}

// 群里来了一条消息（gateway observeForTwin 那一步，每条群消息都过）：是绑定的项目群、且是项目管理发的 / 回在项目管理那几条的话题里 → 重读这个需求。
// 只看结构（谁发的、回在哪条下），不读内容。返回触发的需求号或 null。
export const noteRosterMessage = ({ msg, config = {}, chats = loadProjectChats(), state = loadRosterState(), people, queue = queueRosterBuild }) => {
  if (!msg?.chatId || msg.chatType === 'p2p') return null
  const project = projectForChat(chats, msg.chatId)
  if (!project) return null
  const fromManager = projectManagerIds({ config, people }).includes(msg.senderOpenId)
  const inManagerThread = Boolean(msg.rootId) && (state.projects?.[project]?.roots || []).includes(msg.rootId)
  if (!fromManager && !inManagerThread) return null
  queue({ project, chatId: msg.chatId, config, why: fromManager ? '项目管理发了消息' : '排期话题里有新回复' })
  return project
}

// 纠错单补的固定知识（runtime/knowledge/corrections.md，lib/lark-self-fix-correction）最后改动时间；没有 0。node --test 下 0（不受本机运行态影响）。
const correctionsChangedAt = () => {
  if (process.env.NODE_TEST_CONTEXT) return 0
  try {
    return statSync(join(larkKnowledgeDir, CORRECTION_KNOWLEDGE_FILE)).mtimeMs
  } catch {
    return 0
  }
}

// 绑定了、还没读过的需求各读一次（gateway 起来时、新绑项目群后）。不是定时器。
// 负责人定过的事实（纠错单补的知识）比上次读新的也重读一次：12-01 aven 纠正「Quinn 的确是产品」，不重读的话 PR-02779 要等项目管理再发消息才改得过来。
// 挨个读（不并发：一起开 17 个会把负责人身份的接口打到限流）；调用方不用等。返回要读的需求号。
export const buildMissingRosters = ({ config = {}, chats = loadProjectChats(), state = loadRosterState(), queue = queueRosterBuild, knowledgeAt = correctionsChangedAt() } = {}) => {
  const missing = Object.entries(chats?.projects || {}).filter(([project, entry]) => entry?.chatId && (state.projects?.[project]?.chatId !== entry.chatId || !Array.isArray(state.projects?.[project]?.roots) || (Date.parse(state.projects[project].builtAt) || 0) < knowledgeAt))
  missing.reduce((chain, [project, entry]) => chain.then(() => queue({ project, chatId: entry.chatId, config, why: '还没读过' })), Promise.resolve())
  return missing.map(([project]) => project)
}
