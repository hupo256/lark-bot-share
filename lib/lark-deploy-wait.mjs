/**
 * 等 Jenkins 部署的节奏与截止（纯函数，aven 11-26 提速「合进 → 部署完」）。
 *
 * 11-19 ~ 11-26 dev / test 38 次发版的数（建置通知卡 + 部署等待登记）：
 *   · bot 打的 Labels 和改到的 apps/ 目录一一对上，没有等过不相干的应用；web 和 web-next 两条流水线是并行的。
 *   · 一次构建本身：后台 4–7 分钟、web-next 15–22 分钟、web 23–29 分钟；9 次合进时同一条流水线正有别的构建在跑，
 *     Jenkins 一条流水线一次只跑一个，又排了 3–16 分钟。
 *   · 卡出来到 bot 发现：每分钟看一次群，平均晚半分钟上下（卡片时刻只到分钟，量出来 1–2 分钟）。
 *   · 11-25 PR-02736 合进 dev：前面还有一次构建在跑，这次的构建被并进下一次，卡在合进后 41 分钟才出，
 *     40 分钟的死线早 1 分钟报了「没等到、没复测」，那次复测整个丢了。
 * 于是：
 *   1. 截止从「这条流水线腾出来」算起：合进之后同一条流水线又出过不含这次合并的卡，说明合进时它正忙、这次的构建
 *      要等那张卡出来才开始，死线顺延到最晚那张卡之后（最多顺延到合进后 2 倍时限，免得一直等）。
 *   2. 快到点了看得勤一点：登记里每个 Label 都过了「最快也要这么久」（后台 2 分钟、web-next 12 分钟、web 20 分钟），
 *      就由每分钟一次改成每 15 秒一次，只看这几条（pre 那几步、站点换版的还按每分钟）；没到点照旧每分钟一次。
 */
import { cardAtMs, projectForLabel } from './lark-build-notice.mjs'

export const DEPLOY_WAIT_MS = 40 * 60_000
// 顺延上限：合进后最多等这么多倍的时限
const MAX_STRETCH = 2
// 卡片时刻只到分钟：卡的 at 是它那一分钟的开头，判「合进之后出的」按这一分钟的结尾比
const CARD_MINUTE_MS = 60_000

// 各流水线最快多久出卡（上面 7 天里最快的再打个折）；没列的（后台 admin / futures-admin / security-admin …）按 2 分钟
const MIN_BUILD_MS = Object.freeze({ web: 20 * 60_000, 'web-next': 12 * 60_000 })
const DEFAULT_MIN_BUILD_MS = 2 * 60_000
export const FAST_POLL_MS = 15_000
export const FULL_POLL_MS = 60_000

// 前台构建槽位（lib/lark-frontend-slot）认「新增提交为空的卡」时也用它
export const minBuildMsOf = (label) => MIN_BUILD_MS[label] ?? DEFAULT_MIN_BUILD_MS

/**
 * 这次部署等到什么时候算没等到（毫秒）。notices 是读到的建置通知卡（已解析），读不到传 null / []。
 * 合进之后、同环境同流水线、不含这次合并的卡 = 合进时那条流水线正忙：从那张卡（取最晚）出来算起再给一个时限。
 */
export const deployDeadlineMs = ({ watch, notices = [], pending = watch?.labels || [], waitMs = watch?.waitMs || DEPLOY_WAIT_MS }) => {
  const mergedAt = Date.parse(watch?.startedAt || '')
  if (!Number.isFinite(mergedAt)) return NaN
  const short = String(watch.mergeSha || '').slice(0, 7)
  const projects = new Set(pending.map(projectForLabel))
  const busyUntil = (notices || []).filter((card) =>
    card && projects.has(card.project) && card.branch === watch.env &&
    !card.commits?.some((commit) => short && (commit.sha.startsWith(short) || String(watch.mergeSha).startsWith(commit.sha))))
    .map((card) => cardAtMs(card.at))
    .filter((ms) => ms != null && ms + CARD_MINUTE_MS > mergedAt)
  const start = busyUntil.length ? Math.max(mergedAt, Math.max(...busyUntil) + CARD_MINUTE_MS) : mergedAt
  return Math.min(start + waitMs, mergedAt + MAX_STRETCH * waitMs)
}

/** 截止往后顺延了多少分钟（发「没等到」时说一句排了多久的队）；没顺延返回 0。 */
export const stretchedMinutes = ({ watch, deadline, waitMs = watch?.waitMs || DEPLOY_WAIT_MS }) =>
  Math.max(0, Math.round((deadline - Date.parse(watch?.startedAt || '') - waitMs) / 60_000))

/**
 * 这条登记该不该每 15 秒看一次：dev / test 还在等卡（没进站点换版那一步），而且每个 Label 都过了最快出卡的时间。
 * 后台最快 2 分钟，所以只改后台的合进 2 分钟后就开始勤看；带 web 的要 20 分钟后。
 */
export const isDeployWatchHot = ({ watch, now }) => {
  if (watch?.status !== 'waiting' || watch.env === 'pre' || watch.rolloutSince) return false
  const elapsed = now - Date.parse(watch.startedAt || '')
  const labels = watch.labels || []
  return labels.length > 0 && Number.isFinite(elapsed) && labels.every((label) => elapsed >= minBuildMsOf(label))
}

/**
 * 这一拍怎么跑：距上次整轮满 FULL_POLL_MS → 'full'（全部登记、照旧）；否则有勤看的登记 → 'hot'（只看那几条）；都没有 → null（不读群）。
 */
export const pollMode = ({ watches = [], now, lastFullAt = 0 }) => {
  if (now - lastFullAt >= FULL_POLL_MS - 1_000) return 'full'
  return watches.some((watch) => isDeployWatchHot({ watch, now })) ? 'hot' : null
}
