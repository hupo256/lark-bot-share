/**
 * 本机定时跑 claude（aven 11-26：「这类 launchd 的功能应该封装一下，以后可能会经常有类似的定时任务」）。
 * 会话里的定时（CronCreate）只活在当前会话、关了就没；云端定时读不到本机的审计 / 日志。这里用 launchd：会话关了照跑，
 * 合盖睡过了点，醒来 launchd 会补跑一次。命令行见 scripts/claude-at.mjs，本文件是纯逻辑（时间、plist、要不要跑、私信正文）。
 *
 * 一个任务一个目录 runtime/claude-at/<名字>/：job.json（怎么跑、什么时候、跑过几次）、prompt.md（给 claude 的话）、runs/<时间>.md（每次的输出）。
 * launchd 用 com.acme.claude-at.<名字>，外壳复用 runtime/launchd-node.sh（注入 claude 凭据 / PATH / TMPDIR，worker 跑 claude 也是它）。
 * 跑完私信负责人（出口 sendPrincipalNote，kind=scheduled_check）：结论前 SUMMARY_MAX 字 + 全文路径。
 * 一次性的（--at）跑完自己卸掉；launchd 的日历不带年份，所以到点还要核一下日期，没到不跑。
 */

export const LABEL_PREFIX = 'com.acme.claude-at.'
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,23}$/
export const SUMMARY_MAX = 3000
// 默认只读：读 / 搜文件 + 这些 Bash 命令前缀（lib/lark-claude-args 的只读清单之外，定时检查常用的看目录 / 数行 / 看日志尾）。
export const EXTRA_READ_COMMANDS = Object.freeze(['ls', 'wc', 'head', 'tail'])

const pad = (n) => String(n).padStart(2, '0')
const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/

// 时间写法 → { kind, ... }：--at "2026-11-27 10:07"（一次，本机时区）/ --daily 10:07 / --weekdays 10:07。不合法抛错。纯函数。
export const parseSchedule = ({ at = null, daily = null, weekdays = null }) => {
  const given = [at, daily, weekdays].filter(Boolean)
  if (given.length !== 1) throw new Error('时间要且只能给一种：--at "YYYY-MM-DD HH:MM" / --daily HH:MM / --weekdays HH:MM')
  if (at) {
    const m = String(at).trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T]([01]?\d|2[0-3]):([0-5]\d)$/)
    if (!m) throw new Error(`--at 写成 "YYYY-MM-DD HH:MM"：${at}`)
    const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]))
    if (date.getMonth() !== Number(m[2]) - 1 || date.getDate() !== Number(m[3])) throw new Error(`--at 日期不存在：${at}`)
    return { kind: 'once', at: date.toISOString() }
  }
  const text = daily || weekdays
  const m = String(text).trim().match(HHMM)
  if (!m) throw new Error(`时间写成 HH:MM：${text}`)
  return { kind: daily ? 'daily' : 'weekdays', hour: Number(m[1]), minute: Number(m[2]) }
}

// launchd 的 StartCalendarInterval（日历不带年份）。纯函数。
export const calendarOf = (schedule) => {
  if (schedule.kind === 'once') {
    const date = new Date(schedule.at)
    return [{ Month: date.getMonth() + 1, Day: date.getDate(), Hour: date.getHours(), Minute: date.getMinutes() }]
  }
  if (schedule.kind === 'daily') return [{ Hour: schedule.hour, Minute: schedule.minute }]
  return [1, 2, 3, 4, 5].map((Weekday) => ({ Weekday, Hour: schedule.hour, Minute: schedule.minute }))
}

export const describeSchedule = (schedule) => {
  if (schedule.kind === 'once') {
    const d = new Date(schedule.at)
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} 一次`
  }
  return `${schedule.kind === 'daily' ? '每天' : '工作日'} ${pad(schedule.hour)}:${pad(schedule.minute)}`
}

const xml = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const plistValue = (value, indent) => {
  const sp = '  '.repeat(indent)
  if (Array.isArray(value)) return `${sp}<array>\n${value.map((item) => plistValue(item, indent + 1)).join('\n')}\n${sp}</array>`
  if (value && typeof value === 'object') {
    return `${sp}<dict>\n${Object.entries(value).map(([key, item]) => `${sp}  <key>${xml(key)}</key>\n${plistValue(item, indent + 1)}`).join('\n')}\n${sp}</dict>`
  }
  if (typeof value === 'number') return `${sp}<integer>${value}</integer>`
  if (typeof value === 'boolean') return `${sp}<${value}/>`
  return `${sp}<string>${xml(value)}</string>`
}

// plist 正文：外壳 launchd-node.sh → node scripts/claude-at.mjs fire <名字>。PATH 同 worker 的 plist。纯函数。
export const buildPlist = ({ name, schedule, wrapper, script, cwd, logPath, path }) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${plistValue({
  Label: `${LABEL_PREFIX}${name}`,
  ProgramArguments: [wrapper, script, 'fire', name],
  WorkingDirectory: cwd,
  EnvironmentVariables: { PATH: path },
  StartCalendarInterval: calendarOf(schedule),
  ProcessType: 'Background',
  StandardOutPath: logPath,
  StandardErrorPath: logPath,
}, 0)}
</plist>
`

// launchd 叫醒时要不要跑：停了 / 跑完的一次性不跑；一次性没到点不跑（日历不带年份，明年同一天也会叫）。纯函数。
export const shouldFire = (job, now = Date.now()) => {
  if (job.status !== 'active') return { fire: false, reason: `状态是 ${job.status}` }
  if (job.schedule.kind === 'once' && now < Date.parse(job.schedule.at) - 60_000) return { fire: false, reason: `没到点（${describeSchedule(job.schedule)}）` }
  return { fire: true, reason: null }
}

// claude 的参数：只读（默认）= dontAsk + 读文件工具 + 只读 Bash 前缀；full = 跳过权限。提示从 stdin 喂。纯函数。
export const claudeArgsOf = ({ access = 'read', readCommands = [], addDirs = [], model = null }) => [
  '-p',
  // stream-json 而不是 text（aven 12-06 three-1206 私信里前后两段结论）：会话里有后台子 agent 时一次运行会出好几个 result，
  // text 把每轮的结论首尾拼起来（「子 agent 还在跑」那段旧进度也在里面）；按事件流只取最后一个 result（finalResultOf）。
  '--output-format', 'stream-json', '--verbose',
  ...(model ? ['--model', model] : []),
  ...(access === 'full'
    ? ['--dangerously-skip-permissions']
    : ['--permission-mode', 'dontAsk', '--tools', 'Read,Grep,Glob,Bash', '--allowedTools', ['Read', 'Grep', 'Glob', ...readCommands.map((command) => `Bash(${command}:*)`)].join(',')]),
  // --add-dir 是变长参数，放最后（提示走 stdin，后面没有位置参数）。
  ...(addDirs.length ? ['--add-dir', ...addDirs] : []),
]

// claude 子进程的 stream-json 输出 → 最后一个 result 的正文（中途几轮的结论都丢掉，只要收尾那句）；一个 result 都没有
//（超时被杀 / 半路崩了）退回 assistant 各段文字拼起来，免得私信里什么都没有。坏行跳过。纯函数。
export const finalResultOf = (stream = '') => {
  const events = String(stream).split('\n').flatMap((line) => {
    try { return line.trim() ? [JSON.parse(line)] : [] } catch { return [] }
  })
  const results = events.filter((event) => event?.type === 'result' && typeof event.result === 'string')
  if (results.length) return results.at(-1).result.trim()
  return events.filter((event) => event?.type === 'assistant')
    .flatMap((event) => (event.message?.content || []).filter((block) => block?.type === 'text').map((block) => block.text))
    .join('\n\n').trim()
}

// 运行里自己私信过负责人（提示让它「做完私信 aven 总结」，lark-say --principal 发的）就不再补发「跑完了」那条（aven 12-06：两条重复汇报）。
// 认法只看结构：claude-at 起子进程时带环境变量 CLAUDE_AT_RUN_ENV=<运行 id>，lark-say --principal 把它记进发件簿那行的 about（runTagOf），
// 这里按 about 找真发出去的（有 message_id、没被闸拦）。同时段 worker 发的别的私信不带这个标，不算。纯函数。
export const CLAUDE_AT_RUN_ENV = 'LARK_CLAUDE_AT_RUN'
export const runTagOf = (runId) => `claude-at:${runId}`
export const selfNotifiedOf = ({ entries = [], runId }) =>
  Boolean(runId) && entries.some((entry) => entry?.messageId && !entry.gated && Array.isArray(entry.about) && entry.about.includes(runTagOf(runId)))

const minutes = (ms) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} 秒` : `${Math.round(ms / 60_000)} 分钟`)
// 跑完私信的正文：没跑成说原因；跑成了给结论（超长截断）+ 全文路径。纯函数。
export const noteTextOf = ({ job, ok, output = '', error = null, durationMs = 0, runPath }) => {
  const title = job.title || job.name
  if (!ok) return `定时任务「${title}」没跑成（${minutes(durationMs)}）：${String(error || '原因不明').slice(0, 300)}\n日志：${runPath}`
  const body = String(output || '').trim() || '（claude 没有输出）'
  const clipped = body.length > SUMMARY_MAX ? `${body.slice(0, SUMMARY_MAX)}\n…（后面还有 ${body.length - SUMMARY_MAX} 字）` : body
  return `定时任务「${title}」跑完了（${minutes(durationMs)}）\n\n${clipped}\n\n全文：${runPath}`
}
