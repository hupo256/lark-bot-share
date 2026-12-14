/**
 * 问负责人（待定事项）：bot 缺一个自己定不了的事实时，怎么问、等谁答、答了怎么执行——只在这里（aven 11-26：「这一半、另一半，最后不都要统一调配、执行吗？
 * 最后，这些功能都要交给数字分身的啊」）。起因 BUG-8441：bot 私信问「转给谁」，aven 回那条私信，bot 对不上是哪件事；同一问题每张单还各问一遍。
 *
 *   · ask()：同一问题（kind + 参数算出的 key）只问一次，等它的动作挂在这一问下（waiting）；私信走出口（lib/lark-group-exit sendPrincipalNote）；
 *   · 待答的问题进他私信的上下文（lib/lark-conversation awaitingAsks → 数据块【bot 在等你答】），读消息的模型（前台 / 分类器）读懂他答了哪一问，
 *     填结构化的 answer { ask, value }——人话只由模型理解一次（不变式 1），代码不猜；
 *   · applyAnswer()：按问题类型执行（ASK_KINDS[kind].apply），再把挂着的动作一次做完（ACTIONS），问题关掉。答不出（认不出人名）问题留着、如实说。
 *   · 答题人（answererOf）：现在都是负责人；数字分身成熟的类别以后在这一处切过去（docs/plan/plan-twin-takeover-2026-11-16.md），放权 / 退回只改这里。
 *   · 要他拍板的私信（aven 11-30「把要你定的私信都改走 lark-ask」）也在这里：检查要不要改成拦、发版停下来要不要不等了、用例报告发不发群。
 *     这几问背后没有卡住的单（taskless），选项写在 choices 里，模型填的 value 必须是其中之一，apply 自己把事办了。原来是普通私信，
 *     他回了 bot 对不上是哪件事（11-30 ship-regression「不拦，维持只记」）。新的「要你定」先在 ASK_KINDS 加一行，别再发普通私信。
 * 存在 runtime/lark-asks.json（lib/lark-paths larkAsksPath）；node --test 下没给 path 不落盘。
 */

import { readFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

import { sendChatNote, sendPrincipalNote } from './lark-group-exit.mjs'
import { appendDecision } from './lark-feedback-log.mjs'
import { larkAsksPath } from './lark-paths.mjs'
import { loadProjectChats, projectChatFor } from './lark-project-chats.mjs'
import { openCorrectionTicket } from './lark-self-fix-correction.mjs'
import { resolvePerson } from './lark-people.mjs'
import { rememberHolder, rolesOf } from './lark-people-directory.mjs'
import { writeFileAtomic } from './lark-fs.mjs'

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const writable = (path) => (path || (process.env.NODE_TEST_CONTEXT ? null : larkAsksPath))
// 窗口外的老问题不再进上下文（他早就不会回了），也不再挂新的等待——过期了按新问题重问。
export const ASK_OPEN_MS = 7 * 24 * 60 * 60_000

export const loadAsks = ({ path } = {}) => {
  const file = path || (process.env.NODE_TEST_CONTEXT ? null : larkAsksPath)
  if (!file) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return isPlainObject(parsed?.asks) ? parsed.asks : {}
  } catch {
    return {}
  }
}
const saveAsks = (asks, file) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileAtomic(file, JSON.stringify({ asks }, null, 2))
}

// 挂着的动作：答完之后重跑一遍原来卡住的那一步（动作模块按需加载，免得 bug 模块和本模块互相 import）。
const ACTIONS = {
  'bug-handoff': async ({ config, store, task }) => (await import('./lark-bug-handoff.mjs')).handOffBugRecord({ config, store, task }),
  'bug-waiting': async ({ config, store, task }) => (await import('./lark-bug-waiting-note.mjs')).noteBugRecordWaiting({ config, store, task }),
  // 部署复测碰上环境接口报错、这个需求的后端没登记（lib/lark-env-down-post）：他答了是谁，再把那条回群 @ 后端发出去。
  'env-down-post': async ({ config, store, task }) => (await import('./lark-env-down-post.mjs')).repostEnvDownAsk({ config, store, task }),
}
export const ASK_ACTIONS = Object.freeze(Object.keys(ACTIONS))

// 问题类型：key 判「同一问题」、text 是问的那句（要能直接答）、apply 执行答案 → { ok, said }（said 是回他的那句事实）。
export const ASK_KINDS = Object.freeze({
  // 某需求里谁担某角色（BUG-8441「转给这个项目的后端同学」、等产品拍板找产品）：答一个人名 → 记进名录，这个需求以后同类问题不再问。
  role_holder: {
    key: ({ project, role }) => `role_holder:${project}:${rolesOf(role)[0] || role}`,
    text: ({ project, role, reason }) => `${reason ? `${reason}。` : ''}${project} 的${role}是谁？回我名字，我记下来，这个需求以后找${role}都直接找他。`,
    expect: ({ project, role }) => `${project} 的${role}：一个人名`,
    apply: async ({ ask, value, config, lookup, peoplePath }) => {
      const { project, role } = ask.params
      const person = await resolvePerson(value, { config, lookup })
      if (!person?.openId) return { ok: false, said: `没认出「${value}」是谁，回个飞书上的名字？` }
      rememberHolder({ project, role, openId: person.openId, name: person.name, path: peoplePath })
      return { ok: true, said: `记下了，${project} 的${role}是 ${person.name}`, person }
    },
  },
  // 只记不拦的检查攒够次数（lib/lark-wave-regress enoughRunsNote）：要不要改成拦。不拦 → 记一笔决定；拦 → 开修复单改检查表那一行
  //（拦截权只在 lib/lark-check-policy，改它是改代码，走自修单、测过自动上线）。
  check_promote: {
    standalone: true,
    choices: ['拦', '不拦'],
    key: ({ check }) => `check_promote:${check}`,
    text: ({ body }) => `${body}\n回我「拦」或「不拦」。`,
    expect: ({ check }) => `检查 ${check} 要不要改成拦：拦 / 不拦`,
    apply: async ({ ask, value, config, deps }) => {
      const { check } = ask.params
      const at = new Date(deps.now).toISOString()
      const decision = 'check_promote' // 决定台账里的类型（不是私信种类）
      ;(deps.appendDecision || appendDecision)({ at, kind: decision, askId: ask.id, check, value })
      if (value === '不拦') return { ok: true, said: `好，${check} 维持只记不拦` }
      const body = `aven ${at.slice(5, 10)} 定：把检查表 lib/lark-check-policy.mjs 里 ${check} 改成拦（level block、basis decision，注释写明他哪天定的、依据是账上的数字）。`
      const ticket = (deps.openCorrectionTicket || openCorrectionTicket)({ record: { id: ask.id, body, text: body, action: 'none' }, config, now: deps.now })
      return ticket.opened
        ? { ok: true, said: `好，${check} 改成拦：开了修复单 ${ticket.id} 改检查表，测过自动上线` }
        : { ok: true, said: `记下了要把 ${check} 改成拦，但修复单没开（${ticket.reason}），要人改一下检查表` }
    },
  },
  // 发版停下来等他（lib/lark-wave-red / lark-wave stuckNote 修不好整批停、lark-wave-build 构建不过、lark-wave-gate 等自测等满时限）：
  // 不等了 → 替他排一张和他发「发 X 不等了」一样的发版单；等 → 什么都不动。
  ship_go: {
    standalone: true,
    choices: ['不等了', '等'],
    // 同一个提交上可能几条用例各停一次、各发一条（话不同），按用例分问；答了一条，同组（需求 + 环境 + 提交）的一起关掉，发版单也只排一张
    key: ({ project, env, commit, topic }) => `ship_go:${project}:${env}:${commit || ''}:${topic || ''}`,
    group: ({ project, env, commit }) => `ship_go:${project}:${env}:${commit || ''}`,
    text: ({ body }) => body,
    expect: ({ project, env }) => `${project} 发 ${env} 停下了：不等了（不等自测直接发）/ 等（接着等，先不发）`,
    apply: async ({ ask, value, config, store, deps }) => {
      const { project, env } = ask.params
      if (value === '等') return { ok: true, said: `好，${project} 发 ${env} 先不发，接着等` }
      if (!store?.upsert) return { ok: false, said: `${project} 发 ${env} 没排上（任务库不在），回我「发 ${env} ${project} 不等了」` }
      const { principalShipTask } = await import('./lark-ops-task.mjs')
      const id = `ship-go-${project}-${env}-${String(ask.params.commit || ask.id).slice(0, 12)}`
      if (!store.get?.(id)) store.upsert(principalShipTask({ id, env, projectId: project, skipWait: true, config, now: deps.now }))
      return { ok: true, said: `好，${project} 发 ${env} 不等了，已经排上` }
    },
  },
  // 用例实跑收口（lib/lark-qa-run）：报告发不发项目群。发群 → 结论一行 + 报告链接发进这个需求的项目群（lib/lark-project-chats）。
  qa_publish: {
    standalone: true,
    choices: ['发群', '不发'],
    key: ({ runId }) => `qa_publish:${runId}`,
    text: ({ body }) => body,
    expect: ({ project }) => `${project} 用例实跑报告：发群 / 不发`,
    apply: async ({ ask, value, config, store, deps }) => {
      const { project, runId, headline, url } = ask.params
      if (value === '不发') return { ok: true, said: `好，${project} 的用例报告不发群` }
      const chatId = projectChatFor((deps.loadProjectChats || loadProjectChats)(), project)
      if (!chatId) return { ok: false, said: `没找到 ${project} 的项目群，没发；先在群里绑定再回我「发群」` }
      const sent = await (deps.sendChatNote || sendChatNote)({ config, store, chat: { chatId, chatType: 'group' }, phase: 'qa_report', text: [headline, url ? `报告：${url}` : null].filter(Boolean).join('\n'), idempotencyKey: `qa-publish-${runId}`.slice(0, 50) })
      return sent?.ok ? { ok: true, said: `已发进 ${project} 的项目群` } : { ok: false, said: `没发出去（${sent?.reason || '原因不明'}）` }
    },
  },
})

// 谁来答这一类问题。现在都是负责人；分身成熟的类别以后在这里返回 'twin'（只改这一处）。
export const answererOf = (_kind, _config = {}) => 'principal'

const nextId = (now) => `ask-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`

/**
 * 问一次。question：问题类型（ASK_KINDS）；task：卡在这一问上的单；action：答完重跑哪一步（ASK_ACTIONS）。同一问题还开着 → 只挂上等待、不重发。
 * 返回 { ok, ask, asked: 这次发了私信 }。node --test 下没给 path 不落盘不发。
 */
export const ask = async ({ config = {}, store = null, task = null, question, params = {}, reason = '', action = null, path, send = sendPrincipalNote, now = Date.now() }) => {
  const kind = question
  const def = ASK_KINDS[kind]
  const file = writable(path)
  // 拍板类（standalone）可以不挂单：答案由 apply 自己办；带了单的照样挂上。要挂单的（role_holder）缺单 / 动作不认就不问。
  const waiting = task?.id && ACTIONS[action] ? { taskId: task.id, action } : null
  if (!def || !file || (!def.standalone && !waiting) || (task && !waiting)) return { ok: false, ask: null, asked: false }
  const asks = loadAsks({ path: file })
  const key = def.key(params)
  const open = Object.values(asks).find((item) => item.key === key && item.status === 'open' && now - Date.parse(item.askedAt || item.createdAt) < ASK_OPEN_MS)
  if (open) {
    if (waiting && !open.waiting.some((w) => w.taskId === task.id && w.action === action)) open.waiting.push(waiting)
    saveAsks(asks, file)
    return { ok: true, ask: open, asked: false }
  }
  const item = { id: nextId(now), key, kind, params, text: def.text({ ...params, reason }), expect: def.expect(params), ...(def.choices ? { choices: def.choices } : {}), answerer: answererOf(kind, config), status: 'open', waiting: waiting ? [waiting] : [], messageId: null, createdAt: new Date(now).toISOString(), askedAt: null }
  asks[item.id] = item
  saveAsks(asks, file)
  const sent = await send({ config, store, text: item.text, taskId: task?.id || null, kind: 'principal_ask', idempotencyKey: item.id })
  item.messageId = sent?.messageId || null
  item.askedAt = new Date(now).toISOString()
  saveAsks({ ...loadAsks({ path: file }), [item.id]: item }, file)
  return { ok: Boolean(sent?.ok), ask: item, asked: true }
}

// 还开着的问题（窗口内，新的在前）。replyTo：他回的是哪条私信——对得上某一问就只给那一问。
export const openAsks = ({ replyTo = null, path, now = Date.now(), max = 3 } = {}) => {
  const list = Object.values(loadAsks({ path })).filter((item) => item.status === 'open' && now - Date.parse(item.askedAt || item.createdAt) < ASK_OPEN_MS)
  const replied = replyTo ? list.find((item) => item.messageId === replyTo) : null
  if (replied) return [{ ...replied, replied: true }]
  return list.sort((a, b) => (String(a.askedAt) < String(b.askedAt) ? 1 : -1)).slice(0, max)
}
export const askByMessageId = (messageId, { path } = {}) => (messageId ? Object.values(loadAsks({ path })).find((item) => item.messageId === messageId) || null : null)

/**
 * 执行一个答案（读消息的模型给的 answer { ask, value }）。→ { ok, said, done: [{ taskId, action, ok }] }。
 * 答案用上了：问题关掉、挂着的动作逐个重跑；没用上（认不出）：问题留着，said 如实说。
 */
export const applyAnswer = async ({ answer, config = {}, store = null, path, peoplePath, lookup, now = Date.now(), runAction = (name, args) => ACTIONS[name](args), deps = {} }) => {
  const file = writable(path)
  const asks = file ? loadAsks({ path: file }) : {}
  const item = asks[answer?.ask]
  const value = String(answer?.value || '').trim()
  if (!item || item.status !== 'open' || !value) return { ok: false, said: null, done: [] }
  const def = ASK_KINDS[item.kind]
  // 有选项的只认选项原文（模型按 expect 填的结构化值，不是解读人话）；对不上不执行、问题留着
  if (def?.choices && !def.choices.includes(value)) return { ok: false, said: `没看懂要哪样，回我${def.choices.map((c) => `「${c}」`).join('或')}`, done: [] }
  const result = await def.apply({ ask: item, value, config, store, lookup, peoplePath, deps: { ...deps, now } })
  if (!result.ok) return { ok: false, said: result.said, done: [] }
  const done = []
  for (const wait of item.waiting) {
    const task = store?.get?.(wait.taskId) || null
    if (!task) continue
    const ran = await runAction(wait.action, { config, store, task }).catch((error) => ({ ok: false, reason: String(error?.message || error) }))
    done.push({ taskId: wait.taskId, action: wait.action, ok: ran?.ok !== false, to: ran?.to || null })
  }
  const fresh = loadAsks({ path: file })
  fresh[item.id] = { ...item, status: 'answered', answer: value, answeredAt: new Date(now).toISOString(), done }
  // 同组还开着的几问（def.group）是同一件事，一起按这个答案关掉
  const group = def.group?.(item.params)
  if (group) for (const other of Object.values(fresh)) if (other.id !== item.id && other.status === 'open' && other.kind === item.kind && def.group(other.params) === group) fresh[other.id] = { ...other, status: 'answered', answer: value, answeredAt: new Date(now).toISOString(), answeredWith: item.id, done: [] }
  saveAsks(fresh, file)
  const handled = done.filter((d) => d.ok).length
  return { ok: true, said: `${result.said}${handled ? `，等这个的 ${handled} 张单已按这个处理` : ''}。`, done }
}
