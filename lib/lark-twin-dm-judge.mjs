/**
 * 私聊判断一次（aven 12-06 私聊草稿改进 A）：材料（lib/lark-twin-context judgeMaterialOf 的结果）+ 他知道的事（lib/lark-twin-dm-know）→ 私聊判断提示
 * （lib/lark-twin-prompts buildDmJudgePrompt）→ 模型 → 收口 + 打码。旁观判断（lib/lark-twin-shadow judgeOne）和他回了实情之后的重判（lib/lark-twin-ask）共用这一处。
 * 返回 { verdict, usd }；模型没给 JSON 抛错（调用方按判断失败记）。
 */
import { dirname } from 'node:path'

import { readPersona } from './lark-classify-prompt.mjs'
import { callClaudeJson } from './lark-claude-json.mjs'
import { resolveChatName } from './lark-cli.mjs'
import { loadPeople } from './lark-people-directory.mjs'
import { knownSecretsCache, redactDmText } from './lark-twin-dm.mjs'
import { dmKnowledgeOf } from './lark-twin-dm-know.mjs'
import { readTwinObservations } from './lark-twin-ledger.mjs'
import { buildDmJudgePrompt, normalizeVerdict } from './lark-twin-prompts.mjs'

// 真跑时的材料来源（他回了实情后的重判用，lib/lark-twin-ask；旁观判断用自己那份 REAL_DEPS 传进来）。
const knownSecrets = knownSecretsCache()
export const REAL_DM_JUDGE_DEPS = Object.freeze({
  persona: () => readPersona(),
  people: () => loadPeople(),
  observations: () => readTwinObservations(),
  chatName: (chatId) => resolveChatName(chatId),
  redact: (text) => redactDmText(text, { known: knownSecrets() }),
})

// 私聊判断模型写的几句（gist / draft / reason / followUp / ask，工作单里的 owes.todo / 等谁等什么）落盘前过一遍打码（私聊正文本身不存，aven 11-28）。
// subjects 是固定格式的事项键（lib/lark-subject-keys），不是正文，原样留。
const redactWaitFor = (waitFor, redact) => (waitFor ? { who: waitFor.who ? redact(waitFor.who) : waitFor.who, what: waitFor.what ? redact(waitFor.what) : waitFor.what, ...(waitFor.subjects ? { subjects: waitFor.subjects } : {}) } : waitFor)
const redactWorkOrder = (order, redact) => (order ? {
  ...order,
  waitFor: redactWaitFor(order.waitFor, redact),
  owes: order.owes ? { ...order.owes, todo: redact(order.owes.todo), waitFor: redactWaitFor(order.owes.waitFor, redact) } : order.owes,
} : order)
export const redactDmVerdict = (verdict, redact = (text) => text) => {
  const { gist, ask, followUp, workOrder, ...rest } = verdict
  return { ...rest, draft: redact(rest.draft), reason: redact(rest.reason), ...(followUp ? { followUp: redact(followUp) } : {}), ...(gist ? { gist: redact(gist) } : {}), ...(ask ? { ask: redact(ask) } : {}), ...(workOrder ? { workOrder: redactWorkOrder(workOrder, redact) } : {}) }
}

// material：{ before, ask, quoted, omitted, images, subjects, waitBlock, waitIds }（后三样：事项键候选和可能接的在等单，lib/lark-twin-shadow twinSubjectMaterial）；deps：persona / people / observations / redact / callModel / chatName / dmKnow（单测注入）。
export const judgeDm = async ({ record, material, config = {}, untilMs = Date.now(), principalFact = null, senderName = null, deps = {} }) => {
  const twin = config.twin || {}
  const redact = deps.redact || ((text) => text)
  const know = await (deps.dmKnow || dmKnowledgeOf)({ record, untilMs, config, deps: { observations: deps.observations, people: deps.people, chatName: deps.chatName, redact } })
  // 这条附的图（本地路径）：提示里列出来，判断那趟开只读 Read 去看（lib/lark-claude-json readDirs）。
  const images = material.images || []
  const prompt = buildDmJudgePrompt({ persona: deps.persona ? deps.persona() : '', senderName, before: material.before || [], ask: material.ask, quoted: material.quoted || [], omitted: material.omitted || 0, know, principalFact, images, subjects: material.subjects || [], waitBlock: material.waitBlock || '' })
  const out = await (deps.callModel || callClaudeJson)({ prompt, model: twin.judgeModel || config.claudeModel || null, effort: twin.judgeEffort || 'high', ...(images.length ? { readDirs: images.map((path) => dirname(path)) } : {}) })
  // 工作单的 at 记判的这一刻（untilMs：材料截到的时刻，就是这次判的时刻）。
  const raw = normalizeVerdict(out.json, { now: untilMs, subjectCandidates: material.subjects || [], waitIds: material.waitIds || null })
  if (!raw) throw new Error('判断结果不是 JSON')
  return { verdict: redactDmVerdict(raw, redact), usd: out.usd }
}
