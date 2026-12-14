/**
 * 「发 / 部署 pre」的后半段（aven 11-13）：合进 pre 之后，人去 Jenkins 点构建 →「建置通知」出构建成功卡（带版本号）→
 * 按邮件模板「PRE环境 nfback」生成发 OPS 的邮件草稿（负责人邮箱，--as user）→ 直接发出、私信负责人发了什么（aven 11-23：跑了一段时间预览都没问题，
 * 不再等确认；自动发失败才退回原来的预览 + 回「发 pre 邮件」手动发）→
 * 盯 OPS 的回信，回了就私信「pre 已更新」并开 pre 复测。
 *
 * 邮件只改模板里标出的三处，其余（收件 / 抄送 / 问候 / 更新步骤 / 署名 / 样式）原样取自模板——模板是唯一一份，运行时现读：
 *   · 主题：保留「【HQEX】【CHAINUP】【PRE环境】」这类前缀，后面换成「[PR-xxxx] <需求名称>【YYYYMMDD】」；
 *   · 更新内容：模板里那条「[PR-…] …」换成本次的；
 *   · 前端服务：模板里那条「<工程>: PRE-<sha>-<时间>」按本次构建卡逐个工程复制一条。
 * 模板里找不到这几处就报错、不生成，不发出半对半错的邮件。本文件是纯函数 + 状态推进；IO 由 deps 注入（网关 / 单测各给各的）。
 */
import { ROLLOUT_WAIT_MS, describePendingRollout } from './lark-deploy-rollout.mjs'
import { SHIP_REF_ID } from './lark-project-id.mjs'

export const PRE_MAIL_TEMPLATE_NAME = 'PRE环境 nfback'
// 等人去 Jenkins 点构建：给足一个工作日；OPS 回信：两天。超时私信一句、收口。
export const PRE_BUILD_WAIT_MS = 12 * 60 * 60_000
export const PRE_OPS_WAIT_MS = 48 * 60 * 60_000
// pre 等待的进行中状态（deploy-watch 的 listWatches 里与 dev / test 的 waiting 并列）
export const PRE_ACTIVE_STATUSES = Object.freeze(['waiting_build', 'draft_ready', 'mail_sent', 'rolling_out'])

const escapeHtml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const textOf = (html) => String(html).replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim()
// 把一段 HTML 里第一个非空文本节点换成 text（保住模板的样式标签）
const replaceFirstText = (html, text) => {
  let done = false
  return html.replace(/>([^<]+)</g, (whole, inner) => {
    if (done || !inner.trim()) return whole
    done = true
    return `>${escapeHtml(text)}<`
  })
}

export const formatMailDate = (now) => {
  const d = new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
}

/**
 * 模板 → 本次邮件。返回 { subject, html } 或 { error }。
 * items：[{ projectId, title }]（一般一条）；versions：[{ project, version }]（构建卡里的版本行）。
 */
export const buildPreMail = ({ template, items, versions, date }) => {
  const subject = String(template?.subject || '')
  const html = String(template?.template_content || '')
  const prefix = new RegExp(`^(.*?)\\[${SHIP_REF_ID}\\]`, 'i').exec(subject)?.[1]
  if (prefix == null) return { error: `模板主题里找不到「[PR-xxxx]」那段：${subject.slice(0, 80)}` }
  if (!items?.length || !versions?.length) return { error: '没有更新内容或前端服务版本' }
  const line = (item) => `[${item.projectId}] ${item.title || ''}`.trim()
  const lis = [...html.matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/g)].map((m) => ({ html: m[0], index: m.index }))
  const contentLi = lis.find((li) => new RegExp(`\\[${SHIP_REF_ID}\\]`, 'i').test(textOf(li.html)))
  const versionLi = lis.find((li) => /^[\w-]+\s*:\s*[A-Z]+-[0-9a-f]{7,40}-\d{8,14}$/i.test(textOf(li.html)))
  if (!contentLi) return { error: '模板正文里找不到「[PR-xxxx] …」那条更新内容' }
  if (!versionLi) return { error: '模板正文里找不到「<工程>: PRE-<sha>-<时间>」那条前端服务' }
  const swaps = [
    { at: contentLi, html: items.map((item) => replaceFirstText(contentLi.html, line(item))).join('') },
    { at: versionLi, html: versions.map((v) => replaceFirstText(versionLi.html, `${v.project}: ${v.version}`)).join('') },
  ].sort((a, b) => b.at.index - a.at.index)
  let body = html
  for (const swap of swaps) body = body.slice(0, swap.at.index) + swap.html + body.slice(swap.at.index + swap.at.html.length)
  return { subject: `${prefix}${items.map(line).join(' ')}【${date}】`, html: body }
}

/** 构建卡 → 版本行：卡片代码块里的「exchange-web-futures-admin: PRE-<sha>-<时间>」。纯函数。 */
export const versionsFromCards = (cards) => Object.values(cards || {}).map((card) => (card?.version ? { project: card.project, version: card.version } : null)).filter(Boolean)

/** 私信负责人的预览：主题 + 更新内容 + 前端服务 + 怎么发。 */
export const preMailPreviewText = ({ watch, mail, versions }) => [
  `${watch.branch} 合进 pre 后 Jenkins 构建好了，发 OPS 的邮件草稿已存在你的邮箱（模板「${PRE_MAIL_TEMPLATE_NAME}」）：`,
  `- 主题：${mail.subject}`,
  ...versions.map((v) => `- 前端服务：${v.project}: ${v.version}`),
  `确认无误直接回复这条说「发」（或回我「发 pre 邮件${watch.projectId ? ` ${watch.projectId}` : ''}」）就发出去；要改就直接去草稿箱改完自己发。`,
].join('\n')

/** 自动发出后私信负责人：发了什么（主题 + 前端服务），接下来等 OPS 回信。 */
export const preMailSentText = ({ watch, mail, versions }) => [
  `${watch.branch} 合进 pre 后 Jenkins 构建好了，已按模板「${PRE_MAIL_TEMPLATE_NAME}」发给 OPS：`,
  `- 主题：${mail.subject}`,
  ...versions.map((v) => `- 前端服务：${v.project}: ${v.version}`),
  '等 OPS 回信，回了我私信你并在 pre 复测。',
].join('\n')

/** 「发 pre 邮件 [PR-xxxx]」→ 要发哪一封：只认 draft_ready 的；点名项目号就按它找，没点名且只有一封才发。 */
export const pickPreDraft = ({ watches, projectId = null }) => {
  const ready = (watches || []).filter((watch) => watch.env === 'pre' && watch.status === 'draft_ready')
  const hits = projectId ? ready.filter((watch) => watch.projectId === projectId) : ready
  if (hits.length === 1) return { watch: hits[0] }
  if (!ready.length) return { error: '现在没有待发的 pre 邮件草稿（构建卡还没出、或已经发过了）。' }
  if (!hits.length) return { error: `${projectId} 没有待发的 pre 邮件草稿。待发的：${ready.map((w) => w.projectId || w.branch).join('、')}。` }
  return { error: `有好几封待发：${hits.map((w) => w.projectId || w.branch).join('、')}。回我「发 pre 邮件 <项目号>」。` }
}

// OPS 的发信域（11-13 收件箱实见：opsuser.c OPS <opsuser.c@ops.example.com>；收件人 sysops@ops.example.com）。同一封信别人也会回，只认 OPS。
export const DEFAULT_OPS_FROM = /@ops\.example\.com\b/i

// 收件箱列表里的主题是 HTML 转义过的（11-16 PR-01723：需求名称里的「&」回来是「&amp;」，按包含比对一直对不上，OPS 回了也没认出）：两边先还原再比。
const plainSubject = (text) => String(text || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&')

/** OPS 的回信（可能好几封：先「處理中」再「已完成」）：主题含本次主题、发件人是 OPS、晚于发信时间，按时间新到旧。纯函数（mails 来自 mail +triage --format json 的 messages）。 */
export const findOpsReplies = ({ mails, subject, sentAt, opsFrom = DEFAULT_OPS_FROM }) => {
  const core = plainSubject(subject).replace(/^\s*(?:re|回复|答复)\s*[:：]\s*/i, '')
  if (!core) return []
  const since = Date.parse(sentAt || '') || 0
  return (mails || [])
    .filter((mail) => plainSubject(mail.subject).includes(core) && opsFrom.test(String(mail.from || '')) && (Date.parse(mail.date || '') || 0) >= since)
    .sort((a, b) => (Date.parse(b.date || '') || 0) - (Date.parse(a.date || '') || 0))
}

// 回信正文里引用的历史邮件从第一行「<人> 於 / 于 <日期> 寫道 / 写道：」或「On … wrote:」起，之前才是这封自己写的（11-16 实见：
//「已完成 <镜像地址> Victor.c HQS <…> 於 2026年11月16日週一 下午3:08寫道： 處理中 Aven.t <…> 於 … 寫道： Hi, OPS…」）。
const QUOTE_START_RE = /(?:於|于)\s*\d{4}\s*年[^\n]{0,40}?(?:寫道|写道)\s*[:：]|\bOn\b[^\n]{0,120}?\bwrote:/i
// 引用标记前面那行「名字 <邮箱>」留着不剥：名字是一个词还是两个词分不清，剥多了会把「處理中」一起吃掉；名字里也不会有「處理中」。
export const ownReplyText = (body) => {
  const text = String(body || '')
  const at = text.search(QUOTE_START_RE)
  return (at >= 0 ? text.slice(0, at) : text).trim()
}
// OPS 还在处理的说法（aven 11-16「處理中」那封不算更新完）；「已處理 / 已完成 / 已更新 / OK / 贴版本」都算完成。
const OPS_PENDING_RE = /(?:處理|处理|進行|进行|執行|执行|更新)中|稍等|稍後|稍后|\bprocessing\b|\bin progress\b|\bworking on\b/i
export const isOpsPendingReply = (body) => OPS_PENDING_RE.test(ownReplyText(body))

const PRE_MAIL_COMMAND_RE = new RegExp(`^\\s*(?:(?:运维|ops)\\s*[:：]\\s*)?发\\s*pre\\s*邮件(?:\\s+(${SHIP_REF_ID}))?\\s*[。.!！]?\\s*$`, 'i')
/** 「发 pre 邮件 [PR-xxxx]」（负责人私信 / 命令行）。不是这句返回 null。 */
export const parsePreMailAction = (text) => {
  const m = PRE_MAIL_COMMAND_RE.exec(String(text || ''))
  return m ? { action: 'preMail', projectId: m[1] ? m[1].toUpperCase() : null } : null
}

/** 发草稿（负责人确认后）：deps = { listWatches(), sendDraft(draftId) → { ok, reason }, writeWatch(entry), now() }。返回 { status, text }。 */
export const sendPreMail = async ({ projectId = null, deps }) => {
  const picked = pickPreDraft({ watches: deps.listWatches(), projectId })
  if (picked.error) return { status: 'blocked', text: picked.error }
  const { watch } = picked
  const sent = await deps.sendDraft(watch.mail.draftId)
  if (!sent?.ok) return { status: 'failed', text: `pre 邮件没发出去：${sent?.reason || '未知原因'}。草稿还在你的草稿箱（${watch.mail.subject}）。` }
  deps.writeWatch({ ...watch, status: 'mail_sent', mail: { ...watch.mail, sentAt: new Date(deps.now()).toISOString() } })
  return { status: 'done', text: `已发给 OPS：${watch.mail.subject}\n等 OPS 回信，回了我私信你并在 pre 复测。` }
}

/**
 * pre 等待推进一轮（deploy-watch 的 tick 里对 env=pre 的登记调用）。返回 { outcome?, patch? }：
 *   waiting_build：等本次 Labels 的构建成功卡 → 取版本 → 读模板生成草稿 → 私信预览 → draft_ready；构建失败 / 超时私信、收口。
 *   draft_ready：等负责人「发 pre 邮件」（lib/lark-ops-run 里发，把状态改成 mail_sent），这里不动。
 *   mail_sent：找 OPS 回信 → 站点已换上这次的构建就私信 + 开 pre 复测 → deployed；还没换上 → 私信一句、rolling_out；超时私信、收口。
 *   rolling_out：等站点换上这次的构建（aven 11-19 PR-02779：OPS 回信 4 分钟后站点才换，复测抢跑报「没验证」）→ 开 pre 复测 → deployed；
 *     30 分钟还没换私信、收口。checkRollout({ watch }) → 还没换好的站点（lib/lark-deploy-rollout.mjs），不传 = 不等。
 * deps：matchCards({ watch }) → { done, pending }、loadTemplate() → 模板、createDraft({ subject, html }) → { draftId }、
 *   searchMails({ query }) → mails、readMail(messageId) → 正文纯文本（读不到给 null）、opsFrom（可选）、send({ chatId, messageId, text })、startRetest({ watch, reply })、
 *   checkRollout({ watch })（可选）、now()。
 */
export const advancePreWatch = async ({ watch, deps }) => {
  const now = deps.now()
  // taskId：开测那两句带上刚开的复测单，他回这条（「这单不用复测」）能锚回它（aven 11-27 PR-02679）
  const dm = (text, taskId = null) => deps.send({ chatId: watch.chatId, messageId: watch.messageId, text, ...(taskId ? { taskId } : {}) })
  if (watch.status === 'waiting_build') {
    const match = deps.matchCards({ watch })
    const failed = Object.values(match.done).filter((card) => !card.ok)
    if (failed.length) {
      // 构建失败不收口，接着等重新构建（aven 12-01 PR-02679：#138 被别的需求的编译错卡住，Marlow 修完点 #139 成功，
      // 原来这里一失败就收口成 failed，#139 的成功卡没人认，邮件没发）。同一张失败卡只私信一次；之后出成功卡照常往下走，超时照常收口。
      const notified = new Set(watch.failedCardUrls || [])
      const fresh = failed.filter((card) => !notified.has(card.url || card.version || card.at))
      if (fresh.length) {
        await dm([`⛔ ${watch.branch} 合进 pre 后 Jenkins 构建失败，先不生成邮件；重新构建成功后我自动接着发：`, ...fresh.map((card) => `- ${card.project}${card.url ? ` ${card.url}` : ''}`)].join('\n'))
      }
      if (now - Date.parse(watch.startedAt) > PRE_BUILD_WAIT_MS) return { outcome: 'failed', patch: { cards: match.done } }
      return fresh.length ? { patch: { failedCardUrls: [...notified, ...fresh.map((card) => card.url || card.version || card.at)] } } : {}
    }
    if (match.pending.length) {
      if (now - Date.parse(watch.startedAt) > PRE_BUILD_WAIT_MS) {
        await dm(`${watch.branch} 合进 pre 已经 ${Math.round(PRE_BUILD_WAIT_MS / 3_600_000)} 小时，建置通知里还没等到 ${match.pending.join('、')} 的构建卡，不等了。Jenkins 点过构建的话，回我「发 pre ${watch.projectId || watch.branch}」重新登记。`)
        return { outcome: 'timeout', patch: { cards: match.done } }
      }
      return {}
    }
    const versions = versionsFromCards(match.done)
    if (versions.length !== Object.keys(match.done).length) {
      await dm(`⛔ ${watch.branch} 的 pre 构建卡里没读到版本号（${Object.values(match.done).map((c) => c.project).join('、')}），没生成邮件，去建置通知群看一眼。`)
      return { outcome: 'failed', patch: { cards: match.done } }
    }
    let template = null
    try {
      template = await deps.loadTemplate()
    } catch (error) {
      await dm(`⛔ 没生成 pre 邮件：读模板「${PRE_MAIL_TEMPLATE_NAME}」失败（${String(error?.message || error).slice(0, 160)}）。`)
      return { outcome: 'failed', patch: { cards: match.done } }
    }
    const mail = buildPreMail({ template, items: [{ projectId: watch.projectId || watch.branch, title: watch.title }], versions, date: formatMailDate(now) })
    if (mail.error) {
      await dm(`⛔ 没生成 pre 邮件：${mail.error}（模板「${PRE_MAIL_TEMPLATE_NAME}」）。`)
      return { outcome: 'failed', patch: { cards: match.done } }
    }
    const draft = await deps.createDraft({ ...mail, to: template?.tos || [], cc: template?.ccs || [] })
    if (!draft?.draftId) {
      await dm(`⛔ pre 邮件草稿没存成：${draft?.reason || '未知原因'}。`)
      return { outcome: 'failed', patch: { cards: match.done } }
    }
    // 草稿存好直接发（aven 11-23）；没注入 sendDraft（老调用方）或发失败，退回预览 + 等「发 pre 邮件」
    const sent = deps.sendDraft ? await deps.sendDraft(draft.draftId) : null
    if (sent?.ok) {
      await dm(preMailSentText({ watch, mail, versions }))
      return { patch: { status: 'mail_sent', cards: match.done, mail: { subject: mail.subject, draftId: draft.draftId, versions, sentAt: new Date(now).toISOString() } } }
    }
    const preview = await dm([sent ? `pre 邮件自动发没成功（${sent.reason || '未知原因'}），草稿还在：` : null, preMailPreviewText({ watch, mail, versions })].filter(Boolean).join('\n'))
    // 记下预览私信的消息 ID：负责人直接回复它说「发」就算确认（preMailConfirmTarget，aven 11-13）
    return { patch: { status: 'draft_ready', cards: match.done, mail: { subject: mail.subject, draftId: draft.draftId, versions, previewMessageId: preview?.messageId || null } } }
  }
  if (watch.status === 'mail_sent') {
    const mails = await deps.searchMails({ query: watch.projectId || watch.branch })
    const replies = findOpsReplies({ mails, subject: watch.mail?.subject, sentAt: watch.mail?.sentAt, ...(deps.opsFrom ? { opsFrom: deps.opsFrom } : {}) })
    // 只认「做完了」的那封：读正文（去掉引用），「處理中」这类跳过接着等；正文读不到这轮先不认，下轮再读（不把没看过的当已更新）
    let reply = null
    for (const candidate of replies) {
      const body = await deps.readMail?.(candidate.message_id)
      if (typeof body === 'string' && !isOpsPendingReply(body)) {
        reply = candidate
        break
      }
    }
    if (reply) {
      const opsReply = { messageId: reply.message_id || null, at: reply.date || null }
      const who = `${reply.from || 'OPS'}：${String(reply.subject || '').slice(0, 60)}`
      const pending = (await deps.checkRollout?.({ watch })) || []
      if (pending.length) {
        await dm(`OPS 回信了（${who}），但 ${describePendingRollout(pending)}，等站点换上这次的版本再在 pre 复测。`)
        return { patch: { status: 'rolling_out', opsReply, rolloutSince: new Date(now).toISOString() } }
      }
      const task = await deps.startRetest({ watch, reply })
      await dm(`OPS 回信了（${who}），pre 已更新${task ? '，开始在 pre 复测，结果随后私信你' : ''}。`, task?.id)
      return { outcome: 'deployed', patch: { opsReply, ...(task ? { retestTaskId: task.id } : {}) } }
    }
    if (now - Date.parse(watch.mail?.sentAt || watch.startedAt) > PRE_OPS_WAIT_MS) {
      await dm(`pre 邮件发出 ${Math.round(PRE_OPS_WAIT_MS / 3_600_000)} 小时还没等到 OPS 回信（${watch.mail?.subject}），不等了，去邮箱看一眼。`)
      return { outcome: 'timeout' }
    }
  }
  if (watch.status === 'rolling_out') {
    const pending = (await deps.checkRollout?.({ watch })) || []
    if (!pending.length) {
      const task = await deps.startRetest({ watch })
      await dm(`pre 站点已换上这次的版本${task ? '，开始在 pre 复测，结果随后私信你' : ''}。`, task?.id)
      return { outcome: 'deployed', patch: task ? { retestTaskId: task.id } : {} }
    }
    if (now - Date.parse(watch.rolloutSince || watch.mail?.sentAt || watch.startedAt) > ROLLOUT_WAIT_MS) {
      await dm(`OPS 回信 ${Math.round(ROLLOUT_WAIT_MS / 60_000)} 分钟了，${describePendingRollout(pending)}，没复测。去确认 OPS 发的是不是这个版本。`)
      return { outcome: 'timeout' }
    }
  }
  return {}
}

// 回复预览私信时的固定命令：只认预览里告诉他的那个字（「发」，或「发送」），整句。带别的话的（「可以，发吧」「没问题发出去」）照常走分类器，
// 读成 command=premail_send 再发（lib/lark-intake-resolve），身份校验、执行、回执同一条路。11-21 前认一串应声词（发 / 确认 / 可以 / 好 / ok…，CONFIRM_REPLY_RE）。
const CONFIRM_REPLY_RE = /^\s*(?:发|发送)\s*[。.!！]*\s*$/

/** 直接回复的是不是某封还在等确认（draft_ready）的 pre 邮件预览私信：是就返回那封的 { projectId, branch }，否则 null。只看回复关系（结构）。 */
export const preMailPreviewOf = ({ replyTo, watches }) => {
  if (!replyTo) return null
  const watch = (watches || []).find((w) => w.env === 'pre' && w.status === 'draft_ready' && w.mail?.previewMessageId === replyTo)
  return watch ? { projectId: watch.projectId || null, branch: watch.branch } : null
}

/**
 * 负责人直接回复某封 pre 邮件的预览私信、整句说「发」→ 返回要发的那封的 { projectId, branch }；否则 null。
 * replyTo 只认直接回复（msg.replyToDirect），不认话题根；只认 draft_ready 的。纯函数（watches 来自 listWatches）。
 */
export const preMailConfirmTarget = ({ text, replyTo, watches }) => (CONFIRM_REPLY_RE.test(String(text || '')) ? preMailPreviewOf({ replyTo, watches }) : null)
