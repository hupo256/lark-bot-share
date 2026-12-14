/**
 * 分身判断的原样输入（aven 12-08，docs/plan/plan-fixture-audit-2026-12-08.md 第 6 节第 3 条）：出了乌龙能把那次喂给模型的材料原样冻结成题。
 *   · 群里逐条判（lib/lark-twin-shadow judgeOne）：buildJudgePrompt 的参数（人设除外，人设是本机文件、回放时现读），id = 判的那条消息。
 *   · 资料包每一轮（lib/lark-twin-pack-run）：这一轮用的那份提示的变量 + 包里窗口内的消息 id，id = 「包#轮次」。
 *   · 私聊的不存（真实私聊不落这份、更不进仓库；私聊判断另有打码存法，lib/lark-twin-dm-judge）。
 *   · 一行一条：{ at, kind: 'judge' | 'pack', id, chatId, messageIds, input }；gateway 的清扫定时器按 at 留 15 天（lib/lark-retention TWIN_INPUTS_KEEP_DAYS，同前台记录）。
 * 冻结成候选题在 lib/lark-fixture-candidates，这里只管存和读。
 */
import { append, readJsonl, resolvePath } from './lark-feedback-log.mjs'
import { larkTwinInputsPath } from './lark-paths.mjs'

const pathOf = (path) => resolvePath(path, larkTwinInputsPath, 'LARK_TWIN_INPUTS_PATH')

// 存一条；私聊（source=p2p）一律不存。存不上不影响判断（返回 false）。
export const appendTwinInput = ({ kind, id, chatId = null, source = null, messageIds = [], input = {}, now = Date.now(), path = null, log = console.warn }) => {
  if (source === 'p2p' || !kind || !id) return false
  const ids = [...new Set([id, ...messageIds].filter((value) => typeof value === 'string' && value.startsWith('om_')))]
  return append(pathOf(path), { at: new Date(now).toISOString(), kind, id, chatId, messageIds: ids, input }, log)
}

// 读：带 ids 的只回沾上这些消息的（按 id 或 messageIds），按时间先后。
export const readTwinInputs = ({ ids = null, sinceMs = 0, path = null } = {}) => {
  const rows = readJsonl(pathOf(path), sinceMs)
  if (!ids) return rows
  const want = new Set(ids)
  return rows.filter((row) => want.has(row.id) || (row.messageIds || []).some((messageId) => want.has(messageId)))
}

// 逐条判的那份输入：buildJudgePrompt 的参数去掉人设。
export const judgeInputOf = ({ persona, ...args } = {}) => args
