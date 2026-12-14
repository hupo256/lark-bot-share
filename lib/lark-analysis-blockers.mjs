/**
 * 分析阶段 blockers 的结构化形状：归类由模型在分析时交（kind / sensitive / asks），代码只按字段执行（lib/lark-work-policy resolveAnalysisGate）。
 *
 * 为什么（docs/plan/plan-next-2026-11-20.md 第 4 节，aven 11-21）：从前 blockers 是字符串，lark-work-policy 用 9 组正则读模型自己写的句子归类
 *（归属 / 规模 / 硬 / 软 / 拍板 / 流程 / 要文档 / 凭证 / 敏感字段 + 负责人拍板），和「代码读人话」是同一种病：换个说法就漏，
 * 每次乌龙再补一个词。现在归类规则写进分析提示（BLOCKER_KIND_RULE），模型写 blocker 时一并给出类别；代码不再读 text。
 *
 * 纯函数、零 IO：lark-ai-result（解析分析结果）与 lark-work-policy（停不停）共用，避免两边各写一份类别表。
 */

export const BLOCKER_KINDS = ['hard', 'soft', 'decision', 'process', 'ownership', 'size']

const optionalLine = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null)

/**
 * 单条 blocker → { text, kind, sensitive, asks }；text 为空返回 null（由调用方决定拒收还是丢弃）。
 * 旧形态（字符串：老审计回放、排空重启期间新旧代码并存）一律按 hard、不敏感——不再用正则猜类别，读不懂的就停（与旧口径「未命中 → hard」同向）。
 * 不认识的 kind 同样按 hard。
 */
export const normalizeAnalysisBlocker = (item) => {
  if (typeof item === 'string') return item.trim() ? { text: item.trim(), kind: 'hard', sensitive: false, asks: null } : null
  if (!item || typeof item !== 'object' || typeof item.text !== 'string' || !item.text.trim()) return null
  return {
    text: item.text.trim(),
    kind: BLOCKER_KINDS.includes(item.kind) ? item.kind : 'hard',
    sensitive: item.sensitive === true,
    asks: optionalLine(item.asks, 80),
  }
}

// 整个数组：不是数组返回 null（解析层据此拒收）；空 text 的项丢掉。
export const normalizeAnalysisBlockers = (blockers) => {
  if (!Array.isArray(blockers)) return null
  return blockers.map(normalizeAnalysisBlocker).filter(Boolean)
}

// 往下游（群卡 / 结果 / 实施提示 / 审计里的 analysis）只交 text：下游一直按字符串读，形状不变。
export const blockerTexts = (blockers) => (normalizeAnalysisBlockers(blockers) || []).map((item) => item.text)

/**
 * 分析提示里的归类规则（只在分析阶段出现：blockers 只在这一阶段产出；codex 的分析没有系统层）。
 * 口径即原 lark-work-policy 各组正则注释里记下的政策：ownership / size 从不停（aven 11-04：不按模块归属卡改动，行数不是需求边界）；
 * hard 停；soft / decision 转显式假设；process 只对新需求停；金额 / 状态 / 权限字段缺证据不按假设猜（fix10 review，分析硬规则）——
 * 只管已有数据要前端推算的口径，后端还没给契约的新字段归 soft + 对接档（11-30 PR-02875：美国 / 白名单判定字段契约没出被标 sensitive 停下，aven 已说先做 web、对接档发群）；
 * 负责人本人交办、在请他定的归 decision（b4 ep-1030-b864a1 26351f74）。同条还缺账号 / 凭证 / 环境的按 hard（原 OWNERSHIP_REAL_GAP_RE）。
 */
export const BLOCKER_KIND_RULE = `blockers 每条 { text, kind, sensitive, asks }，bot 只按 kind / sensitive 定停不停，不读 text：
- hard（停）：缺账号 / 权限 / 凭证 / 环境，附件或代码读不到；目标定位不唯一、几个候选做出来不一样、越出本项目、要扩到公共 / 全局能力；别的分支已重复实现且没合进来（已合进本需求分支 / 要发的环境 = 已做完，不是 blocker；本机没推的本需求分支提交也算已做，只做剩下的）。
- soft（按契约假设 + Mock 先做）：外部材料没齐——接口 / 字段 / 契约未定或没给、后端未上线、要对方补说明 / 调用时机或再确认；新需求要后端新给的接口 / 字段没契约同样 soft：按 PRD 写占位、前端做完，要后端定的进对接档（apiDoc）。
- decision（选最贴合现状的做，完成说明写取舍）：几种合理做法要产品 / 设计拍板。
- process：缺 PRD / 技术方案 / README / 评审等流程材料（缺陷反馈不停，新需求停；本条已给出具体改法（改成什么、按截图 / Figma）就不算缺）。
- ownership：归谁做、要谁授权代改；size：改动量大、要拆期分批。这两类只作知会，不停。
- 一条混着几件事按最该停的归（如归属 + 缺账号 → hard）；归不了类的记 hard。
- sensitive：缺的是已有数据里金额 / 余额 / 费率 / 价格 / 精度 / 数量 / 可用 / 冻结、业务状态枚举、权限 / 角色字段的取值或口径、要前端推算时 true（不按假设猜，照停）；后端新给、契约没出的为 false；界面状态、样式为 false。
- asks：要谁补 / 拍板（人名或角色），说不清填 null。`

// 要负责人本人拍板的那条看是不是他交办的（task.fromPrincipal，代码给的任务事实，按它选一句）：他交办即授权按现有信息做，不停；
// 别人的单要他拍板就停下问他（原 PRINCIPAL_DECISION_RE 只在 fromPrincipal 时改判 decision，别人的单照旧 hard）。
export const PRINCIPAL_DECISION_RULE = '- 本单是负责人本人交办的：请他本人定 / 拍板 / 同意的记 decision（照建议做，完成说明写清取舍）。'
export const OTHERS_PRINCIPAL_DECISION_RULE = '- 本单不是负责人交办的：几种做法要他（aven）本人拍板的记 hard，停下问他（归属 / 规模照旧只作知会）。'

export const buildBlockerKindRule = (task) => `${BLOCKER_KIND_RULE}\n${task?.fromPrincipal === true ? PRINCIPAL_DECISION_RULE : OTHERS_PRINCIPAL_DECISION_RULE}`
