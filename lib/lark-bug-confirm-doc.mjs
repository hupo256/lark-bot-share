/**
 * bug 表的单要别人先给信息（产品定口径 / 文案、后端给字段）、给完前端还要改时：往项目群发一份只含这单的待确认文档，
 * 在文件消息的话题里 @ 要回答的人（aven 11-24：「需要产品给信息的，就在群里出个对接文档，@相关的人」）。
 *
 * 为什么要发到群里、为什么一单一份：bug 单原来群里一条不发，产品只能在 bug 表里回，回在群里 bot 接不上
 *（aven 11-24 BUG-8378 / 8385「想办法接上」）。现在文件消息登记成这单的回执：对方在话题里回，网关按「话题根是本单回执 +
 * 本单挂着」认出来（lib/lark-control-channel resolveResumeTarget），把回复当补料续跑这单——一份文档只对一单，回复才锚得准。
 *
 * 只给「等别人给信息、前端还要改」的挂起（lib/lark-bug-waiting-note 判）；要别人改、前端不用改的走转交（改负责RD、去掉我），不发群。
 * 去向：只发项目群（任务 chatId 是群）；bug 单在别处一律静默，出口按 phase 放行这两种（lib/lark-group-exit exitHome）。
 * 同一单同一代只发一次（幂等键 = 任务 + 代次）。
 * 话题那句末行 cc 提单的 QA（bug 表「测试人员」列，aven 11-25）：产品怎么定 QA 要跟着知道，复测按新口径验。
 * 发完把话题 ID（omt_）带回去记到任务上（task.bugConfirmThreadId）：断网 / 合盖期间对方在话题里回，开盖补拉按任务话题补，
 * bug 单的任务本身没有 threadRootId，不记就补不到（aven 11-25 BUG-8382：Lena 19:43 断网时回的，一直没续跑）。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { replyKeyFor, sendFileReply, sendReply } from './lark-group-exit.mjs'
import { BUG_GROUP_PHASES, isGroupConversation, threadUnderSent } from './lark-outbound-routes.mjs'
import { BUGTABLE_FIELD_DEFAULTS, readBugMetaFromText } from './lark-bugtable-parse.mjs'
import { bugRecordLink, readRecordFields } from './lark-bug-record-io.mjs'
import { runLarkCli } from './lark-cli.mjs'

export const BUG_CONFIRM_PHASES = Object.freeze({ file: 'bug_confirm_file', ask: 'bug_confirm' })
if (!Object.values(BUG_CONFIRM_PHASES).every((phase) => BUG_GROUP_PHASES.has(phase))) throw new Error('BUG_CONFIRM_PHASES 要在 lib/lark-outbound-routes BUG_GROUP_PHASES 里放行')

const localDate = (now) => {
  const d = new Date(now)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const titleOf = (task) => String(task?.text || '').match(/^修复：Lark bug 表(?:验退|待处理)项 \[(.*)\]$/m)?.[1]?.trim() || ''

/** 文档正文（纯函数）：标题、为了解决哪个 bug + bug 链接（aven 11-24）、现状一段、要对方定的事逐条加粗。 */
export const bugConfirmMarkdown = ({ task, outcome = {}, who = '', link = null, now = Date.now() }) => {
  const meta = readBugMetaFromText(task?.text)
  const bugNo = meta.bugNo || task?.recordId || ''
  const blockers = (Array.isArray(outcome.blockers) ? outcome.blockers : []).map((b) => String(b || '').trim()).filter(Boolean)
  return [
    `# ${[task?.project, bugNo].filter(Boolean).join(' ')} 待确认（${localDate(now)}）`,
    '',
    `这份文档是为了解决 bug ${bugNo}${titleOf(task) ? `「${titleOf(task)}」` : ''}${meta.severity ? `（${meta.severity}）` : ''}。`,
    link ? `bug 链接：${link}` : null,
    '',
    String(outcome.summary || '').trim(),
    '',
    `需要${who ? ` ${who} ` : ''}定：`,
    '',
    ...blockers.map((b, i) => `${i + 1}. **${b.replace(/\*\*/g, '')}**`),
    '',
    '直接在这个话题里回就行，定了前端当天改。',
  ].filter((line) => line !== null).join('\n').replace(/\n{3,}/g, '\n\n')
}

/** 这条 bug 的测试人员（提单的 QA）→ [{ id, name }]；读不到返回 []（不挡发送）。 */
export const bugTestersOf = async ({ config = {}, recordId, run }) => {
  const bug = config.bugTable || {}
  const field = bug.testerField || BUGTABLE_FIELD_DEFAULTS.testerField
  if (!bug.appToken || !bug.tableId || !recordId) return []
  const read = await readRecordFields({ bug, recordId, fields: [field], run })
  if (!read.ok) return []
  return (Array.isArray(read.values[field]) ? read.values[field] : []).filter((p) => p?.id).map((p) => ({ id: p.id, name: p.name || p.en_name || '' }))
}

/**
 * 话题那句的草稿（纯函数）：带上这单是什么（bug 编号 + 标题）、要对方定的每一条问题，末行 cc QA。
 * 出口按 aven 的说话方式把它改写成一两行人话再发（阶段表 bug_confirm voice=ask，lib/lark-voice；aven 11-27：不套
 * 「待确认：<需求号> <bug 编号>，有 N 个问题需要你定一下 / 每条都写了现状，直接在这里回就行，多谢~」这类模板）。
 * 改写没成时发的就是这份草稿，所以草稿本身也只写这单的实际内容。blockers：要对方定的问题（每条最多留 120 字，前 4 条）。
 */
export const bugConfirmAskText = ({ task, blockers = [], cc = [] }) => {
  const bugNo = readBugMetaFromText(task?.text).bugNo || task?.recordId || ''
  const asks = blockers.map((b) => String(b || '').trim().replace(/\s+/g, ' ')).filter(Boolean)
  const shown = asks.slice(0, 4).map((b) => (b.length > 120 ? `${b.slice(0, 120)}…` : b))
  const subject = [bugNo, titleOf(task) ? `「${titleOf(task).slice(0, 60)}」` : ''].filter(Boolean).join(' ')
  return [
    `${subject || '这单'}要你定一下：${asks.length === 1 ? shown[0] : `有 ${asks.length} 处`}`,
    ...(asks.length > 1 ? shown.map((b, i) => `${i + 1}. ${b}`) : []),
    asks.length > shown.length ? `还有 ${asks.length - shown.length} 条在文档里。` : null,
    '文档里每条写了现在的做法和我打算怎么改，在这回我就行。',
    cc.length ? `cc ${cc.map((p) => `@${p.name}`).join(' ')}` : null,
  ].filter(Boolean).join('\n')
}

/**
 * 发一份待确认文档到项目群并在话题里 @ people（[{ id, name }]）。返回 { ok, fileMessageId, messageId, reason }。
 * deps：sendFileReply / sendReply / now 可注入（单测）。
 */
/** 消息所在话题的 ID（omt_）；不在话题里 / 读不到返回 null。 */
export const messageThreadId = async (messageId, { run = runLarkCli } = {}) => {
  if (!messageId) return null
  const result = await run(['im', '+messages-mget', '--message-ids', messageId, '--format', 'json'])
  if (result.code !== 0) return null
  try {
    const id = JSON.parse(result.stdout).data?.messages?.[0]?.thread_id
    return String(id || '').startsWith('omt_') ? id : null
  } catch {
    return null
  }
}

export const sendBugConfirmDoc = async ({ config = {}, store, task, outcome = task?.outcome || {}, people = [], deps = {} }) => {
  const blockers = (Array.isArray(outcome.blockers) ? outcome.blockers : []).filter((b) => String(b || '').trim())
  if (!people.length || !blockers.length) return { ok: false, reason: '没有要问的人 / 问题' }
  if (!isGroupConversation(task)) return { ok: false, reason: '这单不在项目群（bot 不在群里 / 没有项目号），不发' }
  const now = (deps.now || Date.now)()
  const who = people.map((p) => p.name).filter(Boolean).join('、')
  const bugNo = readBugMetaFromText(task.text).bugNo || task.recordId
  const key = replyKeyFor(task, 'bcd')
  const dir = mkdtempSync(join(tmpdir(), 'lark-bug-confirm-'))
  let file
  try {
    const upload = join(dir, `待确认-${task.project || '需求'}-${bugNo}-${localDate(now)}.md`)
    const link = await (deps.recordLink || bugRecordLink)({ config, recordId: task.recordId }).catch(() => null)
    writeFileSync(upload, `${bugConfirmMarkdown({ task, outcome, who, link, now })}\n`)
    file = await (deps.sendFileReply || sendFileReply)({ config, store, task, phase: BUG_CONFIRM_PHASES.file, filePath: upload, idempotencyKey: `${key}f`, deps })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  if (!file?.ok) return { ok: false, reason: `文件没发出去：${file?.reason || '?'}` }
  // cc 提单的 QA（aven 11-25）：已经在被问名单里的、我自己不重复；没名字的 cc 不了（行首补 @ 会变成被问的人），跳过。
  const me = config.bugTable?.myOpenId || config.notifyOpenId
  const asked = new Set(people.map((p) => p.id))
  const testers = await (deps.testersOf || bugTestersOf)({ config, recordId: task.recordId }).catch(() => [])
  const cc = [...new Map(testers.filter((p) => p.name && p.id !== me && !asked.has(p.id)).map((p) => [p.id, p])).values()]
  const text = bugConfirmAskText({ task, blockers, cc })
  const mentions = [...people, ...cc].map((p) => ({ name: p.name, openId: p.id }))
  const sent = await (deps.sendReply || sendReply)({ config, store, task: threadUnderSent(task, file), phase: BUG_CONFIRM_PHASES.ask, text, mentions, idempotencyKey: key, headline: true, deps })
  const threadId = sent?.ok ? await (deps.threadIdOf || messageThreadId)(file.messageId).catch(() => null) : null
  return sent?.ok ? { ok: true, fileMessageId: file.messageId, messageId: sent.messageId, threadId, reason: null } : { ok: false, fileMessageId: file.messageId, reason: sent?.reason || '话题里那句没发出去' }
}
