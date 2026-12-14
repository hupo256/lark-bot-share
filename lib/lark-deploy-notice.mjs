/**
 * 上线通知（aven 11-10「重启上线后之前会收到通知，怎么现在都静默上线」）：
 * worker 每次启动比对「上次上线的版本」和现在的，变了就私信负责人一条「已上线」+ 这次带上的提交标题。
 * 放在新进程启动时发（不是排空重启发起时）：能发出来就说明新代码真的跑起来了。
 * 第一次（没有记录）只记不发；HEAD 读不到不发不记。
 *
 * 版本记两个仓库的（plan-hardening 5.3 ③）：bot 自己的 HEAD，和进程加载的共用件版本（ai-rules 的 HEAD + 共用件指纹，
 * lib/lark-shared-version）。共用件指纹变了才在私信里提——ai-rules 里和共用件无关的提交不算；只有共用件变了（bot 的 HEAD 没动）也发。
 * 11-28 起共用件指纹只含进程内加载的逻辑库 + 清单路径：规则 / 文档 / 命令行工具的提交不触发重启，也不出现在这条私信里。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

import { aiRulesRoot, larkBotRoot, larkDeployedHeadPath } from './lark-paths.mjs'

const MAX_LINES = 8

const gitOut = (root, args) => {
  const res = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  return res.status === 0 ? res.stdout.trim() : null
}
const short = (sha) => String(sha).slice(0, 7)
const commitLines = (commits) => [
  ...commits.slice(0, MAX_LINES).map((subject) => `- ${subject.length > 80 ? `${subject.slice(0, 80)}…` : subject}`),
  ...(commits.length > MAX_LINES ? [`- …另外 ${commits.length - MAX_LINES} 个提交`] : []),
]

// 纯函数：上线私信正文。commits = 本次新增的非合并提交标题（新到旧）。
// shared = 共用件变了时 { from, to, commits }（ai-rules 的提交，commits 只含动到共用件的），没变不传。
export const deployNoticeText = ({ from, to, commits = [], shared = null }) => {
  const sharedLines = shared ? [`共用件（ai-rules）${short(shared.from)} → ${short(shared.to)}${shared.commits?.length ? `，带上 ${shared.commits.length} 个提交：` : ''}`, ...commitLines(shared.commits || [])] : []
  if (from === to) return [`lark-bot 已重启上线：bot 代码没变（${short(to)}），更新的是共用件`, ...sharedLines].join('\n')
  return [`lark-bot 已重启上线 ${short(from)} → ${short(to)}${commits.length ? `，带上 ${commits.length} 个提交：` : '（只改了配置 / 运行环境）'}`, ...commitLines(commits), ...sharedLines].join('\n')
}

// 启动时调用：返回 { sent, text }。send(text, { idempotencyKey }) 由调用方注入（私信负责人）。
// shared：进程加载的共用件版本 { hash, head, paths }（createRuntimeVersion 的 shared()），读不到 / 不看为 null。
export const announceDeploy = async ({ send, root = larkBotRoot, stateFile = larkDeployedHeadPath, log = console.log, shared = null, sharedRoot = aiRulesRoot } = {}) => {
  const head = gitOut(root, ['rev-parse', 'HEAD'])
  if (!head) return { sent: false, text: null }
  let prev = null
  try {
    prev = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : null
  } catch {
    prev = null
  }
  if (!prev?.head) prev = null
  // 共用件读不到时沿用上次记的，不把记录冲掉。
  // sharedLiveHash：上线那一刻命令行工具 / 规则 / 文档的指纹（lib/lark-shared-version 的 liveHash）——它们提交即生效、不触发重启也不进私信，只在记录里留一笔
  const now = { head, sharedHead: shared?.head || prev?.sharedHead || null, sharedHash: shared?.hash || prev?.sharedHash || null, sharedLiveHash: shared?.liveHash || prev?.sharedLiveHash || null }
  const record = () => writeFileSync(stateFile, `${JSON.stringify({ ...now, at: new Date().toISOString() })}\n`)
  const sharedChanged = Boolean(prev?.sharedHash && now.sharedHash !== prev.sharedHash)
  if (!prev || (prev.head === head && !sharedChanged)) {
    // 没有记录、或记录里还没有共用件版本（升级前写的）：只记不发
    if (!prev || prev.sharedHash !== now.sharedHash) record()
    return { sent: false, text: null }
  }
  const subjects = (repo, range, paths = []) => (gitOut(repo, ['log', '--no-merges', '--format=%s', range, ...(paths.length ? ['--', ...paths] : [])]) || '').split('\n').filter(Boolean)
  const text = deployNoticeText({
    from: prev.head,
    to: head,
    commits: prev.head === head ? [] : subjects(root, `${prev.head}..${head}`),
    shared: sharedChanged ? { from: prev.sharedHead, to: now.sharedHead, commits: subjects(sharedRoot, `${prev.sharedHead}..${now.sharedHead}`, shared.paths || []) } : null,
  })
  try {
    const sent = await send(text, { idempotencyKey: `deploy-${head.slice(0, 12)}${sharedChanged ? `-${now.sharedHash}` : ''}` })
    if (sent && sent.ok === false) throw new Error(sent.reason || 'send failed')
    record()
    log(`[lark-worker] 已上线：bot ${short(prev.head)} → ${short(head)}，共用件（ai-rules）${sharedChanged ? `${short(prev.sharedHead)} → ${short(now.sharedHead)}` : now.sharedHead ? `${short(now.sharedHead)} 没变` : '版本读不到'}`)
    return { sent: true, text }
  } catch (error) {
    // 没发出去不记：下次启动再补发
    log(`[lark-worker] 上线通知私信失败（下次启动再发）：${String(error?.message || error).slice(0, 160)}`)
    return { sent: false, text }
  }
}
