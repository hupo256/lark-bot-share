/**
 * scripts/test-prove.mjs 用的预加载钩子（node --import 本文件 --test …）：精确到「哪一行注册的哪个用例」去跳过 / 只跑 / 列出用例。
 *
 * 为什么不用 --test-skip-pattern：node 拿模式同时比用例本名和全名，`^x$` 会把各个 describe 里同名的 x 全跳掉（12-02 实测）。
 * 这里按「注册它的那一行 + 用例本名」认，同名不同处的不误伤；重名到连行号都一样（循环里生成的同名用例）由工具在列出阶段报出来。
 *
 * 环境变量（不设 PROVE_MODE 就什么都不做）：
 *   PROVE_MODE     list：每个用例只记下 { file, line, name, fullName } 不跑正文；skip：跳过目标；only：只跑目标、其余跳过
 *   PROVE_TARGETS  JSON 数组 [{ file: '__tests__/x.test.mjs', line, name }]
 *   PROVE_OUT      记录文件（逐行 JSON）：list 记全部用例；skip / only 记命中的目标，工具据此核对每个目标恰好命中一次
 *
 * 做法：node:test 是内置模块，改它 CJS 导出上的 it / test 再 syncBuiltinESMExports，测试文件里 `import { it } from 'node:test'` 拿到的就是包过的。
 */
import { appendFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'

const mode = process.env.PROVE_MODE
if (mode === 'list' || mode === 'skip' || mode === 'only') {
  const require = createRequire(import.meta.url)
  const nodeTest = require('node:test')
  const targets = JSON.parse(process.env.PROVE_TARGETS || '[]')
  const out = process.env.PROVE_OUT
  const record = (entry) => { if (out) appendFileSync(out, `${JSON.stringify(entry)}\n`) }

  // 注册它的那一行：调用栈里第一帧落在 __tests__/*.test.mjs（不算 support/ 里的帮手）的位置
  const callSite = () => {
    for (const frame of String(new Error().stack).split('\n').slice(2)) {
      const hit = frame.match(/(__tests__\/[^/:()]+\.test\.mjs):(\d+):\d+/)
      if (hit) return { file: hit[1], line: Number(hit[2]) }
    }
    return null
  }
  // 照 node 的签名 test([name][, options][, fn]) 拆参数
  const parse = (args) => {
    const fn = args.findLast((arg) => typeof arg === 'function')
    const name = typeof args[0] === 'string' ? args[0] : (fn?.name || '<anonymous>')
    const options = args.find((arg) => arg && typeof arg === 'object') || {}
    return { name, options, fn }
  }
  const isTarget = (site, name) => targets.some((target) => target.file === site.file && target.line === site.line && target.name === name)

  const wrap = (base) => function wrapped(...args) {
    const site = callSite()
    const { name, options, fn } = parse(args)
    if (!site || typeof fn !== 'function') return base.apply(this, args)
    if (mode === 'list') {
      // 正文不跑，只记全名（全名在运行时由 node 给出，async describe 里注册的也准）
      return base.call(this, name, options, (t) => { record({ ...site, name, fullName: t.fullName }) })
    }
    const hit = isTarget(site, name)
    if (mode === 'skip' && hit) {
      record({ ...site, name })
      return base.call(this, name, { ...options, skip: 'test-prove：跳过候选' }, fn)
    }
    if (mode === 'only' && !hit) return base.call(this, name, { ...options, skip: 'test-prove：只跑候选' }, fn)
    if (mode === 'only') record({ ...site, name })
    return base.apply(this, args)
  }
  const wrapWithVariants = (base) => {
    const wrapped = wrap(base)
    wrapped.only = wrap(base.only)
    wrapped.skip = base.skip
    wrapped.todo = base.todo
    return wrapped
  }
  nodeTest.it = wrapWithVariants(nodeTest.it)
  nodeTest.test = wrapWithVariants(nodeTest.test)
  syncBuiltinESMExports()
}
