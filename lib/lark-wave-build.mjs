/**
 * 发版前自测（lib/lark-wave）时，要发的代码合进最新 origin/<环境> 之后构建不过怎么办（aven 11-27 PR-02679）。
 * 那天 bot 修的一单在需求分支上用了 resolveApiErrorCodeMessage，dev / test 上 11-16 已经把它删了；收口在合并后的代码上起正式构建预览，
 * vite build 报 MISSING_EXPORT——dev.mjs 只报「退出码 1」，收口按「dev server 起不来（环境问题）」放行、私信「不拦发版，这几个没验到」，
 * 接着合进 dev，Jenkins 构建失败，dev 分支被弄坏，私信 aven 看不懂发没发成。
 * 现在 selftest 汇总带 buildErrors（{ site, message, file, line, log }，~/.ai-rules dev.mjs 退出码 6），这里按结构办：
 *   · 报错文件在这次要发的改动里（需求分支相对 origin/<环境> 改过的文件）→ 确定、且直接来自这次改动：拦（检查 id ship-build，
 *     lib/lark-check-policy），带报错退回修复（开修复单 / PTC 会话发的交回会话）；同一处退回 2 轮还不过 → 停下私信。
 *   · 报错文件不在这次的改动里（环境分支本身就构建不过）、或 ship-build 被降级成只记 → 不拦，私信说清楚。
 *   · 这份构建不过的代码已经弄坏了哪个环境（reshipEnvs：已经合进这个 origin/<环境>；或别的环境上次发它 Jenkins 就挂了，见 failedShipEnvsOf）：
 *     拦的同时给那几个环境记下「修好再发」（pending-ship），修好、自测绿了 worker 私信「可以发了」，他说「发 <环境> <需求号>」才发
 *     （lib/lark-wave-gate continuePendingShip；原来 dev / test 自动重发把它修回来，aven 12-01 bot 自动发版全关，所有环境都只私信）。
 * 不原样重跑：构建不过是确定性的，重跑一样（lib/lark-wave infraNotRunOf：这几条在 selftest 汇总里 cause = build，不算设施原因）。
 * 纯函数在前；外部调用（开单、私信）走 deps，真的在 lib/lark-wave-deps。
 */

import { MAX_FIX_ROUNDS } from './lark-wave-red.mjs'
import { readFixes, writeFixes, writePendingShip } from './lark-wave-store.mjs'

export const BUILD_CHECK_ID = 'ship-build'
// 退回修复时在 fixes.json / 状态行里用的名字（不是 spec）
export const BUILD_ROW = '构建'
const short = (sha) => String(sha || '').slice(0, 8)

/** 一条报错 → 「file:line 报错」。纯函数。 */
export const buildErrorLine = (error) => `${error.file ? `${error.file}${error.line ? `:${error.line}` : ''} ` : ''}${error.message || '构建失败'}`

/** 报错分两堆：报错文件在这次改动里的（ours）、不在的 / 认不出位置的（others）。纯函数。 */
export const splitBuildErrors = ({ buildErrors = [], changedFiles = [] }) => {
  const changed = new Set(changedFiles || [])
  return {
    ours: buildErrors.filter((error) => error?.file && changed.has(error.file)),
    others: buildErrors.filter((error) => !(error?.file && changed.has(error.file))),
  }
}

/** 退回修复的正文（给接手的任务看）：只写证据，怎么改由接手的任务定。纯函数。 */
export const buildFixText = ({ project, env, target, errors }) => [
  `【发版前自测：合进 ${env} 后构建不过】${project} 要发 ${env}，把 ${short(target.head)} 合进最新 origin/${env}${target.onto ? `（${short(target.onto)}）` : ''} 之后，正式构建失败：`,
  ...errors.map((error) => `- ${buildErrorLine(error)}${error.log ? `（构建日志 ${error.log}）` : ''}`),
  `报错的文件是这次要发的改动里的。需求分支自己能构建、合上 origin/${env} 就不行，说明 origin/${env} 上有人改了这里用到的东西（导出删了 / 改名 / 签名变了）：先 \`git fetch origin ${env}\`，看 origin/${env} 上被引用的那个文件现在是什么样，改需求分支上的代码，让它合进 ${env} 后也能构建。`,
  `只改需求分支，别把 origin/${env} 合进需求分支（试合也不要：工作区是共用的），也别去改 ${env} 那边的文件来迁就。`,
  `提交后发版前自测会在新提交上重新合进 ${env}、重新构建，构建过没过由它判，这里不用自己合了再构建。`,
].join('\n')

/** 给 aven 的私信（拦了）：先说发不了、卡在哪，再说接下来怎么办。纯函数。 */
export const buildBlockedNote = ({ project, env, errors, taskId = null, stuck = false, why = null, reshipEnvs = [] }) => {
  // 坏掉的环境修好了不自动重发（aven 12-01）：私信你可以发了，你说了才发
  const broken = reshipEnvs.join(' / ')
  const others = reshipEnvs.filter((name) => name !== env)
  return [
    reshipEnvs.includes(env)
      ? `${project} 已经合进 ${env} 的这份代码构建不过，${env} 现在是坏的（Jenkins 构建会挂）。`
      : `${project} 现在发不了 ${env}：这次的改动合进 ${env} 最新代码后构建不过（Jenkins 也会挂）。${others.length ? `${others.join(' / ')} 上次发的就是这份代码，Jenkins 挂了、现在是坏的。` : ''}`,
    ...errors.map((error) => `- ${buildErrorLine(error)}`),
    stuck
      ? `${why || `自动退回修了 ${MAX_FIX_ROUNDS} 轮还是构建不过`}，先停下了，你看一下。`
      : `已开修复单${taskId ? ` ${taskId} ` : ''}去改，改好会重新合、重新构建，过了${broken ? `私信你可以发了（${broken} 要你说「发」才修回来，bot 不自动发）${reshipEnvs.includes(env) ? '' : `，${env} 要发再说`}` : '再发'}。`,
  ].join('\n')
}

/**
 * 别的环境上次发这份代码时 Jenkins 就挂了（环境坏着）：部署等待登记（lib/lark-deploy-watch）里这个需求每个环境最近一次发版，
 * 状态 failed、而且发出去的合并提交里含这次的需求分支提交（contains(head, mergeSha)）。纯函数。返回环境名[]。
 */
export const failedShipEnvsOf = ({ watches = [], project, head, contains }) => {
  const latest = new Map()
  for (const watch of watches.filter((row) => row?.projectId === project && row.env && row.mergeSha)) {
    const prev = latest.get(watch.env)
    if (!prev || Date.parse(watch.startedAt || 0) > Date.parse(prev.startedAt || 0)) latest.set(watch.env, watch)
  }
  return [...latest.values()].filter((watch) => watch.status === 'failed' && contains(head, watch.mergeSha)).map((watch) => watch.env)
}

/** 给 aven 的私信（没拦）：报错不在这次的改动里。纯函数。 */
export const buildNotOursNote = ({ project, env, errors, demoted = false }) => [
  demoted
    ? `${project} 合进 ${env} 最新代码后构建不过；构建检查近期拦错过、先只记，这次不拦，但照这样发 Jenkins 也会挂：`
    : `${project} 合进 ${env} 最新代码后构建不过，但报错不在这次改的文件里，像是 ${env} 分支本身就构建不过；这次不拦，发了 Jenkins 也会挂：`,
  ...errors.map((error) => `- ${buildErrorLine(error)}`),
].join('\n')

/**
 * 构建不过怎么办。返回 { blocking, fixing: [], stuck: [], returned: [], note }；blocking = 这一轮要拦。
 * enforce：ship-build 现在拦不拦（'block' | 'note'，lib/lark-check-policy enforceOf）。returnToCaller：PTC 会话发的版，交回会话、不开单。
 * reshipEnvs：这份代码已经弄坏的环境（修好私信可以发了）；branch：需求分支名（记「修好再发」用）。
 * deps：{ dispatchBuildFix({ project, env, target, text }) → { ok, taskId, how, reason }, isTaskActive(taskId), notify(text, { kind, key }), now() }。
 */
export const handleBuildBreak = async ({ project, env, target, buildErrors = [], changedFiles = [], enforce = 'block', returnToCaller = false, reshipEnvs = [], branch = null, deps = {}, dir }) => {
  const out = { blocking: false, fixing: [], stuck: [], returned: [], ours: [], others: [] }
  if (!buildErrors.length) return out
  const { ours, others } = splitBuildErrors({ buildErrors, changedFiles })
  Object.assign(out, { ours, others })
  const key = `wave-build-${project}-${env}-${short(target.head)}`
  if (!ours.length || enforce !== 'block') {
    await deps.notify?.(buildNotOursNote({ project, env, errors: buildErrors, demoted: ours.length > 0 }), { kind: 'wave_result', key })
    return out
  }
  out.blocking = true
  const row = { spec: BUILD_ROW, bugNo: null, step: buildErrorLine(ours[0]), outDir: null }
  if (returnToCaller) {
    out.returned.push({ ...row, steps: ours.map(buildErrorLine), requests: [], specFile: null })
    return out
  }
  const now = deps.now || Date.now
  // 已经弄坏的环境：修好了私信可以发了（同一份要求只说一次，continuePendingShip 说完就清；aven 12-01 起不自动重发）
  if (branch) for (const name of reshipEnvs) writePendingShip({ project, env: name, dir, branch, headSha: target.head, at: new Date(now()).toISOString(), why: 'build-broken-in-env', origin: 'bot' })
  const fixes = readFixes({ project, env, dir })
  const rounds = fixes[BUILD_ROW]?.rounds || 0
  const stop = async (why = null) => {
    out.stuck.push({ ...row, rounds })
    await deps.notify?.(buildBlockedNote({ project, env, errors: ours, stuck: true, why, reshipEnvs }), { kind: 'wave_stuck', key, ask: { question: 'ship_go', params: { project, env, commit: target.head, topic: BUILD_ROW } } })
  }
  const running = fixes[BUILD_ROW]?.taskId && (await deps.isTaskActive?.(fixes[BUILD_ROW].taskId))
  if (running) {
    out.fixing.push({ ...row, taskId: fixes[BUILD_ROW].taskId, how: 'running', round: rounds })
    return out
  }
  if (rounds >= MAX_FIX_ROUNDS) {
    await stop()
    return out
  }
  const sent = await (deps.dispatchBuildFix || (async () => ({ ok: false, reason: '没接修复通道' })))({ project, env, target, text: buildFixText({ project, env, target, errors: ours }) })
    .catch((error) => ({ ok: false, reason: String(error?.message || error).slice(0, 160) }))
  if (!sent?.ok) {
    await stop(`修复单没开出去（${sent?.reason || '原因不明'}）`)
    return out
  }
  fixes[BUILD_ROW] = { rounds: rounds + 1, taskId: sent.taskId, head: target.head, at: new Date(now()).toISOString() }
  writeFixes({ project, env, dir, fixes })
  out.fixing.push({ ...row, taskId: sent.taskId, how: sent.how, round: rounds + 1 })
  await deps.notify?.(buildBlockedNote({ project, env, errors: ours, taskId: sent.taskId, reshipEnvs }), { kind: 'wave_result', key })
  return out
}
