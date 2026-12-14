/**
 * 审批群转发邮件：审批邮件助手的读群权限批下来之前，由 Aven.bot 代跑（aven 11-24「管理员审批没完成前，让 aven.bot 代劳吧……
 * 后期管理员审批通过了，再切过来，让助手自己做」）。
 *
 * 逻辑只有一份：packages/mail-relay/forwarded.mjs（分类、样本台账、评分器、定时拉群）。这里只换三样：
 *   · 调用器：lark-bot 的 runLarkCli（Aven.bot 机器人身份，它本来就有「获取群组中所有消息」）；
 *   · 回话：走出口 sendChatNote（phase mail_score，回在那张转发卡的话题里）；被出口闸拦下（gated）也算处理过，免得每轮重试；
 *   · 私信：走出口 sendPrincipalNote（kind forwarded_mail）。
 * 台账 runtime/lark-forwarded-mail.json（和审批邮件助手的同一格式）：切过去时拷成 Mac mini 的 ~/.config/mail-relay/forwarded-mail.json，
 * 再把这里的 forwardedMail.enabled 关掉、助手那边打开（since 取这里关掉的时刻），已回过的按 message_id 去重不会重回。
 *
 * 配置（runtime/lark-bot.local.json）：forwardedMail: { enabled: true, chatId: "oc_…", forwarderOpenIds: ["ou_…（Aven.bot 应用下的）"], minSamples?, pollMs?, since? }
 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { fileForwardedIo, startForwardedMail, validateForwarded } from '../packages/mail-relay/forwarded.mjs'
import { runLarkCli } from './lark-cli.mjs'
import { sendChatNote, sendPrincipalNote } from './lark-group-exit.mjs'
import { larkRuntimeDir } from './lark-paths.mjs'

export const forwardedProxyLedgerPath = () => join(process.env.LARK_RUNTIME_DIR || larkRuntimeDir, 'lark-forwarded-mail.json')
export const validateForwardedProxy = (raw) => validateForwarded(raw, 'forwardedMail')

// 出口的返回 → 包里 handler 要的 { ok, reason }：发出去了或被出口闸有意拦下（gated）都算处理过。
export const exitReplyOutcome = (sent) => ({ ok: Boolean(sent?.ok || sent?.gated), reason: sent?.reason || null })

export const startForwardedMailProxy = ({ config = {}, store = null, deps = {} }) => {
  const raw = config.forwardedMail
  if (!raw || raw.enabled !== true) return { stop: () => {}, observe: () => null }
  const send = deps.sendChatNote || sendChatNote
  const principal = deps.sendPrincipalNote || sendPrincipalNote
  return startForwardedMail({
    relay: { forwarded: raw },
    run: deps.run || ((args, options) => runLarkCli(args, options)),
    io: deps.io || fileForwardedIo(forwardedProxyLedgerPath()),
    schedule: deps.schedule,
    logTag: '[lark-gateway]',
    reply: async ({ messageId, text }) =>
      exitReplyOutcome(await send({
        config, store, phase: 'mail_score', text, idempotencyKey: `fwdmail-${messageId}`.slice(0, 50),
        chat: { chatId: raw.chatId, chatType: 'group', messageId, inThread: true },
      })),
    notify: async (text) => Boolean((await principal({ config, store, text, kind: 'forwarded_mail', idempotencyKey: `fwdmail-note-${createHash('sha1').update(text).digest('hex').slice(0, 24)}` }))?.ok),
  })
}
