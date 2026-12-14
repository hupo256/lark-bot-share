#!/usr/bin/env node
/**
 * 会话里记一条纠错（aven 11-16：他不在群里纠正 bot，要么截图私信 bot「纠错」，要么在会话里跟 Claude 说）。
 * 私信那条走 lib/lark-principal-channel 的纠错入口；会话里说的用这个脚本记进同一本纠错台账 runtime/lark-corrections.jsonl，
 * 日报的纠正率（lib/lark-twin-tally weeklyCorrectionRate，aven 12-09：只看、不再自动退回草稿道）两边一起算。只记账，不重答、不开修复单（会话里当场修）。
 *   node scripts/lark-twin-correct.mjs "<纠正的内容>" [--message <om_… 或消息链接>] [--severity major|minor]
 * --severity：major 说错事实 / 许了不该许的承诺 / 越权替他拍板；其余 minor（不给默认 minor）。
 * 不带 --message 的对不上哪条话（12-02 起不再按「之前 24 小时内最近一条」兜底）：不算进纠正率，日报列在「没对上的纠正」里。
 */
import { appendCorrection } from '../lib/lark-feedback-log.mjs'

export const SEVERITIES = Object.freeze(['major', 'minor'])

export const sessionCorrectionRecord = ({ text, message = null, severity = 'minor', now = Date.now() }) => {
  const ref = String(message || '').trim()
  const isLink = /^https?:\/\//.test(ref)
  return {
    at: new Date(now).toISOString(),
    id: `session-${now}`,
    from: 'session',
    text,
    body: text,
    links: isLink ? [ref] : [],
    messageIds: ref && !isLink ? [ref] : [],
    via: 'session',
    task: null,
    status: 'session',
    severity: SEVERITIES.includes(severity) ? severity : 'minor',
  }
}

// 参数：正文 + --message <值> + --severity <值>（两个都可选）。--severity 给了不认识的值返回 error。
export const parseArgs = (argv = []) => {
  const take = (flag) => {
    const at = argv.indexOf(flag)
    return at >= 0 ? { at, value: argv[at + 1] ?? null } : { at: -1, value: null }
  }
  const message = take('--message')
  const severity = take('--severity')
  const used = new Set([message, severity].filter((flag) => flag.at >= 0).flatMap((flag) => [flag.at, flag.at + 1]))
  const text = argv.filter((_, i) => !used.has(i)).join(' ').trim()
  if (severity.at >= 0 && !SEVERITIES.includes(severity.value)) return { error: `--severity 只认 ${SEVERITIES.join(' / ')}` }
  return { text, message: message.value, severity: severity.value || 'minor' }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2))
  if (args.error || !args.text) {
    console.error(`${args.error ? `${args.error}\n` : ''}用法：node scripts/lark-twin-correct.mjs "<纠正的内容>" [--message <om_… 或消息链接>] [--severity major|minor]`)
    process.exit(2)
  }
  const record = sessionCorrectionRecord(args)
  if (!appendCorrection(record)) {
    console.error('纠错台账没写进去')
    process.exit(1)
  }
  console.log(`记下了：${record.id}（${record.severity === 'major' ? '重' : '轻'}）${args.message ? `（对应 ${args.message}）` : '（没带 --message：对不上哪条话，不算进降级）'}`)
}
