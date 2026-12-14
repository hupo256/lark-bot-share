/**
 * worker 的前置分类阶段（从 lib/lark-task-runner 拆出，体量预算；11-21 快准省第 4 步加前台开关）：只读、只出一份分类结果交网关
 *（resolveIntake 原子决定 queued / ignored / intake_failed），本次领取绝不继续准备 worktree 或执行代码；actionable 的下一轮作为正式任务重新领取。
 *
 * 开着「新方法」的先走会话（负责人私信 classifyBySession、群里和分身 classifyByGroupSession），其余只有前台一条路（11-24 切正式；旧分类器和 frontDesk.mode=off 退路 12-09 删，判断标准收口第 4 步）：一趟读懂 + 写好回话 + 写工作单，
 * 审计另记这一趟的耗时 / 花费 / 调用次数，前台记录记一行（lib/lark-front-desk frontRecordOf）。
 * deps 是 task-runner 的依赖表（runFrontDesk / recordFront / updateTaskAudit，单测注入假件）。
 */

import { intakeFailureKindOf, modelLineOf } from './lark-ai-outage.mjs'
import { groupScopeOf, takesGroupSession, takesPrincipalSession } from './lark-principal-session-mode.mjs'
import { classificationOfSession } from './lark-principal-session-land.mjs'
import { isShutdownAbort } from './lark-task-runner-support.mjs'
import { probeDocProject } from './lark-intake-doc-project.mjs'

// 记审计（classifying_intent → intent_classified）。
const classifyAtFrontDesk = async ({ task, localConfig, auditContext, signal, deps }) => {
  deps.updateTaskAudit(auditContext, { status: 'classifying_intent' })
  const startedAt = new Date().toISOString()
  try {
    const run = await deps.runFrontDesk({ task, localConfig, signal })
    deps.updateTaskAudit(auditContext, { status: 'intent_classified', intake: run.classification, frontDesk: { ms: run.ms, usd: run.usd, calls: run.calls, usage: run.usage } })
    deps.recordFront?.({ task, result: run, startedAt, localConfig })
    return run.classification
  } catch (error) {
    deps.recordFront?.({ task, error, startedAt, localConfig })
    throw error
  }
}

// 负责人私信先交给他的会话（lib/lark-principal-session，aven 12-10 试运行，开关 principalSession.enabled）：它听懂、查证、把能办的办完，
// 结果译成同形的分类结果走同一个落地口（lib/lark-principal-session-land）。返回 null = 会话办不了 / 没跑成，这条照旧走前台；
// 已经有动作做成的由会话那边改成照实回话、不会返回 null（退回重做会重复发）。
const classifyBySession = async ({ task, localConfig, auditContext, signal, deps }) => {
  if (!takesPrincipalSession({ task, localConfig })) return null
  deps.updateTaskAudit(auditContext, { status: 'principal_session' })
  const startedAt = new Date().toISOString()
  let run = null
  try {
    run = await deps.runPrincipalSession({ task, localConfig, signal, auditLogPath: auditContext?.logPath })
  } catch (error) {
    if (isShutdownAbort(signal)) throw error
    run = { outcome: { act: 'legacy', failed: true, reason: String(error?.message || error).slice(0, 300) } }
  }
  const classification = classificationOfSession(run)
  deps.updateTaskAudit(auditContext, { principalSession: { ...run, startedAt, fellBack: !classification }, ...(classification ? { status: 'intent_classified', intake: classification } : {}) })
  deps.recordSession?.({ task, run, fellBack: !classification })
  console.log(`[lark-worker] ${task.id} 私信会话${run.resumed ? '（续）' : ''}：${run.outcome?.act}${classification ? '' : `，退回前台（${run.outcome?.reason || '没写原因'}）`}`)
  return classification
}

// 群里 @bot / 回复 bot、分身代接的（lib/lark-group-session，开关分 group / twin 两个）：会话交的就是前台那份分类结果；没跑成返回 null，照旧走前台。
// 前台记录照记一行（via=session）：出了乌龙要拿原始输入转回归题（lib/lark-fixture-candidates）。
const classifyByGroupSession = async ({ task, localConfig, auditContext, signal, deps }) => {
  if (!takesGroupSession({ task, localConfig })) return null
  deps.updateTaskAudit(auditContext, { status: 'group_session' })
  const startedAt = new Date().toISOString()
  let run = null
  try {
    run = await deps.runGroupSession({ task, localConfig, signal, auditLogPath: auditContext?.logPath })
  } catch (error) {
    if (isShutdownAbort(signal)) throw error
    run = { classification: null, scope: groupScopeOf(task), outcome: { act: 'legacy', failed: true, reason: String(error?.message || error).slice(0, 300) } }
  }
  const { classification, ...rest } = run
  deps.updateTaskAudit(auditContext, { principalSession: { ...rest, startedAt, fellBack: !classification }, ...(classification ? { status: 'intent_classified', intake: classification } : {}) })
  deps.recordSession?.({ task, run: rest, fellBack: !classification })
  if (classification) deps.recordFront?.({ task, result: { classification, ms: run.ms, usd: run.usd, calls: 1, turns: run.turns, usage: [], via: 'session' }, startedAt, localConfig })
  console.log(`[lark-worker] ${task.id} ${run.scope === 'twin' ? '分身' : '群里'}会话${run.resumed ? '（续）' : ''}：${run.outcome?.act}${classification ? '' : `，退回前台（${run.outcome?.reason || '没写原因'}）`}`)
  return classification
}

export const runIntakeStage = async ({ task, workerConfig, auditContext, signal, resolveIntake, deps }) => {
  const localConfig = workerConfig.localConfig || {}
  const started = Date.now()
  let classified = null
  // 和分类并行读本条 / 被引用消息链的文档（lib/lark-intake-doc-project）：文档定出唯一需求号就随分类结果交网关——入口没定出需求号的拿它补（11-30 PR-02875），
  // 另记在 task.docProject，「走不走 PTC」按它判（lib/lark-work-context isPtcTask，aven 11-30）。
  const docProbe = (deps.probeDocProject || probeDocProject)({ task }).catch(() => null)
  try {
    let classification = await classifyBySession({ task, localConfig, auditContext, signal, deps }) || await classifyByGroupSession({ task, localConfig, auditContext, signal, deps })
    if (!classification) {
      console.log(`[lark-worker] classifying task-mention ${task.id} via front-desk`)
      classification = await classifyAtFrontDesk({ task, localConfig, auditContext, signal, deps })
    }
    classified = { classification, ms: Date.now() - started }
    const docProject = (await docProbe)?.project || null
    if (docProject) console.log(`[lark-worker] ${task.id} 被引用文档定出需求号 ${docProject}${task.project ? `（入口定的是 ${task.project}）` : '，入口没定出，随分类结果补上'}`)
    const outcome = await resolveIntake(task.id, { epoch: task.epoch, classification, ...(docProject ? { docProject } : {}) })
    deps.updateTaskAudit(auditContext, {
      status: outcome.actionable ? 'queued_after_intake' : outcome?.retried ? 'intake_retry' : 'ignored', // intake_retry：含分类中并入补充后的重分类（R7）
      intake: classification,
      completedAt: new Date().toISOString(),
    })
  } catch (error) {
    if (!isShutdownAbort(signal)) {
      // 失败属于哪类在这里按错误对象认一次（lib/lark-ai-outage intakeFailureKindOf：掉线类 / 这条自己超时 / 其余），随回写交 Gateway：
      // 掉线的放回待分类、重试到恢复为止（aven 12-09 R5），超时的有限次（aven 12-01：机器忙时前台起不来），其余落 intake_failed。
      const message = error instanceof Error ? error.message : String(error)
      const kind = intakeFailureKindOf(error)
      const outcome = await resolveIntake(task.id, { epoch: task.epoch, error: message, ...(kind ? { failure: { kind, line: modelLineOf() } } : {}) })
      deps.updateTaskAudit(auditContext, { status: outcome?.retried ? 'intake_retry' : 'intake_failed', error: message, completedAt: new Date().toISOString() })
      const outage = outcome?.task?.intake?.outage
      if (outcome?.retried) console.warn(`[lark-worker] ⚠ ${task.id} 分类失败（${message.slice(0, 80)}），${kind && kind !== 'timeout' ? `模型线路掉线，第 ${outage?.attempts || '?'} 次等恢复` : `第 ${outcome.task?.intake?.retries} 次自动重试`}排在 ${outcome.task?.intake?.notBefore}`)
    }
  }
}
