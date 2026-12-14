#!/usr/bin/env node
/**
 * 观察账里的私聊行去掉正文（aven 11-23：私聊正文不进观察账，lib/lark-twin-dm）。新代码上线前落盘的私聊行还带着 text，跑这个清掉：
 * 先从正文里取需求号存成 requirements（对分找相关提交用），再删 text。群里 @aven 的行不动。
 *   node scripts/lark-twin-dm-scrub.mjs            只数，不写
 *   node scripts/lark-twin-dm-scrub.mjs --write    备份到 /tmp 后写回（原子写；写之前网关又追加的行原样带上）
 * 可以重复跑。
 */
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { larkTwinObservationsPath } from '../lib/lark-paths.mjs'
import { requirementIds } from '../lib/lark-twin-prompts.mjs'

// 一行（已解析）→ 去掉正文后的行；不是带正文的私聊行返回 null（不用改）。纯函数。
export const scrubDmRow = (row) => {
  if (row?.source !== 'p2p' || !('text' in row)) return null
  const { text, ...rest } = row
  const requirements = Array.isArray(row.requirements) ? row.requirements : requirementIds(text)
  return { ...rest, ...(requirements.length ? { requirements } : {}) }
}

// 整个文件的内容 → { content, p2p, changed }。读不了的行原样留着。纯函数。
export const scrubLedger = (content) => {
  let p2p = 0
  let changed = 0
  const lines = String(content).split('\n').map((line) => {
    if (!line) return line
    try {
      const row = JSON.parse(line)
      if (row?.source === 'p2p') p2p += 1
      const next = scrubDmRow(row)
      if (!next) return line
      changed += 1
      return JSON.stringify(next)
    } catch {
      return line
    }
  })
  return { content: lines.join('\n'), p2p, changed }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = larkTwinObservationsPath
  if (!existsSync(file)) {
    console.log(`没有观察账：${file}`)
    process.exit(0)
  }
  const before = readFileSync(file, 'utf8')
  const out = scrubLedger(before)
  console.log(`私聊行 ${out.p2p} 条，带正文要清的 ${out.changed} 条`)
  if (out.changed && process.argv.includes('--write')) {
    const backup = join(tmpdir(), `lark-twin-observations.backup-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}.jsonl`)
    copyFileSync(file, backup)
    // 这期间网关可能又追加了几行（只追加，前缀不变）：带上；前缀变了说明有别的改写，放弃这次。
    const now = readFileSync(file, 'utf8')
    if (!now.startsWith(before)) {
      console.error('观察账在这期间被改写了（不是纯追加），这次没写，再跑一遍')
      process.exit(1)
    }
    writeFileSync(`${file}.scrub.tmp`, out.content + now.slice(before.length), { mode: 0o600 })
    renameSync(`${file}.scrub.tmp`, file)
    console.log(`已写回，备份在 ${backup}`)
  }
}
