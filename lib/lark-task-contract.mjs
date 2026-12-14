/**
 * 任务契约（从 livesite 10-21 架构加固 P2 搬来，11-01 对话层改）：一条任务「交付什么、怎样算完成」只在分类回写时算一次，存到 task.contract。
 *
 * 为什么：任务类型原来在十几处各自判定（commandType 正则、workKind、expectsCodeChange、resolveTaskMode、requestsPreCheck、
 * 视觉验证正则…）互相打架。livesite 10-20 #58：aven「你自己在 pre 环境看，看完报告结果」被分类成 requirement → 提示说跳过浏览器
 * → 只回填了文档 → done.trust 判失败 → 回答丢了。每处单看都对，合起来错。11-01 lark-bot 同病：「test、pre 代码是不是一样」答对了却落成「无需改动」卡。
 *
 * 现在：各处分流只读 task.contract（lark-message / work-policy / quality-gate / worker-prompts 读字段，不 import 本模块，避免循环）。
 * 没有契约的任务（老任务、bug 表、系统任务）照旧走原逻辑。
 *
 * deliverable：
 *   change       要改业务代码（缺陷 / 需求 / 对接答复）
 *   verification 去环境上看 / 复测 / 看完报告——交付的是实测结论，不改代码也是完成
 *   answer       回答提问（只读代答）
 *   record       对接答复 / 通知，前端什么都不用做：只回一句「记下了」就结单，不开 worktree（livesite 10-23 #74）
 *   ops          负责人私信的固定运维动作（部署邮件 / 发 MR，lib/lark-ops-task.mjs）：不改代码、不跑模型
 *
 * 与 livesite 的差别：去掉 task.repo 条件（lark-bot 只有 acme-web 一个仓）、去掉 doc_intake（文档随对接答复走 change）、
 * 加 ops、加 selfAnswer（分类器已把关于 bot 自己的问题答完，不用再开执行）。
 */

import { hasDocAttachment, ownCommandPrefix, resolveCommandType } from './lark-message.mjs'

export const CONTRACT_VERSION = 1
const CLASSIFIER_DELIVERABLES = { verification: 'verification', answer: 'answer', change: 'change' }

// 要做的事需要什么（分类器的解读字段 needs，lib/lark-ai-result）：testData 造测试数据 / browser 页面视觉验证 / doc 出给人的文档或点名找人 /
// login 上下文给了能登录的账号。契约、实施 / 分析提示块和出网策略都按它开（11-21，docs/plan/plan-next-2026-11-20.md 第 3 步）。
// 原先是原话正则：造数（MAKE_RE / CREATE_RE / FOR_TEST_RE / ASKS_ABILITY_RE / REPORTS_BUG_RE，aven 11-04 b3 ep-1024「创建最新的帖子 进行测试」）、
// 视觉验证（VISUAL_CHECK_RE）、要文档（lark-worker-modes DOC_ASK_RE）、给了账号（givesAccount / lark-credential-cue hasLoginCredentials）。
const NEED_KEYS = ['testData', 'browser', 'doc', 'login']
const needsOf = (cls) => Object.fromEntries(NEED_KEYS.map((key) => [key, cls?.needs?.[key] === true]))

// 只记一笔（livesite #74）：对接答复且分类器说前端什么都不用做（deliverable 为空）、不是归别人的、不是负责人私聊指示、
// 没带对接文档（带了文档就有东西要存、要按文档接，不是「记一笔」）。10-23 真机：Desmond「pre 还不能发帖、评论」被算成 expectsCode、挂疑似私聊 aven。
export const isRecordOnly = (task, cls = task?.intake?.classification) => cls?.decision === 'api_reply' &&
  cls.deliverable == null && cls.forMe !== false && !task?.privateOrigin && !hasDocAttachment(task?.attachments || [])

// 判定顺序（先到先得）：运维 > 显式前缀（只看本条原话）> 分类器给的 deliverable > 只记一笔 > 提问 > 分类器其它类别一律改码。
// 11-21 前分类器没给交付物时拿原话正则补 verification（「去 pre 看」PRE_CHECK_RE，且没有改 / 修这类字眼 ASKS_CHANGE_RE / WRITE_INTENT_RE）；
// 现在要动手的两类分类器必须给，漏了解析时按改码收（lib/lark-ai-result）。
export const deriveContract = (task) => {
  if (!task) return null
  const prefix = ownCommandPrefix(task.text)
  const cls = task.intake?.classification || null
  let deliverable = null
  let source = null
  // 放行草稿后接着做的单（task.twinFollowUp，入口只在代答单上写）：他放行的是「去查 X、回对方结果」，交付的是答案、只读，
  // 不按分类器猜的交付物（aven 12-04 PR-02653 那张被猜成 change）。字段直接读，不 import lark-outbound-routes（见文件头，避免循环）。
  if (task.twinFollowUp) [deliverable, source] = ['answer', 'twin_followup']
  // 负责人私信会话已经答完 / 问回去的（lib/lark-principal-session-land）：原话带「修复：」这类前缀也不再开一次执行。
  else if (cls?.session && cls.selfAnswer === true) [deliverable, source] = ['answer', 'session']
  else if (resolveCommandType(task).type === 'ops') [deliverable, source] = ['ops', 'ops']
  else if (prefix === 'status') [deliverable, source] = ['answer', 'prefix']
  else if (prefix) [deliverable, source] = ['change', 'prefix']
  else if (CLASSIFIER_DELIVERABLES[cls?.deliverable]) [deliverable, source] = [CLASSIFIER_DELIVERABLES[cls.deliverable], 'classifier']
  else if (isRecordOnly(task, cls)) [deliverable, source] = ['record', 'classifier']
  else if (cls?.decision === 'question') [deliverable, source] = ['answer', 'classifier']
  else if (cls) [deliverable, source] = ['change', 'classifier']
  if (!deliverable) return null
  const api = prefix === 'api' || cls?.decision === 'api_reply'
  const needs = needsOf(cls)
  return {
    v: CONTRACT_VERSION,
    deliverable,
    source,
    // 只读：代答 / 只记一笔不碰仓库。实测要起 worktree 跑 curl / 页面工具，运维要跑固定命令，都不算只读。
    readOnly: deliverable === 'answer' || deliverable === 'record',
    // 要改代码的：done.trust 查「只动测试 / 只动文档」、范围契约核对。
    expectsCode: deliverable === 'change',
    // 没有代码改动也是完成（实测结论 / 回答 / 记一笔 / 运维动作）。
    emptyDiffOk: deliverable !== 'change',
    // 只改了文档也是完成：上面几类 + 对接答复（回填对接文档是正当产出）。
    docsOnlyOk: deliverable !== 'change' || api,
    browser: deliverable === 'verification' || needs.browser,
    api,
    defect: deliverable === 'change' && cls?.decision === 'bug',
    // 分类器已经把关于 bot 自己的问题答完（reply 就是答案）：不开执行，直接落 answered（plan §3.3）。
    selfAnswer: cls?.selfAnswer === true && deliverable === 'answer',
    // 明确要造测试数据（实测 / 改码才有；放行环境另看配置 testData）。
    testData: (deliverable === 'verification' || deliverable === 'change') && needs.testData,
    // 分类器读出的需要原样留着：提示块按它开（要文档 / 给了账号 / 要页面验证），并入的补充也能并进来（mergeContractNeeds）。
    needs,
    // 要改的是 bot 自己（评分 / 规则 / 逻辑，11-04）：不进 acme-web，开需求型自修工单（lib/lark-self-fix.openSelfRequest）。
    botSelf: cls?.botSelf === true && deliverable === 'change',
  }
}

// @bot 交办的只读活（测试 / 复测 / 确认 / 查找 / 回答，契约 verification / answer）：不改代码，不看归属，直接做、结论回群
//（aven 2026-10-24：「这样 @bot 帮助测试、复测、确认、查找的任务，只要不是改代码的，直接做，做完结果回群」）。
// cls 可传分类器刚出的结果（入队判定时契约还没落到任务上）。
export const isReadOnlyAsk = (task, cls = task?.intake?.classification) => {
  // 负责人私聊指示不走这里（他说「不做」时分类器判 ignore，不能因为 deliverable 被放行）。
  if (!task?.addressedToBot || task.privateOrigin) return false
  // 判 ignore 的只认分类器明确填的 deliverable（契约对 ignore 会落到改码，不能据此开跑）。
  if (cls?.decision === 'ignore') return cls.deliverable === 'verification' || cls.deliverable === 'answer'
  const contract = cls ? deriveContract({ ...task, intake: { ...task.intake, classification: cls } }) : taskContract(task)
  return contract?.deliverable === 'verification' || contract?.deliverable === 'answer'
}

// 读契约：已存的且版本对就用，否则现算（不回写磁盘；网关和 worker 新旧代码短暂并存时两边都能用）。
export const taskContract = (task) => (task?.contract?.v === CONTRACT_VERSION ? task.contract : deriveContract(task))

// 目标单保留自己的契约时（续跑 / 在跑 / 没开跑的并入，lib/lark-task-merge），并进来那句读出的需要取并集：补料里给了账号、
// 追加一句「出份文档给后端」，这轮照样带登录口径 / 文档要求。testData 只给实测 / 改码（同 deriveContract）。纯函数，返回新对象。
export const mergeContractNeeds = (into, from) => {
  const needs = Object.fromEntries(NEED_KEYS.map((key) => [key, into?.needs?.[key] === true || from?.needs?.[key] === true]))
  const writable = into?.deliverable === 'verification' || into?.deliverable === 'change'
  return { ...into, needs, browser: into?.deliverable === 'verification' || needs.browser, testData: writable && needs.testData }
}
