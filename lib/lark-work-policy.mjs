/**
 * 任务性质（workKind）与阻塞分类（blocker taxonomy）的单一事实源。
 *
 * ## 为什么要有这层
 *
 * 从前只有一个布尔判据 `isTestFeedbackTask`（source ∈ {lark,lark-bugtable} 且 commandType ∈
 * {null,fix,test,api,qa}），它同时承担了三件互不相同的事：选 prompt 模式、免 G2、以及——最危险的——
 * 把 AI 自己给出的 `blocked` 结论改写成 `ready`。两个后果：
 *
 *   1. **无前缀的新需求进了 bug 快车道**。`null` 在集合里，所以群里一句「加个导出功能」与「导出点了没反应」
 *      走完全相同的路径。更讽刺的是 @负责人 消息本来就有 AI 前置分类器明确区分 bug / requirement
 *      （见前台提示 lib/lark-front-desk-prompt），结论却在这里被丢掉。
 *   2. **AI 说停也没用**。旧实现用一条「范围/权限」白名单正则过滤 blockers，**命不中就整条覆写成 ready**——
 *      默认放行。于是「这是新需求，缺 PRD，应先走 G2」这种正确的刹车被静默改成「已确认进入直接实施」。
 *
 * 根因不是这两处写错了，而是**阻塞语义只有二态**（waiting_confirmation / blocked）。二分类逼着系统在
 * 「什么都停」和「什么都不停」里选一个，于是选了后者并用正则硬压。
 *
 * ## 四分类
 *
 * | 类 | 含义 | 处置 |
 * |---|---|---|
 * | `hard`     | 缺权限/凭证/账号/环境，或改动目标无法唯一定位 | **停**。硬做出来必错 |
 * | `soft`     | 外部未就绪（接口未定、后端未上） | **不停**。按契约假设 + Mock 推进，假设登记进 assumptions |
 * | `decision` | 有多个合理取舍需要人拍板 | **不停**。选一个并记录理由，完成卡里汇总给人 |
 * | `process`  | 流程材料缺失（G2 未签、无 PRD/技术方案、历史 gate） | **看 workKind**：bug/QA 反馈可压制，新需求不可 |
 * | `ownership` / `size` | 归属 / 改动规模 | **不停**，转知会项（aven 11-04） |
 *
 * 归类由模型在分析时随 blocker 交出（kind / sensitive / asks，lib/lark-analysis-blockers；11-21 前是本文件 9 组正则读 blocker 原文）。
 * 关键的默认值反转：**归不了类的 blocker（旧字符串形态、不认识的 kind）一律按 `hard`**（最早的实现是按可压制）。一条读不懂的 blocker
 * 是真信号，不是噪音。`process` 这一类的存在，正是为了让"压制流程复述"这件事有个精确的作用域，
 * 而不必再靠"默认全放行"来实现。
 *
 * 纯函数、零 IO，可 `node --test` 直测。
 */

import { isFastLaneSource, isReadOnlyTask, resolveCommandType } from './lark-message.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'
import { BLOCKER_KINDS, blockerTexts, normalizeAnalysisBlockers } from './lark-analysis-blockers.mjs'

export const WORK_KINDS = {
  readonly: 'readonly',
  verification: 'verification',
  docs: 'docs',
  bugfix: 'bugfix',
  qaFeedback: 'qa_feedback',
  requirement: 'requirement',
}

/**
 * 每种任务性质的准入策略。
 * - `fastLane`：走「测试反馈直接实施」路径（prompt 模式）。
 * - `suppressProcessBlockers`：允许把 `process` 类 blocker 视作噪音放行。bug / QA 反馈成立的理由是
 *   **反馈本身就是规格**；新需求没有这个前提，缺 PRD 就是真缺。
 * - `requiresHumanGoAhead`：即便 AI 判 ready 也必须先拿到人的一次确认才实施。只对新需求成立——
 *   它是唯一一类「AI 必须凭空发明行为」的任务，而群里一句话不构成规格。人回一句补料即视为放行。
 */
export const WORK_KIND_POLICY = {
  [WORK_KINDS.readonly]: { fastLane: false, suppressProcessBlockers: false, requiresHumanGoAhead: false },
  // 实测 / 复测：交付实测结论，不改代码；流程材料类 blocker 与它无关，也不需要人放行。
  [WORK_KINDS.verification]: { fastLane: false, suppressProcessBlockers: true, requiresHumanGoAhead: false },
  [WORK_KINDS.docs]: { fastLane: false, suppressProcessBlockers: false, requiresHumanGoAhead: false },
  [WORK_KINDS.bugfix]: { fastLane: true, suppressProcessBlockers: true, requiresHumanGoAhead: false },
  [WORK_KINDS.qaFeedback]: { fastLane: true, suppressProcessBlockers: true, requiresHumanGoAhead: false },
  [WORK_KINDS.requirement]: { fastLane: false, suppressProcessBlockers: false, requiresHumanGoAhead: true },
}

export const workKindPolicy = (workKind) => WORK_KIND_POLICY[workKind] || WORK_KIND_POLICY[WORK_KINDS.requirement]

export const WORK_KIND_LABELS = {
  [WORK_KINDS.readonly]: '只读查询',
  [WORK_KINDS.verification]: '实测 / 复测',
  [WORK_KINDS.docs]: '文档任务',
  [WORK_KINDS.bugfix]: '缺陷修复',
  [WORK_KINDS.qaFeedback]: 'QA / 测试反馈',
  [WORK_KINDS.requirement]: '新需求',
}

const hasImageAttachment = (task) => (task?.attachments || []).some((item) => item?.type === 'image')

/**
 * 任务性质判定（唯一入口）。优先级：任务契约 → 显式前缀 / 来源 → 分类器的判断（bug / requirement）→ fail-safe。
 *
 * 11-21（docs/plan/plan-next-2026-11-20.md 第 3 步）：分类器判过的以 decision 为准，不再拿原话正则改它。原先「改成 / 去掉 / 调整」词表
 *（MODIFY_INTENT_RE）能把分类器判的 requirement 改成缺陷修复、「新增功能 / 立项」词表（REQUIREMENT_SIGNAL_RE）和缺陷字样（DEFECT_SIGNAL_RE）
 * 给没判过的任务定性——人话只由模型读一次（不变式 1）。
 * 兜底方向刻意选 `requirement`：误判代价不对称——把 bug 当需求只是多问一句人（人回一句就续跑），
 * 把需求当 bug 会让 bot 凭空发明行为并写进仓库。截图本身就是缺陷证据（与分类器口径一致）。
 */
export const resolveWorkKind = (task) => {
  // 任务契约（分类回写时算一次，11-01 对话层）优先：交付物不是改代码的，性质由契约定，不再看正文措辞。
  const deliverable = task?.contract?.deliverable || null
  if (deliverable === 'verification') return WORK_KINDS.verification
  if (deliverable === 'answer' || deliverable === 'record' || deliverable === 'ops') return WORK_KINDS.readonly
  if (isReadOnlyTask(task)) return WORK_KINDS.readonly
  const { type } = resolveCommandType(task)
  if (type === 'docs') return WORK_KINDS.docs
  // bug 表每一条都是 QA 立的缺陷单 / 验退单，来源本身即性质，不看正文措辞。
  if (isBugTableTask(task)) return WORK_KINDS.qaFeedback
  if (type === 'qa') return WORK_KINDS.qaFeedback
  if (type === 'fix' || type === 'test' || type === 'api') return WORK_KINDS.bugfix
  const intake = task?.intake?.classification?.decision
  if (intake === 'bug') return WORK_KINDS.bugfix
  if (intake === 'requirement') return WORK_KINDS.requirement
  if (hasImageAttachment(task)) return WORK_KINDS.bugfix
  return WORK_KINDS.requirement
}

// 预期真改业务代码的任务性质：修复 / 缺陷 / 需求。自测（test）/ 文档（docs）命令本就以测试 / 文档为交付物，
// 只读查询不改文件，均不在内。done 可信度评估（只动测试 = 凑 diff）与范围契约核对共用这一个判据。
export const CODE_CHANGE_WORK_KINDS = [WORK_KINDS.bugfix, WORK_KINDS.qaFeedback, WORK_KINDS.requirement]
export const expectsCodeChange = ({ task, readOnly = false }) => {
  if (readOnly) return false
  // 契约在就以它为准（代答 / 实测 / 只记一笔 / 运维都不改代码）。
  if (task?.contract && typeof task.contract.expectsCode === 'boolean') return task.contract.expectsCode
  const { type } = resolveCommandType(task)
  if (type === 'test' || type === 'docs') return false
  return CODE_CHANGE_WORK_KINDS.includes(resolveWorkKind(task))
}

// 快车道判据（取代旧 isTestFeedbackTask）：由 workKind 派生，保证 prompt 模式、文档同步跳过、
// 流程 blocker 压制三处永远同口径。
export const isFastLaneTask = (task) => resolveTaskPolicy(task).fastLane

/**
 * 任务的生效策略 = workKind 策略 ∩ 来源资格。
 *
 * 来源白名单只管一件事：**只有 Lark 群 / bug 表这类"人在对话里提出的"任务才享受这套快车道与
 * 放行闸**。外部系统 POST 进来的工单既不该因措辞像 bug 就免掉 G2（旧口径「其它来源不扩权」），
 * 也不该被"群里一句话不构成规格"这条理由拦下——它根本不是群里的一句话。故两个方向都收窄。
 */
export const resolveTaskPolicy = (task, workKind = resolveWorkKind(task)) => {
  const policy = workKindPolicy(workKind)
  const eligible = isFastLaneSource(task)
  return {
    workKind,
    fastLane: policy.fastLane && eligible,
    suppressProcessBlockers: policy.suppressProcessBlockers && eligible,
    requiresHumanGoAhead: policy.requiresHumanGoAhead && eligible,
  }
}

// 人是否已经放行过：走过一轮 waiting_confirmation 并收到补料（resumeWithSupplement）即视为已确认。
export const hasHumanGoAhead = (task) =>
  Boolean(task?.resumeCount) || Boolean(task?.waitingHistory?.length) || Boolean(task?.qaReturnCount)

export const BLOCKER_CLASSES = Object.fromEntries(BLOCKER_KINDS.map((kind) => [kind, kind]))

// 各类 blocker 的停机口径（归类由模型在分析时交，见 lib/lark-analysis-blockers BLOCKER_KIND_RULE；11-21 起不再用正则读 blocker 原文）。
// 原来 9 组正则各自的注释记着为什么这样定，政策照旧，只是归类从「代码读句子」换成「模型交字段」：
// - ownership：「这块归谁做 / 要谁授权代改」从不停机，转知会项随实施下发（aven 11-04，docs/replay/livesite-replay-design-v2.md §7：
//   不按模块归属卡改动，需求定边界；b3 ep-1023-9f0fd7 头像切 Go 接口被「归 louis、要 aven 授权」停了两轮）。
// - size：「改动量超上限 / 要拆期分批」从不停机（行数不是需求边界，只作提醒，lib/lark-scope-contract；b3 ep-1021-d4e64d x9 开播迁移被「2780 行请同意拆期」停了四轮）。
// - hard：动不了（缺权限 / 凭证 / 环境，目标定位不唯一，越界，重复实现 11-04 b3 ep-1031-35935b）→ 停。
// - soft：外部依赖 / 材料未就绪 → 按契约假设 + Mock 推进（G3 MSW 的用途）；对接答复单里「再要文档 / 再确认」也归这里（10-31 livesite 回放 Bruno 那条）。
// - decision：要人拍板但不妨碍先做一版 → 选一个 + 记录理由；负责人本人交办、在请他定的也归这里（b4 ep-1030-b864a1 26351f74）。
// - process：流程材料 / 门禁 → 看 workKind：bug / QA 反馈是噪音（反馈本身就是规格），新需求是真缺。
// - sensitive：soft / decision 里缺的是金额 / 状态 / 权限字段的取值或口径 → 照停，不按假设猜（分析提示硬规则「取不到证据判 blocked」；
//   fix10 review：fee 口径、available 是否扣冻结按 Mock 假设去实施了）。旧代码只在对接答复单的降级里看它，现在各类单同口径。
const stopsByKind = ({ item, policy }) => {
  if (item.class === BLOCKER_CLASSES.hard) return true
  if (item.class === BLOCKER_CLASSES.process) return !policy.suppressProcessBlockers
  if (item.class === BLOCKER_CLASSES.soft || item.class === BLOCKER_CLASSES.decision) return item.sensitive
  return false
}

// 归类明细（进审计 blockerClasses）：{ text, class, sensitive, asks }。旧字符串形态按 hard（lib/lark-analysis-blockers）。
export const classifyAnalysisBlockers = (blockers) =>
  (normalizeAnalysisBlockers(blockers) || []).map(({ text, kind, sensitive, asks }) => ({ text, class: kind, sensitive, asks }))

// blockers 里有对象形态的就换成 text（下游一直按字符串读）；都是字符串 / 没有 blockers 时原样返回（含对象身份）。
const withTextBlockers = (analysis) =>
  Array.isArray(analysis?.blockers) && analysis.blockers.some((item) => typeof item !== 'string') ? { ...analysis, blockers: blockerTexts(analysis.blockers) } : analysis

/**
 * 把 AI 的 `blocked` 分析结论按分类结果收敛成「真停 / 带假设推进」。
 *
 * 与旧 normalizeAnalysisForTask 的本质差别：这里**从不覆写 AI 的判断**，只是把它的 blockers 分门别类，
 * 然后按 workKind 决定哪些类构成停机理由。停 = 至少一条 hard，或（非快车道时）至少一条 process。
 * 放行时 soft / decision 不会被丢弃——它们变成 `assumptions` 进 prompt 与完成卡，人事后能看到
 * 「它是在什么假设下把活干完的」。
 *
 * 返回 { analysis, workKind, classified, assumptions, suppressed, changed }；analysis.blockers 一律是字符串（只取 text）。
 */
export const resolveAnalysisGate = ({ task, analysis, workKind = resolveWorkKind(task) }) => {
  const base = { workKind, classified: [], assumptions: [], suppressed: [], changed: false }
  if (analysis?.status !== 'blocked') return { ...base, analysis: withTextBlockers(analysis) }

  const policy = resolveTaskPolicy(task, workKind)
  const classified = classifyAnalysisBlockers(analysis.blockers)
  const blocking = classified.filter((item) => stopsByKind({ item, policy })).map((item) => item.text)
  const proceeding = classified.filter((item) => !stopsByKind({ item, policy }))
  const pick = (kind) => proceeding.filter((item) => item.class === kind).map((item) => item.text)
  const ownership = pick(BLOCKER_CLASSES.ownership)
  const size = pick(BLOCKER_CLASSES.size)
  const soft = pick(BLOCKER_CLASSES.soft)
  const decision = pick(BLOCKER_CLASSES.decision)
  const suppressed = pick(BLOCKER_CLASSES.process)

  if (blocking.length) {
    // 一条都没被归为非阻塞 → blockers 原样透传（只把对象形态换成 text），"没变"就该真的没变。
    if (blocking.length === classified.length) return { ...base, classified, analysis: withTextBlockers(analysis) }
    return {
      ...base,
      classified,
      suppressed,
      changed: true,
      // 停机时也不带走 soft/decision：它们不是停的理由，混进群卡会让人误以为要先去催接口。
      analysis: { ...analysis, blockers: blocking },
    }
  }

  // 无 hard、无生效的 process → 可以动手。soft/decision 转成显式假设随实施 prompt 下发。
  const assumptions = [
    ...ownership.map((text) => `归属只作知会：${text} → 不因归属停下，按需求照做，完成说明的 followUps 写明知会该负责人`),
    ...size.map((text) => `改动规模大：${text} → 不因行数停下或请人拆期，按需求整体做完，完成说明写清做了哪些、哪些没测到`),
    ...soft.map((text) => `外部依赖未就绪：${text} → 按现有契约/Mock 假设推进，不等待，实施后在完成说明里标注该假设`),
    ...decision.map((text) => `需人工拍板：${text} → 选一个最贴合现状的方案实现，并在完成说明里写清选择与理由，供人复核`),
  ]
  return {
    ...base,
    classified,
    suppressed,
    assumptions,
    changed: true,
    analysis: {
      ...analysis,
      status: 'ready',
      summary: `${analysis.summary}；已按阻塞分类判定可推进（无硬阻塞${suppressed.length ? `，${suppressed.length} 条流程材料类阻塞按 ${WORK_KIND_LABELS[workKind]} 免除` : ''}${assumptions.length ? `，${assumptions.length} 条待定项转为显式假设` : ''}）。`,
      requirements: [
        ...(analysis.requirements || []),
        '严格限定在反馈可定位的修改范围内，不扩大到相邻功能',
        ...assumptions,
      ],
      blockers: [],
      assumptions,
    },
  }
}

// 新需求是否带着「够 AI 自评的上下文」：有附件（设计稿 / 截图 / 文件本身即规格），或正文已带一定细节
// （测试阶段话题里 @bot 会把兄弟回复并入正文，讨论越充分正文越长），就认为有料可自评。阈值是个便宜的
// 下限，不是精判——真正判「够不够唯一推导规格」的是能读代码/上下文的 AI（见 buildAnalysisPrompt 的新需求自评段）。
export const REQUIREMENT_SELF_ASSESS_MIN_CHARS = 24
export const requirementHasSpecContext = (task) =>
  Boolean((task?.attachments || []).length) || (task?.text || '').trim().length >= REQUIREMENT_SELF_ASSESS_MIN_CHARS

/**
 * 新需求放行闸（混合兜底）：撤掉「AI 前纯正则盲拦每条新需求」——那把尺子读不到上下文，会把
 * 「话题里讨论清楚 / 带了设计稿」的新需求也一并退回让人补料，正是「太烦人」的根因。
 *
 * 现在只在**连自评材料都没有**时才在跑 AI 之前拦：未放行的新需求 + 无附件 + 正文是裸一句话。
 * 这种消息 AI 也只能空手，先问一句比烧一次 AI 更省。其余（有附件 / 正文有细节）一律放行到 AI，
 * 由只读分析阶段的「新需求自评」判断（四种执行器同一阶段）：能从上下文唯一推导规格就 ready 直接做，
 * 不够再 blocked 并列出具体缺口。此闸对四种执行器都只做这层裸一句话兜底。
 * 返回 null 表示可以继续执行。
 */
export const requirementGate = (task) => {
  // 契约说不是改代码（代答 / 实测 / 运维）就不拦：问一句「你能发邮件吗」不该停下来要 PRD（11-01 真机）。
  if (task?.contract && task.contract.deliverable !== 'change') return null
  const workKind = resolveWorkKind(task)
  if (!resolveTaskPolicy(task, workKind).requiresHumanGoAhead) return null
  if (hasHumanGoAhead(task)) return null
  // 有可自评上下文 → 不盲拦，交给能读代码/上下文的 AI 自评（少烦人）。
  if (requirementHasSpecContext(task)) return null
  // 只剩「裸一句话、无附件、无上下文」：先问一句预期行为再开工。
  return {
    workKind,
    status: 'waiting_confirmation',
    blockers: [
      '这条被判定为**新需求**，但只有一句话、没有附件也没有可参考的上下文，还不够唯一推导实现规格',
      '补一句可验收的预期行为即可开工：说清预期行为 / 边界 / 异常态，或附 PRD / 设计稿 / 截图',
    ],
    nextStep: `直接回复本卡片补一句预期行为即可续跑开发（也可用「继续任务 ${task.id} <补充内容>」）——无需回去改 PRD；仅当是与本项目无关的独立大功能，才建议按 prd-to-commit 新开需求。`,
  }
}
