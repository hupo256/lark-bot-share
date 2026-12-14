/**
 * 对接档要向后端问问题，却是执行器手写的、没有当天重放的证据（aven 11-24 PR-02679）：续同一会话让它按规则跑 api-evidence 生成，再交付。
 *
 * 那次执行器改完代码，在结果里手写了 apiDoc（两条问句，标题行没写依据、没附请求和出参）。证据闸（lib/lark-api-doc-shape apiDocEvidenceGap）
 * 到交付那一步才拦：执行器已经结束，整轮群回复（含给 Grant 的答复）都扣下，私信负责人的那句还是写给执行器的「先 run 再 render」，
 * 改成人话后读着像 bot 会接着去做，其实没有下文。做法：闸前移到回写前——执行器上下文都在，续同一会话让它写 case、check / run / render，
 * 把 render 出来的整份放回 apiDoc；最多一次，只 claude 有会话可续。补完仍过不了闸的，交付照旧扣下并私信负责人（lib/lark-delivery）。
 */

import { execAiExecutor } from './lark-ai-executor.mjs'
import { apiDocEvidenceGap, normalizeApiDoc } from './lark-api-doc-shape.mjs'
import { egressScopeOf } from './lark-egress-policy.mjs'
import { LARK_OUTBOUND_RULES, P2C_API_EVIDENCE_TOOL } from './lark-paths.mjs'

// 这一轮的对接档在向后端要东西（有 ask）却没有当天重放的证据：返回闸给的理由，否则 null。与交付时的闸同一口径（只在有 ask 时查）。
export const apiDocEvidenceOwed = (result) => {
  const apiDoc = normalizeApiDoc(result?.apiDoc)
  return apiDoc?.ask ? apiDocEvidenceGap(apiDoc.markdown) : null
}

export const buildApiDocEvidencePrompt = ({ project, reason }) => `你结果里的 apiDoc 要向后端问问题，但对接档是手写的，过不了证据闸：${String(reason || '').slice(0, 400)}
现在只补这一项，不改代码：
1. 按 ${LARK_OUTBOUND_RULES}「接口对接：md 对 md」那一节，给每条要问后端的问题在 ~/.prd-cache/${project}/api-evidence/cases/ 写一个 case（字段说明在 ${P2C_API_EVIDENCE_TOOL} 文件头；文档没定义的只能写成 question 问句，不在 YApi 的接口同样只能问）。
2. 依次跑 \`node ${P2C_API_EVIDENCE_TOOL} check ${project}\` → \`run ${project} --env <dev 或 test>\` → \`render ${project} --to <后端名> --name <需求简称> --preface <一句前情>\`。登录态失效先重登再跑（ptc 的 api-login.mjs）。
3. 把 render 生成的 ~/.prd-cache/${project}/对接-${project}-<日期>.md 全文原样放进 apiDoc.markdown，不改写；ask 按条数更新，askTo 照旧。没测成的条目不进文档；一条都没测成就 apiDoc 填 null，warnings 写一句卡在哪。
4. 按原来的结果格式整份重写结果文件，其余字段照旧。`

// 返回 true = 补上了（aiRun.result 已换成新的，apiDoc 过了闸或已撤掉）；false = 不欠 / 没需求号 / 没会话可续 / 补完仍不过 / 异常。exec 供单测注入。
export const runApiDocEvidencePass = async ({ task, aiRun, exec = execAiExecutor, ...execOptions }) => {
  const reason = apiDocEvidenceOwed(aiRun?.result)
  if (!reason || !task?.project || !aiRun.sessionId || aiRun.executor !== 'claude') return false
  console.warn(`[lark-worker] ${task.id} 对接档没有当天重放的证据，续会话让它跑 api-evidence 生成`)
  try {
    const pass = await exec({ ...execOptions, executor: aiRun.executor, promptText: buildApiDocEvidencePrompt({ project: task.project, reason }), resumeSessionId: aiRun.sessionId, egressScope: egressScopeOf(task) })
    if (!pass?.result || apiDocEvidenceOwed(pass.result)) return false
    aiRun.result = { ...aiRun.result, ...pass.result }
    return true
  } catch (error) {
    console.warn(`[lark-worker] ${task.id} 补对接档证据异常（交付时扣下并私信负责人）：${String(error?.message || error).slice(0, 160)}`)
    return false
  }
}
