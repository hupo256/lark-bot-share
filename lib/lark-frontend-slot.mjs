/**
 * 前台构建槽位（aven 11-28「频繁发 dev，jenkins 那边会拒，这个问题能解决，就直接给你授权」）。纯函数 + 一个等待循环，git / 读群走 deps。
 *
 * 为什么：dev / test、web / web-next 四条前台流水线共用 cdn-static，并发推会把 Wait for CDN Assets 拖过约 15 分钟而失败
 *（~/.ai-rules/rules/acme-local.md「发 / 部署 dev / test / pre」）。11-14 ~ 11-28 建置通知 526 张卡（主会话 11-28 统计）：
 * 失败几乎全在前台；按构建时长往前推重叠，同时还有 0 个别的前台构建在跑 → 失败 12%（48 次），1 个 → 10%（86 次），
 * 2 个及以上 → 37%（97 次），51 次失败里 36 次在「2 个及以上」。同一条流水线连续合并不是原因（Jenkins 一条流水线一次只跑一个，排着的并进下一次）。
 * 所以：发 dev 带 web / web-next 时，在跑的前台构建 ≥ 2 个就等，≤ 1 个就合；最多等 45 分钟，到点照常合、结果里说一句。
 *
 * 「在跑的前台构建」按流水线数（env × 应用），不按合并提交数：最近 60 分钟内合进 origin/dev 或 origin/test、改到 apps/web/ 或 apps/web-next/ 的
 * 合并提交（任何人合的都算；first-parent 的合并提交和第一个父提交比改了哪些应用），建置通知里还没出现包含它的那条流水线的卡，这条流水线就算在跑。
 * 一条流水线上排着几个合并也只算一个：Jenkins 把排着的并进下一次构建，同时推 cdn-static 的是流水线，不是合并提交
 *（证据里的「同时还有 N 个别的前台构建」也是按卡 = 按构建数的）。
 * 「出了卡」：同流水线（项目名 + 分支）的卡 commits 里有这个合并的短 sha 前缀；或者有卡含这条流水线上更晚的一个合并（环境分支只往前走，
 * 后一次的构建一定带着前一次）；或者一张「新增提交」为空的卡（多是人在 Jenkins 手动重跑），比这个合并晚了一个最快构建时长以上。
 * 出了卡的、合进超过 60 分钟的都不算在跑。
 *
 * 占位（11-29）：原来只「看」不「占」——worker 的发 dev、PTC 会话的命令行（另一个进程）各自每分钟数一次在跑的，
 * 几个同时等的都看到 ≤ 1 个、一起合，前台构建一下子 3 个以上。现在看到能合的那一刻要先占一个位（createSlotLease：跨进程，
 * 独占锁里「在跑的 + 别人已经占了还没合进去的」≤ 1 才给），合完（合并提交进了 origin、下一个数的人看得到）再放，放的时候多留 2 分钟防漏数；
 * 占位的进程没了 / 占了 2 小时还没放的算过期。
 * 「自己发的还在等部署」也只有一个口径（ownDeploysInFlight）：部署等待登记里 waiting（等卡）的，
 * 按环境，可再按分支（自动发 dev 的频率护栏）、按应用（bug 自动发 test 的成批）筛。
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { cardAtMs, projectForLabel } from './lark-build-notice.mjs'
import { minBuildMsOf } from './lark-deploy-wait.mjs'
import { pidAlive, withFileLock, writeJsonAtomic } from './lark-fs.mjs'
import { larkFrontSlotDir } from './lark-paths.mjs'

export const FRONT_APPS = Object.freeze(['web', 'web-next'])
// 共用 cdn-static 的环境：两边的合并都算在跑
export const FRONT_ENVS = Object.freeze(['dev', 'test'])
// 只管发 dev（test / pre 行为不变）
export const SLOT_SHIP_ENVS = Object.freeze(['dev'])
export const SLOT_WINDOW_MS = 60 * 60_000
// 在跑的前台构建数 ≤ 这个数就合
export const SLOT_MAX_RUNNING = 1
export const SLOT_POLL_MS = 60_000
export const SLOT_MAX_WAIT_MS = 45 * 60_000
// 占了位还没放的最多算多久（等自测、解冲突都在占位之后，最长一两个小时）；放的时候多留一会儿，等合并提交被下一个数的人看到
export const SLOT_LEASE_TTL_MS = 2 * 3600_000
export const SLOT_LEASE_LINGER_MS = 2 * 60_000
const CARD_MINUTE_MS = 60_000

const APP_RE = /^apps\/(web|web-next)\//
const short = (sha) => String(sha || '').slice(0, 7)
const msOf = (at) => (typeof at === 'number' ? at : Date.parse(at || ''))

/** 这次的 Labels 里的前台应用。纯函数。 */
export const frontAppsOf = (labels = []) => FRONT_APPS.filter((app) => (labels || []).includes(app))

/** 这次发版要不要等槽位：dev，且 Labels 含 web / web-next。纯函数。 */
export const needsFrontSlot = ({ env, labels }) => SLOT_SHIP_ENVS.includes(env) && frontAppsOf(labels).length > 0

/** 一个合并提交改到的文件 → 前台应用（apps/web/ → web，apps/web-next/ → web-next）。纯函数。 */
export const frontAppsOfFiles = (files = []) => FRONT_APPS.filter((app) => (files || []).some((file) => APP_RE.exec(String(file))?.[1] === app))

const covers = (card, sha) => (card.commits || []).some((commit) => commit.sha && (commit.sha.startsWith(short(sha)) || String(sha).startsWith(commit.sha)))

/**
 * 在跑的前台构建（纯函数）。merges：[{ sha, env, at（毫秒或 ISO）, files }]（files 是和第一个父提交比改到的文件）；notices：建置通知卡（已解析）。
 * 返回 [{ env, app, project, shas, since }]，一条流水线一项（shas 是还没出卡的合并，since 是最早那个的合进时刻 ISO）。
 */
export const runningFrontBuilds = ({ merges = [], notices = [], now, windowMs = SLOT_WINDOW_MS }) => {
  const out = []
  for (const env of FRONT_ENVS) {
    for (const app of FRONT_APPS) {
      const project = projectForLabel(app)
      const line = merges
        .filter((merge) => merge?.env === env && frontAppsOfFiles(merge.files).includes(app) && Number.isFinite(msOf(merge.at)))
        .sort((a, b) => msOf(a.at) - msOf(b.at))
      if (!line.length) continue
      const cards = (notices || []).filter((card) => card && card.project === project && card.branch === env)
      const emptyAt = cards.filter((card) => !(card.commits || []).length).map((card) => cardAtMs(card.at)).filter((ms) => ms != null)
      // 最晚一个出了卡的合并：它和它之前的都出了
      let coveredUpTo = -1
      line.forEach((merge, index) => {
        const direct = cards.some((card) => covers(card, merge.sha))
        const rerun = emptyAt.some((ms) => ms + CARD_MINUTE_MS - msOf(merge.at) >= minBuildMsOf(app))
        if (direct || rerun) coveredUpTo = index
      })
      const pending = line.slice(coveredUpTo + 1).filter((merge) => now - msOf(merge.at) <= windowMs)
      if (pending.length) out.push({ env, app, project, shas: pending.map((merge) => short(merge.sha)), since: new Date(msOf(pending[0].at)).toISOString() })
    }
  }
  return out
}

/** 一条在跑的构建 → 「dev exchange-web-next（abc1234 起 12 分钟）」。纯函数。 */
export const describeBuild = (build, now) => `${build.env} ${build.project}（${build.shas.join('、')}${Number.isFinite(now) ? `，${Math.max(0, Math.round((now - Date.parse(build.since)) / 60_000))} 分钟前合进` : ''}）`

/**
 * 等槽位（发 dev 的流程里，算出 Labels 之后、建 / 合 MR 之前）。deps：
 *   count() → { builds } 或 { error }（git fetch 失败 / 读不到建置通知）；superseded() → 接替它的那次发版的 id 或 null；
 *   reserve({ running, maxRunning, force }) → { granted, others }（createSlotLease 的 tryReserve 绑好 holder；不给就只看不占，单测 / 老调用方）；
 *   sleep(ms)、now()、log(line)。
 * 返回 { running, reserved, others, builds, waitedMs, gaveUp, supersededBy, unknown }：
 *   running = 合进时在跑的前台构建数（读不到就是 null，unknown 写原因，照常合——看不见不等于在跑，不白等 45 分钟）；others = 别人占了还没合进去的；
 *   reserved = 占了位（合完要 release）；gaveUp = 等满 45 分钟还满，照常合；supersededBy = 等的时候同一需求来了新的发版请求，这次让给它。
 */
export const waitFrontSlot = async ({ deps, maxWaitMs = SLOT_MAX_WAIT_MS, pollMs = SLOT_POLL_MS, maxRunning = SLOT_MAX_RUNNING }) => {
  const now = deps.now || Date.now
  const started = now()
  const reserve = (args) => (deps.reserve ? deps.reserve(args) : { granted: args.force || args.running <= args.maxRunning, others: 0 })
  let said = false
  for (;;) {
    const seen = await Promise.resolve(deps.count()).catch((error) => ({ error: String(error?.message || error) }))
    const waitedMs = now() - started
    if (seen?.error || !Array.isArray(seen?.builds)) {
      const held = reserve({ running: 0, maxRunning, force: true })
      return { running: null, reserved: Boolean(deps.reserve && held.granted), others: held.others || 0, builds: [], waitedMs, gaveUp: false, supersededBy: null, unknown: String(seen?.error || '没读到').slice(0, 160) }
    }
    const running = seen.builds.length
    const held = reserve({ running, maxRunning, force: false })
    if (held.granted) return { running, reserved: Boolean(deps.reserve), others: held.others || 0, builds: seen.builds, waitedMs, gaveUp: false, supersededBy: null, unknown: null }
    if (waitedMs >= maxWaitMs) {
      const forced = reserve({ running, maxRunning, force: true })
      return { running, reserved: Boolean(deps.reserve && forced.granted), others: forced.others || 0, builds: seen.builds, waitedMs, gaveUp: true, supersededBy: null, unknown: null }
    }
    const by = await Promise.resolve(deps.superseded?.()).catch(() => null)
    if (by) return { running, reserved: false, others: held.others || 0, builds: seen.builds, waitedMs, gaveUp: false, supersededBy: by, unknown: null }
    const queued = held.others ? `，另有 ${held.others} 次发版占了位正要合` : ''
    deps.log?.(`前台构建有 ${running} 个在跑（${seen.builds.map((build) => describeBuild(build, now())).join('；')}）${queued}，${said ? '接着等' : '先等它们空出来再合'}（已等 ${Math.round(waitedMs / 60_000)} 分钟，最多 ${Math.round(maxWaitMs / 60_000)} 分钟）`)
    said = true
    await deps.sleep(pollMs)
  }
}

/** 槽位结果 → 发版结果里的一句；不用说返回 null。纯函数。 */
export const slotNoteOf = (slot) => {
  if (!slot) return null
  const minutes = Math.round((slot.waitedMs || 0) / 60_000)
  if (slot.unknown) return `前台构建槽位没看成（${slot.unknown}），照常合了`
  const others = slot.others ? `（另有 ${slot.others} 次发版刚占位要合）` : ''
  if (slot.gaveUp) return `前台构建一直有 ${slot.running} 个在跑${others}，等了 ${minutes} 分钟照常合了`
  if (minutes >= 1) return `等前台构建空出来等了 ${minutes} 分钟，合进时还有 ${slot.running} 个在跑${others}`
  return `合进时在跑的前台构建 ${slot.running} 个${others}`
}

/** 登记里记的那份（供以后核对这条规则准不准）。纯函数。 */
export const slotRecordOf = (slot, now) => (slot
  ? { running: slot.running, others: slot.others || 0, waitedMs: slot.waitedMs, gaveUp: Boolean(slot.gaveUp), unknown: slot.unknown || null, builds: (slot.builds || []).map((build) => describeBuild(build, now)) }
  : null)

// ── 自己发的还在等部署（唯一口径）──────────────────────────────

// 部署卡还没出来的登记状态（lib/lark-deploy-watch：waiting 等卡）
export const DEPLOY_IN_FLIGHT_STATUSES = Object.freeze(['waiting'])
const appOf = (file) => /^apps\/([^/]+)\//.exec(String(file || ''))?.[1] || null

/**
 * 自己发的、这个环境上还在等部署的登记（纯函数）。branch：只看这条分支的（自动发 dev：上一次的卡还没出来就不发第二次）；
 * files：这次要带进环境的文件（bug 自动发 test：和要发的应用有交集才算撞上；读不到传 null）。哪边认不出应用（改了 apps/ 以外的、
 * 登记里没记 Labels）就按有交集算——宁可多攒一趟，不多排一次队。
 */
export const ownDeploysInFlight = ({ watches = [], env, branch = null, files }) => {
  const waiting = watches.filter((watch) => DEPLOY_IN_FLIGHT_STATUSES.includes(watch?.status) && watch.env === env && (!branch || watch.branch === branch))
  if (!waiting.length || files === undefined) return waiting
  const apps = Array.isArray(files) && files.length && files.every(appOf) ? new Set(files.map(appOf)) : null
  return waiting.filter((watch) => !apps || !(watch.labels || []).length || watch.labels.some((label) => apps.has(label)))
}

// ── 占位（跨进程）────────────────────────────────────────────

const safe = (value) => String(value).replace(/[^\w.-]+/g, '_')

/** 还作数的占位（不含 holder 自己）：放了的留到 until；没放的占位进程还在、没超过 2 小时。纯函数。 */
export const liveReservations = ({ rows = [], holder = null, now, isAlive = pidAlive, ttlMs = SLOT_LEASE_TTL_MS }) => rows.filter((row) => row?.holder && row.holder !== holder
  && (row.until ? now < Date.parse(row.until) : isAlive(row.pid) && now - Date.parse(row.at || 0) < ttlMs))

/**
 * 前台构建槽位的占位（worker、命令行共用一个目录 runtime/lark-frontend-slot/leases/）。
 * tryReserve({ holder, running, maxRunning, force })：独占锁里数「别人还作数的占位」，running + 它 ≤ maxRunning（或 force：等满时限 / 看不见照合）就占，返回 { granted, others }。
 * release(holder)：合完放，多留 SLOT_LEASE_LINGER_MS（合并提交要等下一个数的人 fetch 到）。
 * 「数 + 占」在 lib/lark-fs withFileLock 里（跨进程、几毫秒）；锁 5 秒拿不到照做（宁可偶尔多一个，也不卡住发版）。
 */
export const createSlotLease = ({ dir = join(larkFrontSlotDir, 'leases'), pid = process.pid, now = Date.now, isAlive = pidAlive } = {}) => {
  const fileOf = (holder) => join(dir, `${safe(holder)}.json`)
  const rows = () => (existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')).flatMap((name) => {
    try {
      return [JSON.parse(readFileSync(join(dir, name), 'utf8'))]
    } catch {
      return []
    }
  }) : [])
  const locked = (fn) => withFileLock(join(dir, 'leases'), fn, { waitMs: 5000, staleMs: 30_000 })
  const sweep = (all) => {
    const at = now()
    for (const row of all) if (row?.holder && !liveReservations({ rows: [row], now: at, isAlive })) rmSync(fileOf(row.holder), { force: true })
  }
  return {
    tryReserve: ({ holder, running = 0, maxRunning = SLOT_MAX_RUNNING, force = false }) => locked(() => {
      const all = rows()
      const others = liveReservations({ rows: all, holder, now: now(), isAlive }).length
      if (!force && running + others > maxRunning) return { granted: false, others }
      writeJsonAtomic(fileOf(holder), { holder, pid, at: new Date(now()).toISOString() }, { trailingNewline: true })
      sweep(all.filter((row) => row?.holder !== holder))
      return { granted: true, others }
    }),
    release: (holder, { lingerMs = SLOT_LEASE_LINGER_MS } = {}) => {
      if (!existsSync(fileOf(holder))) return
      writeJsonAtomic(fileOf(holder), { holder, pid, at: new Date(now()).toISOString(), until: new Date(now() + lingerMs).toISOString() }, { trailingNewline: true })
    },
    reservations: (holder = null) => liveReservations({ rows: rows(), holder, now: now(), isAlive }),
  }
}
