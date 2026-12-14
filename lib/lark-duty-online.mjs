/**
 * 线上值班单跟到上线（aven 12-04）：上线不代办（OL 上线申请 → OPS 合 online、部署），bot 只核「这次的修复上了线上没有」，上了私信他一句。
 * 哪些单：任务库里值班的（task.duty）、做完了、分支是值班修复分支（hotfix/online-<MMDD>-…，lib/lark-work-context）、还没核到上线的，21 天内。
 * 合进 online 了没有只看结构：origin/online 上有带这张单 `lark-task: <id>` trailer 的提交（cherry-pick / 合并都留着提交信息，lib/lark-worker-git commitMessage），
 * 或分支最新提交已经是 origin/online 的祖先。
 * 部署了没有：改的文件在老站 apps/web / 新站 apps/web-next 的，看线上站点版本（lib/lark-deploy-rollout readDeployedCommits）含不含那个提交；
 * 别的（后台、公共包）没有版本页，合进 online 就算，私信里说一句「部署没部署看 OPS」。站点版本读不到同样只算合进。
 * 一张单只私信一次（核到上线那次）；合进了、站点还没换的不私信，值班小结（lib/lark-duty-report）里列出来。
 * 网关侧：异步 git（lib/lark-git-committed runGit，不卡网关），没有要盯的单不 fetch。断点记在值班断点 runtime/lark-duty-state.json 的 online。
 */
import { writeJsonAtomic } from './lark-fs.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { runGit } from './lark-git-committed.mjs'
import { readDeployedCommits } from './lark-deploy-rollout.mjs'
import { consumerRoot, larkDutyStatePath } from './lark-paths.mjs'
import { readDutyState } from './lark-duty-watch.mjs'
import { maybeSendDutyReport } from './lark-duty-report.mjs'
import { isDone } from './lark-task-status.mjs'

export const DUTY_ONLINE_GIVEUP_MS = 21 * 86_400_000
const ONLINE_BRANCH_RE = /^hotfix\/online-\d{4}-/
const SITE_DIRS = Object.freeze([['apps/web-next/', 'webNext'], ['apps/web/', 'legacy']])

// 要盯的单。纯函数。
export const onlineCandidatesOf = ({ tasks = [], state = {}, now = Date.now() }) => tasks.filter((task) => task?.duty && isDone(task.status)
  && ONLINE_BRANCH_RE.test(String(task.branch || '')) && !state.online?.[task.id]?.liveAt
  && now - (Date.parse(task.updatedAt || task.createdAt || '') || 0) < DUTY_ONLINE_GIVEUP_MS)

// 改动文件 → 要看哪几个站点的版本（webNext / legacy）；都不在两个站里返回 []。纯函数。
export const siteKindsOf = (files = []) => [...new Set(files.map((file) => SITE_DIRS.find(([dir]) => String(file).startsWith(dir))?.[1]).filter(Boolean))]

const short = (sha) => String(sha || '').slice(0, 8)

/**
 * 一张单现在到哪了：{ stage: 'pending' | 'merged' | 'live', mergedSha?, files?, note? }。
 * git(args) → stdout / null（非零退出）；deployed：{ legacy, webNext } 站点短 sha（读不到为 null）。
 */
export const onlineStageOf = async ({ task, git, readDeployed }) => {
  const id = String(task.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let mergedSha = String((await git(['log', 'origin/online', '-1', '--format=%H', `--grep=^lark-task: ${id}$`])) || '').trim() || null
  if (!mergedSha) {
    const tip = String((await git(['rev-parse', '--verify', '-q', `${task.branch}^{commit}`])) || '').trim()
    if (tip && (await git(['merge-base', '--is-ancestor', tip, 'origin/online'])) !== null) mergedSha = tip
  }
  if (!mergedSha) return { stage: 'pending' }
  const files = String((await git(['show', '--name-only', '--format=', mergedSha])) || '').split('\n').map((line) => line.trim()).filter(Boolean)
  const kinds = siteKindsOf(files)
  if (!kinds.length) return { stage: 'live', mergedSha, files, note: '改的不在前台站点里（没有版本页），部署没部署看 OPS' }
  const deployed = await readDeployed()
  if (kinds.some((kind) => !deployed?.[kind])) return { stage: 'live', mergedSha, files, note: '线上站点版本读不到，部署没部署看 OPS' }
  for (const kind of kinds) {
    if ((await git(['merge-base', '--is-ancestor', mergedSha, deployed[kind]])) === null) return { stage: 'merged', mergedSha, files }
  }
  return { stage: 'live', mergedSha, files, note: `线上站点已是 ${kinds.map((kind) => short(deployed[kind])).join(' / ')}` }
}

// 核到上线那句（固定格式，原样发）。纯函数。
export const dutyOnlineText = ({ task, stage }) => [
  `线上值班修复上线了：「${String(task.summary || task.text || task.id).replace(/\s+/g, ' ').slice(0, 60)}」（${task.branch}，提交 ${short(stage.mergedSha)} 已在 online；${stage.note}）。`,
  '群里那条可以回一句已修复上线、麻烦再看下。',
].join('\n')

/**
 * 一轮：没有要盯的单什么都不做；有就 fetch 一次 origin/online，逐张核，上线了私信、记断点。返回核到上线的单 id。
 * deps：listTasks / git / readDeployed / send / readState / save（测试替身）。
 */
export const checkDutyOnline = async ({ config, store, now = Date.now(), statePath = larkDutyStatePath, deps = {} }) => {
  const readState = deps.readState || readDutyState
  const tasks = (deps.listTasks || (() => store?.list?.() || []))()
  const candidates = onlineCandidatesOf({ tasks, state: readState(statePath), now })
  if (!candidates.length) return []
  const git = deps.git || ((args) => runGit(consumerRoot, args))
  await git(['fetch', '-q', 'origin', 'online'])
  const readDeployed = deps.readDeployed || (() => readDeployedCommits({ site: config.envSites?.online || null }))
  const live = []
  for (const task of candidates) {
    const stage = await onlineStageOf({ task, git, readDeployed }).catch(() => ({ stage: 'pending' }))
    if (stage.stage === 'pending') continue
    const previous = readState(statePath).online?.[task.id] || {}
    const entry = { ...previous, mergedSha: stage.mergedSha, mergedAt: previous.mergedAt || new Date(now).toISOString() }
    if (stage.stage === 'live') {
      const sent = await (deps.send || sendPrincipalNote)({ config, store, taskId: task.id, kind: 'duty_online', text: dutyOnlineText({ task, stage }), idempotencyKey: `duty-online-${String(task.id).slice(-30)}` })
      if (!sent?.ok) continue
      entry.liveAt = new Date(now).toISOString()
      live.push(task.id)
    }
    const state = readState(statePath)
    ;(deps.save || writeJsonAtomic)(statePath, { ...state, online: { ...(state.online || {}), [task.id]: entry } })
  }
  return live
}

/**
 * 网关定时器：没配值班（config.duty）不开；10 分钟一轮，先核上线、再看要不要发值班小结（lib/lark-duty-report）。
 * 同一时刻只跑一轮；出错只记日志。
 */
export const DUTY_FOLLOW_MS = 10 * 60_000
export const startDutyFollow = ({ config, store, intervalMs = DUTY_FOLLOW_MS, deps = {} }) => {
  if (!config?.duty?.chatId) return { stop: () => {}, tick: async () => {} }
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      await (deps.checkOnline || checkDutyOnline)({ config, store })
      await (deps.report || maybeSendDutyReport)({ config, store })
    } catch (error) {
      console.warn(`[lark-gateway] 前端值班跟进失败：${String(error?.message || error).slice(0, 200)}`)
    } finally {
      running = false
    }
  }
  const timer = setInterval(tick, intervalMs)
  timer.unref?.()
  // 起来一分钟后先跑一轮（重启后不用等满 10 分钟）。
  const first = setTimeout(tick, Math.min(60_000, intervalMs))
  first.unref?.()
  return { stop: () => { clearInterval(timer); clearTimeout(first) }, tick }
}
