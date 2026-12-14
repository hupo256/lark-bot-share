/**
 * 实战反馈记账（aven 11-05，docs/plan/plan-iteration-2026-11-05.md 批 1.2 / 1.3）。不再离线回放，改靠线上反馈驱动修复，
 * 两本账都是 jsonl 追加写（同步、无子进程，gateway 纯度闸放行）：
 *   纠错清单 runtime/lark-corrections.jsonl：负责人私信「纠错 …」/「这条不对：<消息链接或 id> …」一条一行，带当时能对上的任务快照，
 *     攒一批集中分诊修；修过的样本进分类回归集（批 1.4）。
 *   决策日志 runtime/lark-decisions.jsonl：负责人在私信主通道对 bot 的每次拍板（放行草稿 / 改了再发 / 不做 / 续跑 / 指示）一条一行，
 *     是「像不像他」的数据底座（批 4：直接采纳率 = 放行 ÷（放行 + 改了再发））。
 * node --test 下没指定路径就不落盘（同发件簿口径），免得单测写进真实运行态。记账失败只记日志，绝不挡私信处理。
 */
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'

import { larkCorrectionsPath, larkDecisionsPath } from './lark-paths.mjs'

// 三个小件（路径兜底 / 追加一行 / 按时间读）给同类的 jsonl 账本共用（观察账 lib/lark-twin-ledger 也用）。
export const resolvePath = (path, fallback, envKey) => {
  if (path) return path
  if (process.env[envKey]) return process.env[envKey]
  if (process.env.NODE_TEST_CONTEXT) return null
  return fallback
}

export const append = (path, record, log) => {
  if (!path) return false
  try {
    appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    return true
  } catch (error) {
    log(`[lark-feedback] 记账写失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
    return false
  }
}

export const readJsonl = (path, sinceMs) => {
  if (!path || !existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try {
      const record = JSON.parse(line)
      return Date.parse(record.at || '') >= sinceMs ? [record] : []
    } catch {
      return []
    }
  })
}

// 只追加的 jsonl 反复整份读（分身旁观事件，30 秒一轮好几处读，11-29 复查 F5）：按路径缓存已解析的行。
// 文件没变（inode / 大小 / mtime 都一样）直接用缓存；只是变长了、已读那段的开头和末尾还对得上，就只读新追加的那段（只收到最后一个换行为止，
// 写到一半的行下次再读）；变短了、换了文件（清扫改名重写）、对不上，整份重读。返回 at >= sinceMs 的记录（新数组，调用方随便筛）。
const jsonlCache = new Map()
const MARK_BYTES = 64
const readRange = (path, start, end) => {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(Math.max(0, end - start))
    const n = readSync(fd, buf, 0, buf.length, start)
    return buf.subarray(0, n)
  } finally {
    closeSync(fd)
  }
}
const parseLines = (text) => text.split('\n').filter(Boolean).flatMap((line) => {
  try {
    return [JSON.parse(line)]
  } catch {
    return []
  }
})
// 读到哪为止：最后一个换行；换行之后那段要是一条完整的 JSON（手写 / 测试写的文件末尾没换行）也算读完。
const completeEnd = (buf) => {
  const end = buf.lastIndexOf(0x0a) + 1
  if (end === buf.length) return end
  try {
    JSON.parse(buf.subarray(end).toString('utf8'))
    return buf.length
  } catch {
    return end
  }
}
const marksOf = (path, offset) => [readRange(path, 0, Math.min(MARK_BYTES, offset)).toString('base64'), readRange(path, Math.max(0, offset - MARK_BYTES), offset).toString('base64')].join('|')
export const readJsonlCached = (path, sinceMs = 0) => {
  if (!path || !existsSync(path)) {
    jsonlCache.delete(path)
    return []
  }
  const pick = (records) => records.filter((record) => Date.parse(record?.at || '') >= sinceMs)
  let st
  try {
    st = statSync(path)
  } catch {
    return []
  }
  const hit = jsonlCache.get(path)
  if (hit && hit.ino === st.ino && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return pick(hit.records)
  if (hit && hit.ino === st.ino && st.size > hit.offset && marksOf(path, hit.offset) === hit.marks) {
    const chunk = readRange(path, hit.offset, st.size)
    const end = completeEnd(chunk)
    const records = [...hit.records, ...parseLines(chunk.subarray(0, end).toString('utf8'))]
    const offset = hit.offset + end
    jsonlCache.set(path, { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, offset, marks: marksOf(path, offset), records })
    return pick(records)
  }
  const raw = readFileSync(path)
  const end = completeEnd(raw)
  const records = parseLines(raw.subarray(0, end).toString('utf8'))
  jsonlCache.set(path, { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, offset: end, marks: marksOf(path, end), records })
  return pick(records)
}

// ── 纠错入口 ───────────────────────────────────────────────

// 固定命令只认「纠错」开头（纠错：/ 纠错 / 【纠错】，bot 告诉过他的写法）。不带前缀的「这条不对 <链接>」「你刚才说错了，应该是…」
// 交分类器读成 command=correct（lib/lark-intake-commands），落地走同一个纠错处理（lib/lark-principal-channel handlePrincipalCorrection）；
// 单说「不对，应该是 508 账号」是对上一条通知的补料，分类器不填 correct。11-21 前靠「这条 / 那个 … 不对 / 错了」开头的指代正则（DEICTIC_WRONG_RE）认。
const CORRECTION_PREFIX_RE = /^[【\[]?\s*纠错\s*[】\]]?\s*[:：，,\s]*/
const MESSAGE_ID_RE = /\bom_[A-Za-z0-9]+/g
const LINK_RE = /https?:\/\/[^\s，。,）)】]+/g

// 纠错的正文 + 点名的消息（链接 / om_ id，结构）：固定命令去掉前缀后的部分，或分类器认出的纠错原话整句。
export const correctionParts = (text) => {
  const value = String(text || '').replace(/@[^\s@]+/g, ' ').trim()
  return { body: value, links: value.match(LINK_RE) || [], messageIds: [...new Set(value.match(MESSAGE_ID_RE) || [])] }
}

export const parseCorrection = (text) => {
  const value = String(text || '').replace(/@[^\s@]+/g, ' ').trim()
  if (!CORRECTION_PREFIX_RE.test(value)) return null
  const parts = correctionParts(value)
  const body = value.replace(CORRECTION_PREFIX_RE, '').trim()
  return body ? { ...parts, body } : null
}

const clip = (text, max) => {
  const value = String(text || '').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

// 纠错当时能对上的任务快照：分诊时任务库早清了（24 小时），这里留够定位的东西。
export const taskSnapshot = (task) => (task ? {
  id: task.id,
  chatId: task.chatId || null,
  chatName: task.chatName || null,
  status: task.status || null,
  deliverable: task.contract?.deliverable || null,
  decision: task.intake?.classification?.decision || null,
  operator: task.operator || null,
  createdAt: task.createdAt || null,
  text: clip(task.text, 1500),
  result: clip(task.outcome?.text || task.result, 1500),
} : null)

// severity：major 重 / minor 轻（aven 12-02，分身降级按它分，lib/lark-twin-tally）；没有不写（读时按重算）。replyTo：纠错时引用的那条消息（按结构归到那条话）。
export const correctionRecordOf = ({ msg, parsed, task = null, via = null, severity = null, now = Date.now() }) => ({
  at: new Date(now).toISOString(),
  id: msg.messageId || null,
  from: msg.senderOpenId || null,
  text: clip(msg.text, 2000),
  body: parsed.body,
  links: parsed.links,
  messageIds: parsed.messageIds,
  via, // 任务怎么对上的：message（链接 / id 点名）/ reply（引用了 bot 的私信）/ null（没对上，分诊时按链接再查）
  task: taskSnapshot(task),
  status: 'open',
  ...(msg.replyToDirect ? { replyTo: msg.replyToDirect } : {}),
  ...(severity === 'major' || severity === 'minor' ? { severity } : {}),
})

export const appendCorrection = (record, { path = null, log = console.warn } = {}) => append(resolvePath(path, larkCorrectionsPath, 'LARK_CORRECTIONS_PATH'), record, log)
export const readCorrections = ({ path = null, sinceMs = 0 } = {}) => readJsonl(resolvePath(path, larkCorrectionsPath, 'LARK_CORRECTIONS_PATH'), sinceMs)

// ── 决策日志 ───────────────────────────────────────────────

// kind：release（「就这样回」放行草稿 = 直接采纳）/ revise（草稿扣着时给了别的指示 = 改了再发）/ decline（不做 / 归别人，结单）/
// resume（挂起单续跑）/ instruct（对在答 / 答过的单下指示）/ correct（纠错：已发出的结论不对，当场重答）。
export const DECISION_KINDS = Object.freeze(['release', 'revise', 'decline', 'resume', 'instruct', 'correct'])

export const decisionRecordOf = ({ kind, msg, task, draft = null, now = Date.now() }) => ({
  at: new Date(now).toISOString(),
  kind,
  messageId: msg?.messageId || null,
  text: clip(msg?.text, 1000),
  taskId: task?.id || null,
  chatId: task?.chatId || null,
  summary: clip(task?.summary, 120),
  status: task?.status || null,
  ...(draft ? { draft: clip(draft, 1500) } : {}),
})

export const appendDecision = (record, { path = null, log = console.warn } = {}) => append(resolvePath(path, larkDecisionsPath, 'LARK_DECISIONS_PATH'), record, log)
export const readDecisions = ({ path = null, sinceMs = 0 } = {}) => readJsonl(resolvePath(path, larkDecisionsPath, 'LARK_DECISIONS_PATH'), sinceMs)

// 直接采纳率：放行 ÷（放行 + 改了再发）；两样都没有为 null（不编 0%）。
export const adoptionOf = (decisions = []) => {
  const release = decisions.filter((d) => d.kind === 'release').length
  const revise = decisions.filter((d) => d.kind === 'revise').length
  return { release, revise, rate: release + revise ? release / (release + revise) : null }
}
