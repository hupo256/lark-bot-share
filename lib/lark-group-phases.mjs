/**
 * 群 / 私信消息出口规则表（从 livesite 搬来，aven 2026-10-27 的做法）：每种消息（phase）适用哪些出口规则，只在这里声明。
 *
 * livesite 教训（10-26 日报缩水）：给群出口加「超长整段转文档」时规则写死在发送函数里对所有消息生效，没有地方逼人逐类决定。
 * 约束：
 *   · 每种 phase 每一列都必填，没有默认值；加载时校验，缺列 / 值不合法直接抛错（bot 起不来、单测红）。
 *   · 给出口加一条新规则 = 在 POLICY_COLUMNS 加一列，每种 phase 都得填上。
 *   · sendReply 收到表里没有的 phase 拒发；单测扫全部源码里的 `phase: '…'` 字面量，必须都在表里。
 *   · 私信负责人的每一种（sendPrincipalNote 的 kind）同样逐行声明在下面的 PRINCIPAL_TABLE（同一套列、同一个校验）：表里没有的 kind 拒发。
 *     分两段而不是一张平表：kind 同时是任务回执的类型（主通道按它锚回，lib/lark-principal-channel），done / reminder 这几个名字和会话消息的 phase 重名、怎么发却不一样。
 *
 * 和 lib/lark-outbound-routes.mjs（任务消息去向表）的分工：本表只管「每种消息怎么发」；「哪类任务、在哪个状态，消息去哪、能用哪些形式」在去向表。
 * 去向表引用本表（它的 FORM_PHASES：结论 done / 要材料 blocked_ask / 对接文档 api_doc / 联调阻塞 api_blocker），加载时核对这些 phase 在本表里、
 * 是回复原消息的，且允许带细节文档的结论对应的 done 是超长转文档——改这四行的 anchor / done 的 overflow 会被它拦下。
 */

// 列 → 合法取值。
//   overflow：正文超过 GROUP_TEXT_MAX 时——to_doc 整段转 Lark 文档、群里留第一行 + 链接；as_is 原样发。
//   dedupe：出口闸——content_24h 同内容 24 小时只发一次；per_person_2min 对同一人同主题 2 分钟一条；per_message_24h 对同一条消息（任务 id）
//           同阶段 24 小时只回一次、不看内容（自答 / 追问这类「对某条消息的回复」：两个人问同样的问题各自要得到答复，11-03 R11）；
//           content_per_anchor_24h 同内容回同一条消息（anchor）24 小时只发一次，回另一条消息照发（控制通道回话，b4 波 6 E1）；
//           per_key_24h 同一个幂等键 24 小时只发一次、不看内容（私信负责人：键 = 任务 + 代次 + 短码 / 消息 id + 短码 / 日期，
//           同一件事重试不发第二遍，换代、换一条消息照发；没带键的不拦——「好，知道了。」这类回话内容天天一样，不能按内容去重）。
//   anchor：reply_origin 回复原消息（原消息在话题里就回话题，失败回落直发群）；send 直接发到 chatId / 私信。
//   receipt：task 发成功登记成任务回执（回复这条能锚回任务）；none 不登记（日报汇总这类没有任务）。
//   voice：发之前要不要按 aven 的说话方式结合上下文重写（lib/lark-voice，aven 11-19「不要用模板语言去套，讲人话」）——
//          reply 回话（一两句收住）/ report 汇报（大纲 + 详情链接）/ ask 找人要东西 / chase 催一下 / keep 原样发
//          （固定话术、负责人已放行的原文、格式是契约的提醒）/ principal 私信负责人（先结论、他要做的放第一行，只用在 PRINCIPAL_TABLE）。
//          群消息发到负责人自己的私信里时（他私信发起的任务），出口把非 keep 的按 principal 说（对他说，不是替他说）。
//          这一列只管代码拼的草稿：写好的话（前台 / 执行器按 aven 口吻写的 say，调用方标 voiced）不论哪行都原样发，出口只做结构检查（11-21）。
//   commit：这句话对「回复义务」（lib/lark-reply-obligation，答应了就得有下文）意味着什么，发成功时由出口记——
//          promise 许诺了之后给结果（「收到，稍后回你」「正在修复」「做完在这里回你结果」）：开 / 续这条义务，4 小时没结论巡检会提醒负责人；
//          conclude 就是下文本身（结论、记下了、要材料、自答、追问、放行的草稿）：结掉这条义务；none 两者都不是（催办、回话、文件、提醒）；
//          hold 只用在私信负责人的 held：群里那句没发、草稿扣下给他看（「就这样回」放它），出口在私信时把草稿记成扣下（sendPrincipalNote 带 held）。
//          调用方不自己记许诺 / 下文 / 扣下（12-01 C5，__tests__/lark-reply-obligation-writers.test.mjs 扫源码）。
//   fresh：发出前要不要核一次这一串（aven 11-23「不等」，docs/plan/plan-context-2026-11-23.md 第 4 节；出口 lib/lark-group-exit preSendCheck）——
//          check 对人回的话（收到 / 记下了 / 自答 / 追问 / 结论 / 要材料）：发之前看这一串在我们读完之后有没有新消息——负责人本人已经在这一串里
//          回了就不发；别人又说了话、调用方还能重判的就带上重判；skip 其余（固定回话、提醒、文件、告警…）不核。
//          dm 只核分身代答的私聊（aven 12-06：放行 / 自动发出前，他本人在那段私聊里自己说过话就不发），群里的照 skip。
export const POLICY_COLUMNS = Object.freeze({
  overflow: ['to_doc', 'as_is'],
  dedupe: ['content_24h', 'per_person_2min', 'per_message_24h', 'content_per_anchor_24h', 'per_key_24h'],
  anchor: ['reply_origin', 'send'],
  receipt: ['task', 'none'],
  voice: ['reply', 'report', 'ask', 'chase', 'keep', 'principal'],
  commit: ['promise', 'conclude', 'none', 'hold'],
  fresh: ['check', 'skip', 'dm'],
})

// overflow（aven 11-12）：「摘要 + 文档链接」只留给报告 / 测试结果——done（改码只在出结论时走它，代答 / 实测的报告不论状态都走它）
// 和放行的草稿 held_release；收到 / 记下了 / 要材料 / 自答 / 追问 / 对接文档那句一律原样整段发。
const TABLE = {
  ack: { overflow: 'as_is', dedupe: 'per_person_2min', anchor: 'reply_origin', receipt: 'task', voice: 'keep', commit: 'promise', fresh: 'check' },
  noted: { overflow: 'as_is', dedupe: 'per_person_2min', anchor: 'reply_origin', receipt: 'task', voice: 'reply', commit: 'conclude', fresh: 'check' },
  done: { overflow: 'to_doc', dedupe: 'content_24h', anchor: 'reply_origin', receipt: 'task', voice: 'report', commit: 'conclude', fresh: 'check' },
  blocked_ask: { overflow: 'as_is', dedupe: 'content_24h', anchor: 'reply_origin', receipt: 'task', voice: 'ask', commit: 'conclude', fresh: 'check' },
  // 接口对接文档（lib/lark-api-doc）：先单发 md 文件，这一句回在文件消息的话题里 @ 后端（文件那条由 lark-api-doc 自己登记回执）。
  api_doc: { overflow: 'as_is', dedupe: 'content_24h', anchor: 'reply_origin', receipt: 'task', voice: 'keep', commit: 'conclude', fresh: 'skip' },
  // 接口阻塞（lib/lark-api-blocker）：报错截图单发，话题里「@人 联调阻塞：…」+ 说明（截图那条由 lark-api-blocker 自己登记回执）。
  api_blocker: { overflow: 'as_is', dedupe: 'content_24h', anchor: 'reply_origin', receipt: 'task', voice: 'keep', commit: 'conclude', fresh: 'skip' },
  // 分类器那句自答 / 追问单独回到原消息（「收到」已发过固定句 / 被闸拦了之后，lark-intake-ack deliverFollowUpReply）：
  // 固定能力答复最容易撞内容，按消息去重而不是按内容。
  self_answer: { overflow: 'as_is', dedupe: 'per_message_24h', anchor: 'reply_origin', receipt: 'task', voice: 'reply', commit: 'conclude', fresh: 'check' },
  ask_back: { overflow: 'as_is', dedupe: 'per_message_24h', anchor: 'reply_origin', receipt: 'task', voice: 'reply', commit: 'conclude', fresh: 'check' },
  // 本轮续跑那句话的回话（lib/lark-round-ask，lark-delivery roundAnswerOf）：回到说那句话的消息下。同一单不同轮可能被同一人问两次，
  // 不能按任务去重（per_message_24h 认任务 id），按「同内容回同一条消息」去重。
  round_answer: { overflow: 'as_is', dedupe: 'content_per_anchor_24h', anchor: 'reply_origin', receipt: 'task', voice: 'reply', commit: 'conclude', fresh: 'skip' },
  // 缺陷单确定原因后、开始改之前先说的「原因 + 正在修复」（lib/lark-runner-steps causeNotifier，aven 11-18）：同一单换代重跑原因可能变，按「同内容回同一条消息」去重。
  cause: { overflow: 'as_is', dedupe: 'content_per_anchor_24h', anchor: 'reply_origin', receipt: 'task', voice: 'reply', commit: 'promise', fresh: 'skip' },
  // 挂起催办（lib/lark-parked-reminder）：fresh 不核——出口那道看的是「读完之后谁说了话」，催办要的是「在等的那个人在要他东西之后回了没有」，
  // 由催办器发之前自己核（waitAnswered，同一套「同一串」判法），回了的不催、记在任务上（aven 11-28）。twin.chase 开时从负责人账号发（onBehalf）。
  reminder: { overflow: 'as_is', dedupe: 'per_person_2min', anchor: 'reply_origin', receipt: 'task', voice: 'chase', commit: 'none', fresh: 'skip' },
  // 按时提醒（lib/lark-timed-remind，aven 11-24）：到点回到当初要提醒的那条消息下 @ 他；那句是分类器按 aven 口吻写好的，一条提醒只发一次。
  timed_reminder: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'task', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 负责人这边定稿的原文，原样发、不再核这一串：他回「就这样回」放行的草稿（lib/lark-delivery deliverHeldGroupReply），
  // 和终端结单带的那句 lark-bot close --say（lib/lark-close-say，aven 11-28）。
  held_release: { overflow: 'to_doc', dedupe: 'content_24h', anchor: 'reply_origin', receipt: 'task', voice: 'keep', commit: 'conclude', fresh: 'skip' },
  // 控制通道回话（结单 / 续跑 / 找不到任务 这类一句话）。
  // 同一个人两分钟内可能连发「取消任务 x」「重开任务 x」，回话不能按人去重，只按内容去重。
  // 内容去重只在同一条消息上算（b4 ep-1021-193c03 d5dbb4c4 / cb660733：同一单第二次被人续跑，「好，收到补充，接着做「…」」
  // 跟上次回别人那条的一字不差，被 24h 内容闸拦下，发话的人一个字都没收到）。
  notice: { overflow: 'as_is', dedupe: 'content_per_anchor_24h', anchor: 'reply_origin', receipt: 'task', voice: 'reply', commit: 'none', fresh: 'skip' },
  // 负责人补料续跑前告诉被要过材料的人「不用再补了…做完在这里回你结果」（lib/lark-group-exit sendResumedAskerNotice）：同控制通道回话，但它许诺了结果。
  resumed_notice: { overflow: 'as_is', dedupe: 'content_per_anchor_24h', anchor: 'reply_origin', receipt: 'task', voice: 'reply', commit: 'promise', fresh: 'skip' },
  // 自修工单回原话题（lib/lark-self-fix-run：这次没改成 / 已上线）：固定句，原样发。
  self_fix_thread: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 负责人的指令（绑定项目群 / 认领 bug / 切测试档，lib/lark-project-chat-sync）的回话：回在指令那条消息下，固定句原样发。
  directive_reply: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 负责人私聊指示里口述的回群那句（lib/lark-dictated-reply，aven 12-09 TR-02342）：并单当场代他回在那条群消息下，他的原话原样发；
  // 回的就是对方那句，义务结掉（conclude）；他点名要回的，不核「他本人回没回」。
  dictated_reply: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'task', voice: 'keep', commit: 'conclude', fresh: 'skip' },
  // 部署等待 / 发 pre 的进展（lib/lark-deploy-watch、lib/lark-pre-release）：回在「部署 X」那条指令下，没有就直发。不带幂等键（登记收口了就不会再发），闸不拦。
  // receipt=task：带了 taskId 的（「部署好了，开始复测」带刚开的复测单）记成那张单的回执——他回这条「这单不用复测」要锚回复测单，
  // 原来不记，回了只能列候选问回去（11-24 PR-02736、11-27 PR-02679 两次）。没带 taskId 的（构建失败 / 超时）照旧不记。
  deploy_watch: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'task', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 文件 / 图片消息（对接文档 md、联调阻塞截图，sendFileReply）：单发成一条、不挂原话题（要在它上面开新话题）；去重靠幂等键。
  api_doc_file: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'send', receipt: 'task', voice: 'keep', commit: 'none', fresh: 'skip' },
  api_blocker_image: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'send', receipt: 'task', voice: 'keep', commit: 'none', fresh: 'skip' },
  // bug 单等别人给信息（产品口径 / 文案）：待确认 md 单发项目群 + 话题里 @ 要回答的人（lib/lark-bug-confirm-doc，aven 11-24）。
  // 两条都登记成任务回执：对方在话题里回就续跑这单。bug 单只有这两种能进群（lib/lark-outbound-routes BUG_GROUP_PHASES）。
  bug_confirm_file: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'send', receipt: 'task', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 话题里那句（aven 11-27：不套「待确认：…有 N 个问题需要你定一下」模板）：草稿带这单的标题和要定的问题，出口按说话方式改写成一两行（voice=ask）。
  // 改写后每次字面不同，所以按幂等键去重（任务 + 代次），回执重试不发第二遍。
  bug_confirm: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'task', voice: 'ask', commit: 'conclude', fresh: 'skip' },
  // bug 表记录下的评论（lib/lark-group-exit sendBugComment，aven 12-01「表评论算对人说的话」收进出口）：部署核对通过 @ 测试复验、Web 端改完 cc 别的端、
  // 分诊结论 @ 接手 / 拍板的人（lib/lark-bug-retest-mark、lib/lark-bug-qa-return、lib/lark-bug-triage-comment）。身份按去向表 senderIdentityOf（评论一律 bot）。
  // 内容是代码拼的固定句（@ 人 + 一句），原样发；不登记任务回执（评论不是 IM 消息，对方回评论由评论缓存认，lib/lark-bug-comments-read）；
  // 不算许诺 / 下文（回复义务记的是会话里的话）。去重靠幂等键（没带键不拦：同一单重开后再部署要再 @ 一次测试，不能按内容拦）。
  // 能撤：recallSent 按评论 id + reply_id 调 drive +delete-reply（删掉评论里唯一那条回复）。
  bug_comment: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'send', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 被 bug 评论 @ 叫醒的那一轮，结论回在那条评论楼里（lib/lark-bug-mention-reply，drive +add-reply）；楼回不了调用方改发 bug_comment。
  // 回话是执行器写的（去掉内部信息），原样发；同一条评论只回一次由调用方记（task.commentReplied）。可撤，同上。
  bug_comment_reply: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 结论附的截图（outcome.images，sendThreadImages，aven 11-23 PR-02698）：群回复之后逐张回在同一条原消息的话题里；去重靠幂等键（任务 + 代次 + 序号）。
  reply_image: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 审批群里 Nora 转发的邮件（Aven.bot 代跑审批邮件助手那份，lib/lark-forwarded-mail-proxy，aven 11-24）：回在那张转发卡的话题里——
  // 有规则就是评分，没规则说攒到第几封。评分格式是契约，原样发；一封只回一次（键 = 消息 id）。
  mail_score: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 分身的草稿被负责人放行（他回「发」，lib/lark-twin-draft，aven 11-28）：从他的账号回在原消息下；那段是他看过的原文，原样发；一条草稿只发一次（键 = 原消息 id）。
  // 私聊的发出前核他本人回没回（fresh=dm，aven 12-06）：从原消息那一刻起他在那段私聊里自己说过话（不算我们用他账号发的）就不发、草稿结掉。
  twin_release: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'none', voice: 'keep', commit: 'conclude', fresh: 'dm' },
  // 并进别条一起答的问、那条答完之后才认出来（lib/lark-twin-joins，aven 12-07 PR-02653）：结论是他账号发的改不了，就回在结论那条下面「cc @人」；
  // 固定句原样发、不登记回执、不算许诺 / 下文；一条被并的问只补一次（键 = 那条消息 id）。bot 发的结论直接编辑追加（editSentAppend），不走这行。
  joined_cc: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 在任务那条消息上贴表情（出口 reactOnTask，lib/lark-routes-intake 分类落地）：不是消息，这两行只为 commit 列——贴上了按它记回复义务（12-01 C5，
  // 原来 lib/lark-ack-reaction 自己记）。react_ack：要动手的单的回执（OK / Get）= 接了、会去做，算许诺，结论没给照样会催；
  // react_social：寒暄 / 夸 / 道谢 / 知会贴一个 = 这就是回应，算下文。其余列照 twin_react 填（不发消息，用不上）。
  react_ack: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'none', voice: 'keep', commit: 'promise', fresh: 'skip' },
  react_social: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'none', voice: 'keep', commit: 'conclude', fresh: 'skip' },
  // 分身用负责人的账号在通知上贴表情（lib/lark-group-exit reactAsPrincipal）：不是消息，只在发件簿记一笔，这一行声明它的记法。
  twin_react: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 线上值班单改到了别人最近提交的代码（lib/lark-duty-delivery，aven 12-04）：从他的账号私聊那位同事一句「改了你哪几个文件、为什么、分支在哪」；
  // 主动发的，按降级规则管（lib/lark-twin-lanes PROACTIVE_PHASES）。句子按提交的事实拼，原样发；一张单对一个人只发一次（键 = 单 + 人）。
  duty_author: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'send', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 发到环境、开复测那一刻回别人提的原话题「已经发了」（lib/lark-ship-announce，aven 12-04 PR-02838：答过「部署后就能看到」，发了 pre 话题却没下文）：
  // 回原消息（在话题里就回话题）、@ 提需求的人；句子按事实拼（需求 + 环境），原样发；这就是当初那句许诺的下文（commit=conclude）；
  // 登记成那张单的回执（对方回「还是不对」能锚回原单）；同一话题同一环境只说一次（键 = 环境 + 话题）。主动发的，按降级规则管（lib/lark-twin-lanes PROACTIVE_PHASES）。
  shipped: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'task', voice: 'keep', commit: 'conclude', fresh: 'skip' },
  // 部署复测碰上环境接口报错（lib/lark-env-down-post，aven 11-30）：项目群里发一条新的 @ 后端（没有原消息就直发，它自己开话题），后端修好了在它的话题里回「已解决」。
  // 句子按 envDown 的事实拼、带飞书表情码，原样发；回执记在复测单上（后端在话题里回就锚回这单）；一代只发一次（键 = 复测单 + 代次）。
  env_down_ask: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'task', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 「发 OL」送审（lib/lark-ship-online，aven 12-04）：负责人回「发 OL <需求号>」后，从他的账号（群 → 分身带标记）在 Web组 直发一条
  // 「<MR 链接> [需求号]需求名 验收通过，需发 OL，麻烦帮助 review & mr [双手合十] @Marlow  QA / PM」——格式是 aven 以往的原句，原样发；
  // 没有原消息、不登记回执（Marlow 合不合由他，bot 不盯）；同一个 MR 同一个提交只发一次（键 = MR iid + 提交短码）。他让发的，不算主动发。
  ship_online_review: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'send', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 用例实跑报告发进项目群（他答了 lib/lark-ask qa_publish「发群」）：结论一行 + 报告链接，汇报类摘要 + 链接；没有原消息、没有任务，一次跑批只发一次。
  qa_report: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'send', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
  // QA 交来测试用例文档（aven 12-07 PR-02653，lib/lark-intake-commands applyQaCasesIntake）：先回 QA 一句「会全量跑一遍、结果稍后同步」——前台按 aven 口吻写好的，许诺了结果；
  // 回在他那条下面，一条消息只回一次。跑完的结果（lib/lark-qa-run，没有要修的 web bug 时）回到同一条下面 @ 他：结论两三句 + 报告链接，汇报类按说话方式重写、是那句许诺的下文；一轮只发一次。
  qa_cases_ack: { overflow: 'as_is', dedupe: 'per_message_24h', anchor: 'reply_origin', receipt: 'task', voice: 'reply', commit: 'promise', fresh: 'check' },
  qa_run_reply: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'reply_origin', receipt: 'task', voice: 'report', commit: 'conclude', fresh: 'skip' },
  // 会话手发（scripts/lark-say.mjs，aven 12-01「出口统一是分身」）：Claude Code / Codex / PTC 会话在群里说的一句，身份按去向表（群 → 分身带标记），原样发；
  // 给了回哪条就回在它的话题里，没给直发。同一句同一处 24h 只发一次；文件 / 截图单发成一条（对接 md、联调阻塞截图），按内容哈希的幂等键去重。
  session_say: { overflow: 'as_is', dedupe: 'content_per_anchor_24h', anchor: 'reply_origin', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
  session_file: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'send', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
  session_image: { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'send', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
  // 进群说的那一句（config.joinGreeting）：aven 12-01 起入群事件不再发（lib/lark-project-chat-sync handleBotAddedEvent），这行只留给出口单测当「没有原消息直发」的样例。
  join_greeting: { overflow: 'as_is', dedupe: 'content_24h', anchor: 'send', receipt: 'none', voice: 'keep', commit: 'none', fresh: 'skip' },
}

// ── 私信负责人（sendPrincipalNote 的 kind）──────────────────
// 一律直发到他的 open_id、按幂等键去重。receipt=task：带 taskId 的登记成任务回执（他回这条私信能锚回任务）。
// voice（11-20 计划 §5「发给负责人的私信也说人话」）：知会类（TALK）按 principal 重写——先结论、他要做的放第一行、不要 emoji 标题；
// 草稿里要他回的口令（回「继续任务 <id> 做」「取消任务 <id>」）和任务 id 改写后必须一字不差还在，不在就原样发（lib/lark-voice checkVoiced）。
// 做完 / 替你答了 / 接着做的有结论了 / 没做成 / 卡住 / 等确认这几种（11-21）：执行器在结果里写了给他的那句（say.principal）就原样发（voiced），
// 没写 principal 的做完类不发；只有没写 say 的（旧任务 / 凭据没过被收回）才拼草稿按 principal 改写。
// 格式本身是契约的照旧原样发（NOTE / ALERT），每行的理由写在行上。开哪些看 scripts/lark-voice-eval.mjs --principal 的盲评（像真人分、事实、口令）。
const NOTE = { overflow: 'as_is', dedupe: 'per_key_24h', anchor: 'send', receipt: 'task', voice: 'keep', commit: 'none', fresh: 'skip' }
const TALK = { ...NOTE, voice: 'principal' }
const ALERT = { ...NOTE, receipt: 'none' }
const PRINCIPAL_TABLE = {
  // 任务的知会（lib/lark-delivery）：群里已回 / 替你答了 / 接着做的有结论了 / 没做成 / 卡住 / 等确认——说人话。
  done: TALK, answered: TALK, resumed: TALK, failed: TALK, blocked: TALK, waiting: TALK,
  // 开始做：11-21 起没有可说的就不发（「🛠 开始做：标题（群）」模板删了，盲评改写也加戏、占他私信一半）；要发只发写它的模型按口吻写好的那句（voiced），
  // 现在开跑时还没有模型写这句，lib/lark-delivery deliverStart 都不发。
  start: NOTE,
  // 运维结果（发 pre 邮件、发环境，sayOps 原样转执行器的话）：里面是邮件主题 / 环境 / 版本这类要逐字核对的，原样发。
  ops: NOTE,
  // 扣下的草稿：下面那段是他回「就这样回」后原样发群的原文，改写了他看到的就不是会发出去的那段，原样发。
  // commit=hold：调用方带上 held（草稿原文 / @ / 原因），出口把它记成那条群消息扣下的草稿（12-01 C5，原来交付 / 入口 / 分身道表三处各自 noteHeld）。
  held: { ...NOTE, commit: 'hold' },
  // 疑似 / 回过「收到」却判不处理 / 答应了没结论 / @bot 没人回 / 分类失败 / 挂起催办第 2 轮——说人话，口令原样保住。
  suspected: TALK, ignored_after_ack: TALK, overdue: TALK, unanswered: TALK, intake_failed: TALK, reminder: TALK,
  // 挂起单按结构判已在别处做完、自动结单（lib/lark-parked-elsewhere，aven 12-01 PR-02838）：哪个需求的哪张单、哪几个提交发到了哪个环境、
  // 口令「重开 <id>」——提交号和口令要逐字核对，原样发；回执记在那张单上（他回这条能锚回去）。一张单一次。
  closed_elsewhere: NOTE,
  // 没认出的发环境：现在没有调用点、没有样本可评，先原样发。
  ship_not_recognized: NOTE,
  // 他私信里说的话的回话（控制通道 / 主通道的候选列表 / 日报指令 / 分身开关与打标）与「当作对这条的指示」：多是即时回话，
  // 候选列表里每行一个「继续任务 <id> <你的话>」口令、分身打标回「该回 / 不用回」，格式就是用法；即时回话再等 7 秒模型不值。原样发。
  private: NOTE, ack: NOTE,
  // 自修工单 / QA 跑批的回话：带工单号、命令、步骤结果，原样发。
  self_fix: NOTE, qa_run: NOTE,
  // bug 表：转交没写进表 / 要他定归属 / 状态回写失败——bug 号 + 原因的告警，原样发。
  'handoff-alert': NOTE, 'handoff-ask': NOTE,
  // 问负责人的待定事项（lib/lark-ask）：问句要能直接答（「PR-02374 的后端是谁？回我名字」），原样发；回执记在卡住的那张单上。
  principal_ask: NOTE, 'product-ask': NOTE,
  // 定不出归哪个需求、停下问他（lib/lark-intake-holds landProjectAsk，aven 12-08 §2）：候选需求号和「继续任务 <id> <需求号>」口令要逐字核对，原样发；回执记在那张单上。
  project_ask: NOTE, 'qa-return-alert': NOTE, 'as-designed-alert': NOTE, 'as-designed-ask': NOTE, 'writeback-alert': NOTE, 'writeback-giveup': NOTE,
  // 线上值班（aven 12-04）：值班修复核到上线了（lib/lark-duty-online，提交号 / 分支要逐字核对，一张单一次）、值班小结（lib/lark-duty-report，一天一次，汇总格式）：原样发。
  duty_online: NOTE, duty_report: NOTE,
  // 部署复测碰上环境接口报错、群里没发（下班了 / 没找到项目群 / 没有需求号，lib/lark-env-down-post）：一句事实，原样发。
  env_down_ask: NOTE,
  // 问出去的话（会话登记的在等单，aven 12-02）：有结论了——谁回了什么（lib/lark-routes-intake，回执记在那张讨论单上，他回这条就锚回去接着做）；
  // 话题里有人回了入口没读到（lib/lark-parked-reminder 兜底）——原话列给他看。都是事实，原样发。
  ask_answered: NOTE, ask_missed: NOTE,
  // 没有任务可锚的：每日汇总 / 疑似过期 / 日报 / 分身提醒 / 退群 / 网关告警 / 项目群绑定 / 进了外部群——汇总 / 告警格式，原样发。
  // 分身的草稿（lib/lark-twin-draft，aven 11-28）：原消息 + 要回的那句 + 口令（回「发」/「不用回」），那句是放行后原样发出去的原文，原样发。
  twin_draft: ALERT,
  // 他私信说撤回之后回他的那句（lib/lark-recall-command，aven 11-30）：撤了哪几条（前 30 字 / 文件名）、没撤成的原因——事实，原样发，一条指令一次。
  recall: ALERT,
  // 他私信说「跟到 XX 为止」之后回他的那句（lib/lark-follow-command，aven 12-08）：跟的是哪件、跟到什么为止，或认不出是哪件——事实，原样发。
  follow: ALERT,
  // 一段讨论安静满 24 小时结掉时分身还欠着下文（lib/lark-discussion settleDiscussions，aven 12-08），worker 核过现在还欠着才说（lib/lark-discussion-check，aven 12-10）：原样发，一段一次。
  discussion_owed: ALERT,
  // 对方许了下文（「有了同步你」「周五给」）、到期还没给（lib/lark-parked-reminder expireAwait，aven 12-09 PR-02418）：群里不追，只私信负责人一次——事实，原样发。
  await_expired: ALERT,
  digest: ALERT, suspected_expired: ALERT, parked_shipped: ALERT, daily: ALERT, twin_remind: ALERT, chat_retention: ALERT, 'dead-letter': ALERT, 'consumer-down': ALERT,
  project_chat: ALERT, joined_external: ALERT,
  // 分身私聊轮询被飞书限流、35 秒还限流退到更慢一档（lib/lark-twin-dm，aven 11-23）：告警，原样发，只发一次。
  twin_dm_limited: ALERT,
  // 听群（lib/lark-twin-listen，aven 11-23）：把应用拉进了某个内部群只听不说 / 没拉进去——带群名、群 id 和怎么撤，原样发，每个群一次。
  twin_listen: ALERT,
  // 审批群转发邮件（lib/lark-forwarded-mail-proxy）：某类样本满了可以定规则 / 连续拉群失败——带类别 id 的通知，原样发，同一件事一次。
  forwarded_mail: ALERT,
  // worker 进程发的（lark-worker.mjs）：排空重启 / 已上线（带提交号）/ 体检 / 自修工单报告——原样发（多是 plain 纯文本，本来也不重写）。
  drain_restart: ALERT, deploy_notice: ALERT, doctor: ALERT, self_fix_report: ALERT,
  // worktree 被人工会话锁着、要改文件的 bot 单先排着（lib/lark-worktree-lock，aven 12-04）：带单号、worktree、谁拿着、放锁命令——原样发，每单每把锁一次。
  worktree_lock: ALERT,
  // 模型额度用完（lib/lark-ai-quota，11-29）：停到几点、怎么切线路马上恢复——原样发，一次暂停一条。
  model_quota: ALERT,
  // 模型线路掉线连续 30 分钟调不通（lib/lark-ai-outage，aven 12-09 R5）：哪条线路、从几点起、哪一种、影响几条、怎么马上恢复——原样发，一次掉线一条，恢复了不追发。
  model_outage: ALERT,
  // 发版前自测（lib/lark-wave，aven 11-25 / 11-26）：没跑成 / 环境问题没验到（要转后端的点出来）/ 修好接着发了——用例名、接口、口令要逐字核对，原样发。
  wave_result: ALERT,
  // 发版后（构建期间）跑这次改动碰到的历史用例、有红但只记不拦（lib/lark-wave-regress regressNote，aven 12-08 从 wave_result 拆出来）：只报不用他动手，攒到日报（DAILY_KINDS）。
  wave_regress: ALERT,
  // 发版前自测修了 2 轮还红、整批停下等他（lib/lark-wave-red stuckNote，aven 11-26）：第一句结论，再列哪个 bug、红在哪一步、报告目录，
  // 最后「发 X 不等了」口令；截图路径 / 报错原文要逐字给他看，原样发。
  wave_stuck: ALERT,
  // 发版等发版前自测等满时限、没发（lib/lark-wave-gate，aven 11-26「等满时限也不默默照发」）：在等哪个提交上的哪几个用例 + 口令，原样发。
  wave_wait: ALERT,
  // 可以发了（lib/lark-ship-ready，aven 12-01 bot 自动发版全关）：哪个需求、哪个环境、哪几单 / 哪几个 bug、自测结果 + 口令「发 <环境> <需求号>」——
  // 口令要逐字照抄，原样发；没有任务可锚，按需求 + 环境 + 提交去重，新提交来了撤掉同需求同环境的旧条（原「已自动发 dev」的 auto_dev 随自动发 dev 一起删了）
  ship_ready: ALERT,
  // 群里有人 @他 要发 OL（lib/lark-twin-ship-online，aven 12-04）：「<谁>（<群>）要发 OL：<需求号>，回「发 OL <需求号>」我就去建 MR」——
  // 口令要逐字照抄，原样发；没有任务可锚，一条群消息只问一次（键 = 原消息 id）。
  ship_online_ask: ALERT,
  // 本机定时跑 claude（scripts/claude-at.mjs，aven 11-26）：到点跑完的结论 / 没跑成的原因 + 全文路径，原样发；没有任务可锚，按每次运行的键去重。
  scheduled_check: ALERT,
  // bug 表轮询进程发的（lark-bugtable-poller.mjs → lib/lark-poller-notes.mjs，11-21 收进出口）：两档调度的私信（新 bug 通知认不出 / 失败 / 恢复 / 切档 / 对账基线）、
  // 轮询连续失败 / 空闲收工的告警卡、用户授权掉了的重新授权链接 + 二维码——告警，原样发，没有任务可锚。
  bug_watch: ALERT, poller_alert: ALERT, user_reauth: ALERT,
  // 同上里只报不用他动手的（切档 / 恢复正常 / 补读了几条，lib/lark-poller-notes info）：攒到日报（DAILY_KINDS，aven 12-08）。
  bug_watch_info: ALERT,
  // 需求 worktree 清扫（lib/lark-worktree-gc，aven 12-01）：15 天没动、要整删的清单（24 小时后删、「留下 <目录名>」口令）/ 已删了哪几个 /
  // 他回「留下」后的确认——目录名、分支、口令要逐字核对，原样发；没有任务可锚，按天去重。
  worktree_gc: ALERT,
  // 需求 worktree 里的未提交改动是 bot 别的单没做完留下的（lib/lark-runner-steps routeDirtyWorktree，12-01 C3）：哪单、哪些文件、这单改到了哪条隔离分支——
  // 单号 / 分支要逐字核对，原样发；同一份半成品（按指纹）只发一次。
  bot_leftover: ALERT,
  // 测试一周净增超 100（lib/lark-test-growth，aven 12-02 plan-test-strategy §4.2 第 6 条）：净增多少、最多的模块、看哪条命令——数字和命令要逐字核对，
  // 原样发；没有任务可锚，同一周一次（日报记账 testGrowth.alertedWeek + 幂等键 test-growth-<周一>）。
  test_growth: ALERT,
}

// 校验整张表：每种 phase 每列都填了合法值，不许多出表外的列。纯函数，单测直接喂坏表。
export const validatePhaseTable = (table) => {
  const errors = []
  for (const [phase, policy] of Object.entries(table)) {
    for (const [column, allowed] of Object.entries(POLICY_COLUMNS)) {
      if (!(column in policy)) errors.push(`${phase} 缺列 ${column}（合法值：${allowed.join(' / ')}）`)
      else if (!allowed.includes(policy[column])) errors.push(`${phase}.${column} = ${policy[column]} 不合法（合法值：${allowed.join(' / ')}）`)
    }
    for (const column of Object.keys(policy)) if (!(column in POLICY_COLUMNS)) errors.push(`${phase} 多了表外的列 ${column}：先在 POLICY_COLUMNS 登记`)
  }
  return errors
}

// 私信负责人那段另加一条：只能直发（anchor=send）、要么原样发要么按对他说的口吻（voice=keep / principal）。
export const validatePrincipalTable = (table) => [
  ...validatePhaseTable(table),
  ...Object.entries(table).flatMap(([kind, policy]) => [
    policy.anchor === 'send' ? null : `${kind}.anchor = ${policy.anchor}：私信负责人只能直发（send）`,
    ['keep', 'principal'].includes(policy.voice) ? null : `${kind}.voice = ${policy.voice}：私信负责人只能原样发（keep）或按对他说的口吻（principal）`,
  ].filter(Boolean)),
]
// 群消息那段不能用 principal（那是对负责人说的口吻；群消息发到他私信时出口自己换）。
const validateGroupTable = (table) => [
  ...validatePhaseTable(table),
  ...Object.entries(table).filter(([, policy]) => policy.voice === 'principal').map(([phase]) => `${phase}.voice = principal：只用在私信负责人那段`),
  ...Object.entries(table).filter(([, policy]) => policy.commit === 'hold').map(([phase]) => `${phase}.commit = hold：只用在私信负责人那段（群里那句扣下由出口 holdTwinLine 记）`),
]

const tableErrors = [...validateGroupTable(TABLE), ...validatePrincipalTable(PRINCIPAL_TABLE)]
if (tableErrors.length) throw new Error(`消息出口规则表不完整：${tableErrors.join('；')}`)

export const GROUP_PHASES = Object.freeze(Object.fromEntries(Object.entries(TABLE).map(([phase, policy]) => [phase, Object.freeze({ ...policy })])))

// 表里没有返回 null（调用方拒发）。
export const groupPhasePolicy = (phase) => (Object.hasOwn(GROUP_PHASES, phase) ? GROUP_PHASES[phase] : null)

// 只报、不用他动手的私信不当场发，攒到 19:00 日报里一节（aven 12-08「通知也合成每天一条」，lib/lark-principal-daily）：
// 重启上线、体检、bug 轮询切档 / 恢复正常、自修单报告、项目群绑定、听群、发版后只记不拦的历史用例红。
// 出了事 / 要他动手的（自检红没重启、部署失败、可以发了、草稿、扣下的话、授权掉了…）不在这里，照旧当场发。新加一种先想清楚：晚到几个小时要不要紧。
export const DAILY_KINDS = Object.freeze(new Set(['deploy_notice', 'doctor', 'bug_watch_info', 'self_fix_report', 'project_chat', 'twin_listen', 'wave_regress']))
const dailyErrors = [...DAILY_KINDS].filter((kind) => !Object.hasOwn(PRINCIPAL_TABLE, kind))
if (dailyErrors.length) throw new Error(`DAILY_KINDS 里有不在私信负责人那段的：${dailyErrors.join(' / ')}`)

export const PRINCIPAL_KINDS = Object.freeze(Object.fromEntries(Object.entries(PRINCIPAL_TABLE).map(([kind, policy]) => [kind, Object.freeze({ ...policy })])))

// 私信负责人的这一种怎么发；表里没有返回 null（sendPrincipalNote 拒发）。
export const principalKindPolicy = (kind) => (Object.hasOwn(PRINCIPAL_KINDS, kind) ? PRINCIPAL_KINDS[kind] : null)

// 哪些 phase 是下文本身 / 是许诺（巡检按发件簿核「这条义务其实回过没有」「这句话到没到提问人」时用，不另列名单）。
const phasesWith = (commit) => Object.freeze(Object.keys(GROUP_PHASES).filter((phase) => GROUP_PHASES[phase].commit === commit))
export const CONCLUDING_PHASES = phasesWith('conclude')
export const PROMISING_PHASES = phasesWith('promise')
