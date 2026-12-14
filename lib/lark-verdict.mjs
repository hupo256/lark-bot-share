/**
 * 部署结论的唯一判定处（aven 12-04「要从架构上修，不能用补丁思维」：12-04 pre 接口 5xx，自测已归 cause = env，
 * 冒烟却被判「没跑过 = 没生效」、只改测试的提交也跟着「没生效」，同一时刻环境告警又在群里催后端——两套结论互相矛盾）。
 *
 * 极性：「没生效」（not_usable）只凭正面证据，别的一律是「没验到」（not_done）并写原因，不再是「红了就没生效、命中例外才放过」。
 *   正面证据只有两种：
 *     1. 版本 / 产物核实不含这次的合并（部署核对叫停；产物疑点被相关的代码类红坐实）；
 *     2. 和这项改动相关的用例 / 冒烟红了，且 selftest 归的原因是代码类（CODE_CAUSES：断言没过 / 页面归属不一致）。
 *        「相关」= 用例本地跑时执行到了这项改的文件（覆盖），或冒烟开的是这项改到的应用。
 *   环境（cause = env：期间本环境接口 5xx、页面没打开）→ 没验到，原因固定说「环境接口报错，恢复后重核」，接现有的环境告警（lib/lark-env-down-post）；
 *   超时 / 归不出原因 / 用例脚本问题 / 没跑成 / 读不到版本 → 没验到，写原因；
 *   只改测试 / 文档 / 编辑器配置这类不进线上包的提交 → 不涉及上线（mark na、deploy none），不参与生效判定。
 * 原因只认 selftest 的结构化结论（specs[].cause / envErrors，共用清单 selftest 的 contract），这里不再按错误文字、失败请求另判一遍。
 * 纯函数；部署核对的「部署上没有」凭据仍是证据规则 lib/lark-report-render deployCheckProofOf。
 */

import { deployCheckProofOf } from './lark-report-render.mjs'

/** 红里算「代码的问题」的原因（selftest specs[].cause）。spec（用例脚本自己的问题）是工具的事，不算。 */
export const CODE_CAUSES = Object.freeze(['assert', 'page-owner'])
/** 红里算「环境的问题」的原因：期间本环境接口 5xx / 页面没打开。 */
export const ENV_FAILED_CAUSES = Object.freeze(['env'])
// 跑绿了但期间本环境接口大面积 5xx（selftest specs[].envErrors，同一条 spec ≥ 3 个不同接口）：绿不算数（aven 11-24 PR-02698：
// test 后端整体 503，spec mock 了地区接口、只断言页面行为，照样全绿，报了「已生效」）
export const ENV_NOISY_PASS_MIN = 3

export const isCodeRed = (run) => run?.status === 'failed' && CODE_CAUSES.includes(run.cause)
export const isEnvRed = (run) => run?.status === 'failed' && ENV_FAILED_CAUSES.includes(run.cause)
const isNoisyPass = (run) => run?.status === 'passed' && (run.envErrors?.length || 0) >= ENV_NOISY_PASS_MIN
const isEnvRun = (run) => isEnvRed(run) || (run?.status === 'not-covered' && run.cause === 'env')

/** 截断给人看的一句：不在英文 / 数字 / 路径中间断开（原来按字数硬切，「关键接口没有 5xx」切成了「没有 5」），没配对的括号补上。 */
export const clipText = (text, max) => {
  const value = String(text ?? '')
  if (value.length <= max) return value
  const word = /[\w./:%-]/
  let cut = max - 1
  while (cut > 0 && word.test(value[cut - 1]) && word.test(value[cut])) cut -= 1
  if (!cut) cut = max - 1
  const out = value.slice(0, cut).replace(/[\s，,、；;：:（(]+$/, '')
  const open = (out.match(/（/g) || []).length - (out.match(/）/g) || []).length
  const ascii = (out.match(/\(/g) || []).length - (out.match(/\)/g) || []).length
  return `${out}…${'）'.repeat(Math.max(0, open))}${')'.repeat(Math.max(0, ascii))}`
}
const firstLine = (text, max) => clipText(String(text || '').split('\n')[0].replace(/\s+/g, ' ').trim(), max)

// ---- 不涉及上线：这几类文件不进任何应用的线上包 ----
const NON_RUNTIME_RE = /(?:^|\/)(?:__tests__|__mocks__|e2e|docs|\.scratch|output-tdd|openspec|\.cursor|\.claude|\.agents|\.codex|\.husky|\.github|\.storybook)\/|\.(?:test|spec|stories)\.[cm]?[jt]sx?$|\.mdx?$|(?:^|\/)(?:vitest\.(?:config|workspace)\.[cm]?[jt]s|setupVitest\.[jt]s|biome\.jsonc?|AGENTS\.md|CLAUDE\.md)$|^apps\/storybook\//
export const isRuntimeFile = (file) => !NON_RUNTIME_RE.test(String(file || ''))
/** 这项改动进不进线上包：文件读不到（git 没取成）按进算——说「不涉及上线」也要有正面证据。 */
export const touchesRuntime = (files = []) => !files.length || files.some(isRuntimeFile)

// ---- 应用：改动文件 → 应用；冒烟站点 → 应用 ----
export const appsOfFiles = (files = []) => [...new Set(files.map((file) => /^apps\/([^/]+)\//.exec(String(file))?.[1]).filter(Boolean))]
const APP_OF_SITE = { 'web-next': 'web-next', web: 'web', admin: 'admin', 'legacy-admin': 'admin', 'futures-admin': 'futures-admin', 'futures-legacy-admin': 'futures-admin' }
export const appOfSite = (site) => APP_OF_SITE[site] || null

// ---- 环境 ----
export const ENV_RECHECK = '环境接口报错，恢复后重核'
const STAGE_TEXT = { probe: '开跑前探的', recheck: '跑完再探的' }
/** 环境挂了的一句话（条目备注 / 结论 / 私信 / 收口自测共用）。 */
export const envDownNote = ({ env, envDown }) => {
  const detail = envDown.why || `关键接口 ${(envDown.paths?.length ? envDown.paths.slice(0, 3).join('、') : envDown.status) || '打不开'}`
  return `${ENV_RECHECK}（${`${env || ''} ${detail}`.trim()}，${envDown.at} ${STAGE_TEXT[envDown.stage] || '跑的时候'}）`
}
const envRunNote = (run) => `${ENV_RECHECK}（${firstLine(run.causeNote || run.note || '期间接口 5xx', 80)}）`

/**
 * selftest 的一条结果 → 判定用的样子。只做一件事：跑绿了但期间本环境接口大面积 5xx 的，改记没验到（cause = env）。
 * 读的是 selftest 给的结构化 envErrors，不翻报告里的失败请求。纯函数。
 */
export const settleRun = (run) => (isNoisyPass(run)
  ? { ...run, status: 'not-covered', cause: 'env', causeNote: `绿了但期间本环境接口 5xx：${run.envErrors.slice(0, 2).join('、')} 等 ${run.envErrors.length} 个`, note: `${ENV_RECHECK}（期间本环境接口 5xx ${run.envErrors.length} 个）` }
  : run)

/**
 * 本轮红的都红在环境上 → { at, specs, why, paths: [], stage: 'run' }；没有红的、或有一条不是环境原因的红（真红，不让环境问题盖住它）返回 null。
 * 收口自测拿它决定要不要再探一次环境；部署复测拿它整单停下、回群 @ 后端（lib/lark-env-down-post）。
 */
export const envDownOfRuns = ({ specRuns = [], at }) => {
  const hit = specRuns.filter(isEnvRed)
  if (!hit.length || specRuns.some((run) => run?.status === 'failed' && !isEnvRed(run))) return null
  return { at, specs: hit.map((run) => run.name), why: [...new Set(hit.map((run) => firstLine(run.causeNote || '期间接口 5xx', 80)))].slice(0, 2).join('；'), paths: [], stage: 'run' }
}

// ---- 冒烟 ----
const smokeLabel = (spec) => `${spec.site || spec.name}${spec.page ? ` ${spec.page}` : ''}`
const runStep = (run) => (run.status === 'not-run' ? '没跑' : run.failedSteps?.[0] || run.note || run.status)
const asSpec = (spec) => (typeof spec === 'string' ? { name: spec } : spec)
/**
 * 冒烟 spec 并上这次跑的结果（selftest specs，settleRun 过）→ [{ name, site, page, status, cause, causeNote, failedSteps, note }]，没跑的 status = not-run。
 * 部署核对把它存回 check.smokeSpecs（lib/lark-deploy-check applySmokeResults），之后每项改动按应用取相关的那条。纯函数。
 */
export const smokeRunsOf = ({ smokeSpecs = [], specRuns = [] }) => smokeSpecs.map(asSpec).map((spec) => {
  const run = specRuns.find((row) => row.name === spec.name)
  return { name: spec.name, site: spec.site || null, page: spec.page || null, status: run?.status || 'not-run', cause: run?.cause || null, causeNote: run?.causeNote || '', failedSteps: run?.failedSteps || [], note: run?.note || '' }
})
/**
 * 冒烟整体的状态（部署核对那一项的 smoke、证据规则的「冒烟过了」、本地已验那几条能不能算）：
 *   passed 都过了；failed 有代码类的红；unverified 其余（环境、超时、没跑成……），note 写原因。smokeRuns：smokeRunsOf 的结果。纯函数。
 */
export const smokeStateOf = (smokeRuns = []) => {
  if (!smokeRuns.length) return null
  const line = (run) => `${smokeLabel(run)}（${firstLine(runStep(run), 100)}）`
  const red = smokeRuns.filter(isCodeRed)
  if (red.length) return { state: 'failed', note: `部署后冒烟没过：${red.map(line).join('；')}` }
  const notPassed = smokeRuns.filter((run) => run.status !== 'passed')
  if (!notPassed.length) return { state: 'passed', note: null }
  const env = notPassed.find(isEnvRun)
  return { state: 'unverified', note: env ? envRunNote(env) : `部署后冒烟没跑成：${notPassed.map(line).join('；')}` }
}

/**
 * 和一项（一项改动 / 整个部署）相关的那几条结果：覆盖到它的用例（跑出了结果的）+ 开在它改到的应用上的冒烟。
 * covering：覆盖到这项改动文件的用例名（null = 不看用例）；smokeRuns：check.smokeSpecs（已并上结果）；apps：这项改到的应用（null = 冒烟都算相关）。
 */
export const relatedRunsOf = ({ specRuns = [], smokeRuns = [], covering = null, apps = null }) => {
  const smokeNames = new Set(smokeRuns.map((run) => run.name))
  // 用例只算跑出了结果的（过 / 红）：没跑成的不是证据，不挡发版闸 / 发之前自测的记录
  const cases = covering ? specRuns.filter((run) => covering.includes(run.name) && !smokeNames.has(run.name) && (run.status === 'passed' || run.status === 'failed')).map((run) => ({ ...run, kind: 'case' })) : []
  const smokes = smokeRuns.map(asSpec).filter((run) => !apps || apps.includes(appOfSite(run.site))).map((run) => ({ ...run, status: run.status || 'not-run', kind: 'smoke' }))
  return [...cases, ...smokes]
}

const redNote = (run) => (run.kind === 'smoke'
  ? `部署后冒烟没过：${smokeLabel(run)}（${firstLine(runStep(run), 100)}）`
  : `部署后跑用例没过${run.failedSteps?.[0] ? `：${firstLine(run.failedSteps[0], 100)}` : ''}`)
const CAUSE_TEXT = { timeout: '超时', unknown: '原因归不出', spec: '用例脚本自己的问题', login: '登录态失效', 'deploy-mismatch': '部署版本不含要测的提交' }
const notRunNote = (run) => {
  const what = run.kind === 'smoke' ? `部署后冒烟（${smokeLabel(run)}）` : '部署后跑用例'
  const why = CAUSE_TEXT[run.cause] || (run.status === 'not-run' ? '没跑' : firstLine(run.note || run.status, 60))
  return `${what}没跑通（${why}），没验到`
}

/**
 * 一项的结论 → { mark, note, evidence, deploy }。先到先得：
 *   0 只改不进线上包的文件 → na（不涉及上线）
 *   1 版本不含这次合并 → not_usable（没部署上）
 *   2 产物疑点被相关的代码类红坐实 → not_usable（没部署上）
 *   3 相关的代码类红 → not_usable
 *   4 相关用例部署后跑绿 → ok（browser）
 *   5 环境（整单环境挂了 / 相关的红、没验到归在环境上）→ not_done「环境接口报错，恢复后重核」
 *   6 相关的跑了没跑通（超时 / 归不出原因 / 脚本 / 没跑成）→ not_done
 *   7 部署核对没做成 / 没读到正面事实 → not_done
 *   8 subject = deploy（「部署核对」那一项只说部署本身）：产物疑点没法确认 → not_done，否则 ok；
 *     subject = change：发版闸连环境跑绿覆盖它的用例 / 发之前本地自测过 → ok（local），都没有 → deployed（已部署，没用例验）
 * input：
 *   subject 'change' | 'deploy'；env；check 部署核对（runDeployCheck + settleSuspect 的结果）；runs relatedRunsOf 的结果；envDown；
 *   runtime 这项进不进线上包；apps 这项改到的应用（null = 整个部署）；local { gate: bool, selfTest: { ok, note } | null }。
 */
export const judgeDeploy = ({ subject = 'change', env = '', check = null, runs = [], envDown = null, runtime = true, apps = null, local = null }) => {
  if (!runtime) return { mark: 'na', note: '只改了测试 / 文档，不进线上包', evidence: 'none', deploy: 'none' }
  const proof = deployCheckProofOf(check, { apps: apps?.length ? apps : null })
  const item = (mark, note, evidence = 'pre', deploy = proof.verified ? 'yes' : 'unknown') => ({ mark, note, evidence, deploy })
  if (check?.stop) return item('not_usable', check.note || '部署版本不含这次的合并', 'pre', 'no')
  const suspect = check?.suspect
  const mineSuspect = suspect && (!apps || apps.includes(suspect.app))
  if (mineSuspect && suspect.settled === 'confirmed') return item('not_usable', suspect.note, 'pre', 'no')
  const codeRed = runs.find(isCodeRed)
  if (codeRed) return item('not_usable', redNote(codeRed))
  if (runs.some((run) => run.kind === 'case' && run.status === 'passed')) return item('ok', '部署后跑用例通过', 'browser')
  if (envDown) return item('not_done', envDownNote({ env, envDown }), 'none')
  const envRun = runs.find(isEnvRun)
  if (envRun) return item('not_done', envRunNote(envRun), 'none')
  const notRun = runs.find((run) => run.status !== 'passed')
  if (notRun) return item('not_done', notRunNote(notRun), 'none')
  if (!check) return item('not_done', '部署核对没做成，版本没核', 'none')
  const gate = Boolean(local?.gate)
  if (!proof.verified) return item('not_done', `${gate ? `发版前连 ${env} 验过，但 ` : ''}${proof.note}`, 'none')
  if (subject === 'deploy') {
    if (mineSuspect && suspect.settled === 'unconfirmed') return item('not_done', suspect.settledNote)
    return item('ok', suspect?.settled === 'overruled' ? suspect.settledNote : '')
  }
  if (gate) return item('ok', `发版前连 ${env} 验过，部署核对一致`, 'local')
  // 11-27 那版（aven 12-01 重申）：发之前本地自测过、发之后只核版本——版本核过 + 发之前自测过 = 生效
  if (local?.selfTest?.ok) return item('ok', `发之前本地自测过（${local.selfTest.note}），部署版本核对一致`, 'local')
  return item('deployed', '发之前没有本地自测记录', 'none')
}
