/**
 * 部署复测按「这回部署了哪些改动」逐项下结论（aven 11-27 PR-02374：私信要看得出这回部署了什么、各自生没生效，
 * 只列用例账里的用例时，没登记用例的改动整个不见了，只剩一句「部署核对」）。
 *
 * 改动 = 合并提交带上环境的非合并提交（<合并>^1..<合并>^2）。每项怎么判只在 lib/lark-verdict judgeDeploy（唯一判定处，aven 12-04）：
 * 这里只备好这项的证据——覆盖它的用例（「覆盖」= 用例本地跑时实际执行到的源文件和这个提交改的文件有交集）、它改到的应用（对应哪条冒烟）、
 * 进不进线上包、发版闸 / 发之前自测的记录。
 * 每项另带 deploy（aven 11-26 / 11-27 两次追问「这回部署了哪些东西、是不是生效了」）：部署上没有和生效没有是两件事，私信首段分开说
 *（lib/lark-human-text sayRetestResult）——yes 版本 / 产物核过在环境上；no 没部署上；unknown 没核成；none 不涉及上线。
 * 备注写给人看：不带用例文件名（哪条用例、报告在哪在审计里）。
 * 纯函数；git、报告由调用方读好传进来（lib/lark-archive-retest-run）。
 */

import { COMMIT_TASK_TAG_RE } from './lark-commit-tag.mjs'
import { appsOfFiles, clipText, judgeDeploy, relatedRunsOf, touchesRuntime } from './lark-verdict.mjs'

const TITLE_MAX = 60
const CONVENTIONAL_RE = /^(?:feat|fix|chore|refactor|perf|style|docs|test|build|ci)(?:\([^)]*\))?!?:\s*/i
const BOT_PREFIX_RE = /^lark (?:hotfix|task):\s*/i
const BUG_TABLE_RE = /^修复：Lark bug 表待处理项\s*\[(.*?)\]?\s*$/
// 发版前自测退回的修复任务（lib/lark-wave-red / lark-wave-build 派的，标题是任务正文第一行「【发版前自测…】<一长句经过>」）：只留方括号里那句是什么事
const WAVE_FIX_RE = /^【(发版前自测[^】]*)】/
const DANGLING_RE = /[\s（(，,；;：:「]+$/

/** 提交标题 → 一句话的改动名：去掉 fix(PR-xxx): / fix: / lark hotfix: 前缀、开头的需求号和末尾的 [om_…] / [rec…]；bug 表的单带上 bug 编号。纯函数。 */
export const changeTitleOf = ({ subject, bugNoOf = () => null, project = null }) => {
  const raw = String(subject || '').trim()
  const tag = COMMIT_TASK_TAG_RE.exec(raw)?.[1] || null
  let title = raw.replace(COMMIT_TASK_TAG_RE, '').replace(BOT_PREFIX_RE, '').replace(CONVENTIONAL_RE, '').trim()
  // 私信首行已经写了需求号，每项开头不再重复一遍；12-09 起的标题是「<type>: <需求号> [BUG-<n>] <一句>」（acme-local Git Flow），编号另按记录补在最前
  if (project && title.startsWith(`${project} `)) title = title.slice(project.length + 1).trim()
  const bugNo = tag?.startsWith('rec') ? bugNoOf(tag) : null
  if (bugNo && title.startsWith(`${bugNo} `)) title = title.slice(bugNo.length + 1).trim()
  const bugTitle = BUG_TABLE_RE.exec(title)
  if (bugTitle) title = bugTitle[1]
  const waveFix = WAVE_FIX_RE.exec(title)
  if (waveFix) {
    const what = waveFix[1].replace(/^发版前自测[：:]?/, '').trim()
    title = !what || what === '没过' ? '修发版前自测没过的地方' : `修发版前自测查出的：${what}`
  }
  title = title.replace(DANGLING_RE, '')
  const named = bugNo ? `${bugNo} ${title}` : title
  return clipText(named, TITLE_MAX) || clipText(raw, TITLE_MAX)
}

/**
 * 一项改动的结论 → 报告条目 { mark, name, note, evidence, deploy }。纯函数。
 * change：{ sha, subject, files }；coverage：Map<spec, Set<file>>；gate：发版闸那轮的 { results: { spec: 'passed' | … } } 或 null；
 * specRuns：部署后跑的用例和冒烟（selftest 的 specs，settleRun 过）；deployCheck：lib/lark-deploy-check 的结果；envDown：环境挂了的记录。
 */
export const judgeChange = ({ change, title, env, coverage = new Map(), gate = null, specRuns = [], deployCheck = null, envDown = null, selfTest = null }) => {
  const files = change.files || []
  const fileSet = new Set(files)
  const covering = [...coverage.entries()].filter(([, covered]) => [...covered].some((file) => fileSet.has(file))).map(([spec]) => spec)
  const apps = appsOfFiles(files)
  const runs = relatedRunsOf({ specRuns, smokeRuns: deployCheck?.smokeSpecs || [], covering, apps: apps.length ? apps : null })
  const local = { gate: covering.some((spec) => gate?.results?.[spec] === 'passed'), selfTest }
  return { name: title, ...judgeDeploy({ subject: 'change', env, check: deployCheck, runs, envDown, runtime: touchesRuntime(files), apps: apps.length ? apps : null, local }) }
}

/**
 * 这回部署的每项改动 → 报告条目（顺序同提交顺序，旧的在前）。纯函数。
 * selfTestOf(change) → 发之前的本地自测记录 { ok, note } | null（lib/lark-selftest-record commitSelfTestOf，调用方读好）。
 */
export const deployChangeItems = ({ changes = [], bugNoOf, project = null, selfTestOf = () => null, ...rest }) =>
  changes.map((change) => judgeChange({ change, title: changeTitleOf({ subject: change.subject, bugNoOf, project }), selfTest: selfTestOf(change), ...rest }))
