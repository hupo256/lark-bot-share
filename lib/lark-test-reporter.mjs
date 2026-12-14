/**
 * node --test 的附加报告器（排空重启自检用，lib/lark-drain-restart runSelfTests；aven 12-02 测试增长记账）：
 * 自检是一个 node --test 跑全部文件，spec 输出里没有逐文件的数，这个报告器另写一份逐文件的到文件里，给 lib/lark-test-growth 记账。
 * 输出一行 JSON：{ files: { <文件名>: { tests, fail, ms } } }——tests / fail 取该文件的 test:summary；ms 是该文件顶层用例耗时之和
 *（不含 import 时间，不是那个文件的墙钟；scripts/test-all.mjs 那边记的才是真墙钟）。
 * 只由 node --test 子进程按路径加载，常驻进程不 import。
 */
import { basename } from 'node:path'

export default async function* testRunReporter(source) {
  const files = {}
  const of = (file) => (files[basename(file)] ||= { tests: 0, fail: 0, ms: 0 })
  for await (const event of source) {
    const data = event.data || {}
    if (!data.file) continue
    if (event.type === 'test:summary') Object.assign(of(data.file), { tests: data.counts?.tests || 0, fail: data.counts?.failed || 0 })
    else if ((event.type === 'test:pass' || event.type === 'test:fail') && data.nesting === 0) of(data.file).ms += Number(data.details?.duration_ms) || 0
  }
  yield `${JSON.stringify({ files })}\n`
}
