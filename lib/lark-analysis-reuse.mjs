/**
 * 换代重跑复用上一代的只读分析（aven 11-24 省钱）：同一张单因为结果不合约 / worker 重启等被重排、换了 epoch，
 * 分析的输入（分析提示、系统层、代码基线、模型 / 强度）一字没变时，上一代 ready 的分析结论直接拿来用，不再花约 $1.2 重分析。
 * 输入有任何变化（QA 验退带新反馈、补料、基线动了、档案 / 工程地图更新）指纹就不同，照常重新分析——准不受影响。
 * 自愈重跑的提示（task.selfHealHint，只管输出格式）不进指纹。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export const ANALYSIS_REUSE_MAX_AGE_MS = 12 * 3_600_000

/** 分析输入指纹。parts 是会影响分析结论的全部输入（字符串 / null）。纯函数。 */
export const analysisInputKey = ({ prompt, systemPrompt = null, head = null, model = null, effort = null }) =>
  createHash('sha256').update(JSON.stringify([prompt, systemPrompt, head, model, effort])).digest('hex').slice(0, 24)

/**
 * 同一张单更早几代的审计里找可复用的分析：指纹相同、分析 ready、记下指纹的时间在 maxAgeMs 内；取最近的一代。
 * auditJsonPath：本代审计 JSON（<任务>-e<代>.json），同目录找前几代。找不到返回 null。
 */
export const findReusableAnalysis = ({ auditJsonPath, taskId, epoch, key, now = Date.now(), maxAgeMs = ANALYSIS_REUSE_MAX_AGE_MS, readDir = readdirSync, readFile = (path) => readFileSync(path, 'utf8') }) => {
  if (!auditJsonPath || !taskId || !key) return null
  const dir = dirname(auditJsonPath)
  if (!existsSync(dir)) return null
  const prefix = `${basename(auditJsonPath).replace(/-e\d+\.json$/, '')}-e`
  const earlier = readDir(dir)
    .map((name) => ({ name, epoch: name.startsWith(prefix) && name.endsWith('.json') ? Number(name.slice(prefix.length, -'.json'.length)) : NaN }))
    .filter((item) => Number.isInteger(item.epoch) && item.epoch < (epoch || 0))
    .sort((a, b) => b.epoch - a.epoch)
  for (const item of earlier) {
    let record
    try { record = JSON.parse(readFile(join(dir, item.name))) } catch { continue }
    const input = record?.analysisInput
    if (record?.taskId !== taskId || input?.key !== key || record?.analysis?.status !== 'ready') continue
    if (!(now - Date.parse(input.at) <= maxAgeMs)) continue
    return { epoch: item.epoch, analysis: record.analysis, scope: record.scope ?? null, gate: { workKind: record.workKind ?? null, classified: record.blockerClasses ?? [], suppressed: record.suppressedBlockers ?? [], assumptions: record.assumptions ?? [] }, causeNoteSent: record.causeNote?.ok === true }
  }
  return null
}

/**
 * 上一代改完了、只卡在 worker 终检（没提交，现场留在临时 worktree 里）：重排后工作区改动一字没变、任务正文也没变时，
 * 给出上一代的最终结果。调用方先只重跑检查，过了就不再让模型重做一遍（aven 11-27 BUG-8482：同一份改动模型重写了三轮）。
 * 只看紧挨着的上一代：status failed、终检没过、模型自己的结果是做完了（final.status=done）、diffHash 和现在的工作区一样。
 * 正文变了（重开 / 指示带了新话）也给，标 textChanged：调用方不能跳过模型。找不到返回 null。纯读文件。
 */
export const findReusableImplementation = ({ auditJsonPath, taskId, epoch, taskText, diffHash, readDir = readdirSync, readFile = (path) => readFileSync(path, 'utf8') }) => {
  if (!auditJsonPath || !taskId || !diffHash || !((epoch || 0) > 0)) return null
  const dir = dirname(auditJsonPath)
  if (!existsSync(dir)) return null
  const prefix = `${basename(auditJsonPath).replace(/-e\d+\.json$/, '')}-e`
  const previous = readDir(dir)
    .map((name) => (name.startsWith(prefix) && name.endsWith('.json') ? Number(name.slice(prefix.length, -'.json'.length)) : NaN))
    .filter((n) => Number.isInteger(n) && n < epoch)
    .sort((a, b) => b - a)[0]
  if (previous == null) return null
  let record
  try { record = JSON.parse(readFile(join(dir, `${prefix}${previous}.json`))) } catch { return null }
  const verification = record?.finalVerification
  if (record?.taskId !== taskId || record.status !== 'failed' || verification?.ok !== false) return null
  if (verification.fingerprint?.diffHash !== diffHash) return null
  if (record.final?.status !== 'done' || typeof record.final.summary !== 'string' || !record.final.summary.trim()) return null
  return { epoch: previous, result: record.final, analysis: record.analysis ?? null, scope: record.scope ?? null, changedFiles: verification.fingerprint.changedFiles || [], textChanged: (record.task?.text ?? null) !== taskText }
}
