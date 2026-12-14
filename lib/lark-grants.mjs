/**
 * 谁能触发什么，只在这一处（aven 11-26，借 google/agentmesh「默认不放行、按动作名授权」的做法收口）。
 *
 *   · 谁是负责人：只问 isPrincipal / principalIds（运行配置 notifyOpenId + allowedOpenIds）。别处不再自己拼这两个键、不再拿 open_id 跟
 *     notifyOpenId 比来判权限（私信落哪是去向表 lib/lark-outbound-routes principalChatOf 的事，不在这里）。
 *   · 谁能做哪件事：GRANTS 一个动作一行，canTrigger 按行核；表里没有的动作一律不放行。新增要核身份的动作先在这里加一行
 *     （__tests__/lark-grants.test.mjs 扫源码：表里每行都有调用点、调用点点的名字都在表里、表外不许再自己核负责人）。
 *
 * who：满足其一就放行
 *   principal  负责人本人（发话人 open_id 在负责人名单里；或任务上已记 fromPrincipal——入口按 isPrincipal 记的、或系统替他建的单）
 *   submitter  目标那张单的提单人（target.operator）
 *   asked      bot 为目标那张单 @ 过、在等的人（调用方从发件簿取，传 asked）
 *   sure       分类器有把握（high / medium，调用方传 sure）——给「别人说的也算，但要读得准」的动作
 *   anyone     谁都算（不核身份）：只给入口按结构已经收窄过的动作，登记在表里是为了「放行范围写明在一处」，要收窄改这一行
 *   named      行上 names 列出的人：名字只从人员名录认（lib/lark-people-directory personByName，配置 people + runtime/people.json），认出的 open_id 是发话人才算；
 *              名录认不出那个名字就不算（不猜、不写死 open_id）。调用方可传 people（单测），不传读运行态名录
 *   qa_fix     目标是 QA 用例修复单修好后系统建的那张发 test 单（lib/lark-ops-task qaFixShipTask）：只给 qa_fix_ship_test 那一行
 * bot 自己发起的发版（aven 12-01：自动发版统一关掉——原来的 ship_dev_auto / rebuild_dev_auto / ship_test_auto / ship_repair_auto /
 *   ship_resume_held 和「常驻授权」standing 这一类都删了）。发版只认负责人当次说的那句（ops / ops_run / ship_after_change）；可以发了 bot 私信他
 *  （lib/lark-ship-ready）。加载即核：哪一行再写 envs（只给自动发版用的）或 who 里有 standing，直接报错，运行配置的 autoShipDev 等开关是 true 也没有行可放。
 *   唯一例外登记在 AUTO_SHIP_EXCEPTIONS（aven 12-07 PR-02653 当面授权）：QA 用例修复单修好、本地自测过后发 test——只 test、只这一种单，
 *   行的 envs / who 必须和例外里写的一字不差，多一个环境、换一种单都按自动发版报错。
 * via：在哪说才算（结构，不读正文）
 *   dm         只认私信
 *   dm_or_at   私信，或群里 @ 了 bot
 *   （不写）    不在这里核——调用方按自己的结构核过（intake 的 addressed / toBot，入口本来只收 @bot / 私信 / 回 bot 的）
 */

import { personByName, personByOpenId } from './lark-people-directory.mjs'

export const principalIds = (config) => [...new Set([config?.notifyOpenId, ...(Array.isArray(config?.allowedOpenIds) ? config.allowedOpenIds : [])].filter(Boolean))]

export const isPrincipal = (config, openId) => Boolean(openId) && principalIds(config).includes(openId)

// 负责人的名字 / 别名：人只从名录认（lib/lark-people-directory，配置 people + runtime/people.json），不写死。飞书显示名常是「Aven.t」，
// 群里 / 台账里多写「Aven」：每个名字再带上点号前那段。名录里认不出就是空（不猜）。people 只给单测注入，不传读运行态。
export const principalNames = ({ config = {}, people } = {}) => [...new Set(principalIds(config)
  .flatMap((openId) => {
    const entry = personByOpenId(openId, { config, ...(people ? { people } : {}) })
    return entry ? [entry.name, ...(entry.aliases || [])] : []
  })
  .filter(Boolean)
  .flatMap((name) => [name, name.split('.')[0]])
  .filter(Boolean))]

// 只要负责人当次明说才发的环境（aven：pre / online 每次都要他明说）。12-01 起 dev / test 也一样不自动发，这份只留给说法用（lib/lark-wave-gate）
export const AUTO_FORBIDDEN_ENVS = Object.freeze(['pre', 'online'])

export const GRANTS = Object.freeze({
  // 运维：发 dev / test / pre、发 pre 邮件（入队、落地、执行各核一次）、「改完发 X」随改码单建发版单
  ops: { who: ['principal'], via: 'dm_or_at', why: '发版是对外动作，只听负责人（AGENTS：push 要当次授权）' },
  ops_run: { who: ['principal'], why: 'worker 执行运维单前再核一次（单子可能不是从入口来的）' },
  ship_after_change: { who: ['principal'], why: '「改完发 X」等同发版指令' },
  // 分类前的整句固定命令
  daily: { who: ['principal'], via: 'dm_or_at', why: '日报发 / 重发 / 暂停' },
  qa_run: { who: ['principal'], via: 'dm_or_at', why: '跑 QA 用例' },
  // QA 交来测试用例文档（aven 12-07 PR-02653，解读字段 qaCases）：发的人多半是 QA 不是负责人，别人说的要读得准；开跑走 lib/lark-qa-run 那一套（落盘 → 对照 PRD → 跑 web 用例 → 修 web bug → 回群）。
  // 发 test 不在这一行里，在下面 qa_fix_ship_test。
  qa_cases_intake: { who: ['principal', 'sure'], why: 'QA 交来本需求的测试用例文档，照 aven 12-07 的工作流开跑' },
  // 工作流最后一步「发 test」（aven 12-07 PR-02653 当面授权：「读出落盘 -- 分析与 prd 不相符的用例标记出来跳过 -- 跑完整个与web 端相关的用例 --
  // 有 web 端的 bug 迅速改掉 -- 结果回群 --- 发 test」，问修完要不要直接发 test 答「都可以」）：只放 QA 用例那条流程开的修复单修好提交后系统建的
  // 发 test 单（lib/lark-qa-followup → lib/lark-ops-task qaFixShipTask），worker 执行运维单时核（lib/lark-ops-run）；dev / pre / online、别的单子都不放。
  qa_fix_ship_test: { who: ['qa_fix'], envs: ['test'], why: 'QA 用例修复单修好、本地自测过后发 test（aven 12-07 PR-02653 当面授权，只 test、只这种单）' },
  project_chat: { who: ['principal'], why: '项目群绑定 / 认领 bug / 切 bug 发现档' },
  self_fix_finish: { who: ['principal'], via: 'dm', why: '自修工单收尾（合 / 撤）' },
  twin_label: { who: ['principal'], via: 'dm', why: '分身私信的固定回话：标注 / 放行草稿 / 同意升级 / 分身停（lib/lark-twin-label）' },
  twin_ask_answer: { who: ['principal'], via: 'dm', why: '引用分身「问你实情」的私信回的话，照着重判、回对方（lib/lark-twin-ask，aven 12-06）' },
  chat_retention: { who: ['principal'], via: 'dm', why: '退群保留名单' },
  worktree_keep: { who: ['principal'], via: 'dm', why: '需求 worktree 整删前私信的清单里「留下 <目录名>」（lib/lark-worktree-keep，aven 12-01）：删了要重建，只认他私信' },
  principal_channel: { who: ['principal'], via: 'dm', why: '私信主通道：回 bot 私信锚回任务、纠错、放行' },
  premail_reply: { who: ['principal'], via: 'dm', why: '直接回 pre 邮件预览私信「发」' },
  follow_until: { who: ['principal'], via: 'dm', why: '「跟到 XX 为止」（aven 12-08，lib/lark-follow-command）：提醒过就不跟是他的常设口径，要跟到底只听他私信里明说' },
  recall_sent: { who: ['principal'], via: 'dm', why: '撤回 bot / 分身发出去的消息（aven 11-30「私信说撤就撤」，lib/lark-recall-command）：撤回收不回来，只认他私信里说的' },
  // 分类后落地（lib/lark-intake-resolve）
  principal_command: { who: ['principal'], why: '分类器读出的负责人指令（发版、日报、纠错、扩大范围…），身份按结构再核' },
  control: { who: ['principal', 'sure'], why: '结束 / 先放着 / 问进度：别人说的要读得准' },
  self_answer: { who: ['principal', 'sure'], why: 'bot 直接答关于自己的问题：别人问的要读得准' },
  archive_decision: { who: ['principal', 'sure'], why: '读消息时当场把定下的口径记进需求档案（lib/lark-archive recordChatDecision，aven 12-05）：谁说的算（aven / 本需求产品、负责人）由模型读，别人说的要读得准' },
  ask_back: { who: ['principal'], why: '拿不准时反问确认：只追问负责人，别人的落疑似单' },
  // PTC 开工（aven 12-01）：一趟约 2.5 小时、改几十上百个文件，只有 aven / Marlow / Ralph 发的 PRD 直接开；别人发的按疑似单停下私信 aven，
  // 他回「继续任务 <id> 做」放行（release_suspect），lib/lark-routes-intake holdPtcStart
  ptc_start: { who: ['principal', 'named'], names: ['Marlow', 'Ralph'], why: '新需求按 PTC 开工（lib/lark-work-context isPtcTask）：只限 aven / Marlow / Ralph 发起' },
  // 任务上的动作
  release_suspect: { who: ['principal'], why: '疑似单只有负责人能放行，别人的话只追加' },
  approve_scope: { who: ['principal'], why: '同意扩大范围：分类器读出的、整句口令「确认扩大范围」都只认负责人（aven 11-26）；本机 lark-bot 命令行走网关续跑不经这里（本人在终端操作）' },
  retry_failed: { who: ['principal'], why: '点名续一条失败的单 = 重跑' },
  resume_bare: { who: ['principal', 'submitter', 'asked'], why: '话题里没说话只补了东西：提单人、负责人、bot 在等的人补的才算续跑' },
  close_task: { who: ['principal', 'submitter'], why: '结单（「不用做了」、只记一笔顺带结、口令「结单 <id>」）' },
  bug_reply_note: { who: ['principal', 'sure'], why: '只记一笔的对接答复写回已收尾 bug 单的备注（判归后端的顺带去掉前端，lib/lark-bug-reply-note）：别人说的要读得准' },
  reopen_task: { who: ['principal', 'submitter'], why: '口令「重开 <id>」' },
  reopen_bug_record: { who: ['principal'], why: '负责人重开已修完（待推版 / 已推版）的 bug 单：表状态改回修复中、单回到前端手里（流转 principalReopen，aven 11-27 BUG-8482；lib/lark-bugtable-writeback）' },
  see_all_tasks: { who: ['principal'], why: '口令认不出目标时列候选：负责人看全部，别人只看自己 / 本群的' },
  // 12-01 B5 补登记（aven 12-01 定：维持现有放行范围，只是登记成行、调用处走 canTrigger）
  resume_task: { who: ['anyone'], why: '「继续任务 <id>」续挂起单：入口只收 @bot / 私信 / 回 bot 的，谁说都续；疑似单放行（release_suspect）、扩大范围（approve_scope）、重跑失败单（retry_failed）另有行只认负责人（lib/lark-control-channel handleResume）' },
  bug_comment_wake: { who: ['anyone'], why: 'bug 记录评论里 @ 我 / @ bot 叫醒这单（续跑 / 重开 / 新建）：评论人是谁都接，单子已推版 / 已结不重跑由状态定（lib/lark-bug-mention handleMentions）' },
  bug_record_reopen: { who: ['anyone'], why: 'bug 表里这条记录被人改了（状态 / 负责RD / 备注新行，bot 自己写的不算）→ 挂起的续跑、转走 / 失败的重开：改的人是谁都算，24 小时最多 3 次（lark-bugtable-poller followRecordChange，lib/lark-bug-record-watch）' },
})

// bot 自己发起发版的例外（只此一行，aven 12-07 PR-02653 当面授权）：GRANTS 里同名那一行的 envs / who 必须和这里一字不差才不算问题。
export const AUTO_SHIP_EXCEPTIONS = Object.freeze({
  qa_fix_ship_test: Object.freeze({ envs: Object.freeze(['test']), who: Object.freeze(['qa_fix']) }),
})
const sameList = (a = [], b = []) => a.length === b.length && a.every((item, index) => item === b[index])
const isExcepted = (name, grant, exceptions) => Boolean(exceptions[name]) && !grant.standing && sameList(grant.envs, exceptions[name].envs) && sameList(grant.who, exceptions[name].who)
// 加载即核（aven 12-01 bot 自动发版全关）：不许有给 bot 自己发起发版的行——带 envs（按环境放行的自动发版）、或 who 里有 standing（常驻授权）；例外见上
export const autoShipGrantProblems = (grants, exceptions = AUTO_SHIP_EXCEPTIONS) => Object.entries(grants)
  .filter(([, grant]) => grant.envs || grant.standing || (grant.who || []).includes('standing'))
  .filter(([name, grant]) => !isExcepted(name, grant, exceptions))
  .map(([name]) => `${name}：bot 自动发版 aven 12-01 全关，发版只认负责人当次说（ops / ship_after_change）；唯一例外是 QA 用例修复单发 test（AUTO_SHIP_EXCEPTIONS）`)
const problems = autoShipGrantProblems(GRANTS)
if (problems.length) throw new Error(`[lark-grants] ${problems.join('；')}`)

const roleHolds = {
  principal: ({ config, sender, fromPrincipal }) => fromPrincipal === true || isPrincipal(config, sender),
  submitter: ({ sender, target }) => Boolean(sender) && Boolean(target?.operator) && sender === target.operator,
  asked: ({ sender, asked }) => Boolean(sender) && Array.isArray(asked) && asked.includes(sender),
  sure: ({ sure }) => sure === true,
  anyone: () => true,
  // QA 用例修复单修好后系统建的发 test 单（lib/lark-ops-task qaFixShipTask）：系统建、接在那张修复单后面，只看结构
  qa_fix: ({ target }) => target?.source === 'system' && target.commandTypeSource === 'qa_fix' && Boolean(target.qaFixShip?.fixTaskId) && target.shipAfter === target.qaFixShip.fixTaskId,
  named: ({ config, sender, grant, people }) => Boolean(sender) && (grant?.names || []).some((name) => personByName(name, { config: config || {}, ...(people ? { people } : {}) })?.openId === sender),
}

const viaHolds = {
  dm: ({ chatType }) => chatType === 'p2p',
  dm_or_at: ({ chatType, mentionedBot }) => chatType === 'p2p' || mentionedBot === true,
}

/**
 * action：GRANTS 里的动作名；sender：发话人 open_id；fromPrincipal：任务上记的负责人标记（只有任务时传）；
 * chatType / mentionedBot：via 要核时传；target：目标那张单（submitter 用）；asked：bot 在等的人；sure：分类器有把握。
 * people：named 用的名录（runtime/people.json 形状），只给单测注入；不传读运行态。env：行上写了 envs（只有例外那一行）时要发的环境，不在里面不放行。
 */
export const canTrigger = ({ action, config, sender = null, fromPrincipal = false, chatType = null, mentionedBot = false, target = null, asked = [], sure = false, people = null, env = null }) => {
  const grant = GRANTS[action]
  if (!grant) {
    console.warn(`[lark-grants] 动作「${action}」没在授权表里登记，按不放行处理`)
    return false
  }
  if (grant.via && !viaHolds[grant.via]({ chatType, mentionedBot })) return false
  if (grant.envs && !grant.envs.includes(env)) return false
  return grant.who.some((role) => roleHolds[role]?.({ config, sender, fromPrincipal, target, asked, sure, grant, people }) === true)
}
