/**
 * Lark Worker 的任务审计层：每次执行在 runtime/lark-audits/<项目>/ 落 <id>-e<epoch>.json/.log，
 * 并顺手清理超留存期的旧审计。纯本地痕迹，全程吞异常、绝不阻断任务本身。
 */

import { mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dropSessionFiles, sessionsInLog } from './lark-claude-sessions.mjs'
import { auditDirFor, larkAuditsRoot } from './lark-paths.mjs'
import { auditRetentionMs } from './lark-worker-env.mjs'
import { safeProject } from './lark-work-context.mjs'

const safeAuditFilePart = (raw) => String(raw || 'task').replace(/[^\w.-]+/g, '_').slice(0, 120) || 'task'
/** 某单某一代的审计文件名（不带扩展名）：建审计和回头找上一代（lib/lark-ptc-worktree findPriorClaim）同一份。纯函数。 */
export const auditBasenameOf = ({ id, epoch }) => safeAuditFilePart(`${id}-e${epoch || 0}`)

// 审计留存：worker 每跑一个任务时扫所有项目的 lark-audits/，按**文件** mtime 删掉超过留存期（默认 7 天）的，避免占满磁盘。
// 清理全程吞异常，绝不阻断任务本身。
// root 默认必须是 larkAuditsRoot（= runtime/lark-audits）：本函数从 root 的**直接子目录**（每个项目一个）往下扫，
// 必须与 createTaskAudit 的落盘口径 auditDirFor(project) = <larkAuditsRoot>/<项目>/ 同一个根。
// 根一旦错位（如扫 runtime/ 或别的仓），一个审计文件都匹配不到 → 清理器静默空转、审计目录无上限增长。
// 递归按文件清（aven 12-01）：项目目录下还有 figma 预取 <fileKey-node>/、yapi/ 这类子目录，原来按子目录自己的 mtime 判，
// 子目录里一写新文件 mtime 就被刷新，里面的旧文件永远清不掉。现在逐个文件看 mtime；子目录清空了才删（本来就是空的新目录不删，免得和正在写的撞）。
// 执行器会话存档跟着审计走（aven 12-01）：删 <id>-e<n>.log 之前，把日志里 init 事件记的会话（id + cwd）在 ~/.claude/projects 下的存档一起删
//（lib/lark-claude-sessions dropSessionFiles）——审计 7 天没动 ≈ 那单结单 7 天；只删 bot 日志里点得出 id 的那几个文件。
// options.claudeProjectsRoot：会话存档根（不给用 lib/lark-claude-sessions 的默认；单测进程里默认不碰真实的 ~/.claude/projects）。
export const pruneStaleAudits = (root = larkAuditsRoot, retentionMs = auditRetentionMs, { claudeProjectsRoot, now = Date.now() } = {}) => {
  if (!retentionMs) return
  const cutoff = now - retentionMs
  const dropSessionsOf = (logPath) => {
    if (!logPath.endsWith('.log')) return
    try {
      dropSessionFiles({ sessions: sessionsInLog(readFileSync(logPath, 'utf8')), ...(claudeProjectsRoot !== undefined ? { root: claudeProjectsRoot } : {}) })
    } catch {
      // 会话存档删不掉不影响审计清理
    }
  }
  // 扫一个目录：过期文件删掉；子目录递归，清空了才删。返回这次删了几项。
  const sweepDir = (dir) => {
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return 0
    }
    let removed = 0
    for (const entry of entries) {
      const path = join(dir, entry.name)
      try {
        if (entry.isDirectory()) {
          const before = statSync(path).mtimeMs
          const inner = sweepDir(path)
          removed += inner
          if ((inner || before < cutoff) && !readdirSync(path).length) {
            rmdirSync(path)
            removed += 1
          }
        } else if (statSync(path).mtimeMs < cutoff) {
          dropSessionsOf(path)
          rmSync(path, { force: true })
          removed += 1
        }
      } catch {
        // 单个文件清理失败（权限/并发删除）不影响其余文件与任务
      }
    }
    return removed
  }
  let projectDirs = []
  try {
    projectDirs = readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of projectDirs) if (entry.isDirectory()) sweepDir(join(root, entry.name))
}

// 审计 JSON 落盘（0o600 私有）：createTaskAudit/updateTaskAudit 共用。
const writeAuditJson = (context) => {
  writeFileSync(context.jsonPath, `${JSON.stringify(context.record, null, 2)}\n`, { mode: 0o600 })
}

export const createTaskAudit = ({ workerConfig, task, workContext, executor }) => {
  pruneStaleAudits()
  const auditProject = safeProject(workContext.projectId) || safeProject(workerConfig.projectId) || '_adhoc'
  // 与 pruneStaleAudits 的 larkAuditsRoot 口径一致（都走 runtime/lark-audits/<项目>）：
  // 一旦这里手拼别的根、清理器扫 larkAuditsRoot，写入的审计就永远清不掉、无上限堆积。
  const auditDir = auditDirFor(auditProject)
  // retry / 补料 / QA 验退都会 bump epoch；文件名带 epoch，避免新一轮覆盖上一轮 JSON/CLI 日志。
  const basename = auditBasenameOf({ id: task.id, epoch: task.epoch })
  mkdirSync(auditDir, { recursive: true })
  const context = {
    jsonPath: join(auditDir, `${basename}.json`),
    logPath: join(auditDir, `${basename}.log`),
    record: {
      schemaVersion: 2,
      assuranceMode: 'lark-lightweight',
      deliveryAuthority: false,
      deliveryAuthorityReason: 'Lark done 仅代表本地候选修复；项目正式交付以 v3.3 authoritative PASS 为准',
      taskId: task.id,
      epoch: task.epoch || 0,
      qaReturnCount: task.qaReturnCount || 0,
      project: task.project || workContext.projectId,
      executor,
      status: 'started',
      startedAt: new Date().toISOString(),
      task: {
        summary: task.summary,
        text: task.text,
        source: task.source,
        chatId: task.chatId,
        messageId: task.messageId,
      },
      workContext: {
        cwd: workContext.cwd,
        hotfixBranch: workContext.hotfixBranch || null,
        baseRef: workContext.baseRef || null,
        sourceBranch: workContext.sourceBranch || null,
        sourceWorktree: workContext.sourceWorktree || null,
      },
      attachments: (task.attachments || []).map((item) => ({
        type: item.type,
        imageKey: item.imageKey,
        localPath: item.localPath,
        width: item.width,
        height: item.height,
        downloadError: item.downloadError,
      })),
      rules: null,
      analysis: null,
      finalVerification: null,
      commit: null,
      final: null,
      error: null,
    },
  }
  writeAuditJson(context)
  return context
}

export const updateTaskAudit = (context, patch) => {
  if (!context) return
  Object.assign(context.record, patch, { updatedAt: new Date().toISOString() })
  writeAuditJson(context)
}
