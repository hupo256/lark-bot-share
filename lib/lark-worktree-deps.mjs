import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { P2C_DEPS_TOOL } from './lark-paths.mjs'
import { spawnResult } from './lark-spawn-async.mjs'

// 异步（aven 11-25）：pnpm install 最多跑 5 分钟，原来同步跑整个 worker 停住；现在是异步子进程，调用方 await。
// 超时 / 输出上限 / 报错文案与原来的 spawnSync 版相同（spawnResult 返回同形结果）。
export const prepareRootTools = async (cwd) => {
  const manifestPath = join(cwd, 'package.json')
  if (!existsSync(manifestPath) || !existsSync(join(cwd, '.husky', 'pre-commit'))) return
  if (!existsSync(join(cwd, 'pnpm-lock.yaml'))) {
    throw new Error('Husky worktree 缺少 pnpm-lock.yaml，不能确认提交工具版本')
  }
  const modules = join(cwd, 'node_modules')
  let isLink = false
  try {
    isLink = lstatSync(modules).isSymbolicLink()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (isLink) {
    throw new Error('worktree 的 node_modules 是外部软链，不能跨分支复用业务依赖')
  }
  if (existsSync(join(cwd, '.husky', '_', 'husky.sh')) &&
    existsSync(join(modules, '.bin', 'lint-staged')) &&
    existsSync(join(modules, '.bin', 'biome'))) return
  const { name, packageManager } = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!name || !packageManager?.startsWith('pnpm@')) {
    throw new Error('目标仓缺少明确的 pnpm 包名或版本，无法准备提交工具')
  }
  const started = Date.now()
  const result = await spawnResult('pnpm', ['--filter', name, 'install', '--frozen-lockfile', '--prefer-offline'], {
    cwd, maxBuffer: 1024 * 1024, timeout: 300000,
  })
  if (result.status !== 0) {
    throw new Error(`根包工具准备失败：${(result.stderr || result.stdout || result.error?.message || '未知错误').trim().slice(-1000)}`)
  }
  if (!existsSync(join(cwd, '.husky', '_', 'husky.sh')) ||
    !existsSync(join(modules, '.bin', 'lint-staged')) ||
    !existsSync(join(modules, '.bin', 'biome'))) {
    throw new Error('根包安装后 Husky/lint-staged/Biome 仍不可用，不能绕过提交 hook')
  }
  console.log(`[lark-worker] 根包提交工具已准备（${Date.now() - started}ms，无全量 workspace 安装）`)
}

// 应用内单测 / 类型检查前按需装应用依赖（aven 12-09）：PTC 的 worktree.mjs 只装根包，~/github/<需求号> 和临时 worktree 一样没有应用依赖，
// 不装就拿根的 tsc 跑出几千条缺类型的报错（JSX / 隐式 any）。调 PTC 的 deps.mjs（逻辑只在那边一份）：pnpm --filter <应用>... 定向装，
// 装过且锁文件没变就跳过；不软链主仓。不是 pnpm 仓库（没有锁文件）不装。装不上只记一行、返回 { ok: false }，检查照跑（缺依赖的报错不算新增）。
export const prepareAppDeps = async ({ cwd, apps = [] }) => {
  const dirs = [...new Set(apps)].filter((app) => existsSync(join(cwd, 'apps', app, 'package.json'))).map((app) => `apps/${app}`)
  if (!dirs.length || !existsSync(join(cwd, 'pnpm-lock.yaml'))) return { ok: true, skipped: true }
  const result = await spawnResult(process.execPath, [P2C_DEPS_TOOL, cwd, ...dirs], { cwd, maxBuffer: 4 * 1024 * 1024, timeout: 600000 })
  if (result.status !== 0) {
    const reason = (result.stderr || result.stdout || result.error?.message || '未知错误').trim().slice(-600)
    console.warn(`[lark-worker] ⚠ ${dirs.join(', ')} 的依赖没装上，应用内自测照跑：${reason}`)
    return { ok: false, reason }
  }
  const line = String(result.stdout || '').trim().split('\n').filter((l) => l.startsWith('deps: ')).at(-1)
  if (line) console.log(`[lark-worker] ${line}`)
  return { ok: true }
}
