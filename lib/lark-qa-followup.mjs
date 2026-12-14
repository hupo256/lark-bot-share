/**
 * QA 交来的用例跑完之后（aven 12-07 PR-02653 工作流第 4–6 步）：只管带着原消息（run.origin，lib/lark-intake-commands qaOriginOf）开的那一轮；
 * 负责人自己下的「跑用例」指令照旧收口私信他、问发不发群（lib/lark-qa-run runQaRunTick）。
 *   · 有不符合预期的：开一张修复单（qaFix，契约 bug / change），挂在 QA 原消息下——执行器只修 web 的问题、按 PRD 判、本地提交，
 *     在原话题里回 QA（首行 @ 他、两三句 + 报告链接，执行规则见 lib/lark-worker-modes QA_FIX_BLOCK）；这一轮转 fixing 等它收口。
 *   · 没有要修的：直接在 QA 原消息下回结果（qa_run_reply，首行 @ 他 + 报告链接），私信负责人一句，收口。
 *   · fixing 收口：修复单提交了 → 排一张发 test 单（lib/lark-ops-task qaFixShipTask，授权 lib/lark-grants qa_fix_ship_test：aven 12-07 当面授权，
 *     只 test、只这种单），转 shipping；没提交 → 私信他修复单的结果。
 *   · shipping：发版走现有那条路（worker 执行运维单 → lib/lark-ship：发版前自测、合 MR、登记部署等待）；发版单没做成（被自测拦下 / 失败）私信他，收口。
 *   · deploying：部署等待（lib/lark-deploy-watch，id 同发版单）核到站点换上这次的构建（deployed）→ 在 QA 原话题回「部署到 test 了，可以测了」
 *     （阶段 shipped，@ QA；下班时段先不回，等上班再回——aven 的常设偏好，同 lib/lark-env-down-ask isQuietHour）；部署没成私信他，收口。
 *     这张修复单不再由 lib/lark-ship-announce 另回一句（那边按 task.qaFix 跳过）。
 * 发群只走 lib/lark-group-exit（sendReply），私信只走 deps.note；git 读 HEAD 走异步 runGit（网关闭包不许同步子进程）。
 */
import { listWatches } from './lark-deploy-watch.mjs'
import { isQuietHour } from './lark-env-down-ask.mjs'
import { replyKeyFor, sendReply } from './lark-group-exit.mjs'
import { qaFixShipTask } from './lark-ops-task.mjs'
import { larkDeployWatchDir } from './lark-paths.mjs'
import { qaRunHeadline, tallyQaRun } from './lark-qa-cases.mjs'
import { deriveContract } from './lark-task-contract.mjs'
import { isInFlight } from './lark-task-status.mjs'

export const QA_FIX_ENV = 'test'
export const qaFixCasesOf = (run) => run.cases.filter((item) => run.results?.[item.id]?.mark === 'not_usable')

/** 回 QA 的那句（没有要修的时候）：结果三两句 + 报告链接；@ 由出口按 mentions 补在行首。纯函数。 */
export const sayQaRunToAsker = ({ run, url = null }) => {
  const c = tallyQaRun(run)
  const conflicts = Object.keys(run.conflicts || {}).filter((id) => run.cases.some((item) => item.id === id)).length
  return [
    `用例跑完了，${c.ok} 条符合预期${c.not_done ? `，${c.not_done} 条没跑通（卡在环境 / 数据，报告里写了卡在哪）` : ''}${c.na ? `，${c.na} 条是 App / 后端 / 要等时间的，web 这边没跑` : ''}。`,
    conflicts ? `有 ${conflicts} 条和 PRD 对不上，按 PRD 判的，报告里标了【按 PRD】。` : null,
    url ? `报告：${url}` : null,
  ].filter(Boolean).join('')
}

/** 修复单（纯函数）：挂在 QA 原消息下（回复目标 / 话题 / 代答道照原单），正文只放事实，怎么修由 QA_FIX_BLOCK 管。 */
export const buildQaFixTask = ({ run, origin, url = null, now = Date.now() }) => {
  const fails = qaFixCasesOf(run)
  const base = {
    id: `qa-${run.id}-fix`,
    source: 'lark',
    chatId: origin.chatId,
    chatType: origin.chatType,
    chatName: origin.chatName || null,
    messageId: null,
    replyTarget: origin.replyTarget || null,
    threadRootId: origin.threadRootId || origin.messageId || null,
    operator: origin.asker,
    operatorName: origin.askerName,
    project: run.projectId,
    projectTitle: origin.projectTitle || null,
    ...(origin.onBehalf ? { onBehalf: origin.onBehalf, twinVenue: origin.twinVenue || null, twinLane: origin.twinLane || null } : {}),
    text: [
      `${origin.askerName || 'QA'} 交来的 ${run.projectId} 测试用例跑完了：${qaRunHeadline(run)}。`,
      `报告：${url || '（没建成文档）'}；这一轮的落盘目录 ${run.dir}（用例清单 cases.md）${run.docFile ? `，用例文档原文 ${run.docFile}` : ''}。`,
      `下面 ${fails.length} 条不符合预期：`,
      ...fails.map((item) => `- ${item.id} ${item.title}｜预期：${run.conflicts?.[item.id] ? `【按 PRD】${run.conflicts[item.id]}` : item.expect || '（没写）'}｜实跑：${run.results[item.id].note || '--'}`),
    ].join('\n'),
    summary: `${run.projectId} QA 用例跑出来的 ${fails.length} 条不符合预期：修 web 的问题`,
    attachments: [],
    addressedToBot: true,
    fromPrincipal: false,
    status: 'queued',
    // 契约直接定（不过分类器）：要改代码的 bug 单。qaFix 不是 qaRun——qaRun 单去向表全静默，这张要在原话题里回 QA。
    intake: { classification: { decision: 'bug', deliverable: 'change', forMe: true, confidence: 'high' } },
    qaFix: { runId: run.id, reportUrl: url, cases: fails.map((item) => item.id), env: QA_FIX_ENV },
    createdAt: new Date(now).toISOString(),
  }
  return { ...base, contract: deriveContract(base) }
}

/**
 * 带 origin 的一轮刚收口（报告已建）：开修复单，或直接回 QA。返回新的 run 状态（stage fixing / done）。
 * deps：{ store, config, note(text), sendReply? }。
 */
export const finishOriginQaRun = async ({ run, url = null, deps }) => {
  const { store, config } = deps
  const origin = run.origin
  const headline = qaRunHeadline(run)
  const fails = qaFixCasesOf(run)
  if (fails.length) {
    const task = buildQaFixTask({ run, origin, url })
    store.upsert(task)
    await deps.note(`${headline}\n报告：${url || '（没建成文档）'}\n${fails.length} 条不符合预期，开了修复单 ${task.id}：只修 web 的、按 PRD 判，修完在原话题回 ${origin.askerName || 'QA'}；提交了我直接发 ${QA_FIX_ENV}，部署好在原话题告诉 ${origin.askerName || 'QA'}，发不成再私信你。`)
    return { ...run, stage: 'fixing', fixTaskId: task.id }
  }
  const originTask = store.get?.(origin.taskId) || { id: origin.taskId, source: 'lark', ...origin, operator: origin.asker, operatorName: origin.askerName }
  const mentions = origin.asker ? [{ openId: origin.asker, name: origin.askerName || null }] : []
  const sent = await (deps.sendReply || sendReply)({ config, store, task: originTask, phase: 'qa_run_reply', text: sayQaRunToAsker({ run, url }), mentions, idempotencyKey: replyKeyFor(originTask, 'qarr') })
  await deps.note(`${headline}\n报告：${url || '（没建成文档）'}\n没有不符合预期的，没改代码${sent?.ok ? `，已在原话题回 ${origin.askerName || 'QA'}` : `；回 QA 那句没发出去（${sent?.reason || '-'}）`}。`)
  return { ...run, stage: 'done', replied: Boolean(sent?.ok) }
}

// 部署等待里还没收口的状态（lib/lark-deploy-watch runDeployWatchTick isActive，test 没有 pre 那几步）
const WATCH_PENDING = new Set(['waiting', 'awaiting_rebuild'])
const defaultWatchOf = (id) => listWatches({ dir: larkDeployWatchDir }).find((watch) => watch.id === id) || null
const firstLine = (text) => String(text || '').split('\n').find((line) => line.trim()) || ''

/** 部署到 test 后回 QA 的那句（按事实拼）：@ 由出口按 mentions 补在行首。纯函数。 */
export const sayQaFixDeployed = ({ run }) => `${run.projectId} 跑出来的 ${qaFixCasesOf(run).length} 条 web 问题修好了，部署到 ${QA_FIX_ENV} 了，可以测了${run.reportUrl ? `（报告：${run.reportUrl}）` : ''}`

/**
 * fixing 这一轮：修复单还在跑就不动（返回 null）；没提交私信负责人、收口；提交了排一张发 test 单、转 shipping（不私信）。
 * deps：{ store, config, note(text) }。
 */
export const tickQaFixing = async ({ run, deps }) => {
  const task = deps.store.get(run.fixTaskId)
  if (task && isInFlight(task.status)) return null
  const committed = task?.status === 'done' && task.outcome?.change?.committed === true
  const ship = committed ? qaFixShipTask({ fixTask: task, runId: run.id }) : null
  if (!ship) {
    await deps.note(`${run.projectId} QA 用例的修复单 ${run.fixTaskId}${task ? `收口了（${task.status}），没提交代码` : ' 记录没了'}${task?.outcome?.summary ? `：${String(task.outcome.summary).slice(0, 120)}` : ''}。要不要发 ${QA_FIX_ENV} 你定。`)
    return { ...run, stage: 'done', fixCommitted: false }
  }
  deps.store.upsert(ship)
  return { ...run, stage: 'shipping', fixCommitted: true, shipTaskId: ship.id }
}

/**
 * shipping / deploying：发版单在跑、部署还在等 → 不动（null）；发版或部署没成 → 私信负责人、收口；部署好了 → 回 QA、收口（下班时段先不回，返回 null 等上班）。
 * deps：{ store, config, note(text), now?(), watchOf?(id), sendReply?, isQuietHour?(now) }。
 */
export const tickQaShipping = async ({ run, deps }) => {
  const ship = deps.store.get(run.shipTaskId)
  if (ship && isInFlight(ship.status)) return null
  if (ship?.status !== 'done') {
    const why = firstLine(ship?.outcome?.text || ship?.outcome?.summary || ship?.result) || (ship ? ship.status : '发版单记录没了')
    await deps.note(`${run.projectId} QA 用例的修复已提交，发 ${QA_FIX_ENV} 没成（${ship?.status || '-'}）：${why.slice(0, 160)}。${run.origin?.askerName || 'QA'} 那边还没说可以测；要发回我「发 ${QA_FIX_ENV} ${run.projectId}」。`)
    return { ...run, stage: 'done', shipped: false }
  }
  const watch = (deps.watchOf || defaultWatchOf)(run.watchId || run.shipTaskId)
  if (watch && WATCH_PENDING.has(watch.status)) return run.stage === 'deploying' ? null : { ...run, stage: 'deploying', watchId: watch.id }
  if (watch?.status === 'superseded' && watch.supersededBy) return { ...run, stage: 'deploying', watchId: watch.supersededBy }
  // 没有部署等待（这次要带的已经整个在 test 上，不用合）也算到了；有登记就得核到站点换上了才算
  if (watch && watch.status !== 'deployed') {
    await deps.note(`${run.projectId} QA 用例的修复合进 ${QA_FIX_ENV} 了，部署没核到（${watch.status}，细节上面私信过）。${run.origin?.askerName || 'QA'} 那边还没说可以测。`)
    return { ...run, stage: 'done', shipped: true, deployed: false }
  }
  const now = (deps.now || Date.now)()
  if ((deps.isQuietHour || isQuietHour)(now)) return run.stage === 'deployed' ? null : { ...run, stage: 'deployed' }
  const origin = run.origin
  const fix = deps.store.get(run.fixTaskId) || { id: run.fixTaskId, source: 'lark', ...origin, operator: origin.asker, operatorName: origin.askerName }
  const mentions = origin.asker ? [{ openId: origin.asker, name: origin.askerName || null }] : []
  const sent = await (deps.sendReply || sendReply)({ config: deps.config, store: deps.store, task: fix, phase: 'shipped', text: sayQaFixDeployed({ run }), mentions, idempotencyKey: replyKeyFor(fix, 'qadep') })
  if (!sent?.ok && !sent?.held) await deps.note(`${run.projectId} QA 用例的修复部署到 ${QA_FIX_ENV} 了，回 ${origin.askerName || 'QA'} 那句没发出去（${sent?.reason || '-'}），你跟他说一声。`)
  return { ...run, stage: 'done', shipped: true, deployed: true, replied: Boolean(sent?.ok) }
}

/** 修复之后各段（fixing / shipping / deploying / deployed）推进一拍：返回新状态，null = 这一拍不动。 */
export const QA_FOLLOWUP_STAGES = Object.freeze(['fixing', 'shipping', 'deploying', 'deployed'])
export const tickQaFollowup = ({ run, deps }) => (run.stage === 'fixing' ? tickQaFixing({ run, deps }) : tickQaShipping({ run, deps }))
