/**
 * PRD 缓存文本资产的每日备份（docs/plan/plan-hardening-2026-11-14.md 第六节 E5；只给 worker：要跑 git 子进程）。
 * ~/.prd-cache 里的实测脚本、对接文档、PRD 文本进它自己的 git 仓库（收什么由缓存根的 .gitignore 白名单定，本模块不管）。
 * 每次跑日报任务后调一次 backupPrdCache（挂在 lib/lark-ops-run.mjs 的日报出口，日报发完才跑）：
 *   1. 缓存根自己不是仓库顶层（没 git init，或只是别的仓库的子目录）→ 跳过，什么都不动；
 *   2. git add -A；暂存里超过单文件上限的退出暂存（.gitignore 管不了大小）；
 *   3. 泄密扫描（lib/lark-prd-cache-secret-scan.mjs）：文档（.md，对接档按规矩写测试账号密码，aven 11-18）只命中「已知密钥原值」的，
 *      暂存区换成脱敏后的内容提交（工作区原文不动，下次 add 再换一遍，内容没变就不算变化）；脚本写死密码、或命中密钥形状的，
 *      退出暂存，不提交不推（脚本该改成运行时读账号文件，体检会提示）；
 *      日志和返回值只带文件路径与命中类型，不带内容；其余文件照常提交；
 *   4. 有变化才提交，提交信息带日期和变化文件数；
 *   5. 配了 origin 远端就推一次（当天没变化也推，补上之前没推成的）；没配不推；
 *   6. 结果记到状态文件（lib/lark-prd-cache-backup-state.mjs），体检据此报「几天没成功 / 有文件被拦」。
 * 任何一步失败只记一行日志、清空暂存区（工作区不动），返回 { status: 'failed' }，不抛错、不影响日报。git / 读文件 / 已知密钥 / 记账都可注入（单测不碰真实缓存）。
 * 返回 { status: skipped | clean | committed | failed, files, skippedLarge: [路径], blocked: [{ file, types }], remote, pushed, reason? }。
 */

import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { prdCacheRoot } from './lark-paths.mjs'
import { recordBackupRun } from './lark-prd-cache-backup-state.mjs'
import { loadKnownSecrets, redactKnownSecrets, scanTextForSecrets } from './lark-prd-cache-secret-scan.mjs'

export const PRD_BACKUP_MAX_FILE_BYTES = 1024 * 1024
export const PRD_BACKUP_LOCAL_TIMEOUT_MS = 120_000
export const PRD_BACKUP_PUSH_TIMEOUT_MS = 60_000
// 不许等人输入：凭证 / 口令提示一律当失败（launchd 下没人答，会把 worker 挂住），再加超时兜底。
export const PRD_BACKUP_GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never', GCM_INTERACTIVE: 'never' }

export const gitIn = (root, { spawn = spawnSync, env = process.env } = {}) => (args, { timeout = PRD_BACKUP_LOCAL_TIMEOUT_MS, input = null } = {}) =>
  spawn('git', ['-C', root, ...args], { encoding: 'utf8', timeout, ...(input == null ? { stdio: ['ignore', 'pipe', 'pipe'] } : { input, stdio: ['pipe', 'pipe', 'pipe'] }), env: { ...env, ...PRD_BACKUP_GIT_ENV } })

const firstLine = (text) => String(text || '').trim().split('\n')[0].slice(0, 160)
const succeeded = (out) => out?.status === 0
const failureOf = (out) => firstLine(out?.stderr) || firstLine(out?.error?.message) || `退出码 ${out?.status ?? '无'}`
const localDate = (ms) => new Date(ms).toLocaleDateString('sv-SE')

// 已删除的文件（ENOENT）没有内容可扫；别的原因读不了的按命中处理——没看过的不往外推。
const scanFile = ({ path, readText, known }) => {
  try {
    return scanTextForSecrets(readText(path), { known })
  } catch (error) {
    return error?.code === 'ENOENT' ? [] : ['读不了，没法扫']
  }
}

export const backupPrdCache = ({
  root = prdCacheRoot,
  git = gitIn(root),
  sizeOf = (path) => statSync(path).size,
  readText = (path) => readFileSync(path, 'utf8'),
  knownSecrets = loadKnownSecrets,
  maxFileBytes = PRD_BACKUP_MAX_FILE_BYTES,
  now = Date.now,
  log = console.log,
  record = recordBackupRun,
} = {}) => {
  const say = (text) => log(`[lark-worker] PRD 缓存备份：${text}`)
  let isRepoTop = false
  const attempt = () => {
    // --show-prefix 为空 = 缓存根就是仓库顶层。缓存根只是外层仓库的子目录时不动，否则 add -A 会把文件加进外层仓库。
    const top = git(['rev-parse', '--show-prefix'])
    if (!succeeded(top) || String(top.stdout || '').trim() !== '') return { status: 'skipped', reason: 'not-a-repo' }
    isRepoTop = true
    const must = (args, opts) => {
      const out = git(args, opts)
      if (!succeeded(out)) throw new Error(`git ${args[0]} 没成功：${failureOf(out)}`)
      return out
    }
    const staged = () => String(must(['diff', '--cached', '--name-only', '-z']).stdout || '').split('\0').filter(Boolean)
    // 已删除的文件读不到大小，按 0 算（删除照常提交）。
    const tooLarge = (file) => {
      try {
        return sizeOf(join(root, file)) > maxFileBytes
      } catch {
        return false
      }
    }
    must(['add', '-A'])
    const added = staged()
    const skippedLarge = added.filter(tooLarge)
    const known = added.length ? knownSecrets() : []
    const hitFiles = added.filter((file) => !skippedLarge.includes(file)).flatMap((file) => {
      const types = scanFile({ path: join(root, file), readText, known })
      return types.length ? [{ file, types }] : []
    })
    // 文档只命中已知原值的：暂存区换成脱敏版（hash-object 写对象、update-index 指过去），工作区不动。
    const redacted = hitFiles.filter(({ file }) => {
      if (!file.endsWith('.md') || !hitFiles.find((hit) => hit.file === file).types.every((type) => type.startsWith('已知密钥值'))) return false
      let clean = null
      try { clean = redactKnownSecrets(readText(join(root, file)), { known }) } catch {}
      if (clean == null) return false
      const blob = String(must(['hash-object', '-w', '--stdin'], { input: clean }).stdout || '').trim()
      must(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`])
      return true
    }).map(({ file }) => file)
    const blocked = hitFiles.filter(({ file }) => !redacted.includes(file))
    if (redacted.length) say(`${redacted.length} 个文件里有测试账号密码，按脱敏版提交（原文留在本机）：${redacted.slice(0, 5).join('、')}${redacted.length > 5 ? ' 等' : ''}`)
    const dropped = [...skippedLarge, ...blocked.map(({ file }) => file)]
    // reset 而不是 restore --staged：仓库还没有任何提交时后者解析不了 HEAD。
    if (dropped.length) must(['reset', '-q', '--', ...dropped])
    if (skippedLarge.length) say(`${skippedLarge.length} 个文件超过 ${Math.round(maxFileBytes / 1024)} KB 没收：${skippedLarge.slice(0, 5).join('、')}${skippedLarge.length > 5 ? ' 等' : ''}`)
    if (blocked.length) say(`${blocked.length} 个文件被泄密扫描拦下，没提交：${blocked.slice(0, 5).map(({ file, types }) => `${file}（${types.join('、')}）`).join('、')}${blocked.length > 5 ? ' 等' : ''}`)
    const files = dropped.length || redacted.length ? staged() : added
    if (files.length) must(['commit', '-q', '-m', `备份 ${localDate(now())}：变化 ${files.length} 个文件`])
    const push = pushIfRemote(git)
    say(`${files.length ? `已提交 ${files.length} 个文件` : '没有变化'}；${push.pushed ? '已推送' : push.reason}`)
    return { status: files.length ? 'committed' : 'clean', files: files.length, skippedLarge, blocked, redacted, remote: push.remote, pushed: push.pushed, ...(push.remote && !push.pushed ? { reason: push.reason } : {}) }
  }
  let result
  try {
    result = attempt()
  } catch (error) {
    // 半路失败时暂存区里可能留着没扫过 / 被拦的文件：尽力清空暂存（工作区不动），免得之后有人手动 commit 把它们带进去。
    // 只在确认过缓存根是仓库顶层之后才清，否则会动到外层仓库的暂存区。
    try {
      if (isRepoTop) git(['reset', '-q'])
    } catch {}
    say(`没做成，下次日报再试：${firstLine(error?.message || error)}`)
    result = { status: 'failed', reason: firstLine(error?.message || error) }
  }
  if (result.status === 'skipped') return result
  try {
    record({ result, now: now() })
  } catch (error) {
    say(`这次的结果没记上（体检看不到这一次）：${firstLine(error?.message || error)}`)
  }
  return result
}

// 配了 origin 才推；推不上去只说明原因，提交留在本地，下次再推。
const pushIfRemote = (git) => {
  if (!succeeded(git(['remote', 'get-url', 'origin']))) return { remote: false, pushed: false, reason: '没配 origin 远端，只留在本地' }
  const out = git(['push', '--quiet', 'origin', 'HEAD'], { timeout: PRD_BACKUP_PUSH_TIMEOUT_MS })
  return succeeded(out) ? { remote: true, pushed: true, reason: null } : { remote: true, pushed: false, reason: `推送没成功（提交留在本地，下次再推）：${failureOf(out)}` }
}
