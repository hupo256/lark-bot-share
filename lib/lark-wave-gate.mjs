/**
 * 发环境前等发版前自测（收口）的结果（lark-ship 唯一入口：bot 私信「发 / 部署 X」、命令行 scripts/lark-ship.mjs 都走这里；12-01 起 bot 不自己发起发版）。
 * aven 11-26：所有发版路径都等收口；跳过只能明说「不等了」（私信「发 X 不等了」/ 命令行 --no-wait）；等满时限也不默默照发——停下私信 aven，说清在等什么。
 *   · 绿（当轮用例都过了；环境原因没验到的记下来、发版回复里点名）→ 发；
 *   · 在修（跑两次还红、已带证据退回修复）/ 修不好（退回 2 轮还红或退不出去，已私信）→ 不发，整批等；记下这次发版要求（pending-ship），
 *     修好、自测绿了 worker 私信「可以发了」、他再说才发（aven 12-01 起不接着发；同一次要求只说一次，lib/lark-wave-store）；
 *   · 跑不起来（找不到提交 / 用例账读不到）、等满时限还在跑 → 不发，说清原因 / 在跑哪几个；
 *   · 说了「不等了」→ 发；这一轮之后自测没过的 bug 留「待处理」、不标待推版（lib/lark-wave holdSkippedBugs）。
 * 红了怎么处理在 lib/lark-wave-red（aven 11-27 删了开模型分三类、自动改用例：环境问题记没验到，其余按没过退回修复）。
 * 18:45（11-26 PR-02374 cli-ship-test-1795704310875）复盘：那次是 aven 在 PTC 会话里说了「不等了，直接发」、会话带 --no-wait 发的，走的是明说跳过；
 * 当时代码另有三处会不等就发——试运行（没配 bugGate 时默认 shadow）不等、等满 40 分钟照发、当场跑也没结果照发，这里都改成不发。
 */

import { FINAL_STATUSES, WAVE_ENVS, WAVE_PLAN_VERSION, holdSkippedBugs, runWave, targetNote, waveTargetOf } from './lark-wave.mjs'
import { BUILD_ROW, buildErrorLine } from './lark-wave-build.mjs'
import { PENDING_SHIP_TTL_MS, clearPendingShip, noteSkipped, pendingOriginOf, readPendingShip, readWave, writePendingShip } from './lark-wave-store.mjs'
import { judgeShipSelftest } from './lark-ship-selftest-check.mjs'
import { ensureShipSelfTest } from './lark-selftest-record.mjs'
import { enforceOf } from './lark-check-policy.mjs'
import { demotedChecks } from './lark-check-ledger.mjs'
import { postShipVerifyOf } from './lark-retest-scope.mjs'
import { noteShipReady, shipReadyText } from './lark-ship-ready.mjs'
import { P2C_SELFTEST_RESULT_LIB, consumerRoot, importShared, worktreesDir } from './lark-paths.mjs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

// 整轮结论怎么判、什么结论能说「可以发了」只有 PTC 那一份（共用清单 selftest-result；PTC references/ship.md 同一个函数）
const { canSayReadyToShip, roundVerdictOf } = await importShared(P2C_SELFTEST_RESULT_LIB)

// 发之前本地自测（check.mjs）在检查表里的 id（lib/lark-check-policy）
export const SHIP_CHECK_ID = 'ship-check'

// 需求 worktree（bot 和 PTC 会话共用 ~/github/<需求号>）；没有就用业务主仓
const shipCwdOf = (project) => (existsSync(join(worktreesDir, project)) ? join(worktreesDir, project) : consumerRoot)

// 「不等了 / 直接发」是发版固定命令的一部分（lark-ship 头注释；命令行 --no-wait 拼的也是这句），不是解读人话
const SKIP_WAIT_RE = /不等了|直接发/

export const skipAskedOf = (text) => SKIP_WAIT_RE.test(String(text || ''))
const short = (sha) => String(sha || '').slice(0, 8)
const names = (rows = []) => rows.map((row) => row.bugNo || row.spec).join('、')
// 交回会话的那几条：每条一行证据（红在哪一步、失败请求、报告目录、用例文件），会话照着当场改
const returnedLines = (rows = []) => rows.map((row) => `- ${row.bugNo ? `${row.bugNo}（${row.spec}）` : row.spec}：红在 ${(row.steps || []).length ? row.steps.join(' ｜ ') : row.step || '见报告'}${(row.requests || []).length ? `；失败请求 ${row.requests.slice(0, 3).join('；')}` : ''}；报告 ${row.outDir || '无'}；用例 ${row.specFile || '无'}`)

// 合进环境后构建不过、拦了（lib/lark-wave-build）：先说发不了、卡在哪，再说在怎么办
const buildBlockedOf = ({ state, env }) => {
  const errors = (state.buildBroken?.errors || []).map(buildErrorLine)
  const row = [...(state.fixing || []), ...(state.stuck || []), ...(state.returned || [])].find((item) => item.spec === BUILD_ROW) || {}
  const next = state.status === 'returned'
    ? `报错的文件是这次改的：${env} 上有人改了这里用到的东西。先改需求分支让它合进 ${env} 后也能构建（别把 ${env} 合进需求分支），改完再发`
    : state.status === 'stuck'
      ? '自动退回修了还是构建不过，先停下了，细节私信你了'
      : `已开修复单${row.taskId ? ` ${row.taskId} ` : ''}去改，改好重新合、重新构建，过了私信你可以发了（不接着发）`
  return `没发：合进 ${env} 最新代码后构建不过（Jenkins 也会挂）——${errors.join('；') || '报错没认出来'}。${next}`
}

// selftest 自己标成「不在这里跑」的（status = skipped / manual：只在部署后跑、只在别的环境跑、手动）：本来就留到部署后，不算没验到
const LATER_STATUSES = new Set(['skipped', 'manual'])
/**
 * 一轮（放行的）到底验到了多少。纯函数。结论用共用的 roundVerdictOf 判（和 selftest 汇总同一个函数，PTC v1.14 L1）：
 *   empty 一个验过的都没有、degraded 有整条没验到的（含红在后台接口上的）都不叫通过；green 才是「跑了的都过、没有没验到的」；
 *   none = 这批根本没有要验的用例；not-ours = 一条都没过、红的全在后台接口上。
 * 返回 { verdict, round, passed, later: [spec], missed: [{ spec, why }] }。按每条 spec 的结果数（results：含复用的），不看一轮的 status——
 * status = green 只表示「不拦」（环境原因没跑成的降级放行），不等于验过。
 */
export const waveCoverageOf = (state) => {
  const round = state?.round || state?.specs || []
  const results = state?.results || {}
  const passed = round.filter((spec) => results[spec] === 'passed')
  const rest = round.filter((spec) => results[spec] !== 'passed')
  const later = rest.filter((spec) => LATER_STATUSES.has(state?.notPassed?.[spec]?.status))
  const whyOf = (spec) => (state?.notVerified || []).find((row) => row.spec === spec)?.reason || state?.notPassed?.[spec]?.why || ((state?.degradedSpecs || []).includes(spec) ? '没跑起来' : '原因没记')
  // 红在后台接口上、不是前端代码的问题（lib/lark-wave-red notOurs，aven 11-28）：不拦，不算「一条都没验到」（dev / test 发出去只核部署、不补验）；全是这种 → not-ours
  const notOursRows = (state?.notVerified || []).filter((row) => row.notOurs)
  const notOurs = rest.filter((spec) => !later.includes(spec) && notOursRows.some((row) => row.spec === spec)).map((spec) => ({ spec, why: whyOf(spec) }))
  const missed = rest.filter((spec) => !later.includes(spec) && !notOurs.some((row) => row.spec === spec)).map((spec) => ({ spec, why: whyOf(spec) }))
  const verdict = roundVerdictOf({ total: round.length, passed: passed.length, notCovered: missed.length, notOurs: notOurs.length })
  return { verdict, round, passed, later, missed, notOurs }
}
/**
 * 「可以发了」的口径（aven 12-01 起 bot 自动发版全关，这里不再定「能不能自己发」，只定够不够格私信他说可以发了）：
 *   · 这一轮得是 green（在修 / 修不好 / 交回去 / 构建不过都不是）；
 *   · 人要的（principal / session：当次说了「发」）到这里就够了（ok），没验全的在回复里照实说；
 *   · bot 发起的：ok 一律 false（aven 12-01 bot 不自动发版，代码层关死、不看任何配置）；
 *     qualityOk = 够格私信「可以发了」：整轮有用例因设施原因没跑成（state.degraded）不够；结论够不够只问共用的 canSayReadyToShip
 *    （PTC ship.md 同一个函数，取两边更严的：没验全 / 红在后台接口上 / 一条都没验到都不说可以发，照实说哪几条没验到）。
 * 返回 { ok, qualityOk, verdict, reason }。纯函数。
 */
export const shipEligibility = ({ state, env = state?.env, origin = 'bot' }) => {
  if (state?.status !== 'green') return { ok: false, qualityOk: false, verdict: null, reason: `发版前自测是 ${state?.status || '没结果'}` }
  const verdict = waveCoverageOf(state).verdict
  if (origin !== 'bot') return { ok: true, qualityOk: true, verdict, reason: null }
  const ready = canSayReadyToShip({ verdict, env })
  const qualityOk = !state.degraded && ready
  const reason = state.degraded ? `整轮有用例没跑成（${state.degradedReason || '设施原因'}）` : !ready ? `发版前自测验到的程度是 ${verdict}，不够说可以发 ${env}` : null
  // bot 自己发起的发版（收口绿了、构建修好、被拦下修好）一律不发（aven 12-01）：只给 qualityOk 决定要不要私信「可以发了」
  return { ok: false, qualityOk, verdict, reason: reason || 'bot 不自动发版（aven 12-01），要你当次说「发」' }
}

/** 红在后台接口上的那几条（给回复 / 私信用的一段）；没有返回空串。env：发出去之后补不补验按环境说（lib/lark-retest-scope postShipVerifyOf）。纯函数。 */
export const notOursLine = (notOurs = [], env = null) => (notOurs.length ? `${notOurs.length} 个红在后台接口上、不是前端代码的问题，不拦、${postShipVerifyOf(env)}（${notOurs.slice(0, 4).map((row) => `${row.spec}：${String(row.why).slice(0, 80)}`).join('；')}${notOurs.length > 4 ? ` 等` : ''}）` : '')
const missedList = (missed) => missed.slice(0, 6).map((row) => `${row.spec}（${String(row.why).slice(0, 80)}）`).join('；') + (missed.length > 6 ? ` 等 ${missed.length} 个` : '')

/** 一轮的结论 → 发版回复里的一句（放行的：通过 / 没验全 / 一条都没验到 / 没有可跑的，各说各的）或不发的原因（其余）。纯函数。 */
export const waveVerdictOf = ({ state, env, where = '' }) => {
  if (state.buildBroken?.blocking && ['fixing', 'stuck', 'returned'].includes(state.status)) {
    return { ok: false, held: state.status !== 'returned', blocked: buildBlockedOf({ state, env }) }
  }
  const reusedCount = Object.keys(state.reused || {}).length
  const forced = state.conflictFiles ? (state.forced?.length ? `，冲突文件关联的 ${state.forced.length} 个在这个提交上真跑` : '，冲突文件没有关联的当轮用例，解法本身没验到') : ''
  if (state.status === 'green') {
    const cover = waveCoverageOf(state)
    const tail = `${cover.later.length ? `；${cover.later.length} 个本来就留到部署后（${cover.later.join('、')}）` : ''}${cover.notOurs.length ? `；${notOursLine(cover.notOurs, env)}` : ''}${where ? `；${where}` : ''}`
    // 一条都没跑（没有未发的 bug 检查、没有新写的用例）不叫通过（aven 11-27 晚：近 15 轮里 9 轮是空跑，回复却写「自测通过」）
    if (cover.verdict === 'none') return { ok: true, empty: true, line: `发版闸没有可跑的自测（这批没有未发的 bug 检查，上次发 ${env} 之后也没有新写的用例）：这次改动发之前验没验，以改的人自己的自测为准${where ? `；${where}` : ''}` }
    // 有用例、一个都没验到（全是环境原因没跑成 / 全留到部署后）也不叫通过（v1.14：11-25 起 26 个放行的结论里 12 次空跑、4 次带着没验到写成绿）
    if (cover.verdict === 'not-ours') return { ok: true, line: `发版前自测的用例都红在后台接口上（${notOursLine(cover.notOurs, env)}${forced}${where ? `；${where}` : ''}）` }
    if (cover.verdict === 'empty') return { ok: true, empty: true, line: `发版前自测一条都没验到（当轮 ${cover.round.length} 个用例${cover.missed.length ? `，没跑成：${missedList(cover.missed)}` : ''}${forced}${tail}）：不拦，但这次改动发之前没验过` }
    if (cover.verdict === 'degraded') return { ok: true, degraded: true, line: `发版前自测没验全（当轮 ${cover.round.length} 个用例：验过 ${cover.passed.length} 个${reusedCount ? `、其中 ${reusedCount} 个是之前验过没再跑` : ''}${cover.missed.length ? `，${cover.missed.length} 个没验到——${missedList(cover.missed)}` : ''}${forced}${tail}）` }
    return {
      ok: true,
      line: `发版前自测通过（当轮 ${cover.round.length} 个用例，跑了 ${(state.specs || []).length} 个${reusedCount ? `，${reusedCount} 个已验过没再跑` : ''}${forced}${tail}）`,
    }
  }
  if (state.status === 'fixing') return { ok: false, held: true, blocked: `发版前自测没过（跑了两次都红）：${names(state.fixing)}，已退回修复（${(state.fixing || []).map((row) => row.taskId).filter(Boolean).join('、') || '任务'}），整批在等` }
  if (state.status === 'returned') return { ok: false, held: false, blocked: [`发版前自测没过（本地连 ${env} 跑了两次都红），交回来改：`, ...returnedLines(state.returned), '先分清是代码的问题还是用例写得不对：代码的问题改代码；用例过期了改用例，别把断言改松。改完再发一次，只重跑红的这几个'].join('\n') }
  if (state.status === 'stuck') return { ok: false, held: true, blocked: `发版前自测有修不好的：${names(state.stuck)}（退回修了 ${Math.max(...(state.stuck || []).map((row) => row.rounds || 0), 0)} 轮还红，细节私信你了），整批在等` }
  return { ok: false, held: false, blocked: `发版前自测没过：${(state.failed || []).join('、')}（${state.detail}）` }
}

/**
 * 发 dev / test / pre 时：在要发的那个提交（headSha）合进最新 origin/<环境> 的结果上等收口——后台跑过 / 在跑就用它的结果，没跑过就当场跑。
 * 合并有冲突、解完提交还没推的时候（lark-ship）再调一次：target 给解完的那个提交，forceFiles 给解冲突的文件。
 * returnReds：PTC 会话发的（命令行）——没过的带证据交回会话改，不开 bot 任务；上一轮是交回去的（returned），再发时在同一个提交上重跑一次（可能只改了用例文件）。
 * origin：谁要发的（lib/lark-ship shipOriginOf）。bot 发起的放行前再过一次够格口径（shipEligibility；12-01 起 bot 不再自己发起发版，留着兜旧登记）；
 *   被拦下记待发时记上来源，修好了按来源私信「可以发了」（continuePendingShip，不再接着发）。
 * 返回 { ok, waitedMs, lines, blocked?, held? }：held = 记下了这次发版要求，修好、自测绿了 worker 私信「可以发了」（不接着发，aven 12-01）。
 * deps：{ readWave?, runWave?, targetOf?, sleep?, now?, maxWaitMs?, log?, isAlive?, notify(text, { kind, key })?, holdBugs?, dir? }（runWave 的 deps 也从这里透传）。
 */
export const waitForWave = async ({ project, env, headSha, branch = null, text = '', target: given = null, forceFiles = null, returnReds = false, origin = 'principal', localConfig = {}, deps = {} }) => {
  if (!WAVE_ENVS.includes(env)) return { ok: true, waitedMs: 0, lines: [] }
  // 分支名里认不出需求号：用例按需求号存，没有可跑的。明说，不默默放过
  if (!project) return { ok: true, waitedMs: 0, lines: ['没认出需求号（分支名里没有 PR- / TR-），没有这个需求的用例，没做发版前自测'] }
  if (!headSha) return { ok: false, waitedMs: 0, lines: [], blocked: '没拿到要发的提交号，发版前自测没法做' }
  const dir = deps.dir
  const read = deps.readWave || ((args) => readWave({ ...args, ...(dir ? { dir } : {}) }))
  const alive = deps.isAlive || isAlive
  const now = deps.now || Date.now
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
  const started = now()
  const maxWaitMs = deps.maxWaitMs ?? 40 * 60_000
  const fresh = (state) => (state?.version === WAVE_PLAN_VERSION ? state : null)
  const side = { project, env, ...(dir ? { dir } : {}) }
  if (skipAskedOf(text)) {
    clearPendingShip(side)
    noteSkipped({ ...side, head: headSha })
    const state = fresh(read(given ? { project, env, commit: given.commit } : { project, env, head: headSha }))
    // 交回会话改、会话却说了不等直接发的：红的 bug 一样留待处理
    const held = [...FINAL_STATUSES, 'returned'].includes(state?.status) ? await holdSkippedBugs({ state, deps }) : []
    const seen = !state ? (given ? '解完冲突的提交没跑收口自测' : '这个提交还没跑完收口自测') : state.status === 'running' ? '收口自测还在跑' : `收口自测 ${state.status}`
    return { ok: true, skipped: true, waitedMs: 0, lines: [`（说了不等）${seen}${held.length ? `；${held.join('、')} 没验过，留「待处理」、不标待推版` : '；之后自测没过的 bug 留「待处理」'}`] }
  }
  const target = given || (deps.targetOf || waveTargetOf)({ project, env, head: headSha })
  const where = given ? `在解完冲突的提交 ${short(given.commit)} 上验` : targetNote({ env, target })
  const current = () => [fresh(read({ project, env, commit: target.commit }))].find((state) => state?.commit === target.commit) || null
  // 同一个需求提交、合的是更早的环境提交那轮（后台先跑的，环境分支之后又进了提交）还在跑：等它跑完，没变的 spec 按内容复用
  const sibling = () => {
    const state = fresh(read({ project, env, head: headSha }))
    return state && state.commit !== target.commit && state.status === 'running' && alive(state.pid) ? state : null
  }
  const hold = () => writePendingShip({ ...side, branch, headSha, at: new Date(now()).toISOString(), origin })
  let said = false
  let ranHere = false
  for (;;) {
    const state = current()
    // 交回会话改的那轮不当定论：再发时重跑一次（用例文件可能改了，没有新提交）
    if (state && state.status !== 'running' && !(state.status === 'returned' && !ranHere)) {
      // 拦不拦按检查表 + 账（'ship-selftest'，lib/lark-ship-selftest-check，11-29 复核 P2）
      const verdict = judgeShipSelftest({ verdict: waveVerdictOf({ state, env, where }), state, project, env, headSha, deps })
      // bot 自己发起的（12-01 起不该再有，兜旧登记）：shipEligibility 对 bot 一律 ok:false，不发、也不记待发。
      // 这不是检查（检查拦不拦只问检查表）：是「没有人当次说话、bot 能不能自己发」的口径，检查降级成只记也不改它
      const auto = verdict.ok && origin === 'bot' ? shipEligibility({ state, env, origin }) : null
      if (auto && !auto.ok) return { ok: false, waitedMs: now() - started, lines: [], blocked: `bot 不自动发版（aven 12-01）：${auto.reason}` }
      if (verdict.ok) {
        // 发之前本地自测（aven 12-01，11-27 那版：没过就接着修、流程不往下走）：要发的提交里没有自测记录的当场补跑 check.mjs，没过不发。
        // 拦不拦只问检查表（lib/lark-check-policy 'ship-check'，basis decision）；拦错降级了只记、在回复里说没拦
        const ensure = deps.ensureSelfTest || (process.env.NODE_TEST_CONTEXT ? null : ensureShipSelfTest)
        const self = ensure ? await ensure({ project, env, cwd: shipCwdOf(project), headSha, onto: target.onto || `origin/${env}` }) : null
        const selfBlocks = self && !self.ok && enforceOf(SHIP_CHECK_ID, { demoted: (deps.demotedChecks || demotedChecks)() }) === 'block'
        if (selfBlocks) return { ok: false, waitedMs: now() - started, lines: [], blocked: self.blocked }
        const selfLine = self && !self.ok ? `${String(self.blocked).split('\n')[0]}——没拦（检查表 ${SHIP_CHECK_ID} 近期拦错过，先只记）` : self?.line
        clearPendingShip(side)
        return { ok: true, waitedMs: now() - started, lines: [verdict.line, selfLine].filter(Boolean) }
      }
      if (verdict.held && branch) hold()
      return { ok: false, waitedMs: now() - started, lines: [], blocked: verdict.blocked, held: Boolean(verdict.held && branch) }
    }
    const waiting = state?.status === 'running' && alive(state.pid) ? state : sibling()
    if (!waiting) {
      // 没人在跑这份代码：当场跑。跑过一次还是没结果（找不到提交 / 用例账读不到）不发，说清楚
      if (ranHere) return { ok: false, waitedMs: now() - started, lines: [], blocked: '发版前自测没跑起来（找不到这个提交或用例账读不到），没法确认这轮改的东西对不对' }
      ranHere = true
      await (deps.runWave || runWave)({ project, env, commit: headSha, branch, target, forceFiles, returnReds, localConfig, deps })
      continue
    }
    // 别处（worker 后台）正在跑：等它。等满时限不默默照发：停下私信 aven，说清在等什么
    if (now() - started > maxWaitMs) {
      const minutes = Math.round(maxWaitMs / 60_000)
      const what = (waiting.specs || []).slice(0, 6).join('、')
      await deps.notify?.(`${project} 发 ${env} 等了 ${minutes} 分钟，发版前自测还没跑完，先没发：在跑 ${short(waiting.commit)} 上的 ${(waiting.specs || []).length} 个用例（${what || '列表没记'}），${waiting.startedAt ? `${waiting.startedAt.slice(11, 16)}（UTC）开始` : ''}。跑完绿了要发再说一次「发 ${env}」；不等了回「发 ${env} 不等了」。`, { kind: 'wave_wait', key: `wave-wait-${project}-${env}-${short(target.commit)}`, ask: { question: 'ship_go', params: { project, env, commit: target.commit, topic: 'wait' } } })
      return { ok: false, waitedMs: now() - started, lines: [], blocked: `等了 ${minutes} 分钟发版前自测还在跑（${(waiting.specs || []).length} 个用例），先没发，已私信你` }
    }
    if (!said) {
      deps.log?.('这个提交的收口自测正在跑，跑完就发')
      said = true
    }
    await sleep(30_000)
  }
}

const isAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 发版前自测结果的一句（「可以发了」/ 没验全那条私信里那行；照实说，aven 11-27：一条都没跑不叫通过）。纯函数。 */
export const shipCheckedOf = (state) => {
  const cover = waveCoverageOf(state)
  if (cover.verdict === 'none') return '这次没有可跑的发版前自测（没有要验的用例），发之前验没验以改的人自己的自测为准'
  if (cover.verdict === 'empty') return `发版前自测一条都没验到（${cover.round.length} 个用例都没跑成）`
  if (cover.verdict === 'not-ours') return `发版前自测${notOursLine(cover.notOurs, state?.env)}`
  if (cover.verdict === 'degraded') return `发版前自测验过 ${cover.passed.length} 个${cover.missed.length ? `、${cover.missed.length} 个没验到（${cover.missed.map((row) => row.spec).slice(0, 4).join('、')}；${postShipVerifyOf(state?.env)}）` : ''}${cover.notOurs.length ? `；${notOursLine(cover.notOurs, state?.env)}` : ''}`
  return `发版前自测过了（${cover.round.length} 个用例）`
}

// 这次能发的是什么：构建不过弄坏了环境、修好了 / 人要的被自测拦下、改好了 / 其余（bot 记的）修好了
const heldWhatOf = (pending, env) => (pending.why === 'build-broken-in-env'
  ? `之前合进 ${env} 构建不过的代码修好了（${env} 现在还是坏的，发了才修回来）`
  : ['principal', 'session'].includes(pendingOriginOf(pending)) ? `上次要发 ${env}、被发版前自测拦下的那次改好了` : '修好了')

/**
 * 在等修好再发的那次发版（aven 11-26「修不好时整批等」；构建不过弄坏的环境，lib/lark-wave-build）：worker 跑完一轮、这个需求分支提交自测绿了——
 * aven 12-01 起不接着发（原来 dev / test 记进发版登记簿由执行器发：held 续发、构建修好重发），一律只私信（结论够格说「可以发了」，不够格照实说没验全），他说「发 <环境> <需求号>」才发
 *（lib/lark-ship-ready，和原来 pre 修好后私信那条同一条路）。同一次要求只说一次（读了就清）。
 * deps：{ notify(text, { kind, key }), config, now?, dir?, listSent?, recall? }。返回 null（没在等的）或 { status: 'expired' | 'notified' }。
 */
export const continuePendingShip = async ({ state, deps }) => {
  if (state?.status !== 'green' || !state.project || !state.env) return null
  const side = { project: state.project, env: state.env, ...(deps.dir ? { dir: deps.dir } : {}) }
  const pending = readPendingShip(side)
  if (!pending?.branch) return null
  clearPendingShip(side)
  if ((deps.now || Date.now)() - Date.parse(pending.at || 0) > PENDING_SHIP_TTL_MS) return { status: 'expired' }
  const head = state.head || state.commit
  // 他要发过、被拦下的那次：修好绿了一定回他一句；结论够格（共用 canSayReadyToShip）才说可以发，不够格的照实说没验全、哪几条没验到
  const ready = canSayReadyToShip({ verdict: waveCoverageOf(state).verdict, env: state.env })
  const text = shipReadyText({ project: state.project, env: state.env, branch: pending.branch, head, what: heldWhatOf(pending, state.env), checked: shipCheckedOf(state), ready })
  await noteShipReady({ project: state.project, env: state.env, head, text, deps })
  return { status: 'notified' }
}
