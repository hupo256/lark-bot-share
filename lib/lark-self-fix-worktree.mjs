/**
 * 自修工单的现场（从 lark-self-fix-run 拆出，12-10 体量预算）：孤儿执行器、临时 worktree 的建 / 删、改动清单、本地提交。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'

import { mutateCommitNote } from './lark-self-fix-verify.mjs'
import { larkBotRoot } from './lark-paths.mjs'

export const short = (value, max = 160) => String(value?.message || value || '').slice(0, max)
export const git = (cwd, args) => spawnSync('git', ['-C', cwd, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8' })

// 全部进程的 pid / 进程组 / 完整命令行（-ww 不截断：提示词在命令行末尾）。
export const listProcesses = () =>
  spawnSync('ps', ['-A', '-ww', '-o', 'pid=,pgid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout
    .split('\n')
    .map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, pgid, command]) => ({ pid: Number(pid), pgid: Number(pgid), command }))

/**
 * 上个 worker 被 SIGKILL（优雅退出没机会 abort）时还在跑的自修执行器：claude 起时 detached，pid 即进程组号，
 * 连它的 Bash 工具孙进程一起杀（10-24 沙箱试跑：recover 只删现场不杀进程，claude 成孤儿接着跑）。
 * 防 pid 复用误杀：进程组里要有命令行含工单 worktree 路径的进程（提示词里带「当前目录 <worktree>」）才杀。返回是否杀了。
 */
export const killOrphanExec = ({ pid, worktreePath, ps = listProcesses, kill = process.kill }) => {
  if (!Number.isInteger(pid) || pid <= 1 || !worktreePath) return false
  if (!ps().some((proc) => proc.pgid === pid && proc.command.includes(worktreePath))) return false
  try {
    kill(-pid, 'SIGKILL')
    return true
  } catch {
    return false
  }
}

// 删现场：worktree 目录 + 登记 + 分支（branch 传 null 只删 worktree）。都是尽力而为，不抛。
export const removeSelfFixWorktree = ({ root = larkBotRoot, path, branch = null }) => {
  if (existsSync(path)) git(root, ['worktree', 'remove', '--force', path])
  rmSync(path, { recursive: true, force: true })
  git(root, ['worktree', 'prune'])
  if (branch) git(root, ['branch', '-D', branch])
}

export const prepareSelfFixWorktree = ({ root = larkBotRoot, path, branch, base }) => {
  removeSelfFixWorktree({ root, path, branch }) // 上次中断留下的现场先清掉
  const res = git(root, ['worktree', 'add', '-b', branch, path, base])
  if (res.status !== 0) throw new Error(`建自修 worktree 失败：${short(res.stderr, 200).trim()}`)
}

// 相对开单 HEAD 的全部改动（含 AI 自己提交的、未提交的、新文件）。先 git add -A：新文件纳入跟踪，
// git diff <base> 与变异测试（只看已跟踪文件）才看得到它们。
export const listChangedFiles = ({ cwd, base }) => {
  git(cwd, ['add', '-A'])
  return git(cwd, ['diff', '--name-only', base]).stdout.split('\n').filter(Boolean)
}

export const commitSelfFix = ({ cwd, id, summary, mutate = null }) => {
  git(cwd, ['add', '-A'])
  const pending = git(cwd, ['diff', '--cached', '--name-only']).stdout.trim()
  if (pending) {
    const title = String(summary || '').split('\n')[0].slice(0, 100)
    const res = git(cwd, ['commit', '-q', '-m', `fix(self-fix): ${title}（自修工单 ${id}，worker 验收：全量单测绿、${mutateCommitNote(mutate)}）`])
    if (res.status !== 0) return { ok: false, error: short(res.stderr || res.stdout, 200).trim() }
  }
  return { ok: true, sha: git(cwd, ['rev-parse', 'HEAD']).stdout.trim() }
}
