/**
 * 接口阻塞的群消息（aven 11-13「之后对接接口有阻塞的问题，就用这个格式发群消息」，样板：PR-02374 dev 4027 报 160002）：
 *   ① 报错截图单发成一条图片消息（以它开话题）；
 *   ② 在这条图的话题里回一条：第一行加粗「@相关人 <AI 写的一句人话：哪一步卡住了、报什么>」（话题收起时的摘要就是这行），下面是说明
 *      （现象一句、操作 / 请求 / 返回 / 复现、要对方确认什么）。
 * 形式和首行怎么写只有一份：~/.ai-rules/rules/lark-outbound.md「接口联调阻塞：截图 + 话题」一节（提示词指给 AI 读，lib/lark-outbound-rules 核这一节还在，aven 11-14）；首行没有固定话术（aven 11-27）。这一节读不到就不发、返回规则缺失。
 * 数据来自结果顶层 apiBlocker（lib/lark-api-doc-shape：校验、规整）。没有截图 / 截图发不出去就把那条回在原消息下。
 * 只在对接主流程做不下去时发（aven 11-13：任务停在 blocked / waiting_confirmation；做完了的、复测里发现的不发）；
 * 且只在群里的任务发：私信发起的、部署后复测（结论只私信）、bug 表的单（静默）不发群——哪类任务、哪个状态能用这个形式看去向表
 *（lib/lark-outbound-routes.mjs 的 apiBlocker 列）。
 */

import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'

import { normalizeApiBlocker } from './lark-api-doc-shape.mjs'
import { replyKeyFor, sendFileReply, sendReply } from './lark-group-exit.mjs'
import { FORM_PHASES, kindAllowsForm, threadUnderSent } from './lark-outbound-routes.mjs'
import { loadOutboundPhrases, outboundRuleGap } from './lark-outbound-rules.mjs'
import { keepRole } from './lark-people.mjs'

const IMAGE_EXT_RE = /^\.(png|jpe?g|webp)$/i
const IMAGE_MAX_BYTES = 10 * 1024 * 1024

// 首行就是 AI 写的那句（title，一句人话：哪一步卡住了、报什么）；代码不再加「联调阻塞：」前缀（aven 11-27：发群的话不套模板）。@ 由 sendReply 按 mentions 加在最前。
export const apiBlockerText = (blocker) => `${blocker.title}\n${blocker.detail}`

// 能发的截图：存在、是图片、不超过 10MB。
const usableScreenshot = (path) => {
  try {
    return Boolean(path) && IMAGE_EXT_RE.test(extname(path)) && existsSync(path) && statSync(path).size <= IMAGE_MAX_BYTES
  } catch {
    return false
  }
}

// 返回 null（没有 apiBlocker / 这单不发群）或 { ok, text, messageId, imageMessageId, reason }；同一任务同一代次发过就不重发（回执重试）。
// resolveMentions(names, title) → [{ name, openId }]（lark-delivery 传 lib/lark-people resolveAskTargets：点名的 + 那句话里提到的认识的人）。
// 状态那一层（停下来才发）由 lark-delivery 按格子判；这里不看状态，只看这类任务整行许不许用这个形式。
export const deliverApiBlocker = async ({ config = {}, store, task, outcome, resolveMentions = () => [], deps = {} }) => {
  const blocker = normalizeApiBlocker(outcome?.apiBlocker)
  if (!blocker || !kindAllowsForm(task, 'apiBlocker')) return null
  const phrases = (deps.outboundPhrases || loadOutboundPhrases)()
  const gap = outboundRuleGap(phrases, { apiBlocker: true })
  if (gap) return { ok: false, ruleMissing: true, text: '', messageId: null, imageMessageId: null, reason: `规则缺失：${gap}` }
  const sentKey = replyKeyFor(task, 'apib')
  const text = apiBlockerText(blocker)
  if (task.apiBlockerSent?.key === sentKey) return { ok: true, text, messageId: task.apiBlockerSent.messageId || null, imageMessageId: task.apiBlockerSent.imageMessageId || null, reason: null, repeated: true }
  let image = null
  if (usableScreenshot(blocker.screenshot)) {
    // lark-cli 只认 cwd 相对路径：复制成临时文件发，发完即删；原截图不动。
    const dir = mkdtempSync(join(tmpdir(), 'lark-api-blocker-'))
    try {
      const upload = join(dir, `api-blocker${extname(blocker.screenshot).toLowerCase()}`)
      copyFileSync(blocker.screenshot, upload)
      // 截图走出口 sendFileReply（去向表的最后一道防线 + 发件簿 + 回执），不自己往 task.chatId 发。
      image = await sendFileReply({ config, store, task, phase: 'api_blocker_image', filePath: upload, image: true, idempotencyKey: `${sentKey}i`, deps })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  // 联调阻塞只 @ 后端（lib/lark-people keepRole，aven 12-01）。
  const { kept: mentions, dropped } = keepRole({ mentions: (await resolveMentions(blocker.askTo, blocker.title)).filter((m) => m?.openId), role: '后端', project: task.project || null, config })
  if (dropped.length) console.warn(`[lark-gateway] ${task.id || '?'} 联调阻塞不 @ 非后端：${dropped.map((d) => `${d.name}（${d.role}）`).join('、')}`)
  // 有图：回在图的话题里（去向表 threadUnderSent）；没图：照常回原消息。
  const target = image?.ok && image.messageId ? threadUnderSent(task, image) : task
  const sent = await sendReply({ config, store, task: target, phase: FORM_PHASES.apiBlocker, text, mentions, idempotencyKey: sentKey, headline: true, deps })
  if (!sent.ok) return { ok: false, held: Boolean(sent.held), text, messageId: null, imageMessageId: image?.messageId || null, reason: sent.reason }
  task.apiBlockerSent = { key: sentKey, messageId: sent.messageId || null, imageMessageId: image?.messageId || null }
  store?.upsert?.(task)
  return { ok: true, text, messageId: sent.messageId, imageMessageId: image?.messageId || null, reason: image && !image.ok ? `截图没发出去：${image.reason || '未知'}` : null }
}
