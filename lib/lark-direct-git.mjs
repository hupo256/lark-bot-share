/**
 * 调 git 绕过 macOS 的转发壳（12-07 提速）：/usr/bin/git 是 xcrun 转发壳，每次调用先找开发工具再转过去，
 * node 起一次约 6.6ms；直接调 `git --exec-path` 目录里的那个约 3.2ms。同一个 git，只省转发。
 * 用法：
 *   - 常驻进程（runtime/lark-gateway / worker / bugtable-poller 入口）一启动调 useDirectGit()，把那个目录放进本进程 PATH 最前，
 *     之后本进程和它起的子进程（执行器、发版脚本、业务仓提交钩子）调 git 都直达；
 *   - scripts/test-all / test-affected 起 node --test 时用 withDirectGit() 的环境（真 git 的测试一个文件两三百次）。
 * exec-path 里没有可执行的 git（别的平台 / 别的装法）就原样不动。
 */
import { spawnSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'

// 真 git 所在目录；拿不到返回 ''。
export const directGitDir = () => {
  const res = spawnSync('git', ['--exec-path'], { encoding: 'utf8' })
  const dir = res.status === 0 ? res.stdout.trim() : ''
  if (!dir) return ''
  try {
    accessSync(join(dir, 'git'), constants.X_OK)
    return dir
  } catch {
    return ''
  }
}

// 纯函数：把 dir 放到 PATH 最前（已经在最前就不重复加）。
export const prependPath = ({ env, dir }) => {
  if (!dir) return env
  const parts = String(env.PATH || '').split(delimiter).filter(Boolean)
  if (parts[0] === dir) return env
  return { ...env, PATH: [dir, ...parts.filter((part) => part !== dir)].join(delimiter) }
}

export const withDirectGit = (env = process.env) => prependPath({ env, dir: directGitDir() })

// 改本进程的 PATH（常驻进程入口调一次）。返回放进去的目录，没放返回 ''。
export const useDirectGit = () => {
  const dir = directGitDir()
  if (dir) process.env.PATH = prependPath({ env: process.env, dir }).PATH
  return dir
}
