/**
 * 执行器选择（纯函数）：task > 本机 bot 配置 > wrapper 默认 > 内置默认值。
 * 单独成文件是为了让 gateway（ingest / routes）不必 import 带 spawn 的 lark-ai-executor.mjs（见 lark-gateway-purity 测试）。
 */

import { AI_EXECUTORS, DEFAULT_EXECUTOR } from './lark-constants.mjs'

export const validateAiExecutor = (value, source = 'AI executor') => {
  const normalized = String(value || '').trim().toLowerCase()
  if (!AI_EXECUTORS.has(normalized)) throw new Error(`${source} must be one of: ${[...AI_EXECUTORS].join(', ')}`)
  return normalized
}

// 执行器切换只允许走任务或显式配置，不读取进程环境变量，避免 launchd/终端残留环境让实际执行器与配置文件不一致。
export const resolveAiExecutor = (workerConfig, task) => {
  const candidates = [
    [task.aiExecutor, 'task.aiExecutor'],
    [workerConfig.localConfig?.aiExecutor, 'config.aiExecutor'],
    [workerConfig.aiExecutor, 'worker aiExecutor'],
    [DEFAULT_EXECUTOR, 'default AI executor'],
  ]
  const [value, source] = candidates.find(([candidate]) => candidate != null && String(candidate).trim())
  return validateAiExecutor(value, source)
}

// 群消息可用 `[claude]` / `[codex]` / `[pi]` / `[cursor]` 临时覆盖本机默认。Lark 会把消息开头的图片
// 归一成 Markdown / fallback 占位符，因此先跳过连续的前置图片，再识别首个文本指令。
// 正文已经开始后出现的同名标签仍不生效，避免把普通讨论误判为执行器切换。
export const parseAiExecutorDirective = (text) => {
  const match = String(text || '').match(
    /^\s*(?:(?:!\[[^\]\r\n]*\]\([^)]+\)|\[Image:\s*[^\]\r\n]+\])\s*)*\[(codex|claude|pi|cursor)\]/i,
  )
  return match ? match[1].toLowerCase() : undefined
}

// 排队卡必须展示任务最终会用的执行器，不能等 Worker 领取后才补写。
export const resolveGatewayAiExecutor = ({ requestedExecutor, config }) =>
  resolveAiExecutor({ localConfig: config }, { aiExecutor: requestedExecutor })
