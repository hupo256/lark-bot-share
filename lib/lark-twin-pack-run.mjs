/**
 * 资料包的「分析」这一半（worker 侧，aven 12-04，docs/plan/plan-twin-pack-2026-12-04.md 第 2.2 节）：一个包续同一个 claude 会话，只发新增的。
 *   · 要分析的包：开着、或刚关不到 PACK_TAIL_MS，且有没分析过的新消息 / 撤回，或还一次没分析过（packsNeedingTurn）。
 *   · 第一次：先用现有规则取一次 @ 那条之前的上下文（lib/lark-twin-context，和逐条判同一份），写进包里标 before，再起新会话。
 *   · 分析期间网关又追加了新消息：这次的结论不执行（记 dropped，下次续的时候告诉模型），新消息留给紧接着的下一次——发前再核，搬到包上。
 *   · 结论落地沿用现有的路：每条 decision 记成目标消息的 judged（目标不在观察账里的先补记一行 source=pack），出手 / 提醒 / 事后对分都不用改；
 *     包里 @ aven 的那几条这次没被点到、也还没判过的，记成 silent（理由是模型的进度说明），免得逐条判那边再判一次；
 *     模型说并进别条一起答的（joins）另记 joined，挂单和行首 @ 在 lib/lark-twin-joins / lib/lark-people。
 *   · 分身做过什么不在包里另存：从旁观账（takeover / drafted）现读，单一来源。
 *   · 讨论的进度（lib/lark-discussion，aven 12-08）：每读完一次把 state 存到包里那几段讨论上（@ 他的那几条、分身说的话挂得上的）；
 *     开新包的第一轮，开包那几条沾上的讨论有上一次的进度就带进提示，包换了也接得上前面欠着什么。
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { mapGrouped } from './lark-concurrency.mjs'
import { larkTwinPacksDir } from './lark-paths.mjs'
import { deltaOf, idOfRef, markAnalyzed, packMessageFromLine, readPack, refOf, renderPack, seedBefore, writePack } from './lark-twin-pack.mjs'
import { packsNeedingTurn, quietAfterTurn, readPacksNeedingTurn } from './lark-twin-pack-feed.mjs'
import { transientRetryAt } from './lark-twin-shadow-state.mjs'
import { buildPackDeltaPrompt, buildPackFirstPrompt, buildPackRebuildPrompt, buildPackSystemPrompt, runPackTurn } from './lark-twin-pack-judge.mjs'
import { discussionStateOf, findDiscussion, refsOfObservation, refsOfPackMessage, renderPriorDiscussion, saveDiscussionState } from './lark-discussion.mjs'
import { renderSubjectCandidates } from './lark-subject-keys.mjs'
import { renderSubjectWaitBlock } from './lark-subject-waits.mjs'
import { waitHeardEventOf } from './lark-twin-prompts.mjs'

export const PACK_CONCURRENCY = 4
// 一趟任务里同一个包最多续几次（跑的时候一直有新消息进来也有个头，剩下的下一趟接着）。
const PACK_TURNS_PER_RUN = 6

const localTime = (ms) => {
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// 分身对包里各条做过的事（旁观账现读）→ 给模型看的几行。
export const packActionsText = (pack, states = new Map()) => {
  const lines = []
  for (const message of pack.messages || []) {
    const state = states.get(message.id)
    if (!state) continue
    const ref = refOf(pack, message.id)
    const take = state.takeover
    if (take?.reacted) lines.push(`${ref}：分身贴了表情 ${take.reacted}`)
    if (take?.replied) lines.push(`${ref}：分身用他的账号回了`)
    if (take?.held || state.drafted) lines.push(`${ref}：草稿已私信给 aven${state.released ? '，他放行发出去了' : state.dismissed ? '，他没让发' : '，还没回'}`)
    if (take?.task) lines.push(`${ref}：建了单去干活（${take.task}）`)
  }
  return lines.join('\n')
}

// 这个包挂到讨论上用的 id：@ 他的那几条（含观察账里的追问接的哪条）+ 分身 / aven 在窗口里说的话（他们说的话就是冲着那段讨论的）。
const packDiscussionRefs = (pack, observations = []) => {
  const anchors = new Set(pack.anchors || [])
  const byId = new Map(observations.map((row) => [row.messageId, row]))
  return (pack.messages || []).filter((message) => message.part !== 'before' && (anchors.has(message.id) || ['twin', 'aven'].includes(message.sender?.role)))
    .flatMap((message) => [...refsOfPackMessage(message), ...(anchors.has(message.id) ? refsOfObservation(byId.get(message.id)) : [])])
}
// 这个包不是 @ 他开的（包里开包的那几条都没点名他，lib/lark-twin-followup）→ 照实说一句，连同之前 @ 他的那条；有一条真 @ 了就不用说，返回空串。
export const packOpenedText = (pack, observations = [], names = {}) => {
  const byId = new Map((pack.messages || []).map((message) => [message.id, message]))
  const anchors = (pack.anchors || []).map((id) => byId.get(id)).filter(Boolean)
  if (!anchors.length || anchors.some((message) => (message.mentions || []).some((item) => item.aven))) return ''
  const rows = new Map(observations.filter((row) => row?.kind === 'asked').map((row) => [row.messageId, row]))
  const first = rows.get(anchors[0].id)
  if (!first?.followUpOf) return ''
  const ref = refOf(pack, first.messageId)
  if (first.via === 'twin_thread') return `这次没人 @ aven：${ref} 是回在分身之前用他账号发的那条下面的。`
  const ask = rows.get(first.followUpOf)
  const said = ask ? `（${localTime(Date.parse(ask.at))} ${ask.senderName || names[ask.sender] || '?'}：${String(ask.text || '').replace(/\s+/g, ' ').slice(0, 300)}）` : ''
  return `这次没人 @ aven：${ref} 是之前 @ 过他的那条${said}之后，同一个人接着说的、或回在那条下的。先认清它是不是还在跟 aven 说，说的是别的事、在跟别人说就不出手。`
}
// 还在等 aven 回应的那几条（包里的编号）→ 「谁：说了什么」，换了包也看得懂。
const openTextsOf = (pack, refs = []) => refs.map((ref) => (pack.messages || []).find((message) => message.id === idOfRef(pack, ref))).filter(Boolean)
  .map((message) => `${message.sender?.name || '?'}：${String(message.text || '').replace(/\s+/g, ' ').slice(0, 80)}`)

/**
 * 包里各条的事项键候选 + 可能接的在等单（aven 12-09，docs/plan/plan-subject-waits-2026-12-09.md）：subjectMaterial 是 lib/lark-twin-shadow 给的
 * （lib/lark-twin-prompts twinSubjectMaterial 绑好在等单 / 语言包 / 名录），没给就什么都不摆。按条算：本条 + 它回的那条；
 * 冲着 aven 的（@ 他的那几条、@ 了他、回在他 / 分身那条下）宽键也拿去认单（E4）；aven / 分身 / 机器人说的只收候选、不认单。
 * 返回 { subjects（全包合起来，收口 owes.waitFor.subjects）, subjectText（给模型看的一块）, waitIds（收口 waits.attachTo） }。
 */
const SELF_ROLES = new Set(['aven', 'twin', 'bot', 'otherBot'])
export const packSubjectsOf = ({ pack, subjectMaterial = null, names = {}, now = Date.now() }) => {
  if (typeof subjectMaterial !== 'function') return { subjects: [], subjectText: '', waitIds: [] }
  const anchors = new Set(pack.anchors || [])
  const byId = new Map((pack.messages || []).map((message) => [message.id, message]))
  const subjects = new Map()
  const lines = []
  const matches = new Map()
  for (const message of (pack.messages || []).filter((item) => item.part !== 'before' && item.state !== 'recalled')) {
    const parent = message.replyTo ? byId.get(message.replyTo) : null
    const self = SELF_ROLES.has(message.sender?.role)
    const addressed = !self && (anchors.has(message.id) || (message.mentions || []).some((item) => item.aven) || ['aven', 'twin'].includes(parent?.sender?.role))
    const got = subjectMaterial({ texts: [{ text: message.text || '', from: 'text' }, ...(parent ? [{ text: parent.text || '', from: 'quote' }] : [])], senderOpenId: self ? null : message.sender?.id || null, addressed, atMs: message.atMs })
    if (got.subjects.length) lines.push(`${message.ref || refOf(pack, message.id)}：${renderSubjectCandidates(got.subjects)}`)
    for (const subject of got.subjects) if (!subjects.has(`${subject.type}:${subject.key}`)) subjects.set(`${subject.type}:${subject.key}`, subject)
    if (!self) for (const match of got.matches) if (!matches.has(match.wait.id)) matches.set(match.wait.id, match)
  }
  const waitBlock = renderSubjectWaitBlock({ matches: [...matches.values()], now, names })
  const subjectText = [lines.length ? `【事项键候选】（按条；许了下文要等别人时，decisions 里 owes.waitFor.subjects 从这里挑）\n${lines.join('\n')}` : '', waitBlock].filter(Boolean).join('\n')
  return { subjects: [...subjects.values()], subjectText, waitIds: [...matches.keys()] }
}

// 一条 decision → 观察账里的那一行（目标是 @ 过他的那几条就已经在；不在的补记，source=pack）。
const observationOf = (pack, message) => ({
  at: new Date(message.atMs).toISOString(), foundAt: new Date(message.fetchedAt || message.atMs).toISOString(), kind: 'asked',
  chatId: pack.chatId, messageId: message.id, sender: message.sender?.id || null, replyTo: message.replyTo || null,
  thread: message.in === 'main' ? null : message.in, mentions: (message.mentions || []).map(({ id, name }) => ({ id, name })),
  text: message.text || '', chatName: pack.chatName || null, senderName: message.sender?.name || null, source: 'pack', packId: pack.packId,
})

/**
 * 一趟：把要分析的包各续一次（不同包并行，同一个包一次一次来），直到没有要分析的或到了次数上限。
 * deps：judgeContext / judgeMaterial（取 before）、persona、callSession、appendEvent（记旁观账）、appendObservation、observations、states、onJudged。
 */
export const runPackTurns = async ({ config, deps, now = () => Date.now(), dir = larkTwinPacksDir }) => {
  const done = { turns: 0, decisions: 0, dropped: 0, failed: 0 }
  const twin = config.twin || {}
  const model = twin.judgeModel || config.claudeModel || null
  const effort = twin.judgeEffort || 'high'
  const cwd = join(dir, 'claude')
  mkdirSync(cwd, { recursive: true })
  const stamp = () => new Date(now()).toISOString()

  const seed = async (pack) => {
    if ((pack.messages || []).some((message) => message.part === 'before')) return pack
    const anchorId = pack.anchors?.[0]
    const record = deps.observations().find((row) => row.messageId === anchorId)
    if (!record) return pack
    const { before, streamKind } = await deps.judgeMaterial(record)
    // 上下文取的是话题（@ 在话题里）：这几行都在那个话题里，别排进主消息流。
    const inStream = streamKind === 'thread' && record.thread ? record.thread : 'main'
    return seedBefore(pack, before.map((line) => packMessageFromLine(line, { principal: config.notifyOpenId, inStream })).filter(Boolean))
  }

  const turnOnce = async (packId, chatId) => {
    const stored = readPack({ dir, chatId, packId })
    let pack = await seed(stored)
    // 上文种上了就先落盘：编号从这里定下，后面现读的包里也有它。
    if (pack !== stored) writePack(pack, { dir })
    const states = deps.states()
    const delta = deltaOf(pack)
    const sentIds = delta.messages.map((message) => message.id)
    // 只有 @ 之后的（窗口里的）能被点名出手；之前那段只作上下文。
    const refs = new Set((pack.messages || []).filter((message) => message.part !== 'before').map((message) => refOf(pack, message.id)))
    const actionsText = [packActionsText(pack, states), pack.analysis?.dropped ? '（上次给的决定没执行：分析期间又来了新消息。按现在的情况重新给。）' : ''].filter(Boolean).join('\n')
    const closesAtText = localTime(pack.closesAt)
    const before = (pack.messages || []).filter((message) => message.part === 'before')
    const window = (pack.messages || []).filter((message) => message.part !== 'before')
    const sub = packSubjectsOf({ pack, subjectMaterial: deps.subjectMaterial, names: deps.waitNames || {}, now: now() })
    const first = { chatName: pack.chatName || pack.chatId, external: Boolean(pack.external), beforeText: renderPack(before, { pack }), packText: renderPack(window, { pack }), actionsText, closesAtText, subjectText: sub.subjectText, openedText: packOpenedText(pack, deps.observations(), deps.waitNames || {}) }
    // 开包后第一轮：开包那几条沾上的讨论上一次的进度（只第一轮带；之后的进度在会话 / 本包的 state 里）。
    const prior = pack.analysis?.sessionId || pack.analysis?.state ? null : (deps.findDiscussion || findDiscussion)({ chatId, refs: packDiscussionRefs(pack, deps.observations()) })
    const prompts = {
      system: buildPackSystemPrompt({ persona: deps.persona() }),
      first: buildPackFirstPrompt({ ...first, priorText: renderPriorDiscussion(prior) }),
      rebuild: buildPackRebuildPrompt({ ...first, stateJson: JSON.stringify(pack.analysis?.state || {}) }),
      delta: buildPackDeltaPrompt({ deltaText: renderPack(delta.messages, { pack }), recalledText: delta.recalled.map((id) => refOf(pack, id)).join('、'), actionsText, closesAtText, subjectText: sub.subjectText }),
    }
    const out = await runPackTurn({ analysis: pack.analysis, model, effort, cwd, prompts, refs, subjectCandidates: sub.subjects, waitIds: sub.waitIds, call: deps.callSession, now })
    // 这一轮的原样输入（lib/lark-twin-inputs，aven 12-08）：用的哪份提示 + 它的变量（人设除外）；续会话的接着前几轮存的看。
    try {
      const input = out.kind === 'delta'
        ? { how: 'delta', sessionId: pack.analysis?.sessionId || null, deltaText: renderPack(delta.messages, { pack }), recalledText: delta.recalled.map((id) => refOf(pack, id)).join('、'), actionsText, closesAtText, subjectText: sub.subjectText }
        : { how: out.kind, ...first, ...(out.kind === 'rebuild' ? { stateJson: JSON.stringify(pack.analysis?.state || {}) } : { priorText: renderPriorDiscussion(prior) }) }
      deps.saveInput?.({ kind: 'pack', id: `${packId}#${(out.analysis.usage?.length || out.analysis.turns || 0)}`, chatId, messageIds: [...(pack.anchors || []), ...window.map((message) => message.id)], input })
    } catch (error) {
      console.warn(`[lark-twin] 资料包 ${packId} 存原样输入失败（忽略）：${String(error?.message || error).slice(0, 160)}`)
    }
    // 现读：分析的这段时间网关可能又追加了消息。
    const fresh = readPack({ dir, chatId, packId })
    const arrived = deltaOf(fresh).messages.some((message) => !sentIds.includes(message.id))
    const turn = out.analysis.usage?.length || out.analysis.turns
    // 成功了：退避清零，回到平常的节奏。
    pack = markAnalyzed({ ...fresh, analysis: { ...out.analysis, dropped: arrived && out.verdict.decisions.length > 0, transientFails: 0, retryAt: 0, held: false } }, sentIds, turn)
    pack = quietAfterTurn(pack, { acted: [out.verdict.decisions, out.verdict.joins, out.verdict.waits].some((list) => list?.length > 0), now: now() })
    writePack(pack, { dir })
    // 讨论的进度存一份（存不上不影响这一趟）。最近动静 = 包里窗口内最新那条。
    try {
      const refs = packDiscussionRefs(pack, deps.observations())
      const activityAt = Math.max(0, ...(pack.messages || []).filter((message) => message.part !== 'before').map((message) => message.atMs || 0))
      if (refs.length) (deps.saveDiscussion || saveDiscussionState)({ chatId, chatName: pack.chatName || null, refs, state: discussionStateOf({ state: out.verdict.state || {}, openTexts: openTextsOf(pack, out.verdict.state?.openToAven || []) }), activityAt, now: now() })
    } catch (error) {
      console.warn(`[lark-twin] 资料包 ${packId} 存讨论进度失败（忽略）：${String(error?.message || error).slice(0, 160)}`)
    }
    const last = out.analysis.usage?.at(-1) || {}
    deps.appendEvent({ kind: 'pack_turn', id: packId, at: stamp(), chatId, turn, how: out.kind, sent: sentIds.length, decisions: out.verdict.decisions.length, dropped: arrived && out.verdict.decisions.length > 0, usage: last })
    done.turns += 1
    if (arrived) {
      if (out.verdict.decisions.length) done.dropped += 1
      return true // 还有新消息：接着续
    }
    // 落地：decision → judged；没点到的 @ 记 silent。
    const observations = deps.observations()
    const known = new Set(observations.map((row) => row.messageId))
    const byId = new Map((pack.messages || []).map((message) => [message.id, message]))
    const decided = new Set()
    let recorded = 0
    for (const decision of out.verdict.decisions) {
      const message = byId.get(idOfRef(pack, decision.target))
      if (!message) continue
      const { target, ...verdict } = decision
      decided.add(message.id)
      // 同一条上次已经这么判过（模型续会话时还在等他出手、照说一遍）：不再记，免得重复提醒 / 重复计数。
      const prior = states.get(message.id)?.judged?.verdict
      if (prior && prior.action === verdict.action && (prior.draft || '') === (verdict.draft || '') && (prior.emoji || '') === (verdict.emoji || '')) continue
      if (!known.has(message.id)) deps.appendObservation(observationOf(pack, message))
      deps.appendEvent({ kind: 'judged', id: message.id, at: stamp(), askedAt: new Date(message.atMs).toISOString(), chatId, pack: packId, verdict, usd: last.usd || 0 })
      recorded += 1
      done.decisions += 1
    }
    // 并进别条一起答的（joins，aven 12-07 PR-02653：Wendy 问联调被并进 Glenn 那条，答复只回了 Glenn、没人 @ 她）：记一笔 joined，
    // 那条建了单后由 lib/lark-twin-joins 挂到单上，出结论时行首一并 @ 这条的人（lib/lark-people mergedAskersOf）。同一条并到同一处只记一次。
    const joinedInto = new Map()
    for (const join of out.verdict.joins || []) {
      const message = byId.get(idOfRef(pack, join.target))
      const into = byId.get(idOfRef(pack, join.into))
      if (!message || !into || decided.has(message.id)) continue
      joinedInto.set(message.id, join.into)
      if (states.get(message.id)?.joined?.into === into.id) continue
      if (!known.has(message.id)) deps.appendObservation(observationOf(pack, message))
      deps.appendEvent({ kind: 'joined', id: message.id, into: into.id, at: stamp(), chatId, pack: packId, sender: message.sender?.id || null, senderName: message.sender?.name || null })
    }
    // 接了在等单的（waits，aven 12-09）：记一行 wait_heard，网关落账时记进那张单、接着做（lib/lark-twin-takeover attachHeardWaits）。同一条读法没变不重记。
    for (const wait of out.verdict.waits || []) {
      const message = byId.get(idOfRef(pack, wait.target))
      if (!message) continue
      const heard = waitHeardEventOf({ record: { messageId: message.id, chatId, chatName: pack.chatName || null }, verdict: wait, waitIds: sub.waitIds, text: message.text, senderName: message.sender?.name || null, chatName: pack.chatName || null, at: stamp(), pack: packId })
      const prior = states.get(message.id)?.wait_heard
      if (heard && !(prior && prior.reply === heard.reply && JSON.stringify(prior.attachTo) === JSON.stringify(heard.attachTo))) deps.appendEvent(heard)
    }
    for (const id of pack.anchors || []) {
      if (decided.has(id) || states.get(id)?.judged) continue
      const into = joinedInto.get(id)
      const reason = into ? `跟 ${into} 问的是同一件事，那条答复时行首一并 @ 他` : out.verdict.state?.note || '资料包分析：不用 aven 出面'
      deps.appendEvent({ kind: 'judged', id, at: stamp(), chatId, pack: packId, verdict: { category: 'other', action: 'silent', handling: 'none', draft: '', emoji: '', reason }, usd: 0 })
    }
    if (recorded) await Promise.resolve().then(() => deps.onJudged?.({ judged: recorded })).catch(() => null)
    return false
  }

  const packs = readPacksNeedingTurn({ dir, now: now() })
  await mapGrouped({ items: packs, limit: PACK_CONCURRENCY, keyOf: (pack) => pack.packId, fn: async (pack) => {
    for (let i = 0; i < PACK_TURNS_PER_RUN; i += 1) {
      try {
        const current = readPack({ dir, chatId: pack.chatId, packId: pack.packId })
        if (!current || !packsNeedingTurn([current], { now: now() }).length) return
        const more = await turnOnce(pack.packId, pack.chatId)
        if (!more && !packsNeedingTurn([readPack({ dir, chatId: pack.chatId, packId: pack.packId })], { now: now() }).length) return
      } catch (error) {
        done.failed += 1
        // 非瞬时的失败记在包上，满 3 次不再分析（同逐条判的 MAX_ATTEMPTS）；瞬时的（断网 / 限流 / 超时）不占名额，
        // 按逐条判同一份退避（1/2/4/8/20 分钟）再试，试完算了：包里还没判的 @ 记 skipped，逐条判也不再接。
        const current = readPack({ dir, chatId: pack.chatId, packId: pack.packId })
        // 额度用完 / 限流（error.cause，aven 12-06）：挂起到点再分析，不占失败 / 退避的名额；包里还没判的 @ 记一笔挂起，
        // 代答的 2 小时从这一刻算（lib/lark-twin-takeover pickTakeovers）。
        const holdUntil = current && !error?.permanent ? deps.holdFor?.(error) || null : null
        if (holdUntil) {
          writePack({ ...current, analysis: { ...current.analysis, held: true, retryAt: holdUntil } }, { dir })
          const states = deps.states()
          for (const id of current.anchors || []) if (!states.get(id)?.judged) deps.appendEvent({ kind: 'failed', id, stage: 'pack', at: stamp(), reason: String(error?.message || error).slice(0, 200), hold: error.cause, until: holdUntil })
        } else if (current && error?.transient) {
          const transientFails = (current.analysis?.transientFails || 0) + 1
          const retryAt = transientRetryAt({ fails: transientFails, lastAt: now() })
          writePack({ ...current, analysis: { ...current.analysis, transientFails, retryAt: retryAt ?? 0, ...(retryAt === null ? { gaveUp: true } : {}) } }, { dir })
          if (retryAt === null) {
            const states = deps.states()
            for (const id of current.anchors || []) if (!states.get(id)?.judged) deps.appendEvent({ kind: 'skipped', gaveUp: true, id, at: stamp(), reason: `资料包断网 / 限流重试 ${transientFails - 1} 次仍失败，算了` })
          }
        } else if (current) writePack({ ...current, analysis: { ...current.analysis, failures: (current.analysis?.failures || 0) + 1 } }, { dir })
        deps.appendEvent({ kind: 'pack_failed', id: pack.packId, at: stamp(), chatId: pack.chatId, reason: String(error?.message || error).slice(0, 200), ...(holdUntil ? { hold: error.cause } : error?.transient ? { transient: true } : {}) })
        return
      }
    }
  } })
  return done
}
