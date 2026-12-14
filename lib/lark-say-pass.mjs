/**
 * 执行器写的 say 说了环境现状（asserts=true）却站不住（lib/lark-report-render unsupportedSay：没写依据 / 本轮没实测 / 条目被降成待验证 / 打错环境）：
 * 续同一会话让它把这一句重写一次——不由代码删字、不由别的模型改（不变式 4）。重写后仍站不住的，回写时 buildOutcome 收回不用
 *（出口按没写 say 处理：结构化结果拼成事实草稿、按说话方式改写）。只 claude 有会话可续。
 */

import { execAiExecutor } from './lark-ai-executor.mjs'
import { egressScopeOf } from './lark-egress-policy.mjs'
import { checkEnvTarget } from './lark-env-target.mjs'
import { needsTestedEvidence, normalizeReport, normalizeSay, unsupportedSay } from './lark-report-render.mjs'

export const buildSayRewritePrompt = ({ text, reason }) => `你结果里 say.text「${String(text || '').slice(0, 200)}」说了环境的现状（asserts=true），但${reason}。现在只改这一句：
1. 不再查、不改任何代码 / 文档，用你已经查到的。
2. 按原来的结果格式整份重写结果文件，其余字段照旧；say.text 不下这个结论，照实说现在知道的（没在那个环境实测过就说没测、还差什么），asserts / source 照实填。`

// 这份结果的 say 站不站得住：返回理由或 null。evidence 同回写时的口径（会话里的探针 / 页面调用 + 代码按用例账跑的那轮）。纯函数。
export const sayGap = ({ task, result, evidence, envSites = null }) => unsupportedSay({
  say: normalizeSay(result?.say),
  report: normalizeReport(result?.report),
  evidence,
  strict: needsTestedEvidence(task),
  envCheck: checkEnvTarget({ targets: task?.envTargets || [], envSites, evidence }),
})

// 返回 true = 重写过（aiRun.result.say 已换成新的）；false = 站得住 / 没写 / 没会话可续 / 重写失败。evidenceOf 每次现算（重写会续进同一份会话记录）。
export const runSayEvidencePass = async ({ task, aiRun, evidenceOf, envSites = null, exec = execAiExecutor, ...execOptions }) => {
  if (!aiRun?.result?.say) return false
  const reason = sayGap({ task, result: aiRun.result, evidence: evidenceOf(), envSites })
  if (!reason || !aiRun.sessionId || aiRun.executor !== 'claude') return false
  console.warn(`[lark-worker] ${task.id} 群里那句说了环境现状却站不住（${reason}），续会话重写一次`)
  try {
    const pass = await exec({ ...execOptions, executor: aiRun.executor, promptText: buildSayRewritePrompt({ text: aiRun.result.say?.text, reason }), resumeSessionId: aiRun.sessionId, egressScope: egressScopeOf(task) })
    if (!normalizeSay(pass?.result?.say)) return false
    aiRun.result = { ...aiRun.result, say: pass.result.say }
    return true
  } catch (error) {
    console.warn(`[lark-worker] ${task.id} 重写那句异常（回写时按凭据规则收回不用）：${String(error?.message || error).slice(0, 160)}`)
    return false
  }
}
