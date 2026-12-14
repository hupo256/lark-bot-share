/**
 * 需求候选（aven 12-08 判断标准收口，judgment.md §2；方案 docs/plan/plan-single-judgment-2026-12-08.md 5.2）：
 * 代码只把「这条可能归哪个需求」的线索摆全、每个记来源，**不定**——前台从里面挑（工作单 project），挑的不在候选里或给了 null 按定不出（停下问 aven）。
 * 取代原来四套各自定需求号的结构规则（lark-ingest resolveProject / projectFromQuote、lark-twin-project 四步、群绑定表取最近那个），
 * PR-02875 就挂错过三次（11-30 群名两个号取第一个、12-07 群名猜错、12-08 正文写「02875」认不出 → 落到群最近绑的 02838）。
 *
 * 来源（from）：
 *   text 本条正文 · quote 被引用那条 · ask 回我们登记的问 · thread 同话题前一单 · chat 这个群绑的（全部，不只最近那个）· chatName 群名
 *   context 上下文正文（代答私聊读回来的引用 / 话题 / 之前的消息）· peer 对方最近在聊的（名录主题 + 观察账里他找 aven 的群）· tasks 他最近提的单
 * 另给每个候选标本机事实：worktree（~/github/<ID> 在）、branch（acme-web 里有 origin/feature/<ID> 的本地远端引用，不联网）。
 * 这两样不单独成候选（本机 worktree 一堆，全列上是噪声），只给前台挑的时候参考。
 *
 * soleProjectOf：候选只剩一个需求号时入口先填 task.project（上下文包、附件目录要用），好几个 / 没有都填 null，最后以前台的工作单为准。
 * 回登记的问那一单（ask）例外：问是我们登记时就带着需求号的（结构，aven 12-07 PR-02875），入口直接用它，前台照样可以改。
 * 只认需求号这种固定格式（lib/lark-project-id），不解释人话（四条不变式第 1 条）。网关进程里跑：只读本机文件，不起子进程。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { loadPeople } from './lark-people-directory.mjs'
import { loadProjectChats, projectsForChat } from './lark-project-chats.mjs'
import { consumerRoot, worktreesDir } from './lark-paths.mjs'
import { isProjectId, matchProjectIds, safeProject } from './lark-project-id.mjs'
import { PROJECT_NONE, normalizeWorkOrder } from './lark-work-order.mjs'

export const CANDIDATE_SOURCES = Object.freeze(['ask', 'text', 'quote', 'thread', 'chat', 'chatName', 'context', 'peer', 'tasks'])
export const PEER_RECENT_MS = 7 * 86_400_000

const uniqueIds = (ids) => [...new Set(ids.map(safeProject).filter(Boolean))]
const idsInTexts = (texts = []) => uniqueIds(texts.flatMap((text) => matchProjectIds(text)))

/**
 * 摆候选（纯函数）。每个来源给需求号列表；返回 [{ id, from: [来源…], worktree?, branch? }]，按来源先后（CANDIDATE_SOURCES）、同号合并。
 * local：{ worktrees: Set|数组, branches: Set|数组 }（本机事实，可注入）。
 */
export const collectProjectCandidates = ({ ask = null, text = '', quote = '', thread = null, chat = [], chatName = '', contextTexts = [], peer = [], tasks = [], local = null } = {}) => {
  const bySource = {
    ask: uniqueIds([ask]),
    text: idsInTexts([text]),
    quote: idsInTexts([quote]),
    thread: uniqueIds([thread]),
    chat: uniqueIds(chat),
    chatName: idsInTexts([chatName]),
    context: idsInTexts(contextTexts),
    peer: uniqueIds(peer),
    tasks: uniqueIds(tasks),
  }
  const has = (set, id) => Boolean(set) && (set instanceof Set ? set.has(id) : set.includes(id))
  const out = new Map()
  for (const from of CANDIDATE_SOURCES) {
    for (const id of bySource[from]) {
      if (!out.has(id)) out.set(id, { id, from: [] })
      out.get(id).from.push(from)
    }
  }
  return [...out.values()].map((row) => ({
    ...row,
    ...(has(local?.worktrees, row.id) ? { worktree: true } : {}),
    ...(has(local?.branches, row.id) ? { branch: true } : {}),
  }))
}

/** 入口先填的需求号（纯函数）：有 ask 用它；否则候选恰好一个才填，好几个 / 没有 → null。 */
export const soleProjectOf = (candidates = []) => {
  const ask = candidates.find((row) => row.from.includes('ask'))
  if (ask) return { project: ask.id, via: 'ask' }
  return candidates.length === 1 ? { project: candidates[0].id, via: candidates[0].from[0] } : { project: null, via: null }
}

/** 候选里的需求号（工作单 project 核「在不在候选里」用）。 */
export const candidateIds = (candidates = []) => candidates.map((row) => row.id)

/**
 * 前台判完之后单上的需求号（纯函数，§2）：工作单挑了候选里的号用它；"none"（本来不属于需求）清掉；没定出（null / 不在候选里）留入口填的——
 * 入口只在候选恰好一个（或回登记的问）时才填，所以几个都说得通时这里还是 null，由落地停下问 aven（lib/lark-intake-holds holdProjectAsk）。
 * order：已收口的工作单；没有工作单（旧单）原样返回入口的。
 */
export const projectAfterFront = (task, order) => {
  if (!order) return task?.project || null
  if (order.project === PROJECT_NONE) return null
  return order.project || task?.project || null
}
/** 分类结果（前台原始输出）→ 单上的需求号：落地前就要用的地方（代答单定道 lib/lark-twin-intake）先算，不写单。 */
export const frontProjectOf = (task, cls) => projectAfterFront(task, cls?.workOrder ? normalizeWorkOrder(cls.workOrder, { candidates: Array.isArray(task?.projectCandidates) ? task.projectCandidates : null }) : null)

/** 负责人放行「定不出需求」那张单时带的需求号（纯函数）：话里恰好认出一个号就按它（他定的优先，不要求在候选里），否则 null（照原样按无需求放行）。 */
export const releaseProjectOf = (text) => {
  const ids = idsInTexts([text])
  return ids.length === 1 ? ids[0] : null
}

// ——— 来源的输入（只读本机）———

const inWindow = (at, { sinceMs, untilMs }) => {
  const ms = Date.parse(at || '')
  return Number.isFinite(ms) && ms >= sinceMs && ms <= untilMs
}

/** 群 → 它绑的全部需求（绑定表，新绑的在前）。 */
export const chatProjectsOf = (chatId, chats = loadProjectChats()) => projectsForChat(chats, chatId)

/**
 * 对方最近在聊的需求（纯函数）：名录主题（先认主题上记的 project；没记的看主题文字和主题那张单）+ 观察账里他在哪些群找过 aven（群 → 绑定的需求 + 群名里的号）。
 * 私聊记录不看；窗口外的不看。
 */
export const peerProjectsOf = ({ sender, person = null, observations = [], projectsOfChat = () => [], taskProject = () => '', sinceMs, untilMs }) => {
  if (!sender) return []
  const window = { sinceMs, untilMs }
  const topics = (Array.isArray(person?.topics) ? person.topics : []).filter((topic) => inWindow(topic?.at, window))
  const fromTopics = topics.flatMap((topic) => (isProjectId(topic.project) ? [topic.project] : [...matchProjectIds(topic.topic || ''), topic.taskId ? taskProject(topic.taskId) : '']))
  const groups = observations.filter((record) => record?.sender === sender && record.source !== 'p2p' && record.chatType !== 'p2p' && record.chatId && inWindow(record.at, window))
  const fromGroups = groups.flatMap((record) => [...projectsOfChat(record.chatId), ...matchProjectIds(record.chatName || '')])
  return uniqueIds([...fromTopics, ...fromGroups])
}

/** 本机任务库里他最近提过的单的需求号（纯函数）：operator 是他、窗口内、合法需求号、不算当前这张。 */
export const taskProjectsOf = ({ sender, tasks = [], sinceMs, untilMs, excludeId = null }) => {
  if (!sender) return []
  return uniqueIds(tasks.filter((task) => task?.operator === sender && task.id !== excludeId && inWindow(task.createdAt, { sinceMs, untilMs })).map((task) => task.project))
}

const defaultPeople = () => (process.env.NODE_TEST_CONTEXT ? {} : loadPeople())
/** peer / tasks 两路的输入（名录、绑定表、观察账、任务库）。people / chats 可注入（单测）；node --test 下名录默认读空。 */
export const localPeerInputs = ({ sender, atMs = Date.now(), observations = [], store = null, excludeId = null, people = defaultPeople(), chats = loadProjectChats(), windowMs = PEER_RECENT_MS }) => {
  const tasks = typeof store?.list === 'function' ? store.list() : []
  const window = { sinceMs: atMs - windowMs, untilMs: atMs }
  const taskProject = (id) => (typeof store?.get === 'function' ? store.get(id)?.project : null) || ''
  return {
    peer: peerProjectsOf({ sender, person: people?.[sender] || null, observations, projectsOfChat: (chatId) => projectsForChat(chats, chatId), taskProject, ...window }),
    tasks: taskProjectsOf({ sender, tasks, excludeId, ...window }),
  }
}

// 本机事实：~/github/<ID> worktree、acme-web 的 origin/feature/<ID> 远端引用（读 .git 的 refs 和 packed-refs，不起 git、不联网）。60 秒缓存。
const LOCAL_TTL_MS = 60_000
let localCache = null
const gitDirOf = (root) => {
  const dotGit = join(root, '.git')
  try {
    const text = readFileSync(dotGit, 'utf8') // worktree 里 .git 是文件：gitdir: …
    const match = text.match(/^gitdir:\s*(.+)$/m)
    return match ? match[1].trim().replace(/\/worktrees\/[^/]+$/, '') : dotGit
  } catch {
    return dotGit
  }
}
export const readLocalProjectFacts = ({ worktreeRoot = worktreesDir, repo = consumerRoot, now = Date.now(), fresh = false } = {}) => {
  if (process.env.NODE_TEST_CONTEXT && !fresh) return { worktrees: new Set(), branches: new Set() }
  if (!fresh && localCache && now - localCache.at < LOCAL_TTL_MS) return localCache.facts
  const worktrees = new Set()
  try {
    for (const name of readdirSync(worktreeRoot)) if (safeProject(name) === name && existsSync(join(worktreeRoot, name, '.git'))) worktrees.add(name)
  } catch {}
  const branches = new Set()
  const gitDir = gitDirOf(repo)
  try {
    for (const name of readdirSync(join(gitDir, 'refs/remotes/origin/feature'))) if (safeProject(name)) branches.add(safeProject(name))
  } catch {}
  try {
    for (const match of readFileSync(join(gitDir, 'packed-refs'), 'utf8').matchAll(/ refs\/remotes\/origin\/feature\/([^\s]+)$/gm)) if (safeProject(match[1]) === match[1].toUpperCase()) branches.add(safeProject(match[1]))
  } catch {}
  const facts = { worktrees, branches }
  localCache = { at: now, facts }
  return facts
}

/** 前台用的【需求候选】块（纯函数）：没有候选也给一句「没有」（旧单没有 projectCandidates 字段的由调用方不拼）。 */
export const SOURCE_LABEL = Object.freeze({ ask: '回我们登记的问', text: '本条正文', quote: '被引用那条', thread: '同话题前一单', chat: '本群绑定', chatName: '群名', context: '上下文', peer: '对方最近在聊', tasks: '他最近提的单' })
export const renderCandidatesBlock = (candidates = []) => {
  if (!candidates.length) return '【需求候选】（没有：这条要么不属于需求，要么定不出）'
  const lines = candidates.map((row) => `- ${row.id}：${row.from.map((from) => SOURCE_LABEL[from] || from).join('、')}${row.worktree ? '；本机有 worktree' : ''}${row.branch ? '；远端有 feature 分支' : ''}`)
  return `【需求候选】（workOrder.project 只能从这里挑，或填 none / null）\n${lines.join('\n')}`
}
