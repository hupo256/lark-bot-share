#!/usr/bin/env node
/**
 * 负责人私信会话自己动手的命令行（aven 12-10，docs/plan/plan-principal-session-2026-12-10.md B）：放行 / 结掉扣下的草稿、看 / 结单、改 bug 状态。
 * 只把话递给网关（POST /lark/principal/<动作>，lib/lark-routes-principal），逻辑都在网关侧；发环境不在这里（走老路）。
 *
 *   node scripts/lark-dm.mjs drafts --as-task <本条任务 id>
 *   node scripts/lark-dm.mjs release <id> [--text-file <改过的话>] --as-task <id>    不带 --text-file 就照草稿原句发
 *   node scripts/lark-dm.mjs drop <id> --as-task <id>                                不回了，结掉这条草稿
 *   node scripts/lark-dm.mjs tasks --as-task <id>
 *   node scripts/lark-dm.mjs close <任务 id> [--reason cancelled|no_longer_needed|completed_elsewhere] --as-task <id>
 *   node scripts/lark-dm.mjs bug-status <BUG-号> "<状态>" --as-task <id>
 *
 * stdout 一行 JSON：成了 { ok: true, what, messageId?… }，没成 { ok: false, code, reason }。退出码：0 成了 / 1 没成 / 2 参数错。
 * code=unknown：请求发出去了但没等到结果（超时 / 断开），可能已经做成——先用 drafts / tasks 核，别直接重来。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { secretHeaders } from '../lib/lark-config.mjs'
import { defaultGatewayUrl } from '../lib/lark-constants.mjs'

export const DM_USAGE = 'usage: lark-dm.mjs drafts | release <id> [--text-file <文件>] | drop <id> | tasks | close <id> [--reason cancelled|no_longer_needed|completed_elsewhere] | bug-status <BUG-号> "<状态>"，都带 --as-task <本条任务 id>'
// 动作 → 按位置的参数名。
const POSITIONAL = Object.freeze({ drafts: [], release: ['id'], drop: ['id'], tasks: [], close: ['id'], 'bug-status': ['id', 'status'] })
const FLAGS = Object.freeze({ '--as-task': 'asTask', '--text-file': 'textFile', '--reason': 'closureReason' })
const ONLY_FOR = Object.freeze({ textFile: 'release', closureReason: 'close' })
const CLOSURE_REASONS = ['cancelled', 'no_longer_needed', 'completed_elsewhere']
// 放行前可能要先按新情况改一遍（开模型）、改 bug 表要排队等写锁：给足时间，别在做成之前断开。
const TIMEOUT_MS = 280_000

/** 参数 → { action, body, textFile } 或 { error }。纯函数。 */
export const parseDmArgs = (argv = []) => {
  const opts = {}
  const words = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) words.push(arg)
    else if (!FLAGS[arg]) return { error: `不认识的参数：${arg}` }
    else {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) return { error: `${arg} 后面要跟值` }
      opts[FLAGS[arg]] = value
      i += 1
    }
  }
  const [action, ...rest] = words
  if (!Object.hasOwn(POSITIONAL, action || '')) return { error: action ? `没有「${action}」这个动作` : '没给动作' }
  const names = POSITIONAL[action]
  if (rest.length !== names.length) return { error: `${action} 要 ${names.length} 个参数，给了 ${rest.length} 个` }
  const stray = Object.keys(ONLY_FOR).find((key) => opts[key] && ONLY_FOR[key] !== action)
  if (stray) return { error: `${Object.keys(FLAGS).find((flag) => FLAGS[flag] === stray)} 只跟 ${ONLY_FOR[stray]} 一起用` }
  if (opts.closureReason && !CLOSURE_REASONS.includes(opts.closureReason)) return { error: `--reason 只认 ${CLOSURE_REASONS.join(' / ')}` }
  if (!opts.asTask) return { error: '缺 --as-task <本条任务 id>' }
  const { textFile = null, ...body } = opts
  return { action, body: { ...body, ...Object.fromEntries(names.map((name, i) => [name, rest[i]])) }, textFile }
}

/** 递给网关，返回它的 JSON；连不上 / 没等到结果也返回 ok=false，不抛。 */
export const postDmAction = async ({ action, body, url = defaultGatewayUrl, headers = secretHeaders(), fetchImpl = fetch }) => {
  try {
    const response = await fetchImpl(`${url}/lark/principal/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) })
    const out = JSON.parse(await response.text())
    return response.ok && out.ok === true ? out : { ...out, ok: false, code: out.code || 'failed', reason: out.reason || out.error || `HTTP ${response.status}` }
  } catch (error) {
    const refused = error?.cause?.code === 'ECONNREFUSED'
    return { ok: false, code: refused ? 'gateway_down' : 'unknown', reason: refused ? `没连上网关（${url}）` : `没等到网关的结果，可能已经做成，先核再说：${String(error?.message || error).slice(0, 160)}` }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const finish = (out, code) => {
    console.log(JSON.stringify(out))
    process.exitCode = code
  }
  const parsed = parseDmArgs(process.argv.slice(2))
  let text = null
  if (!parsed.error && parsed.textFile) {
    try {
      text = readFileSync(parsed.textFile, 'utf8').trim()
      if (!text) parsed.error = '--text-file 是空的'
    } catch (error) {
      parsed.error = `--text-file 读不了：${error.message}`
    }
  }
  if (parsed.error) {
    console.error(DM_USAGE)
    finish({ ok: false, code: 'bad_request', reason: parsed.error }, 2)
  } else {
    const out = await postDmAction({ action: parsed.action, body: { ...parsed.body, ...(text ? { text } : {}) } })
    finish(out, out.ok ? 0 : 1)
  }
}
