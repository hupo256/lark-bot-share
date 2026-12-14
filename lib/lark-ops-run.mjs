/**
 * 运维指令的执行（只给 worker，不进 gateway 闭包）：固定动作（aven 2026-11-01，选「收窄成固定动作」）。
 *   · ship：部署 dev / test / pre（lib/lark-ship-run.mjs → lib/lark-ship.mjs）。
 *   · shipOnline：发 OL（aven 12-04）——推分支、建 feature→online 的 MR、发 Web组 @Marlow 送审，不合（lib/lark-ship-run runShipOnlineTask → lib/lark-ship-online）。
 *   · manual：acme 没有的环境（uat），回一句能办什么。
 * runPreExecutionGates 是 worker 开工前的两个出口：运维指令走这里；裸一句话的新需求停下等确认（原逻辑，从 task-runner 挪来）。
 */
import { formatStructuredAiResult } from './lark-ai-result-text.mjs'
import { runDailyReportTask } from './lark-daily-report.mjs'
import { runOwedCheckTask } from './lark-discussion-check.mjs'
import { runTwinShadowTask } from './lark-twin-shadow.mjs'
import { runSaidPromiseTask } from './lark-said-promise-read.mjs'
import { backupPrdCache } from './lark-prd-cache-backup.mjs'
import { cleanPrdCache } from './lark-prd-cache-gc.mjs'
import { sweepReplaySessions } from './lark-claude-sessions.mjs'
import { cleanSelftestWorktrees } from './lark-selftest-gc.mjs'
import { runWorktreeGc } from './lark-worktree-gc.mjs'
import { startArchiveSummaries } from './lark-archive-summarize.mjs'
import { refreshCodeMaps } from './lark-code-map.mjs'
import { canTrigger } from './lark-grants.mjs'
import { manualDeployText, OPS_HELP, parseOpsAction, shipActionOf } from './lark-ops-task.mjs'
import { laneOutcomeBefore } from './lark-requirement.mjs'
import { openSelfRequest as defaultOpenSelfRequest, principalRoundOf, selfFixEnabled } from './lark-self-fix.mjs'
import { requirementGate } from './lark-work-policy.mjs'
import { updateTaskAudit } from './lark-worker-audit.mjs'
import { SHIP_AFTER_CHANGE_RE } from './lark-ship.mjs'
import { runShip as defaultShip, runShipOnlineTask as defaultShipOnline } from './lark-ship-run.mjs'
import { listWatches, writeWatch } from './lark-deploy-watch.mjs'
import { auditDirFor, larkDeployWatchDir } from './lark-paths.mjs'
import { sendPreMail } from './lark-pre-release.mjs'
import { sendPreMailDraft } from './lark-pre-release-io.mjs'

// 「发 pre 邮件」的真实依赖：草稿在负责人邮箱（--as user），状态在部署等待目录（网关接着盯 OPS 回信）
const defaultPreMailDeps = () => ({
  listWatches: () => listWatches({ dir: larkDeployWatchDir }),
  sendDraft: (draftId) => sendPreMailDraft({ draftId }),
  writeWatch: (entry) => writeWatch({ dir: larkDeployWatchDir, entry }),
  now: Date.now,
})

/**
 * 「改好后 发 X」这次发不发（纯）：原话带「改好后 / 改完再」这类前提（随改码单建的发版单都带），而前面那单（lib/lark-requirement
 * laneOutcomeBefore）没做成 / 记录已经不在 → { status: 'blocked', text }；查下来不用改（no_change）→ { status: 'done', text }：
 * 没有新改动可发，这单就此了结，不挂起等人（aven 12-04 PR-02374：改动 12-01 已在 test，发版单被报「没做成」挂了两天）；
 * 做成了、前面没有改码单、原话没带前提 → null（照常发）。等前面那单收口不在这里：领取时需求车道已经等过（aven 11-17 PR-01723）。
 */
export const shipHeldText = ({ task, action, before }) => {
  if (!before || !SHIP_AFTER_CHANGE_RE.test(String(task.text || ''))) return null
  if (before.state === 'missing') return { status: 'blocked', text: `你说的是改好后再发，但要等的那一单（${before.id}）的记录已经不在了，没法确认它改没改成，这次没发。确认改好了再说一次「发 ${action.env}」。` }
  const what = before.task ? String(before.task.summary || before.task.text || before.task.id).slice(0, 40) : ''
  if (before.state === 'no_change') return { status: 'done', text: `前面那单「${what}」查下来不用改，没有新改动，这次不用发 ${action.env}。还要把分支发 ${action.env} 就再说一次「发 ${action.env}」。` }
  if (before.state !== 'not_done') return null
  return { status: 'blocked', text: `你说的是改好后再发，但前面那单「${what}」没做成（状态 ${before.status}），这次没发。改好后再说一次「发 ${action.env}」。` }
}

/** 跑一条运维指令：认身份 → 认动作 → 跑固定动作。返回 { status }。 */
// listTasks：gateway 的任务列表（「改好后 部署 X」核前面那单做没做成）；不给就不核。
export const runOpsAction = async ({ task, workerConfig, reportStatus, updateAudit = () => {}, ship = defaultShip, shipOnline = defaultShipOnline, preMailDeps = defaultPreMailDeps, listTasks = null }) => {
  const config = workerConfig?.localConfig || {}
  const say = (status, text) => reportStatus(status, text, undefined, undefined, undefined, { outcome: opsOutcome({ text }) })
  // QA 用例修复单修好后系统建的发 test 单没有发令人：按授权表那一行放（只 test、只这种单，aven 12-07 PR-02653），别的照旧只认负责人
  const qaFixShip = Boolean(task.qaFixShip) && canTrigger({ action: 'qa_fix_ship_test', config, target: task, env: shipActionOf(task)?.env || null })
  if (!qaFixShip && !canTrigger({ action: 'ops_run', config, sender: task.operator })) {
    await say('failed', '这类运维的事得我自己下，这条没执行')
    return { status: 'failed' }
  }
  const action = parseOpsAction(task.text)
  if (!action) {
    await say('done', `没认出要办哪件事，没动手。\n${OPS_HELP}`)
    return { status: 'done' }
  }
  // 发 pre 邮件（负责人确认草稿后发给 OPS，lib/lark-pre-release.mjs）
  if (action.action === 'preMail') {
    updateAudit({ status: 'running_ops', ops: action })
    const out = await sendPreMail({ projectId: action.projectId, deps: preMailDeps() })
    updateAudit({ status: out.status, opsResult: out.text, completedAt: new Date().toISOString() })
    await reportStatus(out.status, out.text, undefined, undefined, undefined, { outcome: opsOutcome(out) })
    return { status: out.status }
  }
  // 发 OL（lib/lark-ship-online）：他说的「发 OL <需求号>」就是这一次的授权；建好 MR 发 Web组 送审，结果私信他。不等前面的改码单（送审前他自己核过）。
  if (action.action === 'shipOnline') {
    updateAudit({ status: 'running_ops', ops: action })
    await reportStatus('running')
    const out = await shipOnline({ task, action, localConfig: config, auditDir: auditDirFor(task.project) })
    updateAudit({ status: out.status, opsResult: out.text, completedAt: new Date().toISOString() })
    await reportStatus(out.status, out.text, undefined, undefined, undefined, { outcome: opsOutcome(out) })
    return { status: out.status }
  }
  // 部署 dev / test / pre（lib/lark-ship.mjs）：acme-web 主仓 + GitLab 令牌。
  if (action.action === 'ship') {
    const tasks = listTasks ? await listTasks() : null
    const before = tasks ? laneOutcomeBefore({ task, tasks }) : null
    const unmet = shipHeldText({ task, action, before })
    if (unmet) {
      updateAudit({ status: unmet.status, ops: action, opsResult: unmet.text, completedAt: new Date().toISOString() })
      await say(unmet.status, unmet.text)
      return { status: unmet.status }
    }
    // 明说接着哪一单的（随改码单建的发版单 shipAfter / 回复某单的卡）：发那一单现在落的分支，等同「回复它的结果卡说发 X」
    const sourceBranch = before?.linked ? before.task.branch || null : null
    const shipTask = sourceBranch ? { ...task, quotedBranch: sourceBranch } : task
    updateAudit({ status: 'running_ops', ops: action })
    await reportStatus('running')
    // listTasks：等前台构建槽位时看同需求有没有更晚的发版单来接替（lib/lark-requirement newerShipOf）
    const out = await ship({ task: shipTask, action, localConfig: config, auditDir: auditDirFor(task.project), listTasks })
    updateAudit({ status: out.status, opsResult: out.text, completedAt: new Date().toISOString() })
    await reportStatus(out.status, out.text, undefined, undefined, undefined, { outcome: opsOutcome(out) })
    return { status: out.status }
  }
  await say('done', manualDeployText(action.env))
  return { status: 'done' }
}

// 运维结果的结构化 outcome：原文就是人话，出口原样私信负责人（失败前加 ⛔）。
const opsOutcome = (out) => ({ kind: 'ops', summary: String(out.text || '').split('\n')[0] || null, text: out.text, blockers: [], warnings: [] })

/**
 * Worker 开工前的出口（从 lark-task-runner 挪来，体量预算）。返回 true = 已处理完，runner 直接 return。
 *   0. 日报（11-02，lib/lark-daily-report.mjs）：脚本生成、私发负责人，不跑模型；dailyDeps 给单测换掉 git / bug 表 / 发送。
 *      日报之后顺手备份一次 PRD 缓存的文本资产（11-14，dailyDeps.backup 可换）。
 *   1. 运维指令：固定动作（runOpsAction），不走需求闸 / worktree / 提交链 / 模型。
 *   2. 新需求放行闸（原逻辑不变）：只有「连自评材料都没有」的裸一句话新需求才在动 worktree、烧 AI 之前停下回待确认卡；
 *      有附件 / 正文有细节的放行到 runAI，由能读上下文的 AI 在只读分析阶段自评。人补一句预期行为（回复卡片即可）就续跑。
 */
// 改 bot 自己（workContext.selfRequest，11-04）：开一张需求型自修工单，本任务就此结束（done）。
// 工单由 worker 空闲时的自修执行器跑；验收过了自动合进运行分支上线（selfHeal.autoApplyRequests，aven 11-28），合不进才等「上线 <id>」。
// 负责人开的这一轮（principalRoundOf，aven 12-07「bot 内部的问题内部解决，不用发给其他人」）：群里不提工单，只私信他；
// 他私聊指示里口述了回话（task.directiveReply 本代）照发到群里——那是他要说的话，不跟着工单一起吞掉。别人要改 bot 的照旧群里回一句去向。
export const runSelfRequest = async ({ task, workerConfig, auditContext, reportStatus, openSelfRequest = defaultOpenSelfRequest }) => {
  const opened = openSelfRequest({ task, enabled: selfFixEnabled({ localConfig: workerConfig?.localConfig }) })
  const ticketId = opened.id
  updateTaskAudit(auditContext, { status: ticketId ? 'done' : 'blocked', selfRequest: ticketId || null, completedAt: new Date().toISOString() })
  const internal = principalRoundOf(task)
  if (!ticketId) {
    const text = `这个要改的是我这边 bot 的逻辑，这次没法自动接：${opened.reason}，我手动处理`
    return reportStatus('blocked', text, undefined, undefined, undefined, { outcome: { kind: 'worker', summary: text, blockers: [opened.reason], nextStep: null, warnings: [], ...(internal ? internalSay(task, text) : {}) } })
  }
  if (internal) {
    const about = String(task.topic || task.summary || '').trim().slice(0, 40)
    const text = (about ? `「${about}」` : '') + (opened.reason === 'added'
      ? `补的要求已加进自修工单 ${ticketId}，按全部要求${opened.was === 'pending' ? '' : '重新'}跑；验收过了自动合进运行分支上线，群里不提`
      : `转成自修工单 ${ticketId}${opened.reason === 'followup' ? `（前一张 ${opened.follows} 已上线）` : ''}；验收过了自动合进运行分支上线，群里不提`)
    return reportStatus('done', text, undefined, undefined, undefined, { outcome: { kind: 'worker', summary: text, blockers: [], nextStep: null, warnings: [], ...internalSay(task, text) } })
  }
  // 同一单补了要求（aven 11-26）：说清补进去了、怎么跑，不再回一句跟第一次一样的「已转成工单」
  const text = opened.reason === 'added'
    ? `补的要求已加进 bot 自修工单 ${ticketId}，按全部要求${opened.was === 'pending' ? '' : '重新'}跑，改好测完我确认上线后在这里回你`
    : opened.reason === 'followup'
      ? `前一张自修工单 ${opened.follows} 已经上线，补的要求另开了 ${ticketId}，改好测完我确认上线后在这里回你`
      : `这个要改的是我这边 bot 的逻辑，转成自修工单 ${ticketId} 了，改好测完我确认上线后在这里回你`
  // 补进已有工单、这轮的话前台已经回过执（mergedNotified 有本轮这条）：群里不再说一遍，只私信负责人（aven 11-26：Nora 补第二条，
  // 回执「并到工单一起改」之后又回一条结论，还被改写成了第一条要求）。
  const acked = opened.reason === 'added' && Boolean(task.roundAsk?.messageId) && (task.mergedNotified || []).includes(task.roundAsk.messageId)
  return reportStatus('done', text, undefined, undefined, undefined, { outcome: { kind: 'worker', summary: text, blockers: [], nextStep: null, warnings: [], speak: acked ? 'silent' : 'report' } })
}

// 内部单的去向：群里只发他口述的那句（本代的 directiveReply，原样），没有就不出声；给他的私信是 text（voiced 原样）。
const internalSay = (task, text) => {
  const dictated = task?.directiveReply?.text && (task.directiveReply.epoch || 0) === (task.epoch || 0) ? task.directiveReply : null
  return {
    say: { text: dictated?.text || null, principal: text, asserts: dictated?.asserts === true, source: dictated?.source || null },
    speak: dictated ? 'reply' : 'silent',
  }
}

export const runPreExecutionGates = async ({ task, workContext, workerConfig, auditContext, executor, reportStatus, dailyDeps, openSelfRequest, listTasks = null }) => {
  if (workContext.daily) {
    // PRD 缓存备份搭日报的车（E5，lib/lark-prd-cache-backup.mjs）：日报这条跑完（发没发成都算）才提交一次，自己吞错，不改日报结果。
    // 备份完再清一次缓存（lib/lark-prd-cache-gc.mjs，aven 11-16）：先备份，当天的文本进了 git 才清；同样自己吞错。
    try {
      await runDailyReportTask({ task, workerConfig, reportStatus, deps: dailyDeps })
    } finally {
      try {
        // 工程地图增量刷新（lib/lark-code-map.mjs，plan 3.2 L1）放在备份前，当天的地图跟着进缓存根的 git；自己吞错。
        ;(dailyDeps?.codeMap || refreshCodeMaps)()
        ;(dailyDeps?.backup || backupPrdCache)()
      } finally {
        ;(dailyDeps?.gc || cleanPrdCache)()
        // 清完起需求档案的每日补归纳（lib/lark-archive-summarize，aven 11-21）：后台跑、一天最多 N 个，自己吞错。
        ;(dailyDeps?.archiveSummarize || startArchiveSummaries)({ localConfig: workerConfig?.localConfig })
        // 磁盘清理（aven 12-01「worktree 7 天没动删依赖 / 构建产物，15 天没动整个删，整删前先私信」），各自吞错、不改日报结果：
        // 自测服务目录（PTC selftest-service gc，7 天没用整个删）→ 回放台的会话存档（15 天）→ 需求 worktree（lib/lark-worktree-gc，await：排空重启会等它，不删到一半）。
        ;(dailyDeps?.selftestGc || cleanSelftestWorktrees)()
        const replay = (dailyDeps?.replaySessions || sweepReplaySessions)()
        if (replay?.removed?.length) console.log(`[lark-worker] 回放台会话存档：删了 ${replay.removed.length} 个目录（15 天没动）`)
        await (dailyDeps?.worktreeGc || runWorktreeGc)({ config: workerConfig?.localConfig, listTasks })
      }
    }
    return true
  }
  // 分身旁观打分（11-16，lib/lark-twin-shadow.mjs）：判断 / 对分 / 兜底提醒，跑完报 done，出口不说话。
  if (workContext.twin && task.twinMode === 'owed') {
    await runOwedCheckTask({ task, workerConfig, reportStatus, deps: dailyDeps?.owed })
    return true
  }
  if (workContext.twin) {
    await runTwinShadowTask({ task, workerConfig, reportStatus, deps: dailyDeps?.twin })
    return true
  }
  // 读 aven 亲口说的那句是不是许了要等的下文（aven 12-09 E1）：读一次、回写读法，登记在网关做（lib/lark-said-promise-flow landSaidPromise），出口不说话。
  if (workContext.saidPromise) {
    await runSaidPromiseTask({ task, workerConfig, reportStatus, deps: dailyDeps?.saidPromise })
    return true
  }
  if (workContext.ops) {
    await runOpsAction({ task, workerConfig, reportStatus, listTasks, updateAudit: (patch) => updateTaskAudit(auditContext, patch) })
    return true
  }
  if (workContext.selfRequest) {
    await runSelfRequest({ task, workerConfig, auditContext, reportStatus, openSelfRequest })
    return true
  }
  const gate = requirementGate(task)
  if (!gate) return false
  console.log(`[lark-worker] ${task.id} workKind=${gate.workKind}，等待人工确认预期行为（未执行 AI）`)
  updateTaskAudit(auditContext, { status: 'waiting_confirmation', workKind: gate.workKind, blockers: gate.blockers, completedAt: new Date().toISOString() })
  const summary = `这条任务被判定为新需求而非缺陷反馈，已停在实施之前等待确认。${gate.nextStep}`
  await reportStatus(
    'waiting_confirmation',
    formatStructuredAiResult({ status: 'waiting_confirmation', summary, blockers: gate.blockers }),
    executor,
    undefined,
    undefined,
    { outcome: { kind: 'worker', summary: '这条像是新需求，一句话还不够推出要做成什么样', blockers: gate.blockers, nextStep: gate.nextStep, warnings: [] } },
  )
  return true
}
