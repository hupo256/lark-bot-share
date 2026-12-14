/**
 * 负责人私信会话的材料（docs/plan/plan-principal-session-2026-12-10.md）：他这条原话、引用的那条、最近的私信、附件、规则原文、权限。
 * 全部读本机（消息镜像、发件簿、任务目录、~/.ai-rules），不打接口；提示由 lib/lark-principal-session-prompt 拼。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { executorPermissions } from './lark-executor-sandbox.mjs'
import { headline } from './lark-human-text.mjs'
import { judgmentRuleGap, loadJudgmentText } from './lark-judgment-rules.mjs'
import { mirrorLookup, readMirrorChat } from './lark-msg-mirror.mjs'
import { replyRulesBlock } from './lark-outbound-rules.mjs'
import { BUG_RECORD_TOOL, ENV_LOGIN_TOOL, ENV_VERSION_TOOL, larkBotRoot, larkMsgMirrorDir, larkTasksDir, prdCacheRoot, worktreesDir } from './lark-paths.mjs'
import { loadVoiceExamples, loadVoiceGuide, pickFixedExamples, voiceBlocks } from './lark-voice.mjs'

export const DM_LINES = 25
const LINE_MAX = 900
const QUOTED_MAX = 4000

export const defaultScripts = (dir = join(larkBotRoot, 'scripts')) => Object.fromEntries(['say', 'dm', 'chat', 'people'].map((name) => [name, join(dir, `lark-${name}.mjs`)]))

const pad2 = (n) => String(n).padStart(2, '0')
const stamp = (ms) => {
  const d = new Date(ms)
  return Number.isFinite(d.getTime()) ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` : ''
}
const clip = (text, max) => {
  const value = String(text || '').trim()
  return value.length > max ? `${value.slice(0, max)}…（后面还有 ${value.length - max} 字）` : value
}
const speakerOf = (record) => (record.st === 'app' ? 'bot' : 'aven')
const dmLine = (record) => `${stamp(record.ct)} [${record.id}] ${speakerOf(record)}${record.reply_to ? `（回 ${record.reply_to}）` : ''}：${clip(record.content, LINE_MAX)}`

// 和 aven 的私信在镜像里分两处：会话 id（oc_…，收到的）和他的 open_id（ou_…，bot 主动私信时按收件人记的）。合起来去重、按时间排。
export const readDmRecords = ({ chatIds, beforeMs, sinceMs = 0, limit = DM_LINES, exclude = [], read = readMirrorChat, dir }) => {
  const skip = new Set(exclude)
  const rows = new Map()
  for (const chatId of new Set(chatIds.filter(Boolean))) {
    for (const record of read({ chatId, beforeMs, limit: limit + skip.size, dir })) {
      if (record.content && !record.recalled && record.ct > sinceMs && !skip.has(record.id) && !rows.get(record.id)?.reply_to) rows.set(record.id, record)
    }
  }
  return [...rows.values()].sort((a, b) => a.ct - b.ct).slice(-limit)
}

// 对话包拼进 task.text 的块（lib/lark-conversation-bundle，块头是代码写的）：之前的消息和引用另有来源，不从这里取；话题补充（他之后并进来的话）要带上。
const DROPPED_BLOCK_RE = /^【(?:被引用消息|本条 @|本条|群里这条之前的消息|话题其它回复)】/
export const splitTaskText = (text) => {
  const value = String(text || '')
  const at = value.search(/(?:^|\n\n)【本条 @】/)
  const own = (at >= 0 ? value.slice(at).trimStart().replace(/^【本条 @】/, '') : value).split(/\n\n【/)[0].trim()
  const quoted = value.startsWith('【被引用消息】') ? value.slice(0, at >= 0 ? at : undefined).replace(/^【被引用消息】[^\n]*\n?/, '').trim() : ''
  const extras = value.split(/\n\n(?=【)/).slice(1).filter((block) => !DROPPED_BLOCK_RE.test(block))
  return { own, quoted, extras }
}

const readTask = ({ id, dir }) => {
  const path = join(dir, `${id}.json`)
  if (!/^[\w-]+$/.test(id || '') || !existsSync(path)) return null
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

const quotedOf = ({ quoted, lookup, textQuoted, tasksDir }) => {
  if (!quoted?.messageId) return null
  const record = lookup(quoted.messageId)
  const task = quoted.taskId ? readTask({ id: quoted.taskId, dir: tasksDir }) : null
  return {
    messageId: quoted.messageId,
    from: record ? speakerOf(record) : '',
    at: record ? stamp(record.ct) : '',
    text: clip(record?.content || quoted.text || textQuoted, QUOTED_MAX),
    task: task ? { id: task.id, status: task.status, project: task.project || null, chat: task.chatName || null, title: clip(headline(task), 80) } : null,
  }
}

/** 规则原文和说话方式；抽不到 = 规则缺失，抛错（这一趟退回老路，不拿旧口径顶）。 */
export const loadSessionRules = () => {
  const judgment = loadJudgmentText()
  const gap = judgmentRuleGap(judgment)
  if (gap) throw new Error(`判断标准缺失：${gap}`)
  return {
    judgment: judgment.text,
    replyRules: replyRulesBlock({ parts: ['core', 'detail'] }),
    voice: voiceBlocks({ guide: loadVoiceGuide(), fixedExamples: pickFixedExamples({ examples: loadVoiceExamples() }) }),
  }
}

/** buildPrincipalSessionPrompt 的 context。sinceMs：续的会话上次看到哪条私信为止；新开的传 0。 */
export const collectSessionContext = ({ task, quoted = null, sinceMs = 0, exclude = [], localConfig = {}, scripts = defaultScripts(), draftDir, rules = loadSessionRules(), mirrorDir = larkMsgMirrorDir, tasksDir = larkTasksDir }) => {
  const atMs = Date.parse(task.messageCreatedAt || task.createdAt || '') || Date.now()
  const chatIds = [task.chatId, localConfig.notifyOpenId]
  const lookups = chatIds.filter(Boolean).map((chatId) => mirrorLookup({ chatId, dir: mirrorDir }))
  const lookup = (id) => lookups.map((find) => find(id)).find(Boolean) || null
  const parts = splitTaskText(task.text)
  // 原话优先取镜像里的整条：他粘来的内容常带【…】，按块头切会切掉一截。
  const own = lookup(task.messageId || task.id)?.content || parts.own
  return {
    scripts,
    tools: { bugRecord: BUG_RECORD_TOOL, envVersion: ENV_VERSION_TOOL, envLogin: ENV_LOGIN_TOOL },
    paths: { mirror: mirrorDir, tasks: tasksDir, prdCache: prdCacheRoot, worktrees: worktreesDir },
    ...rules,
    atMs,
    at: stamp(atMs),
    own,
    supplements: parts.extras.filter((block) => !own.includes(block)),
    quoted: quotedOf({ quoted, lookup, textQuoted: parts.quoted, tasksDir }),
    lines: readDmRecords({ chatIds, beforeMs: atMs, sinceMs, exclude: [task.messageId || task.id, ...exclude], dir: mirrorDir }).map(dmLine),
    attachments: task.attachments || [],
    draftDir,
  }
}

const LARK_READ = ['docs +fetch', 'im +chat-messages-list', 'im +messages-mget', 'im +messages-search', 'im +threads-messages-list', 'drive +inspect', 'drive +list-comments']
/**
 * 这段会话比分析阶段多放行的（execAiExecutor principal 参数）：几个本仓脚本、飞书只读、自己的草稿目录可写、worktree 可读。
 * 拒绝清单沿用改码执行器那份（凭据读不到、~/.claude / ai-rules / bot 代码改不了、发版和撤回脚本不许跑），只去掉「不许碰飞书脚本」那几条——
 * 放开哪些由白名单说了算（dontAsk：没列的一律拒）。业务仓没有写权限。
 * dmChatId = 他和 bot 的私信会话：不许 --chat 往这里发——那是从他账号发给 bot，bot 会当成他又下了一条指示；给他看的走 --principal。
 */
export const sessionPermissions = ({ scripts = defaultScripts(), draftDir, dmChatId = null }) => ({
  allow: [
    ...Object.values(scripts).map((path) => `Bash(node ${path}:*)`),
    ...LARK_READ.map((command) => `Bash(lark-cli ${command}:*)`),
    `Edit(/${draftDir}/**)`,
    `Read(/${worktreesDir}/**)`,
  ],
  dirs: [draftDir],
  settings: JSON.stringify({ permissions: { deny: executorPermissions().deny.filter((rule) => !/^Bash\((?:lark-cli|node \*lark-(?:say|dm|chat)\.mjs)/.test(rule)).concat(dmChatId ? [`Bash(node *lark-say.mjs*${dmChatId}*)`] : []) } }),
})
