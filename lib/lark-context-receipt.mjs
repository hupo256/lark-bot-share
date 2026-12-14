/**
 * 上下文回执（aven 11-26，借鉴 multica server/internal/daemon/context_receipt.go）：每次调执行器记一份「这次给了模型哪些上下文、各多大、
 * 怎么送进去的、有多确定它真读到了」，追加到审计旁边的 <审计>.context.jsonl（一次调用一行；分析 / 实施 / 交结果前复核等补充步骤各一行）。
 * 只记元数据：大小、短 hash、相对路径、名字；正文不另存（原文在审计 .log 里）。查「它当时手里有没有 X」不用再翻整份事件流。
 *
 * 送达方式（via）与确定程度（load，从强到弱）：
 *   · sent：我们放进了它收到的请求（系统层 --append-system-prompt、提示走命令行 / stdin、--resume 续的会话、运行中塞的补充）；
 *   · runtime：claude 的 init 事件自己报的（版本、模型、权限模式、读目录、插件、记忆目录）；
 *   · read：提示里点名的文件，事件流里它确实用工具读过 / 碰过这个路径；
 *   · not-read：点名了、文件在，但整轮没碰过（「强制先读」的文档没读，查乌龙时先看这一条）；
 *   · on-disk：工作目录里有（CLAUDE.md / AGENTS.md），没有凭据证明这次加载了；AGENTS.md 在 init 报了 agents-md 插件时记 runtime；
 *   · dropped：给了但没用上（续会话续不上、换完整提示开了新会话）。
 * 纯记账：任何一步出错都不影响执行（调用方 try 掉）。
 */

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'

export const CONTEXT_RECEIPT_VERSION = 1
const MAX_FILES = 40
const HASH_MAX_BYTES = 2 * 1024 * 1024
// 路径到空白、引号、括号、中文标点为止（「…/prd.md。写结果文件」不能把句号后面也吞进去）。
const PATH_IN_TEXT = /(?:^|[\s`'"（(：:，,=<])(\/(?:Users|private|var|tmp|opt|Volumes)\/[^\s`'"）)，,；;>。、：（「」]+)/g

const shortHash = (value) => createHash('sha1').update(value).digest('hex').slice(0, 10)
const textEntry = (source, text, via) => ({ source, chars: text.length, hash: shortHash(text), via, load: 'sent' })
const tidy = (path, cwd) => {
  if (cwd && (path === cwd || path.startsWith(`${cwd}/`))) return relative(cwd, path) || '.'
  return path.startsWith(`${homedir()}/`) ? `~/${relative(homedir(), path)}` : path
}

// 提示里点名的、磁盘上真有的文件（不含目录），去掉句末标点，最多 MAX_FILES 个。纯函数（只读磁盘）。
export const referencedFilesOf = (text) => {
  const found = new Set()
  for (const match of String(text || '').matchAll(PATH_IN_TEXT)) {
    const path = match[1].replace(/[.。、:：]+$/, '')
    if (found.size >= MAX_FILES) break
    try {
      if (isAbsolute(path) && existsSync(path) && statSync(path).isFile()) found.add(path)
    } catch {
      // 读不了就不记
    }
  }
  return [...found]
}

const fileEntry = (path, cwd, touched) => {
  const { size } = statSync(path)
  return { source: 'file', path: tidy(path, cwd), bytes: size, ...(size <= HASH_MAX_BYTES ? { hash: shortHash(readFileSync(path)) } : {}), via: 'referenced', load: touched ? 'read' : 'not-read' }
}

// 一次执行器调用的回执。feed(stdout 原文) 收 init 和工具调用；wrapSteer 给插话记数；write(...) 收尾时追加一行。
export const createContextReceipt = ({ kind, executor, cwd = null, promptText = '', systemPromptText = null, promptVia = 'argv', resumeSessionId = null, now = () => new Date() }) => {
  const prompt = String(promptText || '')
  const files = referencedFilesOf(`${systemPromptText || ''}\n${prompt}`)
  const needles = files.map((path) => [path, cwd && path.startsWith(`${cwd}/`) ? relative(cwd, path) : null])
  const touched = new Set()
  const supplement = { count: 0, messages: 0, chars: 0 }
  let runtime = null
  let spawns = 0 // 每起一个子进程（含重试 / 续会话）吐一个 init
  let buffer = ''
  const onLine = (line) => {
    if (line.includes('"subtype":"init"') && line.includes('"type":"system"')) {
      spawns += 1
      if (runtime) return
      const init = JSON.parse(line)
      runtime = {
        version: init.claude_code_version || null, model: init.model || null, permissionMode: init.permissionMode || null, sessionId: init.session_id || null,
        tools: (init.tools || []).length, plugins: (init.plugins || []).map((item) => item.name), addDirs: (init.additional_directories || []).map((dir) => tidy(dir, cwd)),
        memory: init.memory_paths || null,
      }
      return
    }
    if (!line.includes('"tool_use"') || !line.includes('"type":"assistant"')) return
    const message = JSON.parse(line)
    for (const block of message.message?.content || []) {
      if (block.type !== 'tool_use') continue
      const input = JSON.stringify(block.input || {})
      for (const [path, rel] of needles) if (input.includes(path) || (rel && input.includes(rel))) touched.add(path)
    }
  }
  return {
    feed(text) {
      buffer += text
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) {
        try {
          onLine(line)
        } catch {
          // 坏行不影响记账
        }
      }
    },
    wrapSteer(steer) {
      if (!steer) return steer
      return { ...steer, delivered: (got) => {
        supplement.count += 1
        supplement.messages += got?.messages?.length || 0
        supplement.chars += String(got?.text || '').length
        return steer.delivered?.(got)
      } }
    },
    build({ sessionId = null, resumeFallback = false } = {}) {
      const projectDocs = ['CLAUDE.md', 'AGENTS.md'].filter((name) => cwd && existsSync(join(cwd, name))).map((name) => {
        const body = readFileSync(join(cwd, name))
        const viaPlugin = name === 'AGENTS.md' && runtime?.plugins.some((plugin) => /agents-md/.test(plugin))
        return { source: 'project-doc', path: name, bytes: body.length, hash: shortHash(body), via: 'auto-load', load: viaPlugin ? 'runtime' : 'on-disk' }
      })
      return {
        v: CONTEXT_RECEIPT_VERSION, at: now().toISOString(), kind, executor, attempts: spawns || 1, sessionId: sessionId || runtime?.sessionId || null,
        ...(runtime ? { runtime } : {}),
        sources: [
          ...(systemPromptText ? [textEntry('system', String(systemPromptText), 'append-system-prompt')] : []),
          textEntry('prompt', prompt, promptVia),
          ...(resumeSessionId ? [{ source: 'session', id: resumeSessionId, via: 'resume', load: resumeFallback ? 'dropped' : 'sent' }] : []),
          ...(supplement.count ? [{ source: 'supplement', ...supplement, via: 'hook', load: 'sent' }] : []),
          ...files.map((path) => fileEntry(path, cwd, touched.has(path))),
          ...projectDocs,
        ],
      }
    },
  }
}

// 审计 .log 旁边的回执文件：<审计>.context.jsonl。
export const contextReceiptPathOf = (auditLogPath) => (auditLogPath ? auditLogPath.replace(/(\.log)?$/, '.context.jsonl') : null)
export const appendContextReceipt = (auditLogPath, receipt) => {
  const path = contextReceiptPathOf(auditLogPath)
  if (path) appendFileSync(path, `${JSON.stringify(receipt)}\n`, { mode: 0o600 })
}
