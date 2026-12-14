/**
 * 改码执行器的沙箱（aven 12-07 分身安全，docs/plan/plan-twin-security-2026-12-07.md）：执行器跑在 --dangerously-skip-permissions 下，
 * 被提示注入（PRD、bug 描述、群消息里夹带的指令）后什么都能做。这里给 claude 一份 --settings：
 *   · Bash（含它起的子进程）走 Claude Code 自带的系统沙箱：只能写 worktree、临时目录、PRD 缓存、登录态、本仓库的 git 目录；
 *     读不到凭据（ssh、lark-cli、claude 密钥、gh / mgit token、分身语料）——读不到 ~/.lark-cli 也就没法用 aven 或 bot 的身份发消息
 *     （执行器自己调 lark-cli 回话本来就绕过了唯一出口）。网不在这里管（出网另有 lib/lark-egress-policy）。
 *   · Write / Edit 工具不走沙箱、只认权限规则：deny 掉改了能接管机器或 bot 的地方（~/.claude 的 hooks、ai-rules、bot 主仓、LaunchAgents、shell 启动文件）。
 *   · allowUnsandboxedCommands=false：模型不能自己带 dangerouslyDisableSandbox 出沙箱；failIfUnavailable：沙箱起不来就拒跑，不退成裸跑。
 * 清单出处：12-07 统计执行器近 14 天审计（69 次）在 worktree 外碰过的路径——写只有临时目录和 ~/.prd-cache，
 * 外加登录工具写会话、git checkout -- / add -N 写主仓 .git；读有 ai-rules、bot 的 tools、测试账号。
 * 两层、两个开关（12-07 实测）：
 *   · 权限层（executorGuard，默认 on）：Read / Edit 拒绝 + Bash 命令开头拒绝。不影响浏览器 / git / 登录 / 搜代码；只看命令文本，
 *     python / node 脚本里去读写就绕过了——挡的是照着注入指令直接执行的那种。
 *   · 系统沙箱（executorSandbox，默认 off）：Bash 及子进程按清单限读写，脚本也绕不过。macOS 上 Chromium 要注册 Mach 服务
 *    （MachPortRendezvousServer），沙箱不放、设置里也没有放开的键（allowMachLookup 试过无效），浏览器自测会全挂；
 *     等浏览器挪到沙箱外跑（worker 起的浏览器代理）再开。开着时 Node 的 fetch 要 NODE_USE_ENV_PROXY=1 才走沙箱的代理出网。
 */
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import { p2cAccountsPath, prdCacheRoot } from './lark-paths.mjs'

export const EXECUTOR_SANDBOX_DEFAULT = 'off'
export const EXECUTOR_GUARD_DEFAULT = 'on'

// Bash 读不到的（凭据和私人语料）。相对 home。
export const SANDBOX_DENY_READ = Object.freeze([
  '.ssh', '.gnupg', '.aws', '.netrc', '.git-credentials',
  '.lark-cli', '.lark-twin',
  '.config/acme-lark', '.config/gh', '.config/mgit-token', '.config/mail-relay', '.config/lark-web',
  'github/lark-bot/runtime/persona',
])
// Bash 除 worktree 外能写的。相对 home；临时目录另加。PRD 缓存和登录态会话按 lib/lark-paths 取（LARK_BOT_PRD_CACHE / LARK_BOT_P2C_ACCOUNTS 覆盖了跟着走），见 sandboxAllowWriteAbs。
export const SANDBOX_ALLOW_WRITE = Object.freeze([
  'github/lark-bot/runtime/lark-env-login',
  '.lark-verify',
  'Library/Caches/ms-playwright',
  '.cache',
])
// Write / Edit 工具改不了的（改了能接管机器或 bot）。相对 home。权限里的 Edit 拒绝会并进沙箱、盖过上面的可写清单，
// 所以只拒到子目录：bot 主仓只拒代码和本机配置（runtime/lark-env-login 要写），acme-web 主仓不拒（worktree 的 index 和对象写在它的 .git 里）。
export const EDIT_DENY = Object.freeze([
  '.claude', '.ai-rules', 'Library/LaunchAgents', '.local/bin', '.ssh', '.lark-cli', '.lark-twin', '.nvm',
  '.config/acme-lark', '.config/gh', '.config/git', '.config/mgit-token', '.config/mail-relay', '.config/lark-web',
  'github/lark-bot/lib', 'github/lark-bot/scripts', 'github/lark-bot/tools', 'github/lark-bot/__tests__', 'github/lark-bot/.git',
  'github/lark-bot/runtime/persona',
])
export const EDIT_DENY_FILES = Object.freeze([
  '.zshrc', '.zprofile', '.zshenv', '.bashrc', '.bash_profile', '.profile', '.gitconfig',
  'github/lark-bot/runtime/lark-bot.local.json',
])
// 绝对路径的那几项（跟着 lib/lark-paths 的覆盖走）：可写的 PRD 缓存、账号文件同目录的 sessions/；改不了的账号文件本身。
export const sandboxAllowWriteAbs = ({ prdCache = prdCacheRoot, accountsPath = p2cAccountsPath } = {}) => [prdCache, join(dirname(accountsPath), 'sessions')]
const absRule = (tool, path) => `${tool}(/${path})`

// Bash 命令开头就是这些的直接拒（权限层，开不开沙箱都带）：执行器不该自己发消息 / 发版 / 撤回 / 碰钥匙串。只按命令开头配，
// 不配「命令里出现」——自修单里 rg "lark-cli" 搜代码是正常的。权限层只看命令文本，换成脚本调用就绕过去了，兜底靠沙箱。
export const BASH_DENY = Object.freeze([
  'Bash(lark-cli:*)', 'Bash(security:*)',
  'Bash(node *lark-say.mjs*)', 'Bash(node *lark-ship.mjs*)', 'Bash(node *lark-recall.mjs*)', 'Bash(node *lark-twin-correct.mjs*)', 'Bash(node *lark-dm.mjs*)', 'Bash(node *lark-chat.mjs*)',
  'Bash(launchctl:*)', 'Bash(lark-bot:*)',
])

export const executorSandboxOn = (config = {}) => (config?.executorSandbox || EXECUTOR_SANDBOX_DEFAULT) === 'on'
export const executorGuardOn = (config = {}) => (config?.executorGuard || EXECUTOR_GUARD_DEFAULT) === 'on'
// 沙箱开着时执行器要多带的环境变量。
export const SANDBOX_ENV = Object.freeze({ NODE_USE_ENV_PROXY: '1' })

// 权限层（开不开沙箱都一样）。
export const executorPermissions = ({ accountsPath = p2cAccountsPath } = {}) => ({
  deny: [
    ...SANDBOX_DENY_READ.map((rel) => `Read(~/${rel}/**)`),
    ...EDIT_DENY.map((rel) => `Edit(~/${rel}/**)`),
    ...EDIT_DENY_FILES.map((rel) => `Edit(~/${rel})`),
    absRule('Edit', accountsPath),
    ...BASH_DENY,
  ],
})

/**
 * claude --settings 的内容（对象）。cwd：执行器工作目录；gitCommonDir：worktree 的公共 git 目录（git rev-parse --git-common-dir，
 * worktree 的 index 和对象都写在那里，git checkout -- / add -N 要写）。
 */
export const executorSandboxSettings = ({ cwd, home = homedir(), tmp = tmpdir(), gitCommonDir = null, prdCache = prdCacheRoot, accountsPath = p2cAccountsPath }) => {
  const at = (rel) => join(home, rel)
  const temps = [...new Set([tmp, '/tmp', '/private/tmp', '/private/var/folders'])]
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      filesystem: {
        allowWrite: [...new Set([cwd, ...temps, ...SANDBOX_ALLOW_WRITE.map(at), ...sandboxAllowWriteAbs({ prdCache, accountsPath }), ...(gitCommonDir ? [gitCommonDir] : [])].filter(Boolean))],
        denyRead: SANDBOX_DENY_READ.map(at),
      },
    },
    permissions: executorPermissions({ accountsPath }),
  }
}

// worktree 的公共 git 目录；不是 git 仓库 / git 失败返回 null（只少放行一处，不挡执行器）。
export const gitCommonDirOf = (cwd) => {
  try {
    const out = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim()
    return out ? (isAbsolute(out) ? out : resolve(cwd, out)) : null
  } catch {
    return null
  }
}

// 执行器要带的 --settings 文本和环境变量：沙箱开着 → 沙箱 + 权限层；只开权限层 → 权限层；都关 / 没有 cwd → null。
export const executorGuardSettings = ({ config = {}, cwd, deps = {} }) => {
  if (!cwd) return null
  if (executorSandboxOn(config)) return { text: JSON.stringify(executorSandboxSettings({ cwd, gitCommonDir: (deps.gitCommonDirOf || gitCommonDirOf)(cwd) })), env: SANDBOX_ENV }
  if (executorGuardOn(config)) return { text: JSON.stringify({ permissions: executorPermissions() }), env: null }
  return null
}
