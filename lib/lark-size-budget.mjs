/**
 * 体量预算（从 livesite 第 4 批治理移植，10-31）：lib/*.mjs 与两个入口文件每个 ≤ 600 行。要往大文件里加东西，先拆出去，不加预算。
 *
 * 在哪儿卡（12-10 改）：合并前——守卫测试 __tests__/lark-size-budget.test.mjs，test-affected 每次必跑、test-all 也跑，超了就红。
 * 排空重启自检只点名、不因它红（lib/lark-drain-restart runSelfTests）：行数不影响对错，12-02 起自检红过的 15 版里 7 版只是超了几行，
 * 新代码（常常是修复）被它拦在外面上不去。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export const LINE_BUDGET = 600
export const SIZE_BUDGET_TEST = 'lark-size-budget.test.mjs'

const ENTRY_FILES = ['lark-gateway.mjs', 'lark-worker.mjs']

// 超线的文件：[{ file, lines }]。读不到的（目录 / 文件不在）不算。
export const overBudgetFiles = ({ root, budget = LINE_BUDGET }) => {
  const read = (fn) => {
    try {
      return fn()
    } catch {
      return null
    }
  }
  const names = read(() => readdirSync(join(root, 'lib'))) || []
  return [...names.filter((name) => name.endsWith('.mjs')).map((name) => `lib/${name}`), ...ENTRY_FILES]
    .map((file) => ({ file, lines: read(() => readFileSync(join(root, file), 'utf8').split('\n').length) || 0 }))
    .filter((item) => item.lines > budget)
}

export const overBudgetText = (items) => items.map((item) => `${item.file} ${item.lines} 行 > ${LINE_BUDGET}`).join('；')
