/**
 * AI 会话可读的额外目录（claude / cursor 的 --add-dir）。从 lib/lark-ai-executor.mjs 拆出（体量预算，11-14）。
 */

import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'

import { LARK_OUTBOUND_RULES, larkBotRoot, larkRuntimeDir, p2cScriptsDir, prdCacheRoot } from './lark-paths.mjs'
import { VERIFY_STATE_ROOT } from './lark-verify-page.mjs'
// 执行器能碰哪些目录的另一半：改码执行器的护栏（权限层 / 系统沙箱，aven 12-07），从这里一并导出给执行器。
export { executorGuardSettings } from './lark-executor-sandbox.mjs'

// realpath 兜底：symlink/大小写卷等情况下沙箱按规范路径判定。
const realpathOr = (path) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}
// codex workspace-write 沙箱只放行 cwd（worktree）写入；lark-bot 仓库（附件/审计/预取文档）与 PRD 缓存只需读，
// codex 两种沙箱默认都可读全盘，无需额外放行。
// claude（未跳过权限的只读模式）/ cursor 默认只放行 cwd，需显式加读目录：lark-bot 仓库（附件、审计目录下的
// Figma / Lark 文档预取、bot 文档）、PRD 缓存。不存在的目录不传。
// pi 没有目录沙箱，不需要也不支持该参数；claude 任务模式已 --dangerously-skip-permissions，同样不需要。
// 运行态目录（附件 / 预取文档）在仓库外时（LARK_RUNTIME_DIR 试跑）也要放行，否则只读分析读不到截图。
// PTC skill 目录（scripts 的上一级）：部署后复测要读 references/deployed-admin-spec.md 写 spec（aven 11-13）；账号 / 会话不在这里（在 ~/.config）。
// 额外可读：发群形式规则目录（~/.ai-rules/rules，系统层指针让 AI 读 lark-outbound.md，11-14）；页面工具截图目录（/tmp 下重启会清，先建好再放行，否则只读会话读不了自己刚截的图）。
export const executorReadableDirs = () => {
  try { mkdirSync(VERIFY_STATE_ROOT, { recursive: true }) } catch { /* 建不了就按不存在算，不放行 */ }
  return [larkBotRoot, prdCacheRoot, dirname(p2cScriptsDir), dirname(LARK_OUTBOUND_RULES), VERIFY_STATE_ROOT, ...(larkRuntimeDir.startsWith(`${larkBotRoot}/`) ? [] : [larkRuntimeDir])].filter((dir) => existsSync(dir)).map(realpathOr)
}
