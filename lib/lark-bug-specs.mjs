/**
 * 部署复测先用现成的 bug 复现 spec（aven 11-25 PR-02374 BUG-8382）：
 * 修 bug 时已在 ~/.prd-cache/<需求号>/browser-specs/ 写好 bug-<编号>.mjs（真实数据不具备时另有 bug-<编号>-patched.mjs 改出 bug 的数据态），
 * 部署复测却没用它、现场另写改数据的检查，没生效就判成「没验到」。这里按编号找出现成 spec，复测提示词里点名直接跑。
 */

import { readdirSync } from 'node:fs'
import { join } from 'node:path'

import { bugDigitsOf } from './lark-bug-record.mjs'
import { P2C_SELFTEST_TOOL, prdCacheRoot } from './lark-paths.mjs'
import { CHECK_ONLY_ENVS } from './lark-retest-scope.mjs'


// 纯函数：一条 bug 的现成 spec 名（bug-8382、bug-8382-patched…，不带 .mjs，按名排序）。
export const specsForBug = ({ bugNo, files = [] }) => {
  const digits = bugDigitsOf(bugNo)
  if (!digits) return []
  const re = new RegExp(`^bug-${digits}(?:-[\\w-]+)?\\.mjs$`)
  return files.filter((file) => re.test(file)).map((file) => file.replace(/\.mjs$/, '')).sort()
}

/** 需求的 browser-specs 目录文件名；没有目录返回 []。deps：read 可注入（单测）。 */
export const listSpecFiles = ({ projectId, root = prdCacheRoot, read = readdirSync }) => {
  if (!projectId) return []
  try {
    return read(join(root, projectId, 'browser-specs'))
  } catch {
    return []
  }
}

/** 给这次带上的 bug 挂上现成 spec 名（specs: []）。 */
export const attachBugSpecs = ({ bugs = [], projectId, root, read }) => {
  if (!bugs.length) return bugs
  const files = listSpecFiles({ projectId, ...(root ? { root } : {}), ...(read ? { read } : {}) })
  return bugs.map((bug) => ({ ...bug, specs: specsForBug({ bugNo: bug.bugNo, files }) }))
}

// 纯函数：复测提示词里这条 bug 的「直接跑现成 spec」一行；没有现成 spec 不出。
// dev / test 部署后只核部署、不跑用例（aven 11-27，lib/lark-retest-scope CHECK_ONLY_ENVS）：不给 --deployed 跑 spec 的指令（12-01 复查：和「别的都别重测」打架）。
export const bugSpecLine = ({ specs = [], projectId, env }) => {
  if (!specs.length || !projectId || !env || CHECK_ONLY_ENVS.includes(env)) return null
  return `这条已有复现 spec：${specs.join('、')}。直接跑 \`node ${P2C_SELFTEST_TOOL} ${projectId} --deployed --env ${env} --expect-commit none --only ${specs.join(',')}\`，按它的结果下结论，不另写检查、不现场改数据；名字带 -patched 的是真实数据不具备时改出 bug 数据态的版本，原版记「没覆盖」时以它为准（note 写明「阶梯数据是改出来的，其余真实」这类）。跑不起来（报错不是断言失败）才自己查。`
}
