/**
 * 审批群里领导转发的邮件：分类、攒样本、有规则就打分（Nora 11-20「将 Nora 老板转发到这个群的邮件都捞出来学习一下，尝试分类，
 * 并制定对应的评分规则（对应的分类少于 10 封，则继续收集）。之后 Nora 转发到这个群的邮件，都要对其进行评分」）。
 *
 * 11-24 从 lark-bot 挪到「审批邮件助手」（aven：「aven.bot 怎么做起了邮件审批的工作，这不对」）：审批邮件归审批邮件助手，
 * 话题里回话用它的机器人身份。这些转发来的（云电脑文件导出、阿里云 RDP 加白 / 权限、WARP 账号……）走 devcto 邮件组，
 * aven 收件箱里没有，只能从群里那张「邮件转发卡片」读。
 *
 * 收法：机器人身份每 pollMs（默认 90 秒）拉一次群消息（aven 11-24 定 90 秒；+chat-messages-list，要应用有「获取群组中所有消息」权限）。
 *   不开 im 事件长连接：同一应用已有 mail +watch 一条长连接，再开一条飞书会在两条间分流事件、各丢一部分（engine.mjs 头注释 11-02 实测）。
 *   从上次拉成功的时刻往前多看 10 分钟（create_time 只到分钟），样本台账按 message_id 去重。首次启用从 forwarded.since 开始（没写就从现在）。
 * 触发只凭结构：配置的群 + 配置的转发人（这个应用下的 open_id）发的 interactive 消息，卡片是飞书邮件转发卡。
 *   卡片正文从消息详情接口取（列表接口拍平的会被截断，11-20 Marlow 那封截在发件人一半）。
 * 一类满 minSamples（默认 3，Nora 11-24）封还没有评分器：私信 notifyOpenId 一次（同一类只说一次），在 lark-bot 仓里定好评分器、发布后开始打分。
 * 审批邮件助手的读群权限批下来之前由 Aven.bot 代跑同一份（lib/lark-forwarded-mail-proxy.mjs，aven 11-24）：调用器 / 回话 / 私信由调用方注入。
 *
 * 配置 mailRelay.forwarded：{ enabled, chatId: "oc_…", forwarderOpenIds: ["ou_…"], minSamples?: 3, pollMs?: 90000, stateFile?: "forwarded-mail.json", since?: ISO }
 * 认不出类别的（aven 11-24 缺口 1）：从主题取申请名（去掉方括号标签和日期后最后一个「…申请」）当临时类别 newType 计数，回话带进度，
 *   第一封私信 aven「来了新类型」、满 minSamples 再私信「可以定规则」；定规则时在 FORWARDED_MAIL_CLASSES 加一行，启动时台账里的旧样本按新类别重归（reclassifySamples）。
 *   主题里连「…申请」都取不出的：回「没认出」、每封私信 aven。
 * 台账（stateFile，按 baseDir 解析）：{ cursor, samples: [{ messageId, at, forwarder, cls, newType?, subject, body, from, sentAt, replied }], skipped: [message_id],
 *   notified: { [类别 id | new:申请名 | first:new:申请名 | unknown:消息 id]: at } }
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import { replyBugsUnderCard } from './bug-lookup.mjs'
import { larkCallFailed, replyMarkdown, runLarkCli, sendMarkdown } from './lark.mjs'
import { cleanSubject, isOlChainupOps } from './scorers/ol-combined.mjs'
import { hasOlSubject } from './scorers/ol-release.mjs'
import { FORWARDED_MAIL_SCORERS } from './scorers/forwarded.mjs'

// Nora 11-24「帮我收集 3 份就可以开始做样本」（11-20 原来是 10 封）
export const FORWARDED_MAIL_MIN_SAMPLES = 3
export const FORWARDED_POLL_MS = 90_000
export const FORWARDED_POLL_OVERLAP_MS = 10 * 60_000
export const FORWARDED_STATE_FILE = 'forwarded-mail.json'
const KEEP_SKIPPED = 300
const LIST_MAX_PAGES = 20
const SOFT_HYPHEN = /­/g
const clean = (value) => String(value || '').replace(SOFT_HYPHEN, '').replace(/\s+/g, ' ').trim()

// ── 类别 ─────────────────────────────────────────────
// 先看正文是不是某类的固定申请表单（form），是就按表单定——表单比主题可靠（11-24 Dustin 那封主题写成【CHAINUP】【ONLINE】【RDP】导出成交纪录，
// 正文是云电脑文件导出申请表，原来按主题前缀归进 CHAINUP 操作申请、用错规则打分，文件导出也少算一封）；
// 再按主题依次找第一个命中的，主题都不中再按正文找（Sylvia 11-16 那封主题只写了「[公共环境]」，正文是「协助配置加白」）。
// form 只放表单里固定的那句话：11-24 对过 43 封样本 + CHAINUP 10 封范本，命中的全和原类别一致。
// 新增一类：在这里加一行（id 一旦定了别改，样本台账和评分器都按它记）。
export const FORWARDED_MAIL_CLASSES = Object.freeze([
  // 正文像发版（有上线参与人表或 PROD-TAG）的不算操作申请，和收件箱 OL 路由同一个判定（isChainupOpsMail，11-24）
  { id: 'chainup-ops', label: 'CHAINUP 线上操作申请', subject: /[【[]\s*chainup\s*[】\]]/i, when: isOlChainupOps },
  // 主题带 OL 标签、又不是上面那种操作申请的：发版 / 补 K 线 / 合作方IM……按收件箱 ol-release 路由同一个评分器（aven 11-25 TR-02824「没认出」）。
  { id: 'ol-release', label: 'OL 上线申请', subject: /./, when: ({ subject }) => hasOlSubject(cleanSubject(subject)) },
  { id: 'file-export', label: '云电脑文件导出申请', subject: /文件导出/, form: /从以下云电脑中?导出文件/ },
  { id: 'whitelist', label: '加白申请', subject: /加白|白名单/, body: /配置加白|放行以下目的地址/, form: /放行以下目的地址/ },
  { id: 'permission', label: '权限申请', subject: /权限申请/ },
  { id: 'rdp-open', label: 'RDP 开通申请', subject: /RDP\s*开通/i },
  { id: 'vpn-account', label: 'WARP / OpenVPN 账号申请', subject: /WARP|OVPN|OpenVPN/i },
  { id: 'admin-open', label: '后台系统开通申请', subject: /后台.*开通|开通.*后台/ },
  { id: 'resource-add', label: 'RDP 资源添加申请', subject: /资源添加|增加.*资源/ },
])
export const OTHER_CLASS = Object.freeze({ id: 'other', label: '没认出类别' })

// 认不出类别时的临时类别名：主题去掉回复前缀、方括号标签、日期后，最后一个「…申请」或「…协助」（「[HQEX] 域名续费申请」→ 域名续费申请；
// aven 11-26：Scott「Sophos 策略调整协助」原来取不出名、只私信不计数）。取不出返回 null。
const SUBJECT_TAG = /[【[［][^】\]］]*[】\]］]/g
const SUBJECT_DATE = /\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d{8,9}|\d{1,2}[./]\d{1,2}/g
export const newTypeName = (subject) => {
  const cleaned = String(subject || '').replace(/^\s*(re|fw|fwd|回复|回覆|答复|转发|轉寄)\s*[:：]/i, '').replace(SUBJECT_TAG, ' ').replace(SUBJECT_DATE, ' ')
  const names = cleaned.match(/[\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z0-9&/· ]{0,18}(?:申请|协助)/g)
  return names ? names.at(-1).replace(/\s+/g, ' ').trim() : null
}
// 一封样本归到哪个桶：认得的类别按类别 id；认不出的按临时类别 new:申请名；申请名也取不出返回 null。
export const bucketOf = (sample) => {
  const cls = FORWARDED_MAIL_CLASSES.find((item) => item.id === sample?.cls)
  if (cls) return { key: cls.id, label: cls.label, cls, isNew: false }
  const name = sample?.newType ?? newTypeName(sample?.subject)
  return name ? { key: `new:${name}`, label: name, cls: OTHER_CLASS, isNew: true } : null
}

export const classifyForwardedMail = ({ subject, body }) =>
  FORWARDED_MAIL_CLASSES.find((cls) => cls.form?.test(String(body || '')))
  || FORWARDED_MAIL_CLASSES.find((cls) => cls.subject.test(String(subject || '')) && (!cls.when || cls.when({ subject, body })))
  || FORWARDED_MAIL_CLASSES.find((cls) => cls.body?.test(String(body || '')))
  || OTHER_CLASS

// ── 卡片解析 ─────────────────────────────────────────
// 两种形态都认：消息详情接口的 JSON（{ title, card_link, elements: [[{ tag: 'text', text }]] }），
// 和 lark-cli 拍平的文本（<card title="…">正文\n**发件人：**\n…\n**时间：**\n…</card>）。不是邮件转发卡返回 null。
const parseCardJson = (content) => {
  const title = clean(content?.title)
  const texts = (Array.isArray(content?.elements) ? content.elements.flat() : []).filter((el) => el?.tag === 'text').map((el) => String(el.text || ''))
  const fromAt = texts.findIndex((text) => text.trim() === '发件人：')
  const timeAt = texts.findIndex((text) => text.trim() === '时间：')
  const isMailLink = /\/client\/mail\//.test(String(content?.card_link?.url || ''))
  if (!title || fromAt < 0 || (!isMailLink && timeAt < 0)) return null
  return {
    subject: title,
    body: clean(texts.slice(0, fromAt).join(' ')),
    from: clean(texts.slice(fromAt + 1, timeAt > fromAt ? timeAt : fromAt + 2).join(' ')),
    sentAt: timeAt > fromAt ? clean(texts.slice(timeAt + 1).join('')) : null,
  }
}
const parseCardText = (text) => {
  const match = /<card title="([^"]*)">([\s\S]*?)\*\*发件人：\*\*([\s\S]*?)(?:\*\*时间：\*\*([\s\S]*?))?(?:<\/card>|$)/.exec(String(text || ''))
  if (!match || !clean(match[1])) return null
  return { subject: clean(match[1]), body: clean(match[2]), from: clean(match[3]), sentAt: match[4] ? clean(match[4]) : null }
}
export const parseForwardedMailCard = (rawContent) => {
  if (rawContent && typeof rawContent === 'object') return parseCardJson(rawContent)
  const text = String(rawContent || '').trim()
  if (text.startsWith('{')) {
    try {
      return parseCardJson(JSON.parse(text))
    } catch {
      return null
    }
  }
  return parseCardText(text)
}

// ── 配置 ─────────────────────────────────────────────
export const forwardedSettings = (relay) => {
  const raw = relay?.forwarded
  if (!raw || raw.enabled !== true || !raw.chatId || !Array.isArray(raw.forwarderOpenIds) || !raw.forwarderOpenIds.length) return null
  return {
    chatId: raw.chatId,
    forwarderOpenIds: raw.forwarderOpenIds,
    minSamples: Number(raw.minSamples) > 0 ? Number(raw.minSamples) : FORWARDED_MAIL_MIN_SAMPLES,
    pollMs: Number(raw.pollMs) > 0 ? Math.max(30_000, Number(raw.pollMs)) : FORWARDED_POLL_MS,
    stateFile: raw.stateFile || FORWARDED_STATE_FILE,
    since: raw.since || null,
  }
}
export const validateForwarded = (raw, prefix = 'mailRelay.forwarded') => {
  if (raw == null) return []
  if (typeof raw !== 'object' || Array.isArray(raw)) return [`${prefix} 必须是对象 { enabled, chatId, forwarderOpenIds, minSamples?, pollMs?, stateFile?, since? }`]
  const errors = []
  if (raw.enabled != null && typeof raw.enabled !== 'boolean') errors.push(`${prefix}.enabled 必须是 true / false`)
  if (!/^oc_\w+$/.test(String(raw.chatId || ''))) errors.push(`${prefix}.chatId 必须是群 chat_id（oc_ 开头）`)
  if (!(Array.isArray(raw.forwarderOpenIds) && raw.forwarderOpenIds.length && raw.forwarderOpenIds.every((id) => /^ou_\w+$/.test(String(id))))) {
    errors.push(`${prefix}.forwarderOpenIds 必须是非空的 open_id 数组（ou_ 开头，审批邮件助手这个应用下的）`)
  }
  if (raw.minSamples != null && !(Number.isInteger(raw.minSamples) && raw.minSamples > 0)) errors.push(`${prefix}.minSamples 必须是正整数`)
  if (raw.pollMs != null && !(Number.isFinite(raw.pollMs) && raw.pollMs > 0)) errors.push(`${prefix}.pollMs 必须是正数（毫秒）`)
  if (raw.stateFile != null && !(typeof raw.stateFile === 'string' && raw.stateFile.trim())) errors.push(`${prefix}.stateFile 必须是非空路径字符串`)
  if (raw.since != null && !Number.isFinite(Date.parse(raw.since))) errors.push(`${prefix}.since 必须是 ISO 时间`)
  return errors
}

// ── 台账 ─────────────────────────────────────────────
// 读坏了当空台账；写先写 .tmp 再改名；path 为空不落盘（单测用内存 io）。
const emptyLedger = () => ({ cursor: null, samples: [], skipped: [], notified: {} })
export const fileForwardedIo = (path) => ({
  read: () => {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8'))
      return {
        cursor: raw.cursor || null,
        samples: Array.isArray(raw.samples) ? raw.samples : [],
        skipped: Array.isArray(raw.skipped) ? raw.skipped : [],
        notified: raw.notified && typeof raw.notified === 'object' ? raw.notified : {},
      }
    } catch {
      return emptyLedger()
    }
  },
  write: (state) => {
    if (!path) return
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(`${path}.tmp`, JSON.stringify(state, null, 2), { mode: 0o600 })
    renameSync(`${path}.tmp`, path)
  },
})
export const memoryForwardedIo = (initial = emptyLedger()) => {
  let state = structuredClone({ ...emptyLedger(), ...initial })
  return { read: () => structuredClone(state), write: (next) => (state = structuredClone(next)) }
}
export const countByClass = (samples) => samples.reduce((acc, item) => ({ ...acc, [item.cls]: (acc[item.cls] || 0) + 1 }), {})

// ── 回群那一句 / 私信 ────────────────────────────────
// bucket = bucketOf(样本)；null = 申请名也取不出。
export const replyForForwardedMail = ({ bucket, count, minSamples, scored = null }) => {
  if (scored) return scored
  if (!bucket) return '这封没认出是哪类申请，先记下来。'
  const name = bucket.isNew ? `新类型「${bucket.label}」` : `「${bucket.label}」`
  if (count < minSamples) return `记进${name}的样本了（${count}/${minSamples}），攒满 ${minSamples} 封定好评分规则就开始打分。`
  return `记进${name}的样本了（${count} 封），评分规则在定，定好后开始打分。`
}
export const rulesDueText = ({ bucket, count }) =>
  bucket.isNew
    ? `审批群里转发的新类型「${bucket.label}」样本攒满 ${count} 封了，可以定评分规则了：先在 packages/mail-relay/forwarded.mjs 的 FORWARDED_MAIL_CLASSES 加一类（台账里这些样本记的 newType 是「${bucket.label}」，重启时会自动归进新类别），` +
      '再定评分器、登记进 scorers/forwarded.mjs，口径写进 docs/notes/forwarded-mail-scoring.md，发布到 Mac mini 后这类就开始打分。'
    : `审批群里转发的「${bucket.label}」样本攒满 ${count} 封了，可以定评分规则了：样本在审批群转发邮件台账（类别 id ${bucket.key}），` +
      '在 lark-bot 仓定好评分器、登记进 packages/mail-relay/scorers/forwarded.mjs，口径写进 docs/notes/forwarded-mail-scoring.md，发布到 Mac mini 后这类就开始打分。'
const fromOf = (sample) => [sample.subject, sample.from].filter(Boolean).join('｜')
export const newTypeFirstText = ({ bucket, sample, minSamples }) => `审批群来了新类型「${bucket.label}」：${fromOf(sample)}。攒满 ${minSamples} 封会再私信你定规则。`
export const unknownTypeText = ({ sample }) => `审批群里 Nora 转了一封认不出类别的邮件（主题里也取不出「…申请 / …协助」）：${fromOf(sample)}。要单独成一类的话告诉我。`

// 台账里的旧样本按现在的类别清单重归（加了新类别之后，之前记成临时类别的归进去，计数接上）。返回改了几封。
export const reclassifySamples = (io) => {
  const state = io.read()
  let changed = 0
  const samples = state.samples.map((item) => {
    if (item.cls !== OTHER_CLASS.id) return item
    const cls = classifyForwardedMail(item)
    if (cls.id === OTHER_CLASS.id) return item
    changed += 1
    return { ...item, cls: cls.id }
  })
  if (changed) io.write({ ...state, samples })
  return changed
}

// ── 读群 ─────────────────────────────────────────────
// 取消息详情（完整卡片 JSON）：列表接口拍平的文本可能被截断。
export const fetchMessageContent = async ({ messageId, run = runLarkCli }) => {
  const result = await run(['api', 'GET', `/open-apis/im/v1/messages/${messageId}`], { identity: 'bot' })
  if (larkCallFailed(result)) return null
  try {
    return JSON.parse(result.stdout).data?.items?.[0]?.body?.content ?? null
  } catch {
    return null
  }
}

// 群里 start 之后的消息（正序、翻页）。失败返回 { failed, error }。
export const listChatMessages = async ({ chatId, start, run = runLarkCli }) => {
  const messages = []
  let pageToken = ''
  for (let page = 0; page < LIST_MAX_PAGES; page += 1) {
    const args = ['im', '+chat-messages-list', '--chat-id', chatId, '--order', 'asc', '--page-size', '50', '--no-reactions', '--format', 'json', '--start', start, ...(pageToken ? ['--page-token', pageToken] : [])]
    const result = await run(args, { identity: 'bot' })
    let parsed = null
    try {
      parsed = JSON.parse(result.stdout || '{}')
    } catch {
      // 下面统一报
    }
    if (larkCallFailed(result) || !parsed || parsed.ok === false) {
      const error = parsed?.error ? [parsed.error.code, parsed.error.message].filter(Boolean).join(' ') : String(result.stderr || result.stdout || '').trim()
      return { failed: true, error: error.slice(0, 300) || `退出码 ${result.code}` }
    }
    const data = parsed.data || {}
    messages.push(...(data.messages || []))
    if (!data.has_more || !data.page_token) break
    pageToken = data.page_token
  }
  return { messages }
}

// +chat-messages-list 的 create_time 是本机时区的「YYYY-MM-DD HH:mm」。
const createdIso = (message, fallback) => {
  const ms = Date.parse(String(message?.create_time || '').replace(' ', 'T'))
  return new Date(Number.isFinite(ms) ? ms : fallback).toISOString()
}

/** 列表里这条是不是要看的转发（只看结构：谁发的、是不是卡片）。 */
export const isForwardCandidate = ({ message, settings }) =>
  Boolean(settings && message?.msg_type === 'interactive' && settings.forwarderOpenIds.includes(message?.sender?.id))

/**
 * 一条转发卡 → 记样本 → 话题里回分数或攒到第几封 → 满了私信一次。串行（同一条在两轮拉取里撞上不会回两遍）。
 * deps：run（lark-cli）/ reply / notify / scorers / now / dryRun，测试注入。返回 { handled, reason, cls?, count?, reply? }。
 */
// OL 上线申请：去 aven 收件箱按主题找原邮件（首封、主题完全一样），拿它的正文 / 收件人 / 抄送打分，和收件箱那条线同分。
// 找不到（邮件组没发给 aven、读信失败）返回 null，用转发卡打。run 要能用 user 身份读信（审批邮件助手的自管令牌 / lark-bot 的 aven 令牌）。
const sameSubject = (a, b) => cleanSubject(a).replace(/\s+/g, '') === cleanSubject(b).replace(/\s+/g, '')
// 搜的词：飞书邮箱搜索超过 50 字截断、整句中文分词不稳（11-25 整句主题搜 TR-02824 0 条，搜「TR-02824」1 条），
// 先用需求号，没有再用去掉方括号 / 日期后的标题前 30 字；结果一律按「主题完全一样」核对。
export const inboxQueriesOf = (subject) => {
  const clean = cleanSubject(subject)
  const ticket = clean.match(/\b(PR|TR|XBUG|BUG|PM)-?\d{3,}\b/i)?.[0]
  const title = clean.replace(/[【[［][^】\]］]*[】\]］]/g, ' ').replace(/\d{8,9}/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 30)
  return [...new Set([ticket, title].filter(Boolean))]
}
export const findInboxOriginal = async ({ subject, run = runLarkCli }) => {
  let hit = null
  for (const query of inboxQueriesOf(subject)) {
    const listed = await run(['mail', '+triage', '--query', query, '--max', '20', '--format', 'json'], { identity: 'user' })
    if (larkCallFailed(listed)) continue
    let messages = []
    try {
      messages = JSON.parse(listed.stdout).messages || []
    } catch {
      continue
    }
    hit = messages.filter((mail) => !/^\s*(re|fw|fwd|回复|回覆|答复|转发|轉寄)\s*[:：]/i.test(mail.subject || '') && sameSubject(mail.subject, subject)).at(-1)
    if (hit?.message_id) break
  }
  if (!hit?.message_id) return null
  const read = await run(['mail', '+message', '--message-id', hit.message_id, '--format', 'json'], { identity: 'user' })
  if (larkCallFailed(read)) return null
  try {
    const mail = JSON.parse(read.stdout).data
    return mail ? { subject: mail.subject, body: mail.body_plain_text || mail.body_preview || '', to: mail.to, cc: mail.cc } : null
  } catch {
    return null
  }
}
const senderName = (from) => String(from || '').replace(/\s*<[^>]*>\s*$/, '').replace(/\s*\.\s*$/, '').trim() || null

export const createForwardedHandler = ({ settings, io, run = runLarkCli, reply, notify, scorers = FORWARDED_MAIL_SCORERS, now = () => Date.now(), dryRun = false, afterReply = null, findOriginal = (sample) => findInboxOriginal({ subject: sample.subject, run }) }) => {
  const sendReply =
    reply ||
    (({ messageId, text }) => replyMarkdown({ messageId, markdown: text, inThread: true, idempotencyKey: `fwdmail-${messageId}`, logPrefix: 'forwarded-mail', run }))
  let chain = Promise.resolve()
  const handleOnce = async (message) => {
    if (!isForwardCandidate({ message, settings })) return { handled: false, reason: 'not-candidate' }
    const messageId = message.message_id
    const before = io.read()
    const existing = before.samples.find((item) => item.messageId === messageId)
    if (existing?.replied !== false && existing) return { handled: true, reason: 'seen', cls: existing.cls }
    if (before.skipped.includes(messageId)) return { handled: false, reason: 'skipped' }
    let sample = existing
    if (!sample) {
      const card = parseForwardedMailCard((await fetchMessageContent({ messageId, run })) ?? message.content)
      if (!card) {
        const fresh = io.read()
        io.write({ ...fresh, skipped: [...fresh.skipped, messageId].slice(-KEEP_SKIPPED) })
        return { handled: false, reason: 'not-mail-card' }
      }
      const cls = classifyForwardedMail(card)
      const newType = cls.id === OTHER_CLASS.id ? newTypeName(card.subject) : null
      sample = { messageId, at: createdIso(message, now()), forwarder: message.sender.id, cls: cls.id, ...(newType ? { newType } : {}), ...card, replied: false }
      const fresh = io.read()
      io.write({ ...fresh, samples: [...fresh.samples, sample] })
    }
    const bucket = bucketOf(sample)
    const cls = bucket?.cls || OTHER_CLASS
    const ledger = io.read()
    const count = bucket ? ledger.samples.filter((item) => bucketOf(item)?.key === bucket.key).length : 1
    const scorer = bucket && !bucket.isNew ? scorers[cls.id] : null
    let scored = null
    if (scorer) {
      try {
        const original = cls.id === 'ol-release' ? await findOriginal(sample).catch(() => null) : null
        scored = scorer.render(scorer.score(original ? { ...sample, ...original, subject: sample.subject } : sample), { sender: senderName(sample.from), subject: sample.subject })
      } catch (error) {
        console.error(`[lark-mail-relay] 转发邮件 ${messageId} 评分出错，按没规则处理：${String(error?.message || error).slice(0, 160)}`)
      }
    }
    const text = replyForForwardedMail({ bucket, count, minSamples: settings.minSamples, scored })
    if (dryRun) {
      console.log(`[lark-mail-relay] 转发邮件 ${messageId} 影子·本该回：${text.split('\n')[0]}`)
    } else {
      const sent = await sendReply({ messageId, text })
      if (!sent?.ok) {
        console.error(`[lark-mail-relay] 转发邮件 ${messageId} 话题回复没发出去（${sent?.reason || '未知'}），下一轮再试`)
        return { handled: false, reason: 'reply-failed', cls: cls.id, count }
      }
      // 邮件里的 bug 号回到对话上（Nora 11-26）：评分之后另回一条；出错只打日志，不影响这封的处理
      if (afterReply) await afterReply({ messageId, sample }).catch((error) => console.error(`[lark-mail-relay] 转发邮件 ${messageId} bug 号回复出错：${error.message}`))
    }
    const fresh = io.read()
    io.write({ ...fresh, samples: fresh.samples.map((item) => (item.messageId === messageId ? { ...item, replied: true } : item)) })
    // 私信（同一件事只说一次，记在 notified；发失败下一封再说）：认不出的每封说；新类型第一封说；满了还没评分器说一次。
    if (notify && !dryRun) {
      const once = async (key, text) => {
        if (io.read().notified[key]) return
        if (await notify(text)) io.write({ ...io.read(), notified: { ...io.read().notified, [key]: new Date(now()).toISOString() } })
      }
      if (!bucket) await once(`unknown:${messageId}`, unknownTypeText({ sample }))
      if (bucket?.isNew) await once(`first:${bucket.key}`, newTypeFirstText({ bucket, sample, minSamples: settings.minSamples }))
      if (bucket && !scored && !scorer && count >= settings.minSamples) await once(bucket.key, rulesDueText({ bucket, count }))
    }
    console.log(`[lark-mail-relay] 转发邮件 ${messageId} ${scored ? '已评分' : '已记样本'}「${bucket ? (bucket.isNew ? `新类型 ${bucket.label}` : bucket.label) : OTHER_CLASS.label}」${count} 封：${sample.subject}`)
    return { handled: true, reason: scored ? 'scored' : 'collected', cls: cls.id, count, reply: text }
  }
  return {
    handle: (message) => {
      const next = chain.then(() => handleOnce(message))
      chain = next.catch(() => {})
      return next
    },
  }
}

/** 拉一轮：从 cursor 往前 overlap 起的群消息逐条交给 handler；拉成功才推 cursor。首次（没有 cursor）从 since 开始，没写 since 只落时钟。 */
export const pollForwarded = async ({ settings, io, handler, run = runLarkCli, now = () => Date.now(), overlapMs = FORWARDED_POLL_OVERLAP_MS }) => {
  const startedAt = new Date(now()).toISOString()
  const state = io.read()
  const from = state.cursor ? Date.parse(state.cursor) - overlapMs : settings.since ? Date.parse(settings.since) : null
  if (from == null) {
    io.write({ ...state, cursor: startedAt })
    return { skipped: 'first-run' }
  }
  const listed = await listChatMessages({ chatId: settings.chatId, start: new Date(from).toISOString(), run })
  if (listed.failed) return listed
  let handled = 0
  for (const message of listed.messages) {
    if (!isForwardCandidate({ message, settings })) continue
    const outcome = await handler.handle(message)
    if (outcome.reason === 'reply-failed') return { failed: true, error: '话题回复失败，cursor 不推进' }
    if (outcome.handled && outcome.reason !== 'seen') handled += 1
  }
  io.write({ ...io.read(), cursor: startedAt })
  return { checked: listed.messages.length, handled }
}

/**
 * 入口（engine.mjs 的 startMailRelay 调）：没开就什么都不起。run = 本应用的 lark-cli 调用器（机器人身份读群、回话）。
 * 连续拉群失败 alertAfter（默认 5）轮私信一次（多半是权限没开 / 被移出群），恢复再说一次。
 */
// reply / notify 可注入（Aven.bot 代跑时走 lark-bot 的出口）：reply({ messageId, text }) → { ok, reason }，notify(text) → 发成功与否。
export const startForwardedMail = ({ relay, baseDir = process.cwd(), run = runLarkCli, notifyOpenId = null, schedule = setInterval, io, dryRun = false, alertAfter = 5, reply, notify: injectedNotify, logTag = '[lark-mail-relay]' }) => {
  const settings = forwardedSettings(relay)
  if (!settings) return { stop: () => {}, observe: () => null }
  const ledger = io || fileForwardedIo(resolve(baseDir, settings.stateFile))
  const notify = injectedNotify || (async (text) => {
    if (!notifyOpenId) {
      console.warn(`[lark-mail-relay] 没有私信收件人，只记日志：${text}`)
      return false
    }
    const sent = await sendMarkdown({ chatId: notifyOpenId, markdown: text, logPrefix: 'forwarded-mail notify', run })
    return sent.ok
  })
  const regrouped = reclassifySamples(ledger)
  if (regrouped) console.log(`${logTag} 审批群转发邮件：${regrouped} 封之前认不出的样本按新的类别清单重新归类了`)
  const afterReply = ({ messageId, sample }) => replyBugsUnderCard({ relay, cardMessageId: messageId, subject: sample.subject, body: sample.body, run })
  const handler = createForwardedHandler({ settings, io: ledger, run, reply, notify, dryRun, afterReply })
  let running = false
  let last = null
  let streak = { count: 0, alerted: false }
  const tick = async () => {
    if (running) return
    running = true
    try {
      last = { at: new Date().toISOString(), ...(await pollForwarded({ settings, io: ledger, handler, run })) }
    } catch (error) {
      last = { at: new Date().toISOString(), failed: true, error: error.message }
    }
    try {
      if (last.failed) {
        console.error(`${logTag} 拉审批群转发邮件失败：${last.error}`)
        streak = { ...streak, count: streak.count + 1 }
        if (!streak.alerted && streak.count >= alertAfter && !dryRun) {
          streak.alerted = true
          await notify(`审批群转发邮件：连续 ${streak.count} 轮没处理成（读审批群消息或在话题里回话失败），Nora 转的邮件暂时不打分；恢复后会补上这段时间的。\n最近一次错误：${last.error}`)
        }
      } else {
        if (streak.alerted && !dryRun) await notify(`审批群转发邮件恢复了：连续失败 ${streak.count} 次之后读到了，这段时间转的已补上。`)
        streak = { count: 0, alerted: false }
      }
    } finally {
      running = false
    }
  }
  tick()
  const timer = schedule(tick, settings.pollMs)
  timer?.unref?.()
  console.log(`${logTag} 审批群转发邮件：每 ${Math.round(settings.pollMs / 1000)} 秒拉一次 ${settings.chatId}${dryRun ? '（影子模式：只记样本、不回话）' : ''}`)
  return {
    observe: () => ({ last, failures: { ...streak } }),
    stop: () => clearInterval(timer),
  }
}
