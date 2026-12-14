/**
 * 数字分身旁观打分（worker 侧，aven 11-16，docs/plan/plan-twin-takeover-2026-11-16.md 阶段 ① ②）：跑一条 commandType=twin 的系统任务。
 *   别人私聊 aven 的（source=p2p，aven 11-23 私聊算 @分身，lib/lark-twin-dm）走同一条路，上下文拉那段私聊，提示换私聊的说法。
 *   判断：观察账新记一条就判（aven 11-23：不许攒 10 分钟再判），按 persona 判五选一。材料和 bot 自己接 @ 时同一份（B4，lib/lark-twin-context）：
 *     引用的那条 + 所在那一串最近 20 条 + aven / 他的机器人最后一次说话之后的全部；bot 在的群读本机存档，别的用 aven 身份拉。
 *     连发只看结构：同一个人在同一个会话里后面还有一条在等判，这条先不判（等那条判时看它在不在那一串的连发里，在就并入）；
 *     那条判完这条还没被并掉，就单独判。
 *     取不到材料：瞬时的（断网 / 限流）不算失败、下一趟再试；aven 读不到这个会话的直接记跳过；别的照旧三次后不再试。
 *   提醒：bot 判该接、满 2 小时（只在工作时段发）、aven 在那个群还没说过话 → 私信 aven 一条（bot 身份发）；说过了就记一笔不提醒。
 *   对分：满 24 小时后拉之后的消息，让另一个模型拿 aven 的实际做法给判断打分。机器人在群里的每条话按结构标来源（发件簿 → 那张单谁交办的），
 *     连同 aven 对机器人说的原话、事后的纠正一起给打分模型（docs/plan/plan-context-2026-11-23.md 第 5 节）。
 * 不在群里说话、不建别的任务。模型直接起 claude（单发、无工具、--safe-mode），花费记在 runtime/lark-twin-shadow.jsonl。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { noteQuotaPause, notifyQuotaPause, QUOTA_RESET_SLACK_MS } from './lark-ai-quota.mjs'
import { callClaudeJson } from './lark-claude-json.mjs'
import { mapGrouped } from './lark-concurrency.mjs'
import { readPersona } from './lark-classify-prompt.mjs'
import { resolveChatName } from './lark-cli.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { append as appendJsonl, readCorrections } from './lark-feedback-log.mjs'
import { packAnchorIds, packEnabled } from './lark-twin-pack-feed.mjs'
import { runPackTurns } from './lark-twin-pack-run.mjs'
import { callClaudeSession } from './lark-claude-json.mjs'
import { listOutbox } from './lark-outbox.mjs'
import { larkTasksDir, larkTwinObservationsPath, larkTwinWatchStatePath } from './lark-paths.mjs'
import { loadPeople } from './lark-people-directory.mjs'
import { knownSecretsCache, redactDmText } from './lark-twin-dm.mjs'
import { fetchJudgeContext, judgeMaterialOf } from './lark-twin-context.mjs'
import { judgeDm } from './lark-twin-dm-judge.mjs'
import { readTwinObservations } from './lark-twin-ledger.mjs'
import { appendTwinInput, judgeInputOf } from './lark-twin-inputs.mjs'
import { buildGradePrompt, buildJudgePrompt, normalizeVerdict, renderGaveUpText, renderRemindText, requirementIds, twinAddressed, twinSubjectMaterial, waitHeardEventOf } from './lark-twin-prompts.mjs'
import { i18nKeyChecker } from './lark-i18n-keys.mjs'
import { isPromiseWait } from './lark-subject-waits.mjs'
import { MAX_TRANSIENT_ATTEMPTS, RATE_LIMIT_HOLD_MS, SHADOW_TIMING, appendShadow, burstOf, isRemindHour, pendingShadowWork, readShadowEvents, reduceShadow } from './lark-twin-shadow-state.mjs'
// 拉消息那几样拆到 lib/lark-twin-lines（12-02），原名在这里再导出，调用方不用改。
import { principalAnswered } from './lark-principal-answered.mjs'
import { answeredInLedger } from './lark-reply-obligation.mjs'
import { BEFORE_MS, fetchBotDmLines, fetchChatWindow, fetchDirectLines, fetchPrincipalReacted, fetchThreadWindow, mergeLines, minuteOf, reactionsOf, splitAroundAsk, toShadowLine } from './lark-twin-lines.mjs'
import { labelBotLines, orderLines, correctionsFor, fetchCommitLines, gradeConfigOf, gradeByConfig } from './lark-twin-grade.mjs'
// 拆到 lib/lark-twin-grade.mjs 的（体量预算），原名在这里再导出，调用方不用改。
export { OUTBOX_KEPT_MS, botLineOrigin, labelBotLines, orderLines, correctionsFor, fetchCommitLines, GRADE_DEFAULTS, gradeConfigOf, gradeByConfig } from './lark-twin-grade.mjs'
export { fetchBotDmLines, fetchChatWindow, fetchDirectLines, fetchPrincipalReacted, fetchThreadWindow, splitAroundAsk, toShadowLine }

// 一趟任务：最多开 judge × passes 条判断（空出位子就补，跑的这段时间里又记进来的接着判，见 judgeAll）；对分一趟最多 8 条，all 任务对完再判一轮新到的。
export const PER_RUN = Object.freeze({ judge: 8, grade: 8, passes: 4 })
// 最多几个会话同时判 / 一趟对分最多几条同时对（aven 12-02：能并行的尽可能并行；模型调用是网络等待，不占本机算力）。
export const JUDGE_CONCURRENCY = 4
export const GRADE_CONCURRENCY = 3
// 旁观任务分两种（aven 12-02：判断在代答的主路上，不能排在对分后面）：judge = 判断 + 提醒，grade = 对分；老任务没写的按 all（两样都做）。
export const TWIN_MODES = Object.freeze(['judge', 'grade', 'all'])
// 任务库里这张单（worker 直接读文件；单了结一两天后会清，读不到返回 null——来源主要靠下面两本不会清的账认）。
export const readTaskFile = (id, { dir = larkTasksDir } = {}) => {
  try {
    if (process.env.NODE_TEST_CONTEXT && dir === larkTasksDir) return null
    const file = join(dir, `${String(id).replace(/[^\w.-]/g, '_')}.json`)
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    return null
  }
}

// 挂着的按事项认的在等单（aven 12-09，lib/lark-subject-waits）：worker 不持有任务库，直接读任务目录里在等单那几个文件（sw- 会话登记 / wa- 放行草稿许的下文），
// 只留许下文的（按事项认的 + 没键的 work_after，没键的只进兜底候选，aven 12-09 C）；挂没挂着由认单那步看。读不到返回 []；单测默认路径不读。
export const readSubjectWaitTasks = ({ dir = larkTasksDir } = {}) => {
  if (process.env.NODE_TEST_CONTEXT && dir === larkTasksDir) return []
  try {
    return readdirSync(dir).filter((name) => /^(?:sw|wa)-.*\.json$/.test(name)).flatMap((name) => {
      try {
        const task = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        return isPromiseWait(task) ? [task] : []
      } catch {
        return []
      }
    })
  } catch {
    return []
  }
}

// 起一次 claude（单发、无工具）：lib/lark-claude-json，这里转出去给老调用方（脚本 / 口吻 / bug 备注）。
export { callClaudeJson }

export const readStartedAt = (path) => {
  try {
    return existsSync(path) ? Date.parse(JSON.parse(readFileSync(path, 'utf8')).startedAt || '') || 0 : 0
  } catch {
    return 0
  }
}

// 私聊正文不存档（aven 11-23）：判断 / 对分事件里模型写的那几句（gist / draft / reason / note）落盘前再过一遍打码。
const knownSecrets = knownSecretsCache()
// 这条在拉回来的消息里找不到时用什么顶：群里的用观察账记的原话；私聊的观察账不存正文，没有就是拉不到（下一趟再试）。
const askFallback = (item, who) => {
  if (item.source === 'p2p') throw new Error('拉不到这条私聊')
  return { at: item.at, who, text: item.text }
}
// 对分时找相关提交用的需求号：私聊行落盘前算好存着（requirements），群里的从群名和原话里取。
const requirementsOf = (item) => (Array.isArray(item.requirements) ? item.requirements : requirementIds(`${item.chatName || ''} ${item.text || ''}`))

const REAL_DEPS = {
  fetchChat: fetchChatWindow,
  fetchThread: fetchThreadWindow,
  reacted: fetchPrincipalReacted,
  directLines: fetchDirectLines,
  botDmLines: fetchBotDmLines,
  outbox: ({ chatId, sinceMs }) => listOutbox({ chatId, sinceMs }),
  corrections: ({ sinceMs }) => readCorrections({ sinceMs }),
  taskOf: (id) => readTaskFile(id),
  judgeContext: (input) => fetchJudgeContext(input),
  redact: (text) => redactDmText(text, { known: knownSecrets() }),
  commitLines: fetchCommitLines,
  callModel: callClaudeJson,
  send: sendPrincipalNote,
  observations: () => readTwinObservations(),
  appendObservation: (record) => appendJsonl(larkTwinObservationsPath, record, console.warn),
  callSession: callClaudeSession,
  events: () => readShadowEvents(),
  appendEvent: (record) => appendShadow(record),
  startedAt: () => readStartedAt(larkTwinWatchStatePath),
  // 额度用完：记进整机共用的暂停（lib/lark-ai-quota，领任务口径据此停领），返回 { pausedUntil, fresh }；fresh 的私信负责人一次。
  noteQuota: (input) => noteQuotaPause(input),
  notifyQuota: (pausedUntil, config) => notifyQuotaPause({ localConfig: config, pausedUntil }),
  persona: () => readPersona(),
  people: () => loadPeople(),
  chatName: (chatId) => resolveChatName(chatId),
  // 群里判断的原样输入（lib/lark-twin-inputs，aven 12-08）：出了乌龙冻结成题用。
  saveInput: (row) => appendTwinInput(row),
  // 按事项认的在等单（aven 12-09）：挂着的单 + 语言包查询（文案 key 只认语言包里真有的）。单测不读本机语言包。
  subjectWaits: () => readSubjectWaitTasks(),
  isI18nKey: () => (process.env.NODE_TEST_CONTEXT ? null : i18nKeyChecker()),
}

const nameOf = (record, people) => record.senderName || people?.[record.sender]?.name || '?'
// 追问接的那条 @（观察账里 messageId = followUpOf 的那行）→ 判断提示的一行；账上找不到返回 null（照样按追问那套判，只是不单列）。
export const anchorLineOf = ({ record, observations = [], people = {} }) => {
  const anchor = observations.find((row) => row?.messageId === record?.followUpOf && row.kind === 'asked')
  return anchor ? { at: anchor.at, who: nameOf(anchor, people), text: anchor.text || '' } : null
}

// onJudged：每判完一条（有新判断）调一次（回调还没回来时又判完的攒成一次）——worker 借它回写一次任务状态，网关当场挑阶段 ③ 的代答（lib/lark-twin-watch takeover），不等 5 分钟一轮。
export const runTwinShadow = async ({ config = {}, now = null, deps: overrides = {}, onJudged = null, mode = 'all' }) => {
  const judging = mode !== 'grade'
  const gradingOn = mode !== 'judge'
  const deps = { ...REAL_DEPS, ...overrides }
  // 一趟任务可能跑几分钟（对分要调好几次模型）：每一步用当下的时刻，新到的消息才能在这一趟里就判。单测传固定的 now。
  const clock = () => now ?? Date.now()
  const stamp = () => new Date(clock()).toISOString()
  const principal = config.notifyOpenId
  const botIds = [config.botOpenId, config.botAppId].filter(Boolean)
  const twin = config.twin || {}
  const judgeModel = twin.judgeModel || config.claudeModel || null
  const judgeEffort = twin.judgeEffort || 'high'
  const gradeConfig = gradeConfigOf(twin)
  const people = deps.people()
  const done = { judged: 0, merged: 0, graded: 0, reminded: 0, quiet: 0, failed: 0 }
  // 这一趟里追加的事件：下一遍算待办时并进去（账本落盘是异步可见的，测试替身也不回读）。
  const appended = []
  const record = (event) => { appended.push(event); deps.appendEvent(event) }
  const snapshot = () => {
    const observations = deps.observations()
    const states = reduceShadow([...deps.events(), ...appended])
    return { observations, states, work: pendingShadowWork({ observations, states, now: clock(), startedAt: deps.startedAt(), packAnchors: packEnabled(config) ? (deps.packAnchors || packAnchorIds)() : null }) }
  }
  // 额度用完 / 限流（error.cause，lib/lark-claude-json 认的结构化原因，不认错误文字）：挂起到什么时候。额度的记进整机暂停（首条私信负责人一次），
  // 到恢复时刻再多等一会儿；限流的过 5 分钟。不是这两类返回 null。资料包（lib/lark-twin-pack-run）用同一份。
  const holdFor = (error) => {
    if (error?.cause === 'rate_limit') return clock() + RATE_LIMIT_HOLD_MS
    if (error?.cause !== 'quota') return null
    const { pausedUntil, fresh } = deps.noteQuota({ resetsAt: error.quota?.resetsAt, text: error.message, source: 'twin-shadow', now: clock() })
    if (fresh) Promise.resolve().then(() => deps.notifyQuota(pausedUntil, config)).catch(() => {})
    return pausedUntil + QUOTA_RESET_SLACK_MS
  }
  // 失败记账按结构分：aven 读不到这个会话 → 跳过（不白跑三次）；额度 / 限流 → 挂起、到点补判，不算次数（12-05 晚额度用完，一条连判失败 3 次被放弃、晾了 13 小时）；
  // 判断出错的 → 一律按瞬时的退避重试（1/2/4/8/20 分钟）：模型接口的报错认不全（12-09「400 no available source」35 秒连试 3 次就丢了），
  // 没判成又都不是这条消息自己的问题；试到头带 gaveUp，这一趟收尾时私信他。对分 / 提醒照旧：瞬时的不占三次的名额，别的算一次。
  const fail = (item, stage, error) => {
    done.failed += 1
    const reason = String(error?.message || error).slice(0, 200)
    const until = error?.permanent ? null : holdFor(error)
    if (error?.permanent) record({ kind: 'skipped', id: item.messageId, stage, reason, at: stamp() })
    else if (until) record({ kind: 'failed', id: item.messageId, stage, reason, at: stamp(), hold: error.cause, until })
    else {
      const judge = stage === 'judge'
      const tries = judge ? (reduceShadow([...deps.events(), ...appended]).get(item.messageId)?.transientAttempts || 0) + 1 : 0
      record({ kind: 'failed', id: item.messageId, stage, reason, at: stamp(), ...(judge || error?.transient ? { transient: true } : {}), ...(tries >= MAX_TRANSIENT_ATTEMPTS ? { gaveUp: true } : {}) })
    }
  }
  // 判断的材料（B4）：和 bot 自己接 @ 时同一份（lib/lark-twin-context）。
  const judgeMaterial = async (item) => judgeMaterialOf({ ctx: await deps.judgeContext({ record: item, config }), record: item, principal, fallbackName: people?.[item.sender]?.name || null })
  // 事项键候选 + 可能接的在等单（aven 12-09）：texts 由调用方按这条的材料给；资料包（lib/lark-twin-pack-run）用同一份。
  const names = Object.fromEntries(Object.entries(people || {}).map(([id, person]) => [id, person?.name || null]).filter(([, name]) => name))
  const subjectMaterial = ({ texts, senderOpenId = null, addressed = false, atMs = clock() }) => twinSubjectMaterial({ texts, waits: deps.subjectWaits() || [], senderOpenId, addressed, atMs, principalIds: [principal].filter(Boolean), isI18nKey: deps.isI18nKey(), names, now: clock() })
  // 逐条判 / 私聊那条的 texts：本条 + 引用的那条 + 之前 @ 他的那条（追问）+ 在话题里时话题之前的消息。
  const subjectsOfItem = ({ item, ask, quoted = [], before = [], streamKind, anchor }) => subjectMaterial({
    texts: [{ text: ask?.text || item.text || '', from: 'text' }, ...quoted.map((line) => ({ text: line.text, from: 'quote' })), ...(anchor ? [{ text: anchor.text, from: 'context' }] : []), ...(streamKind === 'thread' ? before.map((line) => ({ text: line.text, from: 'thread' })) : [])],
    senderOpenId: item.sender || null, addressed: twinAddressed(item), atMs: Date.parse(ask?.at || '') || Date.parse(item.at || '') || clock(),
  })
  const contextOf = async (item, endMs) => {
    const askMs = Date.parse(item.at)
    const chat = await deps.fetchChat({ chatId: item.chatId, startMs: askMs - BEFORE_MS, endMs, principal, botIds })
    const thread = await deps.fetchThread({ threadId: item.thread, startMs: askMs - BEFORE_MS, endMs, principal, botIds })
    const lines = mergeLines(chat, thread)
    if (!lines) throw new Error('拉不到群消息')
    const ask = lines.find((line) => line.id === item.messageId) || askFallback(item, nameOf(item, people))
    // 这条所在的那一串：在话题里（话题那一路带着它）就是这个话题，否则是主消息流（私聊全是主消息）。
    const stream = thread.some((line) => line.id === item.messageId) ? [...thread].sort((a, b) => a.atMs - b.atMs) : chat.filter((line) => line.top !== false)
    const { before, after } = splitAroundAsk(lines, { askId: item.messageId, askMs })
    return { ask, stream, before: before.slice(-10), after }
  }

  // 到了就判：连发的只判最新那条，前面的记成并入（这一趟里已经被并掉的跳过）。这一趟里失败过的留给下一趟（一趟只记一次失败）。
  const failedNow = new Set()
  const mergedNow = new Set()
  const judgeOne = async ({ item, states, askedIds, askedAt = null }) => {
    try {
      const { ask, stream, before, quoted, fill, streamKind, omitted, images = [] } = await judgeMaterial(item)
      const burst = burstOf({ record: item, stream, askedIds, askedAt })
      const last = burst.at(-1)
      if (last !== item.messageId) {
        // 同一个人后面还有一条：这条并进去，等判那条（它在待办里，空出位子就到）。
        record({ kind: 'merged', id: item.messageId, into: last, at: stamp() })
        mergedNow.add(item.messageId)
        done.merged += 1
        return false
      }
      // 前面几条并进这条（这一趟里并过的、以前就并进这条的不重复记；以前单独判过的也并：一串算一条，以这次为准）。
      for (const id of burst.slice(0, -1)) {
        if (mergedNow.has(id) || states.get(id)?.merged?.into === item.messageId) continue
        record({ kind: 'merged', id, into: item.messageId, at: stamp() })
        mergedNow.add(id)
        done.merged += 1
      }
      // 材料只取到这条为止（同 bot），不给「这条之后」那一块。
      const p2p = item.source === 'p2p'
      // 外部群没点名他的追问：把之前 @ 他的那条找出来单列，提示换「没点名他、先认清在跟谁说」那套（lib/lark-twin-prompts followUp）。
      const anchor = !p2p && item.followUpOf ? anchorLineOf({ record: item, observations: deps.observations(), people }) : null
      const subjects = subjectsOfItem({ item, ask, quoted, before, streamKind, anchor })
      if (subjects.ambiguous.length) console.log(`[lark-twin] ${item.messageId} 只凭需求号 / 人对上好几张在等单（${subjects.ambiguous.join('、')}），认不出，不摆给模型`)
      let verdict
      let out
      if (p2p) {
        // 私聊（aven 12-06）：单独一份提示 + 他知道的事（lib/lark-twin-dm-judge），模型写的几句打码后落盘（正文本身不存）。
        const judged = await (deps.judgeDm || judgeDm)({ record: item, material: { before, ask, quoted, omitted, images, subjects: subjects.subjects, waitBlock: subjects.waitBlock, waitIds: subjects.waitIds }, config, untilMs: clock(), senderName: nameOf(item, people), deps: { persona: deps.persona, people: deps.people, observations: deps.observations, chatName: deps.chatName, redact: deps.redact, callModel: deps.callModel, ...(deps.dmKnow ? { dmKnow: deps.dmKnow } : {}) } })
        verdict = judged.verdict
        out = { usd: judged.usd }
      } else {
        const args = { persona: deps.persona(), chatName: item.chatName || item.chatId, senderName: nameOf(item, people), before, ask, soon: null, quoted, fill, streamKind, omitted, duty: item.duty || null, anchor, images, subjects: subjects.subjects, waitBlock: subjects.waitBlock }
        const prompt = buildJudgePrompt(args)
        deps.saveInput?.({ kind: 'judge', id: item.messageId, chatId: item.chatId, source: item.source || null, messageIds: [...burst, ...(anchor && item.followUpOf ? [item.followUpOf] : [])], input: judgeInputOf(args) })
        out = await deps.callModel({ prompt, model: judgeModel, effort: judgeEffort, ...(images.length ? { readDirs: images.map((path) => dirname(path)) } : {}) })
        const raw = normalizeVerdict(out.json, { now: clock(), subjectCandidates: subjects.subjects, waitIds: subjects.waitIds })
        if (!raw) throw new Error('判断结果不是 JSON')
        // 群里的不带 gist。
        const { gist, ...rest } = raw
        verdict = rest
      }
      record({ kind: 'judged', id: item.messageId, at: stamp(), askedAt: item.at, ...(item.foundAt ? { foundAt: item.foundAt } : {}), chatId: item.chatId, ...(p2p ? { source: 'p2p' } : {}), ...(burst.length > 1 ? { burst: burst.length } : {}), verdict, usd: out.usd })
      // 这条接了在等单（读成 done / progress）：记一行 wait_heard，网关落账时记进那张单、接着做（lib/lark-twin-takeover attachHeardWaits）。
      const heard = waitHeardEventOf({ record: item, verdict, waitIds: subjects.waitIds, text: ask?.text, senderName: nameOf(item, people), chatName: item.chatName || null, at: stamp() })
      if (heard) record(heard)
      done.judged += 1
      return true
    } catch (error) {
      failedNow.add(item.messageId)
      fail(item, 'judge', error)
      return false
    }
  }
  // 判完一条就回调（网关当场挑代答，不等同批里慢的那条）；回调一次一个，回调期间又判完的攒成下一次。抛错不挡。
  let unreported = 0
  let reporting = null
  const report = () => {
    if (!onJudged || reporting) return
    reporting = (async () => {
      while (unreported > 0) {
        const judged = unreported
        unreported = 0
        await Promise.resolve().then(() => onJudged({ judged })).catch(() => null)
      }
      reporting = null
    })()
  }
  // 收工前等在飞的 running 回写落地再返回：否则 worker 紧接着回写 done，running 后到会把单盖回 running（12-08 分身堵 41 分钟）。
  const settled = async () => {
    while (reporting) await reporting
    return done
  }
  // 空出位子就补（aven 12-02「判断别排队」）：最多 JUDGE_CONCURRENCY 条同时判，判完一条当场重算待办、补下一条——跑的这段时间里新到的有位子就开判，
  // 不等这一批里最慢的那条。不同会话的同时判，同一个会话的照旧一条一条（连发并入看的是同一串）；同一个人在同一个会话里后面还有一条在等判的先不判。
  // 一次最多开 PER_RUN.judge × passes 条（和原来分遍判的上限一样），没有可开的、在判的也判完了就收。
  const judgeAll = async () => {
    const cap = PER_RUN.judge * PER_RUN.passes
    const keyOf = (entry) => entry.chatId || entry.messageId
    const inFlight = new Map()
    const busy = new Set()
    let started = 0
    const refill = () => {
      if (started >= cap || inFlight.size >= JUDGE_CONCURRENCY) return
      const { observations, states, work } = snapshot()
      const askedIds = new Set(observations.filter((item) => item.kind === 'asked').map((item) => item.messageId))
      const askedAt = new Map(observations.filter((item) => item.kind === 'asked' && Number.isFinite(Date.parse(item.at))).map((item) => [item.messageId, Date.parse(item.at)]))
      // 只看观察账的结构：会话、发送人、时间。在判的那条也算「后面还有一条」。
      const laterPending = (item) => work.judge.some((other) => other.messageId !== item.messageId && other.chatId === item.chatId && Boolean(other.sender) && other.sender === item.sender
        && Date.parse(other.at) > Date.parse(item.at) && !failedNow.has(other.messageId) && !mergedNow.has(other.messageId))
      for (const item of work.judge) {
        if (started >= cap || inFlight.size >= JUDGE_CONCURRENCY) break
        const key = keyOf(item)
        if (inFlight.has(item.messageId) || busy.has(key) || failedNow.has(item.messageId) || mergedNow.has(item.messageId) || laterPending(item)) continue
        started += 1
        busy.add(key)
        const running = judgeOne({ item, states, askedIds, askedAt }).then((judged) => {
          if (judged) { unreported += 1; report() }
        }).finally(() => {
          inFlight.delete(item.messageId)
          busy.delete(key)
        })
        inFlight.set(item.messageId, running)
      }
    }
    refill()
    while (inFlight.size) {
      await Promise.race(inFlight.values())
      refill()
    }
    while (reporting) await reporting
  }

  // 资料包（aven 12-04，lib/lark-twin-pack-run）：群里的 @ 不逐条判，按包续会话分析；和逐条判（私聊 / 值班群）同时跑。
  const packTurns = async () => {
    if (!packEnabled(config)) return
    const out = await (deps.runPackTurns || runPackTurns)({ config, now: clock, deps: { ...deps, judgeMaterial, subjectMaterial, waitNames: names, holdFor, states: () => reduceShadow([...deps.events(), ...appended]), appendEvent: record, onJudged: ({ judged }) => { unreported += judged; report() } } })
    done.judged += out.decisions
    done.failed += out.failed
  }
  // 试到头没判成的：这一趟合成一条私信他，别静默丢掉。
  const tellGaveUp = async () => {
    const ids = new Set(appended.filter((event) => event.gaveUp).map((event) => event.id))
    if (!ids.size) return
    const items = await Promise.all(deps.observations().filter((item) => item.kind === 'asked' && ids.has(item.messageId)).map(async (item) => ({
      record: item, name: nameOf(item, people), chatName: item.source === 'p2p' ? null : item.chatName || await deps.chatName(item.chatId).catch(() => '') || null,
    })))
    if (items.length) await deps.send({ config, text: renderGaveUpText({ items }), kind: 'twin_remind', idempotencyKey: `twin-giveup-${String(items[0].record.messageId).slice(-24)}` })
  }
  if (judging) {
    await Promise.all([judgeAll(), packTurns()])
    await tellGaveUp()
  }

  if (judging && twin.remind !== false && isRemindHour(clock())) {
    const { states, work } = snapshot()
    for (const item of work.remind) {
      const verdict = states.get(item.messageId)?.judged?.verdict
      try {
        // 还欠不欠话先问回复义务账本（aven 12-09 R4 Helen）：这条、或并进它的连发，分身已经代回过 / 他本人回过的，不提醒、不再去翻消息。
        const mates = [...states].filter(([, state]) => state?.merged?.into === item.messageId).map(([id]) => id)
        if ((deps.answeredInLedger || answeredInLedger)({ chatId: item.chatId, ids: [item.messageId, ...mates] })) {
          record({ kind: 'reminded', id: item.messageId, at: stamp(), silent: true, reason: '回复义务账本记着这条（或并进它的连发）已经回过' })
          done.quiet += 1
          continue
        }
        const askMs = Date.parse(item.at)
        // 从问话那一分钟拉起（时间只到分钟，同一分钟的回话也要在里面，问话那条也在、好比序号）。
        const lines = mergeLines(await deps.fetchChat({ chatId: item.chatId, startMs: minuteOf(askMs), endMs: clock(), principal, botIds }), await deps.fetchThread({ threadId: item.thread, startMs: minuteOf(askMs), endMs: clock(), principal, botIds }))
        if (!lines) throw new Error('拉不到群消息')
        // 他回过了（K1，lib/lark-principal-answered，和代答、出口发前复核同一处判）、或他在这条上贴了表情：不提醒。
        const spoke = principalAnswered({ rows: splitAroundAsk(lines, { askId: item.messageId, askMs }).after, askId: item.messageId, asker: item.sender || null, principal, inThread: item.thread || null, p2p: item.source === 'p2p' })
        if (spoke || reactionsOf(await deps.reacted({ messageId: item.messageId, principal })).length) {
          record({ kind: 'reminded', id: item.messageId, at: stamp(), silent: true, reason: spoke ? 'aven 本人之后在这一串说过话，或代他发的直接回在这条上' : 'aven 在这条上贴了表情' })
          done.quiet += 1
          continue
        }
        const chatName = item.source === 'p2p' ? null : item.chatName || await deps.chatName(item.chatId).catch(() => '') || null
        const sent = await deps.send({ config, text: renderRemindText({ record: { ...item, senderName: nameOf(item, people) }, verdict, chatName }), kind: 'twin_remind', idempotencyKey: `twin-${String(item.messageId).slice(-24)}` })
        if (!sent?.ok) throw new Error(sent?.reason || '私信没发出去')
        record({ kind: 'reminded', id: item.messageId, at: stamp(), noteId: sent.messageId || null })
        done.reminded += 1
      } catch (error) {
        fail(item, 'remind', error)
      }
    }
  }

  if (!gradingOn) return settled()
  const grading = snapshot()
  // 对分的几条同时对（各自一次模型调用、互不依赖）。all（老任务）对完再判一遍新到的；grade 任务不判——判断有自己的任务，不排在对分后面。
  await mapGrouped({ items: grading.work.grade.slice(0, PER_RUN.grade), limit: GRADE_CONCURRENCY, fn: async (item) => {
    try {
      const verdict = grading.states.get(item.messageId)?.judged?.verdict
      const { material, evidence } = await gradeInputOf({ record: item, verdict, config, deps, contextOf, observations: grading.observations, states: grading.states, now: clock() })
      const out = await gradeByConfig({ material, grade: gradeConfig, callModel: deps.callModel })
      const grade = item.source === 'p2p' && typeof out.grade?.note === 'string' ? { ...out.grade, note: deps.redact(out.grade.note) } : out.grade
      record({ kind: 'graded', id: item.messageId, at: stamp(), grade, usd: out.usd, evidence, via: out.via })
      done.graded += 1
    } catch (error) {
      fail(item, 'grade', error)
    }
  } })
  if (judging) await judgeAll()
  return settled()
}

/**
 * 一条的对分材料（线上对分和重对脚本 scripts/lark-twin-regrade.mjs 共用）：之后 24 小时的消息（机器人的话标来源）、提交、私聊、
 * aven 对机器人说的话、对得上的纠错 → 提示和证据计数。contextOf 可注入（线上那份带人员画像）；不传就按 deps 现拉。
 */
export const gradeInputOf = async ({ record, verdict, config = {}, deps: overrides = {}, contextOf = null, observations = [], states = new Map(), now = Date.now() }) => {
  const deps = { ...REAL_DEPS, ...overrides }
  const principal = config.notifyOpenId
  const botIds = [config.botOpenId, config.botAppId].filter(Boolean)
  const twin = config.twin || {}
  const askMs = Date.parse(record.at)
  const endMs = askMs + SHADOW_TIMING.gradeAfterMs
  const context = contextOf || (async (item, until) => {
    const lines = mergeLines(await deps.fetchChat({ chatId: item.chatId, startMs: askMs - BEFORE_MS, endMs: until, principal, botIds }), await deps.fetchThread({ threadId: item.thread, startMs: askMs - BEFORE_MS, endMs: until, principal, botIds }))
    if (!lines) throw new Error('拉不到群消息')
    const { before, after } = splitAroundAsk(lines, { askId: item.messageId, askMs })
    return { ask: lines.find((line) => line.id === item.messageId) || askFallback(item, item.senderName || '?'), before: before.slice(-10), after }
  })
  const { ask, before, after } = await context(record, endMs)
  const commits = await deps.commitLines({ requirements: requirementsOf(record), startMs: askMs, endMs, author: twin.gitAuthor || 'aven' })
  // 私聊来的：他在这段私聊里说的话已经在 after 里，不再单独拉；bot 不在那段私聊里，也没有机器人的话要标来源。
  const p2p = record.source === 'p2p'
  const dms = p2p ? [] : await deps.directLines({ peer: record.sender, startMs: askMs, endMs, principal })
  // 他只贴了表情（Get / 👍）也是回了：对分时当作他在这条下面的一句（aven 11-18）
  const emojis = reactionsOf(await deps.reacted({ messageId: record.messageId, principal }))
  const reactedLine = emojis.length ? [{ id: `${record.messageId}-reaction`, at: record.at, atMs: askMs, who: 'aven', own: true, text: `（在这条上贴了表情回应：${emojis.join(' / ')}）` }] : []
  // aven 对机器人说的话：群里 @ 它的（观察账 said、toBot）+ 私信它的（当场拉）。两路的 id 都可能是某张单的来源消息。
  const inWindow = (atMs) => atMs >= askMs && atMs < endMs
  const said = p2p ? [] : observations
    .filter((item) => item.kind === 'said' && item.toBot && item.chatId === record.chatId && inWindow(Date.parse(item.at)))
    .map((item) => ({ id: item.messageId, at: item.at, atMs: Date.parse(item.at), text: item.text }))
  const botDm = p2p ? [] : await deps.botDmLines({ botOpenId: config.botOpenId, startMs: askMs, endMs, principal })
  // 他在这个群里之后说的每句话（当场拉回来的，带消息 id）也是候选：单的来源消息 / 机器人回的那条对上其中一句，就是按他那句发的。
  // 不只靠观察账：11-18 之前他 @ 机器人的话没记进观察账，重对历史时要靠这一路。
  const ownLines = p2p ? [] : after.filter((line) => line.senderId === principal && line.id).map((line) => ({ id: line.id, at: line.at, atMs: line.atMs, text: line.text }))
  const principalWords = new Map([...ownLines, ...said, ...botDm].map((item) => [item.id, item.text]))
  const entries = p2p ? [] : deps.outbox({ chatId: record.chatId, sinceMs: askMs })
  const takeoverIds = new Set([...states.values()].filter((state) => state.takeover && !state.takeover.skipped).map((state) => state.id))
  const labeled = labelBotLines({ after: [...reactedLine, ...after].slice(0, 40), principal, entries, principalWords, takeoverIds, taskOf: deps.taskOf, now })
  const botLines = labeled.lines.filter((line) => line.origin !== undefined)
  const botLineIds = botLines.map((line) => line.id)
  const taskIds = entries.filter((entry) => botLineIds.includes(entry.messageId) && entry.taskId).map((entry) => entry.taskId)
  const corrections = correctionsFor({ record, corrections: deps.corrections({ sinceMs: askMs }), botLineIds, taskIds })
  // 「他对机器人说的话」那一块：观察账里他 @ 机器人的 + 群里对上了某条机器人回应的那几句 + 私信机器人的。
  const toldInGroup = [...said, ...ownLines.filter((line) => labeled.used.has(line.id) && !said.some((item) => item.id === line.id))]
  const orders = orderLines({ said: toldInGroup, botDm, used: labeled.used })
  const origins = botLines.reduce((counts, line) => ({ ...counts, [line.origin || 'unknown']: (counts[line.origin || 'unknown'] || 0) + 1 }), {})
  return {
    // 没标来源的原始材料（重对脚本的对照组拿它套旧提示，scripts/lark-twin-regrade.mjs --rules old）。
    parts: { chatName: record.chatName || record.chatId, before, ask, after: [...reactedLine, ...after].slice(0, 40), verdict, commits, dms, p2p },
    // 标好来源的材料（提示由它生成；冻结下来可以换提示重跑而不重拉，scripts/lark-twin-grade-stability.mjs）。
    material: { chatName: record.chatName || record.chatId, before, ask, after: labeled.lines, verdict, commits, dms, orders, corrections, p2p },
    prompt: buildGradePrompt({ chatName: record.chatName || record.chatId, before, ask, after: labeled.lines, verdict, commits, dms, orders, corrections, p2p }),
    evidence: { commits: commits.length, dms: dms.length, orders: orders.length, corrections: corrections.length, ...(botLines.length ? { botLines: origins } : {}) },
  }
}

// worker 入口：跑完报 done（出口按交付物 twin 不说话，lib/lark-delivery）。
export const runTwinShadowTask = async ({ task, workerConfig, reportStatus, now, deps }) => {
  // 判完一批就回写一次 running（不发任何消息）：网关收到 twin 任务的状态回写会当场挑代答。回写失败不挡后面的提醒 / 对分。
  const onJudged = ({ judged }) => reportStatus('running', `分身旁观：刚判了 ${judged} 条`)
  const mode = TWIN_MODES.includes(task?.twinMode) ? task.twinMode : 'all'
  const done = await runTwinShadow({ config: workerConfig?.localConfig || {}, now, deps, onJudged, mode })
  const text = `分身旁观：判了 ${done.judged} 条${done.merged ? `（连发并入 ${done.merged} 条）` : ''}、对分 ${done.graded} 条、提醒 ${done.reminded} 次（aven 已回不提醒 ${done.quiet}），失败 ${done.failed}`
  console.log(`[lark-worker] ${task.id} ${text}`)
  return reportStatus('done', text, undefined, undefined, undefined, { outcome: { kind: 'worker', summary: text, blockers: [], nextStep: null, warnings: [] } })
}
