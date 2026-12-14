/**
 * 接口对接文档（aven 11-12「bot 的对接 api 环节要做个改变」）：
 *   前端要接后端接口时，对接以一份 markdown 对接文档为载体——AI 在结果顶层写 apiDoc（整份对接档 markdown——只写要后端答的问题、不是汇报，aven 11-16——+ 对后端说的一句 + 要 @ 谁），
 *   bot 先落盘，再先单发 md 文件消息、在这条文件消息上开话题 @ 后端一句（aven 11-12：post 附件区旧客户端看不了，顺序是文件在前、话题里 @）；
 *   后端回 md 文件或 YApi 链接（回复 bot 的消息 → 锚回本单续跑），AI 读上一版 + 对方给的，继续对接并更新同一份文档。
 * 目录（aven 11-12「与 bot 自己生成的对接 md 放到共同的父目录，和不同的目录里，分类放好」）：~/.prd-cache/<项目>/api/
 *   bot/      bot 生成的对接文档：api-integration.md 是最新版，api-integration.v<N>.md 每版留一份，meta.json 记版本与发送
 *   backend/  对方回的 md 文件：<日期>-<发送人>-<原文件名>，同内容只存一份（index.json 记哈希）
 *   yapi/     预取下来的 YApi 契约（lib/lark-yapi），同一接口留最新
 *   没有项目号的任务：bot 文档放 runtime/api-docs/<任务>/bot/，不归档对方文件。
 * 发群形式（aven 11-12 选的）：「md 文件 + 文件消息话题里 @ 一句」，不转飞书文档；「摘要 + 文档链接」只留给报告 / 测试结果（lark-group-phases）。
 * 形式和那一句怎么写只有一份：~/.ai-rules/rules/lark-outbound.md「接口对接：md 对 md」一节（提示词指给 AI 读，lib/lark-outbound-rules 核这一节还在，aven 11-14）；
 * 那一句没有固定话术（aven 11-27：讲人话、不套模板），由 AI 写、bot 原样发。这一节读不到就不发、返回规则缺失。普通消息不落款（落款只给卡片）。
 */

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { replyKeyFor, sendFileReply, sendReply } from './lark-group-exit.mjs'
import { FORM_PHASES, kindAllowsForm, threadUnderSent } from './lark-outbound-routes.mjs'
import { MD_FILE_RE, PROJECT_RE, apiDirFor, apiDocEvidenceGap, apiDocPathFor, hasProject, normalizeApiDoc } from './lark-api-doc-shape.mjs'
import { loadOutboundPhrases, outboundRuleGap } from './lark-outbound-rules.mjs'
import { keepRole } from './lark-people.mjs'

// bot 自己上传的文件名（deliverApiDoc）：话题上下文里会被当附件带回来，不能当成对方回的归档。
const OWN_UPLOAD_RE = /-接口对接-v\d+\.md$/
const metaPathOf = (docPath) => join(dirname(docPath), 'meta.json')

const safeName = (text) => String(text || '').trim().replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '') || '未知'
// 附件来源「话题回复 · 张三」「群里之前的消息 · 张三 11-12 10:00」→ 张三；本条的是发起人。
const senderOf = (item, task) => {
  const origin = String(item?.origin || '')
  const named = origin.split('·')[1]?.trim().split(/\s+/)[0]
  return named || task?.operatorName || (origin === '本条' ? '本条' : '未知')
}
const dateTag = (now) => new Date(now).toISOString().slice(0, 10).replace(/-/g, '')
const sha = (buffer) => createHash('sha1').update(buffer).digest('hex').slice(0, 16)

// 对方回的 md 归档到 api/backend/（worker 跑 AI 前调，lib/lark-task-prefetch）。只在对接流程里做：本项目发过对接文档，或本单是对接答复。
// 返回新存下的 [{ path, from }]。
export const archiveReceivedDocs = ({ task, now = Date.now(), opts = {} }) => {
  if (!hasProject(task)) return []
  const dir = apiDirFor(task, opts)
  const inFlow = existsSync(join(dir, 'bot')) || task?.contract?.api === true || task?.commandType === 'api'
  if (!inFlow) return []
  const files = (task.attachments || []).filter((item) => item?.type === 'file' && MD_FILE_RE.test(String(item.fileName || '')) && !OWN_UPLOAD_RE.test(String(item.fileName)) && item.localPath && !item.downloadError && existsSync(item.localPath))
  if (!files.length) return []
  const target = join(dir, 'backend')
  mkdirSync(target, { recursive: true })
  const indexPath = join(target, 'index.json')
  const index = readMeta(indexPath)
  const saved = []
  for (const item of files) {
    const body = readFileSync(item.localPath)
    const hash = sha(body)
    if (index[hash]) continue
    const from = senderOf(item, task)
    const name = `${dateTag(now)}-${safeName(from)}-${safeName(basename(item.fileName))}`
    copyFileSync(item.localPath, join(target, name))
    index[hash] = { file: name, from, messageId: item.messageId || null, taskId: task.id || null, at: new Date(now).toISOString() }
    saved.push({ path: join(target, name), from })
  }
  if (saved.length) writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`)
  return saved
}

// 预取下来的 YApi 契约（lib/lark-yapi 落在本单审计目录）复制一份到 api/yapi/，同名覆盖（同一接口留最新）。返回复制后的路径。
export const archiveYapiDocs = ({ task, paths = [], opts = {} }) => {
  if (!hasProject(task) || !paths.length) return []
  const target = join(apiDirFor(task, opts), 'yapi')
  mkdirSync(target, { recursive: true })
  return paths.filter((path) => existsSync(path)).map((path) => {
    copyFileSync(path, join(target, basename(path)))
    return join(target, basename(path))
  })
}

const readMeta = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
}

// 落盘：内容变了版本 +1，最新版写 api-integration.md，每版另留 api-integration.v<N>.md。返回 { path, version, changed, hash, meta }。
export const persistApiDoc = ({ task, apiDoc, opts = {} }) => {
  const path = apiDocPathFor(task, opts)
  mkdirSync(dirname(path), { recursive: true })
  const meta = readMeta(metaPathOf(path))
  const hash = sha(apiDoc.markdown)
  const changed = meta.hash !== hash
  const version = changed ? (Number(meta.version) || 0) + 1 : Number(meta.version) || 1
  writeFileSync(path, `${apiDoc.markdown}\n`)
  if (changed) writeFileSync(path.replace(/\.md$/, `.v${version}.md`), `${apiDoc.markdown}\n`)
  return { path, version, changed, hash, meta }
}

// 话题里那句话（aven 11-27：形式不变——文件消息的话题里、首行加粗并 @ 后端——内容要讲人话，不套模板）：
// 用 AI 写的 ask 原文。第一行是话题收起时别人看到的那句（出口加粗、前面 @ askTo），后面一两行是补充。
// 代码不再拼「接口对接：<需求号> <需求名>，还有 N 个问题需要你支持」，也不补「请直接回复我 md 或 YApi 文档，多谢！」这类固定收尾：
// 每个需求发出来一个样，读着就是模板（PR-02679 / PR-02653 两条一模一样）。怎么写在 ~/.ai-rules/rules/lark-outbound.md「接口对接：md 对 md」。
export const apiDocAskText = (ask) => String(ask || '').split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 3).join('\n')

// 上传的文件名带日期、不写版本（aven 11-17）：对接-<需求号>-<YYYY-MM-DD>.md（本机时区）
const localDate = (now) => {
  const d = new Date(now)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// 发群（aven 11-12）：先单发 md 文件消息（不挂在原话题里——要在它上面开新话题），再在这条文件消息上开话题说一句（@ askTo）。
// 两条都登记成任务回执（对方回复哪条、在话题里回都能锚回本单）。文件发不出去就整段不发，交给调用方走老出口。
// resolveMentions(names, ask) → [{ name, openId }]（lark-delivery 传 lib/lark-people resolveAskTargets：点名的 + 那句话里提到的认识的人）。
// 返回 { ok, text, messageId, fileMessageId, version, path, reason }；同一任务同一代次发过就不重发（回执重试）。
// 有 ask 却读不到规则那一节（规则缺失）：文档照常落盘，什么都不发，ok=false + ruleMissing（lark-delivery 在此之前已拦下整轮并私信负责人，这里是兜底）。
export const deliverApiDoc = async ({ config = {}, store, task, outcome, dm = false, resolveMentions = () => [], deps = {}, opts = {} }) => {
  const apiDoc = normalizeApiDoc(outcome?.apiDoc)
  // 哪类任务能用这个形式看去向表（lib/lark-outbound-routes.mjs 的 apiDoc 列）：整行都不许的（bug 表，静默）不发。
  if (!apiDoc || !kindAllowsForm(task, 'apiDoc')) return null
  const saved = persistApiDoc({ task, apiDoc, opts })
  const phrases = apiDoc.ask ? (deps.outboundPhrases || loadOutboundPhrases)() : null
  const gap = apiDoc.ask ? outboundRuleGap(phrases, { apiDoc: true }) : null
  if (gap) return { ok: false, ruleMissing: true, text: '', messageId: null, fileMessageId: null, version: saved.version, path: saved.path, reason: `规则缺失：${gap}` }
  // 同理的兜底：真在向后端要东西，条目却没有当天重放的证据（lib/lark-api-doc-shape apiDocEvidenceGap，aven 11-17）——
  // 文档照常落盘，一条都不发（lark-delivery 在此之前已拦下整轮并私信负责人）。
  const evidenceGap = apiDoc.ask ? apiDocEvidenceGap(apiDoc.markdown, { forExecutor: false }) : null
  if (evidenceGap) return { ok: false, evidenceMissing: true, text: '', messageId: null, fileMessageId: null, version: saved.version, path: saved.path, reason: evidenceGap }
  const sentKey = replyKeyFor(task, 'apid')
  if (saved.meta.lastSentKey === sentKey && saved.meta.hash === saved.hash) return { ok: true, text: saved.meta.lastText || '', messageId: saved.meta.messageId || null, fileMessageId: saved.meta.fileMessageId || null, version: saved.version, path: saved.path, reason: null, repeated: true }
  // 只有真在向后端要东西（ask）时才 @；文档只是更新了不打扰人。
  // 对接档只 @ 后端：名录里角色认得出、不是后端的去掉（lib/lark-people keepRole，aven 12-01）。
  const asked = dm || !apiDoc.ask ? [] : (await resolveMentions(apiDoc.askTo, apiDoc.ask)).filter((m) => m?.openId)
  const { kept: mentions, dropped } = keepRole({ mentions: asked, role: '后端', project: task.project || null, config })
  if (dropped.length) console.warn(`[lark-gateway] ${task.id || '?'} 对接档不 @ 非后端：${dropped.map((d) => `${d.name}（${d.role}）`).join('、')}`)
  const text = apiDoc.ask
    ? apiDocAskText(apiDoc.ask)
    : `对接文档${saved.changed ? '更新了' : '没变'}，这版没有要后端补的。`
  // 上传用带项目号和日期的文件名（aven 11-17：对接-<需求号>-<日期>.md，不写第几版），临时副本发完即删；正本留在 saved.path。
  // 文件走出口 sendFileReply：发到哪按去向表（只私信负责人的任务落他的私信，chatId 被改投成群也不进群；没配负责人不发），发成登记回执。
  const dir = mkdtempSync(join(tmpdir(), 'lark-api-doc-'))
  const upload = join(dir, `对接-${PROJECT_RE.test(String(task.project || '')) ? task.project : '接口'}-${localDate((deps.now || Date.now)())}.md`)
  let file
  try {
    copyFileSync(saved.path, upload)
    file = await sendFileReply({ config, store, task, phase: 'api_doc_file', filePath: upload, idempotencyKey: `${sentKey}f`, deps })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  if (!file.ok) return { ok: false, text, messageId: null, fileMessageId: null, version: saved.version, path: saved.path, reason: file.gated ? file.reason : `文件没发出去：${file.reason}` }
  // 那一句回在文件消息的话题里：文件落到哪个会话，这一句就跟到哪（去向表 threadUnderSent）。
  const threadTask = threadUnderSent(task, file)
  const sent = await sendReply({ config, store, task: threadTask, phase: FORM_PHASES.apiDoc, text, mentions, idempotencyKey: sentKey, headline: Boolean(apiDoc.ask), deps })
  if (!sent.ok) return { ok: false, text, messageId: null, fileMessageId: file.messageId, version: saved.version, path: saved.path, reason: sent.reason }
  writeFileSync(metaPathOf(saved.path), `${JSON.stringify({ version: saved.version, hash: saved.hash, lastSentKey: sentKey, lastText: text, messageId: sent.messageId, fileMessageId: file.messageId, taskId: task.id || null, sentAt: new Date().toISOString() }, null, 2)}\n`)
  return { ok: true, text, messageId: sent.messageId, fileMessageId: file.messageId, version: saved.version, path: saved.path, reason: null }
}
