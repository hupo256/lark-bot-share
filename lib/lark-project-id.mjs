/**
 * 项目号 / bug 编号原语：bot 这边的**唯一入口**，零副作用、可 `node --test` 直测。
 *
 * 正则和判定本身在 PTC 共用库（共用清单 id project-id，~/.ai-rules/skills/ptc/scripts/lib/project-id.mjs）：
 * 需求号 PR / TR / PM、能发环境的 PR / TR、bug 编号、发版号，位数和边界只在那一份（aven 12-09「PTC 与 lark-bot 共用的只有一份」）。
 * bot 里别的模块要认编号都从这里取；要拼别的边界用这里转出的源串（SHIP_REF_ID 等），不手写 `(PR|TR)-\d+`。
 *
 * 独立成模块的原因:这些是通用的项目号工具,原先寄居在 lark-message.mjs(消息解析功能),
 * 却被非消息模块(bugtable-poller / work-context)依赖——抽到中性模块后,谁需要项目号判定都从这里取。
 */
import { importShared, P2C_PROJECT_ID_LIB } from './lark-paths.mjs'

const ids = await importShared(P2C_PROJECT_ID_LIB)

export const {
  REQUIREMENT_ID,
  SHIPPABLE_ID,
  SHIP_REF_ID,
  BUG_ID,
  ANY_ID,
  BUG_ID_RE,
  isShippableId,
  isBugId,
  matchBugId,
  matchBugIds,
  matchShippableId,
  normalizeBug,
} = ids

// 自由文本里的需求号(词边界,`SUPR-01947` 不命中),不分大小写。
export const PROJECT_ID_RE = ids.REQUIREMENT_ID_RE

// 从自由文本(群名 / 正文)提取首个项目号(大写),无则 null。
export const matchProjectId = ids.matchRequirementId

// 提取文本里**全部**项目号(去重、保持出现顺序)。调用方据「恰好一个」判断这段文本是否在明确指向
// 一个项目:一条正文里出现两个以上项目号时,多半是在引用别的工单,拿首个去路由会路由到错项目。
export const matchProjectIds = ids.matchRequirementIds

// 归一并校验项目号:去空白、转大写,整串是需求号才返回,否则 ''。project 会拼进 worktree 路径与
// hotfix 分支名,恶意/异常值(如 bug 表「项目ID」列填 ../../x)必须被挡在外面。
// 12-01 C2 从 lib/lark-work-context 挪到这里（项目号原语），单类判定（lib/lark-task-kind）要用、又不能反向依赖路由层；work-context 照旧转出口。
export const safeProject = (raw) => ids.normalizeRequirementId(raw)

// 单个值是否是项目号(bug 表「项目ID」单元格用):trim 后整串匹配、不分大小写,
// 不接受「值里夹带项目号」这类脏单元格(如 `../../PR-01947`),交 worker 走 adhoc。
export const isProjectId = (value) => safeProject(value) !== ''

// 当前目录在哪个需求的 worktree 里（约定 <worktreesDir>/<项目ID>/…，lib/lark-paths worktreesDir）：是返回项目号，不是返回 ''。纯函数，只比路径段。
// 会话手发（scripts/lark-say.mjs）据此顺手接管这个需求（lib/lark-session-claim，aven 12-09）。
export const projectOfCwd = ({ cwd, root }) => {
  const base = String(root || '').replace(/\/+$/, '')
  const here = String(cwd || '')
  if (!base || !here.startsWith(`${base}/`)) return ''
  return safeProject(here.slice(base.length + 1).split('/')[0])
}
