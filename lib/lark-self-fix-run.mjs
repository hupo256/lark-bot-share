/**
 * 自修工单执行器（从 livesite 的「自修工单走任务队列」改成独立执行器，aven 2026-10-24）：acme 没有多仓 profile，
 * 不能给 lark-bot 自己开一条网关任务，所以 worker 主循环在**没有在飞任务**时一次最多跑一张 pending 工单
 *（跑的时候 worker 只领分类和只读答疑，见 lark-claim-policy；排空重启把它算一个在飞，不会在自修中途重启）。
 *
 * 一张工单：lark-bot 本仓开临时 worktree（分支 lark/self-fix-<指纹短>-<日期>，基于开单时的 HEAD = 出错的那版代码）
 * → claude 实施模式（cwd = 临时 worktree，40 分钟）查根因、harness / prompt 层才改代码
 * → worker 机械验收，不信 AI 自报：改动只能在 lib/ packages/ scripts/ __tests__/ docs/；`node scripts/test-all.mjs` 全绿；
 *   `node scripts/mutate.mjs --diff <开单时 HEAD> --lanes 1` 存活 0
 * → 全过：本地提交（不 push），工单 ready，私信负责人「lark-bot self-fix apply <id>」；否则 rejected，删现场和分支。
 * env / external / model 层只报不改（reported）。
 */

import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

import { execAiExecutor } from './lark-ai-executor.mjs'
import { defaultRunMutate, defaultRunTests, mutateCommitNote, outsideAllowedDirs, runCommand, verifySelfFix } from './lark-self-fix-verify.mjs'
import { isExecIdleTimeout, isSpawnFailure } from './lark-failure-fingerprint.mjs'
import { larkBotRoot } from './lark-paths.mjs'
import { addendumRerunPatch, listTickets, SELF_REQUEST_ADDENDUM_NOTE, selfFixDir, selfFixWorktreePath, updateTicket } from './lark-self-fix.mjs'
import { afterAutoApplyFailed, autoApplyDue } from './lark-self-fix-autoapply.mjs'
import { KNOWLEDGE_PROPOSAL_PATH, PEOPLE_PROPOSAL_PATH, applyKnowledgeProposal, applyPeopleProposal, autoApplyCorrections, autoApplyRequests, buildCorrectionPrompt } from './lark-self-fix-correction.mjs'
import { SELF_FIX_ALLOWED_DIRS, SELF_FIX_ALLOWED_TEXT, clearSelfFixRequest, listSelfFixRequests, readTicket } from './lark-self-fix-store.mjs'
import { sendChatNote } from './lark-group-exit.mjs'
import { SELF_FIX_LESSONS_DOC, buildSelfFixPrompt, buildSelfRequestPrompt } from './lark-self-fix-prompts.mjs'
import { isDone } from './lark-task-status.mjs'
import { stopGroup, trackGroup } from './lark-process-group.mjs'
import { short, git, killOrphanExec, removeSelfFixWorktree, prepareSelfFixWorktree, listChangedFiles, commitSelfFix } from './lark-self-fix-worktree.mjs'
import { touchesMailRelay, SELF_FIX_STATUS_LABELS, sayAppliedInThread, requestThreadOf, NOT_DONE_REASON, sayNotDoneInThread, buildSelfFixReport } from './lark-self-fix-report.mjs'
// 拆到 lib/lark-self-fix-report.mjs 的（体量预算），原名在这里再导出，调用方不用改。
export { MAIL_RELAY_PACKAGE, touchesMailRelay, SELF_FIX_STATUS_LABELS, sayAppliedInThread, requestThreadOf, sayNotDoneInThread, buildSelfFixReport } from './lark-self-fix-report.mjs'
// 拆到 lib/lark-self-fix-worktree.mjs 的（体量预算），原名在这里再导出，调用方不用改。
export { listProcesses, killOrphanExec, removeSelfFixWorktree, prepareSelfFixWorktree, listChangedFiles, commitSelfFix } from './lark-self-fix-worktree.mjs'

export { SELF_FIX_LESSONS_DOC, buildSelfFixPrompt, buildSelfRequestPrompt }

export const SELF_FIX_TIMEOUT_MS = 40 * 60_000
export { SELF_FIX_ALLOWED_DIRS, SELF_FIX_ALLOWED_TEXT }
// 被中断（worker 重启 / 崩溃）的工单最多再跑一次，避免一张会把 worker 搞崩的工单无限重来。
export const SELF_FIX_MAX_ATTEMPTS = 2
// AI 会话没响应（事件流 10 分钟没动静；执行器内部连着重试 3 次都这样才抛出来）：11-05 ~ 11-07 四张工单都死在这，都是模型接口那一阵不通。
// 隔 30 分钟自动再跑一次（等的时候 worker 照常领任务、别的工单照跑），第二次还这样才判 failed；别的执行器错误不重试。
export const SELF_FIX_IDLE_RETRY_GAP_MS = 30 * 60_000
// 断网 / 模型接口瞬时错误（执行器内部退避重试过还不行，error.transient）：不是这张单的问题，退回待执行、隔 30 分钟再跑，
// 最多 6 次（约 3 小时），不占「没响应」那一次。11-20 sf-20261120-req4d033155：本机断网 ENOTFOUND，跑了 25 分钟直接判 failed、没人知道。
export const SELF_FIX_TRANSIENT_RETRIES = 6
// 私信 / 回原话题没发出去（断网时 lark-cli 3 次重试几秒内就放弃）：记进工单 undelivered，每 5 分钟补发一次，24 小时后不再补。
export const SELF_FIX_REDELIVER_GAP_MS = 5 * 60_000
export const SELF_FIX_REDELIVER_MAX_AGE_MS = 24 * 60 * 60_000
const FIXABLE_LAYERS = new Set(['harness', 'prompt'])

export const parseRootCauseLayer = (summary) =>
  String(summary || '').match(/^\s*\[(harness|prompt|env|model|external)\]/i)?.[1].toLowerCase() || null

// 提示词在 lib/lark-self-fix-prompts.mjs（体量预算，11-20 拆出）

// 发布到 Mac mini 没成：不回群（aven 11-09「没成功就成功了再回群」），只私信；worker 每 10 分钟自动重试，最多 3 次，成了再回原话题。
export const PUBLISH_RETRY_GAP_MS = 10 * 60_000
export const PUBLISH_MAX_ATTEMPTS = 3

// 上线后发布审批邮件转发包到 Mac mini（scripts/mail-relay-publish.sh：测试 → 自检 → 替换重启 → 验活，失败自动回滚）。可注入。
const PUBLISH_TIMEOUT_MS = 8 * 60_000
export const defaultPublishMailRelay = ({ root, timeoutMs = PUBLISH_TIMEOUT_MS }) =>
  new Promise((resolvePublish) => {
    // 发布脚本里的全量测试本身就不卡时间预算（scripts/mail-relay-publish.sh），这里不用再传。
    // 自成进程组、超时整组停（lib/lark-process-group）：发布脚本里跑全量测试，只停 bash 时测试进程成孤儿
    const child = spawn('bash', [join(root, 'scripts', 'mail-relay-publish.sh')], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    trackGroup(child)
    let output = ''
    const collect = (chunk) => {
      output = `${output}${chunk}`.slice(-4000)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const timer = setTimeout(() => stopGroup(child), timeoutMs)
    const finish = (code) => {
      clearTimeout(timer)
      const lines = output.split('\n').map((line) => line.trim()).filter(Boolean)
      const last = lines.filter((line) => /^[▶✔✖]/.test(line)).pop() || lines.pop() || '没有输出'
      resolvePublish({ ok: code === 0, summary: last.slice(0, 300) })
    }
    child.on('error', (error) => {
      output += String(error)
      finish(-1)
    })
    child.on('close', finish)
  })

// ── 验收 ─────────────────────────────────────────────────

// 单测 / 变异验收在 lib/lark-self-fix-verify.mjs（体量预算，12-06 拆出），这里转出给老调用方。
export { defaultRunMutate, defaultRunTests, mutateCommitNote, outsideAllowedDirs, runCommand, verifySelfFix }

// ── 执行器 ───────────────────────────────────────────────

/**
 * 有状态的驱动：worker 主循环每轮（领完任务后）调 maybeStart({ inFlight, draining, shuttingDown })；
 * busy() 为真时 worker 只领轻活（lark-claim-policy 的 light 档）；排空重启的在飞数要加 inFlightCount()。exec / runTests / runMutate / notify 可注入。
 */
export const createSelfFixRunner = ({
  dir = selfFixDir,
  root = larkBotRoot,
  localConfig = {},
  enabled = true,
  exec = execAiExecutor,
  runTests = defaultRunTests,
  runMutate = defaultRunMutate,
  notify = async () => {},
  log = console.log,
  now = Date.now,
  signal = null,
  timeoutMs = SELF_FIX_TIMEOUT_MS,
  killOrphan = killOrphanExec,
  // 负责人私信「上线 / 丢弃 <id>」由 gateway 落请求，这里执行（lib/lark-self-fix-directive.mjs）；apply / discard 在 lark-self-fix-cli，
  // 由 lark-worker 注入（避免 run ↔ cli 循环引用）。replyInThread：回原话题（没改成 / 上线后），缺省走出口 sendChatNote。
  apply = null,
  discard = null,
  replyInThread = sendChatNote,
  publishMailRelay = defaultPublishMailRelay,
  // 纠错修复单的知识提议搬进运行态（lib/lark-self-fix-correction），测试注入临时目录。
  applyKnowledge = applyKnowledgeProposal,
  // 纠错修复单的人员角色提议记进人员名录（同上，测试注入）。
  applyPeople = applyPeopleProposal,
}) => {
  let current = null

  const sayInThread = async (ticket, text, key) => {
    const chat = requestThreadOf(ticket)
    if (!chat) return
    const sent = await Promise.resolve(replyInThread({ config: localConfig, chat, phase: 'self_fix_thread', text, idempotencyKey: key.slice(0, 50) }))
      .catch((error) => ({ ok: false, reason: short(error, 120) }))
    noteDelivery(ticket.id, 'thread', sent, { text, key })
  }

  // 发没发出去记进工单：没发出去（不是被出口闸拦下）记 undelivered[slot]，发出去了清掉；retryUndelivered 按它补发。
  const noteDelivery = (id, slot, sent, payload = {}) => {
    const failed = sent && sent.ok === false && !sent.gated
    const ticket = readTicket({ dir, id })
    if (!ticket) return
    const pending = { ...(ticket.undelivered || {}) }
    if (failed) {
      log(`[lark-worker] 自修工单 ${id}：${slot === 'thread' ? '回原话题' : '私信'}没发出去（${short(sent.reason || '发送失败', 120)}），稍后补发`)
      pending[slot] = { ...payload, since: pending[slot]?.since || new Date(now()).toISOString(), lastAt: new Date(now()).toISOString() }
    } else if (pending[slot]) delete pending[slot]
    else return
    updateTicket({ dir, id, patch: { undelivered: Object.keys(pending).length ? pending : null }, now: now() })
  }
  const report = async (ticket, key) => {
    const sent = await notify(buildSelfFixReport(ticket), { idempotencyKey: key })
      .catch((error) => ({ ok: false, reason: short(error, 120) }))
    noteDelivery(ticket.id, 'report', sent, { key })
  }

  const settle = async (id, patch, note = '') => {
    // 跑的时候又补了要求（lib/lark-self-fix openSelfRequest，aven 11-26）：这轮结果不交，按全部要求重跑
    const rerun = addendumRerunPatch(readTicket({ dir, id }), patch)
    if (rerun) return updateTicket({ dir, id, patch: rerun, note: SELF_REQUEST_ADDENDUM_NOTE, now: now() })
    const ticket = updateTicket({ dir, id, patch, note: note || patch.reason || '', now: now() })
    log(`[lark-worker] 自修工单 ${id}：${SELF_FIX_STATUS_LABELS[patch.status]}${patch.reason ? `（${patch.reason}）` : ''}`)
    await report(ticket, `self-fix-${id}-${patch.status}`)
    if (ticket.kind === 'request' && NOT_DONE_REASON[ticket.status]) await sayInThread(ticket, sayNotDoneInThread(ticket), `sf-${ticket.status}-${id}`)
    return ticket
  }

  // 被中断的：退回 pending 下次空闲再跑；中断满上限就作废，不再重来。
  const interrupted = (ticket, attempts, note) => {
    if (attempts < SELF_FIX_MAX_ATTEMPTS) {
      updateTicket({ dir, id: ticket.id, patch: { status: 'pending' }, note, now: now() })
      log(`[lark-worker] 自修工单 ${ticket.id}：${note}，退回待执行`)
      return null
    }
    return settle(ticket.id, { status: 'failed', reason: `${note}，已中断 ${attempts} 次，不再重跑` })
  }

  // AI 会话没响应：第一次退回 pending、到点再跑（不私信）；已经重试过一次还这样才 failed。
  const unresponsive = (ticket, error) => {
    if (ticket.idleRetries) return settle(ticket.id, { status: 'failed', reason: `执行器出错：${short(error)}（已自动重试 1 次，仍没响应）` })
    const note = `AI 会话没响应（${short(error, 80)}），${SELF_FIX_IDLE_RETRY_GAP_MS / 60_000} 分钟后自动重试一次`
    updateTicket({ dir, id: ticket.id, patch: { status: 'pending', idleRetries: 1, retryAfter: new Date(now() + SELF_FIX_IDLE_RETRY_GAP_MS).toISOString() }, note, now: now() })
    log(`[lark-worker] 自修工单 ${ticket.id}：${note}`)
    return null
  }

  // 断网 / 接口瞬时错误：退回待执行、到点再跑，满 SELF_FIX_TRANSIENT_RETRIES 次才 failed。
  const transientRetry = (ticket, error) => {
    const retries = (ticket.transientRetries || 0) + 1
    if (retries > SELF_FIX_TRANSIENT_RETRIES) return settle(ticket.id, { status: 'failed', reason: `执行器出错：${short(error)}（断网 / 接口瞬时错误，已自动重试 ${SELF_FIX_TRANSIENT_RETRIES} 次）` })
    const note = `断网或模型接口瞬时错误（${short(error, 80)}），${SELF_FIX_IDLE_RETRY_GAP_MS / 60_000} 分钟后自动重跑（第 ${retries}/${SELF_FIX_TRANSIENT_RETRIES} 次）`
    updateTicket({ dir, id: ticket.id, patch: { status: 'pending', transientRetries: retries, retryAfter: new Date(now() + SELF_FIX_IDLE_RETRY_GAP_MS).toISOString() }, note, now: now() })
    log(`[lark-worker] 自修工单 ${ticket.id}：${note}`)
    return null
  }

  const runTicket = async (ticket) => {
    const { id, branch } = ticket
    // 纠错修复单由 gateway 开（不能起 git 子进程），开跑时取运行分支当时的 HEAD 当基线。
    const baseHead = ticket.baseHead || git(root, ['rev-parse', 'HEAD']).stdout.trim()
    if (!baseHead) return settle(id, { status: 'failed', reason: `取不到 ${root} 的 HEAD` })
    ticket = { ...ticket, baseHead }
    const path = selfFixWorktreePath({ root, id })
    const attempts = (ticket.attempts || 0) + 1
    updateTicket({ dir, id, patch: { status: 'running', attempts, worktreePath: path, baseHead }, note: `第 ${attempts} 次执行`, now: now() })
    log(`[lark-worker] 自修工单 ${id} 开始执行（${ticket.fingerprint?.label}），跑完前不领新任务`)
    const cleanup = () => removeSelfFixWorktree({ root, path, branch })
    let run
    try {
      prepareSelfFixWorktree({ root, path, branch, base: baseHead })
      run = await exec({
        // 执行器进程组记进工单：worker 被 SIGKILL 后 recover 靠它杀孤儿。
        onSpawn: ({ pid }) => pid && updateTicket({ dir, id, patch: { execPid: pid }, now: now() }),
        executor: 'claude',
        promptText: ticket.kind === 'request' ? buildSelfRequestPrompt({ ...ticket, worktreePath: path })
          : ticket.kind === 'correction' ? buildCorrectionPrompt({ ...ticket, worktreePath: path })
            : buildSelfFixPrompt({ ...ticket, worktreePath: path }, { root }),
        cwd: path,
        localConfig,
        resultKind: 'task',
        auditLogPath: join(dir, `${id}.log`),
        signal,
        timeoutMs,
      })
    } catch (error) {
      cleanup()
      // 起不来 AI（claude 不在 PATH / 没有执行权限）：重跑同样起不来，直接 failed；即便恰好赶上退出也不退回待执行（10-24 沙箱试跑）。
      if (isSpawnFailure(error)) return settle(id, { status: 'failed', reason: `起不来 AI 执行器（${short(error)}），不重试：先装好 / 修好 claude（PATH、执行权限）` })
      if (signal?.aborted) return interrupted(ticket, attempts, 'worker 退出，执行被中断')
      if (isExecIdleTimeout(error)) return unresponsive(ticket, error)
      if (error?.transient) return transientRetry(ticket, error)
      return settle(id, { status: 'failed', reason: `执行器出错：${short(error)}` })
    }
    const result = run?.result || {}
    // 需求型 / 纠错工单不查根因层：当 harness（bot 自己的代码）验收。
    const isRequest = ticket.kind === 'request' || ticket.kind === 'correction'
    const layer = isRequest ? 'harness' : parseRootCauseLayer(result.summary)
    const ai = { status: result.status || null, summary: String(result.summary || '').slice(0, 1000), blockers: result.blockers || [], checks: (result.checks || []).slice(0, 10) }
    // 纠错单补的事实：AI 做完才搬进运行态固定知识（下一单起生效，不等代码验收；现场删之前搬）。
    const knowledgeAdded = ticket.kind === 'correction' && isDone(result.status) ? applyKnowledge({ worktreePath: path, ticketId: id, now: now() }) : 0
    const people = ticket.kind === 'correction' && isDone(result.status) ? applyPeople({ worktreePath: path, ticketId: id, config: localConfig, now: now() }) : null
    const extra = { ...(knowledgeAdded ? { knowledgeAdded } : {}), ...(people?.learned?.length ? { peopleLearned: people.learned } : {}), ...(people?.skipped?.length ? { peopleSkipped: people.skipped } : {}) }
    // 没搬的提议（AI 没做完）也删掉：不算代码改动，也不留在现场
    if (ticket.kind === 'correction') for (const file of [KNOWLEDGE_PROPOSAL_PATH, PEOPLE_PROPOSAL_PATH]) rmSync(join(path, file), { force: true })
    const changedFiles = listChangedFiles({ cwd: path, base: baseHead })
    if (!changedFiles.length) {
      cleanup()
      const reason = knowledgeAdded || people?.learned?.length ? `只补了${knowledgeAdded ? '固定知识' : '人员名录'}，没改代码（AI ${result.status}）` : isRequest ? `AI ${result.status || '无状态'}，没改代码` : FIXABLE_LAYERS.has(layer) ? `定为 ${layer} 层但没改代码` : `根因层 ${layer || '未标'}，不改代码`
      return settle(id, { status: 'reported', layer, ai, reason, ...extra })
    }
    let reject = null
    if (!FIXABLE_LAYERS.has(layer)) reject = layer ? `根因层 ${layer} 只报不改，却改了文件` : 'summary 开头没标根因层，不认改动'
    else if (!isDone(result.status)) reject = `AI 自报 ${result.status || '无状态'}（没做完）却改了文件`
    if (reject) {
      cleanup()
      return settle(id, { status: 'rejected', layer, ai, changedFiles, reason: reject })
    }
    const verdict = await verifySelfFix({ cwd: path, base: baseHead, changedFiles, runTests, runMutate, signal })
    if (signal?.aborted) {
      cleanup()
      return interrupted(ticket, attempts, 'worker 退出，验收被中断')
    }
    const { tests = null, mutate = null } = verdict
    if (!verdict.ok) {
      cleanup()
      return settle(id, { status: 'rejected', layer, ai, changedFiles, verdict: { stage: verdict.stage, tests, mutate }, reason: verdict.reason })
    }
    const commit = commitSelfFix({ cwd: path, id, summary: ai.summary, mutate })
    if (!commit.ok) {
      cleanup()
      return settle(id, { status: 'rejected', layer, ai, changedFiles, verdict: { stage: 'commit', tests, mutate }, reason: `本地提交失败：${commit.error}`, ...extra })
    }
    const ready = { status: 'ready', layer, ai, changedFiles, verdict: { stage: 'done', tests, mutate }, commit: commit.sha, ...extra }
    // 纠错修复单验收过了直接合进运行分支（aven 11-05「错一个修一个，然后排空重启」）；合不进（运行目录有未提交改动 / 冲突）就留 ready 等「上线 <id>」。
    const auto = (ticket.kind === 'correction' && autoApplyCorrections(localConfig)) || (ticket.kind === 'request' && autoApplyRequests(localConfig))
    if (auto && apply) return autoApply(updateTicket({ dir, id, patch: ready, note: '验收通过，自动合进运行分支', now: now() }))
    return settle(id, ready)
  }

  // 自动合进运行分支（验收刚过 / 隔几分钟重试）。合不进不私信、不问他（aven 12-07），按 lib/lark-self-fix-autoapply 定：再等 / 按最新代码重做 / 停止重试才私信一次。
  const autoApply = async (ticket) => {
    const { id } = ticket
    const outcome = apply({ dir, root, id, now: now() })
    const label = ticket.kind === 'request' ? '需求' : '纠错修复'
    if (outcome.ok) {
      const final = readTicket({ dir, id })
      log(`[lark-worker] 自修工单 ${id}：${label}已自动合进运行分支，等排空重启上线`)
      await report(final, `self-fix-${id}-${final.status}`)
      await afterApplied(final)
      return final
    }
    const next = afterAutoApplyFailed({ ticket, outcome, now: now() })
    const final = updateTicket({ dir, id, patch: next.patch, note: next.note, now: now() })
    log(`[lark-worker] 自修工单 ${id}：${label}验收通过但自动合并没成（${outcome.message.split('\n')[0]}）→ ${next.note}`)
    if (next.action === 'give_up') await report(final, `self-fix-${id}-autoapply-giveup`)
    return final
  }
  let autoApplying = false
  const retryAutoApplies = async () => {
    if (autoApplying || !apply) return 0
    autoApplying = true
    let done = 0
    try {
      for (const ticket of listTickets({ dir })) {
        if (current?.id === ticket.id || !autoApplyDue({ ticket, now: now() })) continue
        done += 1
        await autoApply(ticket)
      }
    } finally {
      autoApplying = false
    }
    return done
  }

  // 上个进程跑到一半的（崩溃 / 被 restart）：删现场，退回 pending 或作废。
  const recover = () => {
    for (const ticket of listTickets({ dir })) {
      if (ticket.status !== 'running') continue
      const path = selfFixWorktreePath({ root, id: ticket.id })
      if (killOrphan({ pid: ticket.execPid, worktreePath: path })) log(`[lark-worker] 自修工单 ${ticket.id}：杀掉上次遗留的执行器进程组 ${ticket.execPid}`)
      removeSelfFixWorktree({ root, path, branch: ticket.branch })
      void interrupted(ticket, ticket.attempts || 0, '上次执行时 worker 重启')
    }
  }

  // 合进运行分支之后：改到审批邮件转发包的发布到 Mac mini；需求型的回原话题（发布没成先不回，retryPublishes 重试成了再回）
  const afterApplied = async (ticket) => {
    const published = touchesMailRelay(ticket?.changedFiles) ? await publishTicket(ticket, 1) : null
    if (ticket?.request?.replyTarget?.messageId && (!published || published.ok)) await sayInThread(ticket, sayAppliedInThread(ticket), `sf-applied-${ticket.id}`)
  }

  // 负责人的上线 / 丢弃请求：每轮都看（不等空闲：合并是几秒的 git 动作）；正在跑的那张不动，等它跑完。
  let handling = false
  // 正在发布到 Mac mini：算在飞，排空重启等它发完（合进运行分支会触发排空重启，发到一半被杀线上就不确定了）。
  let publishing = null
  // 发布一次并记进工单；私信：成了说一声；没成第一次 / 最后一次说（中间的重试不吵）。
  const publishTicket = async (ticket, attempt) => {
    publishing = ticket.id
    log(`[lark-worker] 自修工单 ${ticket.id}：改到审批邮件转发包，发布到 Mac mini（第 ${attempt} 次）`)
    const result = await publishMailRelay({ root }).catch((error) => ({ ok: false, summary: short(error, 200) }))
    publishing = null
    const published = { ok: result.ok, summary: result.summary, attempts: attempt, lastAt: new Date(now()).toISOString() }
    updateTicket({ dir, id: ticket.id, patch: { published }, note: result.ok ? '已发布到 Mac mini' : `发布到 Mac mini 没成（第 ${attempt} 次）`, now: now() })
    const last = attempt >= PUBLISH_MAX_ATTEMPTS
    const text = result.ok
      ? `${ticket.id} 已发布到 Mac mini：${result.summary}`
      : attempt === 1 && !last
        ? `${ticket.id} 合进运行分支了，但发布到 Mac mini 没成：${result.summary}\n每 10 分钟自动重试（共 ${PUBLISH_MAX_ATTEMPTS} 次），成了再回原话题；也可以手动：bash scripts/mail-relay-publish.sh`
        : last
          ? `${ticket.id} 发布到 Mac mini ${PUBLISH_MAX_ATTEMPTS} 次都没成：${result.summary}\n不再自动重试，手动：bash scripts/mail-relay-publish.sh（原话题还没回）`
          : null
    if (text) {
      await notify(text, { idempotencyKey: `self-fix-${ticket.id}-publish-${result.ok ? 'ok' : `no${attempt}`}` })
        .catch((error) => log(`[lark-worker] 自修工单 ${ticket.id}：私信失败（忽略）：${short(error, 120)}`))
    }
    return published
  }
  // 上线了但发布没成的工单：隔 10 分钟重试，最多 3 次；成了回原话题。
  let retrying = false
  const retryPublishes = async () => {
    if (retrying || publishing) return 0
    retrying = true
    let done = 0
    try {
      for (const ticket of listTickets({ dir })) {
        const published = ticket.published
        if (ticket.status !== 'applied' || !published || published.ok || (published.attempts || 1) >= PUBLISH_MAX_ATTEMPTS) continue
        if (now() - Date.parse(published.lastAt || 0) < PUBLISH_RETRY_GAP_MS) continue
        const result = await publishTicket(ticket, (published.attempts || 1) + 1)
        done += 1
        if (result.ok) await sayInThread(ticket, sayAppliedInThread(ticket), `sf-applied-${ticket.id}`)
      }
    } finally {
      retrying = false
    }
    return done
  }
  // 没发出去的私信 / 回原话题：隔 5 分钟补发（同一个幂等键，发过的出口闸会拦），24 小时后放弃。
  let redelivering = false
  const retryUndelivered = async () => {
    if (redelivering) return 0
    redelivering = true
    let done = 0
    try {
      for (const ticket of listTickets({ dir })) {
        for (const [slot, item] of Object.entries(ticket.undelivered || {})) {
          if (now() - Date.parse(item.lastAt || 0) < SELF_FIX_REDELIVER_GAP_MS) continue
          if (now() - Date.parse(item.since || 0) > SELF_FIX_REDELIVER_MAX_AGE_MS) {
            log(`[lark-worker] 自修工单 ${ticket.id}：${slot} 补发超过 24 小时仍没发出去，放弃`)
            noteDelivery(ticket.id, slot, { ok: true })
            continue
          }
          done += 1
          if (slot === 'report') await report(ticket, item.key)
          else if (slot === 'thread' && item.text) await sayInThread(ticket, item.text, item.key)
        }
      }
    } finally {
      redelivering = false
    }
    return done
  }
  const handleRequests = async () => {
    if (handling || !apply || !discard) return 0
    handling = true
    let done = 0
    try {
      for (const request of listSelfFixRequests({ dir })) {
        if (current?.id === request.id) continue
        clearSelfFixRequest({ dir, id: request.id })
        const ticket = readTicket({ dir, id: request.id })
        const outcome = (request.action === 'apply' ? apply : discard)({ dir, root, id: request.id, now: now() })
        done += 1
        log(`[lark-worker] 自修工单 ${request.id}：负责人${request.action === 'apply' ? '上线' : '丢弃'} → ${outcome.ok ? 'ok' : outcome.message.split('\n')[0]}`)
        await notify(outcome.message, { idempotencyKey: `self-fix-${request.id}-${request.action}-${outcome.ok ? 'ok' : 'no'}` })
          .catch((error) => log(`[lark-worker] 自修工单 ${request.id}：私信失败（忽略）：${short(error, 120)}`))
        if (outcome.ok && request.action === 'apply') await afterApplied(ticket)
      }
    } finally {
      handling = false
    }
    return done
  }

  const maybeStart = ({ inFlight = 0, draining = false, shuttingDown = false } = {}) => {
    if (!shuttingDown) void handleRequests().catch((error) => log(`[lark-worker] 处理上线 / 丢弃请求出错（忽略）：${short(error, 200)}`))
    if (!shuttingDown) void retryUndelivered().catch((error) => log(`[lark-worker] 补发自修工单消息出错（忽略）：${short(error, 200)}`))
    if (!shuttingDown && !handling) void retryAutoApplies().catch((error) => log(`[lark-worker] 自修工单自动合并重试出错（忽略）：${short(error, 200)}`))
    if (!shuttingDown && !handling) void retryPublishes().catch((error) => log(`[lark-worker] 重试发布出错（忽略）：${short(error, 200)}`))
    if (!enabled || current || inFlight > 0 || draining || shuttingDown || signal?.aborted) return null
    // 没响应后等重试的（retryAfter 没到）先不跑，轮到后面的
    const next = listTickets({ dir }).find((ticket) => ticket.status === 'pending' && !(Date.parse(ticket.retryAfter || '') > now()))
    if (!next) return null
    const promise = runTicket(next)
      .catch((error) => log(`[lark-worker] 自修工单 ${next.id} 未捕获异常（忽略）：${short(error, 400)}`))
      .finally(() => {
        current = null
      })
    current = { id: next.id, since: new Date(now()).toISOString(), promise }
    return next.id
  }

  if (enabled) recover()
  return {
    maybeStart,
    busy: () => Boolean(current),
    inFlightCount: () => (current ? 1 : 0) + (publishing ? 1 : 0),
    // 心跳里的自修状态（status / doctor 显示「自修中 <id>」）；没在跑为 null。
    status: () => (current ? { id: current.id, since: current.since } : null),
    current: () => current?.promise || null,
    runTicket,
    handleRequests,
    retryPublishes,
    retryUndelivered,
    retryAutoApplies,
  }
}
