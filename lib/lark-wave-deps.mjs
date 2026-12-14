/**
 * 发版前自测（lib/lark-wave / lark-wave-gate / lark-wave-red）的真实依赖：私信 aven、带证据退回修复的任务、bug 表留「待处理」。
 * worker（后台收口）和 lark-ship（bot 私信发版、命令行发版、自动发）共用这一份，单测不碰。
 * 这里不开模型（aven 11-27 删了「三分类」：开模型判红在哪类、再开模型改用例那两趟）。
 *   · 私信只走 lib/lark-group-exit sendPrincipalNote（kind 在 lib/lark-group-phases 声明：wave_result / wave_stuck / wave_wait）；
 *   · 退回修复：bug 的复现用例 → 找原来修它的 bug 任务，网关 reopen（reopenReason = wave_red，原任务原会话历史接着修）；
 *     找不到 / 不是 bug 用例 → 开一张修复任务（系统来源、改码契约、私信负责人）；走现有任务机制，由 worker 照常领、改、提交；
 *   · 合进环境后构建不过（lib/lark-wave-build）→ 同样开一张修复任务（dispatchBuildFix），正文是构建报错；
 *   · bug 表只走 lib/lark-bug-record-io writeBugRecord（流转 waveRed：待推版 / 已推版 → 待处理）。
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { BUGTABLE_FIELD_DEFAULTS, readBugMetaFromText } from './lark-bugtable-parse.mjs'
import { listRecordsWhere, writeBugRecord } from './lark-bug-record-io.mjs'
import { botHead } from './lark-bug-remark.mjs'
import { defaultGatewayUrl } from './lark-constants.mjs'
import { requestJson } from './lark-gateway-client.mjs'
import { ask as askPrincipal } from './lark-ask.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'
import { larkGatewaySecretPath } from './lark-paths.mjs'
import { codeFixText } from './lark-wave-red.mjs'
import { raiseWaveEnvDown } from './lark-env-down-post.mjs'
import { isInFlight } from './lark-task-status.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'

const short = (sha) => String(sha || '').slice(0, 8)

/** 收口红了、修不好的 bug 留「待处理」（只从「待推版 / 已推版」退），备注写清。返回 { ok, reason }。 */
export const holdBugRecord = async ({ config = {}, project, bugNo, note, run, now = Date.now() }) => {
  const bug = config.bugTable
  if (!bug?.appToken || !bug?.tableId) return { ok: false, reason: 'bug 表没配齐' }
  const field = (key) => bug[key] || BUGTABLE_FIELD_DEFAULTS[key]
  const listed = await listRecordsWhere({ bug, conditions: [[field('projectField'), '==', project], [field('bugNoField'), '==', bugNo]], fields: [bug.statusField].filter(Boolean), run })
  const recordId = listed.ok ? listed.records[0]?.record_id : null
  if (!recordId) return { ok: false, reason: `表里找不到 ${project} ${bugNo}` }
  return writeBugRecord({ config, recordId, transition: 'waveRed', run, logLabel: `wave-hold ${bugNo}`, plan: () => ({ entry: `${botHead(now)}发版前自测：${note}` }) })
}

/**
 * 网关客户端：worker 传自己的；命令行发版进程（scripts/lark-ship.mjs）没有就建一个只有这三个调用的——
 * 那个进程里通常没有 LARK_GATEWAY_SECRET，写接口要密钥，从 scripts/lark-bot 用的那份密钥文件读（只读）。
 */
const gatewayOf = (client) => {
  let secret = process.env.LARK_GATEWAY_SECRET || ''
  if (!secret) {
    try {
      secret = readFileSync(larkGatewaySecretPath, 'utf8').trim()
    } catch {
      secret = ''
    }
  }
  const call = (path, options = {}) => requestJson(defaultGatewayUrl, path, { ...options, headers: secret ? { 'x-lark-gateway-secret': secret } : {} })
  const own = {
    listTasks: async () => (await call('/lark/tasks')).tasks || [],
    reopenTask: (id, body) => call(`/lark/tasks/${encodeURIComponent(id)}/reopen`, { method: 'POST', body: JSON.stringify(body) }),
    enqueueTask: (body) => call('/lark/tasks', { method: 'POST', body: JSON.stringify(body) }),
    // 登记在等谁（环境挂了回群 @ 后端之后，lib/lark-env-down-post raiseWaveEnvDown）：worker 的客户端没有这个调用，用这一份
    registerWait: (body) => call('/lark/waits', { method: 'POST', body: JSON.stringify(body) }),
  }
  return client ? { ...own, ...client } : own
}

// 原 bug 正文（去掉之前几轮追加的【…】段）
const baseTextOf = (text) => String(text || '').split('\n\n【')[0]

/**
 * 带着证据重开原来修这条 bug 的任务（原任务原会话历史接着修）：发版前自测跑两次还红时用（wave_red）。
 * 返回 { ok, taskId, how: 'running' | 'reopen' } 或 { ok: false, reason }（没有这条 bug 的任务 / 网关不让重开）。
 */
export const reopenBugTask = async ({ gateway, tasks, project, bugNo, text, reason, operator = null }) => {
  const bugTask = bugNo
    ? (tasks || []).filter((task) => isBugTableTask(task) && task.project === project && readBugMetaFromText(task.text).bugNo === bugNo)
      .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0))[0]
    : null
  if (!bugTask) return { ok: false, reason: `找不到 ${project} ${bugNo || '这条 bug'} 的修复任务` }
  if (isInFlight(bugTask.status)) return { ok: true, taskId: bugTask.id, how: 'running' }
  const res = await gateway.reopenTask(bugTask.recordId || bugTask.id, { text: `${baseTextOf(bugTask.text)}\n\n${text}`, project, reopenReason: reason, operator }).catch(() => null)
  return res?.ok ? { ok: true, taskId: res.task?.id || bugTask.id, how: res.reopened ? 'reopen' : 'running' } : { ok: false, reason: `${bugNo} 的修复任务重开不了（${res?.error || '网关没接'}）` }
}

/**
 * 真实依赖。localConfig：运行配置；client：网关客户端（worker 传自己的；命令行发版不传就按默认地址建一个）。
 * 返回 { notify, redDepsOf, holdBugs }（runWave / waitForWave 的 deps 直接展开）。
 */
export const realWaveDeps = ({ localConfig = {}, client = null }) => {
  const notifyOpenId = localConfig.notifyOpenId || null
  const gateway = gatewayOf(client)
  const plainNote = (text, { kind = 'wave_result', key = null } = {}) => sendPrincipalNote({ config: { notifyOpenId }, text, kind, idempotencyKey: key || `wave-${createHash('sha1').update(text).digest('hex').slice(0, 16)}`, plain: true, logTag: '[lark-wave]' })
  // 要他拍板的（带 ask：发版停下来要不要不等了、检查要不要改成拦）走 lib/lark-ask：他回了能对上是哪一问、答了由那一问办；
  // 问不成（ask 落不了盘）退回普通私信，至少话送到。
  const notify = notifyOpenId
    ? async (text, opts = {}) => {
      if (opts.ask) {
        const asked = await askPrincipal({ config: { notifyOpenId }, question: opts.ask.question, params: { ...opts.ask.params, body: text }, send: (args) => sendPrincipalNote({ ...args, plain: true, logTag: '[lark-wave]' }) }).catch(() => null)
        if (asked?.ok) return asked
      }
      return plainNote(text, opts)
    }
    : async () => {}
  const redDepsOf = ({ project, env }) => {
    let tasksCache = null
    const tasks = async () => (tasksCache ||= await gateway.listTasks().catch(() => []))
    return {
      isTaskActive: async (taskId) => isInFlight((await tasks()).find((task) => task.id === taskId)?.status),
      taskOf: async (taskId) => (await tasks()).find((task) => task.id === taskId) || null,
      dispatchCodeFix: async ({ target, ev }) => {
        const text = codeFixText({ project, env, target, ev })
        const reopened = await reopenBugTask({ gateway, tasks: await tasks(), project, bugNo: ev.bugNo, text, reason: 'wave_red', operator: notifyOpenId })
        if (reopened.ok) return reopened
        // 没有原任务 / 重开不了（状态不允许 / 网关拒了）：开一张新的修复单
        const id = `wave-fix-${project}-${env}-${ev.spec}-${short(target.head)}`
        const res = await gateway.enqueueTask({
          id, source: 'system', project, chatId: notifyOpenId, operator: notifyOpenId, text,
          intake: { classification: { decision: 'bug', deliverable: 'change', forMe: true } },
        }).catch((error) => ({ error: String(error?.message || error).slice(0, 160) }))
        return res?.task ? { ok: true, taskId: res.task.id || id, how: 'new' } : { ok: false, reason: `修复任务没建起来（${res?.error || '网关没回任务'}）` }
      },
      // 合进环境后构建不过（lib/lark-wave-build）：开一张修复单，正文是报错和怎么改。同一个需求提交只开一张：
      // dev 和 test 的收口常常在同一个提交上都构建不过（同一个原因），别的环境已经开了、还在修的，就用那张
      dispatchBuildFix: async ({ target, text }) => {
        const sibling = (await tasks()).find((task) => isInFlight(task.status) && String(task.id || '').startsWith(`wave-build-${project}-`) && String(task.id).endsWith(`-${short(target.head)}`))
        if (sibling) return { ok: true, taskId: sibling.id, how: 'running' }
        const id = `wave-build-${project}-${env}-${short(target.head)}`
        const res = await gateway.enqueueTask({
          id, source: 'system', project, chatId: notifyOpenId, operator: notifyOpenId, text,
          intake: { classification: { decision: 'bug', deliverable: 'change', forMe: true } },
        }).catch((error) => ({ error: String(error?.message || error).slice(0, 160) }))
        return res?.task ? { ok: true, taskId: res.task.id || id, how: 'new' } : { ok: false, reason: `修复单没建起来（${res?.error || '网关没回任务'}）` }
      },
    }
  }
  return {
    notify,
    redDepsOf,
    // 收口碰上环境挂了：回项目群 @ 后端、登记在等（lib/lark-env-down-post，aven 11-30）
    raiseEnvDown: ({ project, env, envDown, head }) => raiseWaveEnvDown({ config: localConfig, gateway, project, env, envDown, head }),
    holdBugs: async ({ project, bugs, note }) => {
      for (const bugNo of bugs) {
        const out = await holdBugRecord({ config: localConfig, project, bugNo, note }).catch((error) => ({ ok: false, reason: String(error?.message || error) }))
        if (!out?.ok) console.warn(`[lark-wave] ${project} ${bugNo} 留待处理没写成：${out?.reason || '原因不明'}`)
      }
    },
  }
}
