#!/usr/bin/env node
/**
 * 本机起一轮 QA 用例实跑（不经飞书消息；和负责人私信「PR-xxxx 跑用例 <链接>」走同一套，lib/lark-qa-run.mjs）。
 *   node scripts/lark-qa-run.mjs <需求号> [用例文档链接]   # 没给链接按「<需求号> 测试用例」搜文档标题
 *   node scripts/lark-qa-run.mjs --list                    # 看各轮状态
 * 只写状态文件（runtime/lark-qa-run/<runId>.json，stage=new）；运行中的网关下一分钟排任务、私信「开跑」，之后照常推进到私信报告。
 * 同一需求还有没收口的轮就不起新的。
 */
import { readFileSync } from 'node:fs'

import { withPtcEnvs } from '../lib/lark-env-sites.mjs'
import { larkLocalConfigPath } from '../lib/lark-paths.mjs'
import { isProjectId } from '../lib/lark-project-id.mjs'
import { qaRunHeadline } from '../lib/lark-qa-cases.mjs'
import { listQaRuns, startQaRun } from '../lib/lark-qa-run.mjs'

const [first, docUrl] = process.argv.slice(2)
if (first === '--list') {
  for (const run of listQaRuns()) console.log(`${run.id}  ${run.stage}  ${run.stage === 'done' ? qaRunHeadline(run) : `${Math.min(run.nextBatch, run.batches.length)}/${run.batches.length} 批已排`}${run.reportUrl ? `  ${run.reportUrl}` : ''}`)
  process.exit(0)
}
if (!isProjectId(first || '')) {
  console.error('用法：node scripts/lark-qa-run.mjs <需求号> [用例文档链接] | --list')
  process.exit(2)
}
const projectId = first.toUpperCase()
const active = listQaRuns().find((run) => run.projectId === projectId && run.stage !== 'done')
if (active) {
  console.error(`${projectId} 还有没收口的轮：${active.id}（${active.stage}）`)
  process.exit(1)
}
const config = withPtcEnvs(JSON.parse(readFileSync(larkLocalConfigPath, 'utf8')))
const started = await startQaRun({ projectId, docUrl: docUrl || null, config })
if (started.error) {
  console.error(started.error)
  process.exit(1)
}
console.log(`已建 ${started.run.id}：${started.run.cases.length} 条、${started.run.batches.length} 批、最多 ${started.run.maxParallel} 批并行；网关下一分钟开跑并私信。`)
