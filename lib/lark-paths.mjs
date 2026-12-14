/**
 * lark-bot 唯一的路径基座：本仓根 / 运行态目录、业务主仓（consumer）、PRD 缓存、与 PTC 共用的原件（~/.ai-rules）。
 * 其它模块一律从这里取路径，不再自行推导（拆仓前这些路径来自 docs_tdd 引擎的 roots.mjs）。
 *
 * 优先级口径统一为：env > runtime/lark-bot.local.json > 内置默认值。local.json 读不到/不合法时
 * 静默回落默认值——路径解析不能因为配置缺失而在 import 期抛错（gateway 启动时会另做配置结构校验）。
 * 共用件的路径从共用清单（~/.ai-rules/shared/manifest.json）取：清单读不到 / 缺某一项时同样不在 import 期抛
 *（doctor、metrics、读 bug 记录这些不碰共用件的命令照常能跑），而是在第一次用到那个共用件时报一句清楚的错，见下面 sharedConst。
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const expandHome = (value) => {
  if (typeof value !== 'string') return value
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return value
}
const nonEmpty = (value) => (typeof value === 'string' && value.trim() ? value.trim() : '')
const toAbsolute = (value) => resolve(expandHome(value))

// 用本文件位置锚定仓库根（lib/ 的上一级），与 cwd / launchd WorkingDirectory 无关。
export const larkBotRoot = dirname(dirname(fileURLToPath(import.meta.url)))
// Lark 单例运行时目录（与 lark-bot.local.json 同级）。任务队列、附件、审计都是跨项目的 bot 运行态，
// 统一落在这里，不再寄生在某个业务 PR 的文档目录下（那样会随该 PR 生命周期被误清、也会把别的项目数据混进去）。
// LARK_RUNTIME_DIR：试跑 / 测试把运行态整个指到别的目录（与生产 runtime 隔离）；生产不设。
// 跑在 node --test 下（NODE_TEST_CONTEXT 由测试运行器设）又没指定时，一律落到临时目录：测试只要漏注入一处路径就会写进线上运行态
//（11-25 某个出口测试把假会话 oc_g / oc_x / oc_src 写进线上消息镜像，网关补缺从此每轮去拉这三个不存在的会话，到 11-29 失败 878 次）。
// 挡在路径基座这一处，不靠每个测试自己记得注入。写回 env，让测试里起的子进程用同一个临时目录。
const testRuntimeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-bot-test-runtime-'))
  process.env.LARK_RUNTIME_DIR = dir
  process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  return dir
}
export const larkRuntimeDir = process.env.LARK_RUNTIME_DIR || (process.env.NODE_TEST_CONTEXT ? testRuntimeDir() : join(larkBotRoot, 'runtime'))
export const larkLocalConfigPath = join(larkRuntimeDir, 'lark-bot.local.json')
// 本机定时跑 claude 的任务（scripts/claude-at.mjs，aven 11-26）：每个任务一个目录（job.json / prompt.md / runs/），plist 装进 LaunchAgents。
export const claudeAtDir = join(larkRuntimeDir, 'claude-at')
export const launchAgentsDir = join(homedir(), 'Library', 'LaunchAgents')
export const launchdNodeWrapper = join(larkBotRoot, 'runtime', 'launchd-node.sh')
export const larkTasksDir = join(larkRuntimeDir, 'lark-tasks')
// bug 表记录的跨进程写锁（lib/lark-bug-record-io writeBugRecord）：网关、worker、命令行发版进程都会写同一条记录。
export const larkBugLocksDir = join(larkRuntimeDir, 'lark-bug-locks')
// worker 报给网关没送到的终态结果，网关好了重发（lib/lark-report-outbox）。
export const reportOutboxDirOf = (runtimeDir) => join(runtimeDir, 'lark-report-outbox')
export const larkReportOutboxDir = reportOutboxDirOf(larkRuntimeDir)
// 端到端时延记账（lib/lark-latency）：gateway 每交付一条终态回执追加一行；scripts/lark-metrics.mjs --latency 读。
export const larkLatencyPath = join(larkRuntimeDir, 'lark-latency.jsonl')
// 终检各道检查的账：跑了几次、拦了几次、拦错几次（lib/lark-check-ledger，aven 11-27）
export const larkCheckLedgerPath = join(larkRuntimeDir, 'lark-check-ledger.jsonl')
// 发版端到端（lib/lark-ship-e2e，aven 11-26 plan-retest-fast 第 3 节）：部署复测回写终态时网关追加一行（改完 → 发起 → 合进 → 部署完 → 开测 → 核完各段）；
// scripts/lark-metrics.mjs --ship-e2e 读，体检第 10 项比中位。
export const larkShipE2ePath = join(larkRuntimeDir, 'lark-ship-e2e.jsonl')
// 全量单测的账（lib/lark-test-growth，aven 12-02 plan-test-strategy §4.2 第 6 条）：scripts/test-all.mjs 和排空重启自检每跑一次全量追加一行
//（测试数 / 文件数 / 墙钟 / 最慢 3 个文件 / 各模块测试数）；日报每周带一行增长，scripts/lark-test-growth.mjs 手看。只报不拦。
export const larkTestRunsPath = join(larkRuntimeDir, 'lark-test-runs.jsonl')
// 睡眠区间缓存（lib/lark-sleep-intervals，aven 11-26）：pmset 只留一周，体检取完并进来留 30 天；发版端到端 / 跑一单扣合盖睡眠用。
export const sleepIntervalsPathOf = (runtimeDir) => join(runtimeDir, 'lark-sleep-intervals.json')
export const larkSleepIntervalsPath = sleepIntervalsPathOf(larkRuntimeDir)
// 本地消息镜像（lib/lark-msg-mirror，11-21）：<会话>/<日期>.jsonl + 覆盖记录 coverage-state.json；runtime 子目录不算源码、在 .gitignore 里。
export const larkMsgMirrorDir = join(larkRuntimeDir, 'lark-msg-mirror')
// 「见过的消息」账本（lib/lark-seen-messages，aven 11-19）：建过任务的消息 id，留 7 天；任务清掉后迟到重推 / 补拉的同一条消息不再建一遍。
export const larkSeenMessagesPath = join(larkRuntimeDir, 'lark-seen-messages.jsonl')
// 实战反馈（docs/plan/plan-iteration-2026-11-05.md 批 1，lib/lark-feedback-log）：负责人私信「纠错 …」一条一行；负责人对 bot 的每次拍板一条一行。
export const larkCorrectionsPath = join(larkRuntimeDir, 'lark-corrections.jsonl')
export const larkDecisionsPath = join(larkRuntimeDir, 'lark-decisions.jsonl')
// 乌龙台账（lib/lark-incident-log，aven 11-18）：bot 出的洋相（不够 AI / 低级 bug）一条一行，现象 + 解决方案 + 修复提交；日报私发那份列出来。
export const larkIncidentsPath = join(larkRuntimeDir, 'lark-incidents.jsonl')
// 问负责人的待定事项（lib/lark-ask，aven 11-26）：bot 缺一个自己定不了的事实时问一次、等他答、答完按问题类型执行。
export const larkAsksPath = join(larkRuntimeDir, 'lark-asks.json')
// 模型额度暂停（lib/lark-ai-quota，11-29）：订阅额度用完停到几点；worker 启动探活 / 执行器 / 领任务 / 定时任务 / 回放台共读这一份。
export const larkAiQuotaPath = join(larkRuntimeDir, 'lark-ai-quota.json')
// 模型线路掉线（lib/lark-ai-outage，aven 12-09 R5）：这一次从几点起调不通、影响了哪几条、私信过没有；gateway（分类失败）和 worker（执行器）共读写这一份。
export const larkAiOutagePath = join(larkRuntimeDir, 'lark-ai-outage.json')
// 上线记录（lib/lark-deploy-notice）：进程加载的 bot HEAD + 共用件版本。
export const larkDeployedHeadPath = join(larkRuntimeDir, 'lark-deployed-head.json')
// 发 pre 前 bot 补的累计冷读的结果（按「需求 + 要发的提交」存，同一个提交不跑第二遍，lib/lark-ship-coldread）
export const larkShipColdreadDir = join(larkRuntimeDir, 'lark-ship-coldread')
// 数字分身的观察账（lib/lark-twin-ledger，aven 11-16）：别人在群里 @ 负责人的话、负责人自己在群里说的话，一条一行；只记不处理。
export const larkTwinObservationsPath = join(larkRuntimeDir, 'lark-twin-observations.jsonl')
// 数字分身旁观打分（lib/lark-twin-shadow-state，aven 11-16）：bot 对每条 @aven 的判断 / 对分 / 兜底提醒；aven 的标注；@aven 搜索的断点。
export const larkTwinShadowPath = join(larkRuntimeDir, 'lark-twin-shadow.jsonl')
export const larkTwinLabelsPath = join(larkRuntimeDir, 'lark-twin-labels.json')
export const larkTwinWatchStatePath = join(larkRuntimeDir, 'lark-twin-watch-state.json')
// 分身群消息资料包（lib/lark-twin-pack，aven 12-04）：<目录>/<chatId>/<packId>.json，关包 7 天后清理；LARK_TWIN_PACKS_DIR 可整个指到别处。
export const larkTwinPacksDir = process.env.LARK_TWIN_PACKS_DIR || join(larkRuntimeDir, 'lark-twin-packs')
// 讨论的进度（lib/lark-discussion，aven 12-08）：<目录>/<chatId>.json；包换了以后接上前面欠着什么。LARK_DISCUSSIONS_DIR 可整个指到别处。
export const larkDiscussionsDir = process.env.LARK_DISCUSSIONS_DIR || join(larkRuntimeDir, 'lark-discussions')
// 私聊 aven 的轮询断点（lib/lark-twin-dm，aven 11-23）：游标、最近每次调用的耗时 / 命中（限流档位 11-29 起在 larkUserCallStatePath）。
export const larkTwinDmStatePath = join(larkRuntimeDir, 'lark-twin-dm-state.json')
// 线上 bug 群前端值班的断点（lib/lark-duty-watch，aven 12-04）：排班结论缓存、按值班日的游标、值班报告发没发。
export const larkDutyStatePath = join(larkRuntimeDir, 'lark-duty-state.json')
// 用 aven 身份调接口的额度与授权（lib/lark-user-call-budget，11-29）：限流档位、授权掉了没有；gateway / worker / 轮询进程共写（加锁）。
export const larkUserCallStatePath = join(larkRuntimeDir, 'lark-user-call-state.json')
// PRD 缓存每日备份的结果记账（lib/lark-prd-cache-backup-state）：worker 每次备份后写，体检读；-state.json 结尾，不算源码。
export const larkPrdBackupStatePath = join(larkRuntimeDir, 'lark-prd-cache-backup-state.json')
// 名字 → open_id 的查询记账（lib/lark-name-lookup：对接文档 / 联调阻塞要 @ 的后端，查通讯录的结果）；-state.json 结尾，不算源码。
export const larkNameLookupStatePath = join(larkRuntimeDir, 'lark-name-lookup-state.json')
// 前台影子记录（lib/lark-front-desk appendFrontShadow，11-21）：一行一条带 at，gateway 的附件清扫定时器顺手按记录时间留 15 天（lib/lark-retention）。
export const larkFrontShadowPath = join(larkRuntimeDir, 'lark-front-shadow.jsonl')
// 分身判断的原样输入（lib/lark-twin-inputs，aven 12-08）：群里逐条判 / 资料包每一轮当时喂给模型的材料，一行一条；私聊的不存。gateway 同一个定时器留 15 天。
export const larkTwinInputsPath = join(larkRuntimeDir, 'lark-twin-inputs.jsonl')
// 回归题候选（lib/lark-fixture-candidates，aven 12-08）：记乌龙带 --message 时把那次的原样输入冻结成 <id>.json，修的人补期望后进题库。
export const larkFixtureCandidatesDir = process.env.LARK_FIXTURE_CANDIDATES_DIR || join(larkRuntimeDir, 'lark-fixture-candidates')
// 档案每日补归纳（lib/lark-archive-summarize，11-21）：今天起过没有、后台进程 pid（-state.json 结尾，不算源码）；子进程输出追加进 .log。
export const larkArchiveSummarizeStatePath = join(larkRuntimeDir, 'lark-archive-summarize-state.json')
export const larkArchiveSummarizeLogPath = join(larkRuntimeDir, 'lark-archive-summarize.log')
// 附件：runtime/lark-attachments/<PR>/<messageId>/；审计：runtime/lark-audits/<PR>/。
// 两个根都按「<根>/<项目>/…」组织，清扫器（lark-retention / pruneStaleAudits）只扫这两个根的直接子目录。
export const larkAttachmentsRoot = join(larkRuntimeDir, 'lark-attachments')
export const larkAuditsRoot = join(larkRuntimeDir, 'lark-audits')
// 部署等待登记（「部署 dev / test」合完 MR 后网关盯建置通知，lib/lark-deploy-watch.mjs）：一条一个文件。
export const larkDeployWatchDir = join(larkRuntimeDir, 'lark-deploy-watch')
// 发 dev 等前台构建槽位时谁在等（lib/lark-frontend-slot，aven 11-28）：<分支>-<环境>.json 记最后开始等的那次发版，先等的看到不是自己就让给它（命令行、worker 两边都看得到）
export const larkFrontSlotDir = join(larkRuntimeDir, 'lark-frontend-slot')
// 发版登记簿（lib/lark-ship-registry，11-29）：每次发版一个文件（谁要的、哪条车道、在排 / 在发 / 发完、合并前记下的意图）；lanes/ 是同一需求一次只发一次的锁。
// worker、命令行（PTC 会话调的 scripts/lark-ship.mjs）两边都读写；排空重启按它数在飞，重启后按它补登记 / 接着发
export const larkShipQueueDir = join(larkRuntimeDir, 'lark-ship-queue')
// 收口自测结果（lib/lark-wave-store，aven 11-26）：<需求>-<环境>/<提交>.json 一个提交一份（按提交 + spec 认），<需求>-<环境>.json 是最近一轮；
// <需求>-<环境>/ 里另有 shipped-specs / fixes / pending-ship / skipped 几份记录（lib/lark-wave-store）。gateway 的清扫定时器按 7 天清每个提交那份（lib/lark-retention sweepWaveResults）。
export const larkWaveDir = join(larkRuntimeDir, 'lark-wave')
// QA 用例实跑（lib/lark-qa-run.mjs）：一轮一个状态文件，网关写；spec / 并行位工作目录在 prdCacheRoot/<需求号>/qa-run/<runId>/。
export const larkQaRunDir = join(larkRuntimeDir, 'lark-qa-run')
// 会话收件箱（lib/lark-session-inbox，aven 12-04 PR-02838）：会话 lark-say --ask 登记时记下自己是谁，话题里有人回了网关往 <会话 id>.jsonl 追加一行，会话用 scripts/lark-inbox.mjs --follow 挂 Monitor 收。
export const larkSessionInboxDir = join(larkRuntimeDir, 'lark-session-inbox')
// 会话接管需求（lib/lark-session-claim，aven 12-04 PR-02838）：<需求号>.json 一份，写着哪个会话在盯；接管期间这个需求的改码单交给会话、bot 不开工不私信。
export const larkSessionClaimsDir = join(larkRuntimeDir, 'lark-session-claims')
// 负责人私信会话（lib/lark-principal-session-store，aven 12-10 试运行）：哪件事是哪段 claude 会话、谁正占着；每趟一行的台账给试运行日报。
export const larkPrincipalSessionsPath = join(larkRuntimeDir, 'lark-principal-sessions.json')
export const larkPrincipalSessionRunsPath = join(larkRuntimeDir, 'lark-principal-session-runs.jsonl')
export const larkSessionSwitchPath = join(larkRuntimeDir, 'lark-session-switch.json')
// 给 worker 里的 AI 按需调用的只读工具（bug 表记录分享链接，从 livesite 移植 10-31）。
export const BUG_RECORD_TOOL = join(larkBotRoot, 'tools', 'read-bug-record.mjs')
// 查各环境当前跑的提交（tools/env-version.mjs，只读）：只读答疑 / 实测的 Bash 白名单放行。
export const ENV_VERSION_TOOL = join(larkBotRoot, 'tools', 'env-version.mjs')
// 用配置的测试号登录环境（tools/env-login.mjs，只登录不注册）：代答 / 实测的 Bash 白名单放行；登录态存 runtime/lark-env-login/<环境>.json（0600）。
export const ENV_LOGIN_TOOL = join(larkBotRoot, 'tools', 'env-login.mjs')
export const larkEnvLoginDir = join(larkRuntimeDir, 'lark-env-login')
// 自修工单（lib/lark-self-fix-store）：<id>.json 工单 + 执行日志 <id>*.log；日志 gateway 的清扫定时器按 mtime 留 30 天（lib/lark-retention，aven 12-01）。
export const larkSelfFixDir = join(larkRuntimeDir, 'lark-self-fix')
// 命令行发版（scripts/lark-ship.mjs）的审计 / 合并日志；同一个定时器按 mtime 留 30 天。
export const larkShipCliDir = join(larkRuntimeDir, 'lark-ship-cli')
// 需求 worktree 清扫（lib/lark-worktree-gc，aven 12-01）：worker 写的「私信过、等满 24 小时再整删」的清单；他私信「留下 xxx」由 gateway 记进另一份（只 gateway 写，不和 worker 抢同一个文件）。
export const larkWorktreeGcStatePath = join(larkRuntimeDir, 'lark-worktree-gc-state.json')
export const larkWorktreeKeepPath = join(larkRuntimeDir, 'lark-worktree-keep.json')
// acme-web 各 worktree 的磁盘占用（du 慢，worker 每天清扫后量一次、体检读缓存，lib/lark-disk-usage）。
export const larkDiskUsageStatePath = join(larkRuntimeDir, 'lark-disk-usage-state.json')
// Claude Code 的会话存档根（~/.claude/projects/<cwd 编码>/<会话 id>.jsonl）：只清 bot 自己的——执行器会话随审计过期一起删、回放台的目录 15 天（lib/lark-claude-sessions）。
export const claudeProjectsDir = join(homedir(), '.claude', 'projects')
// 本机在跑的 claude 会话登记（claude 自己写的 <pid>.json，lib/lark-peer-chat 给别的 chat 传话用）。
export const claudeSessionsDir = join(homedir(), '.claude', 'sessions')
// ── 与 PTC 共用、只有一份的工具与规则（aven 11-13「共用的工具、规则不能有两份」）────────────────────────────
// 原件在 ~/.ai-rules，本仓不留副本；有哪些、各自的契约（导出名 / 参数与退出码 / 标题）和测试都登记在共用清单
// ~/.ai-rules/shared/manifest.json（说明见同目录 README.md），下面每个常量按清单里的 id 取路径，不在这里再拼一遍。
// LARK_BOT_AI_RULES_ROOT：把 ai-rules 根整个指到别处（测试、在 ai-rules 的 worktree 里验改动）；生产不设。
export const resolveAiRulesRoot = ({ env = process.env } = {}) => toAbsolute(nonEmpty(env.LARK_BOT_AI_RULES_ROOT) || join(homedir(), '.ai-rules'))
export const aiRulesRoot = resolveAiRulesRoot()

// 读清单。不抛：读不到 / 格式不对记在 error 里（一句话，带清单文件路径），由用到共用件的地方报出来。纯函数，可注入。
export const readSharedManifest = ({ root = aiRulesRoot, readFile = (path) => readFileSync(path, 'utf8') } = {}) => {
  const file = join(root, 'shared', 'manifest.json')
  const empty = { file, root, ptcScripts: '', items: new Map() }
  try {
    const parsed = JSON.parse(readFile(file))
    if (!Array.isArray(parsed?.items)) return { ...empty, error: `共用清单 ${file} 格式不对（缺 items 数组）` }
    return { ...empty, ptcScripts: nonEmpty(parsed.roots?.ptcScripts), items: new Map(parsed.items.map((item) => [item?.id, item])), error: null }
  } catch (error) {
    return { ...empty, error: `共用清单 ${file} 读不到（${error?.code || String(error?.message || error).split('\n')[0].slice(0, 160)}）` }
  }
}

// 清单里一项的绝对路径；定位不了就抛，错误里写明哪个清单文件、缺什么。纯函数。
// ptcScriptsDir：PTC 脚本目录被整体挪走时（LARK_BOT_P2C_SCRIPTS），PTC skill 目录下的项跟着它走。
export const sharedPathIn = (manifest, id, { ptcScriptsDir = '' } = {}) => {
  if (manifest.error) throw new Error(`${manifest.error}，共用项 ${id} 定位不了`)
  const item = manifest.items.get(id)
  if (!item) throw new Error(`共用清单 ${manifest.file} 里没有 id 为 ${id} 的共用项`)
  if (item.owner !== 'ai-rules' || !nonEmpty(item.path)) throw new Error(`共用清单 ${manifest.file} 的 ${id} 没写 path，或原件不在 ai-rules（owner=${item.owner}）`)
  const inPtcSkill = ptcScriptsDir && manifest.ptcScripts && !relative(dirname(manifest.ptcScripts), item.path).startsWith('..')
  return inPtcSkill ? join(ptcScriptsDir, relative(manifest.ptcScripts, item.path)) : join(manifest.root, item.path)
}

const sharedManifest = readSharedManifest()
const sharedProblems = new Map()
// 定位不了的常量不抛、也不悄悄回落到某个默认路径：值是一个带原因的占位路径（<清单文件>#<原因>，必然不存在），
// 原因记进 sharedProblems。importShared / assertSharedPath 遇到它抛那句清楚的错；其它用法（起子进程、读文件）报的「找不到」里也带着清单路径。
const unresolved = (what, problem) => {
  const mark = `${sharedManifest.file}#定位不了:${what}`
  sharedProblems.set(mark, problem)
  return mark
}
const ptcScriptsOverride = nonEmpty(process.env.LARK_BOT_P2C_SCRIPTS)
// override：这一项单独的环境变量覆盖（原有的 LARK_BOT_FIGMA_SPEC / LARK_BOT_ACME_RULES）。
const sharedConst = (id, override) => {
  if (nonEmpty(override)) return override
  try {
    return sharedPathIn(sharedManifest, id, { ptcScriptsDir: ptcScriptsOverride })
  } catch (error) {
    return unresolved(id, error.message)
  }
}
// 共用件当前定位不了的原因（空 = 都在）：给启动前检查 / 体检用。
export const sharedPathProblems = () => (sharedManifest.error ? [sharedManifest.error] : [...new Set(sharedProblems.values())])
// 用共用件路径之前先过一下：是占位路径就抛那句清楚的错。
export const assertSharedPath = (path) => {
  if (sharedProblems.has(path)) throw new Error(sharedProblems.get(path))
  return path
}
// 进程内加载共用库（lib 类）：共用件是另一个仓库的文件，只能按绝对路径动态 import。
export const importShared = async (path) => import(pathToFileURL(assertSharedPath(path)).href)

// 账号（~/.config/prd-to-commit/accounts.json 的 <环境>.admin / adminBot / bot、yapi 段；只读，不在任何仓库里）。env LARK_BOT_P2C_ACCOUNTS 可覆盖。
export const p2cAccountsPath = process.env.LARK_BOT_P2C_ACCOUNTS || join(homedir(), '.config', 'prd-to-commit', 'accounts.json')
// PTC 脚本目录（清单 roots.ptcScripts）。env LARK_BOT_P2C_SCRIPTS 可覆盖，覆盖后下面 PTC skill 目录里的各项都跟着走。
export const p2cScriptsDir = ptcScriptsOverride
  || (sharedManifest.ptcScripts ? join(aiRulesRoot, sharedManifest.ptcScripts) : unresolved('roots.ptcScripts', sharedManifest.error || `共用清单 ${sharedManifest.file} 没写 roots.ptcScripts（PTC 脚本目录）`))
// C 端（用户站）接口登录的共享登录库（tools/login-modules/acme-c.mjs，aven 11-11）；部署后自测用 selftest.mjs --deployed。
export const P2C_C_LOGIN_LIB = sharedConst('acme-c-login')
export const P2C_SELFTEST_TOOL = sharedConst('selftest')
// 自测整轮结论的判法、「能不能说可以发 <环境> 了」（lib/lark-wave-gate；PTC ship.md 同一个函数）
export const P2C_SELFTEST_RESULT_LIB = sharedConst('selftest-result')
// bug 单认领（PTC 会话和 bot 修同一张 bug 单前先看有没有人在修，lib/lark-bug-claim；PTC v1.14 N4 / O3）
export const P2C_BUG_CLAIMS_LIB = sharedConst('bug-claims')
// 需求号 / bug 编号的正则和判定（PTC 与 bot 一份，aven 12-09）：bot 只经 lib/lark-project-id.mjs 取，别处不手写 PR- / BUG- 正则
export const P2C_PROJECT_ID_LIB = sharedConst('project-id')
export const P2C_SELFTEST_SERVICE_TOOL = sharedConst('selftest-service')
export const P2C_SMOKE_SPEC_LIB = sharedConst('smoke-spec')
export const P2C_PAGE_OWNER_LIB = sharedConst('page-owner')
// 分析阶段多放的两样（aven 11-25 plan §4.1）：写 bug 复现 spec、跑共享自测服务（lib/lark-ai-executor 分析阶段的 allowedTools）
export const SELFTEST_SERVICE_RULE = `Bash(node ${P2C_SELFTEST_SERVICE_TOOL}:*)`
// 后台（cmsadmin / futuresadmin）接口登录 + 浏览器登录态的共享库、验证码、环境域名，与「已部署后台 e2e spec」的写法说明（aven 11-13：部署后复测要能登录、能点）。
export const P2C_ADMIN_LOGIN_LIB = sharedConst('acme-admin-login')
export const P2C_SESSION_STORE_LIB = sharedConst('session-store')
export const P2C_TOTP_LIB = sharedConst('totp')
export const P2C_BROWSER_SITES = sharedConst('browser-sites')
export const P2C_ADMIN_SPEC_DOC = sharedConst('deployed-admin-spec')
// YApi 接口文档只读读取（aven 11-11）：任务正文引用 YApi 链接时 Worker 跑 AI 前预取落盘（lib/lark-yapi），账号在 accounts.json 的 yapi 段。
export const P2C_YAPI_TOOL = sharedConst('yapi-cli')
export const P2C_YAPI_LIB = sharedConst('yapi-lib')
// 对接问题的证据（aven 11-17）：一条问题一个可重放的 case，check 过元数据、run 重放、render 由当天的重放结果生成对接档，不手写。
// 系统层提示指它（lib/lark-api-doc-shape），只读会话的 Bash 白名单只放 check / run / render 三个子命令（lib/lark-ai-executor）。
export const P2C_API_EVIDENCE_TOOL = sharedConst('api-evidence')
// 对接档的渲染与发前证据闸（aven 11-18 起格式：每条要对方做什么 + 入参 / 出参，顶部测试账号）：lib/lark-api-doc-shape 进程内加载它的闸，不抄正则。
export const P2C_API_EVIDENCE_LIB = sharedConst('api-evidence-lib')
// 需求池查需求名称（发 pre 邮件主题用，lib/lark-ship-run）：PTC 的 find-prd.mjs <ID> --json 的 name
export const P2C_FIND_PRD_TOOL = sharedConst('find-prd')
// PTC 的磁盘清理（lib/lark-prd-cache-gc）：每天日报后、PRD 缓存备份之后跑一次 --apply（aven 11-16）。
export const P2C_GC_TOOL = sharedConst('ptc-gc')
export const P2C_WRITE_GUARD_LIB = sharedConst('write-guard')
// not-covered 台账解析（PTC selftest 同用）：日报列各需求 open 行数（v1.13 F，aven 11-14；部署复测带 open 行 11-18 撤了）。
export const P2C_NOT_COVERED_LIB = sharedConst('not-covered')
// 发环境前检查（占位、只有中文的新 key、契约未证实的台账行）：PTC ship-gate.mjs 同用（v1.13 A）。
export const P2C_SHIP_GATE_LIB = sharedConst('ship-gate')
// 只检查本次改动（biome / tsc 改动行 / 代码规则 / 相关单测）：发版闸给没有自测记录的提交当场补跑（lib/lark-selftest-record，aven 12-01）
export const P2C_CHECK_TOOL = sharedConst('ptc-check')
export const P2C_ENV_VERSION_LIB = sharedConst('env-version')
// 发 pre 被收口闸「没做累计冷读」拦下时 bot 自己补一轮（lib/lark-ship-coldread，PTC v1.14 O5）用的两样，都在 PTC skill 目录里、跟着清单的 roots.ptcScripts 走：
// 冷读提示词（只把路径给模型，它自己读——文档不在这边抄 / 拆；清单 ptc-coldread-prompt）和 ship-gate 的命令行（--coldread-done 往 run-log 记一笔；
// 清单里还没有单独的 id，同 lark-worker 用的 dev.mjs，按脚本目录取）。
export const P2C_COLDREAD_PROMPT = sharedConst('ptc-coldread-prompt')
export const P2C_SHIP_GATE_TOOL = join(p2cScriptsDir, 'ship-gate.mjs')
// 执行器提示里给路径的 PTC 工具（12-09 登记）：后端字段没给时只补那个字段（patch-real）、从用户 Chrome 导登录态（import-session）、本地 dev server（dev）。
export const P2C_PATCH_REAL_LIB = sharedConst('ptc-patch-real')
export const P2C_IMPORT_SESSION_TOOL = sharedConst('ptc-import-session')
export const P2C_DEV_TOOL = sharedConst('ptc-dev')
// 新需求按 PTC 跑（aven 11-30，lib/lark-work-context isPtcTask）：执行器读的 SKILL.md、worker 开工前跑的 §0 预检和 §4 建 worktree（清单 ptc-skill / ptc-preflight / ptc-worktree，11-30 登记）。
export const P2C_SKILL_DOC = sharedConst('ptc-skill')
export const P2C_PREFLIGHT_TOOL = sharedConst('ptc-preflight')
export const P2C_WORKTREE_TOOL = sharedConst('ptc-worktree')
// worktree 只装了根包（aven 12-09）：终检跑应用内单测 / 类型检查前按需装那个应用和它依赖的 workspace 包（清单 ptc-deps，lib/lark-worktree-deps prepareAppDeps）。
export const P2C_DEPS_TOOL = sharedConst('ptc-deps')
// 终检挑测试 / tsc 参数 / 路由树 / legacy 语法 / web-next 两道自带检查的判法，和 PTC check.mjs 同一份（aven 12-09 一事一份，lib/lark-final-verification）；服务端组件误引 hook 是命令行
export const P2C_CHANGE_CHECKS_LIB = sharedConst('ptc-change-checks')
export const P2C_RSC_HOOKS_TOOL = sharedConst('rsc-hooks-check')
// 需求档案柜（~/.prd-cache/<ID>/archive/ + INDEX.md，plan-fast-accurate-cheap 第 3 节）：执行器提示带目录页，lib/lark-archive。
export const P2C_ARCHIVE_LIB = sharedConst('prd-archive')
// 档案每日补归纳（PTC archive-summarize.mjs：挑「有档案、没归纳过 / 归纳后又有新材料」的需求逐个跑建档脚本）：日报后 bot 在后台起一次（lib/lark-archive-summarize）。
export const P2C_ARCHIVE_SUMMARIZE_TOOL = sharedConst('archive-summarize')
export const P2C_CODE_RULES_TOOL = sharedConst('code-rules')
// 工程地图（L1，plan-fast-accurate-cheap 3.2）：acme-web 各前端应用的目录在 prdCacheRoot/_maps/；读侧库 + 生成 / 增量刷新命令行（lib/lark-code-map.mjs）
export const P2C_CODE_MAP_LIB = sharedConst('code-map-lib')
export const P2C_CODE_MAP_TOOL = sharedConst('code-map')
// Acme 规则路由（编码规则整改 S1 / S3，aven 11-29）：改动路径 → 工程类型、工程 × 场景 → 要读的规则（库 + 路由表），lib/lark-rule-routes.mjs 用
export const ACME_RULE_ROUTES_LIB = sharedConst('acme-rule-routes')
export const ACME_RULE_ROUTES_TABLE = sharedConst('acme-rule-routes-table')
export const FIGMA_SPEC_TOOL = sharedConst('figma-spec', process.env.LARK_BOT_FIGMA_SPEC)
// 合并冲突的解法（rules/acme-local.md「### Merge Conflicts」一节，lib/lark-ship-run 拼进解冲突提示）
export const ACME_LOCAL_RULES = sharedConst('merge-conflicts', process.env.LARK_BOT_ACME_RULES)
// 往飞书发消息的形式（rules/lark-outbound.md，人 / PTC / bot 共用的唯一一份，aven 11-14）：系统层提示指给 AI 读，固定话术由 lib/lark-outbound-rules 按节标题抽。
// 清单里登记了两节（lark-outbound-api-doc / lark-outbound-api-blocker，同一个文件、各自的标题契约），路径取第一项。
export const LARK_OUTBOUND_RULES = sharedConst('lark-outbound-api-doc', process.env.LARK_BOT_OUTBOUND_RULES)
// 判断标准（aven 12-08 收口：bot 和 chat 一份，§1–§5）：前台 / 分身 / 执行器按「### §N 核心」抽原文（lib/lark-judgment-rules）。
export const JUDGMENT_RULES = sharedConst('judgment-s1', process.env.LARK_BOT_JUDGMENT_RULES)
// QA bug 判定（aven 11-23：以 PRD / 群里确认的为准，设计如此改「非缺陷」写依据）：bug 分诊提示从「## 判之前先找依据」起拼原文（lib/lark-worker-prompts）。
export const BUG_TRIAGE_RULES = sharedConst('bug-triage', process.env.LARK_BOT_BUG_TRIAGE_RULES)
// 后端根因不在前端补（coding-quality api-schema-mapper.md 一节，chat / PTC 同一份，12-09 统一审查）：执行器系统层按标题抽原文（lib/lark-worker-prompts）。
export const BACKEND_ROOT_CAUSE_RULES = sharedConst('backend-root-cause')
// bug 单改完怎么自测（PTC selftest.md「## bug 单改完的自测」，PTC 回改轮与 bot 修 bug 单共用，12-09）：修 bug 单的实施提示按标题抽原文（lib/lark-self-test-prompt）。
export const PTC_BUG_SELFTEST_RULES = sharedConst('ptc-bug-selftest')
// 环境 / 两个站 / 部署 / 看版本 / 后台实测的事实（rules/acme/environments.md，12-09 从本机 runtime/knowledge/environments.md 收成共用）：lib/lark-knowledge 现读。
export const ACME_ENVIRONMENTS_DOC = sharedConst('acme-environments')
// 分层文档（路由表 always 引了它的 Overview）：执行器提示里点名「工程没定时按它找规则」。清单还没单独登记，按 ai-rules 根取。
export const ACME_LAYERING_RULES = join(aiRulesRoot, 'rules', 'acme', 'frontend-layering.md')
export const ACME_BACKEND_GAPS_RULES = join(aiRulesRoot, 'rules', 'acme', 'backend-contract-gaps.md')
// 代答 / 实测的出网核对（lib/lark-egress-policy）：curl / wget 壳目录（放 claude 子进程 PATH 最前）与 node 预载。
export const EGRESS_GUARD_BIN_DIR = join(larkBotRoot, 'tools', 'egress-guard', 'bin')
export const EGRESS_GUARD_PRELOAD = join(larkBotRoot, 'tools', 'egress-guard', 'preload.mjs')
// curl 壳本体：env-login --curl 带登录态发请求时直接起它（不靠 PATH 找壳），范围 / 方法照同一口径核。
export const EGRESS_CURL_GUARD = join(larkBotRoot, 'tools', 'egress-guard', 'curl-guard.mjs')
// 负责人维护的固定知识（runtime/knowledge/*.md，gitignore）：环境与部署等，只读答疑 / 实测的提示里带上（lib/lark-knowledge）。
export const larkKnowledgeDir = join(larkRuntimeDir, 'knowledge')
// 飞书应用 secret（0600，负责人放；lib/lark-tenant-token 直接读，不进进程环境——worker 起的 AI 子进程会继承整份环境）。
// 应用令牌缓存（0600，gitignore 的 *.local.json）：gateway / worker / poller 共用一枚，lark-cli 不再每个子进程各铸一次。
export const larkAppSecretPath = join(homedir(), '.config', 'acme-lark', 'lark-app-secret')
// 网关写接口的密钥（scripts/lark-bot 的 SECRET_FILE 同一份）：命令行发版（scripts/lark-ship.mjs）进程里没有 LARK_GATEWAY_SECRET 时，发版前自测派续修任务从这里读（只读）
export const larkGatewaySecretPath = join(homedir(), '.config', 'acme-lark', 'gateway-secret')
// 外部群走网页版 Lark 发话（lib/lark-web-send，aven 12-10）：负责人扫码登录的浏览器目录 + 只给它用的 playwright-core。登录态等于他的账号，
// 执行器沙箱读不到也改不了（lib/lark-executor-sandbox）；不用 ~/.lark-verify 那份 playwright——那里执行器能写。
export const larkWebHome = process.env.LARK_WEB_HOME || (process.env.NODE_TEST_CONTEXT ? join(larkRuntimeDir, 'lark-web') : join(homedir(), '.config', 'lark-web'))
// 会话 id（oc_）↔ 网页里的会话 id / 建群时间，认过一次记下来。
export const larkWebFeedsPath = join(larkRuntimeDir, 'lark-web-feeds.json')
export const larkTenantTokenCachePath = join(larkRuntimeDir, 'lark-tenant-token.local.json')

const DEFAULT_CONSUMER_ROOT = '/Users/you/github/acme-web'

// 只取路径相关的几个键；整份配置的结构校验由 lark-config.validateConfig 在启动时负责。
export const readLocalPathConfig = (configPath = larkLocalConfigPath) => {
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

// 业务主仓（acme-web）：env LARK_BOT_CONSUMER_ROOT > local.json consumerRoot > 默认。纯函数，可注入。
export const resolveConsumerRoot = ({ env = process.env, localConfig = readLocalPathConfig() } = {}) => {
  const value = nonEmpty(env.LARK_BOT_CONSUMER_ROOT) || nonEmpty(localConfig.consumerRoot) || DEFAULT_CONSUMER_ROOT
  return toAbsolute(value)
}

// PRD 缓存（prd-to-commit 落盘处）：env LARK_BOT_PRD_CACHE > 默认 ~/.prd-cache。bot 只往里写对接文档归档（lib/lark-api-doc）和每日备份的 git 提交（lib/lark-prd-cache-backup），每天备份后调 PTC 的 gc.mjs 清一次（lib/lark-prd-cache-gc）。
export const resolvePrdCacheRoot = ({ env = process.env } = {}) =>
  toAbsolute(nonEmpty(env.LARK_BOT_PRD_CACHE) || join(homedir(), '.prd-cache'))

const localPathConfig = readLocalPathConfig()
export const consumerRoot = resolveConsumerRoot({ localConfig: localPathConfig })
// worktree 约定：/Users/you/github/<项目ID>（主仓同级目录）
export const worktreesDir = dirname(consumerRoot)
export const prdCacheRoot = resolvePrdCacheRoot()
export const BUG_SPEC_EDIT_RULE = `Edit(/${prdCacheRoot}/*/browser-specs/bug-*.mjs)`

// 按项目归档的运行态目录。project 由调用方先经 safeProject 归一（防路径穿越）；空值归入 _adhoc。
export const attachmentsDirFor = (project, messageId) => join(larkAttachmentsRoot, project || '_adhoc', messageId)
export const auditDirFor = (project) => join(larkAuditsRoot, project || '_adhoc')

// 相对路径按 larkBotRoot 解析（入口包装传的 configPath 已是绝对路径，这里只兜底手工调用）。
export const resolveFromLarkBotRoot = (path) => (isAbsolute(path) ? path : join(larkBotRoot, path))
