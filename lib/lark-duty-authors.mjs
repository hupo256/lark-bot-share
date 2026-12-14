/**
 * 线上值班单改到别人的代码（aven 12-04）：改动的每个文件，在线上分支（origin/online）上最近一次不是合并、不是 jenkins 的提交是谁做的；
 * 不是他本人的，就要告诉那个人（分身私聊他一句改了哪几个文件、为什么；群里的回话草稿也带上 @ 他，由 aven 决定发不发）。
 * 是不是他本人只看结构：作者邮箱等于 config.duty.selfEmails 里的某个，或邮箱 @ 前面那段和这个仓库 git config user.email 的一样
 *（他有 aven.t@mail.example.com / aven.t@corp.example.com 两个）。作者名 → 谁交给 lib/lark-people resolvePerson（名录 / 通讯录），认不出不猜。
 * 纯函数 + 同步 git（只读、毫秒级）。
 */
import { gitAt } from './lark-worker-git.mjs'

export const DUTY_BASE_REF = 'origin/online'
// 机器人账号的提交（版本号、自动合并）不算谁的代码。
const BOT_AUTHOR_RE = /^(jenkins|gitlab|ci)@/i

const localPart = (email) => String(email || '').toLowerCase().split('@')[0]

// 一个文件在 ref 上最近一次算数的提交：{ name, email, sha } / null（新文件、读不到）。
export const lastAuthorOf = ({ cwd, file, ref = DUTY_BASE_REF, git = gitAt }) => {
  const out = git(cwd, ['log', '--no-merges', '-8', '--format=%H%x09%an%x09%ae', ref, '--', file])
  if (out.status !== 0) return null
  for (const line of String(out.stdout || '').split('\n')) {
    const [sha, name, email] = line.split('\t')
    if (sha && email && !BOT_AUTHOR_RE.test(email)) return { sha, name: name || null, email: email.toLowerCase() }
  }
  return null
}

// 是不是他本人（见文件头）。selfEmail：这个仓库的 git config user.email。
export const isSelfAuthor = ({ email, selfEmail = null, selfEmails = [] }) => {
  const mail = String(email || '').toLowerCase()
  if (!mail) return false
  if (selfEmails.map((item) => String(item).toLowerCase()).includes(mail)) return true
  return Boolean(selfEmail) && localPart(mail) === localPart(selfEmail)
}

/**
 * 改动文件里最近一次是别人提交的，按人归：[{ name, email, files: [...] }]（按文件数从多到少）。
 * 新文件、读不到提交的跳过；他本人的跳过。
 */
export const otherAuthorsOf = ({ cwd, files = [], ref = DUTY_BASE_REF, selfEmails = [], git = gitAt }) => {
  const selfEmail = String(git(cwd, ['config', 'user.email']).stdout || '').trim() || null
  const byEmail = new Map()
  for (const file of files) {
    const author = lastAuthorOf({ cwd, file, ref, git })
    if (!author || isSelfAuthor({ email: author.email, selfEmail, selfEmails })) continue
    const entry = byEmail.get(author.email) || { name: author.name, email: author.email, files: [] }
    entry.files.push(file)
    byEmail.set(author.email, entry)
  }
  return [...byEmail.values()].sort((a, b) => b.files.length - a.files.length)
}

// 提交之后（worker 在 lib/lark-task-runner 调）：这次分支相对 base 改了哪些文件，里面最近一次是别人提交的按人归。读不到返回 []。
// 临时 worktree 已经删了，在主仓里按分支名算（分支本地留着）。
export const dutyAuthorsAfterCommit = ({ repo, branch, baseRef = DUTY_BASE_REF, selfEmails = [], git = gitAt }) => {
  if (!repo || !branch) return []
  const diff = git(repo, ['diff', '--name-only', `${baseRef}...${branch}`])
  if (diff.status !== 0) return []
  const files = String(diff.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean)
  return otherAuthorsOf({ cwd: repo, files, ref: baseRef, selfEmails, git })
}
