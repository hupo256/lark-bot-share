/**
 * acme 日报的生成与私发（只给 worker：要跑 git 子进程；aven 11-02「acme 日报的先私发我」）。不跑模型，各节全由脚本算：
 *   1. 今天 bot 经手的事：任务库里今天建的 / 今天了结的，按群分组计数（做完 / 答了 / 没做成 / 在等 / 还在跑），没做成和在等的逐条列；
 *   2. 乌龙：bot 今天出的洋相（不够 AI / 低级 bug）+ 解决方案 + 上没上线（lib/lark-incident-log，aven 11-18），只在私发负责人那份里；
 *   3. （bug 表那节 aven 12-01 去掉了：日报不再列「我名下」的 bug 计数）；
 *   4. acme-web 今天的提交：origin/test · pre · online 上今天的提交（只读本地远端引用，不 fetch），test 今天的提交还有几个没进 pre / online；
 *      aven 11-18 先不要了，配置 dailyReport.commits=true 才带；
 *   5. 等你决定的：直接复用 09:30 汇总的 collectDigest（同一份数据）；
 *   6. 线上指标：准 / 快 / 省 / 反馈（lib/lark-live-scorecard，批 1.1），只在私发负责人那份里；
 *      后面跟「分身今天以你的名义发了什么」（lib/lark-twin-daily，aven 11-28）：逐条清单 + 纠正 / 又接话 / 草稿放行，那天没有代发 / 草稿就不出；
 *   7. 抽查：那天的待确认文档、验退重查、档案推翻旧拍板（lib/lark-daily-spotcheck，aven 11-26），只在私发负责人那份里、没有就不出；
 *   1b. 许了下文的（按事项认的在等单，lib/lark-subject-waits，aven 12-09 E3）：到期没等到的结掉那天在任务节列一行「许了 X、还在等 Y、等了几天」；
 *       私发那份另有一行兑现率（那天了结的按事项登记的在等单里，等到了、接着回过原话题的 / 全部），数从任务库里在等单自己的字段算；
 *   9. 通知：只报不用他动手的私信（重启上线 / 体检 / bug 轮询切档…，lib/lark-group-phases DAILY_KINDS）不当场发，上一份日报之后攒下的列在这里（aven 12-08），只在私发负责人那份里、没有就不出；
 *   8. 测试增长：每周第一份（平常是周一那份）带一行，一周净增超 100 另私信一次（lib/lark-test-growth，aven 12-02），只在私发负责人那份里、只报不拦。
 * 读不到的节只说一句读不到，不挡日报。发送走负责人私信出口 sendPrincipalNote，定时那份幂等键 daily-YYYYMMDD；
 * 发出去之后才记账（runtime/lark-daily-report-state.json）。调度在 lib/lark-daily-schedule.mjs（gateway）。
 */

import { collectContextFacts, renderContextMetrics, summarizeContextMetrics } from './lark-context-metrics.mjs'
import { spotcheckSection } from './lark-daily-spotcheck.mjs'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { collectDigest, renderDigest } from './lark-daily-digest.mjs'
import { dailySettings, dailyStatePath, localDateKey, localTimeOn, readDailyState, weekdayOf } from './lark-daily-schedule.mjs'
import { frictionSection } from './lark-flow-friction.mjs'
import { deployedChecker, incidentSection } from './lark-incident-log.mjs'
import { collectLedgerFacts, renderLedgerSection } from './lark-ledger.mjs'
import { principalNames } from './lark-grants.mjs'
import { deferredSection, readDeferred } from './lark-principal-daily.mjs'
import { writeJsonAtomic } from './lark-fs.mjs'
import { sendPrincipalNote, sendReply } from './lark-group-exit.mjs'
import { chatLabel, costHeadline, headline } from './lark-human-text.mjs'
import { resolveChatName } from './lark-cli.mjs'
import { envRef } from './lark-ops-task.mjs'
import { buildScorecard, collectLiveFacts, renderScorecard } from './lark-live-scorecard.mjs'
import { renderDivergenceLine, summarizeDivergence } from './lark-divergence.mjs'
import { localHHMM } from './lark-outbox.mjs'
import { twinDailySection } from './lark-twin-daily.mjs'
import { weeklyTestGrowth } from './lark-test-growth.mjs'
import { consumerRoot, larkTasksDir } from './lark-paths.mjs'
import { deliverableOf, finalStatusOf, isInFlight, isParked } from './lark-task-status.mjs'
import { subjectsOfWait } from './lark-subject-waits.mjs'
import { isPromiseWait } from './lark-twin-owes.mjs'

const MAX_COMMITS = 8
const MAX_ITEMS = 5
const KEEP_DAYS = 7
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const join2 = (items) => items.join('、')
const firstLine = (text) => String(text || '').trim().split('\n')[0].slice(0, 120)

// ── 1. 任务 ────────────────────────────────────────────────

const BUCKETS = [['done', '做完'], ['answered', '答了'], ['failed', '没做成'], ['waiting', '在等'], ['running', '还在跑'], ['quiet', '提醒过没等到'], ['promised', '许了下文没等到']]
const ITEM_LABEL = { failed: '没做成', waiting: '在等', quiet: '提醒过、3 个工作日没动静，已结' }
const DAY_MS = 24 * 3_600_000
const waitDateOf = (task) => Date.parse(task.sessionWait?.registeredAt || task.createdAt || '') || 0
// 许了下文、到期没等到的（work_after / 按事项认的在等单，lib/lark-parked-reminder expireAwait 静默结掉，aven 12-09 E3）：许了什么、还在等谁 / 什么、等了几天。
export const promisedLineOf = (task) => {
  const promised = String(task.sessionWait?.resume?.owes?.todo || task.sessionWait?.item || task.summary || task.id).replace(/\s+/g, ' ').trim().slice(0, 60)
  const names = (Array.isArray(task.waits) ? task.waits : []).map((w) => w?.name).filter(Boolean)
  const subjects = subjectsOfWait(task).map((s) => s.key).join('、')
  const days = Math.max(1, Math.round(((Date.parse(task.sessionWait?.settledAt || '') || Date.now()) - waitDateOf(task)) / DAY_MS))
  return `许了「${promised}」，还在等 ${names.length ? join2(names) : '对方'}${subjects ? `（${subjects}）` : ''}，等了 ${days} 天，到期已结`
}
const isPromisedExpired = (task) => isPromiseWait(task) && task.sessionWait?.settled === 'expired'
// 做完了、但提交时检查还红（交回去改过、照常提交，12-09 D4）：列一行红在哪，不算一栏（还是「做完」）
const redLineOf = (task) => (task.outcome?.change?.redChecks || []).map((item) => `${item.id}${item.where ? `（${item.where}）` : ''}`).join('、')
const STATUS_BUCKET = {
  done: 'done', done_with_warnings: 'done', no_change_needed: 'done', answered: 'answered',
  failed: 'failed', intake_failed: 'failed',
}
const bucketOfStatus = (status) => (isInFlight(status) ? 'running' : isParked(status) ? 'waiting' : STATUS_BUCKET[status] || null)
// 归哪一栏；ignored / superseded（判不处理 / 结单）不算。按收口后落的状态算（lib/lark-task-status finalStatusOf：回执没送达的按它要送的那个、回写挂起算 done）；代答 / 实测做完算「答了」。
export const taskBucket = (task) => {
  const bucket = bucketOfStatus(finalStatusOf(task))
  return bucket === 'done' && ['answer', 'verification'].includes(deliverableOf(task)) ? 'answered' : bucket
}

// 今天建的或今天了结（最后更新在今天）的任务，日报任务自己不算；按群分组（chatLabel：任务记下的群名，老任务没记的按 chatNames 现查）。
export const summarizeTasks = ({ tasks, date, chatNames = {} }) => {
  const groups = new Map()
  for (const task of tasks) {
    // 提醒过、3 个工作日没等到的在等单（aven 12-08，lib/lark-parked-reminder 静默结掉，不私信）：只在结掉那天的日报列一行。
    const quiet = task.sessionWait?.settled === 'expired_quiet' && localDateKey(Date.parse(task.sessionWait.settledAt)) === date
    const promised = isPromisedExpired(task) && localDateKey(Date.parse(task.sessionWait.settledAt)) === date
    const bucket = quiet ? 'quiet' : promised ? 'promised' : taskBucket(task)
    if (!bucket || task.commandType === 'daily' || task.commandType === 'twin' || task.commandType === 'said_promise') continue // 日报自己、分身旁观打分（lib/lark-twin-watch）、读 aven 亲口说的那句（lib/lark-said-promise）都是系统任务，不算经手
    if (localDateKey(Date.parse(task.createdAt)) !== date && localDateKey(Date.parse(task.updatedAt)) !== date) continue
    const label = chatLabel(task, { chatNames })
    const group = groups.get(label) || { label, counts: {}, items: [] }
    group.counts[bucket] = (group.counts[bucket] || 0) + 1
    if (bucket === 'promised') group.items.push(promisedLineOf(task))
    else if (bucket === 'failed' || bucket === 'waiting' || bucket === 'quiet') group.items.push(`${ITEM_LABEL[bucket]}：${headline(task) || task.id}（${localHHMM(task.updatedAt || task.createdAt)}）`)
    else if (bucket === 'done' && redLineOf(task)) group.items.push(`提交了、检查还红：${headline(task) || task.id}（${localHHMM(task.updatedAt || task.createdAt)}）· ${redLineOf(task)}`)
    groups.set(label, group)
  }
  return [...groups.values()]
}

/**
 * 许了下文的兑现率（work_after / 按事项认的在等单，aven 12-09 方案 6「上线后看的数」第 1 条）：那天了结的这类单里，等到了、接着做了的（sessionWait.answeredAt：
 * 等到了就开下文单回原话题，lib/lark-subject-waits resolveSubjectWait / lib/lark-wait-reply noteWaitReply）/ 全部；还挂着的另报一个数。了结的单 24 小时后被任务库清理带走，所以只算那天的。
 * 一张都没有就不出。纯函数。
 */
export const promiseRateLines = ({ tasks = [], date }) => {
  const waits = tasks.filter(isPromiseWait)
  const concludedOn = (task) => localDateKey(Date.parse(task.sessionWait?.answeredAt || task.sessionWait?.settledAt || task.updatedAt || '') || 0)
  const concluded = waits.filter((task) => !isParked(task.status) && concludedOn(task) === date)
  const open = waits.filter((task) => isParked(task.status)).length
  if (!concluded.length && !open) return null
  const honored = concluded.filter((task) => task.sessionWait?.answeredAt).length
  const expired = concluded.filter(isPromisedExpired).length
  const rate = concluded.length ? `兑现率 ${Math.round((honored / concluded.length) * 100)}%` : '兑现率 --'
  return [`许了下文：今天了结 ${concluded.length} 张，等到了回过原话题 ${honored} 张（${rate}）${expired ? `，到期没等到 ${expired} 张` : ''}；还挂着 ${open} 张`]
}

const countText = (counts) => join2(BUCKETS.filter(([key]) => counts[key]).map(([key, label]) => `${label} ${counts[key]}`))

export const renderTaskSection = (groups) => {
  if (!groups.length) return ['今天没经手任务']
  const total = {}
  for (const group of groups) for (const [key, n] of Object.entries(group.counts)) total[key] = (total[key] || 0) + n
  const lines = [`今天经手 ${Object.values(total).reduce((sum, n) => sum + n, 0)} 件：${countText(total)}`]
  for (const group of groups) {
    lines.push(`- ${group.label}：${countText(group.counts)}`)
    lines.push(...group.items.slice(0, MAX_ITEMS).map((item) => `  · ${item}`))
    if (group.items.length > MAX_ITEMS) lines.push(`  · 还有 ${group.items.length - MAX_ITEMS} 条`)
  }
  return lines
}


// ── 3. acme-web 提交 ─────────────────────────────────────

const defaultRun = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000 })
const nextDate = (date) => localDateKey(localTimeOn(date, '00:00') + 36 * 60 * 60_000)
const ENVS = ['test', 'pre', 'online']

// 只读：本地远端引用上那天的非合并提交（提交时间落在那天），test 那天的提交按补丁比还有几个没进 pre / online。不 fetch。
export const collectGitFacts = ({ repo, date, run, mtimeOf }) => {
  const log = (extra) => {
    const out = run('git', ['-C', repo, 'log', '--no-merges', `--since=${date} 00:00`, `--until=${nextDate(date)} 00:00`, '--format=%h%x09%an%x09%s', ...extra])
    if (out.status !== 0) throw new Error(firstLine(out.stderr) || `git log 退出码 ${out.status}`)
    return String(out.stdout || '').split('\n').filter(Boolean).map((line) => line.split('\t'))
  }
  try {
    const branches = ENVS.map((env) => ({ env, commits: log([envRef(env)]).map(([, author, subject]) => ({ author, subject })) }))
    const notIn = Object.fromEntries(['pre', 'online'].map((env) => [env, log(['--cherry-pick', '--right-only', `${envRef(env)}...${envRef('test')}`]).length]))
    let fetchedAt = null
    try {
      fetchedAt = mtimeOf(resolve(repo, String(run('git', ['-C', repo, 'rev-parse', '--git-path', 'FETCH_HEAD']).stdout || '').trim()))
    } catch {
      // 没拉过 / 读不到时间就不写
    }
    return { ok: true, branches, notIn, fetchedAt }
  } catch (error) {
    return { ok: false, reason: firstLine(error?.message || error) }
  }
}

export const renderGitSection = (git) => {
  if (!git.ok) return [`acme-web 提交这次没读到：${git.reason}`]
  const fetched = git.fetchedAt ? `（按 ${localDateKey(git.fetchedAt).slice(5)} ${localHHMM(git.fetchedAt)} 拉取的远端引用）` : ''
  const lines = [`acme-web 今天的提交${fetched}`]
  for (const { env, commits } of git.branches) {
    if (!commits.length) {
      lines.push(`- ${env} 没有`)
      continue
    }
    lines.push(`- ${env} ${commits.length} 个${env === 'test' ? `，没进 pre ${git.notIn.pre} 个、没进 online ${git.notIn.online} 个` : ''}：`)
    lines.push(...commits.slice(0, MAX_COMMITS).map(({ author, subject }) => `  · ${subject}（${author}）`))
    if (commits.length > MAX_COMMITS) lines.push(`  · 还有 ${commits.length - MAX_COMMITS} 个`)
  }
  return lines
}

// ── 拼装 / 发送 ────────────────────────────────────────────

// withDigest=false：回到群里的那份不带「等你决定的」和乌龙（那是给负责人一个人看的）。git=null：不带 acme-web 提交那节（默认，见文件头）。
// contextLines：读上下文的数（lib/lark-context-metrics，aven 11-23 方案第 7 节），只进私信那份。
export const renderDailyReport = ({ date, groups, git = null, digestText, withDigest = true, scorecardLines = null, twinDailyLines = null, ledgerLines = null, incidentLines = null, contextLines = null, spotcheckLines = null, frictionLines = null, testGrowthLines = null, deferredLines = null, promiseLines = null }) => [
  `acme 日报 · ${date.slice(5)} ${WEEKDAYS[weekdayOf(date)]}`,
  '',
  ...renderTaskSection(groups),
  ...(withDigest && promiseLines?.length ? promiseLines : []),
  ...(withDigest && incidentLines?.length ? ['', ...incidentLines] : []),
  // 流程自己造成的停顿（lib/lark-flow-friction，aven 11-27）：做完被我们的检查拦下几次、开工晚了多久；只进私信那份
  ...(withDigest && frictionLines?.length ? ['', ...frictionLines] : []),
  ...(withDigest && spotcheckLines?.length ? ['', ...spotcheckLines] : []),
  ...(git ? ['', ...renderGitSection(git)] : []),
  // not-covered 台账里转给负责人本人的 open 行（aven 12-01：不再列各需求还剩几行）；只进私信那份、没有不出
  ...(withDigest && ledgerLines?.length ? ['', ...ledgerLines] : []),
  ...(withDigest ? ['', digestText || '等你决定的：没有'] : []),
  ...(withDigest && scorecardLines?.length ? ['', ...scorecardLines] : []),
  // 分身今天以你的名义发了什么（lib/lark-twin-daily，aven 11-28）：接在线上指标「分身旁观」那行后面；只进私信那份
  ...(withDigest && twinDailyLines?.length ? ['', ...twinDailyLines] : []),
  ...(withDigest && contextLines?.length ? ['', ...contextLines] : []),
  ...(withDigest && testGrowthLines?.length ? ['', ...testGrowthLines] : []),
  // 攒下的通知（lib/lark-principal-daily，aven 12-08「通知合成每天一条」）：放最后，都不用他动手
  ...(withDigest && deferredLines?.length ? ['', ...deferredLines] : []),
].join('\n')

// 那天（本地时区）的线上指标节：读不到不挡日报，只说一句。taskCounts 用日报任务节同一口径。
export const scorecardSection = ({ date, groups, tasks, facts }) => {
  try {
    const range = { fromMs: localTimeOn(date, '00:00'), toMs: localTimeOn(nextDate(date), '00:00') }
    const counts = groups.reduce((acc, group) => {
      for (const [key, n] of Object.entries(group.counts)) acc[key] = (acc[key] || 0) + n
      return acc
    }, {})
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0)
    const summaries = new Map(tasks.map((task) => [task.id, costHeadline(task) || null]))
    const live = facts(range.fromMs)
    const card = buildScorecard({ range, ...live, taskCounts: { total, failed: counts.failed || 0 }, summaryOf: (id) => summaries.get(id) || null })
    // 分叉（判断标准收口第 7 节第 6 条）：工作单冲突 + 纠错，一行
    return [...renderScorecard(card), renderDivergenceLine(summarizeDivergence({ tasks, corrections: live.corrections || [], range }))]
  } catch (error) {
    return [`线上指标这次没算出来：${firstLine(error?.message || error)}`]
  }
}

// 那天（本地时区）的「读上下文」节（lib/lark-context-metrics）：读不到不挡日报，只说一句；单测进程默认不读真实账（deps 注入）。
export const contextSection = async ({ date, collect = collectContextFacts }) => {
  if (process.env.NODE_TEST_CONTEXT && collect === collectContextFacts) return null
  try {
    const range = { fromMs: localTimeOn(date, '00:00'), toMs: localTimeOn(nextDate(date), '00:00') }
    return renderContextMetrics(summarizeContextMetrics({ ...(await collect({ sinceMs: range.fromMs })), range }))
  } catch (error) {
    return [`读上下文这次没算出来：${firstLine(error?.message || error)}`]
  }
}

// 任务库只读：直接读 runtime/lark-tasks/*.json（不建 store——建 store 会把读坏的文件改名）。
export const readTaskFiles = (dir = larkTasksDir) => readdirSync(dir).filter((name) => name.endsWith('.json')).flatMap((name) => {
  try {
    return [JSON.parse(readFileSync(join(dir, name), 'utf8'))]
  } catch {
    return []
  }
})

// 负责人在名录里的名字和别名（台账「转 <人>」认他用）：只问 lib/lark-grants principalNames（12-01 C7 收成一份，带点号前那段）。
export const principalNamesOf = (config) => principalNames({ config })

// 只留最近几天（快照 / 已发记录按日期存）。
const keepRecent = (byDate = {}) => Object.fromEntries(Object.keys(byDate).sort().slice(-KEEP_DAYS).map((day) => [day, byDate[day]]))
// 上一份（早于 date 的）日报发出的时间：乌龙节按它挑补记的（lib/lark-incident-log）。
export const prevSentAt = (sent = {}, date) => Math.max(0, ...Object.entries(sent).filter(([day]) => day < date).map(([, item]) => Date.parse(item?.at || '') || 0))

// 那天（本地时区）的区间，左闭右开。
const dayRange = (date) => ({ fromMs: localTimeOn(date, '00:00'), toMs: localTimeOn(nextDate(date), '00:00') })

const REAL_DEPS = { incidents: ({ date, prevSentAt }) => incidentSection({ date, prevSentAt, deps: { isDeployed: deployedChecker({ run: (args) => spawnSync('git', args, { encoding: 'utf8', timeout: 10_000 }) }) } }), friction: ({ date }) => frictionSection({ date }), liveFacts: (sinceMs) => collectLiveFacts({ sinceMs }), readTasks: () => readTaskFiles(), repo: consumerRoot, run: defaultRun, mtimeOf: (path) => statSync(path).mtimeMs, chatName: resolveChatName, send: sendPrincipalNote, sendGroup: sendReply, deferred: ({ sinceMs, untilMs }) => readDeferred({ sinceMs, untilMs }), ledgers: () => collectLedgerFacts(), contextMetrics: ({ date }) => contextSection({ date }), twinDaily: ({ date, config, now }) => twinDailySection({ range: dayRange(date), config, now }), spotcheck: ({ date, tasks }) => spotcheckSection({ date, tasks }), testGrowth: ({ date, now, state }) => (process.env.NODE_TEST_CONTEXT ? null : weeklyTestGrowth({ date, now, state })), readState: () => readDailyState(), saveState: (state) => writeJsonAtomic(dailyStatePath(), state), now: () => Date.now() }

// worker 跑一条日报任务。scheduled：那天已发就不再发；manual：已发回一句「发过了」；force：照发。
// 手动的发在当天到点之后也算当天的日报（记账，19:00 那份不再发）；到点之前只是预览，不记账。返回 { status }。
// 负责人在群里要的（daily.postTo）：回到那条群消息，只带这个群经手的任务、不带「等你决定的」；群里没看过，不按「发过了」挡，也不记账。
export const runDailyReportTask = async ({ task, workerConfig, reportStatus, deps = {} }) => {
  const d = { ...REAL_DEPS, ...deps }
  const config = workerConfig?.localConfig || {}
  const { date, mode, postTo = null } = task.daily || {}
  const now = d.now()
  const state = d.readState()
  const done = (summary) => reportStatus('done', summary, undefined, undefined, undefined, { outcome: { kind: 'daily', summary, text: summary, blockers: [], warnings: [] } })
  const sentBefore = state.sent?.[date]
  if (sentBefore && mode !== 'force' && !postTo) {
    if (mode === 'manual') await d.send({ config, text: `${date.slice(5)} 的日报 ${localHHMM(sentBefore.at)} 已经发过了。要再发一份就回我「重发日报」。`, kind: 'daily', idempotencyKey: `daily-dup-${String(task.id).slice(-24)}` })
    await done('那天的日报已经发过，没重发')
    return { status: 'done' }
  }
  const allTasks = d.readTasks()
  const tasks = postTo ? allTasks.filter((item) => item.chatId === postTo.chatId) : allTasks
  // 11-02 之前的任务没记群名：群消息任务按 chat_id 现查一次（chat-list 有缓存），私信不查。
  const chatNames = {}
  for (const chatId of new Set(tasks.filter((item) => !item.chatName && item.chatType !== 'p2p').map((item) => item.chatId))) chatNames[chatId] = await d.chatName(chatId)
  const digestText = renderDigest(collectDigest({ store: { list: () => tasks }, now, chatNames }))
  const groups = summarizeTasks({ tasks, date, chatNames })
  const scorecardLines = postTo ? null : scorecardSection({ date, groups, tasks, facts: d.liveFacts })
  const ledgerLines = postTo || !d.ledgers ? null : renderLedgerSection(await d.ledgers(), { principalNames: principalNamesOf(config) })
  const incidentLines = postTo ? null : d.incidents({ date, prevSentAt: prevSentAt(state.sent, date) })
  const contextLines = postTo || !d.contextMetrics ? null : await d.contextMetrics({ date })
  const twinDailyLines = postTo || !d.twinDaily ? null : await d.twinDaily({ date, config, now })
  const frictionLines = postTo || !d.friction ? null : d.friction({ date })
  const spotcheckLines = postTo || !d.spotcheck ? null : d.spotcheck({ date, tasks: allTasks })
  const growth = postTo || !d.testGrowth ? null : d.testGrowth({ date, now, state: state.testGrowth || {} })
  const deferredLines = postTo || !d.deferred ? null : deferredSection({ rows: d.deferred({ sinceMs: prevSentAt(state.sent, date), untilMs: now }) })
  const git = dailySettings(config).commits ? collectGitFacts({ repo: d.repo, date, run: d.run, mtimeOf: d.mtimeOf }) : null
  const promiseLines = postTo ? null : promiseRateLines({ tasks, date })
  const text = renderDailyReport({ date, groups, git, digestText, withDigest: !postTo, scorecardLines, twinDailyLines, ledgerLines, incidentLines, contextLines, spotcheckLines, frictionLines, testGrowthLines: growth?.lines, deferredLines, promiseLines })
  const ymd = date.replaceAll('-', '')
  const idempotencyKey = mode === 'scheduled' ? `daily-${ymd}` : `daily-${ymd}-${String(task.id).slice(-24)}`
  const sent = postTo
    ? await d.sendGroup({ config, task: { id: task.id, chatId: postTo.chatId, messageId: postTo.messageId, operator: task.operator, epoch: 0, summary: task.summary, replyTarget: { messageId: postTo.messageId, inThread: Boolean(postTo.inThread) } }, phase: 'done', text, idempotencyKey })
    : await d.send({ config, text, kind: 'daily', idempotencyKey })
  if (!sent.ok) {
    await reportStatus('failed', `日报没发出去：${sent.reason}`, undefined, undefined, undefined, { outcome: { kind: 'daily', summary: `日报没发出去：${sent.reason}`, blockers: [], warnings: [] } })
    return { status: 'failed' }
  }
  const official = !postTo && (mode === 'scheduled' || now >= localTimeOn(date, dailySettings(config).at))
  // 测试增长那行只在正式那份里算报过；超线的私信同一周只发一次（发出去才记）
  let testGrowth = state.testGrowth
  if (official && growth) {
    testGrowth = { ...testGrowth, reportedWeek: growth.week }
    if (growth.alertText && (await d.send({ config, text: growth.alertText, kind: 'test_growth', idempotencyKey: `test-growth-${growth.week}` })).ok) testGrowth.alertedWeek = growth.week
  }
  d.saveState({
    ...state,
    ...(testGrowth ? { testGrowth } : {}),
    sent: official ? keepRecent({ ...state.sent, [date]: { at: new Date(now).toISOString(), messageId: sent.messageId || null } }) : state.sent || {},
  })
  await done(postTo ? '日报已回群' : '日报已私发')
  return { status: 'done' }
}
