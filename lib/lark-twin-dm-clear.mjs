/**
 * 分身代回的私聊单，单子结束就清正文（aven 11-28 定的「B」）。「A」是落盘前打码（lib/lark-ingest ingestTwinOutside → lib/lark-twin-dm redactDmText），
 * 这里管打过码之后还留在本机的那份：任务到了终态，把存下的私聊正文清掉，只留谁发的、什么时候、判成哪一类、怎么处理的。
 *
 * 范围：只管别人私聊负责人、分身替他接的单（去向表 isTwinDmTask）；群消息、他自己私信 bot 发起的单一律不动。
 * 什么时候清：终态且收口了（lib/lark-task-status isSettled：结论回执送达或放弃重试、不欠一轮重跑）——done / done_with_warnings / failed /
 * no_change_needed / superseded（结单、被合并、被取代）/ ignored / intake_failed / answered；回执卡在 result_pending_receipt 的按它真正的结论算（finalStatusOf）。
 * 只在一处做：clearSettledTwinDms。网关启动时、每小时（和清陈旧终态任务同一个定时器）各扫一遍，worker 回写状态后（结论已经送出去）再扫一遍，
 * 所以单子一结束就清、不等整点；已经在终态、正文还在的旧单由每小时那一遍补清。
 * 清什么：
 *   · 任务库：按白名单留结构字段（会话 / 发送人 / 时间 / 状态 / 分类的类别字段 / 结论的类别字段 / 回执…），text / summary / result 换成占位，
 *     其余自由文本（对话包、锚点、各轮历史、分类器的解读和理由、结论正文、引用的上一轮结论…）都不留；加 dmCleared / dmClearedAt；
 *   · 附件：这单下到本机的文件删掉（还被别的没清的单引用着的不删，比如并进了还在跑的单）；
 *   · 审计：runtime/lark-audits/<项目>/<id>-e<代>.json / .log / .context.jsonl 删掉（worker 喂给模型的整段提示和对话在里面）；
 *   · 前台记录 runtime/lark-front-shadow.jsonl 里这单的行：text 和回放输入 input 换成占位（读上下文统计 / 盲评只用其余字段）；
 *   · 回复义务记的原话前 80 字（noteAddressed）：义务查结、不再 open 之后换成占位——还 open 时 30 分钟巡检私信负责人要引用它。
 * 不清的：观察账（本来就只存结构）、分身旁观事件（只有模型写的 gist / 草稿 / 理由，落盘前已打码；24 小时对分要拿草稿比）、
 * 发件簿（我们发出去的话，去重 / 查「回过没有」要用）、网关 / worker 日志。
 * 清过的单不再续跑 / 重开 / 并入：store 的 retry / reopenClosed / resumeWithSupplement / requeueMergedFollowUp / retryReceipt、领取（claimable）
 * 和主题归并（lib/lark-task-merge mergeTaskObjects）都认 isDmCleared 拒掉——后来的话按新单走，上下文用他的身份现读。
 */
import { readdirSync, rmSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

import { isTwinDmTask } from './lark-outbound-routes.mjs'
import { larkAttachmentsRoot, larkAuditsRoot, larkFrontShadowPath } from './lark-paths.mjs'
import { clearAddressedText, obligationIdFor } from './lark-reply-obligation.mjs'
import { scrubJsonlRows } from './lark-retention.mjs'
import { finalStatusOf, isDmCleared, isSettled, isTerminal } from './lark-task-status.mjs'

export const DM_CLEARED_TEXT = '（私聊正文已清）'
// 清过的标记定义在 lib/lark-task-status（状态判断零依赖、不成环），这里照旧转出。
export { isDmCleared }
// 真正的结论落在终态（lib/lark-task-status isTerminal：上面列的八种）且收口了才清。
export const shouldClearDm = (task) => isTwinDmTask(task) && !isDmCleared(task) && isTerminal(finalStatusOf(task)) && isSettled(task)

// 留下的结构字段：谁 / 在哪 / 哪条、什么时候、判成哪一类、怎么处理的（含回执：之后回复那张卡还认得回这单，只是不能再续跑 / 重开）。
const KEEP_FIELDS = [
  'id', 'source', 'chatId', 'chatType', 'messageId', 'replyTarget', 'threadRootId', 'replyToDirect', 'operator', 'operatorName', 'project', 'projectTitle', 'chatName',
  'createdAt', 'messageCreatedAt', 'updatedAt', 'claimedAt', 'requeuedAt', 'roundStartedAt', 'reopenedAt', 'expiredAt', 'ackedAt', 'ingestTiming',
  'commandType', 'commandTypeSource', 'addressedToBot', 'fromPrincipal', 'onBehalf', 'twinOutside', 'twinLane', 'twinVenue', 'twinAction', 'twinWhy', 'twinVerdict', 'twinHeld', 'quotedOwnCard', 'quotedTaskId', 'contract', 'envTargets', 'suspected', 'recordOnly', 'selfAnswered', 'askBack', 'aiExecutor',
  'status', 'noChangeReason', 'closureReason', 'externalResolution', 'closureHistory', 'supersededBy', 'retestSuperseded', 'threadPredecessorId', 'relatedTaskId', 'continues',
  'mergedFrom', 'answerFor', 'linkedMessageIds', 'freshIds', 'lateSeen', 'mergedNotified', 'waits', 'waitsEpoch', 'ackedInGroup', 'ackReaction', 'ackPending',
  'parkedAt', 'parkedRemindedRound', 'waitRound', 'epoch', 'retryCount', 'requeueCount', 'resumeCount', 'rerunCount', 'receipts', 'lastDeliveredReceipt', 'deadLetterReason',
]
const KEEP_INTAKE = ['required', 'trigger', 'mentionedBot', 'mentionedOpenIds', 'lane', 'receivedAt', 'anchorTaskId', 'resolvedAt', 'retries', 'error']
// 分类结果只留类别字段；解读（reading）、摘要、理由、话题、拟的回话、查了什么这些自由文本不留。
const KEEP_CLASSIFICATION = ['decision', 'deliverable', 'confidence', 'control', 'expects', 'forMe', 'social', 'selfAnswer', 'botSelf', 'needs', 'env', 'emoji', 'voiced', 'continues', 'relatedTaskId']
const KEEP_OUTCOME = ['kind', 'noChangeReason', 'failureKind', 'taskState', 'rootCauseLayer', 'speak', 'contractConflict']
const PLACEHOLDER_FIELDS = ['text', 'summary', 'result']

const pick = (source, keys) => Object.fromEntries(keys.filter((key) => source?.[key] !== undefined).map((key) => [key, source[key]]))
const classificationOf = (cls) => (cls && typeof cls === 'object'
  ? { ...pick(cls, KEEP_CLASSIFICATION), ...(cls.command?.kind ? { command: { kind: cls.command.kind } } : {}) }
  : cls ?? null)

/** 清过之后的任务（新对象，不改入参）。纯函数：不看是不是代回私聊、在不在终态——那是 shouldClearDm 的事。 */
export const clearedDmTask = (task, { now = Date.now() } = {}) => {
  const out = pick(task, KEEP_FIELDS)
  for (const key of PLACEHOLDER_FIELDS) if (task[key] != null && task[key] !== '') out[key] = DM_CLEARED_TEXT
  if (task.intake) out.intake = { ...pick(task.intake, KEEP_INTAKE), ...('classification' in task.intake ? { classification: classificationOf(task.intake.classification) } : {}) }
  if (task.outcome && typeof task.outcome === 'object') out.outcome = pick(task.outcome, KEEP_OUTCOME)
  // 分身判断交过来的读法（gist / reason 是模型写的自由文本）不留，只留类别字段。
  if (task.twinVerdict && typeof task.twinVerdict === 'object') out.twinVerdict = pick(task.twinVerdict, ['category', 'action', 'handling'])
  // 回执放弃重试的：结论原文（pendingReceipt.result）也是正文的一部分；retryReceipt 认 dmCleared 不再重发。
  if (task.pendingReceipt) out.pendingReceipt = { ...task.pendingReceipt, ...(task.pendingReceipt.result != null ? { result: DM_CLEARED_TEXT } : {}) }
  out.attachments = []
  if (task.attachments?.length) out.attachmentCount = task.attachments.length
  out.dmCleared = true
  out.dmClearedAt = new Date(now).toISOString()
  return out
}

// 这单下到本机的附件文件（附件对象的 localPath）。
export const dmAttachmentPaths = (task) => (task?.attachments || []).map((item) => item?.localPath).filter((path) => typeof path === 'string' && path)

// 审计文件名（lib/lark-worker-audit：<id>-e<代>.json / .log，另有 .context.jsonl）。
const escapeRe = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export const isAuditFileOf = (name, taskId) => new RegExp(`^${escapeRe(String(taskId).replace(/[^\w.-]+/g, '_'))}-e\\d+\\.`).test(name)

const within = (root, path) => {
  const base = resolve(root)
  const full = resolve(path)
  return full !== base && full.startsWith(`${base}${sep}`)
}
const removeFile = (path) => {
  try {
    rmSync(path, { force: true })
    return true
  } catch {
    return false
  }
}
const subDirs = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
}
const removeAudits = ({ auditsRoot, ids }) => {
  let removed = 0
  for (const project of subDirs(auditsRoot)) {
    const dir = join(auditsRoot, project)
    let names = []
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) if (ids.some((id) => isAuditFileOf(name, id)) && removeFile(join(dir, name))) removed += 1
  }
  return removed
}

// 就地换成清过的样子：别处拿着同一个对象（在飞的回执重试等）之后再 upsert，也写不回正文。
const replaceInPlace = (task, next) => {
  for (const key of Object.keys(task)) if (!(key in next)) delete task[key]
  return Object.assign(task, next)
}

/**
 * 唯一入口：把收口了的代回私聊单清掉（任务库、附件、审计、前台记录），再把清过的单在回复义务里记的原话（已查结的）换成占位。
 * 幂等：清过的不再动；每个落盘处各自吞异常，不挡网关。返回 { cleared: [id], files, audits, frontRows, obligations }。
 */
export const clearSettledTwinDms = ({ store, now = Date.now(), attachmentsRoot = larkAttachmentsRoot, auditsRoot = larkAuditsRoot, frontShadowPath = larkFrontShadowPath, clearObligation = clearAddressedText } = {}) => {
  const out = { cleared: [], files: 0, audits: 0, frontRows: 0, obligations: 0 }
  const all = store.list()
  const due = all.filter(shouldClearDm)
  // 还被没清的单引用着的附件不删（并进了别的单、那单还在跑）。
  const inUse = new Set(all.filter((task) => !due.includes(task) && !isDmCleared(task)).flatMap(dmAttachmentPaths))
  for (const task of due) {
    const files = dmAttachmentPaths(task).filter((path) => !inUse.has(path) && within(attachmentsRoot, path))
    store.upsert(replaceInPlace(task, clearedDmTask(task, { now })))
    out.files += files.filter(removeFile).length
    out.cleared.push(task.id)
  }
  if (out.cleared.length) {
    out.audits = removeAudits({ auditsRoot, ids: out.cleared })
    try {
      out.frontRows = scrubJsonlRows({ path: frontShadowPath, ids: out.cleared, fields: ['text', 'input'], placeholder: DM_CLEARED_TEXT }).scrubbed
    } catch (error) {
      console.warn(`[lark-gateway] 前台记录清私聊正文失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
    }
  }
  // 义务里的原话：查结了才换（还 open 的下一轮再看）；换过或本来没有的在任务上记 dmObligationDone，之后不再读义务文件。
  for (const task of all) {
    if (!isDmCleared(task) || task.dmObligationDone || !isTwinDmTask(task)) continue
    try {
      const state = clearObligation({ chatId: task.chatId, id: obligationIdFor(task), placeholder: DM_CLEARED_TEXT, now })
      if (state === 'cleared') out.obligations += 1
      if (state !== 'open') store.upsert(Object.assign(task, { dmObligationDone: true }))
    } catch {
      // 义务文件读写失败不挡别的，下一轮再试
    }
  }
  return out
}
