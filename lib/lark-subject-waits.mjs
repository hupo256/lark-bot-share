/**
 * 按事项认的在等单（aven 12-09，docs/plan/plan-subject-waits-2026-12-09.md）：许了下文的事，后续在哪个群来都接得上。
 *
 * 还是同一种在等单（任务库 source = session-wait，lib/lark-session-wait 的单形），只是把绑在一起的三件事拆开：
 *   · 回哪儿：sessionWait.origin { chatId, messageId, threadId, askerId }——进展只回这里（等到了走「接着做」那条路：
 *     resume 里的 drafted + owes 交给 lib/lark-twin-takeover openDraftFollowUp(resumed)，执行器做完从 aven 的账号回在 origin 下面）；
 *   · 等什么：sessionWait.subjects [{ type, key }]（lib/lark-subject-keys）+ 在等的人 task.waits；
 *   · 在哪儿听：sessionWait.scope = 'subject'——任何群、私聊、结构事件，按键和人认（原来的 thread / chat 两种照旧）。
 * 另有 sessionWait.parent（链：子单等到了，父单收到一个 child_wait 事件）、sessionWait.log（等到过什么，原提问人追问时照它答）。
 *
 * 认单只摆候选（subjectWaitMatches / pickSubjectWaits），读这条是不是等到了由模型在本来就有的那一趟里读（waitReply，不变式 1）；
 * 结构事件（noteSubjectEvent）的结论由各自的模块判过一次，这里不重判。哪些来源算数只在 SUBJECT_SOURCES 一张表里。
 * 本模块只有纯函数（读写传进来的 store），开下文单的异步那步在 actOnSubjectResults，打开方式可注入。
 */
import { isSessionWaitTask } from './lark-outbound-routes.mjs'
import { isPreciseSubject, normalizeSubject, subjectId } from './lark-subject-keys.mjs'
import { isParked } from './lark-task-status.mjs'

export const SUBJECT_SCOPE = 'subject'
// 许给对方的那张单，对方没给时间时等几个工作日（E3：到期不私信 aven，日报列一行，lib/lark-parked-reminder）。
export const SUBJECT_DUE_WORKDAYS = 3
export const WAIT_LOG_MAX = 20

/**
 * 结构事件的来源（一行一个，写清凭什么算）。broad = 这个来源的事件可以只凭需求号对上（部署本来就是按需求的）。
 * 新来源先在这里加一行，再在判结论的那个模块里调 noteSubjectEvent；别处不另写「好了没」。
 */
export const SUBJECT_SOURCES = Object.freeze({
  child_wait: { owner: 'lib/lark-wait-reply', basis: '子单（我们去问的那个问）读成 done', broad: false },
  own_task: { owner: 'lib/lark-delivery deliverOutcome（事件由 lib/lark-subject-events ownTaskEventOf 拼）', basis: '我们自己的改码单交付了（契约 change、done、没报没提交）；键 = task:<单 id> + bug 表单的 bug 号 + 需求号', broad: false },
  bug_status: { owner: 'lib/lark-bug-record-watch watchSubjectBugs（网关挂起催办那一盘）', basis: 'bug 表状态在这张单登记之后进了「修好了」那一组（lib/lark-bug-flow BUG_FIXED_KEYS），且不是 bot 写的', broad: false },
  deploy: { owner: 'lib/lark-delivery deliverOutcome（事件由 lib/lark-subject-events deployEventOf 拼，只读 judgeDeploy 判出的 mark）', basis: '部署复测结论「已生效」（部署核对那项 ok → 需求号；带上的 bug 那项 ok → bug 号）；没验到 / 没生效不算', broad: true },
  i18n_landed: { owner: 'lib/lark-i18n-landed watchSubjectI18n（网关挂起催办那一盘，紧跟 watchSubjectBugs）', basis: '文案 key 在 acme-web 远端主分支（fetch 后的 origin/online）用到它的应用里各语种语言包都有值了，且这张单上次看时还没齐（第一次看只记基线）', broad: false },
})

const iso = (ms) => new Date(ms).toISOString()
const oneLine = (value, max = 160) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

export const isSubjectWait = (task) => isSessionWaitTask(task) && task?.sessionWait?.scope === SUBJECT_SCOPE
// 许下文的在等单（放行草稿 / 自动道 / 亲口许的，lib/lark-twin-owes 建）的 kind；放这里免得 twin-owes ↔ subject-waits 成环。
export const WORK_AFTER_KIND = 'work_after'
/** 许给对方下文的在等单（work_after 和按事项认的都是）：到期静默结掉、日报列一行、算兑现率，兜底候选也摆它（aven 12-09）。 */
export const isPromiseWait = (task) => isSessionWaitTask(task) && (task.sessionWait?.kind === WORK_AFTER_KIND || task?.sessionWait?.scope === SUBJECT_SCOPE)
export const subjectsOfWait = (task) => (Array.isArray(task?.sessionWait?.subjects) ? task.sessionWait.subjects : []).map(normalizeSubject).filter(Boolean)
const waitedIdsOf = (task) => (Array.isArray(task?.waits) ? task.waits : []).map((w) => w?.openId).filter(Boolean)
const registeredMsOf = (task) => Date.parse(task?.sessionWait?.registeredAt || task?.createdAt || '') || 0

/** 回哪儿（老单没有 origin：就是那个问本身）。 */
export const originOf = (task) => task?.sessionWait?.origin || { chatId: task?.chatId || null, messageId: task?.messageId || null, threadId: task?.sessionWait?.threadId || null, askerId: null }

/** 登记时写进 sessionWait 的那几项（纯函数）：subjects 已经是挑过的规范键。 */
export const subjectWaitFields = ({ subjects = [], origin = null, parent = null }) => {
  const keys = subjects.map(normalizeSubject).filter(Boolean)
  if (!keys.length) return {}
  return { scope: SUBJECT_SCOPE, subjects: keys, ...(origin?.messageId ? { origin: { chatId: origin.chatId || null, messageId: origin.messageId, threadId: origin.threadId || null, askerId: origin.askerId || null } } : {}), ...(parent ? { parent } : {}) }
}

const openSubjectWaits = (store) => (store?.list?.() || []).filter((task) => isSubjectWait(task) && isParked(task.status))

/**
 * 一条人话可能接的在等单（纯结构）：candidates = 本条的事项键候选（lib/lark-subject-keys subjectCandidatesOf）。
 *   · 精确键对上 → strength precise；
 *   · 只有需求号对上、或发话人就是被等的人 → strength broad，只在这条冲着 aven 时才算（addressed：@ 他 / 私信他 / 回分身那条 / @bot，E4）。
 * 只认这条之前登记的；负责人本人说的不认（他是在催或接手）。返回 [{ wait, via: subject | who, keys, strength }]。
 */
export const subjectWaitMatches = ({ store, candidates = [], senderOpenId = null, addressed = false, atMs = Date.now(), principalIds = [] }) => {
  if (senderOpenId && principalIds.includes(senderOpenId)) return []
  const ids = new Set(candidates.map((c) => subjectId(normalizeSubject(c))).filter(Boolean))
  const out = []
  for (const wait of openSubjectWaits(store)) {
    if (atMs && registeredMsOf(wait) > atMs) continue
    const keys = subjectsOfWait(wait).filter((s) => ids.has(subjectId(s)))
    if (keys.some(isPreciseSubject)) {
      out.push({ wait, via: 'subject', keys: keys.map(subjectId), strength: 'precise' })
      continue
    }
    if (!addressed) continue
    if (keys.length) out.push({ wait, via: 'subject', keys: keys.map(subjectId), strength: 'broad' })
    else if (senderOpenId && waitedIdsOf(wait).includes(senderOpenId)) out.push({ wait, via: 'who', keys: [], strength: 'broad' })
  }
  return out
}

/**
 * 兜底候选（纯函数，aven 12-09 C）：冲着 aven 来、又没对上事项键 / 被等的人的话（翻译在私聊里说「多语言已补充」），把他还开着的许诺单
 * 最新的几张（登记在这条之前的）都摆给模型，模型读是不是在说其中哪件；不是就 attachTo 填 []。说话的是负责人自己不摆。
 */
export const OPEN_WAIT_MAX = 8
export const openWaitMatches = ({ store, senderOpenId = null, atMs = Date.now(), principalIds = [], limit = OPEN_WAIT_MAX }) => {
  if (senderOpenId && principalIds.includes(senderOpenId)) return []
  return (store?.list?.() || []).filter((wait) => isPromiseWait(wait) && isParked(wait.status) && (!atMs || registeredMsOf(wait) <= atMs))
    .sort((a, b) => registeredMsOf(b) - registeredMsOf(a)).slice(0, limit)
    .map((wait) => ({ wait, via: 'open', keys: [], strength: 'open' }))
}

/**
 * 从候选里定交给模型读的那几张（纯函数）：精确对上的全给（同一个 bug 两个群都在等，一句「好了」两边都等到，扇出）；
 * 没有精确的，宽的只在恰好一张时给，好几张就是认不出（ambiguous，只记日志，不猜）。
 */
export const pickSubjectWaits = (matches = []) => {
  const precise = matches.filter((m) => m.strength === 'precise')
  if (precise.length) return { matches: precise, ambiguous: [] }
  const broad = matches.filter((m) => m.strength === 'broad')
  return broad.length === 1 ? { matches: broad, ambiguous: [] } : { matches: [], ambiguous: broad.map((m) => m.wait.id) }
}

/** 往在等单上记一笔等到的东西（纯函数，改传进来的单）：{ at, from: message | event, source, verdict, evidence, ref, eta? }。 */
export const appendWaitLog = (wait, entry) => {
  const log = Array.isArray(wait.sessionWait?.log) ? wait.sessionWait.log : []
  wait.sessionWait = { ...(wait.sessionWait || {}), log: [...log, { ...entry, evidence: oneLine(entry.evidence, 300) }].slice(-WAIT_LOG_MAX) }
  return wait
}
/** 最近等到的一条（原提问人追问「好了没」时照它答）。 */
export const latestWaitLog = (wait) => (Array.isArray(wait?.sessionWait?.log) && wait.sessionWait.log.length ? wait.sessionWait.log[wait.sessionWait.log.length - 1] : null)

/** 在等单给模型看的一块（前台 / 分身判断共用）：许给谁、等什么、等了多久、已经等到过什么。 */
export const renderSubjectWaitBlock = ({ matches = [], now = Date.now(), names = {} }) => {
  if (!matches.length) return ''
  const lines = matches.map(({ wait, keys, via }) => {
    const origin = originOf(wait)
    const hours = Math.max(0, Math.round((now - registeredMsOf(wait)) / 3_600_000))
    const last = latestWaitLog(wait)
    const subjects = subjectsOfWait(wait).map(subjectId).join('、')
    const how = via === 'open' ? '（本条没对上事项键、也不是登记的被等的人，只是他还开着的单，明确在说这件事才算）' : keys?.length ? `（本条对上 ${keys.join('、')}）` : '（本条是被等的人说的）'
    const waited = (Array.isArray(wait.waits) ? wait.waits : []).map((w) => w?.name).filter(Boolean)
    return `- ${wait.id}：许给 ${names[origin.askerId] || wait.operatorName || '对方'}（${wait.chatName || origin.chatId || '?'}）——${wait.sessionWait?.item || wait.summary || ''}；等的事项 ${subjects || '（无）'}${waited.length ? `，等 ${waited.join('、')}` : ''}${how}；已等 ${hours} 小时${last ? `；之前记过：${last.evidence}` : ''}`
  })
  return `【可能接的在等单】（aven 许了下文、还没兑现的；这条要是在说其中的事，填 waitReply：done = 有结论了（好了 / 修好了 / 说做不了 / 换了方案都算），progress = 还在处理、没结论（给了时间填 waitEta），other = 不是在说这件事）\n${lines.join('\n')}`
}

/**
 * 结构事件对上的在等单（纯函数）：event = { source（SUBJECT_SOURCES 的键）, subjects, verdict: done | progress, evidence, ref, at }。
 * 精确键对上才算；source 是 broad 的（部署）需求号对上也算。只认事件之前登记的。
 */
export const subjectEventMatches = ({ store, event }) => {
  const source = SUBJECT_SOURCES[event?.source]
  if (!source) return []
  const ids = new Set((event.subjects || []).map((s) => subjectId(normalizeSubject(s))).filter(Boolean))
  const atMs = Date.parse(event.at || '') || Date.now()
  // task 键 = 在等单自己的 id（链：子单等到了 → 父单），不论父单是不是按事项认的。
  const byId = (store?.list?.() || []).filter((wait) => isSessionWaitTask(wait) && isParked(wait.status) && ids.has(`task:${wait.id}`))
  const bySubject = openSubjectWaits(store).filter((wait) => !byId.includes(wait) && registeredMsOf(wait) <= atMs && subjectsOfWait(wait).some((s) => ids.has(subjectId(s)) && (isPreciseSubject(s) || source.broad)))
  return [...byId, ...bySubject]
}

/**
 * 结构事件进来（各判结论的模块调，只传结论，不管有哪些在等单）：对上的单各记一笔，返回 [{ wait, entry }] 交给 resolveSubjectWait / actOnSubjectResults。
 * 同一事件（ref 相同）重复进来不重复记。
 */
export const noteSubjectEvent = ({ store, event, now = Date.now() }) => {
  const out = []
  for (const wait of subjectEventMatches({ store, event })) {
    const log = wait.sessionWait?.log || []
    if (event.ref && log.some((item) => item.ref === event.ref && item.verdict === event.verdict)) continue
    const entry = { at: iso(now), from: 'event', source: event.source, verdict: event.verdict === 'done' ? 'done' : 'progress', evidence: event.evidence || '', ref: event.ref || null, ...(event.eta ? { eta: event.eta } : {}) }
    appendWaitLog(wait, entry)
    store.upsert(wait)
    out.push({ wait, entry })
  }
  return out
}

/** 等到了要接着做的那份：原来的 owes 带上「等到了什么」（执行器照它做完、回 origin）。纯函数。 */
export const resumeWithEvidence = ({ wait, entry, progress = false }) => {
  const resume = wait?.sessionWait?.resume
  if (!resume?.drafted || !resume.owes) return null
  const arrived = oneLine(entry?.evidence, 240)
  const todo = progress
    ? `把新进展告诉对方（事情还没完，接着等）：${arrived}`
    : `${resume.owes.todo}${arrived ? `（等到了：${arrived}）` : ''}`
  return { drafted: resume.drafted, owes: { ...resume.owes, todo: oneLine(todo, 400), when: 'now', waitFor: null }, waitId: wait.id }
}

/**
 * 读成什么之后这张单怎么走（纯函数，改传进来的单和 store）：
 *   · done（第一次）：记 answeredAt、结掉，返回 followUp（接着做 + 回 origin）；有 parent 的同时返回 parentEvent（child_wait）；
 *   · progress 带了时间（eta，E2「改变对方安排的进展」）：记下到点，返回 progressFollowUp（回对方一句新进展，单不关）；
 *   · 其余只记不回。
 */
/** 子单等到了 → 挂着的父单收到的 child_wait 事件（按事项认的子单由 resolveSubjectWait、别的子单由 lib/lark-wait-reply noteWaitReply 发，同一个单形）。 */
export const childWaitEventOf = ({ wait, evidence, at }) => ({ source: 'child_wait', subjects: [{ type: 'task', key: wait.sessionWait.parent }], verdict: 'done', evidence, ref: `child:${wait.id}`, at })

export const resolveSubjectWait = ({ store, wait, entry, now = Date.now() }) => {
  if (!wait || !isParked(wait.status)) return {}
  if (entry.verdict === 'done' && !wait.sessionWait?.answeredAt) {
    wait.sessionWait = { ...(wait.sessionWait || {}), answeredAt: iso(now), answeredIn: entry.ref || null }
    store.upsert(wait)
    const followUp = resumeWithEvidence({ wait, entry })
    store.supersede?.({ id: wait.id, note: `等到了（${entry.source || entry.from}：${oneLine(entry.evidence, 80)}），接着做、回原话题，结掉。` })
    const parent = wait.sessionWait?.parent || null
    return { followUp, ...(parent ? { parentEvent: childWaitEventOf({ wait, evidence: entry.evidence, at: iso(now) }) } : {}) }
  }
  if (entry.verdict === 'progress' && entry.eta && wait.sessionWait?.eta !== entry.eta) {
    wait.sessionWait = { ...(wait.sessionWait || {}), eta: entry.eta, expireAt: entry.eta }
    store.upsert(wait)
    return { progressFollowUp: resumeWithEvidence({ wait, entry, progress: true }) }
  }
  return {}
}

/**
 * 异步那步：对每个 { wait, entry } 走 resolveSubjectWait，开下文单（open = lib/lark-twin-takeover openDraftFollowUp），
 * 链上的父单收到 child_wait 事件接着走。返回 [{ waitId, how, ok, reason? }]。
 */
export const actOnSubjectResults = async ({ config, store, results = [], now = Date.now(), deps = {} }) => {
  const open = deps.openFollowUp || (async (args) => (await import('./lark-twin-takeover.mjs')).openDraftFollowUp(args))
  const out = []
  const queue = [...results]
  for (let guard = 0; queue.length && guard < 20; guard += 1) {
    const { wait, entry } = queue.shift()
    const resolved = resolveSubjectWait({ store, wait, entry, now })
    const next = resolved.followUp || resolved.progressFollowUp
    if (next) {
      const opened = await Promise.resolve(open({ config, store, drafted: { ...next.drafted, owes: next.owes }, resumed: true })).catch((error) => ({ ok: false, reason: String(error?.message || error).slice(0, 120) }))
      out.push({ waitId: wait.id, how: resolved.followUp ? 'done' : 'progress', ok: Boolean(opened?.ok), ...(opened?.ok ? {} : { reason: opened?.reason || '?' }) })
      console.log(`[lark-gateway] 在等 ${wait.id}（按事项）${resolved.followUp ? '等到了' : '有新进展'}：${opened?.ok ? '开下文单回原话题' : `下文单没开成（${opened?.reason || '?'}）`}`)
    } else {
      out.push({ waitId: wait.id, how: 'logged', ok: true })
    }
    if (resolved.parentEvent) queue.push(...noteSubjectEvent({ store, event: resolved.parentEvent, now }))
  }
  return out
}

/** 结构事件的一站式入口（判结论的模块调这一个）：记账 + 接着做。失败只记日志，绝不挡调用方。 */
export const publishSubjectEvent = async ({ config, store, event, now = Date.now(), deps = {} }) => {
  try {
    const results = noteSubjectEvent({ store, event, now })
    return results.length ? await actOnSubjectResults({ config, store, results, now, deps }) : []
  } catch (error) {
    console.warn(`[lark-gateway] 事项事件 ${event?.source || '?'} 处理失败（忽略）：${String(error?.message || error).slice(0, 160)}`)
    return []
  }
}
