/**
 * 结构化结论与证据规则（10-21 架构加固 P6）：执行器交结构化的 report（对象 / 答案 / 逐项状态）。
 *
 * 为什么：群回复原来是自由文本，发群前用正则去「读」它判断有没有自相矛盾（findCompletionContradiction 等），
 * 误判一个修一个：#34「uid 508」被当成 5xx、#56「不再报错」被当成报错、#58 重跑「为空说明到底了」被当成没数据。
 * 现在条目是结构化的，代码按条目核凭据，不需要正则去查。11-21 起群里那句由执行器按 aven 口吻直接写（say），条目只给代码核凭据、
 * 给负责人看、在执行器没写 say 时拼成事实草稿交出口改写（renderReport）；say 断言了环境现状也按这里的证据规则核（unsupportedSay）。
 *
 * 「有没有实测」不信模型自报：条目写 evidence=pre / browser，但本轮会话里没有对应的探针 / 浏览器调用，降级成「待验证」
 *（只降这一项，不扣整段）。证据读 Claude Code 自己落盘的会话记录（~/.claude/projects/<cwd>/<session>.jsonl）：
 * 分析阶段是 json 输出、审计日志里没有它的工具事件，而浏览器复测常在分析阶段就做了（10-20 #58 重跑即如此）。
 * 会话记录读不到 → 一般任务不降级（宁可不核，不误伤真做过的复测）；交付物就是实测结论的任务（实测 / 部署复测）照降——见下面「证据规则」。
 */

import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { normalizeApiBlocker, normalizeResultImages, normalizeApiDoc } from './lark-api-doc-shape.mjs'
import { normalizeEnvDown } from './lark-env-down-ask.mjs'
import { SPEAKS, contractConflictOf } from './lark-work-order.mjs'
import { saidOutcomeOf } from './lark-said-promise.mjs'

export const MARKS = ['ok', 'not_usable', 'not_done', 'na']
// 发布 / 部署不归开发（aven 2026-10-22）：开发完、验过就是通了，群里不出现「待发布」。10-22 短暂有过的 awaiting_deploy 按 ok 收。
const LEGACY_MARKS = { awaiting_deploy: 'ok' }
// unverified 只由 applyRunEvidence 打（模型的 schema 里没有），回写后网关再校验时要认它。
// remark：执行器把条目写成一句话（字符串）时的「补充说明」，原样列出、不计入通没通。
// deployed：「已部署，没用例验」——只由代码按部署复测的改动打（lib/lark-deploy-changes），不算通过也不算没通
const KNOWN_MARKS = [...MARKS, 'unverified', 'remark', 'deployed']
// local：本地连同一环境已验、部署核对一致（A 档，aven 11-25）——只认代码从用例账核出来的（本轮记录里有 localVerified），模型写的不算
const EVIDENCE = ['pre', 'browser', 'code', 'none', 'local']
// none：只改测试 / 文档、不进线上包（lib/lark-verdict，私信说「不涉及上线」）
const DEPLOY_STATES = ['yes', 'no', 'unknown', 'none']
// 条目标签只留符号（aven 10-30：每行重复「⚠️ 接了但还不能用」不像人话，后端问题被说成「接了」也不对）；
// 待验证和没通同一个符号，保留文字区分。
const LABEL = { ok: '✅', not_usable: '⚠️', unverified: '⚠️ 待验证', not_done: '❌', na: '➖', deployed: '➖ 已部署，没用例验' }
const ORDER = ['not_usable', 'unverified', 'not_done', 'ok', 'deployed', 'na', 'remark']

// 只规整空白，不截断、不丢条目（aven 2026-10-22：群消息靠写短 + 细节进 detailDoc，发群前超长整段转文档，见 lark-detail-doc）。
// 单行字段（对象 / 条目名 / 备注）：空白压成一个空格。
const clip = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
// 多行字段（代答答案）：保留换行，只收每行首尾空白和连续空行。
const clipBlock = (value) => String(value ?? '').split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim()

// 校验 + 规整；结构不对返回 null（走旧的 groupReply 路径）。条目写成字符串的不丢，按 remark 原样列出（10-22 真机：两条注意事项被整条丢掉）。
export const normalizeReport = (raw) => {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null
  const items = raw.items
    .map((item) => (typeof item === 'string' ? { mark: 'remark', name: item } : item))
    .filter((item) => item && clip(item.name))
    // 不认识的 mark（10-21 真机：执行器写了 pending）按「还不能用」显示，不能丢——丢掉的往往正是保留意见，剩下的会被渲染成「都通了」。
    .map((item) => {
      const mark = LEGACY_MARKS[item.mark] || (KNOWN_MARKS.includes(item.mark) ? item.mark : 'not_usable')
      // scope（11-21）：执行器标的「交付后的流程」（合 dev / test、部署、提测、QA 验收）才带 after_delivery，改码单出口按它去掉（lib/lark-run-report）；
      // 本轮做的 / 没标的不带这个键（条目形状照旧）。
      const scope = item.scope === 'after_delivery' ? { scope: 'after_delivery' } : {}
      // deploy（11-28）：部署复测里「这回带上去的改动」那几项才有（lib/lark-deploy-changes，代码打的）——部署上没有（yes / no / unknown）和生效没有分开记，私信首段按它说
      const deploy = DEPLOY_STATES.includes(item.deploy) ? { deploy: item.deploy } : {}
      return { mark, name: clip(item.name), note: clip(item.note), evidence: EVIDENCE.includes(item.evidence) ? item.evidence : 'none', ...scope, ...deploy }
    })
  const subject = clip(raw.subject) || null
  const answer = clipBlock(raw.answer) || null
  if (!items.length && !answer) return null
  return { subject, answer, items }
}

// 本轮会话里实际跑了几次探针 / 浏览器（按 tool_use id 去重）。一份会话记录都读不到返回 null（不降级）。
// verify-page.mjs check：页面验证工具（10-23 起浏览器验证都走它），命令里没有 playwright 字样，不认就会把真验过的降成「待验证」。
// 路径和 check 之间允许隔着别的：执行器常写 `T=…/verify-page.mjs; node $T check …`（10-28 页脚任务真测过却被判「没实测」）。
// selftest.mjs / browser.mjs run：PTC 的 spec 跑法（部署后复测在已部署站点真点真填，aven 11-13）——11-13 首次真跑，
// 「顶部导航进新页不整页刷新」明明在浏览器里点过，命令里没有上面那些字样，被降成了「待验证」。
export const DEFAULT_BROWSER_PATTERN = /playwright|chromium|puppeteer|verify-page\.mjs[^\n]*?\bcheck\b|selftest\.mjs\b|browser\.mjs[^\n]*?\brun\b/i
// 直连接口（curl / wget 打 http(s) 地址）也算接口实测：10-29 OL 换域名，执行器直连 www.livesite.example 拿到 code 0，
// 只认探针脚本就把两项都降成「待验证」，群里成了「通了 0 项，没通 2 项」（教训 #97）。
// 也认 bot 自己打环境的工具（查各环境部署版本、重放对接证据）：它们不是 curl 写法，但同样是真去环境上看过。
export const HTTP_PROBE_PATTERN = /\b(curl|wget)\b[^\n]*https?:\/\/|env-version\.mjs|api-evidence\.mjs[^\n]*?\brun\b/i
export const collectRunEvidence = ({ sessionFiles = [], probeCommand = null, browserPattern = DEFAULT_BROWSER_PATTERN }) => {
  const probeName = probeCommand ? basename(String(probeCommand).split(/\s+/).find((part) => /\.(m?js|sh|py)$/.test(part)) || '') : ''
  const probe = new Set()
  const browser = new Set()
  const hosts = new Set() // 本轮命令里出现过的地址主机名：环境核对用（lib/lark-env-target，aven 11-02）
  let read = 0
  for (const file of sessionFiles.filter(Boolean)) {
    if (!existsSync(file)) continue
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    read += 1
    for (const line of text.split('\n')) {
      if (!line.includes('"tool_use"')) continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      for (const part of event?.message?.content || []) {
        if (part?.type !== 'tool_use') continue
        const command = String(part.input?.command || part.input?.script || '')
        if (browserPattern.test(part.name || '') || browserPattern.test(command)) browser.add(part.id)
        if ((probeName && command.includes(probeName)) || HTTP_PROBE_PATTERN.test(command)) probe.add(part.id)
        // 只记真发了请求 / 开了页面的那几条命令里的主机（grep 源码里出现的网址不算打过那个环境）
        if (probe.has(part.id) || browser.has(part.id)) {
          for (const [, host] of `${command} ${part.input?.url || ''}`.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/gi)) hosts.add(host.toLowerCase())
        }
      }
    }
  }
  return read ? { probeCalls: probe.size, browserCalls: browser.size, hosts: [...hosts] } : null
}

// 请求记录（11-04 livesite 回放 ep-1014-d74f19 / ep-1021-8cca5c）：对方引用 bot 的实测卡片问「几点调的哪个接口」「把请求时间、请求头、参数、url 给我」，
// 那单真发过的请求只在 claude 会话记录里，结论里只有摘要，代答只能估个范围、甚至答成别的请求。这里把真发了请求的那几条命令
//（同探针口径：探针脚本 / curl / wget 打 http(s)）连同发出时刻、返回开头记下来，随结果存进 outcome.probes，下一单接着它或引用它时带上。
// 有上限（最近 PROBE_LOG_MAX 条、命令 / 返回各截一段），密钥打码：token / Authorization / 密码不留原值。
export const PROBE_LOG_MAX = 10
const PROBE_COMMAND_MAX = 400
const PROBE_OUTPUT_MAX = 300
export const redactSecrets = (text) => String(text ?? '')
  .replace(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, 'eyJ…（打码）')
  .replace(/((?:authorization|token|access[_-]?token|partnerim[_-]?token|live[_-]?token|cookie)["']?\s*[:=]\s*["']?(?:bearer\s+|hiapp\s*)?)([A-Za-z0-9._~+/=-]{12,})/gi, (_, head, value) => `${head}${value.slice(0, 6)}…`)
  .replace(/((?:password|passwd|pwd)["']?\s*[:=]\s*["']?)[^"'\s&,}]+/gi, '$1***')
const resultText = (content) => (typeof content === 'string'
  ? content
  : Array.isArray(content) ? content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('\n') : '')
export const collectProbeLog = ({ sessionFiles = [], probeCommand = null, max = PROBE_LOG_MAX }) => {
  const probeName = probeCommand ? basename(String(probeCommand).split(/\s+/).find((part) => /\.(m?js|sh|py)$/.test(part)) || '') : ''
  const calls = new Map()
  for (const file of sessionFiles.filter(Boolean)) {
    if (!existsSync(file)) continue
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      for (const part of event?.message?.content || []) {
        if (part?.type === 'tool_use') {
          const command = String(part.input?.command || part.input?.script || '')
          if (!((probeName && command.includes(probeName)) || HTTP_PROBE_PATTERN.test(command)) || calls.has(part.id)) continue
          calls.set(part.id, { at: event.timestamp || null, command: redactSecrets(command).replace(/\s+/g, ' ').trim().slice(0, PROBE_COMMAND_MAX), output: null })
        } else if (part?.type === 'tool_result' && calls.has(part.tool_use_id)) {
          calls.get(part.tool_use_id).output = redactSecrets(resultText(part.content)).replace(/\s+/g, ' ').trim().slice(0, PROBE_OUTPUT_MAX) || null
        }
      }
    }
  }
  return [...calls.values()].slice(-max)
}

// 请求记录渲染成给执行器看的几行：发出时刻按本机时区到秒并标明偏移（对方问 +8 自己换算），命令 → 返回开头。
const pad2 = (n) => String(n).padStart(2, '0')
export const probeStamp = (iso) => {
  const ms = Date.parse(iso || '')
  if (!Number.isFinite(ms)) return '时刻未知'
  const d = new Date(ms)
  const offset = -d.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const hours = Math.floor(Math.abs(offset) / 60)
  const minutes = Math.abs(offset) % 60
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}（UTC${sign}${hours}${minutes ? `:${pad2(minutes)}` : ''}）`
}
export const renderProbeLog = (probes = []) => (Array.isArray(probes) && probes.length
  ? probes.map((item) => `- ${probeStamp(item?.at)} · ${item?.command || ''}${item?.output ? ` → ${item.output}` : ''}`).join('\n')
  : '')

// ── 证据规则（只在这里，aven 11-19 盘乌龙：没在报的环境上复现就回「已修」、新接口没上那个环境就报「已生效」）──
// 条目标「通过」（ok）凭什么算数，看本轮会话里真跑过的探针 / 页面调用（collectRunEvidence）：
//   · 一般任务（改码 / 代答）：自称实测（evidence=pre / browser）却没有对应调用 → 待验证；写 code / none 的不核；会话读不到不核（宁可不核，不误伤）。
//   · 交付物就是实测结论的任务（strict：契约 verification、部署复测，见 needsTestedEvidence）：通过必须有对得上的调用——
//     pre 要有探针 / 直连请求、browser 要有页面调用；写 code / none（没实测，读代码推的）的、会话读不到的（不是 Claude 执行器 / 记录没落盘）一律待验证。
// 打没打对环境是另一半（lib/lark-env-target applyEnvCheck，紧接着它跑）；缺陷单先说原因要有复现记录见 hasRunEvidence。
export const needsTestedEvidence = (task) => task?.contract?.deliverable === 'verification' || Boolean(task?.deployRetest)
export const hasRunEvidence = (evidence) => Boolean(evidence && (evidence.probeCalls || evidence.browserCalls))
const claimMissing = (item, evidence, strict) => {
  if (item.mark !== 'ok') return false
  if (!evidence) return strict
  if (item.evidence === 'pre') return !evidence.probeCalls
  if (item.evidence === 'browser') return !evidence.browserCalls
  if (item.evidence === 'local') return !evidence.localVerified
  return strict
}
export const unverifiedClaims = (report, evidence, { strict = false } = {}) => (report && (evidence || strict) ? report.items.filter((item) => claimMissing(item, evidence, strict)) : [])

// 部署核对（lib/lark-deploy-check）算「核过」凭什么（11-29 复查：版本读不到、页面对不上、又没冒烟，原来照样记「部署核对通过」→
// bug 改「已推版」、@ 测试复验，其实什么都没核到）。「读不到不拦」只管叫不叫停，不等于核过：要有读到的正面事实——
//   · 核了的每个 C 端应用（check.apps）：站点版本含这次的部署提交 / 这页加载的 JS 里搜到这次的改动（fresh）/ 产物疑点被已部署环境的用例推翻；
//   · 没有能核产物的应用（只改后台等）：冒烟在已部署环境跑过。
// 没有就是「没验到」（不是没生效、不拦发版），note 写清哪个应用、为什么。叫停 / 冒烟红 / 疑点坐实这些「没生效」由调用方先判。
// apps：只看这几个应用（一项改动只问它改到的应用，lib/lark-deploy-changes）；不给看全部。纯函数。
export const deployCheckProofOf = (check, { apps = null } = {}) => {
  if (!check) return { verified: false, note: '部署核对没做成，版本没核' }
  const overruled = check.suspect?.settled === 'overruled' ? check.suspect.app : null
  const rows = (Array.isArray(check.apps) ? check.apps : []).filter((row) => !apps || apps.includes(row.app))
  if (!rows.length) {
    if (check.smoke === 'passed') return { verified: true }
    return { verified: false, note: check.smokeSpecs?.length ? '冒烟没跑出结果，部署没核到' : '这次没有能核版本 / 产物 / 冒烟的应用，部署没核到' }
  }
  const missing = rows.filter((row) => !(row.version?.ok === true || row.verdict === 'fresh' || row.app === overruled))
  if (!missing.length) return { verified: true }
  const why = (row) => (row.served && row.served !== row.app && row.note
    ? row.note
    : `${check.env || ''} ${row.app} 站点版本没读到${row.version?.live ? `（${row.version.live} 本地认不出）` : ''}，产物里也没核到这次的改动`.trim())
  return { verified: false, note: missing.map(why).join('；') }
}

// 凭证据站不住的「通过」降成「待验证」（只降这一项，不扣整段）。runner 在这之前已补测过、改了代码的还没测就不提交（aven 2026-10-28），
// 走到这里的只剩只读任务（复测 / 代答）。不往备注里加「这次没实测」：标签已经说明了，群里不出现这句（aven 10-28）。
export const applyRunEvidence = (report, evidence, { strict = false } = {}) => {
  if (!report || !(evidence || strict)) return report
  return { ...report, items: report.items.map((item) => (claimMissing(item, evidence, strict) ? { ...item, mark: 'unverified' } : item)) }
}

// 执行器按 aven 口吻写好的话（结果 JSON 的 say，lib/lark-worker-modes EXECUTOR_SAY_RULE）：text 群里那句、principal 私信负责人那句，出口原样发。
// 形状不对的整段落 null（出口按没写处理）；asserts 只认 true。
export const normalizeSay = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const text = str(raw.text)
  const principal = str(raw.principal, 1000)
  if (!text && !principal) return null
  return { text, principal, asserts: raw.asserts === true, source: str(raw.source, 300) }
}

// say 说了环境现状（asserts=true）凭什么算数——同上面条目的规则，不读 text 本身：依据要写；本轮要有探针 / 页面调用（会话读不到时一般任务不核、
// strict 的不算数）；自称实测的条目不能被降成待验证；打的环境要对（envCheck，lib/lark-env-target checkEnvTarget）。
// 站不住返回一句理由（worker 续会话让执行器重写一次，lib/lark-say-pass；仍站不住回写时收回不用），站得住 / 没断言返回 null。
export const unsupportedSay = ({ say, report = null, evidence = null, strict = false, envCheck = null }) => {
  if (!say?.text || say.asserts !== true) return null
  if (!say.source) return '没写依据'
  if (!evidence) return strict ? '读不到本轮的实测记录' : null
  if (!hasRunEvidence(evidence)) return '本轮没发过请求、也没开过页面'
  const claims = unverifiedClaims(report, evidence, { strict })
  if (claims.length) return `条目自称实测、本轮却没有对应的调用：${claims.map((item) => item.name).join('、').slice(0, 120)}`
  if (envCheck?.mismatch) return `这次实际测的是 ${envCheck.touched.join(' / ')}，不是说的 ${envCheck.targets.join(' / ')}`
  return null
}

// 回写后的结论（task.outcome）里还剩没凭据的东西：say 被收回（sayDropped，上面那条没过）、say 断言了现状却没写依据（asserts 且 source 空）、
// 条目被降成待验证（unverified 只由 applyRunEvidence / applyEnvCheck 打，模型写不出来）。只看结构字段，不读正文。返回一句理由或 null。
// 代 aven 发的单据此不从他的账号原样发、扣成草稿私信他（lib/lark-delivery decideGroupReply；11-28 全链路回放「提示 1」）。
export const unbackedClaimOf = (outcome) => {
  if (!outcome) return null
  if (outcome.sayDropped) return `原话收回了：${outcome.sayDropped}`
  if (outcome.say?.text && outcome.say.asserts === true && !outcome.say.source) return '说了现状却没写依据'
  const unverified = (outcome.report?.items || []).filter((item) => item?.mark === 'unverified')
  return unverified.length ? `这几条没凭据：${unverified.map((item) => item.name).join('、').slice(0, 120)}` : null
}

// 结构化结论 → 一段事实：执行器没写 say 时（旧任务 / 凭据没过被收回 / 没交）给出口改写的草稿，扣下给负责人看的草稿。
// 第一行答案（没有就对象），条目逐行带状态；不拼「通了 a 项，没通 b 项」这类话术（11-21：群里的话由执行器按 aven 口吻直接写）。
export const renderReport = (report) => {
  if (!report) return ''
  const sorted = [...report.items].sort((a, b) => ORDER.indexOf(a.mark) - ORDER.indexOf(b.mark))
  const lines = sorted.map((item) => `- ${item.mark === 'remark' ? '' : `${LABEL[item.mark]} `}${item.name}${item.note ? `：${item.note}` : ''}`)
  return [report.answer || report.subject, ...lines].filter(Boolean).join('\n')
}

// worker 回写的结构化结果（task.outcome）在网关再规整一遍（与 livesite lark-status 的 payload 归一同口径）：
// report 过 normalizeReport；字符串截 2000；数组截 40；类型不对的字段落 null；整体不是对象返回 null。
// 文本 result 仍并存（审计 / lark-bot status / 旧任务兜底），出口只读 outcome。
const str = (value, max = 2000) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null)
const strList = (value, max = 40) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()).slice(0, max).map((item) => item.trim().slice(0, 600)) : [])
const OUTCOME_KINDS = ['ai', 'ops', 'worker']
// 请求记录（collectProbeLog）：命令为空的丢，最多 PROBE_LOG_MAX 条，各字段按采集时的上限再截一遍；一条都没有落 null。
const normalizeProbes = (value) => {
  const list = Array.isArray(value)
    ? value.filter((item) => item && typeof item === 'object' && str(item.command)).slice(-PROBE_LOG_MAX)
      .map((item) => ({ at: str(item.at, 40), command: str(item.command, PROBE_COMMAND_MAX), output: str(item.output, PROBE_OUTPUT_MAX) }))
    : []
  return list.length ? list : null
}
// 交结果前核这一串时看到并按它改过结论的新消息（lib/lark-late-messages → outcome.lateSeen）：只留结构字段，网关据此把回复目标 / 本轮答的消息换过去
//（lib/lark-task-merge foldLateSeen，aven 11-25 PR-02679）。
export const normalizeLateSeen = (value) => {
  if (!Array.isArray(value)) return null
  const list = value.filter((item) => item && typeof item.messageId === 'string' && item.messageId.startsWith('om_')).slice(-20).map((item) => ({
    messageId: item.messageId, senderOpenId: str(item.senderOpenId, 80), sender: str(item.sender, 80), text: str(item.text, 500),
    at: Number.isFinite(Number(item.at)) ? Number(item.at) : null, replied: item.replied === true,
  }))
  return list.length ? list : null
}

// 群里怎么说（工作单 speak，lib/lark-work-order SPEAKS）：执行器写的 speak；旧结果 / 运维单的 groupSilent=true 当 silent。没写 = null（交付按「没写 speak 不发群、私信 aven」）。纯函数。
export const outcomeSpeakOf = (raw) => (SPEAKS.includes(raw?.speak) ? raw.speak : raw?.groupSilent === true ? 'silent' : null)

export const normalizeOutcome = (raw) => {
  if (!raw || typeof raw !== 'object') return null
  const followUps = Array.isArray(raw.followUps)
    ? raw.followUps.filter((item) => item && typeof item.owner === 'string' && item.owner.trim()).slice(0, 10).map((item) => ({ owner: item.owner.trim().slice(0, 40), items: strList(item.items, 10) }))
    : null
  // redChecks：提交时交回去改过还红的检查和红在哪（lib/lark-check-policy redChecksOf，12-09 D4），日报列出来；没有就不带这个键。
  const redChecks = Array.isArray(raw.change?.redChecks)
    ? raw.change.redChecks.filter((item) => item && typeof item.id === 'string' && item.id.trim()).slice(0, 10).map((item) => ({ id: item.id.trim().slice(0, 40), where: str(item.where, 200) }))
    : []
  const change = raw.change && typeof raw.change === 'object'
    ? { committed: Boolean(raw.change.committed), gate: str(raw.change.gate, 40), reason: str(raw.change.reason, 300), ...(redChecks.length ? { redChecks } : {}) }
    : null
  return {
    kind: OUTCOME_KINDS.includes(raw.kind) ? raw.kind : 'ai',
    summary: str(raw.summary),
    nextStep: str(raw.nextStep),
    failureKind: str(raw.failureKind, 40),
    owner: str(raw.owner, 80),
    warnings: strList(raw.warnings),
    blockers: strList(raw.blockers),
    noChangeReason: str(raw.noChangeReason, 40),
    basis: str(raw.basis, 1000),
    cause: str(raw.cause, 1000),
    webChangeAfter: typeof raw.webChangeAfter === 'boolean' ? raw.webChangeAfter : null,
    otherPortsPending: Array.isArray(raw.otherPortsPending) ? strList(raw.otherPortsPending) : null,
    envFix: raw.envFix && typeof raw.envFix === 'object' ? { env: str(raw.envFix.env, 20), commits: Number(raw.envFix.commits) || 0, inEnv: typeof raw.envFix.inEnv === 'boolean' ? raw.envFix.inEnv : null } : null,
    taskState: str(raw.taskState, 40),
    rootCauseLayer: str(raw.rootCauseLayer, 40),
    report: normalizeReport(raw.report),
    groupReply: str(raw.groupReply),
    say: normalizeSay(raw.say),
    sayDropped: str(raw.sayDropped, 200),
    detailDoc: str(raw.detailDoc, 20000),
    apiDoc: normalizeApiDoc(raw.apiDoc),
    apiBlocker: normalizeApiBlocker(raw.apiBlocker),
    envDown: normalizeEnvDown(raw.envDown),
    images: normalizeResultImages(raw.images),
    followUps: followUps && followUps.length ? followUps : null,
    probes: normalizeProbes(raw.probes),
    changedFiles: Array.isArray(raw.changedFiles) ? strList(raw.changedFiles, 100) : null,
    change,
    speak: outcomeSpeakOf(raw),
    contractConflict: contractConflictOf(raw.contractConflict),
    text: str(raw.text, 4000),
    ...(normalizeLateSeen(raw.lateSeen) ? { lateSeen: normalizeLateSeen(raw.lateSeen) } : {}),
    // aven 亲口说的那句的读法（lib/lark-said-promise-read 回写，网关 landSaidPromise 照它登记在等，aven 12-09 E1）；没有就不带这个键。
    ...(saidOutcomeOf(raw.saidPromise) ? { saidPromise: saidOutcomeOf(raw.saidPromise) } : {}),
  }
}
