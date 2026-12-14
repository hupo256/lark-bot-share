/**
 * 提醒过了的在等单（follow=remind，lib/lark-session-wait followOf）由 bot 到点自己去验一次（aven 12-08 PR-02875，
 * docs/plan/plan-backend-wait-style-2026-12-08.md）：问题在别人那，发出那条 @ 他的就是提醒，前端的活做完了——不催人，
 * 只把我们自己那部分（在环境上验一下功能）收尾。验完 / 说一句就收，不再来。
 *
 *   · 环境接口报错（env_down）：上班时段每 30 分钟探一次环境（只看 HTTP，lib/lark-archive-retest-run realProbe，不跑用例）；
 *     通了就当后端说了好，走现成的 resumeEnvDown 重跑没跑成的那一步（跑通了那张单交付时在原话题说「上面的问题已解决[赞]」，
 *     还不行在同一话题再说一句——那条 again 只记一笔、不再盯，lib/lark-env-down-post）。
 *   · 等后端部署 / 联调卡在后端（backend_deploy / api_blocker）：到点开一张实测单（verification，只读）挂在那条问下面——
 *     去环境上看当初要的到没到，到了顺手验我们的功能、在原话题回一句验过了什么；还没到说一句看到什么、差什么，就结束。
 *     到点 = 后端说的时间（入口读出的 eta，「明天」= 下一个工作日 10:30）；后端说「好了」（done）就是现在；都没有 = 问出去后的下一个工作日 10:30。
 * 时间都落在上班时段（下班到点的挪到下一次上班，同 lib/lark-work-hours）。在等单交出去 / 重跑后就结掉（superseded），之后范围里的话照常由入口读。
 * 3 个工作日都没验成 / 没人接的由 lib/lark-parked-reminder settleSessionWait 静默结掉（不私信），日报列一行（lib/lark-daily-report）。
 */

import { isSessionWaitTask } from './lark-outbound-routes.mjs'
import { followOf } from './lark-session-wait.mjs'
import { resumeEnvDown } from './lark-env-down-post.mjs'
import { requestWaveRerun } from './lark-wave-store.mjs'
import { nextWorkdayAt as nextWorkdayAtOf, nextWorkStartAt, workClockOf } from './lark-work-hours.mjs'
import { deriveContract } from './lark-task-contract.mjs'
import { isParked } from './lark-task-status.mjs'
import { waitsOf } from './lark-people.mjs'

export const PROBE_EVERY_MS = 30 * 60_000
export const VERIFY_AT_MIN = 10 * 60 + 30
export const REMIND_EXPIRE_WORKDAYS = 3
const ENV_DOWN = 'env_down'

// ms 所在那天之后的第一个工作日的某个钟点（唯一一份在 lib/lark-work-hours，这里默认 10:30 = 到点验的钟点）。
export const nextWorkdayAt = (ms, minOfDay = VERIFY_AT_MIN, opts) => nextWorkdayAtOf(ms, minOfDay, opts)
// ms 之后第 n 个工作日的同一钟点（结单期限用）。
export const addWorkdays = (ms, n) => {
  const { min } = workClockOf(ms)
  let at = Number(ms)
  for (let i = 0; i < n; i += 1) at = nextWorkdayAt(at, min)
  return at
}
const parse = (iso) => {
  const ms = Date.parse(iso || '')
  return Number.isFinite(ms) ? ms : null
}

// 这张在等单下一次该验的时刻（ms，纯函数）；不用再验返回 null。
export const watchDueAt = ({ task }) => {
  const sw = task?.sessionWait || {}
  if (!isSessionWaitTask(task) || !isParked(task.status) || followOf(task) !== 'remind' || sw.watch === false || sw.watchedAt) return null
  const askedAt = parse(task.parkedAt) ?? parse(sw.registeredAt) ?? 0
  if (sw.kind === ENV_DOWN) return nextWorkStartAt((parse(sw.probedAt) ?? askedAt) + PROBE_EVERY_MS)
  const at = parse(sw.answeredAt) ?? parse(sw.eta) ?? nextWorkdayAt(askedAt)
  return nextWorkStartAt(at)
}

const hhmm = (ms) => {
  const { date, min } = workClockOf(ms)
  return `${date.slice(5)} ${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`
}

// 到点开的实测单（纯函数）：挂在那条问下面（回复目标 = 问那条、在话题里），提问人记成被等的那个人（回话时 @ 他）。
// heard：被等的人在范围里说过的话（最近几条，入口读过的），给执行器读局面。
export const buildWaitVerifyTask = ({ wait, heard = [], now = Date.now() }) => {
  const sw = wait.sessionWait || {}
  const who = waitsOf(wait)[0] || null
  const askedAt = parse(wait.parkedAt) ?? parse(sw.registeredAt)
  const base = {
    id: `${wait.id}-verify`,
    source: 'lark',
    chatId: wait.chatId,
    chatType: 'group',
    chatName: wait.chatName || null,
    messageId: null,
    replyTarget: { messageId: wait.messageId, inThread: true },
    threadRootId: wait.messageId,
    operator: who?.openId || null,
    operatorName: who?.name || null,
    project: wait.project || null,
    text: [
      '到点去环境上核对一次（aven 12-08：后端那边的事我们已经提醒过了，后端接住了，由我们到点验一下，验完 / 说一句就收）。',
      `当初问的：${sw.item || wait.text || '--'}（${askedAt ? `${hhmm(askedAt)} ` : ''}${who?.name ? `问 ${who.name}，` : ''}在这条的话题里）`,
      ...(heard.length ? [`对方之后说过：${heard.map((line) => `「${line}」`).join(' ')}`] : []),
      `要做：去${sw.env ? ` ${sw.env} ` : '当初说的那个环境'}上实测当初要的到没到（接口 / 字段 / 账号），只读，不改代码、不发版。`,
      '- 到了：顺手验我们这边受它影响的功能，say 写一句在原话题回对方验过了什么（一两句，如「test 上验过了，登出和 210047 都正常」）；',
      '- 还没到 / 还缺东西（比如还没给账号）：say 写一句实测看到什么、还差什么，说完就结束——不催、不说「晚点再来看」，后面不再跟。',
    ].join('\n'),
    summary: `${wait.project ? `${wait.project} ` : ''}到点核对：${String(sw.item || '').slice(0, 60)}`,
    attachments: [],
    addressedToBot: true,
    fromPrincipal: false,
    status: 'queued',
    ...(sw.env ? { envTargets: [sw.env] } : {}),
    // 契约直接定（不过分类器）：实测，交付的是结论，不改代码也是完成。
    intake: { classification: { decision: 'question', deliverable: 'verification', forMe: true, confidence: 'high' } },
    waitVerify: { waitId: wait.id, kind: sw.kind || null },
    createdAt: new Date(now).toISOString(),
  }
  return { ...base, contract: deriveContract(base) }
}

const defaultProbe = async (args) => (await import('./lark-archive-retest-run.mjs')).realProbe(args)

/**
 * 到点就验（挂起催办那一盘调，lib/lark-parked-reminder）。返回 { did: 'none' | 'probed' | 'resumed' | 'verify', ... }。
 * deps：probe(args) / now 之外可注入 requestWaveRerun。heard：被等的人在范围里说过的话（调用方从镜像里拿）。
 */
export const runWaitWatch = async ({ task, store, config = {}, now = Date.now(), heard = [], deps = {} }) => {
  const due = watchDueAt({ task })
  // 到点了但这会儿下班（之前就过了点的老单、或盘点跑在晚上）：等下次上班再验，验完的回话不在晚上进群。
  if (due == null || now < due || nextWorkStartAt(now) !== now) return { did: 'none' }
  const sw = task.sessionWait
  const at = new Date(now).toISOString()
  if (sw.kind === ENV_DOWN) {
    const probe = await (deps.probe || defaultProbe)({ env: sw.env, localConfig: config }).catch((error) => ({ ok: false, status: String(error?.message || error) }))
    if (!probe?.ok) {
      task.sessionWait = { ...sw, probedAt: at, probes: (sw.probes || 0) + 1 }
      store.upsert(task)
      return { did: 'probed', ok: false, status: probe?.status || null }
    }
    // 通了：记一张 bot 自己的「好了」（并进要重跑的那张单当补料，同后端说好了），在等单结掉，挂着的每一步各重跑一次。
    const reply = store.upsert({ id: `${task.id}-up`, source: 'system', status: 'ignored', chatId: task.chatId, project: task.project || null, text: `bot ${hhmm(now)} 探到 ${sw.env} 接口恢复了，重跑刚才没跑成的那一步`, createdAt: at, updatedAt: at })
    task.sessionWait = { ...sw, probedAt: at, watchedAt: at }
    store.upsert(task)
    store.supersede({ id: task.id, note: `bot 探到 ${sw.env} 接口恢复了，重跑挂着的步骤，结掉。` })
    const resumed = resumeEnvDown({ store, wait: task, reply, deps: { requestWaveRerun, ...deps } })
    console.log(`[lark-gateway] 在等 ${task.id}：探到 ${sw.env} 恢复了，重跑 ${resumed.map((r) => `${r.taskId || r.kind}:${r.how}`).join('、') || '（没有挂着的步骤）'}`)
    return { did: 'resumed', resumed }
  }
  const verify = buildWaitVerifyTask({ wait: task, heard, now })
  if (!store.has(verify.id)) store.upsert(verify)
  task.sessionWait = { ...sw, watchedAt: at, verifyTaskId: verify.id }
  store.upsert(task)
  store.supersede({ id: task.id, note: `到点了，交给实测单 ${verify.id} 去环境上验一次，结掉。` })
  console.log(`[lark-gateway] 在等 ${task.id}：到点开实测单 ${verify.id}`)
  return { did: 'verify', taskId: verify.id }
}
