/**
 * 只报不用他动手的私信攒到日报里发（aven 12-08「通知也合成每天一条」：7 天私信他 430 条，重启上线 69、体检 23、bug 轮询切档 16……条条单发）。
 * 哪几种攒只在 lib/lark-group-phases DAILY_KINDS 定；出口 sendPrincipalNote 遇到这几种不当场发，记进这份队列（runtime/lark-principal-daily.jsonl），
 * 19:00 日报（lib/lark-daily-report）列上一份日报之后攒下的，按种类各列前几条的第一行。出了事 / 要他动手的那几种不在表里，照旧当场发。
 * 同一个幂等键只记一次（和出口闸同口径：重复调用不重复列）。
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { larkRuntimeDir } from './lark-paths.mjs'

export const principalDailyPath = () => join(larkRuntimeDir, 'lark-principal-daily.jsonl')

export const readDeferred = ({ sinceMs = 0, untilMs = Infinity, path = principalDailyPath() } = {}) => {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  }).filter((row) => {
    const at = Date.parse(row.at || '')
    return at >= sinceMs && at < untilMs
  })
}

// 记一条。返回 { ok: true, deferred: true, repeated? }。
export const deferNote = ({ kind, text, key = null, taskId = null, now = Date.now(), path = principalDailyPath() }) => {
  if (key && readDeferred({ sinceMs: now - 7 * 24 * 3_600_000, path }).some((row) => row.key === key)) return { ok: true, deferred: true, repeated: true }
  appendFileSync(path, `${JSON.stringify({ at: new Date(now).toISOString(), kind, key, taskId, text: String(text || '') })}\n`)
  return { ok: true, deferred: true }
}

const KIND_TEXT = { deploy_notice: 'bot 重启上线', doctor: '体检', bug_watch_info: 'bug 轮询', self_fix_report: '自修单', project_chat: '项目群绑定', twin_listen: '听群', wave_regress: '发版后跑历史用例（只记不拦）' }
const PER_KIND = 5
const firstLine = (text) => {
  const line = String(text || '').split('\n').map((item) => item.trim()).find(Boolean) || ''
  return line.length > 90 ? `${line.slice(0, 90)}…` : line
}
const hhmm = (iso) => new Date(iso).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' })

// 日报那一节：没有就不出（返回 null）。
export const deferredSection = ({ rows = [] }) => {
  if (!rows.length) return null
  const byKind = new Map()
  for (const row of rows) byKind.set(row.kind, [...(byKind.get(row.kind) || []), row])
  return [
    `通知（${rows.length} 条，都不用你动手）：`,
    ...[...byKind].flatMap(([kind, items]) => [
      `${KIND_TEXT[kind] || kind}（${items.length}）`,
      ...items.slice(-PER_KIND).map((row) => `- ${hhmm(row.at)} ${firstLine(row.text)}`),
      ...(items.length > PER_KIND ? [`- …更早的 ${items.length - PER_KIND} 条略`] : []),
    ]),
  ]
}
