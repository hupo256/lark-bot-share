/**
 * Lark Gateway 的 bug 表回写层：done 后把记录状态改为约定完成值、领取即置「修复中」、
 * 以及回写失败挂起后的定时重试。写失败仅告警不阻塞任务。
 */

import { sendPrincipalNote } from './lark-group-exit.mjs'
import { resolveCommandType, isReadOnlyCommand } from './lark-message.mjs'
import { fixRemarkEntry } from './lark-bug-remark-io.mjs'
import { writeBugRecord } from './lark-bug-record-io.mjs'
import { bugNoOf } from './lark-bug-handoff.mjs'
import { botHead, isQaReturnTask } from './lark-bug-remark.mjs'
import { BUGTABLE_FIELD_DEFAULTS, readOptionNames } from './lark-bugtable-parse.mjs'
import { frontPortOf, otherPortsOf } from './lark-bug-other-ports.mjs'
import { claimTransitionOf, keptIsOwnStatus } from './lark-bug-flow.mjs'
import { canTrigger } from './lark-grants.mjs'


// 写表统一走 lib/lark-bug-record-io writeBugRecord：
// 按流转表（lib/lark-bug-flow）改状态——表里已经被人改成别的（暂缓处理 / 验收通过…）就不盖；写完回读核对；快照记到任务上。

// done 后把记录状态改为约定完成值（待推版），备注追加「原因 + 怎么修」。回写失败发私信并返回 ok:false，
// 交由调用方置 done_pending_writeback 后定时重试，避免「群报完成 + 表格永卡待处理」。
// 表里状态已经被人改走（不在 待处理 / 修复中 / 验退）：状态不盖、备注照写，私信一句，算回写完成（重试也不会变）。
// 纯函数：改完提交时涉及端口 / 状态怎么写。别的端（BE / App…）在：执行器说别的端都没活了（pending=[]）→ 涉及端口只留前端、照常改待推版；
// 说还有（或没说，null）→ 状态不动，等部署核对时看别的端改没改完（lib/lark-bug-retest-mark）。
export const planFixedPorts = ({ entry, ports = [], pending = null, portField }) => {
  const others = otherPortsOf(ports)
  if (!others.length) return { entry, keepStatus: false }
  if (!Array.isArray(pending) || pending.length) return { entry, keepStatus: true }
  const front = frontPortOf(ports)
  const note = `${others.join('、')} 那边没有要改的，涉及端口改成 ${front}`
  return { entry: entry ? `${entry}；${note}` : note, keepStatus: false, patch: { [portField]: [front] } }
}

export const writeBackBugRecord = async ({ config, store = null, task, notify = sendPrincipalNote, run }) => {
  const bug = config.bugTable
  if (!bug?.appToken || !bug?.tableId || !task.recordId) return { ok: true } // 无表可写，视作无需回写
  const { type, source } = resolveCommandType(task)
  const readOnly = isReadOnlyCommand(type)
  // 推断来源（非显式前缀）的只读判定绝不写回完成值：万一把真 bug 误判成 status，
  // 写「已处理」会让记录离开待处理筛选、再无人复核（P0-1）。显式前缀才是权威口径。
  // 正常路径下 bug 表已是显式 only，此处是纵深防御，兜住任何 inferred 来源的意外回写。
  if (readOnly && source === 'inferred') {
    console.warn(`[lark-gateway] ${task.id} 只读判定来自自然语言推断（非显式前缀），跳过完成值回写，保留 bug 表原状态待人工复核`)
    return { ok: true }
  }
  const doneValue = readOnly ? (bug.readOnlyDoneValue || bug.doneValue) : bug.doneValue
  // doneValue 缺失就不写：文档 §5.3 明确「处理中」非合法枚举，写非法值只会让 lark-cli 报错
  if (!doneValue) {
    console.warn(`[lark-gateway] bug write-back skipped: config.bugTable.${readOnly ? 'readOnlyDoneValue/doneValue' : 'doneValue'} 未配置，不写非法值`)
    return { ok: true } // 配置缺失是人工要处理的另一回事，不该把任务永卡中间态
  }
  if (readOnly && !bug.readOnlyDoneValue) {
    console.warn(`[lark-gateway] status 查询未配置 readOnlyDoneValue，兼容回写 doneValue「${bug.doneValue}」；建议配置独立“已处理/无需推版”状态`)
  }
  // 改了代码的单：备注追加「原因 + 怎么修」（aven 11-23，学 livesite bugpoll）；回写重试会再进来，appendRemark 同段不重复。
  const entry = readOnly ? '' : fixRemarkEntry({ outcome: task.outcome || {}, qaReturn: isQaReturnTask(task) })
  // 涉及别的端的单（aven 11-25）：Web 改完状态先不动（不改待推版），等部署核对时看别的端改没改完再定（lib/lark-bug-retest-mark）。
  // 执行器读完局面说别的端没活了（otherPortsPending=[]：后端只答了口径、早改完了）：涉及端口改成只剩前端、照常改待推版（aven 12-01 BUG-8441
  // 涉及端口留着 BE，修完停在修复中、部署后也改不了已推版）。
  const portField = bug.portField || BUGTABLE_FIELD_DEFAULTS.portField
  const outcome = await writeBugRecord({
    config, recordId: task.recordId, transition: 'fixed', toValue: doneValue, task, blindStatus: true, run, logLabel: 'done', readFields: readOnly ? [] : [portField],
    plan: (values) => readOnly ? { entry } : planFixedPorts({ entry, ports: readOptionNames(values[portField]), pending: task.outcome?.otherPortsPending ?? null, portField }),
  })
  if (outcome.ok) {
    // 流转表没让改、但表里那个状态是我上一轮自己写的（快照 botStatus，lib/lark-bug-flow keptIsOwnStatus）：不是「有人改过」，不私信，只记日志
    //（review-workflows 12-01 ③：原来负责人重开已推版的单，回写报「有人改过，我没盖」，其实是 bot 自己）。
    if (outcome.kept && keptIsOwnStatus(task.bugRecordSnapshot)) {
      console.log(`[lark-gateway] ${bugNoOf(task)} 修完回写：${outcome.kept}（这个状态是我上一轮写的，没人改过），修复说明写进了备注`)
    } else if (outcome.kept) {
      await notify({ config, store, text: `${bugNoOf(task)} 改完提交了，但${outcome.kept}——有人改过，我没盖，修复说明写进了备注。要改状态的话手动改。`, taskId: task.id, kind: 'writeback-alert', idempotencyKey: `${task.recordId}-kept-e${task.epoch || 0}` }).catch(() => {})
    }
    return { ok: true }
  }

  // 告警只私信负责人、说人话，不往项目群发卡片（aven 11-02：消息不用卡片）。
  await notify({
    config,
    store,
    taskId: task.id,
    text: `⚠ bug 表记录 ${task.recordId} 改成「${doneValue}」没写上，我会自动重试；一直不行的话要手动改表。原因：${outcome.reason}`,
    kind: 'writeback-alert',
    idempotencyKey: `${task.recordId}-writeback-alert`,
  })
  return { ok: false, reason: outcome.reason }
}

// 领取即把 bug 记录置「修复中」（inProgressValue），让表格实时反映“正在处理”。
// best-effort：知会性状态，写失败仅告警日志、绝不阻塞任务或改任务态。
export const markBugRecordInProgress = async ({ config, task, run }) => {
  const bug = config.bugTable
  const readOnly = isReadOnlyCommand(resolveCommandType(task).type)
  const value = readOnly ? (bug?.queryingValue || bug?.inProgressValue) : bug?.inProgressValue
  if (!bug?.appToken || !bug?.tableId || !task.recordId || !value) return
  // 负责人让已修完（待推版 / 已推版）的单接着修：改回修复中、单回到前端手里（流转 principalReopen，lib/lark-bug-flow claimTransitionOf，aven 11-27 BUG-8482）。
  // 是不是他开的这一轮看 task.roundBy（重开时记的结构），能不能做问授权表（reopen_bug_record）；读到记录才知道当前状态，所以在 plan 里定。
  const canAct = !readOnly && Boolean(task.roundBy) && canTrigger({ action: 'reopen_bug_record', config, sender: task.roundBy.by || null, fromPrincipal: task.roundBy.fromPrincipal === true })
  const outcome = await writeBugRecord({
    config, recordId: task.recordId, transition: 'claim', toValue: value, task, blindStatus: true, run, logLabel: 'claim',
    plan: (_values, { current }) => ({ transition: claimTransitionOf({ task, current, bug, canAct }) }),
  })
  if (!outcome.ok) console.warn(`[lark-gateway] bug 置「${value}」失败（不阻塞任务）：${outcome.reason}`)
}

// 分诊判定「环境版本未包含修复、代码已符合预期」时回写 notIssueValue（如「不是问题」），备注写为什么不是问题（aven 11-23）。
// 非前端类（not_frontend）不写「不是问题」：那是真问题、只是不归前端，转给对应负责人（lib/lark-bug-handoff）。
// best-effort：写失败仅告警，不改任务态（群里的无需改动卡照发）。
export const markBugRecordNotIssue = async ({ config, task }) => {
  const bug = config.bugTable
  if (!bug?.appToken || !bug?.tableId || !task.recordId || !bug.notIssueValue) return
  const summary = String(task.outcome?.summary || '').trim()
  const entry = summary ? `${botHead(Date.now())}不是问题：${summary}` : ''
  const outcome = await writeBugRecord({ config, recordId: task.recordId, transition: 'notIssue', task, blindStatus: true, logLabel: 'not-issue', plan: () => ({ entry }) })
  if (!outcome.ok) console.warn(`[lark-gateway] bug 置「${bug.notIssueValue}」失败（不阻塞任务）：${outcome.reason}`)
}

// 回写重试上限：默认 12 次。定时器每 5min 跑一轮 ⇒ 约 1 小时。
// 上限存在的理由：回写失败往往是配置/权限/记录被删这类**重试永远不会成功**的原因，
// 无上限就变成永久后台请求，静默到没人知道。到上限就停手 + 升级告警，把问题交回给人。
const maxWritebackAttempts = Number(process.env.LARK_WRITEBACK_MAX_ATTEMPTS || 12)

/**
 * 回写重试一轮之后的状态判定（纯函数，可直测）。三种出口，**没有第四种**：
 * - 回写成功 → `done`（这才是完成态：群里说完成 ⇔ 表格也已完成）；
 * - 未到上限 → 继续停在 `done_pending_writeback`，下轮再试；
 * - 到上限 → 仍停在 `done_pending_writeback` 并置 `gaveUp`，等人改表格（理由见调用处注释）。
 * @param {{ ok: boolean, attempts?: number, max?: number }} input
 */
export const resolveWritebackOutcome = ({ ok, attempts = 0, max = maxWritebackAttempts }) => {
  if (ok) return { status: 'done', attempts: 0, gaveUp: false, retry: false }
  const next = attempts + 1
  return { status: 'done_pending_writeback', attempts: next, gaveUp: next >= max, retry: next < max }
}

// 回写失败挂起的 bug 任务（done_pending_writeback）：定时器重试回写，成功后才落地 done。
// 已放弃重试的（writebackGaveUp）不再参与，避免上限形同虚设。
export const retryPendingWriteback = async ({ config, store }) => {
  const pending = store.list().filter((task) => task.status === 'done_pending_writeback' && !task.writebackGaveUp)
  for (const task of pending) {
    const wb = await writeBackBugRecord({ config, store, task })
    const outcome = resolveWritebackOutcome({ ok: wb.ok, attempts: task.writebackAttempts })
    // 表格回写已恢复、但结果卡仍未送达时，不能提前进入可清理的 done；交给回执重试落最终态。
    task.status = wb.ok && task.pendingReceipt ? 'result_pending_receipt' : outcome.status
    task.writebackAttempts = outcome.attempts
    if (wb.ok) {
      store.upsert(task)
      console.log(`[lark-gateway] 回写重试成功，${task.id} 落地 done`)
      continue
    }
    if (outcome.retry) {
      store.upsert(task)
      continue
    }
    // 达上限：停止重试，但**状态停在 done_pending_writeback，不落 done**。
    // 曾经落 done：代码确实提交了，看着合理——代价是这条「群里说完成、bug 表还挂着待处理」的
    // 不一致当场消失（done 会被 prune 每小时清掉、/lark/health 计数里也不再点名），只剩一条
    // 没人回看的日志。停在中间态则相反：它不在任何终态清理列表里，health 会一直报，直到人改了表格
    // （人工改完可用 `lark-bot retry` / 重开走正常落地）。「已提交但表格没写上」本身就不是完成态。
    task.writebackGaveUp = true
    store.upsert(task)
    console.error(`[lark-gateway] ⚠ ${task.id} 回写重试 ${task.writebackAttempts} 次仍失败，停止重试并保持 done_pending_writeback，需人工改表格：${wb.reason}`)
    await sendPrincipalNote({
      config,
      store,
      taskId: task.id,
      text: [
        `⛔ bug 表记录 ${task.recordId} 的状态重试了 ${task.writebackAttempts} 次还是没写上，不再自动重试。`,
        '代码已经改完并提交，只是表里状态没改，麻烦手动改成完成；改之前 lark-bot status 会一直提示这条。',
        `原因：${wb.reason}`,
      ].join('\n'),
      kind: 'writeback-giveup',
      idempotencyKey: `${task.recordId}-wb-giveup`,
    })
  }
}
