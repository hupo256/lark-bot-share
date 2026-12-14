/**
 * 数字分身旁观（gateway 侧，aven 11-16，docs/plan/plan-twin-takeover-2026-11-16.md 阶段 ① ②）：
 *   · 每 5 分钟用 aven 的用户身份搜「点名 @aven 的群消息」（bot 不在的群也看得到，近 30 天这类占一半），只读，记进观察账（kind=asked）；
 *   · 别人私聊 aven 的另一路 30 秒轮询在 lib/lark-twin-dm.mjs（aven 11-23：私聊算 @分身），记进同一本观察账（source=p2p），判断 / 提醒 / 对分同这里；
 *   · 有该判的 / 该对分的 / 该提醒的，就建一条系统任务（commandType=twin）交给 worker（模型调用不进 gateway，纯度闸）。
 *     到了就判（aven 11-23：不许攒 10 分钟再判）：观察账新记一条 @ 的三处——这里的搜索、私聊轮询（lib/lark-twin-dm）、长连接推送（lib/lark-ingest）——
 *     记完都当场调 scheduleTwinWork；任务在跑时新到的由 worker 那一趟接着判（lib/lark-twin-shadow judgeAll）。
 * 只记、只判、只私信 aven，不在群里说话。断点 runtime/lark-twin-watch-state.json：{ cursor, startedAt }——startedAt 之前的（回填的历史）不判。
 * 关：config.twin.shadow === false 或 LARK_TWIN_SHADOW=0；只关提醒：config.twin.remind === false（worker 侧看）。
 */
import { existsSync, readFileSync } from 'node:fs'

import { writeJsonAtomic } from './lark-fs.mjs'
import { runLarkCli } from './lark-cli.mjs'
import { larkTwinObservationsPath, larkTwinWatchStatePath } from './lark-paths.mjs'
import { isControlActiveStatus } from './lark-task-status.mjs'
import { TWIN_COMMAND_TYPE, isRemindHour, pendingShadowWork, readShadowEvents, reduceShadow } from './lark-twin-shadow-state.mjs'
import { append } from './lark-feedback-log.mjs'
import { readTwinObservations } from './lark-twin-ledger.mjs'
import { TWIN_THREAD_WINDOW_MS, collectExternalFollowUps } from './lark-twin-followup.mjs'
import { searchTimeMs } from './lark-twin-search.mjs'
import { notePushToPack, openPacksFor, packAnchorIds, packEnabled, pollSearchPacks, readPacksNeedingTurn } from './lark-twin-pack-feed.mjs'
import { loadPeople } from './lark-people-directory.mjs'
import { listOpenPacks, prunePacks } from './lark-twin-pack.mjs'
import { listOutboxAll } from './lark-outbox.mjs'
import { collectDutyMessages } from './lark-duty-watch.mjs'
import { SAID_OVERLAP_MS, SAID_SCAN_MS, collectSaidOutside } from './lark-said-outside.mjs'
import { noteSaidPromise } from './lark-said-promise-flow.mjs'
import { runListenJoins } from './lark-twin-listen.mjs'
import { applyTwinJoins, ccLateJoins } from './lark-twin-joins.mjs'
import { runTakeovers } from './lark-twin-takeover.mjs'
import { runDiscussionSettle } from './lark-discussion-settle.mjs'
import { isRateLimited, userPollDelay } from './lark-user-call-budget.mjs'

// 搜「@aven」一轮的间隔：bot 不在的群（外部群、听群拉进去之前）只能靠这个搜到，原来 5 分钟一轮（aven 11-28：太久）。
// 和私聊轮询同一个搜索接口、同一档：30 秒；twin.watchPollMs 可改（不低于 10 秒）。被限流退多慢、多久调回只在 lib/lark-user-call-budget 定
//（和私聊轮询、出口现拉共用一份用户身份额度；不再自己退、搜成一次就弹回）。
export const WATCH_INTERVAL_MS = 30_000
export const watchPollMsOf = (config) => {
  const value = Number(config?.twin?.watchPollMs)
  return Number.isFinite(value) && value > 0 ? Math.max(10_000, value) : WATCH_INTERVAL_MS
}
const OVERLAP_MS = 10 * 60_000 // 搜索索引有延迟：每轮从断点往前多搜 10 分钟，按消息 id 去重
const FIRST_LOOKBACK_MS = 60 * 60_000
// 外部群里没 @ 他的追问、回在分身那条下面的话（lib/lark-twin-followup）多久按群搜一次：要用他的身份额度，不跟 @ 搜索同频。
export const TWIN_THREAD_SCAN_MS = 2 * 60_000
// 讨论该不该结（lib/lark-discussion）多久过一遍：只读写本机文件，结单条件按小时算，10 分钟一次够了。
export const DISCUSSION_SETTLE_MS = 10 * 60_000
// 不看的群：生活群、bot 自己的调试 / 转发群（11-16 回放考试同一口径）。
export const SKIP_CHAT_RE = /生活群|Villa|公寓|lark-bot 测试群|fe審批更新bot|webhook bot|建置通知/

export { searchTimeMs }

export const twinShadowEnabled = (config, env = process.env) => Boolean(config?.notifyOpenId) && config?.twin?.shadow !== false && env.LARK_TWIN_SHADOW !== '0'

const readState = (path) => {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) || {} : {}
  } catch {
    return {}
  }
}

// 一条搜索结果 → 观察账的一行（kind=asked）；不该记的返回 null：私聊、bot 发的、aven 自己发的、只 @所有人 没点名他的、跳过的群。
export const observationFromSearch = (message, { principal, foundAt = null }) => {
  const mentions = (message?.mentions || []).filter((mention) => mention?.id).map((mention) => ({ id: mention.id, name: mention.name || null }))
  const sender = message?.sender || {}
  const at = searchTimeMs(message?.create_time)
  if (!principal || !message?.message_id || !message.chat_id || !at || message.deleted) return null
  if (!['group', 'topic'].includes(message.chat_type) || (sender.sender_type && sender.sender_type !== 'user') || sender.id === principal) return null
  if (!mentions.some((mention) => mention.id === principal) || SKIP_CHAT_RE.test(message.chat_name || '')) return null
  const text = String(message.content || '').trim()
  return {
    at: new Date(at).toISOString(),
    // 第一次看到它的时刻（发现延迟 = foundAt − at，按来源统计见 lib/lark-twin-ledger summarizeDiscovery；搜索结果的 at 只到分钟）。
    ...(foundAt ? { foundAt: new Date(foundAt).toISOString() } : {}),
    kind: 'asked',
    chatId: message.chat_id,
    messageId: message.message_id,
    sender: sender.id || null,
    replyTo: message.reply_to || message.parent_id || null,
    thread: message.thread_id || null,
    mentions,
    text: text.length > 1500 ? `${text.slice(0, 1500)}…` : text,
    chatName: message.chat_name || null,
    senderName: sender.name || null,
    link: message.message_app_link || null,
    source: 'search',
  }
}

// mode：judge（判断 + 提醒，代答的主路）/ grade（对分）/ owed（讨论欠账核对，lib/lark-discussion-settle 按段建）。两种各自最多一条在飞、互不等（aven 12-02「能并行的尽可能并行」）。
export const buildTwinTask = ({ config, now = Date.now(), mode = 'judge' }) => ({
  // 到秒：到了就判之后一分钟里可能连着建两条（上一条刚跑完又来新消息），到分钟会把刚了结的那条覆盖掉。
  id: `twin-${mode === 'grade' ? 'grade-' : ''}${new Date(now).toISOString().replace(/\D/g, '').slice(0, 14)}`,
  twinMode: mode,
  source: 'system',
  chatId: config.notifyOpenId,
  chatType: 'p2p',
  messageId: null,
  operator: config.notifyOpenId,
  project: null,
  commandType: TWIN_COMMAND_TYPE,
  commandTypeSource: 'explicit',
  text: '数字分身旁观打分',
  summary: '分身旁观打分',
  attachments: [],
  addressedToBot: true,
  fromPrincipal: true,
  status: 'queued',
  intake: null,
  contract: { deliverable: TWIN_COMMAND_TYPE, source: TWIN_COMMAND_TYPE },
  createdAt: new Date(now).toISOString(),
})

// 要建哪几种旁观任务（judge / grade）：同一种已有一条在排 / 在跑就不建那一种（老任务没写 twinMode 的两样都占着）；
// 有要判的、或（工作时段里）可能要提醒的 → judge；有要对分的 → grade。判断不排在对分后面（aven 12-02）。
const activeModes = (tasks = []) => new Set(tasks.filter((task) => task.commandType === TWIN_COMMAND_TYPE && isControlActiveStatus(task.status)).flatMap((task) => (['judge', 'grade', 'owed'].includes(task.twinMode) ? [task.twinMode] : ['judge', 'grade'])))
export const twinModesToSchedule = ({ tasks = [], work, now }) => {
  const active = activeModes(tasks)
  return [
    ...(!active.has('judge') && (work.judge.length > 0 || (work.packs?.length || 0) > 0 || (work.remind.length > 0 && isRemindHour(now))) ? ['judge'] : []),
    ...(!active.has('grade') && work.grade.length > 0 ? ['grade'] : []),
  ]
}
// 按要建的几种建任务、打日志，返回建的第一条（没建返回 null）。
const scheduleModes = ({ config, store, work, now, why = '' }) => {
  const tasks = twinModesToSchedule({ tasks: store.list(), work, now }).map((mode) => store.upsert(buildTwinTask({ config, now, mode })))
  for (const task of tasks) console.log(`[lark-gateway] 分身旁观：建任务 ${task.id}（${why ? `${why}；` : ''}要判 ${work.judge.length}、资料包 ${work.packs?.length || 0}、要对分 ${work.grade.length}、要看提醒 ${work.remind.length}）`)
  return tasks[0] || null
}

// 推送那一路（lib/lark-ingest，内部群）：新记了一条 @ 就开包；任何一条群消息，这个群有开着的包就追加，追加了就建判断任务。任何异常吞掉。
export const notePackFromPush = ({ msg, record = null, config, store, statePath = larkTwinWatchStatePath, now = Date.now() }) => {
  try {
    if (!packEnabled(config) || !msg || msg.chatType === 'p2p') return false
    const people = loadPeople()
    if (record) openPacksFor({ records: [record], config, listen: readState(statePath).listen || {}, people, now, pushed: true })
    const added = notePushToPack({ msg, config, people, now })
    if (added && !record) scheduleTwinWork({ config, store, why: '资料包有新消息' })
    return added
  } catch (error) {
    console.warn(`[lark-gateway] 资料包追加失败（忽略）：${String(error?.message || error).slice(0, 200)}`)
    return false
  }
}

// 待办：逐条那份 + 资料包那份（packMode 下群里的 @ 交给包）。gateway 侧几处共用。
export const twinWorkOf = ({ config, observations, now, startedAt }) => {
  const packMode = packEnabled(config)
  return { ...pendingShadowWork({ observations, states: reduceShadow(readShadowEvents()), now, startedAt, packAnchors: packMode ? packAnchorIds({ now }) : null }), packs: packMode ? readPacksNeedingTurn({ now }) : [] }
}

// 观察账新记了 @（或到点该对分 / 提醒）：有待办、没有在排 / 在跑的 twin 任务就建一条。gateway 侧三处共用，任何异常吞掉返回 null。
// observations 不传就读观察账；startedAt 取旁观断点（之前的历史不判）。
export const scheduleTwinWork = ({ config, store, now = Date.now(), observations = null, statePath = larkTwinWatchStatePath, ledgerPath = larkTwinObservationsPath, startedAt = null, why = '' }) => {
  try {
    if (!store || !twinShadowEnabled(config)) return null
    const started = startedAt ?? (Date.parse(readState(statePath).startedAt || '') || 0)
    const work = twinWorkOf({ config, observations: observations || readTwinObservations({ path: ledgerPath }), now, startedAt: started })
    return scheduleModes({ config, store, work, now, why })
  } catch (error) {
    console.warn(`[lark-gateway] 分身旁观：建任务失败（忽略）：${String(error?.message || error).slice(0, 200)}`)
    return null
  }
}

export const searchAtMe = async ({ principal, startMs, run = runLarkCli }) => {
  const args = ['im', '+messages-search', '--at-chatter-ids', principal, '--exclude-sender-type', 'bot', '--start', new Date(startMs).toISOString().replace(/\.\d+Z$/, 'Z'), '--page-all', '--page-limit', '5', '--no-reactions', '--format', 'json']
  const result = await run(args, { identity: 'user' })
  if (result.code !== 0) return { ok: false, messages: [], limited: isRateLimited(result), reason: String(result.stderr || result.stdout || '').trim().slice(-200) }
  try {
    return { ok: true, messages: JSON.parse(result.stdout).data?.messages || [] }
  } catch (error) {
    return { ok: false, messages: [], reason: `解析失败：${error.message}` }
  }
}

// ingest：阶段 ③ 代答把原消息当「@了 bot」送回网关的摄入链路（lark-gateway 传 ingestLarkEvent；不传就不代答）。
// firstTickMs：起来后多久先搜一轮（gateway 传；不传就只按 intervalMs 一轮）。原来重启后要等满 5 分钟才搜第一轮，
// bot 不在的群里点名 aven 的消息赶上重启要晚 5 分多钟（11-28 15:06 排空重启，演练种子 15:11:49 才搜到）；断点往前多搜 10 分钟，重启那段照样覆盖。
export const startTwinWatch = ({ config, store, ingest = null, intervalMs = watchPollMsOf(config), firstTickMs = null, statePath = larkTwinWatchStatePath, ledgerPath = larkTwinObservationsPath, deps = {} }) => {
  if (!twinShadowEnabled(config)) return { stop: () => {}, tick: async () => null, takeover: async () => null }
  const now = deps.now || Date.now
  const search = deps.search || searchAtMe
  const save = deps.save || writeJsonAtomic
  let running = false
  // 讨论结单上次过到哪（只在内存里：重启后先过一遍，本来就是幂等的）。
  let lastSettleAt = 0
  // 阶段 ③ 代答的挑选：一次只跑一趟（定时那轮和「判完当场触发」可能撞上，同一条不能被挑两次），排着队来。
  let takingOver = Promise.resolve()
  const takeOver = ({ observations = null, at = now() } = {}) => {
    if (!ingest) return Promise.resolve(null)
    const run = takingOver.then(() => (deps.takeover || runTakeovers)({ config, store, ingest, observations: observations || readTwinObservations({ path: ledgerPath }), now: at, statePath }))
    takingOver = run.catch(() => null)
    return run
  }
  // 判完当场挑（aven 11-23：和「到了就判」一致，不等 5 分钟一轮）：worker 判完一批回写 twin 任务状态时网关调这里（lark-gateway onStatus）。任何异常吞掉。
  const takeover = async () => {
    try {
      return await takeOver()
    } catch (error) {
      console.warn(`[lark-gateway] 分身代答挑选异常（忽略）：${String(error?.message || error).slice(0, 200)}`)
      return null
    }
  }
  const tick = async () => {
    if (running) return null
    running = true
    try {
      const state = readState(statePath)
      const startedAt = state.startedAt || new Date(now()).toISOString()
      const cursorMs = Date.parse(state.cursor || '') || now() - FIRST_LOOKBACK_MS
      const tickAt = now()
      const found = await search({ principal: config.notifyOpenId, startMs: cursorMs - OVERLAP_MS })
      const foundAt = now()
      const observations = readTwinObservations({ path: ledgerPath })
      let added = 0
      const fresh = []
      if (found.ok) {
        const seen = new Set(observations.map((record) => record.messageId))
        for (const message of found.messages) {
          const record = observationFromSearch(message, { principal: config.notifyOpenId, foundAt })
          if (!record || seen.has(record.messageId)) continue
          seen.add(record.messageId)
          if (append(ledgerPath, record, console.warn)) {
            observations.push(record)
            fresh.push(record)
            added += 1
          }
        }
        // 资料包（aven 12-04，lib/lark-twin-pack-feed）：新记的 @ 开包；只能搜的那几个开着的包合成一次按群搜索追加新消息（没有这种包就不调）。
        const listenState = readState(statePath).listen || {}
        let threadScanned = false
        if (packEnabled(config)) {
          openPacksFor({ records: fresh, config, listen: listenState, people: (deps.people || loadPeople)(), now: tickAt })
          const polled = await (deps.pollPacks || pollSearchPacks)({ config, now: tickAt })
          if (!polled.ok) console.warn(`[lark-gateway] 分身旁观：资料包取新消息失败（${polled.limited ? '被限流' : '下轮重试'}）：${String(polled.reason).slice(0, 200)}`)
          else if (polled.changed.length) console.log(`[lark-gateway] 分身旁观：资料包有新消息 ${polled.changed.length} 个`)
          prunePacks({ now: tickAt }) // 关包满 7 天的删掉（只读目录，几个文件）
        }
        // 线上 bug 群前端值班（aven 12-04，lib/lark-duty-watch）：他在班时同一轮按群搜那个群里人发的话，带 duty 记进观察账；不在班不调。搜不到下轮再来，不挡游标。
        // 排在下面的追问前面：在班时群里的话按值班规则判，不当追问。
        const duty = await (deps.duty || collectDutyMessages)({ config, now: tickAt, timeOf: searchTimeMs })
        if (!duty.ok) console.warn(`[lark-gateway] 前端值班：搜值班群失败（${duty.limited ? '被限流' : '下轮重试'}）：${String(duty.reason).slice(0, 200)}`)
        for (const record of duty.records || []) {
          if (seen.has(record.messageId)) continue
          seen.add(record.messageId)
          if (append(ledgerPath, record, console.warn)) {
            observations.push(record)
            fresh.push(record)
            added += 1
          }
        }
        // 外部群没 @ 他的话（lib/lark-twin-followup）：24 小时内 @ 过他的人接着说的 / 回在那条下的 + 回在分身那条下面的，每 TWIN_THREAD_SCAN_MS 按群搜一次。
        // 有开着的包的群不搜（包自己收）；刚关的包里已经有的不再算（往前重叠着搜会再搜到）。认出来的同 @ 一样开包。
        const threadScanAt = Date.parse(state.twinThreadScanAt || '') || 0
        const scanThreads = tickAt - threadScanAt >= TWIN_THREAD_SCAN_MS
        if (scanThreads) {
          const packs = packEnabled(config) ? (deps.packs || listOpenPacks)({ now: tickAt - FIRST_LOOKBACK_MS }) : []
          const packed = new Set(packs.flatMap((pack) => (pack.messages || []).map((message) => message.id)))
          const follow = await (deps.followUps || collectExternalFollowUps)({
            observations, listen: listenState, principal: config.notifyOpenId, now: tickAt, timeOf: searchTimeMs,
            twinSent: (deps.twinSent || listOutboxAll)({ sinceMs: tickAt - TWIN_THREAD_WINDOW_MS, as: 'user' }),
            skipChats: new Set(packs.filter((pack) => pack.closesAt > tickAt).map((pack) => pack.chatId)),
            sinceMs: threadScanAt ? threadScanAt - OVERLAP_MS : tickAt - FIRST_LOOKBACK_MS,
          })
          if (!follow.ok) console.warn(`[lark-gateway] 分身旁观：外部群追问搜索失败（${follow.limited ? '被限流' : '下轮重试'}）：${String(follow.reason).slice(0, 200)}`)
          else threadScanned = true
          const followed = []
          for (const record of follow.records || []) {
            if (seen.has(record.messageId) || packed.has(record.messageId)) continue
            seen.add(record.messageId)
            if (append(ledgerPath, record, console.warn)) {
              observations.push(record)
              fresh.push(record)
              followed.push(record)
              added += 1
            }
          }
          if (followed.length) openPacksFor({ records: followed, config, listen: listenState, people: (deps.people || loadPeople)(), now: tickAt })
        }
        // 他在 bot 不在的群里说的话（aven 12-09，lib/lark-said-outside）：每分钟搜一次他自己发的，推送没记过的补成 said、交亲口许诺那条路。
        // 断点 saidCursor 只在搜成时前移；第一次从 FIRST_LOOKBACK_MS 前开始。
        const saidCursorMs = Date.parse(state.saidCursor || '') || 0
        let saidCursor = state.saidCursor || null
        if (tickAt - saidCursorMs >= SAID_SCAN_MS) {
          const said = await (deps.saidOutside || collectSaidOutside)({ principal: config.notifyOpenId, startMs: (saidCursorMs || tickAt - FIRST_LOOKBACK_MS) - SAID_OVERLAP_MS, seen, skipChatRe: SKIP_CHAT_RE })
          if (!said.ok) console.warn(`[lark-gateway] 分身旁观：搜他在 bot 不在的群说的话失败（${said.limited ? '被限流' : '下轮重试'}）：${String(said.reason).slice(0, 200)}`)
          else saidCursor = new Date(tickAt).toISOString()
          for (const record of said.records || []) {
            if (seen.has(record.messageId)) continue
            seen.add(record.messageId)
            if (!append(ledgerPath, record, console.warn)) continue
            observations.push(record)
            ;(deps.noteSaid || noteSaidPromise)({ record, config, store, deps: { lookup: (id) => said.targets?.get(id) || null } })
          }
          if (said.records?.length) console.log(`[lark-gateway] 分身旁观：补记他在 bot 不在的群说的 ${said.records.length} 句`)
        }
        // 断点里还有代答的键（announced / takeoverPaused / listen）：只改游标，别整份覆盖（原来每轮把「分身停」冲掉）。
        // 写之前现读一次：这一轮开头读的那份在等搜索的几秒到几十秒里可能已经被改了（aven 11-28 17:49「分身继续」被这一轮写回的旧「停」盖掉，停了 3 小时）。
        save(statePath, { ...readState(statePath), cursor: new Date(tickAt).toISOString(), startedAt, ...(saidCursor ? { saidCursor } : {}), ...(threadScanned ? { twinThreadScanAt: new Date(tickAt).toISOString() } : {}) })
      } else {
        console.warn(`[lark-gateway] 分身旁观：搜 @aven 失败（${found.limited ? '被限流，按用户身份额度的档位放慢' : '下轮重试'}）：${String(found.reason).slice(0, 200)}`)
        if (!state.startedAt) save(statePath, { ...readState(statePath), startedAt })
      }
      if (added) console.log(`[lark-gateway] 分身旁观：新记 ${added} 条 @aven（含外部群追问、值班群）`)
      await takeOver({ observations, at: tickAt })
      // 资料包判并进别条一起答的（lib/lark-twin-joins）：那条的单建好了就挂上，出结论时行首一并 @。单还没建的下一轮再看。
      const joins = (deps.applyJoins || applyTwinJoins)({ store, states: reduceShadow(readShadowEvents()), now: tickAt })
      if (joins.attached.length) console.log(`[lark-gateway] 分身旁观：${joins.attached.length} 条并进别条的问挂上了单，结论一并 @`)
      // 那条已经答完才认出来的：给结论补「cc @人」（bot 发的编辑追加，他账号发的回在结论下面）。
      if (joins.late.length) {
        const ccs = await (deps.ccLateJoins || ccLateJoins)({ config, store, late: joins.late, now: tickAt })
        for (const cc of ccs) (cc.how === 'skipped' ? console.warn : console.log)(`[lark-gateway] 分身旁观：${cc.id} 并进的那单已答完，${cc.how === 'edited' ? '结论末尾补了 cc' : cc.how === 'replied' ? '结论下面回了 cc' : `没补上 cc：${cc.reason}`}`)
      }
      // 听群（aven 11-23）：新记的「直接 @aven」所在的内部群应用不在 → 拉进去只听不说（默认关，twin.listenAutoJoin；lib/lark-twin-listen 自己吞错）。
      if (fresh.length) await Promise.resolve().then(() => (deps.listen || runListenJoins)({ config, store, records: fresh, now: tickAt, statePath })).catch((error) => console.warn(`[lark-gateway] 听群异常（忽略）：${String(error?.message || error).slice(0, 200)}`))
      // 讨论该结的结掉（aven 12-08，lib/lark-discussion）：10 分钟一遍；安静满 24 小时还记着欠下文的建一条核对任务。
      if (tickAt - lastSettleAt >= DISCUSSION_SETTLE_MS) {
        lastSettleAt = tickAt
        await (deps.discussionSettle || runDiscussionSettle)({ config, store, buildTask: buildTwinTask, now: tickAt })
      }
      const work = twinWorkOf({ config, observations, now: tickAt, startedAt: Date.parse(startedAt) })
      return scheduleModes({ config, store, work, now: tickAt })
    } catch (error) {
      console.warn(`[lark-gateway] 分身旁观异常（忽略）：${String(error?.message || error).slice(0, 200)}`)
      return null
    } finally {
      running = false
    }
  }
  // setTimeout 链（不叠轮）：下一轮隔多久问用户身份额度（lib/lark-user-call-budget userPollDelay：配置的间隔和限流档位取大的）。
  let timer = null
  let stopped = false
  const schedule = (ms) => {
    if (stopped) return
    timer = setTimeout(async () => {
      await tick()
      schedule((deps.pollDelay || userPollDelay)({ base: intervalMs }))
    }, ms)
    timer.unref?.()
  }
  schedule(Number.isFinite(firstTickMs) ? firstTickMs : intervalMs)
  return { stop: () => { stopped = true; if (timer) clearTimeout(timer) }, tick, takeover }
}
