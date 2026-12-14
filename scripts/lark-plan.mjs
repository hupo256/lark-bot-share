#!/usr/bin/env node
// 会话定下的方案落档（aven 12-04 PR-02838，lib/lark-session-plan）：一条命令写 <PRD 缓存>/<需求号>/feedback/<日期>-<slug>.md，
// 再经档案共用库（清单 prd-archive 的 appendArchiveDelta，唯一写入点）在「定过的事」记一条、刷新 INDEX.md——bot 开工时两样都会看到。
//
//   node scripts/lark-plan.mjs --project PR-xxxxx --title "<方案标题>" --summary "<一句方案摘要>" (--file <方案.md> | --text "<正文>")
//                              [--slug <英文短名>] [--source msg:om_…]… [--supersedes <被推翻那条定过的事的 key>] [--session <会话 id>] [--force]
//
// 会话 id 同 lark-say --ask（--session > LARK_SESSION_ID > CLAUDE_CODE_SESSION_ID），只用来记「谁定的」。
// 同名文件已有、内容不同不覆盖（换 --slug 或加 --force）。推翻以前定过的事：--supersedes 写它的 key（INDEX 里看不到 key 就去 archive/decisions.jsonl 找）。
// 退出码：0 写了；1 没写成（原因在 stderr）；2 参数错。
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { P2C_ARCHIVE_LIB, importShared, prdCacheRoot } from '../lib/lark-paths.mjs'
import { sessionOfEnv } from '../lib/lark-session-inbox.mjs'
import { recordSessionPlan } from '../lib/lark-session-plan.mjs'

const USAGE = 'usage: lark-plan.mjs --project PR-xxxxx --title "<标题>" --summary "<一句摘要>" (--file <md> | --text "<正文>") [--slug <短名>] [--source msg:om_…]… [--supersedes <key>] [--session <id>] [--force]'
const VALUE_FLAGS = ['--project', '--title', '--summary', '--file', '--text', '--slug', '--source', '--supersedes', '--session']

// 参数（纯函数）→ { project, title, summary, file, text, slug, sources, supersedes, session, force } 或 { error }。
export const parsePlanArgs = (argv = []) => {
  const out = { sources: [], force: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--force') out.force = true
    else if (VALUE_FLAGS.includes(arg)) {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) return { error: `${arg} 后面要跟值` }
      if (arg === '--source') out.sources.push(value)
      else out[arg.slice(2)] = value
      i += 1
    } else return { error: `不认识的参数：${arg}` }
  }
  if (Boolean(out.file) === Boolean(out.text)) return { error: '--file / --text 给一个' }
  for (const key of ['project', 'title', 'summary']) if (!out[key]) return { error: `缺 --${key}` }
  return out
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parsePlanArgs(process.argv.slice(2))
  if (args.error) {
    console.error(`${args.error}\n${USAGE}`)
    process.exit(2)
  }
  const lib = await importShared(P2C_ARCHIVE_LIB).catch((error) => {
    console.error(`✗ 共用库 prd-archive 读不到：${String(error?.message || error).slice(0, 160)}`)
    process.exit(1)
  })
  const session = sessionOfEnv({ flag: args.session })
  const out = recordSessionPlan({
    cacheRoot: prdCacheRoot,
    id: args.project.toUpperCase(),
    title: args.title,
    summary: args.summary,
    body: args.file ? readFileSync(args.file, 'utf8') : args.text,
    slug: args.slug || null,
    sessionId: session?.id || null,
    sources: args.sources,
    supersedes: args.supersedes || null,
    force: args.force,
    lib,
  })
  if (!out.ok) {
    console.error(`✗ ${out.error}`)
    process.exit(1)
  }
  console.log(out.path)
  console.error(`✓ 方案已落档：${out.path}；定过的事 ${out.key}${out.added ? '' : '（和账里一样，没新记）'}${out.indexPath ? `，目录页 ${out.indexPath} 已刷新` : ''}。bot 之后开工的单都会带上`)
}
