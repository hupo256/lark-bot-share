/**
 * 站点换上这次的构建没有（aven 11-19 PR-02779：OPS 12:41 回信、bot 立刻开 pre 复测，站点 12:45 才换成 8568d0d，
 * 复测看到的还是 fb35518，私信「pre 还没部署这次版本，没验证」，而同一时刻群里已按新版本报了「自测通过」）。
 *
 * 构建卡 / OPS 回信只说明流水线跑完、OPS 操作过，Pod 滚动、CDN 切换还要几分钟。复测前先看站点实际跑的版本：
 *   老站 apps/web：`<站点>/version` 的 `Version: <短 sha>`；新站 web-next：`<站点>/wn-version` 的 `Version: <短 sha>`，读不到再看首页 HTML 里的 `/wn/<短 sha>/`（解析共用 lark-env-version）。
 * 站点版本与构建卡的版本（pre / online 卡的 `PRE-<sha>-<时间>`，dev / test 卡「新增提交」第一条 = 构建时分支最新）对上才算换好；
 * 之后又有同项目的构建把站点更新得更新（站点版本是更晚那张卡的构建版本）也算。
 * 只看这两个站点：后台（admin / futures-admin / security-admin）没有版本页，不拦；读不到版本（页面打不开、没部署新站）也不拦——
 * 宁可照旧开测，不因读不到把复测卡死。不用 git：网关闭包里不跑同步子进程。
 */
import { WEB_NEXT_VERSION_PATH, parseLegacyVersion, parseWebNextCommit, parseWebNextVersionPage } from './lark-env-version.mjs'

export const ROLLOUT_WAIT_MS = 30 * 60_000

const SITE_KIND_BY_LABEL = Object.freeze({ web: 'legacy', 'web-next': 'webNext' })

/** 构建卡构建的是哪个提交：版本行 `PRE-<sha>-<时间>` 优先，否则「新增提交」第一条。 */
export const builtShaOfCard = (card) =>
  /-([0-9a-f]{7,40})-\d{8,14}$/i.exec(String(card?.version || ''))?.[1]?.toLowerCase() || card?.commits?.[0]?.sha?.toLowerCase() || null

const samePrefix = (a, b) => Boolean(a && b) && (a.startsWith(b) || b.startsWith(a))

/**
 * 还没换好的站点：[{ label, project, live, built }]，空数组 = 都换好了（或无从判断，不拦）。
 * cards：本次各 Label 的构建卡（matchDeployNotices 的 done）；deployed：{ legacy, webNext } 站点当前短 sha；
 * notices：同环境的全部卡（认「之后又有更新的构建」用，可不传）。
 */
export const pendingRollout = ({ cards = {}, deployed = {}, notices = [] }) => Object.entries(cards).flatMap(([label, card]) => {
  const kind = SITE_KIND_BY_LABEL[label]
  const live = kind ? String(deployed?.[kind] || '').toLowerCase() : ''
  const built = builtShaOfCard(card)
  if (!kind || !live || !built || samePrefix(live, built)) return []
  const newer = notices.some((notice) => notice?.project === card.project && notice?.ok !== false &&
    String(notice.at || '') > String(card.at || '') && samePrefix(live, builtShaOfCard(notice)))
  return newer ? [] : [{ label, project: card.project, live: live.slice(0, 8), built: built.slice(0, 8) }]
})

/**
 * 站点版本比这次构建还新也算换好（aven 11-24 PR-02374：合 test 后紧跟着推了一个构建修复，站点直接是更新的 af80a33，
 * 卡片上那次构建是 9e1bef95，原来只认「一样」，复测一直等到超时）。isAncestor(built, live) 异步，读不到按「不是」。
 */
export const dropRolledPast = async ({ pending = [], deployedFull = {}, isAncestor }) => {
  if (!pending.length || !isAncestor) return pending
  const kept = []
  for (const item of pending) {
    const live = Object.values(deployedFull).find((sha) => String(sha || '').toLowerCase().startsWith(item.live)) || item.live
    if (!(await isAncestor(item.built, live).catch(() => false))) kept.push(item)
  }
  return kept
}

/** 「还没换好」的人话：exchange-web 站点还是 fb35518（构建是 8568d0df）。 */
export const describePendingRollout = (pending) => pending
  .map((item) => `${item.project} 站点还是 ${item.live}（这次构建是 ${item.built}）`).join('；')

const defaultGet = async (url) => {
  try {
    const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (lark-bot rollout)' }, redirect: 'follow', signal: AbortSignal.timeout(10_000) })
    return response.ok ? await response.text() : ''
  } catch {
    return ''
  }
}

/** 站点当前跑的版本 { legacy, webNext }（读不到的为 null）。get 可注入（单测不发请求）。 */
export const readDeployedCommits = async ({ site, get = defaultGet }) => {
  if (!site) return { legacy: null, webNext: null }
  const base = String(site).replace(/\/+$/, '')
  const [versionPage, webNextVersionPage, homePage] = await Promise.all([get(`${base}/version`), get(`${base}${WEB_NEXT_VERSION_PATH}`), get(`${base}/zh-CN/login`)])
  return { legacy: parseLegacyVersion(versionPage) || null, webNext: parseWebNextVersionPage(webNextVersionPage) || parseWebNextCommit(homePage) || null }
}
