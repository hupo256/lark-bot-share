/**
 * aven 亲口许的下文（aven 12-09 E1，口径见 lib/lark-said-promise.mjs）——worker 侧：读一次。
 * 跑 commandType said_promise 的系统任务（gateway lib/lark-said-promise-flow 建）：拿他说的这句 + 被回的那条 + 事项键候选，
 * 按 judgment.md §5 原文（按标题抽，lib/lark-judgment-rules）让模型给 { promise, owes, project }，收口后回写 done（outcome.saidPromise）；
 * 登记在 gateway 收到回写时做（landSaidPromise）。模型档同分身判断（twin.judgeModel / judgeEffort，回落 claudeModel / high），单发、无工具。
 * 规则抽不到：不拿旧口径顶，回写 failed 写清缺哪节。
 */
import { callClaudeJson } from './lark-claude-json.mjs'
import { judgmentRuleGap, loadJudgmentText } from './lark-judgment-rules.mjs'
import { buildSaidPromisePrompt, saidReadingOf, saidReadingText } from './lark-said-promise.mjs'

/** 分身判断那一档的模型配置（同 lib/lark-twin-shadow / lib/lark-twin-dm-judge 的取法）。纯函数。 */
export const saidModelOf = (config = {}) => ({ model: config.twin?.judgeModel || config.claudeModel || null, effort: config.twin?.judgeEffort || 'high' })

/** 读一次（可注入 callModel / rule）。返回 { reading, usd }，规则缺失返回 { gap }。 */
export const readSaidPromise = async ({ spec, config = {}, deps = {} }) => {
  const rule = deps.rule || loadJudgmentText({ sections: [5], detail: [5] })
  const gap = judgmentRuleGap(rule)
  if (gap) return { gap }
  const prompt = buildSaidPromisePrompt({ said: spec.said, target: spec.target || null, candidates: spec.candidates || [], chased: spec.chased || [], openWaits: spec.openWaits || [], rule: rule.text })
  const call = () => (deps.callModel || callClaudeJson)({ prompt, ...saidModelOf(config) })
  // 回放里 8 条有 1 条模型回的 JSON 抠不出来、同一份提示重跑三次都好：抠不出 / 超时再跑一次；额度、限流（带 cause）不重跑。
  const out = await call().catch((error) => (error?.cause ? Promise.reject(error) : call()))
  return { reading: saidReadingOf(out?.json, { candidates: spec.candidates || [], openWaitIds: (spec.openWaits || []).map((w) => w.id) }), usd: Number(out?.usd) || 0 }
}

// worker 入口（lib/lark-ops-run runPreExecutionGates）：跑完报 done / failed，出口按交付物 said_promise 不说话。
export const runSaidPromiseTask = async ({ task, workerConfig, reportStatus, deps = {} }) => {
  const config = workerConfig?.localConfig || {}
  const report = (status, text, saidPromise = null) => reportStatus(status, text, undefined, undefined, undefined, { outcome: { kind: 'worker', summary: text, blockers: [], nextStep: null, warnings: [], ...(saidPromise ? { saidPromise } : {}) } })
  if (!task?.saidPromise?.said?.text) return report('failed', '读法任务缺 aven 说的那句，没读')
  try {
    const { gap, reading, usd } = await readSaidPromise({ spec: task.saidPromise, config, deps })
    if (gap) return report('failed', `规则缺失，没读：${gap}`)
    const text = `aven 亲口说的一句：${saidReadingText(reading)}`
    console.log(`[lark-worker] ${task.id} ${text}（$${usd.toFixed(3)}）`)
    return report('done', text, reading)
  } catch (error) {
    return report('failed', `读 aven 亲口说的那句失败：${String(error?.message || error).slice(0, 200)}`)
  }
}
