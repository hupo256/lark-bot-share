/**
 * bug 修复前的只读分诊：先回答「该不该改代码」，再决定是否进入实施阶段。
 *
 * 为什么要单独一阶段：实施阶段的执行器带写权限、提示词以编码规范开头，天然倾向「修点什么」。
 * PR-02233 多次出现两类误改——① 环境跑的是旧版本，代码里其实已修好；② 根因在后端/App，不归前端——
 * 执行器仍然改了代码，改了反而出问题。分诊阶段只读、结论四选一，只有 frontend_fix 才放行改代码，
 * 其余判定由 Worker 直接产出结果回群说明。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { archiveIndexPath } from './lark-archive.mjs'
import { BUG_TRIAGE_RULES, larkMsgMirrorDir, prdCacheRoot } from './lark-paths.mjs'
import { loadProjectChats } from './lark-project-chats.mjs'

import { gitAt } from './lark-worker-git.mjs'
import { readBugMetaFromText } from './lark-bugtable-parse.mjs'
import { resolveCommandType } from './lark-message.mjs'
import { kindPolicyOf } from './lark-task-kind.mjs'

// 不改代码的三类原因：gateway 据此决定 bug 表回写（env_version 按修复提交进没进环境回写「已推版 / 待推版」，找不到修复提交才「不是问题」（envFixStateOf）；not_frontend 转负责RD + 备注，lib/lark-bug-handoff；
// as_designed 设计如此：bug类型「非缺陷」+ 处理状态「不是问题」+ 备注写依据，lib/lark-bug-as-designed，规则 ~/.ai-rules/rules/bug-triage.md）
export const NO_CHANGE_REASONS = {
  envVersion: 'env_version',
  notFrontend: 'not_frontend',
  asDesigned: 'as_designed',
}

// 只对 bug 表来源的修复任务分诊：群里人工交办的「改成 X」是明确指令，不该被分诊挡下。
// 跑不跑分诊看单类策略表（lib/lark-task-kind triage：bug 表来的单）。
export const shouldRunTriage = (task, workContext = {}) =>
  !workContext.readOnly && kindPolicyOf(task, workContext).triage && resolveCommandType(task).type === 'fix'

const gitLines = (cwd, args) => {
  const out = gitAt(cwd, args)
  return out.status === 0 ? out.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : null
}

// 已迁移到 web-next 的模块：这些页面 / 流程在各环境由 web-next 提供，apps/web 同名旧实现不作为分诊依据。
// 目录缺失（非 Acme Web 仓 / 旧分支）时返回 null，事实里如实写「未知」。
const listWebNextApps = (cwd) => {
  try {
    return readdirSync(join(cwd, 'apps/web-next/src/apps'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== 'shared')
      .map((entry) => entry.name)
      .sort()
  } catch {
    return null
  }
}

// Worker 侧确定性采集的事实，交给分诊 AI 作为判断「是否只是环境没部署」的起点，而不是让它自己猜。
export const collectTriageFacts = ({ cwd, task }) => {
  const meta = readBugMetaFromText(task.text)
  const commitFormat = '--format=%h %cI %s'
  const branch = gitLines(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])?.[0] || null
  const head = gitLines(cwd, ['rev-parse', '--short', 'HEAD'])?.[0] || null
  const upstream = gitLines(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])?.[0] || null
  const unpushed = upstream ? gitLines(cwd, ['log', commitFormat, '-n', '30', `${upstream}..HEAD`]) : null
  const sinceBug = meta.createdAt
    ? gitLines(cwd, ['log', commitFormat, '-n', '30', `--since=${meta.createdAt}`, 'HEAD'])
    : null
  return { meta, branch, head, upstream, unpushed, sinceBug, webNextApps: listWebNextApps(cwd) }
}

// 验退单判「修复已在代码里」时，修复进没进这单的环境（aven 11-23，照 livesite：「实测已经好了改回已推版请复测；没部署到就写修复还没部署到 <环境>」）。
// 修复提交 = 当前分支上标题带「[<记录 ID>]」的提交（bot 的提交都带）；全部在 origin/<环境> 上 → inEnv=true，有没进的 → false；
// 找不到修复提交 / 环境不认识 / git 读不到 → inEnv=null（不猜，网关不改状态、私信负责人）。gitRun 可注入（单测）。
// 分诊 relatedCommits 每行是「短 sha + 提交时间 + 标题」（schemas/lark-ai-triage.schema.json），取行首的 sha
const RELATED_SHA_RE = /^\s*([0-9a-f]{7,40})\b/

/**
 * 修复提交进没进 origin/<环境>：{ env, commits, inEnv }（找不到修复提交 inEnv=null，网关据此回写「不是问题」）。
 * 先找提交说明带 [记录ID] 的（bot 自己修的单）；没有就用分诊列出的 relatedCommits（人在别处顺手修掉、提交里没带记录 ID：
 * aven 11-30 BUG-8530，分诊认出了 34ab342 / 1ab4197 / 9adb6a0，这里只认标记，判成「不是问题」，其实是待推版），
 * 只取 HEAD 上真有的提交。
 */
export const envFixStateOf = ({ cwd, task, relatedCommits = [], gitRun = gitAt }) => {
  const env = String(readBugMetaFromText(task?.text).env || '').trim().toLowerCase()
  const recordId = task?.recordId || task?.id
  if (!['test', 'pre', 'dev'].includes(env) || !recordId) return { env: env || null, commits: 0, inEnv: null }
  if (gitRun(cwd, ['fetch', '-q', 'origin', env]).status !== 0) return { env, commits: 0, inEnv: null }
  // 标题末尾的 [<记录 id>]（12-09 之前）或正文 trailer `lark-task: <记录 id>`（之后，lib/lark-worker-git commitMessage）：两个 --grep 是「或」
  const log = gitRun(cwd, ['log', '--format=%H', '--fixed-strings', `--grep=[${recordId}]`, `--grep=lark-task: ${recordId}`, 'HEAD'])
  const tagged = log.status === 0 ? String(log.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean) : []
  const related = tagged.length
    ? []
    : (Array.isArray(relatedCommits) ? relatedCommits : [])
        .map((line) => RELATED_SHA_RE.exec(String(line || ''))?.[1])
        .filter((sha) => sha && gitRun(cwd, ['merge-base', '--is-ancestor', sha, 'HEAD']).status === 0)
  const commits = tagged.length ? tagged : [...new Set(related)]
  if (!commits.length) return { env, commits: 0, inEnv: null }
  const inEnv = commits.every((sha) => gitRun(cwd, ['merge-base', '--is-ancestor', sha, `origin/${env}`]).status === 0)
  return { env, commits: commits.length, inEnv }
}

const formatCommitList = (lines, empty) => (lines?.length ? lines.map((line) => `  - ${line}`).join('\n') : `  ${empty}`)

export const formatTriageFacts = ({ meta, branch, head, upstream, unpushed, sinceBug, webNextApps }) => [
  `- bug 编号：${meta.bugNo || '--'}；QA 测试环境：${meta.env || '--'}；涉及端口：${meta.ports || '--'}；bug 创建时间：${meta.createdAt || '--'}`,
  `- 当前分支：${branch || '--'}，HEAD ${head || '--'}；上游：${upstream || '无上游（本地分支未推送过）'}`,
  `- 尚未推送到上游的提交（这些改动一定还没部署到任何环境）：\n${upstream ? formatCommitList(unpushed, '无') : '  无上游，全部本地提交均未推送'}`,
  `- bug 创建之后进入当前分支的提交（QA 测试时环境里大概率还没有这些改动）：\n${meta.createdAt ? formatCommitList(sinceBug, '无') : '  bug 创建时间未知'}`,
  `- 已迁移到 apps/web-next 的模块（apps/web-next/src/apps）：${webNextApps?.length ? webNextApps.join('、') : '未知'}`,
].join('\n')

// QA bug 判定的共用规则（~/.ai-rules/rules/bug-triage.md，aven 11-23）：从「## 判之前先找依据」起到文件末尾的原文，每次现读（改了不用重启）。
// 读不到（文件 / 标题没了）返回 null：分诊提示里写明规则缺失、不许判 as_designed（不拿旧口径硬判）。
export const BUG_TRIAGE_HEADING = '## 判之前先找依据'
export const bugTriageRulesOf = (markdown) => {
  const lines = String(markdown || '').split('\n')
  const start = lines.findIndex((line) => line.trim() === BUG_TRIAGE_HEADING)
  return start < 0 ? null : lines.slice(start).join('\n').replace(/<!--[\s\S]*?-->/g, '').trim() || null
}
export const readBugTriageRules = ({ path = BUG_TRIAGE_RULES, read = readFileSync } = {}) => {
  try {
    return bugTriageRulesOf(read(path, 'utf8'))
  } catch {
    return null
  }
}

// 判「设计如此」要翻的口径来源：项目群的本地消息镜像（<会话>/<日期>.jsonl，只留 15 天）和需求档案柜目录页（更早定下的口径记在这）。
// 没有的不列。PRD 落盘另由 formatTriagePrdSources 列。
export const triageDecisionSources = ({ projectId, chats = null, mirrorDir = larkMsgMirrorDir, cacheRoot = prdCacheRoot, exists = existsSync } = {}) => {
  const chatId = (chats || safeProjectChats()).projects?.[projectId]?.chatId || null
  const mirror = chatId && exists(join(mirrorDir, chatId)) ? join(mirrorDir, chatId) : null
  const archive = archiveIndexPath(projectId, { cacheRoot, exists })
  return { mirror, archive }
}
const safeProjectChats = () => {
  try {
    return loadProjectChats()
  } catch {
    return { projects: {} }
  }
}

const NO_CHANGE_HEADLINES = {
  [NO_CHANGE_REASONS.envVersion]: '环境版本未包含修复——当前代码已符合预期，无需改代码',
  [NO_CHANGE_REASONS.notFrontend]: '非前端问题——根因不在本仓前端，无需改前端代码',
  [NO_CHANGE_REASONS.asDesigned]: '设计如此——当前行为与 PRD / 群里确认的口径一致，无需改代码',
}
export const noChangeHeadline = (reason) => NO_CHANGE_HEADLINES[reason] || null

// 分诊判定 → 是否放行实施；不放行时直接给出与实施阶段同构的结果（走同一条回写 / 回群链路）。
export const resolveTriageOutcome = (triage) => {
  if (triage.verdict === 'frontend_fix') return { proceed: true }
  const base = {
    summary: triage.summary.trim(),
    taskState: null,
    rootCauseLayer: null,
    evidence: null,
    checks: triage.evidence,
    changedFiles: [],
    warnings: [],
    failureKind: null,
    nextStep: triage.nextStep || null,
    triageEvidence: triage.evidence,
    relatedCommits: triage.relatedCommits,
    groupReply: triage.groupReply || null,
  }
  if (triage.verdict === 'needs_info') {
    return {
      proceed: false,
      result: { ...base, status: 'waiting_confirmation', blockers: triage.questions, owner: triage.owner || 'QA' },
    }
  }
  const noChangeReason = { already_fixed_in_code: NO_CHANGE_REASONS.envVersion, as_designed: NO_CHANGE_REASONS.asDesigned }[triage.verdict] || NO_CHANGE_REASONS.notFrontend
  return {
    proceed: false,
    result: {
      ...base,
      status: 'no_change_needed',
      blockers: null,
      owner: triage.owner || (noChangeReason === NO_CHANGE_REASONS.envVersion ? 'QA' : null),
      noChangeReason,
      basis: triage.basis || null,
      // 不归前端：对方改完前端还要不要跟进（转交时留不留我、涉及端口加不加前端，lib/lark-bug-reassign）
      webChangeAfter: typeof triage.webChangeAfter === 'boolean' ? triage.webChangeAfter : null,
    },
  }
}
