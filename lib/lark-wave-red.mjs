/**
 * 发版前自测红了怎么办（docs/plan/plan-retest-fast-2026-11-26.md 第 3 步；aven 11-27 收成一条规则，删了「三分类」）。
 * 有用例就跑，红了重跑一次（lib/lark-wave runWave）；还红的在这里处理：
 *   · 看结构就能认的环境问题（selftest 汇总里这条的 cause 是 env / login，v1.14 起只读它，不自己翻失败请求）→ 记「没验到」写清原因，私信一句；
 *     不拦发版，但这条不算验过（dev / test 部署后只核部署、不补验；pre 部署后照旧补验，说法在 lib/lark-retest-scope postShipVerifyOf）。
 *   · 其余一律按「没过」→ 带证据（失败步骤、报告目录、失败请求、用例文件）退回修复：bug 的复现用例重开原来修它的任务，
 *     找不到就开一张修复任务；整轮 fixing（拦着，等新提交）。是代码的问题还是用例写得不对，由接手修的那个任务自己分清。
 *   · 同一个 spec 已经自动退回过 2 轮还红，或者退不出去 → stuck，停下私信 aven；整批等，除非他说「不等了」。
 *   · 不是前端代码的问题不拦发版（aven 11-28：「后台 api 问题报出去让他们自己修，甚至不用我们管；我们按 prd / api 文档做完就好，
 *     这类问题根本不应该拦前端的发布」）：跑的时候接口 5xx（selftest cause = env），或者退回去修的任务结论是 blocked / no_change_needed
 *     （读了证据、判定要后台 / 别人处理、前端代码不用改——由那张单的模型判一次，这里只看任务状态）→ 记「没验到」带 notOurs，
 *     不拦（dev / test 发出去只核部署、不补验，pre 部署后补验）；收口结论不把它当「一条都没验到」（lib/lark-wave-gate waveCoverageOf）。
 * 为什么删三分类（aven 11-27）：原来还红的要开模型判成 代码没改对 / 用例本身有问题 / 环境问题，用例问题再开模型自动改用例重跑、最多 2 轮。
 *   上线以来触发 3 次、开了 9 次模型改用例，没有一次判成代码没改对、没拦下过真问题；一次发版前自测 1 小时 45 分里约 40 分钟花在它上面。
 *   所以这里不开模型、不动用例文件，只凭结构（汇总里的字段、失败请求的状态码）办事。
 * 没跑成的（not-covered、deployed = 'only'）本来就不算红，不到这里。
 * 退回过几轮记在 fixes.json（lib/lark-wave-store readFixes / writeFixes），跑绿清零（clearFixed）；在修的任务还在跑就不重复派。
 * 纯函数在前；外部调用（任务、私信）走 deps，真的在 lib/lark-wave-deps。
 */

import { readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { P2C_SELFTEST_TOOL } from './lark-paths.mjs'
import { helpersOf, readFixes, writeFixes } from './lark-wave-store.mjs'
import { postShipVerifyOf } from './lark-retest-scope.mjs'
import { isInFlight, NOT_OURS_STATUSES } from './lark-task-status.mjs'

export const MAX_FIX_ROUNDS = 2

const short = (sha) => String(sha || '').slice(0, 8)
const firstLine = (text, n = 160) => String(text || '').trim().split('\n')[0].slice(0, n)
/** spec 名 → bug 编号（bug-8464 / bug-8464-patched → BUG-8464）；不是 bug 用例返回 null。纯函数。 */
export const bugNoOfSpec = (spec) => {
  const hit = /^bug-(\d+)(?:-|$)/.exec(String(spec || ''))
  return hit ? `BUG-${hit[1]}` : null
}

// ---------- 看结构就能认的环境问题 ----------

/**
 * 一条红的 spec 是不是环境问题：只读 selftest 汇总里这条的 cause（共用清单 selftest 的 contract，PTC v1.14 L1）——env = 期间本环境接口 5xx
 *（只看这条 spec 自己打到的请求）、login = 登录失效。返回原因（一句）或 null（按没过处理）。纯函数。
 * 原来这里自己翻报告里的失败请求、有任何 5xx 就算环境问题（11-27），和 selftest 归因是两套；现在以它的为准。
 */
export const structuralEnvOf = ({ run = null }) => {
  if (run?.cause === 'login' || run?.loginInvalid) return `登录失效（${firstLine(run.note || run.causeNote || '页面判未登录', 80)}）`
  if (run?.cause === 'env') return firstLine(run.causeNote || '期间接口 5xx', 200)
  return null
}

/** 退回去修的任务结束了、结论是「不是前端代码的问题」的那几种状态（blocked：要后台 / 别人处理；no_change_needed：代码不用改）；定义在 lib/lark-task-status。 */
export { NOT_OURS_STATUSES }

/** 退回去修的任务结论是不是「不是前端代码的问题」：是的话返回一句原因（带任务 id 和它写的第一条阻塞 / 不用改的理由），不是返回 null。纯函数。 */
export const notOursOf = (task) => {
  if (!task || !NOT_OURS_STATUSES.includes(task.status)) return null
  const why = (task.outcome?.blockers || [])[0] || task.outcome?.noChangeReason || task.noChangeReason || task.result || ''
  return `修复单 ${task.id} 的结论是不用改前端代码${firstLine(why) ? `：${firstLine(why, 200)}` : ''}`
}

/** 一条没验过的 spec 为什么没验到（一句，给发版回复 / 记录用）：照 selftest 汇总里这条的结论说；汇总里没有这条返回「没出结果」。纯函数。 */
export const notRunWhyOf = (run) => {
  if (!run) return '自测没给这条的结果（跑到一半断了 / 服务没出汇总）'
  return structuralEnvOf({ run }) || firstLine(run.causeNote || run.note || run.status || '原因没记', 160)
}

/** 写进退回修复的正文 / 私信的证据：失败步骤、报告目录、失败请求、用例文件。纯函数。 */
export const evidenceOf = ({ spec, run = null, failedRequests = [], specsDir }) => ({
  spec,
  bugNo: bugNoOfSpec(spec),
  specFile: `${specsDir}/${spec}.mjs`,
  failedSteps: (run?.failedSteps || []).slice(0, 5),
  // selftest 给这条红归的原因（assert 断言没过 / timeout 超时 / spec 用例脚本自己的问题 / page-owner 页面归属 / unknown）和一句说明
  cause: run?.cause || null,
  causeNote: run?.causeNote || '',
  outDir: run?.outDir || null,
  requests: [...new Set(failedRequests || [])].slice(0, 8),
})

// ---------- 退回修复的那段话 ----------

const FIX_HEAD = '【发版前自测没过】'
const SPEC_LINE = '- 用例：'

/**
 * 这张单是不是发版前自测退回的修复（新开的 wave-fix 单，或重开的原 bug 单后面追加的那段），是的话返回它点名的用例文件；不是返回 null。
 * 只认 codeFixText 自己生成的那段（标题 + 「- 用例：」行），不解读人话。纯函数。
 */
export const waveFixSpecOf = (text) => {
  const body = String(text || '')
  const at = body.lastIndexOf(FIX_HEAD)
  if (at < 0 || (at > 0 && body[at - 1] !== '\n')) return null
  const line = body.slice(at).split('\n').find((row) => row.startsWith(SPEC_LINE))
  return line ? line.slice(SPEC_LINE.length).trim() || null : null
}

const stepsOf = (ev) => ((ev.failedSteps || []).length ? ev.failedSteps.join(' ｜ ') : '见报告')

/** 退回修复（重开原任务 / 新开修复任务）的正文：只写证据里有的，不替接手的任务下判断；改完只重跑这一个。纯函数。 */
export const codeFixText = ({ project, env, target, ev }) => [
  `${FIX_HEAD}${project} 发 ${env} 前，在 ${short(target.head)}${target.onto ? ` 合进 origin/${env}（${short(target.onto)}）之后` : ''}的代码上本地连 ${env} 跑 ${ev.spec}，跑了两次都红。`,
  `- 红在：${stepsOf(ev)}`,
  ev.cause ? `- 自测工具归的原因：${ev.cause}${ev.causeNote ? `（${firstLine(ev.causeNote, 200)}）` : ''}` : null,
  (ev.requests || []).length ? `- 失败请求：${ev.requests.join('；')}` : null,
  `- 报告：${ev.outDir || '无'}（report.json 里有每一步、页面报错、失败请求、接口响应；同目录的 png 是每步截图）`,
  `${SPEC_LINE}${ev.specFile}`,
  '先分清是代码的问题还是用例写得不对：代码的问题改代码；用例的问题改用例，别为了让它过把断言改松。',
  `红在后台接口 / 环境数据上的（接口报错、之前好的接口现在回异常码、数据没有）不是这单能改的：判 blocked，blockers 写证据和要谁处理；这类不拦发版（照常发，${postShipVerifyOf(env)}），回话别说「停下了」。`,
  `改完本地跑 \`node ${P2C_SELFTEST_TOOL} ${project} --env ${env} --only ${ev.spec}\` 确认。提交后发版前自测只重跑这一个（别的按内容复用）。`,
].filter(Boolean).join('\n')

/**
 * 发版前自测退回的修复单这一轮改过的用例文件（它点名的用例 + 用例引的同目录文件，修改时间不早于 sinceMs）；不是这种单 / 没改返回 []。
 * 给「done 但仓库没改动」那道判断用（lib/lark-quality-gate assessDoneResult 的 specEdits）。读文件系统。
 */
export const waveSpecEditsOf = ({ text, sinceMs }) => {
  const specFile = waveFixSpecOf(text)
  if (!specFile || !Number.isFinite(sinceMs)) return []
  let source = ''
  try {
    source = readFileSync(specFile, 'utf8')
  } catch {
    return []
  }
  return [specFile, ...helpersOf({ specsDir: dirname(specFile), source })].filter((file) => {
    try {
      return statSync(file).mtimeMs >= sinceMs
    } catch {
      return false
    }
  })
}

// ---------- 私信 ----------

/** 退回 2 轮还红 / 退不出去 / 修的任务结束了没新提交：停下私信 aven。第一句说结论（讲人话），再列证据里有的，最后给口令。纯函数。 */
export const stuckNote = ({ project, env, ev, rounds, why = null }) => [
  `${project} 发 ${env} 先停下了：${ev.bugNo || ev.spec} ${why || `自动退回修了 ${rounds} 轮还是没过`}，整批在等，你看一下。`,
  `- 红在：${stepsOf(ev)}`,
  (ev.requests || []).length ? `- 失败请求：${ev.requests.join('；')}` : null,
  `- 报告：${ev.outDir || '无'}`,
  ev.specFile ? `- 用例：${ev.specFile}` : null,
  `要先发其余的，回「发 ${env} 不等了」：${ev.bugNo ? `${ev.bugNo} 会留「待处理」，不标待推版` : '这条算没验过'}。`,
].filter(Boolean).join('\n')

/** 环境问题记「没验到」：不拦。纯函数。 */
export const envNote = ({ project, env, items }) => [
  `${project} 发 ${env} 前的自测有 ${items.length} 条红在环境上（不是代码的问题），不拦发版，要发照常说，${postShipVerifyOf(env, items.length)}：`,
  ...items.map((row) => `- ${row.spec}：${row.reason}`),
].join('\n')

// ---------- 编排 ----------

/**
 * 还红的那几条怎么办。reds：跑两次都红的 spec；runOf(spec) → selftest 汇总那条；failedRequestsOf(run)；
 * bugNoOf(spec) → 它是哪条 bug 的复现用例（用例账登记的，名字不按 bug-<编号> 起的也认得；不给只按名字认）。
 * deps：{ dispatchCodeFix({ project, env, target, ev }) → { ok, taskId, how, reason }, isTaskActive(taskId) → bool | Promise<bool>, taskOf(taskId) → task | null（看上次退回的单结论）,
 *         notify(text, { kind, key }), now() }。
 * 返回 { env, fixing, stuck, returned }：env 环境问题没验到的（不拦）；fixing 退回修复的（拦，等新提交）；stuck 退回满 2 轮还红 / 退不出去的（拦，已私信）；
 *   returned：deps.returnToCaller（PTC 会话发的版，aven 11-27 晚：谁发的谁修）时，没过的不开 bot 任务、不记退回轮数、不私信，带证据交回调用方。
 * fixing / stuck 每条带 step（第一条失败步骤）和 outDir（报告目录），之后再私信时不用重新找证据。
 */
export const handleRed = async ({ project, env, target, reds, runOf, failedRequestsOf = () => [], specsDir, deps, dir, bugNoOf = null }) => {
  const now = deps.now || Date.now
  const fixes = readFixes({ project, env, dir })
  const out = { env: [], fixing: [], stuck: [], returned: [] }
  const evOf = (spec) => {
    const run = runOf(spec)
    const ev = evidenceOf({ spec, run, failedRequests: run ? failedRequestsOf(run) : [], specsDir })
    return { ...ev, bugNo: bugNoOf?.(spec) || ev.bugNo }
  }
  const roundsOf = (spec) => fixes[spec]?.rounds || 0
  const rowOf = (ev) => ({ spec: ev.spec, bugNo: ev.bugNo, step: ev.failedSteps[0] || null, outDir: ev.outDir })
  const stuck = async ({ ev, why = null }) => {
    out.stuck.push({ ...rowOf(ev), rounds: roundsOf(ev.spec) })
    await deps.notify?.(stuckNote({ project, env, ev, rounds: roundsOf(ev.spec), why }), { kind: 'wave_stuck', key: `wave-stuck-${project}-${env}-${ev.spec}-${short(target.head)}`, ask: { question: 'ship_go', params: { project, env, commit: target.head, topic: ev.spec } } })
  }
  // 没过：带证据退回修复。在修的任务还在跑就不重复派；已经退回过 2 轮、或者退不出去，停下私信
  const sendBack = async (ev) => {
    // 同一个提交上退回去修过、那张单的结论是不用改前端代码（要后台处理）：不再派一张，记没验到、不拦
    const prior = fixes[ev.spec]
    const notOurs = prior?.taskId && prior.head === target.head ? notOursOf(await deps.taskOf?.(prior.taskId)) : null
    if (notOurs) return out.env.push({ spec: ev.spec, bugNo: ev.bugNo, reason: notOurs, notOurs: true })
    const running = fixes[ev.spec]?.taskId && (await deps.isTaskActive?.(fixes[ev.spec].taskId))
    if (running) return out.fixing.push({ ...rowOf(ev), taskId: fixes[ev.spec].taskId, how: 'running', round: roundsOf(ev.spec) })
    if (roundsOf(ev.spec) >= MAX_FIX_ROUNDS) return stuck({ ev })
    const sent = await deps.dispatchCodeFix({ project, env, target, ev }).catch((error) => ({ ok: false, reason: String(error?.message || error).slice(0, 160) }))
    if (!sent?.ok) return stuck({ ev, why: `跑了两次都红，退回修复没派出去（${sent?.reason || '原因不明'}）` })
    fixes[ev.spec] = { rounds: roundsOf(ev.spec) + 1, taskId: sent.taskId, head: target.head, at: new Date(now()).toISOString() }
    out.fixing.push({ ...rowOf(ev), taskId: sent.taskId, how: sent.how, round: fixes[ev.spec].rounds })
  }

  for (const name of reds) {
    const ev = evOf(name)
    const reason = structuralEnvOf({ run: runOf(name) })
    if (reason) {
      delete fixes[ev.spec]
      out.env.push({ spec: ev.spec, bugNo: ev.bugNo, reason, ...(runOf(name)?.cause === 'env' ? { notOurs: true } : {}) })
    } else if (deps.returnToCaller) out.returned.push({ ...rowOf(ev), steps: ev.failedSteps, requests: ev.requests, specFile: ev.specFile })
    else await sendBack(ev)
  }
  writeFixes({ project, env, dir, fixes })
  if (out.env.length) await deps.notify?.(envNote({ project, env, items: out.env }), { kind: 'wave_result', key: `wave-env-${project}-${env}-${short(target.head)}-${out.env.map((row) => row.spec).join(',').slice(0, 60)}` })
  return out
}

/** 跑绿了的 spec 从「退回过几轮」里清掉（下次红了从第 1 轮算）。 */
export const clearFixed = ({ project, env, dir, passed = [] }) => {
  if (!passed.length) return
  const fixes = readFixes({ project, env, dir })
  if (!passed.some((spec) => fixes[spec])) return
  for (const spec of passed) delete fixes[spec]
  writeFixes({ project, env, dir, fixes })
}

/**
 * 「在修」那轮还要不要等（worker 每分钟看一眼）：退回去修的任务都结束了、需求分支却没有新提交（没修成 / 卡住了），就算修不好，停下私信。
 * tasks：任务列表；返回没修成的那几条（空 = 还在修 / 已经有新提交会重跑）。纯函数。
 */
export const settledFixesOf = ({ state, tasks = [], head }) => {
  if (state?.status !== 'fixing' || (state.head || state.commit) !== head) return []
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const fixing = state.fixing || []
  return fixing.every((row) => !isInFlight(byId.get(row.taskId)?.status)) ? fixing : []
}
