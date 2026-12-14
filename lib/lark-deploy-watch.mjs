/**
 * 部署等待（aven 11-06「部署 dev / test」后半段）：worker 合完 MR 登记一条，网关每分钟看一眼「建置通知」群，
 * 这次合并要部署的每个 Label（exchange-<Label>）都出了卡就收口：
 *   · 全部部署成功 → 站点换上这次的构建后（lib/lark-deploy-rollout.mjs，最多再等 30 分钟）私信一句，开一条复测任务（实测契约，私信回结果），
 *     别人提的、这次带上的单回原话题说已经发了（lib/lark-ship-announce）；
 *   · 有失败卡 → 私信失败的流水线和构建地址，先不收口、记「等人重跑」（awaiting_rebuild）：bot 不自己触发构建（aven 12-01），
 *     人去 Jenkins 重跑成功后同一合并提交出了成功卡就接着核、复测；REBUILD_WAIT_MS 内没人重跑才收口成 failed（aven 12-07 PR-02875）；
 *   · 超过 deadline 还没等齐 → 私信在等哪张卡。
 * 登记一条一个文件（runtime/lark-deploy-watch/<id>.json）：worker 写、网关改，两边不抢同一个文件。只在有等待时才读群
 *（用负责人身份读，lib/lark-user-auth-guard 护着）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { writeFileAtomic } from './lark-fs.mjs'
import { join } from 'node:path'

import { matchDeployNotices, parseBuildNotice, projectForLabel } from './lark-build-notice.mjs'
import { runLarkCli } from './lark-cli.mjs'
import { sendChatNote } from './lark-group-exit.mjs'
import { ANY_ID } from './lark-project-id.mjs'
import { announceShipped, shippedInDeploy as shippedInThisDeploy } from './lark-ship-announce.mjs'
import { ENV_LOGIN_TOOL, consumerRoot, larkDeployWatchDir, prdCacheRoot } from './lark-paths.mjs'
import { PRE_ACTIVE_STATUSES, advancePreWatch } from './lark-pre-release.mjs'
import { DEPLOY_WAIT_MS, FAST_POLL_MS, deployDeadlineMs, isDeployWatchHot, pollMode, stretchedMinutes } from './lark-deploy-wait.mjs'
import { ROLLOUT_WAIT_MS, describePendingRollout, dropRolledPast, pendingRollout, readDeployedCommits } from './lark-deploy-rollout.mjs'
import { runGit } from './lark-git-committed.mjs'
import { gatewayPreDeps } from './lark-pre-release-io.mjs'
import { readBugMetaFromText } from './lark-bugtable-parse.mjs'
import { deriveContract } from './lark-task-contract.mjs'
import { deployNoteChatFor, homeChatIdFor } from './lark-outbound-routes.mjs'
import { deployMarkLine, markDeployedBugs } from './lark-bug-retest-mark.mjs'
import { collectShippedBugs } from './lark-bug-deploy-ledger.mjs'
import { attachBugSpecs, bugSpecLine } from './lark-bug-specs.mjs'
import { otherPortsOf } from './lark-bug-other-ports.mjs'
import { CHECK_ONLY_ENVS } from './lark-retest-scope.mjs'
import { findStaleRetests, gitRetestContains, staleBugRecordIds, supersedeStaleRetests, widenWatchScope } from './lark-retest-supersede.mjs'
import { finalStatusOf } from './lark-task-status.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'

// 「建置通知」群（外部群，bot 不在里面，用负责人身份读）。config.deployWatch.noticeChatId 可改。
export const DEFAULT_NOTICE_CHAT_ID = 'oc_00000000000000000000000000000002'
// 等多久、多久看一次在 lib/lark-deploy-wait（排队顺延截止、快到点勤看）；DEPLOY_WAIT_MS 从那里转出
export { DEPLOY_WAIT_MS }
const KEEP_FINISHED_MS = 7 * 24 * 60 * 60_000
// 构建失败后等人去 Jenkins 重跑多久（aven 12-07 PR-02875：web #3150 挂了、#3151 重跑成功，跟踪早收口了没人核）
export const REBUILD_WAIT_MS = 6 * 60 * 60_000
// 环境先后：需求到了后一个环境，前一个环境的部署等待就收口不管（aven 11-20）
const ENV_ORDER = ['dev', 'test', 'pre', 'online']

// ── 登记存储 ──────────────────────────────────────────────

const fileOf = (dir, id) => join(dir, `${String(id).replace(/[^\w.-]+/g, '_')}.json`)

export const writeWatch = ({ dir, entry }) => {
  mkdirSync(dir, { recursive: true })
  const path = fileOf(dir, entry.id)
  writeFileAtomic(path, `${JSON.stringify(entry, null, 2)}\n`)
  return entry
}

export const listWatches = ({ dir }) => {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => name.endsWith('.json')).flatMap((name) => {
    try {
      return [JSON.parse(readFileSync(join(dir, name), 'utf8'))]
    } catch {
      return []
    }
  })
}

// ── 复测任务 ──────────────────────────────────────────────

const short = (sha) => String(sha || '').slice(0, 8)
// 部署后这一步对人怎么叫：dev / test 只核部署（版本 / 产物 / 冒烟）不跑用例，叫「核对」；pre 还按用例复测，叫「复测」（aven 11-27）
const checkWordOf = (env) => (CHECK_ONLY_ENVS.includes(env) ? '核对' : '复测')

/** 这次部署带上的 P0 bug（aven 11-13：bug 工作流静默，只有 P0「修好—部署—复测通过」私信报）：同分支、bug 表来源、已修完、严重程度 P0。 */
// 已修完 = 收口后落在 done（lib/lark-task-status finalStatusOf：回写挂起算 done，回执没送达按它真正的结论；照旧不含 done_with_warnings）。
const bugFixed = (task) => finalStatusOf(task) === 'done'
export const pickP0Bugs = ({ watch, tasks = [] }) => tasks
  .filter((task) => isBugTableTask(task) && task.branch === watch.branch && bugFixed(task))
  .map((task) => ({ task, meta: readBugMetaFromText(task.text) }))
  .filter(({ meta }) => /^P0\b/i.test(String(meta.severity || '').trim()))
  .map(({ task, meta }) => ({ id: task.id, bugNo: meta.bugNo || task.recordId || task.id, title: String(task.summary || '').replace(/^修复：Lark bug 表(?:验退|待处理)项 /, '').slice(0, 80) }))

/**
 * 这次部署带上的 bug 修复（aven 11-23 PR-02374：原来只带「最近完成的那一单」的原话，另一单只有提交标题，测得浅）：
 * 同分支、bug 表来源、已修完、改动在这次合进环境的提交里（没记提交清单的旧登记不认，免得把之前发过的拉进来）。
 * 每单带原文（QA 报的现象 / 账号 / 活动 / 预期）和当时的修复结论，复测逐条验。
 */
export const pickShippedBugs = ({ watch, tasks = [] }) => (watch.commits?.length ? tasks : [])
  .filter((task) => isBugTableTask(task) && task.branch === watch.branch && bugFixed(task) && shippedInThisDeploy(task, watch.commits))
  .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
  .map((task) => {
    const meta = readBugMetaFromText(task.text)
    return { id: task.id, recordId: task.recordId || task.id, bugNo: meta.bugNo || task.recordId || task.id, severity: meta.severity || null, text: String(task.text || '').slice(0, 1500), conclusion: String(task.outcome?.summary || '').slice(0, 400) }
  })

/** 任务库里本分支已修完、但修复提交不在这次部署里的 bug 记录 ID（发版之后才修完的）：表里「待推版」那一路据此排除。 */
export const pickUnshippedBugRecordIds = ({ watch, tasks = [] }) => (watch.commits?.length ? tasks : [])
  .filter((task) => isBugTableTask(task) && task.branch === watch.branch && bugFixed(task) && !shippedInThisDeploy(task, watch.commits))
  .map((task) => task.recordId || task.id)

// 这次部署带上的 bug：任务库那一路 + 提交里的记录 ID + 表里这个需求「待推版」的单（lib/lark-bug-deploy-ledger；任务库 24 小时就清）。
const shippedBugsOf = ({ config, watch, deps }) => {
  const tasks = deps.store.list()
  return (deps.collectShippedBugs || collectShippedBugs)({ config, watch, fromTasks: pickShippedBugs({ watch, tasks }), notShipped: pickUnshippedBugRecordIds({ watch, tasks }) })
    .catch((error) => {
      console.warn(`[lark-gateway] 部署 ${watch.env}：凑这次带上的 bug 出错（只带任务库里的）：${String(error?.message || error).slice(0, 160)}`)
      return pickShippedBugs({ watch, tasks })
    })
}

// 纯函数：这单还涉及别的端时复测只核前端那部分（aven 11-26 BUG-8366：后端没写日志，复测把整单判「没生效」，前端那部分生效了却没把我从负责RD 去掉）。
export const otherPortsLine = (text) => {
  const others = otherPortsOf(String(readBugMetaFromText(text).ports || '').split(/\s*[、,，/]\s*/))
  return others.length
    ? `这单还涉及 ${others.join('、')}：只核前端这次改的那部分。前端那部分生效就记 ok（name 照常用 bug 编号开头），note 写剩下哪件是 ${others.join('、')} 的（接口与现象）；${others.join('、')} 那部分没好不算前端没生效、不记 not_usable——前端那部分本身没生效才记 not_usable。`
    : null
}

// dev / test 只核部署（aven 11-27，CHECK_ONLY_ENVS）：带上的 bug 只列出来给个背景，不逐条复测、不去环境照复现步骤点；bug 表按部署核对那一项改（lib/lark-bug-retest-mark retestItemForBug）
const checkOnlyBugsBlock = ({ bugs, watch }) => [
  `这次部署带上了 ${bugs.length} 个 bug 的修复（${watch.env} 只核部署：发之前本地自测已验过，部署后不逐条复测、不去环境照复现步骤点页面）：${bugs.map((b) => `${b.bugNo}${b.title ? ` ${b.title}` : ''}`).join('；')}。`,
  '不用给每个 bug 写一项；只在冒烟 / 部署核对报的问题正好落在某个 bug 改的页面上时，查清是部署没生效还是环境问题，那一项 name 用 bug 编号开头写结论。',
].join('\n')

const shippedBugsBlock = ({ bugs, watch, projectId = watch.projectId }) => !bugs.length ? null : CHECK_ONLY_ENVS.includes(watch.env)
  ? checkOnlyBugsBlock({ bugs, watch })
  : [
    `这次部署带上了 ${bugs.length} 个 bug 的修复，逐条复测：照每条原文里的环境、账号、活动、页面和复现步骤，对着「实际结果 / 预期结果」核对；items 里每条一项、name 用 bug 编号开头（如「BUG-8376 操作日志按 UTC+8」），不合并、不漏。`,
    // 有现成复现 spec 就直接跑（lib/lark-bug-specs，aven 11-25 BUG-8382 复测另写检查没生效、误判没验到）
    ...bugs.map((b) => {
      const specLine = bugSpecLine({ specs: b.specs, projectId, env: watch.env })
      const portsLine = otherPortsLine(b.text)
      return `<<<BUG ${b.bugNo}${b.severity ? `（${b.severity}）` : ''}\n${b.text}${b.conclusion ? `\n当时的修复结论：${b.conclusion}` : ''}${specLine ? `\n${specLine}` : ''}${portsLine ? `\n${portsLine}` : ''}\nBUG`
    }),
  ].join('\n')

/** 这次合进环境的提交清单（lib/lark-ship 合并前记下的）：复测范围就是它们；没记（旧登记）不出这一行。 */
const shippedCommitsLine = (watch) => !watch.commits?.length ? null : CHECK_ONLY_ENVS.includes(watch.env)
  ? `这次合进 ${watch.env} 的提交（只核部署，不按它们复测）：\n${watch.commits.map((line) => `- ${line}`).join('\n')}`
  : `这次合进 ${watch.env} 的提交只有这些，只测它们改到的东西；之前已经发过、这次没改的功能不测、不列进 items（提测前有全量复测）：\n${watch.commits.map((line) => `- ${line}`).join('\n')}\n范围按这些提交实际改了什么定：只改样式 / 文案 / 一个点的修复（如字号不对），就只核对那一点（打开页面量一下字号这种），items 一项就够；${prdCacheRoot}/<需求号>/browser-specs 里已有的整套 deployed spec 不跑，只跑正好覆盖这次改动的那一个，没有就现写一个最小检查。`

/** 复测要做什么：原任务（回复的那张卡出自的 / 同分支最近做完的那单）的原话和结论；没有原任务就按分支的提交。 */
export const buildRetestText = ({ watch, projectId = null, sourceTask = null, site = null, cards = {}, p0Bugs = [], shippedBugs = [], adminLogin = false }) => {
  const built = Object.values(cards).map((card) => `${card.project}${card.url ? ` ${card.url}` : ''}`).join('；')
  return [
    `复测 ${watch.env} 环境：${watch.branch} 已合进 ${watch.env}（合并提交 ${short(watch.mergeSha)}，MR ${watch.mr?.url || '?'}），Jenkins 已部署（${built}）。`,
    CHECK_ONLY_ENVS.includes(watch.env)
      // dev / test 只核部署（aven 11-27「构建前要加自测，省掉部署后的复测」）：能走到模型这一步是冒烟红了 / 部署核对报错，只查这个
      ? `${watch.env}${site ? `（${site}）` : ''} 只核部署、不复测（发之前本地自测已验过）：先用 tools/env-version.mjs ${watch.env} 核对站点跑的版本包含 ${short(watch.mergeSha)}；冒烟 / 部署核对报的问题查清是部署没生效（版本 / 产物不对）还是环境问题，写进 items。不逐项打开页面复测这次的改动。`
      : `去 ${watch.env} 环境${site ? `（${site}）` : ''}实测这次改动是不是都生效了：先用 tools/env-version.mjs ${watch.env} 核对站点跑的版本包含 ${short(watch.mergeSha)}，再逐项打开页面核对（要登录就登录），每项给结论和截图；没生效 / 有问题的写清现象。`,
    // 结论私信负责人、只讲主题（aven 11-13：部署后复测的结果发群太多、有干扰；私信内容要简化）。
    // 后台改动要真登录、真操作（aven 11-13「解决没有登录、没有点击」）：登录工具的输出里有看页面与写 deployed spec 的命令。
    // pre 11-25 起和 test 一样真操作（aven：pre 是独立预发库、可以写，能自动的尽量实测）
    adminLogin && !CHECK_ONLY_ENVS.includes(watch.env)
      ? `改动在后台（apps/admin、apps/futures-admin 及其 legacy-admin）的：先 \`node ${ENV_LOGIN_TOOL} --env ${watch.env}-admin\`，照它输出的说明做——每项改动都要在浏览器里真实操作到（打开页面、点、填、提交），只核对线上 JS 不算验过；\`${prdCacheRoot}/<需求号>/browser-specs/deployed-*.mjs\` 已有覆盖这次改动的直接跑（只跑覆盖这次改动的，不跑整套），缺的照说明补写一个再跑（spec 留着，下次部署接着用；业务写都真提交，不用声明写范围）；被写保护拦下 / 确实做不了的那一项才记 not_done。`
      : null,
    // 止损（aven 11-17）：11-17 08:40 的 test 复测 30 分钟超时整单失败——测号没开通合约，AI 去研究开通流程、反复重写 spec 耗光了预算。
    // 复测是「看这次改动生效没」，不是把环境补齐：前提不满足就按 not_done 收，一项最多两次尝试。
    // aven 11-24 PR-02698：test 后端整体 503，复测自己查到 isRegLogin=null 却当成字段为空，mock 跑绿的 spec 全报「已生效」，是乌龙。
    `环境接口回 5xx（网关 Service Unavailable / 502 / 504）就是环境挂了：先看状态码，jq 读出 null 不等于字段为空；靠接口的项一律记 not_done，note 第一句写「${watch.env} 后端 503（<接口>，<几点>查）」，同一原因合成一句；mock 了接口跑绿的 spec 只说明前端在 mock 数据下对，不能记成已生效。`,
    `复测不负责造前提：账号没开通某业务、环境没有这种数据、接口不通 / 超时、没有权限——这一项直接记 not_done，note 第一句写缺的前提，不去开通、不造数据、不改环境；一项最多试两次（同一个 spec 写了跑不通、改一次还跑不通就记 not_done）。已经验到的照常写进 items，别为没验到的一项把整单拖垮。`,
    // 后端没上这个环境不算生效（aven 11-18 PR-02374）：二期接口当时只在 dev，test 上 /page、lottery/* 回 403，
    // 复测把 403 说成「test 网关」，又拿一期活动、一期接口（详情 / 报名 / 领奖）跑通记了「已生效」——实际二期功能一项没验到。
    `改动要用到的后端接口这个环境还没有（新接口回 403 / 404、新字段没返回，而 dev 同接口正常）：说明后端还没发到 ${watch.env}，不是网关 / 权限问题；靠这些接口的那项记 not_done，note 第一句写「${watch.env} 后端还没上（<接口> 回 <状态>）」。拿老活动、老接口跑通不算这次改动生效；只验到新前端接老接口没出错的，name 照实写（如「新站活动页兼容一期活动」），别写成功能已生效。`,
    // 私信只发「环境 项目：已生效 / 部分生效 / 没生效」+ 每项改动一行（lib/lark-human-text sayRetestResult），answer / note / detailDoc 都不发。
    // aven 11-23 PR-02698：pre 复测六项各写一遍「没验证（pre 后端还没上…）」，读的人得自己归纳；同一个原因要先查实、写成同一句，私信里合成「…，所以 a、b、c 还没验」（lib/lark-human-text sayRetestResult）。
    `几项卡在同一个前提上（后端接口还没部到 ${watch.env}、账号没开通、环境没数据）：先实际查一次（发请求看返回，记下几点查的），这几项的 note 第一句写成逐字一样的一句人话，如「后台 common/ip/info 还没部到 ${watch.env}（11-23 12:56 查，返回里没有 isRegLogin）」，第一句里只用括号、不用逗号；私信会合成「<这句>，所以 a、b、c 还没验」。不要每项各写一遍原因。`,
    `结论只私信负责人、只看 report.items：这次改了几样东西就写几项，name 用一句话说改了什么（≤20 字，如「新建活动底栏去掉保存草稿」），mark：生效 ok、没生效 not_usable、没能验证 not_done（这两种 note 第一句写原因，≤40 字，如「后端 4027 返回 160002，活动没建出来」；生效的 note 留空）；不写版本号、环境限制、登录 / 截图说明这类过程，和这次改动无关的不列。`,
    // 只测这次带进环境的提交（aven 11-18：没有改动的不复测，浪费；提测前有全量复测）。
    // 按改动大小定范围（aven 11-23 PR-02766：只修了旧站 0 Fees 字号，复测却把 8 个 deployed spec 全跑了一遍；「只复测这个字就好，节约时间」）。
    // 之前发过、这次没动的功能，和待补验台账的 open 行（原 v1.13 F 顺带验）都不在部署复测里做。
    shippedCommitsLine(watch),
    watch.supersedes?.length ? `上一次合进 ${watch.env} 的复测（${watch.supersedes.map((s) => `${s.id} 部署 ${short(s.mergeSha)}`).join('、')}）还没出结论就被这次取代了：它的改动已经并进上面的提交清单，一起测。` : null,
    shippedBugsBlock({ bugs: shippedBugs, watch, projectId: projectId || watch.projectId }),
    // bug 单已逐条带上原文：原任务是其中一单就不再重复贴
    sourceTask && !shippedBugs.some((b) => b.id === sourceTask.id)
      ? `这次改动对应的任务 ${sourceTask.id}（${sourceTask.project || '无项目号'}）。原话：\n<<<SOURCE\n${String(sourceTask.text || '').slice(0, 2000)}\nSOURCE${typeof sourceTask.result === 'string' && sourceTask.result.trim() ? `\n当时的结论：${sourceTask.result.trim().slice(0, 600)}` : ''}`
      : sourceTask || watch.commits?.length
      ? null
      : `没有对应的 bot 任务：按 \`git log origin/${watch.env}\` 里 ${watch.branch} 的提交（相对合并前的 ${watch.env}）改了哪些页面来测${watch.projectId ? `，需求是 ${watch.projectId}` : ''}。`,
    p0Bugs.length && !shippedBugs.length && !CHECK_ONLY_ENVS.includes(watch.env) ? `这次部署带上了 P0 bug 的修复，必须逐条复测，items 里每条一项、name 用 bug 编号：${p0Bugs.map((b) => `${b.bugNo}${b.title ? ` ${b.title}` : ''}`).join('；')}。` : null,
  ].filter(Boolean).join('\n')
}

export const buildRetestTask = ({ watch, sourceTask = null, site = null, cards = {}, config, now = Date.now(), p0Bugs = [], shippedBugs = [] }) => {
  const projectId = sourceTask?.project || watch.projectId || TAG_ID_RE.exec(watch.branch || '')?.[1] || null
  const text = buildRetestText({ watch, projectId, sourceTask, site, cards, p0Bugs, shippedBugs: attachBugSpecs({ bugs: shippedBugs, projectId }), adminLogin: Boolean(config?.testAccounts?.[`${watch.env}-admin`]?.loginModule) })
  const base = {
    id: `retest-${watch.id}`,
    source: 'system',
    // 复测结论只私信负责人（aven 11-13「部署 dev/test/pre 后跑测试的结果不要发群了」）：不挂到下指令的群消息上。
    // 落在哪看去向表「部署复测」一行的 home（lib/lark-outbound-routes.mjs）：负责人私信；之后被改投，出口 sendReply 也会拉回。
    chatId: homeChatIdFor({ kind: 'retest', config, sourceChatId: watch.chatId }),
    chatType: 'p2p',
    messageId: null,
    replyTarget: null,
    threadRootId: null,
    operator: config.notifyOpenId,
    project: sourceTask?.project || watch.projectId || null,
    projectTitle: sourceTask?.projectTitle || null,
    text,
    summary: `复测 ${watch.env}：${watch.branch}`,
    attachments: [],
    addressedToBot: true,
    fromPrincipal: true,
    status: 'queued',
    // 契约直接定成实测（不过分类器）：交付的是实测结论，不改代码。
    intake: { classification: { decision: 'question', deliverable: 'verification', forMe: true } },
    // mergedAt：合进环境那一刻（部署复测换代判不了包含时按它分先后）；covers / supersedes：取代了旧复测时并进来的登记和那几单（lib/lark-retest-supersede）
    deployRetest: { watchId: watch.id, env: watch.env, branch: watch.branch, mergeSha: watch.mergeSha, mergedAt: watch.startedAt || null, ...(watch.covers?.length ? { covers: watch.covers, supersedes: (watch.supersedes || []).map((s) => s.id) } : {}), ...(p0Bugs.length ? { p0Bugs: p0Bugs.map((b) => b.bugNo) } : {}), ...(shippedBugs.length ? { bugs: shippedBugs.map((b) => ({ recordId: b.recordId, bugNo: b.bugNo })) } : {}) },
    // 复测的就是这次发的环境：带进环境核对（lib/lark-env-target checkEnvTarget，与群里点名环境的单同一个检查）——打的不是这个环境，「已生效」不算数。
    envTargets: [watch.env],
    createdAt: new Date(now).toISOString(),
  }
  return { ...base, contract: deriveContract(base) }
}

// ── 一轮 ──────────────────────────────────────────────────

// bot 任务的提交标题带「[<任务 id>]」：这单的改动在不在这次带进环境的提交里——判法只在 lib/lark-ship-announce shippedInDeploy 一份。

/**
 * 原任务：登记里点名的 > 同分支、最近完成的那单。
 * 登记记了本次提交（lib/lark-ship）时，同分支那单还得改动在这次的提交里——之前已经发过的单不再拉进来复测（aven 11-18）。
 */
export const pickSourceTask = ({ watch, tasks = [], get = () => null }) => {
  const named = watch.sourceTaskId ? get(watch.sourceTaskId) : null
  if (named) return named
  return tasks
    .filter((task) => task.branch && (task.branch === watch.branch) && !task.deployRetest)
    .filter((task) => !watch.commits?.length || shippedInThisDeploy(task, watch.commits))
    .sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)))[0] || null
}

/**
 * 开一张部署复测。同需求、同环境还没收口的旧复测由这单取代（lib/lark-requirement 定谁取代谁，lib/lark-retest-supersede 执行）：
 * 旧的结掉、不对外说话，它覆盖的提交并进这单一起测。返回 ownBugs = 这次要写「已发 X」的 bug（旧那次部署时写过的不再写）。
 */
const openRetest = async ({ watch, site, cards, deps }) => {
  const { config, now } = deps
  const tasks = deps.store.list()
  const sourceTask = pickSourceTask({ watch, tasks, get: (id) => deps.store.get(id) })
  const stale = await findStaleRetests({ watch, sourceTask, tasks, contains: deps.retestContains, now: now() })
  const scope = widenWatchScope({ watch, stale, watches: stale.length ? listWatches({ dir: deps.dir }) : [] })
  const shippedBugs = await shippedBugsOf({ config, watch: scope, deps })
  const task = deps.store.upsert(buildRetestTask({ watch: scope, sourceTask, site, cards, config, now: now(), p0Bugs: pickP0Bugs({ watch, tasks: deps.store.list() }), shippedBugs }))
  const closed = new Set(supersedeStaleRetests({ store: deps.store, stale, task }))
  const markedBefore = staleBugRecordIds(stale)
  // 站点换上了、开测了：别人提的、这次带上的单回原话题说已经发了（lib/lark-ship-announce，aven 12-04 PR-02838）。dev / test 与 pre 都走这里；
  // 只认这次登记本身（不是并进来的旧登记，旧的那次部署时已经说过）。没注入不说（单测默认不发）；说不成不挡开测。
  if (deps.announceShipped) await deps.announceShipped({ watch }).catch((error) => console.warn(`[lark-gateway] 部署 ${watch.env}：回原话题出错：${String(error?.message || error).slice(0, 160)}`))
  return { task, sourceTask, ownBugs: shippedBugs.filter((bug) => !markedBefore.has(bug.recordId)), superseded: stale.filter((older) => closed.has(older.id)) }
}

/**
 * 这次发版是不是在修环境：同一分支在同一环境的上一次发版 Jenkins 挂了（status failed）。返回挂的那次的登记或 null。纯函数。
 * 修环境的那次不因为同一分支之后发到了更后面的环境就不管（aven 11-27 PR-02679：dev 被构建不过的代码弄坏、修好重发，
 * 部署成功却被记成 superseded、没私信，不知道 dev 修好没有）。
 */
export const repairedFailureOf = ({ watch, all = [] }) => {
  const earlier = all
    .filter((other) => other.id !== watch.id && other.env === watch.env && other.branch === watch.branch && Date.parse(other.startedAt) < Date.parse(watch.startedAt))
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0]
  // failedAt：挂过、等人重跑的那次（被这次取代后状态是 superseded，仍算修回来，aven 12-07）
  return earlier?.status === 'failed' || (earlier?.failedAt && earlier.status !== 'deployed') ? earlier : null
}

const failedLine = (card) => `- ${card.project}：${card.stage === 'deploy' ? '部署' : '构建'}失败${card.url ? ` ${card.url}` : ''}`

/** 这次部署在卡片里的结果。 */
const matchOf = ({ watch, notices, isAncestor }) => matchDeployNotices({ env: watch.env, mergeSha: watch.mergeSha, labels: watch.labels, notices, isAncestor })

/**
 * 跑一轮。deps：readNotices({ sinceIso }) → 卡片数组（已解析）、isAncestor(a, b)（可选；网关闭包不许同步子进程，现在不传——
 * 卡片「新增提交」会列出这次的合并提交）、send({ chatId, messageId, text, taskId })（taskId：说的是哪张单，开测那句 = 复测单，回执记它上面）、
 * checkRollout({ watch, cards, notices }) → 还没换上这次构建的站点（可选，不传 = 卡齐就开测）、
 * store（upsert / list / get / supersedeRetest）、config、dir、now()、retestContains({ older, newer, env })（可选，部署复测换代判包含；不传按合并时间先后）。
 * 返回本轮收口的 [{ id, outcome }]。
 */
export const runDeployWatchTick = async ({ deps, only = null }) => {
  const { dir, now, config } = deps
  const all = listWatches({ dir })
  // pre（aven 11-13「发 pre」）走自己的几步：等构建卡 → 草稿 → 等负责人发 → 等 OPS 回信（lib/lark-pre-release.mjs）
  const isActive = (watch) => watch.status === 'waiting' || watch.status === 'awaiting_rebuild' || (watch.env === 'pre' && PRE_ACTIVE_STATUSES.includes(watch.status))
  // 收口超过 7 天的删掉
  for (const watch of all) {
    if (!isActive(watch) && now() - Date.parse(watch.finishedAt || watch.startedAt) > KEEP_FINISHED_MS) rmSync(fileOf(dir, watch.id), { force: true })
  }
  // only：快到点的那一拍只看勤看的几条（lib/lark-deploy-wait pollMode）；整轮不传
  const waiting = all.filter(isActive).filter((watch) => !only || only(watch))
  if (!waiting.length) return []
  const since = Math.min(...waiting.map((watch) => Date.parse(watch.startedAt))) - 5 * 60_000
  let notices
  try {
    notices = await deps.readNotices({ sinceIso: new Date(since).toISOString() })
  } catch (error) {
    console.warn(`[lark-gateway] 部署等待：读建置通知失败（下轮再看）：${String(error?.message || error).slice(0, 200)}`)
    notices = null
  }
  const settled = []
  const finish = (watch, outcome, extra = {}) => {
    writeWatch({ dir, entry: { ...watch, ...extra, status: outcome, finishedAt: new Date(now()).toISOString() } })
    settled.push({ id: watch.id, outcome })
  }
  // 同一分支先后两次合进同一环境：后一次的合并一定包含前一次（环境分支只往前走）。后一次已部署成功，前一次就算部署了——
  // Jenkins 会把连着的合并并成一次构建、卡片「新增提交」可能为空或只列最新的（11-13 PR-02263 test #140/#141 空列表、#142 只列后一次），
  // 前一次对不上卡会在超时后误报「没等到」。收口成 superseded：不私信、不另开复测（后一次的复测已经覆盖）。
  const deployed = all.filter((watch) => watch.status === 'deployed')
  const supersededBy = (watch) => deployed.find((later) =>
    later.env === watch.env && later.branch === watch.branch && Date.parse(later.startedAt) > Date.parse(watch.startedAt) &&
    watch.labels.every((label) => (later.labels || []).includes(label)))
  // 同一分支之后又发到了更后面的环境（dev → test → pre → online）：前一个环境不再管（aven 11-20 PR-02698「到了下一个环境，
  // 前面那个环境原则上就可以不用再管」）——不私信失败 / 超时、不开复测，收口成 superseded。
  const promotedBeyond = (watch) => all.find((later) =>
    later.branch === watch.branch && ENV_ORDER.indexOf(later.env) > ENV_ORDER.indexOf(watch.env) &&
    Date.parse(later.startedAt) > Date.parse(watch.startedAt))
  // 新的先处理：同一轮里后一次先收口，前一次才看得到它
  for (const watch of [...waiting].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))) {
    const repaired = repairedFailureOf({ watch, all })
    const beyond = repaired ? null : promotedBeyond(watch)
    if (beyond) {
      finish(watch, 'superseded', { supersededBy: beyond.id })
      continue
    }
    // 挂了在等重跑，同分支又重新合进同一环境：后一次的合并包含这次，交给后一次（它部署好了会说修回来了），这条不再等、不再私信
    const resent = watch.status === 'awaiting_rebuild' && all.find((later) =>
      later.id !== watch.id && later.env === watch.env && later.branch === watch.branch && Date.parse(later.startedAt) > Date.parse(watch.startedAt))
    if (resent) {
      finish(watch, 'superseded', { supersededBy: resent.id })
      continue
    }
    if (watch.env === 'pre') {
      const matchCards = ({ watch: w }) => (notices
        ? matchDeployNotices({ env: 'pre', mergeSha: w.mergeSha, labels: w.labels, notices: notices.filter((card) => card.stage === 'build'), isAncestor: deps.isAncestor })
        : { done: {}, pending: w.labels })
      const startRetest = async ({ watch: w }) => {
        if (!deps.store) return null
        const { task, ownBugs } = await openRetest({ watch: w, site: config.envSites?.pre || null, cards: w.cards || {}, deps })
        // pre 上线了（OPS 回信）：这次带上的 Pre 环境 bug「待推版」→「已推版」
        await (deps.markDeployedBugs || markDeployedBugs)({ config, env: 'pre', bugs: ownBugs, mergeSha: w.mergeSha, now: now() }).catch(() => [])
        return task
      }
      const checkRollout = deps.checkRollout
        ? ({ watch: w }) => deps.checkRollout({ watch: w, cards: w.cards || {}, notices: (notices || []).filter((card) => card.stage === 'build') })
        : undefined
      const step = await advancePreWatch({ watch, deps: { ...(deps.pre || {}), matchCards, startRetest, checkRollout, send: deps.send, now } })
      if (step.outcome) finish(watch, step.outcome, step.patch || {})
      else if (step.patch) writeWatch({ dir, entry: { ...watch, ...step.patch } })
      continue
    }
    const match = notices ? matchOf({ watch, notices, isAncestor: deps.isAncestor }) : { done: {}, pending: watch.labels }
    const failed = Object.values(match.done).filter((card) => !card.ok)
    if (failed.length && watch.status !== 'awaiting_rebuild') {
      // 部署失败照实私信负责人（aven 12-01：bot 不自己触发构建，要重跑人去 Jenkins 点）；私信一次，之后等重跑卡（每个 Label 认最新那张）
      await deps.send({ chatId: watch.chatId, messageId: watch.messageId, text: [`⛔ ${watch.branch} 合进 ${watch.env} 后 Jenkins 没过，没复测：`, ...failed.map(failedLine), `MR：${watch.mr?.url || '?'}`, `去 Jenkins 重跑成功后我接着核（等 ${REBUILD_WAIT_MS / 3_600_000} 小时）。`].join('\n') })
      writeWatch({ dir, entry: { ...watch, cards: match.done, status: 'awaiting_rebuild', failedAt: new Date(now()).toISOString() } })
      settled.push({ id: watch.id, outcome: 'awaiting_rebuild' })
      continue
    }
    // 等重跑期间：还是失败卡、或这轮没读到卡（不按部署截止判超时），只看重跑时限
    if (watch.status === 'awaiting_rebuild' && (failed.length || match.pending.length)) {
      if (now() - Date.parse(watch.failedAt) > REBUILD_WAIT_MS) {
        await deps.send({ chatId: watch.chatId, messageId: watch.messageId, text: `${watch.branch} 合进 ${watch.env} 挂了 ${REBUILD_WAIT_MS / 3_600_000} 小时没等到重跑成功，不等了、没${checkWordOf(watch.env)}（MR ${watch.mr?.url || '?'}）。` })
        finish(watch, 'failed', { cards: watch.cards || match.done })
      }
      continue
    }
    if (!match.pending.length) {
      // 卡齐不等于站点换好了（aven 11-19 PR-02779：pre 复测抢在站点切换前跑，报「没验证」）：站点版本对上这次的构建再开测
      const notRolled = deps.checkRollout ? await deps.checkRollout({ watch, cards: match.done, notices }) : []
      if (notRolled.length) {
        const since = Date.parse(watch.rolloutSince || '')
        if (!since) writeWatch({ dir, entry: { ...watch, cards: match.done, rolloutSince: new Date(now()).toISOString() } })
        else if (now() - since > ROLLOUT_WAIT_MS) {
          await deps.send({ chatId: watch.chatId, messageId: watch.messageId, text: `${watch.branch} 合进 ${watch.env} 的部署卡齐了 ${Math.round(ROLLOUT_WAIT_MS / 60_000)} 分钟，${describePendingRollout(notRolled)}，没${checkWordOf(watch.env)}。去 Jenkins / 环境上看一眼（MR ${watch.mr?.url || '?'}）。` })
          finish(watch, 'timeout', { cards: match.done })
        }
        continue
      }
      const { task, sourceTask, ownBugs, superseded } = await openRetest({ watch, site: config.envSites?.[watch.env] || null, cards: match.done, deps })
      // 部署好了：这次带上的 bug「待推版」→「已推版」（lib/lark-bug-retest-mark，照 livesite deployed.py；test / pre，dev 不改）
      const marked = deployMarkLine(await (deps.markDeployedBugs || markDeployedBugs)({ config, env: watch.env, bugs: ownBugs, mergeSha: watch.mergeSha, now: now() }).catch(() => []))
      // 上一次的复测被这次取代（它没有下文了）：这句里交代一下，不另发
      const word = checkWordOf(watch.env)
      const folded = superseded.length ? `上一次（${superseded.map((t) => short(t.deployRetest?.mergeSha)).join('、')}）的${word}还没出结论，并进这次一起${word === '核对' ? '核' : '测'}；` : ''
      const fixedNote = repaired ? `之前 Jenkins 挂了的那次（${short(repaired.mergeSha)}）修回来了，${watch.env} 恢复正常；` : watch.failedAt ? 'Jenkins 重跑过了；' : ''
      await deps.send({ chatId: watch.chatId, messageId: watch.messageId, text: `${deployTag({ watch, sourceTask })} ${watch.env} 部署好了（${Object.values(match.done).map((card) => card.project).join('、')}），${fixedNote}${folded}开始${word}，结果随后私信你。${marked ? `\nbug 表：${marked}。` : ''}`, taskId: task.id })
      finish(watch, 'deployed', { cards: match.done, retestTaskId: task.id })
      deployed.push({ ...watch, status: 'deployed' })
      continue
    }
    const later = supersededBy(watch)
    if (later) {
      finish(watch, 'superseded', { supersededBy: later.id })
      continue
    }
    // 这轮没读到群（飞书接口出错 / 应用被停）：看不见卡不等于没出卡，不判超时（11-26 13:06–13:38 应用不可用半小时）
    if (!notices) continue
    // 截止从流水线腾出来算起（合进时它正忙就顺延，lib/lark-deploy-wait；11-25 PR-02736 dev 卡在第 41 分钟才出，被 40 分钟死线误判）
    const deadline = deployDeadlineMs({ watch, notices, pending: match.pending })
    if (now() > deadline) {
      const queued = stretchedMinutes({ watch, deadline })
      await deps.send({ chatId: watch.chatId, messageId: watch.messageId, text: `${watch.branch} 合进 ${watch.env} 已经 ${Math.round((now() - Date.parse(watch.startedAt)) / 60_000)} 分钟${queued ? `（其中前面的构建排了 ${queued} 分钟）` : ''}，建置通知里还没等到 ${match.pending.map(projectForLabel).join('、')} 的部署卡，不等了、没${checkWordOf(watch.env)}。去 Jenkins 看一下流水线（MR ${watch.mr?.url || '?'}）。` })
      finish(watch, 'timeout', { cards: match.done })
    }
  }
  return settled
}

// 「部署好了」开头带上是哪个需求（aven 11-17：好几个单同时在发，光一句「test 部署好了」认不出是哪个）：
// 需求号（来源任务 / 发版指令里的 PR- / TR- / BUG-）→ 分支名里的需求号（bugfix/BUG-02205）→ 整个分支名（hofix/authEntry）。
const TAG_ID_RE = new RegExp(`(?<![\\w-])(${ANY_ID})(?![\\w-])`, 'i')
export const deployTag = ({ watch, sourceTask = null }) => {
  const id = sourceTask?.project || watch.projectId || TAG_ID_RE.exec(watch.branch || '')?.[1] || null
  return id ? id.toUpperCase() : (watch.branch || '')
}

// ── 网关接线 ──────────────────────────────────────────────

/** 读「建置通知」：负责人身份，倒序翻到 sinceIso 之前为止（最多 maxPages 页）。 */
export const readBuildNotices = async ({ chatId, sinceIso, run, maxPages = 4 }) => {
  const notices = []
  let pageToken = ''
  for (let page = 0; page < maxPages; page += 1) {
    const args = ['im', '+chat-messages-list', '--chat-id', chatId, '--order', 'desc', '--page-size', '50', '--no-reactions', '--format', 'json', '--start', sinceIso, ...(pageToken ? ['--page-token', pageToken] : [])]
    const result = await run(args, { identity: 'user' })
    let data
    try {
      const parsed = JSON.parse(result.stdout || '')
      if (parsed.ok === false || result.code !== 0) throw new Error(JSON.stringify(parsed.error || {}).slice(0, 200))
      data = parsed.data || {}
    } catch (error) {
      // stdout 空 / 不是 JSON 时原因在 stderr（11-26 应用被停那半小时只记了「Unexpected end of JSON input」，看不出是什么）
      const stderr = String(result.stderr || '').replace(/\s+/g, ' ').trim()
      throw new Error(`读建置通知失败（code ${result.code}）：${String(error?.message || '').slice(0, 120)}${stderr ? `；${stderr.slice(-200)}` : ''}`)
    }
    notices.push(...(data.messages || []).map(parseBuildNotice).filter(Boolean))
    if (!data.has_more || !data.page_token) break
    pageToken = data.page_token
  }
  return notices
}

/**
 * 网关里每 15 秒一拍：满一分钟跑一整轮（没有等待就什么都不做），其间只在有快到点的 dev / test 登记时看那几条（lib/lark-deploy-wait pollMode）。
 * deps 里缺的按网关默认补。
 */
export const startDeployWatch = ({ deps, intervalMs = FAST_POLL_MS }) => {
  let running = false
  let lastFullAt = 0
  const tick = async () => {
    if (running) return []
    running = true
    try {
      const at = deps.now()
      const mode = pollMode({ watches: listWatches({ dir: deps.dir }), now: at, lastFullAt })
      if (!mode) return []
      if (mode === 'full') lastFullAt = at
      return await runDeployWatchTick({ deps, only: mode === 'hot' ? (watch) => isDeployWatchHot({ watch, now: at }) : null })
    } catch (error) {
      console.warn(`[lark-gateway] 部署等待一轮出错：${String(error?.message || error).slice(0, 200)}`)
      return []
    } finally {
      running = false
    }
  }
  const timer = setInterval(tick, intervalMs)
  timer.unref?.()
  return { stop: () => clearInterval(timer), tick }
}

/**
 * 部署等待 / 发 pre 的进展走出口（lib/lark-group-exit sendChatNote，阶段 deploy_watch）：回在负责人私信里那条「部署 X」下面；
 * 登记里没有会话（群里下的不记会话，lib/lark-ship）或回不了就直发到他的私信（去向表 deployNoteChatFor）。
 */
export const sendWatchNote = ({ config, store, send = sendChatNote }) => ({ chatId, messageId, text, taskId = null }) =>
  send({ config, store, chat: deployNoteChatFor({ config, chatId, messageId, taskId }), phase: 'deploy_watch', text })

/** 网关用的真实依赖：负责人身份读建置通知、回在「部署 X」那条私信下面（回不了就直发）。 */
export const startGatewayDeployWatch = ({ config, store }) => startDeployWatch({
  deps: {
    dir: larkDeployWatchDir,
    config,
    store,
    now: Date.now,
    readNotices: ({ sinceIso }) => readBuildNotices({ chatId: config.deployWatch?.noticeChatId || DEFAULT_NOTICE_CHAT_ID, sinceIso, run: runLarkCli }),
    send: sendWatchNote({ config, store }),
    // 开测时回别人提的原话题「已经发了」（lib/lark-ship-announce）
    announceShipped: ({ watch }) => announceShipped({ watch, config, store }),
    // 发 pre：模板 / 草稿 / 收件箱都走负责人身份（lib/lark-pre-release-io.mjs）
    pre: gatewayPreDeps({ config }),
    // 部署复测换代：新的合并提交包含旧的吗（业务仓里异步 git，判不了按合并时间先后）
    retestContains: ({ older, newer, env }) => gitRetestContains({ older, newer, env }),
    // 复测前看站点实际版本（fetch，不跑子进程）：卡 / OPS 回信之后站点还要几分钟才换
    checkRollout: async ({ watch, cards, notices }) => {
      const deployed = await readDeployedCommits({ site: config.envSites?.[watch.env] || null })
      const pending = pendingRollout({ cards, deployed, notices: (notices || []).filter((card) => card.env === watch.env) })
      if (!pending.length) return pending
      // 站点比这次构建还新（后面紧跟着又推了提交）也算换好：业务仓里异步判祖先（lib/lark-git-committed runGit，不卡网关）
      await runGit(consumerRoot, ['fetch', '-q', 'origin', watch.env])
      return dropRolledPast({ pending, deployedFull: deployed, isAncestor: async (built, live) => (await runGit(consumerRoot, ['merge-base', '--is-ancestor', built, live])) !== null })
    },
  },
})
