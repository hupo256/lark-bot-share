/**
 * Worker 启动探活前先看模型接口连不连得上（12-08）。
 *
 * 启动时 preflightAiExecutor 会真调一次 `claude -p`（120 秒超时）。断网时 claude 不报错、在里面重试到被杀，
 * worker 就以「就绪检查超时」退出，launchd 每 4 分钟拉起一次、一直起不来（12-07 / 12-08 每天 19:05 后断网半小时，
 * gateway 日志同时段满是 ENOTFOUND / ENETUNREACH）。所以先 DNS + TCP 连一下接口地址：连不上就跳过模型检查照常起，
 * 网好了领任务时照常调用；连得上才真调模型——欠费 / 未登录这类问题仍由真调暴露。
 * 只管 claude：codex / pi 的接口地址由各自 CLI 决定，这里猜不准，照旧真调。
 */
import { defaultUserAuthProbe, probeReachable } from './lark-user-auth-guard.mjs'

export const STARTUP_MODEL_PROBE_EXECUTORS = ['codex', 'pi', 'claude']
const DEFAULT_CLAUDE_API = 'https://api.anthropic.com'

/** 模型接口的 host / port；不知道的执行器返回 null（不做连通性探测）。 */
export const modelApiEndpoint = ({ executor, env = process.env }) => {
  if (executor !== 'claude') return null
  let url
  try {
    url = new URL(env.ANTHROPIC_BASE_URL || DEFAULT_CLAUDE_API)
  } catch {
    url = new URL(DEFAULT_CLAUDE_API)
  }
  return { host: url.hostname, port: Number(url.port) || (url.protocol === 'http:' ? 80 : 443) }
}

// 单测进程里不碰网络（同 defaultUserAuthProbe）。
const defaultProbe = process.env.NODE_TEST_CONTEXT ? defaultUserAuthProbe : ({ host, port }) => probeReachable({ host, port })

/** 决定启动时要不要真调模型：{ probeModel, offline? }，offline = { host, reason } 表示连不上、已跳过。 */
export const decideStartupModelProbe = async ({ executor, env = process.env, probe = defaultProbe }) => {
  if (!STARTUP_MODEL_PROBE_EXECUTORS.includes(executor)) return { probeModel: false }
  const endpoint = modelApiEndpoint({ executor, env })
  if (!endpoint) return { probeModel: true }
  const result = await probe(endpoint)
  return result?.ok ? { probeModel: true } : { probeModel: false, offline: { host: endpoint.host, reason: result?.reason || 'unknown' } }
}
