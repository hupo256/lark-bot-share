/**
 * 「发 pre」的真实 IO（负责人身份 --as user：模板、草稿、收件箱都在 aven 的邮箱里）。流程与判断在 lib/lark-pre-release.mjs。
 * 网关（盯构建卡 → 存草稿、盯 OPS 回信）与 worker / 命令行（负责人确认后发草稿）共用。run 可注入（单测不碰真 lark-cli）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runLarkCli } from './lark-cli.mjs'
import { PRE_MAIL_TEMPLATE_NAME } from './lark-pre-release.mjs'

const parseJson = (text) => {
  const raw = String(text || '')
  const start = raw.indexOf('{')
  try {
    return start >= 0 ? JSON.parse(raw.slice(start)) : null
  } catch {
    return null
  }
}
const asUser = (run) => (args, options = {}) => run(args, { ...options, identity: 'user' })

/** 按名字读模板（每次现读：模板是唯一一份，改了立即生效）。返回模板对象（含 template_id / subject / template_content / tos / ccs）。 */
export const loadPreMailTemplate = async ({ run = runLarkCli, name = PRE_MAIL_TEMPLATE_NAME } = {}) => {
  const user = asUser(run)
  const list = parseJson((await user(['mail', 'user_mailbox.templates', 'list', '--params', JSON.stringify({ user_mailbox_id: 'me' }), '--format', 'json'])).stdout)
  const items = list?.data?.items || list?.data?.templates || []
  const hit = items.find((item) => String(item.name || '').trim() === name)
  if (!hit) throw new Error(`邮箱里没有模板「${name}」`)
  const got = parseJson((await user(['mail', 'user_mailbox.templates', 'get', '--params', JSON.stringify({ user_mailbox_id: 'me', template_id: hit.template_id }), '--format', 'json'])).stdout)
  const template = got?.data?.template || got?.data
  if (!template?.template_content) throw new Error(`模板「${name}」读不到正文`)
  return template
}

// 模板收件人 → --to / --cc 的值（带显示名：「sysops <sysops@ops.example.com>」）
const addressArgs = (flag, list) => (Array.isArray(list) ? list : []).filter((item) => item?.mail_address)
  .flatMap((item) => [flag, item.name && item.name !== item.mail_address ? `${item.name} <${item.mail_address}>` : item.mail_address])

/**
 * 存草稿：收件 / 抄送取自模板（to / cc 传模板的 tos / ccs），主题与正文用本次的。返回 { draftId } 或 { draftId: null, reason }。
 * 不用 --template-id：它会把模板原正文接在 --body 后面（11-13 PR-02263 首发邮件末尾多了一整份模板原文），正文已由 buildPreMail 从模板生成。
 * from：发件地址（config.preRelease.from）。PRE 邮件历来用别名 aven.t@corp.example.com 发（10-09 PR-02233），
 * 不传就是邮箱主地址 @mail.example.com（11-13 PR-02263 首发就这样发错了地址）。
 */
export const createPreMailDraft = async ({ subject, html, to = [], cc = [], from = null, run = runLarkCli }) => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-pre-mail-'))
  try {
    writeFileSync(join(dir, 'body.html'), html)
    if (!addressArgs('--to', to).length) return { draftId: null, reason: '模板里没有收件人' }
    const result = await asUser(run)(['mail', '+draft-create', ...addressArgs('--to', to), ...addressArgs('--cc', cc), '--subject', subject, '--body-file', './body.html', ...(from ? ['--from', from, '--mailbox', 'me'] : []), '--format', 'json'], { cwd: dir })
    const out = parseJson(result.stdout)
    const draftId = out?.data?.draft_id || out?.data?.draft?.draft_id || out?.draft_id || null
    return draftId ? { draftId } : { draftId: null, reason: `${result.stderr || result.stdout || ''}`.trim().slice(-300) || '没拿到草稿 ID' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** 发草稿（负责人确认后）。 */
export const sendPreMailDraft = async ({ draftId, run = runLarkCli }) => {
  const result = await asUser(run)(['mail', '+draft-send', '--draft-id', String(draftId), '--yes', '--format', 'json'])
  const out = parseJson(result.stdout)
  // lark-cli 结果是 { code, stdout, stderr }（不是 status；11-13 首发因读 status 把发成功误报成失败）。
  // 以输出为准：出现「sent draft」且没有「failed draft」才算发出；退出码非 0 但输出说发了也算发出（避免误报后重发）。
  const text = `${result.stdout || ''}\n${result.stderr || ''}`
  const ok = /\bsent draft\b/i.test(text) ? !/\bfailed draft\b/i.test(text) : result.code === 0 && out?.ok !== false
  return ok ? { ok: true } : { ok: false, reason: `${result.stderr || result.stdout || ''}`.trim().slice(-300) || '发送失败' }
}

/** 收件箱按关键字（项目号）搜，交给 findOpsReplies 按主题 / 发件人 / 时间筛。 */
export const searchInbox = async ({ query, run = runLarkCli }) => {
  const result = await asUser(run)(['mail', '+triage', '--query', String(query).slice(0, 50), '--filter', JSON.stringify({ folder: 'INBOX' }), '--max', '50', '--format', 'json'])
  return parseJson(result.stdout)?.messages || []
}

/** 一封邮件的正文纯文本（认 OPS 回信是不是「處理中」用）；读不到返回 null。 */
export const readMailText = async ({ messageId, run = runLarkCli }) => {
  if (!messageId) return null
  const result = await asUser(run)(['mail', '+message', '--message-id', String(messageId), '--format', 'json'])
  const out = parseJson(result.stdout)
  const data = out?.data || out
  const text = data?.body_plain_text ?? data?.body_preview
  return typeof text === 'string' ? text : null
}

/** 网关 deploy-watch 的 pre 依赖。opsFrom：config.preRelease.opsFrom（正则源串）可覆盖默认的 @ops.example.com。 */
export const gatewayPreDeps = ({ config = {}, run = runLarkCli } = {}) => ({
  loadTemplate: () => loadPreMailTemplate({ run }),
  createDraft: ({ subject, html, to, cc }) => createPreMailDraft({ subject, html, to, cc, from: config.preRelease?.from || null, run }),
  // 草稿存好直接发（aven 11-23：跑了一段时间预览都没问题，不再等「发 pre 邮件」）
  sendDraft: (draftId) => sendPreMailDraft({ draftId, run }),
  searchMails: ({ query }) => searchInbox({ query, run }),
  readMail: (messageId) => readMailText({ messageId, run }),
  ...(config.preRelease?.opsFrom ? { opsFrom: new RegExp(config.preRelease.opsFrom, 'i') } : {}),
})
