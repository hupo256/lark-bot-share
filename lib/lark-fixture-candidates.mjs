/**
 * 回归题候选（aven 12-08，docs/plan/plan-fixture-audit-2026-12-08.md 第 6 节第 2 条）：记乌龙带了出洋相的那条（--message），
 * 当场把那次的原样输入冻结一份，修的人只补「那次错在哪个字段、对的是什么」，就能进题库（scripts/lark-fixture-candidate.mjs）。
 *   · 消息 id → 输入：出洋相的多是我们发出去的那条，先按发件簿换成它回的那条（taskId / anchor = 入站消息 id = 前台记录的 id）；
 *     前台记录（runtime/lark-front-shadow.jsonl，带 input 的才算，12-08 之前的没有）取这条最新一次；分身判断输入（lib/lark-twin-inputs）每个 id 取最新一次。
 *   · 冻结到 runtime/lark-fixture-candidates/<id>.json（不进仓库）：{ kind: 'front' | 'twin', frozenAt, incident, record }；已冻结的不覆盖。
 *   · 前台记录过 15 天就清了：乌龙当天记，才冻得到。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { readFrontRecords } from './lark-front-metrics.mjs'
import { listOutboxAll } from './lark-outbox.mjs'
import { larkFixtureCandidatesDir, larkFrontShadowPath } from './lark-paths.mjs'
import { readTwinInputs } from './lark-twin-inputs.mjs'

const LOOKBACK_MS = 16 * 86_400_000

const REAL_DEPS = {
  outbox: ({ sinceMs }) => listOutboxAll({ sinceMs }),
  frontRecords: () => (process.env.NODE_TEST_CONTEXT ? [] : readFrontRecords({ path: larkFrontShadowPath })),
  twinInputs: ({ ids }) => readTwinInputs({ ids }),
}

// 出洋相的那几条 → 要找输入的消息 id（自己 + 发件簿里它回的那条）。
export const inputIdsOf = ({ messageIds = [], outbox = [] }) => {
  const ids = new Set(messageIds.filter(Boolean))
  for (const entry of outbox) {
    if (!ids.has(entry.messageId)) continue
    for (const id of [entry.taskId, entry.anchor]) if (typeof id === 'string' && id.startsWith('om_')) ids.add(id)
  }
  return [...ids]
}

const latestBy = (rows, keyOf) => [...rows.reduce((map, row) => map.set(keyOf(row), row), new Map()).values()]
const fileNameOf = (id) => `${String(id).replace(/[^\w.-]+/g, '_')}.json`

/**
 * 冻结：返回 [{ id, kind, path, fresh }]（fresh=false 是以前就冻过的）。一条都找不到返回空数组，调用方说清「12-08 之前的 / 过了 15 天」。
 */
export const freezeCandidates = ({ messageIds = [], incident = {}, dir = larkFixtureCandidatesDir, now = Date.now(), deps: overrides = {} }) => {
  const deps = { ...REAL_DEPS, ...overrides }
  const ids = inputIdsOf({ messageIds, outbox: deps.outbox({ sinceMs: now - LOOKBACK_MS }) })
  if (!ids.length) return []
  const want = new Set(ids)
  const front = latestBy(deps.frontRecords().filter((row) => want.has(row?.id) && row.input), (row) => row.id).map((record) => ({ kind: 'front', id: record.id, record }))
  const twin = latestBy(deps.twinInputs({ ids }), (row) => row.id).map((record) => ({ kind: 'twin', id: record.id, record }))
  if (!front.length && !twin.length) return []
  mkdirSync(dir, { recursive: true })
  return [...front, ...twin].map(({ kind, id, record }) => {
    const path = join(dir, fileNameOf(id))
    if (existsSync(path)) return { id, kind, path, fresh: false }
    writeFileSync(path, `${JSON.stringify({ kind, frozenAt: new Date(now).toISOString(), incident: { ...incident, messageIds }, record }, null, 2)}\n`, { mode: 0o600 })
    return { id, kind, path, fresh: true }
  })
}

export const readCandidate = (id, { dir = larkFixtureCandidatesDir } = {}) => {
  const path = join(dir, fileNameOf(id))
  return existsSync(path) ? { path, ...JSON.parse(readFileSync(path, 'utf8')) } : null
}

export const listCandidates = ({ dir = larkFixtureCandidatesDir } = {}) => {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => name.endsWith('.json')).flatMap((name) => {
    try {
      return [{ path: join(dir, name), ...JSON.parse(readFileSync(join(dir, name), 'utf8')) }]
    } catch {
      return []
    }
  }).sort((a, b) => String(a.frozenAt).localeCompare(String(b.frozenAt)))
}
