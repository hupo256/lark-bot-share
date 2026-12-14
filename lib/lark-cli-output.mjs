/**
 * lark-cli 输出里的两个坑（加固计划 E2，aven 2026-11-14），纯函数、不 import 别的模块：lark-cli.mjs、长连接、文档预取、读 bug 记录都用。
 *
 * 一、升级提示。有新版本时 lark-cli 在 JSON 输出末尾带一段
 *   "_notice": { "update": { "command": "lark-cli update", "current": "1.0.98", "latest": "1.0.100", "message": "lark-cli 1.0.100 available, …" } }
 * 成功时它在 stdout 信封里（多一个顶层键，JSON.parse 不受影响）；失败时跟着信封打在 stderr——取 stderr 尾部当报错的地方
 * 拿到的全是这段提示，真实报错被挤掉（失败台账 11-05 ~ 11-07 有 9 条「读 bug 表 失败："lark-cli update", "current": "1.0.98", …」）。两层：
 *   ① 起 lark-cli 的地方都带 LARK_CLI_QUIET_ENV，从源头不产生提示（本机 1.0.98 实测：设了以后信封里没有 _notice）；
 *   ② 记失败信息前再剥一次：开关失效 / 版本变了 / 别的提示（_notice.skills、_notice.deprecated_command）也盖不住真实报错。
 *
 * 二、失败信封在 stderr。lark-cli 1.0.98 失败时 stdout 为空，{ ok:false, error:{…} } 整个（多行缩进）打在 stderr；
 * 只解析 stdout 的地方读不到 error，「取最后一行」的地方拿到的是一个「}」。larkCliErrorOf / larkCliErrorText 两边都认。
 */

export const LARK_CLI_QUIET_ENV = Object.freeze({ LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' })
// 起 lark-cli 子进程用的环境：本进程环境 + 关提示的两个开关 + 调用方额外给的（后者优先）。
export const larkCliEnv = (extra = null, base = process.env) => ({ ...base, ...LARK_CLI_QUIET_ENV, ...(extra || {}) })

// "_notice": { … }（对象最多嵌三层），连同它前面或后面的逗号一起去掉，剩下的仍是合法 JSON。
const NOTICE_OBJECT = String.raw`"_notice"\s*:\s*\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}`
const NOTICE_RE = new RegExp(String.raw`,\s*${NOTICE_OBJECT}|${NOTICE_OBJECT}\s*,?`, 'g')
export const stripLarkCliNotice = (text) => String(text || '').replace(NOTICE_RE, '')

const envelopeErrorIn = (text) => {
  const raw = String(text || '')
  const start = raw.search(/^\s*\{/m)
  if (start < 0) return null
  try {
    return JSON.parse(raw.slice(start, raw.lastIndexOf('}') + 1))?.error || null
  } catch {
    return null
  }
}
// 失败信封里的 error（{ type, subtype, code, message, … }）：stdout 优先，没有再看 stderr（lark-cli 1.0.98 的失败信封在 stderr，
// 前面可能还有 tip / uat-client 之类的普通行）。都解析不出返回 null。
export const larkCliErrorOf = (result) => envelopeErrorIn(result?.stdout) || envelopeErrorIn(result?.stderr)

// 结构化 error 压成一行「type/subtype: message」；没有结构化 error 返回 null（调用方自己回落到原文）。
export const larkCliErrorText = (result) => {
  const err = larkCliErrorOf(result)
  if (!err || !(err.type || err.message)) return null
  const kind = [err.type, err.subtype].filter(Boolean).join('/')
  const msg = String(err.message || '').replace(/\s+/g, ' ').trim()
  return [kind, msg].filter(Boolean).join(': ')
}
