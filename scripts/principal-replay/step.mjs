/**
 * 沙盒里跑一步：node step.mjs <输入 json>。把钟拨到那条消息到的时候，调核心模块（或假核心）处理这条私信，结果写回 resultPath。
 * 拨的是这个进程的钟；核心起的 claude 自己看到的日期还是今天（拨不动，题目清单里当已知限制）。
 */
import { readFileSync, writeFileSync } from 'node:fs'

const input = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const offset = Date.now() - Date.parse(input.at)
const RealDate = Date
globalThis.Date = class extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [RealDate.now() - offset]))
  }

  static now() {
    return RealDate.now() - offset
  }
}

const result = { taken: null, outcome: null, error: null }
const started = performance.now()
let core
try {
  core = await import(input.corePath)
  const { loadConfig } = await import(input.configModule)
  const localConfig = loadConfig(input.localConfigPath)
  result.taken = Boolean(core.takesPrincipalSession({ task: input.task, localConfig }))
  if (result.taken) Object.assign(result, await core.runPrincipalSession({ task: input.task, localConfig, signal: AbortSignal.timeout(input.timeoutMs), auditLogPath: input.auditLogPath, ...(input.deps ? { deps: input.deps } : {}) }))
} catch (error) {
  result.error = String(error?.stack || error).slice(0, 2000)
}
result.ms ??= Math.round(performance.now() - started)
writeFileSync(input.resultPath, `${JSON.stringify(result, null, 2)}\n`)
process.exit(0)
