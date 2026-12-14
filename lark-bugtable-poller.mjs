#!/usr/bin/env node

/**
 * Lark bug 多维表格轮询器（能力3）。
 *
 * 周期性读取 bug 表里「负责人=我 且 状态=待处理」的记录，去重后投递到本地
 * Bot Gateway 队列（POST /lark/tasks），复用 worker → AI → 回群 → 回写状态 的统一链路。
 * 鉴权走 lark-cli 已登录的 bot 身份，不在配置里放 app 级密钥。
 *
 * 规则来源：本仓 docs/README.md。
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { writeJsonAtomic } from './lib/lark-fs.mjs'
import { join, dirname } from 'node:path'

import { larkRuntimeDir } from './lib/lark-repo.mjs'
import { isProjectId } from './lib/lark-project-id.mjs'
import { assertConfigOrExit, loadConfig } from './lib/lark-config.mjs'
import { runLarkCli, resolveChatIdByProject, larkCallFailed, formatLarkCliError, isTransientLarkError } from './lib/lark-cli.mjs'
import { bugTaskChatIdFor } from './lib/lark-outbound-routes.mjs'
import { pollerNotes } from './lib/lark-poller-notes.mjs'
import { createGatewayClient, sleep } from './lib/lark-gateway-client.mjs'
import { defaultGatewayUrl } from './lib/lark-constants.mjs'
import { writePollerStatus } from './lib/lark-doctor.mjs'
import { isWorkTime, normalizeWatchConfig, setWatchMode } from './lib/lark-bug-watch.mjs'
import { defaultReauthDeps, maybeSendReauth } from './lib/lark-user-reauth.mjs'
import { userAuthLost } from './lib/lark-user-call-budget.mjs'
import { listBugRecords, loadWatchState, readNotificationMessages, recordFields, recordWatchFailure, saveWatchState } from './lib/lark-bug-watch-io.mjs'
import { botMentionsOf } from './lib/lark-bug-mention.mjs'
import { scanBugComments } from './lib/lark-bug-comments-read.mjs'
import { runWatchRound } from './lib/lark-bug-watch-round.mjs'
import { isClaimed, readClaims } from './lib/lark-bug-claims.mjs'
import { CLAIM_BY } from './lib/lark-bug-claim.mjs'
import { dedupeNote, findMentioningCommits } from './lib/lark-bug-dedupe.mjs'
import { bugCommentsContext } from './lib/lark-bug-comments-context.mjs'
import { loadBaselines, planRecordChange, saveBaselines } from './lib/lark-bug-record-watch.mjs'
import { readRecordFields } from './lib/lark-bug-record-io.mjs'
import { P2C_BUG_CLAIMS_LIB, consumerRoot, importShared } from './lib/lark-paths.mjs'
import { canTrigger, principalIds } from './lib/lark-grants.mjs'
import { installLogTimestamps } from './lib/lark-log-time.mjs'
import {
  assigneeHasOpenId,
  buildBugText,
  BUGTABLE_FIELD_DEFAULTS,
  buildBugStatusFilter,
  classifyBugPollAction,
  parseColumnarRecords,
  readBugCommandType,
  readBugScreenshots,
  readProjectId,
  readStatusText,
} from './lib/lark-bugtable-parse.mjs'

// 测试与既有调用方沿用从本文件导入 classifyBugTaskStatus（实现已下沉到 lib/）。
export { classifyBugTaskStatus } from './lib/lark-bugtable-parse.mjs'

const defaultPollMs = Number(process.env.LARK_BUGTABLE_POLL_MS || 120000)
// 空闲自动收工：连续这么久没有新 bug 就自动退出，忘了 poll-off 也无害（默认 4h）
const defaultIdleOffMs = Number(process.env.LARK_BUGTABLE_IDLE_OFF_MS || 4 * 60 * 60 * 1000)
// 连续失败到这个轮次就发群告警（默认 3 轮 ≈ 6min）：失败期间新 bug 完全捞不到，必须让人知道。
const errorAlertRounds = Number(process.env.LARK_BUGTABLE_ERROR_ALERT_ROUNDS || 3)

// 已处理 record_id 持久化，避免重复建 task
const createSeenStore = (statePath) => {
  mkdirSync(dirname(statePath), { recursive: true })
  const seen = existsSync(statePath) ? new Set(JSON.parse(readFileSync(statePath, 'utf8')).seen || []) : new Set()
  // mode 0o600 仅在首次创建时生效；已存在的历史 0644 文件由 gateway 启动时的 hardenRuntimeFiles 收紧。
  // 原子写：写一半被 kill 会留下半截 JSON，下次启动读失败 → 已处理集清零 → 全部 bug 当新的重投。
  const persist = () => writeJsonAtomic(statePath, { seen: [...seen] })
  return {
    has: (id) => seen.has(id),
    add(id) {
      seen.add(id)
      persist()
    },
    // 加界：只保留仍在本轮抓取窗口（待处理/验退）里的 id。done 记录回写后离开筛选、随即被剔除，
    // 而它本就不会再入队（不在抓取集）；网关已 done 但表格回写滞后的记录此刻仍被抓到，留在窗口内不误删。
    // 无此清理时 seen 只增不减（已 done 的 record_id 永久累积），是 lark-tasks 之外同型的「只增集合」。
    prune(liveIds) {
      let changed = false
      for (const id of seen) {
        if (!liveIds.has(id)) {
          seen.delete(id)
          changed = true
        }
      }
      if (changed) persist()
    },
  }
}

// 服务端按状态过滤 + 翻页拉全（待处理/验退可能 >200），仅投影需要的列以减小 payload
const fetchPendingRecords = async ({ bug }) => {
  const filterJson = JSON.stringify(buildBugStatusFilter(bug))
  const projected = [
    bug.statusField,
    bug.assigneeField,
    bug.projectField || BUGTABLE_FIELD_DEFAULTS.projectField,
    bug.titleField || BUGTABLE_FIELD_DEFAULTS.titleField,
    bug.descField || BUGTABLE_FIELD_DEFAULTS.descField,
    bug.bugNoField || BUGTABLE_FIELD_DEFAULTS.bugNoField,
    bug.envField || BUGTABLE_FIELD_DEFAULTS.envField,
    bug.portField || BUGTABLE_FIELD_DEFAULTS.portField,
    bug.createdField || BUGTABLE_FIELD_DEFAULTS.createdField,
    bug.screenshotField || BUGTABLE_FIELD_DEFAULTS.screenshotField,
    bug.retestScreenshotField || BUGTABLE_FIELD_DEFAULTS.retestScreenshotField,
    bug.testResultField || BUGTABLE_FIELD_DEFAULTS.testResultField,
    bug.retestResultField || BUGTABLE_FIELD_DEFAULTS.retestResultField,
    bug.reopenCountField || BUGTABLE_FIELD_DEFAULTS.reopenCountField,
    bug.remarkField || BUGTABLE_FIELD_DEFAULTS.remarkField,
  ].filter(Boolean)

  const all = []
  const pageSize = 200
  for (let offset = 0; offset <= 20000; offset += pageSize) {
    const args = [
      'base',
      '+record-list',
      '--base-token',
      bug.appToken,
      '--table-id',
      bug.tableId,
      '--filter-json',
      filterJson,
      '--format',
      'json',
      '--limit',
      String(pageSize),
      '--offset',
      String(offset),
    ]
    for (const field of projected) {
      args.push('--field-id', field)
    }

    // record-list 走有界重试：只对瞬时网络/传输层抖动退避重试（1.5s、3s），吸收 sub-minute 抖动；
    // 权限/参数类错误立即失败以尽快告警。持续中断仍会逐轮失败、按 errorAlertRounds 告警。
    let result
    for (let attempt = 1; ; attempt += 1) {
      result = await runLarkCli(args)
      if (!larkCallFailed(result)) break
      if (!isTransientLarkError(result) || attempt >= 3) {
        throw new Error(`record-list failed: ${formatLarkCliError(result)}`)
      }
      await sleep(attempt * 1500)
    }
    const data = JSON.parse(result.stdout).data || {}
    all.push(...parseColumnarRecords(data))
    if (!data.has_more) break
  }
  return all
}

const enqueueTask = async ({ client, record, bug, config, operator, reopen = false, reopenReason = null, extraNote = '', removedAssignees = [], findCommits = findMentioningCommits, commentsOf = bugCommentsContext }) => {
  // 校验项目号：只把合法 PR-#### / PM-#### 传给 gateway；异常单元格（如 ../../x）不作为 project，
  // 交由 worker 走 adhoc 临时 worktree，避免污染路径/分支名。
  const rawProject = readProjectId({ fields: record.fields || {}, bug })
  const project = isProjectId(rawProject) ? rawProject.toUpperCase() : undefined
  // 单子建在哪问去向表（bugTaskChatIdFor）：bug 所属项目自己的群（群名含 [PR-xxxxx]）> 负责人私聊（bot 不在该群 / 项目号缺失）> 配置里的群。
  // 只是落脚点：bug 表那一行原会话一条不发，没做成 / 卡住只私信负责人。
  const chatId = bugTaskChatIdFor({ config, projectChatId: project ? await resolveChatIdByProject(project) : null, ownerOpenId: operator })
  // 这单的评论（文字 + 最新几张图）：每次建单 / 重开都带（lib/lark-bug-comments-context，aven 11-26 BUG-8366）
  const comments = await commentsOf({ config, recordId: record.record_id })
  const body = {
    id: record.record_id,
    source: 'lark-bugtable',
    recordId: record.record_id,
    project,
    chatId,
    operator,
    commandType: readBugCommandType({ fields: record.fields || {}, bug }),
    // 新单查重（aven 11-01 B3）：业务仓近 14 天有提交提到这条记录 / bug 编号，附进正文让 AI 先核对；
    // 验退重开不查（QA 说没修好，旧提交正是要返工的）
    text: buildBugText({ record, bug }) + (comments.block ? `\n\n${comments.block}` : '') + (extraNote ? `\n\n${extraNote}` : '') + (reopen ? '' : dedupeNote(findCommits({
      repoRoot: consumerRoot,
      recordId: record.record_id,
      bugNo: readStatusText(record.fields?.[bug.bugNoField || BUGTABLE_FIELD_DEFAULTS.bugNoField]),
    }))),
    // 问题截图：只传 file_token，gateway 入队时下载到附件目录（下载要 base token，留在 gateway 一处做）。
    // 问题截图 / 返工测试结果截图 / 评论图：只传 token，网关下载（lib/lark-cli downloadBugScreenshots）
    screenshots: [...readBugScreenshots({ fields: record.fields || {}, bug }), ...comments.images],
  }
  if (reopen) await client.reopenTask(record.record_id, reopenReason ? { ...body, reopenReason, removedAssignees } : body)
  else await client.enqueueTask(body)
}

// 读 gateway 当前任务（record_id → task），作为去重、验退重开与「是否在处理中」的权威依据。
const fetchGatewayTasks = async (client) => {
  const tasks = await client.listTasks()
  const byId = new Map()
  for (const task of tasks) byId.set(task.id, task)
  return byId
}

// 一批记录逐条按 gateway 任务状态分流：新记录入队、验退重开，其余（处理中 / 等人 / 终局 / 失败）不动。
// 返回各类计数。对账与「读通知定位到的单条记录」共用（aven 11-01 B2）。
export const handleBugRecords = async ({
  records, config, seen, client, taskById, myOpenId, log = console.log, claimsOf = readClaims, claimsLib = null, findCommits = findMentioningCommits, commentsOf = bugCommentsContext,
  baselineStore = { load: loadBaselines, save: saveBaselines }, now = Date.now(),
}) => {
  const bug = config.bugTable
  const counts = { enqueued: 0, reopened: 0, inFlight: 0, waiting: 0, noChange: 0, stuck: 0, claimed: 0, resumed: 0, empty: 0 }
  const baselines = baselineStore.load()
  let baselinesDirty = false
  // 每个需求的认领文件这一轮只读一次
  const claimCache = new Map()
  const lib = claimsLib || await importShared(P2C_BUG_CLAIMS_LIB).catch(() => null)
  const claimedByOthers = async ({ project, bugNo }) => {
    if (!lib || !bugNo) return false
    if (!claimCache.has(project)) claimCache.set(project, await claimsOf({ id: project, lib }))
    const claims = claimCache.get(project)
    return isClaimed({ lib, claims, bug: bugNo, now }) && claims.filter((c) => c.bug === lib.normalizeBug(bugNo)).at(-1)?.by !== CLAIM_BY
  }
  // 挂起 / 转走 / 失败的单：表里有人改过就续跑 / 重开（lib/lark-bug-record-watch）。返回 true = 已处理这条。
  const followRecordChange = async ({ disposition, task, record }) => {
    const plan = planRecordChange({ disposition, task, record, bug, baseline: baselines[record.record_id] || null, now })
    const keepBaseline = () => {
      baselines[record.record_id] = plan.baseline
      baselinesDirty = true
    }
    if (plan.capped) log(`[bugtable-poller] ${record.record_id} 表里又有更新，但 24 小时内已自动续跑 / 重开 3 次，不再自动跑`)
    if (!plan.action) {
      if (plan.baseline) keepBaseline()
      return false
    }
    // 表里有人改了就续跑 / 重开：授权表 bug_record_reopen（12-01 B5 补登记，维持原范围：改的人是谁都算；表里读不到改的人，sender 不传）
    if (!canTrigger({ action: 'bug_record_reopen', config })) return false
    try {
      await actOnRecordChange({ plan, task, record })
    } catch (error) {
      // 撞上网关那边状态刚变（人刚续跑 / 刚重开）：这一轮不算、基线不动，下一轮再比
      log(`[bugtable-poller] ${record.record_id} 表里有更新，但续跑 / 重开没成：${String(error?.message || error).slice(0, 160)}`)
      return false
    }
    keepBaseline()
    return true
  }
  const actOnRecordChange = async ({ plan, task, record }) => {
    if (plan.action === 'resume') {
      await client.resumeTask(record.record_id, { supplementText: plan.note, operator: 'bugtable-record-watch', removedAssignees: plan.change.removed.map((p) => p.id) })
      counts.resumed += 1
      log(`[bugtable-poller] resumed ${record.record_id}（bug 表有人更新）`)
    } else {
      await enqueueTask({ client, record, bug, config, operator: myOpenId, reopen: true, reopenReason: 'record_changed', extraNote: plan.note, removedAssignees: plan.change.removed.map((p) => p.id), findCommits, commentsOf })
      counts.reopened += 1
      log(`[bugtable-poller] reopened ${record.record_id}（bug 表有人更新，上一轮 ${task.status}）`)
    }
  }
  for (const record of records) {
    const id = record.record_id
    // 空单（标题和描述都空）不处理、不汇报（livesite 10-24）
    if (!readStatusText(record.fields?.[bug.titleField || BUGTABLE_FIELD_DEFAULTS.titleField]).trim() && !readStatusText(record.fields?.[bug.descField || BUGTABLE_FIELD_DEFAULTS.descField]).trim()) {
      counts.empty += 1
      continue
    }
    // 有人认领着的单：跳过，不入队、不重开（aven 11-01 B3，防和手动修撞车）。12-01 C8：认领只认共用库那一份（lib/lark-bug-claims）——
    // 负责人私信「我在修」（7 天）和 PTC 会话 bug-claim.mjs 认领的（24 小时）都算；bot 自己认领的（worker 开修时记）不算，那张单本来就是它在修。
    // 认领按需求号分文件：记录的「项目ID」认不出就不查（不因找不到文件把单跳掉）
    const claimBugNo = readStatusText(record.fields?.[bug.bugNoField || BUGTABLE_FIELD_DEFAULTS.bugNoField])
    const claimProject = readProjectId({ fields: record.fields || {}, bug })
    if (isProjectId(claimProject) && await claimedByOthers({ project: claimProject.toUpperCase(), bugNo: claimBugNo })) {
      counts.claimed += 1
      continue
    }
    const recordStatus = readStatusText(record.fields?.[bug.statusField])
    const task = taskById.get(id)
    const disposition = classifyBugPollAction({
      recordStatus,
      taskStatus: task?.status,
      seen: seen.has(id),
      rejectedValue: bug.rejectedValue,
    })
    if (disposition === 'seen') continue
    if (disposition === 'done') {
      seen.add(id) // 落地终态成功，之后不再处理（表格状态也应已回写为 doneValue）
      continue
    }
    if (disposition === 'in-flight') {
      counts.inFlight += 1 // 正在处理中，不重复入队
      continue
    }
    // 待确认 / 阻塞、无需改动（转后端 / 别的仓）、失败：自己不重跑（防无限重试烧钱），但表里有人改过（产品在备注拍板、
    // 后端把单转回来、状态被改）就续跑 / 重开一轮（lib/lark-bug-record-watch，aven 11-23 照 livesite）。
    if ((disposition === 'waiting' || disposition === 'no-change' || disposition === 'failed') && await followRecordChange({ disposition, task, record })) continue
    if (disposition === 'waiting') {
      counts.waiting += 1
      continue
    }
    if (disposition === 'no-change') {
      counts.noChange += 1
      continue
    }
    if (disposition === 'failed') {
      counts.stuck += 1
      continue
    }
    if (disposition === 'reopen') {
      await enqueueTask({ client, record, bug, config, operator: myOpenId, reopen: true, findCommits, commentsOf })
      counts.reopened += 1
      log(`[bugtable-poller] reopened QA-returned ${id}`)
      continue
    }
    // 全新记录 → 入队
    await enqueueTask({ client, record, bug, config, operator: myOpenId, findCommits, commentsOf })
    counts.enqueued += 1
    log(`[bugtable-poller] enqueued ${id}`)
  }
  if (baselinesDirty) baselineStore.save(baselines)
  return counts
}

// bug 表里「我」= 负责人（lib/lark-grants principalIds；taskMentionOpenIds 是「@ 谁算叫 bot」，不是负责人名单，12-01 C7 改掉）
const myOpenIdOf = (config) => config.bugTable?.myOpenId || principalIds(config)[0]
const mineOf = (records, config) => records.filter((record) => assigneeHasOpenId(record.fields?.[config.bugTable.assigneeField], myOpenIdOf(config)))

const runOnce = async ({ config, seen, client }) => {
  const bug = config.bugTable
  if (!bug?.appToken || !bug?.tableId) {
    throw new Error('config.bugTable.appToken / tableId are required')
  }
  const records = await fetchPendingRecords({ bug })
  // myOpenId 没单独配就是负责人（principalIds 第一个 = notifyOpenId），不在 bugTable 下单独维护。
  const myOpenId = myOpenIdOf(config)
  const mine = mineOf(records, config)
  // 用 gateway 任务状态（而非「入队即永久 seen」）判断去重：避免 failed 的 bug 既留在表里待处理、
  // 又被本地 seen 挡住永不再捞而静默消失。seen 只缓存已确认 done 的记录（跨重启防重入队）。
  const taskById = await fetchGatewayTasks(client)
  const c = await handleBugRecords({ records: mine, config, seen, client, taskById, myOpenId })
  console.log(`[bugtable-poller] actionable=${records.length} mine=${mine.length} new=${c.enqueued} qa-returned=${c.reopened} in-flight=${c.inFlight} waiting=${c.waiting} no-change=${c.noChange} stuck=${c.stuck}`)
  // 用本轮抓取窗口（全部待处理/验退记录）裁剪 seen：离开筛选的 done 记录随之退出，seen 不再只增。
  seen.prune(new Set(records.map((record) => record.record_id)))
  return c.enqueued + c.reopened
}

// 评论 @ 我 / @ bot 的依赖（lib/lark-bug-mention handleMentions）：找记录、叫醒（续跑 / 重开 / 新建，正文自带全部评论）、扫 @ bot 的评论。
const mentionDeps = ({ config, client, operator }) => {
  const bug = config.bugTable
  const bugNoField = bug.bugNoField || BUGTABLE_FIELD_DEFAULTS.bugNoField
  return {
    recordByBugNo: async (bugNo) => {
      const digits = Number(String(bugNo || '').match(/\d+/)?.[0])
      if (!digits) return null
      // bug编号 是自动编号列：按数字比
      const records = await listBugRecords({ bug, filter: { logic: 'and', conditions: [[bugNoField, '==', digits]] }, defaults: BUGTABLE_FIELD_DEFAULTS })
      return records.length === 1 ? records[0] : null
    },
    // 负责 RD 有没有我（同 mineOf）：不在我名下的单，评论 @ 我也不接
    isMine: (record) => assigneeHasOpenId(record.fields?.[bug.assigneeField], operator),
    recordById: async (recordId) => {
      const read = await readRecordFields({ bug, recordId, fields: recordFields(bug, BUGTABLE_FIELD_DEFAULTS) })
      return read.ok ? { record_id: recordId, fields: read.values } : null
    },
    wakeForMention: async ({ record, action, note }) => {
      if (action === 'resume') return client.resumeTask(record.record_id, { supplementText: note, operator: 'bugtable-comment-mention' })
      return enqueueTask({ client, record, bug, config, operator, reopen: action === 'reopen', reopenReason: action === 'reopen' ? 'record_changed' : null, extraNote: note })
    },
    // 第一次只记「从现在起」，不翻旧账
    scanBotMentions: async ({ since, handled }) => {
      const nowSec = Math.floor(Date.now() / 1000)
      if (!config.botOpenId) return { mentions: [], since: since ?? nowSec }
      const scanned = await scanBugComments({ config })
      if (!scanned.ok) throw new Error(scanned.reason || '评论没读到')
      if (since == null) return { mentions: [], since: nowSec }
      const mentions = botMentionsOf({ byRecord: scanned.byRecord, botOpenId: config.botOpenId, since, handled })
      return { mentions, since: Math.max(since, ...mentions.map((m) => m.at)) }
    },
  }
}

// 两档调度（aven 2026-11-01 B2，config.bugTable.watch.enabled）：常驻，每 tick（默认 1 分钟）跑一轮 runWatchRound，
// 读通知 / 对账按「平时 / 测试中」各自的间隔到期才真跑。没开 watch 时走下面的老循环（2 分钟整表、空闲 4h 收工）。
const runWatchLoop = async ({ config, cfg, seen, client, once, saveStatus }) => {
  const operator = myOpenIdOf(config)
  // 私信 / 二维码都走出口（lib/lark-poller-notes → sendPrincipalNote）：只发负责人私信，不往群里回落
  const notes = pollerNotes({ config })
  const { dm, info } = notes
  const reauthDeps = defaultReauthDeps()
  const deps = {
    readMessages: (args) => readNotificationMessages(args),
    listRecords: ({ filter }) => listBugRecords({ bug: config.bugTable, filter, defaults: BUGTABLE_FIELD_DEFAULTS }),
    listTasks: () => fetchGatewayTasks(client),
    handleRecords: ({ records, taskById }) => handleBugRecords({ records, config, seen, client, taskById, myOpenId: operator }),
    readRecord: ({ recordId, fields }) => readRecordFields({ bug: config.bugTable, recordId, fields }),
    // 评论 @ 我 / @ bot 接进 bug 工作流（lib/lark-bug-mention，aven 11-26）
    ...mentionDeps({ config, client, operator }),
    closeTask: ({ id, closureReason, note }) => client.closeTask(id, { closureReason, note, operator: 'bugtable-poller' }),
    save: (state) => saveWatchState(state),
    dm,
    info,
    // 读通知是负责人身份：失败原因是用户凭证被清时，私信重新授权链接 + 二维码，后台等扫码（lib/lark-user-reauth.mjs，11-09）。
    recordFailure: (args) => {
      const outcome = recordWatchFailure(args)
      if (args.entry === 'notify') {
        maybeSendReauth({ error: args.error, inWorkTime: isWorkTime(Date.now(), cfg), deps: reauthDeps, sendText: notes.reauthText, sendImage: notes.reauthImage })
          .catch((error) => console.warn(`[bugtable-poller] 发重新授权链接出错：${String(error?.message || error).slice(0, 160)}`))
      }
      return outcome
    },
  }
  let state = loadWatchState()
  if (state.recoveredFromCorrupt) {
    delete state.recoveredFromCorrupt
    await dm('bug 发现的状态文件损坏，已按初始状态重建：读通知从现在读起，对账重建基线。')
  }
  console.log(`[bugtable-poller] 两档调度启动：当前「${state.mode === 'testing' ? '测试中' : '平时'}」，通知会话 ${cfg.notifyChatId || '(未配，只对账)'}`)
  do {
    const now = Date.now()
    const { state: next, report } = await runWatchRound({ config, cfg, state, now, deps })
    state = next
    // 别的进程用他的身份调用时报了授权掉了（分身轮询 / 出口，lib/lark-user-call-budget）：这里同样私信重新授权（只这一处发，防刷屏照旧）。
    if (userAuthLost()) {
      maybeSendReauth({ error: 'need_user_authorization（用户身份调用报授权掉了）', inWorkTime: isWorkTime(now, cfg), deps: reauthDeps, sendText: notes.reauthText, sendImage: notes.reauthImage })
        .catch((error) => console.warn(`[bugtable-poller] 发重新授权链接出错：${String(error?.message || error).slice(0, 160)}`))
    }
    if (report.notify || report.reconcile) {
      console.log(`[bugtable-poller] ${state.mode} notify=${JSON.stringify(report.notify)} reconcile=${JSON.stringify(report.reconcile)}`)
      const failed = [report.notify, report.reconcile].some((r) => r?.error)
      // lastError 给体检告警括号里用（11-24 漏写，告警显示「连续 6 次失败（）」）
      // 只跑了一档的轮次（另一档 null）不覆盖：失败计数还在时原因也得留着；计数清零才清
      const consecutiveErrors = Math.max(state.failures?.notify || 0, state.failures?.reconcile || 0)
      const roundError = [report.notify?.error, report.reconcile?.error].filter(Boolean).join('；').slice(0, 200)
      const errorPatch = roundError ? { lastError: roundError } : consecutiveErrors === 0 ? { lastError: null } : {}
      saveStatus({ lastRoundAt: new Date(now).toISOString(), ...(failed ? {} : { lastOkAt: new Date(now).toISOString() }), consecutiveErrors, ...errorPatch, mode: state.mode })
    }
    // 每 tick 都写心跳：平时档读通知 60 分钟才真跑一次，doctor 判「卡住」看 tick 心跳，不看 lastRoundAt（11-10 误报）
    saveStatus({ lastTickAt: new Date().toISOString(), pollMs: cfg.tickMs })
    if (!once) await sleep(cfg.tickMs)
    // 手动切档（lark-bot poll-on / poll-off 写的是同一个状态文件）：每轮重读，以磁盘为准
    if (!once) state = { ...loadWatchState(), lastTickAt: state.lastTickAt }
  } while (!once)
}

export async function runLarkBugtablePoller({
  configPath,
  gatewayUrl = defaultGatewayUrl,
  pollMs = defaultPollMs,
  idleOffMs = defaultIdleOffMs,
  argv = process.argv.slice(2),
}) {
  installLogTimestamps() // poller.log 每行带本地时间（lib/lark-log-time，LARK_LOG_TIMESTAMPS=0 关）
  const config = loadConfig(configPath)
  // 启动期结构校验：poller 以 bug 表为刚需，bugTable 缺失或子字段不全都直接拒绝启动，
  // 而不是等首轮轮询时才在 fetchPendingRecords 里抛（那时才发现配置错，已白跑一段）。
  assertConfigOrExit(config, 'bugtable-poller')
  if (!config.bugTable) {
    console.error('[bugtable-poller] ✖ 缺少 bugTable 配置，拒绝启动（本进程的职责就是轮询 bug 表）。')
    process.exit(1)
  }
  // 跨项目单例状态：与 lark-tasks 队列同源，落在中性的 runtime 目录，不再寄生在某个宿主项目的 agent/ 下。
  const statePath = join(larkRuntimeDir, 'lark-bugtable-state.json')
  const seen = createSeenStore(statePath)
  const client = createGatewayClient(gatewayUrl)
  const once = argv.includes('--once')
  const watchCfg = normalizeWatchConfig(config.bugTable?.watch)
  // lark-bot poll-on / poll-off：只切档写状态文件，常驻进程下一轮读到
  const modeArg = argv.indexOf('--set-mode')
  if (modeArg >= 0) {
    const mode = argv[modeArg + 1] === 'testing' ? 'testing' : 'idle'
    saveWatchState(setWatchMode(loadWatchState(), mode))
    console.log(`bug 发现已切到「${mode === 'testing' ? '测试中' : '平时'}」`)
    return
  }
  // poller 自身的空闲 / 连续失败告警只私信负责人（出口 sendPrincipalNote，去向表 principalChatOf）：没配 notifyOpenId 不发，不回落到群。
  const notify = pollerNotes({ config }).alert

  let idleMs = 0
  let consecutiveErrors = 0
  let alerted = false
  // 轮询状态落盘给 `lark-bot doctor` / worker 体检看（在不在跑、连续失败、卡住）；--once 是一次性调试，不写。
  const status = { pid: process.pid, startedAt: new Date().toISOString(), pollMs, lastRoundAt: null, lastOkAt: null, consecutiveErrors: 0, lastError: null, stoppedAt: null, stopReason: null }
  const saveStatus = (patch) => {
    if (!once) writePollerStatus(Object.assign(status, patch))
  }
  saveStatus({})
  if (watchCfg.enabled) {
    await runWatchLoop({ config, cfg: watchCfg, seen, client, once, saveStatus })
    return
  }
  do {
    try {
      const enqueued = await runOnce({ config, seen, client })
      idleMs = enqueued > 0 ? 0 : idleMs
      consecutiveErrors = 0
      alerted = false
      saveStatus({ lastRoundAt: new Date().toISOString(), lastOkAt: new Date().toISOString(), consecutiveErrors: 0, lastError: null })
    } catch (error) {
      // 出错的这一轮**不计入空闲**：它根本没读到表，无从判断有没有新 bug。
      // 曾经错误轮次照样 idleMs += pollMs，于是「表一直读不通」会伪装成「一直没新 bug」，
      // 4h 后 poller 静默收工，bug 表入口整条链路无声消失。
      consecutiveErrors += 1
      console.error(`[bugtable-poller] 第 ${consecutiveErrors} 次连续失败：${error.message}`)
      saveStatus({ lastRoundAt: new Date().toISOString(), consecutiveErrors, lastError: String(error.message).slice(0, 200) })
      if (consecutiveErrors >= errorAlertRounds && !alerted) {
        alerted = true // 只在跨过阈值时告警一次，恢复后重置，避免持续失败刷群
        await notify({
          kind: 'alert',
          lines: [
            `**详情**：bug 表轮询已连续 ${consecutiveErrors} 次失败，期间**新 bug 不会被自动捞取**。`,
            '请检查 lark-cli 登录态 / 表格权限 / gateway 是否在跑。',
            `原因：${error.message.slice(0, 200)}`,
          ],
          idempotencyKey: `poller-error-${new Date().toISOString().slice(0, 13)}`,
        })
      }
      if (!once) await sleep(pollMs)
      continue
    }
    if (!once) {
      await sleep(pollMs)
      idleMs += pollMs
      if (idleOffMs > 0 && idleMs >= idleOffMs) {
        const hours = Math.round(idleOffMs / 3600000)
        console.log(`[bugtable-poller] 空闲 ${hours}h 无新 bug，poller 自动收工`)
        saveStatus({ stoppedAt: new Date().toISOString(), stopReason: 'idle' })
        // 收工必须说一声：poller 是手动常驻的（无 launchd 守护），不通知的话下一个新 bug
        // 到了没人捞、群里也没有任何动静，只能靠人想起来查进程。
        await notify({
          kind: 'notice',
          lines: [
            `**详情**：bug 表轮询已连续 ${hours}h 无新 bug，已自动收工退出（群内 @ 机器人不受影响，仍正常工作）。`,
            '需要重新自动捞 bug 表时执行 `lark-bot poll-on`。',
          ],
          idempotencyKey: `poller-idle-off-${new Date().toISOString().slice(0, 13)}`,
        })
        break
      }
    }
  } while (!once)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const configArgIndex = process.argv.indexOf('--config')
  const configPath = configArgIndex >= 0 ? process.argv[configArgIndex + 1] : undefined
  if (!configPath) {
    console.error('usage: lark-bugtable-poller.mjs --config <path> [--once]')
    process.exit(1)
  }
  runLarkBugtablePoller({ configPath }).catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
