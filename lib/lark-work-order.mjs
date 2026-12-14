/**
 * 工作单（aven 12-08 判断标准收口，docs/plan/plan-single-judgment-2026-12-08.md 5.1）：一条消息判一次，判的结论写成这张单，
 * 下游（接着做的单、执行器、交付、等待登记、接管锁）只照它走，不另判；做着发现单子不对就报 contractConflict 停下，不自己改道。
 *
 * 判断标准原文在 ~/.ai-rules/rules/judgment.md（§1–§5）和 lark-outbound.md（§6），这里只定字段的形状和取值，不写判断口径。
 *   handler  §1 谁来接：bot / session（chat 接管中）/ principal（转 aven 本人）
 *   project  §2 归哪个需求：候选里的一个需求号 / 'none'（本来就不属于需求）/ null（定不出 → 停下问 aven，不猜、不落默认）
 *   when     §5 什么时候做：now / after；after 带 waitFor { who, what }
 *   speak    §6 群里怎么说：reply（回一两句）/ report（汇报：摘要 + 链接）/ silent（不发群）/ draft（先私信 aven 看）
 *   owes     说完还欠什么下文：{ todo, when, waitFor } / null；waitFor 可带 subjects（等的是哪几件事，事项键，候选由代码摆、模型挑）
 * workspace（§3 在哪做）不由模型写：按 project 调共用工具定（lib/lark-work-context → ~/.ai-rules ptc-worktree）。
 *
 * 谁能写：只有判的那一方——前台（lib/lark-intake-resolve applyIntakeClassification 落地前台结果）和分身判断（它判过的单进入口时带着单子走），
 * 加上接着做的单把放行那张单原样带过去（lib/lark-twin-takeover）。源码扫描锁住：__tests__/lark-work-order-writers.test.mjs。
 * 本模块只有纯函数。
 */

import { safeProject } from './lark-project-id.mjs'
import { pickSubjects } from './lark-subject-keys.mjs'

export const HANDLERS = Object.freeze(['bot', 'session', 'principal'])
export const WHENS = Object.freeze(['now', 'after'])
export const SPEAKS = Object.freeze(['reply', 'report', 'silent', 'draft'])
export const PROJECT_NONE = 'none'
// 工作单哪个字段可以被执行器报冲突（contractConflict.field）
export const WORK_ORDER_FIELDS = Object.freeze(['handler', 'project', 'workspace', 'when', 'speak', 'owes'])

const text = (value, max = 200) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null)
const oneOf = (list, value) => (list.includes(value) ? value : null)

// subjects：等的是哪几件事（事项键，lib/lark-subject-keys）；给了 subjectCandidates 只留候选里的，没给只核格式（aven 12-09 按事项认在等单）。
export const waitForOf = (raw, { subjectCandidates = null } = {}) => {
  const who = text(raw?.who, 60)
  const what = text(raw?.what, 200)
  const subjects = pickSubjects(raw?.subjects, subjectCandidates)
  return who || what || subjects.length ? { who, what, ...(subjects.length ? { subjects } : {}) } : null
}

// 需求号只认候选里的（候选由 lib/lark-project-candidates 收集，前台从里面挑）；'none' 照收；别的（不在候选里 / 没给）= null（定不出）。
export const projectOf = (raw, candidates = null) => {
  const value = text(typeof raw === 'object' && raw ? raw.id : raw, 20)
  if (!value) return null
  if (value === PROJECT_NONE) return PROJECT_NONE
  const id = safeProject(value)
  if (!id) return null
  if (Array.isArray(candidates) && !candidates.some((c) => (typeof c === 'string' ? c : c?.id) === id)) return null
  return id
}

export const owesOf = (raw, { subjectCandidates = null } = {}) => {
  const todo = text(raw?.todo, 200)
  if (!todo) return null
  const when = oneOf(WHENS, raw?.when) || 'now'
  return { todo, when, waitFor: when === 'after' ? waitForOf(raw?.waitFor, { subjectCandidates }) : null }
}

/**
 * 模型给的原始字段 → 工作单。缺的字段一律 null，不拿默认值顶（§6：speak 缺了不发、私信 aven；project 缺了按定不出）。
 * by：谁判的（front / twin）；candidates：本条的需求候选（给了才核「挑的在不在候选里」）。
 */
export const normalizeWorkOrder = (raw, { by = 'front', candidates = null, subjectCandidates = null, now = Date.now() } = {}) => {
  if (!raw || typeof raw !== 'object') return null
  const whenObj = raw.when && typeof raw.when === 'object' ? raw.when : null
  const when = oneOf(WHENS, whenObj ? whenObj.at : raw.when)
  return {
    handler: oneOf(HANDLERS, raw.handler),
    project: projectOf(raw.project, candidates),
    when,
    waitFor: when === 'after' ? waitForOf(raw.waitFor ?? whenObj?.waitFor, { subjectCandidates }) : null,
    speak: oneOf(SPEAKS, raw.speak),
    owes: owesOf(raw.owes, { subjectCandidates }),
    by: by === 'twin' ? 'twin' : 'front',
    at: new Date(now).toISOString(),
  }
}

/** 执行器报的冲突：{ field, why }；field 不在工作单字段里或没写 why 的不算（当没报）。纯函数。 */
export const contractConflictOf = (raw) => {
  const field = oneOf(WORK_ORDER_FIELDS, raw?.field)
  const why = text(raw?.why, 300)
  return field && why ? { field, why } : null
}

/** 这张单定不出需求（project=null）而又要动手（改码 / 验）：停下私信 aven 问，不开工。纯函数。 */
export const needsProjectAsk = ({ workOrder, deliverable }) => Boolean(workOrder) && workOrder.project === null && ['change', 'verification'].includes(deliverable)

/** 读任务上的工作单（没有返回 null）。 */
export const workOrderOf = (task) => (task?.workOrder && typeof task.workOrder === 'object' ? task.workOrder : null)
