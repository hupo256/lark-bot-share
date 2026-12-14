/**
 * 自修工单（自愈环 2.2，从 livesite 移植，aven 2026-10-24；livesite 设计见其 docs/livesite-self-healing.md §3.2）：
 * worker 层失败经指纹 / 剧本判为直接失败后，「未归类 / 同指纹 7 天内复发 / 自动重跑也没救」的，开一张自修工单，
 * 让 bot 在 lark-bot 本仓的临时 worktree 里查根因、harness / prompt 层才改代码，worker 机械验收后只本地提交、私信负责人，
 * 人执行 `lark-bot self-fix apply <id>` 才合进运行分支（之后由排空重启上线）。
 *
 * acme 没有多仓 profile，所以不走任务队列：工单是 runtime/lark-self-fix/<id>.json 一个文件，由 worker 空闲时
 * 的独立执行器（lark-self-fix-run.mjs）一次跑一张。本模块只管「开不开」与工单落盘 / 状态流转。
 *
 * 状态：pending（待跑）→ running → ready（验收全过、已本地提交，等人 apply）/ rejected（验收不过，现场已删）/
 * reported（env / external / model 层或没改代码：只报不改）/ failed（执行器自己出错；AI 会话没响应的先退回 pending、隔 30 分钟自动重试一次，
 * 见 lark-self-fix-run 的 SELF_FIX_IDLE_RETRY_GAP_MS）；人工：applied / discarded。
 * 预算：每天最多 3 张、同指纹 7 天 1 张（按失败台账里 action=self_fix 的行数）。自修工单自己失败不套娃（它不是网关任务，
 * 不进失败剧本）。开关：配置 selfHeal.selfFix=false 或环境 LARK_SELF_FIX=0。
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { failuresDir, listFailures, recordFailure } from './lark-failure-ledger.mjs'
import { larkBotRoot } from './lark-paths.mjs'

// 工单的纯文件读写在 lark-self-fix-store.mjs（gateway 也要读：私信「上线 <id>」，gateway 闭包不许有子进程）。
import { isTicketId, listTickets, readTicket, selfFixDir, selfFixWorktreePath, updateTicket, writeTicket } from './lark-self-fix-store.mjs'
export { isTicketId, listTickets, readTicket, selfFixDir, selfFixWorktreePath, updateTicket, writeTicket }
export const SELF_FIX_ACTION = 'self_fix'
export const SELF_FIX_DAILY_CAP = 3
const WEEK_MS = 7 * 24 * 60 * 60_000
// 这些类不是 bot 代码能修的：权限 / 本机缺 CLI / 规范闸（改的是业务代码）/ 换代与中断（不是失败）。
// timeout（执行超时 / 卡死）也不开（aven 11-28 盘自修工单）：11-16 起这类开了 4 张，查的人自己也跑超时 / 卡死，4 张一张没修成、每张白跑 30–90 分钟；
// 卡死多半是任务本身大或执行器断流，复发由体检 / 失败台账报给人。
const NEVER_SELF_FIX = new Set(['stale_epoch', 'aborted', 'permission', 'tool_missing', 'quality_gate', 'timeout'])
// 这些类只有复发才值得查（单次超时多半是任务本身大）。
const ONLY_IF_RECURRING = new Set(['exec_exit', 'transient_api'])

export const selfFixEnabled = ({ localConfig, env = process.env } = {}) =>
  localConfig?.selfHeal?.selfFix !== false && env.LARK_SELF_FIX !== '0'

// 本地日期（「每天最多 3 张」按人的一天算，不按 UTC）。
export const dayKey = (ms) => {
  const date = new Date(ms)
  return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`
}

export const selfFixBudget = ({ dir = failuresDir, fingerprint, now = Date.now() }) => {
  const entries = listFailures({ dir, sinceMs: now - WEEK_MS }).filter((entry) => entry.action === SELF_FIX_ACTION)
  return {
    openedToday: entries.filter((entry) => dayKey(Date.parse(entry.at)) === dayKey(now)).length,
    openedForFingerprint: entries.filter((entry) => entry.fingerprint === fingerprint).length,
  }
}

/** 纯决策：要不要为这次失败开自修工单。recentSameFingerprint = 7 天内撞上同指纹的别的任务数（不含本任务）。 */
export const shouldOpenSelfFix = ({
  task,
  fingerprint,
  playbook,
  recentSameFingerprint = 0,
  priorAttempts = 0,
  enabled = true,
  openedToday = 0,
  openedForFingerprint = 0,
}) => {
  if (!enabled) return { open: false, reason: 'selfHeal.selfFix 关闭' }
  if (task?.source === 'self-fix') return { open: false, reason: '自修工单自己失败，不套娃' }
  if (!fingerprint || playbook?.action !== 'fail') return { open: false, reason: `剧本是 ${playbook?.action || '?'}，不是失败` }
  if (NEVER_SELF_FIX.has(fingerprint.cls)) return { open: false, reason: `${fingerprint.label}：不是 bot 代码能修的` }
  const recurring = recentSameFingerprint >= 1
  if (ONLY_IF_RECURRING.has(fingerprint.cls) && !recurring) return { open: false, reason: `${fingerprint.label}：单次不查，复发才查` }
  const triggers = []
  if (recurring) triggers.push(`同指纹 7 天内第 ${recentSameFingerprint + 1} 次`)
  if (fingerprint.cls === 'unknown') triggers.push('未归类')
  if (priorAttempts > 0 && !ONLY_IF_RECURRING.has(fingerprint.cls)) triggers.push(`自动重跑 ${priorAttempts} 次仍失败`)
  if (!triggers.length) return { open: false, reason: '首次、已归类、未自动重跑：先记台账' }
  if (openedForFingerprint >= 1) return { open: false, reason: '同指纹 7 天内已开过自修工单' }
  if (openedToday >= SELF_FIX_DAILY_CAP) return { open: false, reason: `今天已开 ${openedToday} 张，达上限 ${SELF_FIX_DAILY_CAP}` }
  return { open: true, reason: triggers.join('，') }
}

// ── 工单落盘 ─────────────────────────────────────────────

const fingerprintShort = (fingerprint) => String(fingerprint.fingerprint).split(':').pop().replace(/\W/g, '')

export const selfFixIds = ({ fingerprint, now = Date.now() }) => {
  const short = fingerprintShort(fingerprint)
  return { id: `sf-${dayKey(now)}-${short}`, branch: `lark/self-fix-${short}-${dayKey(now)}` }
}






// 读不到（没配 LARK_LOG_FILE / 文件不在）就是空串。
const tailOf = (file, lines = 150) => {
  try {
    return readFileSync(file, 'utf8').split('\n').slice(-lines).join('\n').slice(-20_000)
  } catch {
    return ''
  }
}

const headOf = (root) => {
  const res = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
  return res.status === 0 ? res.stdout.trim() : ''
}

/**
 * 失败剧本判为直接失败后调（handleTaskFailure 的 onFail）：决策 → 落一张 pending 工单 → 台账记 self_fix。
 * 同步、不抛给调用方以外的东西（调用方已包 try）；返回 { opened, reason, id }。
 */
export const maybeOpenSelfFix = ({
  task,
  error,
  fingerprint,
  playbook,
  recentSameFingerprint = 0,
  priorAttempts = 0,
  auditContext = null,
  enabled = true,
  ledgerDir = failuresDir,
  dir = selfFixDir,
  root = larkBotRoot,
  workerLogPath = process.env.LARK_LOG_FILE || null,
  now = Date.now(),
  log = console.log,
}) => {
  const budget = selfFixBudget({ dir: ledgerDir, fingerprint: fingerprint?.fingerprint, now })
  const decision = shouldOpenSelfFix({ task, fingerprint, playbook, recentSameFingerprint, priorAttempts, enabled, ...budget })
  // 不开也打一行原因（10-24 沙箱试跑：同指纹已开过 / 预算满时 worker.log 里什么都没有，看不出自修为什么没动）。
  const skip = (reason) => {
    log(`[lark-worker] ${task?.id} 不开自修工单：${reason}`)
    return { opened: false, reason, id: null }
  }
  if (!decision.open) return skip(decision.reason)
  const baseHead = headOf(root)
  if (!baseHead) return skip(`取不到 ${root} 的 HEAD`)
  const { id, branch } = selfFixIds({ fingerprint, now })
  const message = error instanceof Error ? error.message : String(error || '')
  const at = new Date(now).toISOString()
  writeTicket({
    dir,
    ticket: {
      id,
      status: 'pending',
      createdAt: at,
      updatedAt: at,
      trigger: decision.reason,
      task: { id: task.id, epoch: task.epoch ?? null, project: task.project || null, text: String(task.text || '').slice(0, 400) },
      error: message.slice(0, 2000),
      fingerprint: { cls: fingerprint.cls, fingerprint: fingerprint.fingerprint, label: fingerprint.label },
      recentSameFingerprint,
      priorAttempts,
      auditJsonPath: auditContext?.jsonPath || null,
      auditLogPath: auditContext?.logPath || null,
      workerLogPath,
      workerLogTail: tailOf(workerLogPath),
      baseHead,
      branch,
      worktreePath: selfFixWorktreePath({ root, id }),
      attempts: 0,
      history: [{ at, status: 'pending', note: decision.reason }],
    },
  })
  recordFailure({ dir: ledgerDir, taskId: task.id, epoch: task.epoch, fingerprint, action: SELF_FIX_ACTION, reason: `${decision.reason} → ${id}`, message, now })
  log(`[lark-worker] ${task.id} 已开自修工单 ${id}（${decision.reason}），worker 空闲时执行`)
  return { opened: true, reason: decision.reason, id }
}

// ── 需求型工单（11-04）：群里 @bot 要改 bot 自己（评分 / 规则 / 逻辑），分类器判 botSelf ────────────────
// aven 11-04「这个逻辑与 livesite-bot 自身的异常、错误，自己修复，然后排空重启逻辑不一样吗」：livesite 靠多仓 profile 给 lark-bot 开普通任务；
// acme 没有多仓 profile，就复用这里的工单 + 独立执行器 + 机械验收，只是触发从「运行失败」换成「群里的需求」。
// 验收（改动范围 / 全量单测 / 变异）过了自动合进运行分支、排空重启上线（selfHeal.autoApplyRequests，aven 11-28）；合不进才留 ready 等「上线 <id>」。
export const SELF_REQUEST_DAILY_CAP = 5

// 这一轮是不是负责人开的（aven 12-07：bot 内部的问题内部解决，不发给别人）：负责人私信点名续跑（resumeAsk 本代）、
// 私聊指示 / 他本人把这单重开（roundBy 是这一轮的且 fromPrincipal）、或首轮就是他本人发的。是 → 工单记 internal：
// 群里不提工单（lib/lark-ops-run runSelfRequest）、合并 / 没改成也不回原话题（lib/lark-self-fix-run requestThreadOf），只私信他。
// 别人自己要改 bot 的行为（Nora 改审批邮件评分）照旧回她。只看结构字段。纯函数。
// 事故：12-07 PR-02653 Glenn 问能否提测，aven 私信「回复 web 端没问题…以后类似场景都这样回」，群里回了「这个要改 bot 的逻辑，转成自修工单…」。
export const principalRoundOf = (task) => {
  if (task?.resumeAsk?.by && (task.resumeAsk.epoch || 0) === (task.epoch || 0)) return true
  const round = task?.roundBy
  if (round?.at && round.at === task.roundStartedAt) return round.fromPrincipal === true
  return task?.fromPrincipal === true
}
const REQUEST_TEXT_MAX = 8000

export const selfRequestIds = ({ task, now = Date.now() }) => {
  const short = String(task?.id || '').replace(/\W/g, '').slice(-8) || 'req'
  return { id: `sf-${dayKey(now)}-req${short}`, branch: `lark/self-req-${short}-${dayKey(now)}` }
}

// 同一任务后来又补了要求（同话题追加并进来、任务正文变了）：补进已有工单，不能只回「已有工单」（aven 11-26：Nora 补的两条 Aven.bot 回「并到工单一起改」，
// 工单 07:36 早跑完了，补的一条没进去）。按工单状态：
//   · pending → 换掉需求原文，照常跑；running → 换原文并标 addendumPending，这一轮跑完不交 ready、按全部要求重跑（lib/lark-self-fix-run settle 认它）；
//   · ready / blocked（还没上线）→ 换原文、退回 pending 重跑（baseHead 清空，开跑时取当时的 HEAD；上一轮的分支和现场开跑时清掉）；
//   · applied（已上线）→ 另开一张接着做，原文带上「前一张已上线」。
export const SELF_REQUEST_ADDENDUM_NOTE = '负责人 / 群里补了要求，按全部要求重跑'
// 跑的时候补了要求（addendumPending）：这一轮跑完的结果不交（settle 调），退回 pending 按全部要求重跑。返回要改写成的 patch，不用重跑返回 null。
export const addendumRerunPatch = (ticket, patch) =>
  ticket?.addendumPending && !['failed', 'discarded'].includes(patch.status) ? { status: 'pending', addendumPending: false, baseHead: null, attempts: 0, commit: null } : null
const addToTicket = ({ existing, text, dir, now }) => {
  if (existing.status === 'pending') return updateTicket({ dir, id: existing.id, patch: { request: { ...existing.request, text } }, now })
  if (existing.status === 'running') return updateTicket({ dir, id: existing.id, patch: { request: { ...existing.request, text }, addendumPending: true }, now })
  return updateTicket({ dir, id: existing.id, patch: { request: { ...existing.request, text }, status: 'pending', baseHead: null, attempts: 0, commit: null }, note: SELF_REQUEST_ADDENDUM_NOTE, now })
}

/**
 * 从任务开一张需求型工单。返回 { opened, reason, id, ticket }。同一任务已开过：正文没变返回那张（reason「已有工单」）；
 * 补了要求按上面的规则补进去（reason 「added」）或另开一张接着做（reason「followup」，带 follows = 前一张）。
 */
export const openSelfRequest = ({ task, dir = selfFixDir, root = larkBotRoot, enabled = true, now = Date.now(), log = console.log }) => {
  const skip = (reason) => {
    log(`[lark-worker] ${task?.id} 不开需求型自修工单：${reason}`)
    return { opened: false, reason, id: null, ticket: null }
  }
  if (!enabled) return skip('自修工单关着（selfHeal.selfFix=false / LARK_SELF_FIX=0）')
  const ids = selfRequestIds({ task, now })
  let { id, branch } = ids
  const text = String(task.text || '').slice(0, REQUEST_TEXT_MAX)
  const mine = listTickets({ dir }).filter((ticket) => ticket.kind === 'request' && ticket.request?.taskId === task.id && !['discarded', 'rejected', 'failed'].includes(ticket.status))
  const existing = mine.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0]
  let follows = null
  if (existing && existing.request?.text === text) return { opened: false, reason: `已有工单 ${existing.id}`, id: existing.id, ticket: existing }
  if (existing && existing.status !== 'applied') {
    const ticket = addToTicket({ existing, text, dir, now })
    log(`[lark-worker] ${task.id} 补了要求：并进自修工单 ${existing.id}（${existing.status} → ${ticket.status}${ticket.addendumPending ? '，这轮跑完重跑' : ''}）`)
    return { opened: false, reason: 'added', id: existing.id, ticket, was: existing.status }
  }
  if (existing) {
    follows = existing
    const n = mine.length + 1
    id = `${ids.id}-${n}`
    branch = `${ids.branch}-${n}`
  }
  const today = listTickets({ dir }).filter((ticket) => ticket.kind === 'request' && dayKey(Date.parse(ticket.createdAt)) === dayKey(now)).length
  if (today >= SELF_REQUEST_DAILY_CAP) return skip(`今天已开 ${today} 张需求型工单（上限 ${SELF_REQUEST_DAILY_CAP}）`)
  const baseHead = headOf(root)
  if (!baseHead) return skip(`取不到 ${root} 的 HEAD`)
  const summary = String(task.summary || task.text || '').replace(/\s+/g, ' ').trim().slice(0, 120)
  const at = new Date(now).toISOString()
  const ticket = writeTicket({
    dir,
    ticket: {
      id,
      kind: 'request',
      status: 'pending',
      createdAt: at,
      updatedAt: at,
      trigger: '群里的需求：要改 bot 自己',
      // fingerprint 只给列表 / 私信沿用同一套展示，需求型工单没有失败指纹。
      fingerprint: { cls: 'request', fingerprint: 'request', label: `群里需求：${summary}` },
      request: {
        taskId: task.id,
        summary,
        text: follows ? `【前一张 ${follows.id} 已上线（提交 ${String(follows.commit || follows.mergedAs || '').slice(0, 8)}），这张只做之后补的要求：正文里「同主题补充」那几条里还没做的】\n${text}`.slice(0, REQUEST_TEXT_MAX) : text,
        operator: task.operator || null,
        chatId: task.chatId || null,
        // 会话形态跟着记（11-21）：回原话题时出口按它分群 / 私信，私信里发起的不开话题回
        chatType: task.chatType || null,
        chatName: task.chatName || null,
        replyTarget: task.replyTarget || null,
        // 负责人开的这一轮（principalRoundOf）：内部单，原话题一律不回
        ...(principalRoundOf(task) ? { internal: true } : {}),
      },
      baseHead,
      branch,
      worktreePath: selfFixWorktreePath({ root, id }),
      attempts: 0,
      ...(follows ? { follows: follows.id } : {}),
      history: [{ at, status: 'pending', note: follows ? `任务 ${task.id} 补的要求（前一张 ${follows.id} 已上线）` : `任务 ${task.id}` }],
    },
  })
  log(`[lark-worker] ${task.id} 要改 bot 自己：已开需求型自修工单 ${id}，worker 空闲时执行`)
  return { opened: true, reason: follows ? 'followup' : 'opened', id, ticket, follows: follows?.id || null }
}
