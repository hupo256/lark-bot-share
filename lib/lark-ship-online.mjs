/**
 * 「发 OL」（aven 12-04，docs/plan/plan-ship-online-2026-12-04.md 第 3、4 步）：负责人说「发 OL <需求号>」（这一次的 push 授权，同发 dev / test / pre），
 * bot 把功能分支推上去（不强推）、建 / 复用 feature→online 的 MR，再从他的账号（出口按去向表定身份）发到 Web组 @Marlow 送审。
 *   · MR：标题「[需求号] 需求名」（需求名查需求池，查不到用「Merge <分支> into online」），描述写本需求自己的提交要点，
 *     Labels 按本需求自己的提交改到的 apps/<目录>（同 lib/lark-ship pickShipLabels）。
 *   · 不合、不等 Jenkins、不登记部署等待、不复测；合 MR、Jenkins 构建、发 OPS 邮件是 Marlow 的事。
 *   · 查 MR 能不能合：GitLab 报冲突就在 Web组 那句里加「有冲突麻烦帮忙解决」交给 Marlow——不在功能分支 / online 上解、不推 online。
 *   · Web组 那句照 aven 以往的格式：<MR 链接> [需求号]需求名 验收通过，需发 OL，麻烦帮助 review & mr[，有冲突麻烦帮忙解决] [双手合十] @Marlow  QA: @x  PM: @y。
 *     Marlow 按名字问名录、名录没有再在 Web组 成员里按名字找（lib/lark-people resolvePerson）；认不出就不发群，私信负责人原文让他自己发。
 *     PM / QA 只取名录里这个需求登记的（lib/lark-people holdersOf），拿不到就不写，不编。
 * dryRun：不推、不建 MR、不发群，只算出要建的 MR 和要发的那句（冲突用本地 git merge-tree 试合判断）。
 */
import { holdersOf, resolvePerson } from './lark-people.mjs'
import { isDmOriginTask } from './lark-outbound-routes.mjs'
import { matchShippableId, SHIP_REF_ID } from './lark-project-id.mjs'
import { ownCommitRange, pickShipLabels, resolveShipBranch } from './lark-ship.mjs'
import { mentionTag } from './lark-human-text.mjs'

export const ONLINE_ENV = 'online'
// 送审发到哪、@ 谁：只读运行配置 shipOnline.chatId（Web组）/ reviewer；群没有缺省值——没配就不推、不建 MR，免得换个地方跑也往真实的群里发
export const SHIP_ONLINE_DEFAULTS = Object.freeze({ reviewer: 'Marlow' })
export const shipOnlineSettingsOf = (config = {}) => ({
  chatId: config?.shipOnline?.chatId || null,
  reviewer: config?.shipOnline?.reviewer || SHIP_ONLINE_DEFAULTS.reviewer,
})

const MAX_POINTS = 20
const tail = (res, n = 300) => `${res?.stderr || ''}\n${res?.stdout || ''}`.trim().slice(-n)
const short = (sha) => String(sha || '').slice(0, 8)
// 提交标题开头连着的一串需求号 / bug 编号（「PR-02838 BUG-8444：」）
const LEADING_SHIP_REFS_RE = new RegExp(`^(?:${SHIP_REF_ID}[\\s:：]*)+`, 'i')

/**
 * 提交标题 → 改动要点（纯）：去掉 Conventional 前缀 / bot 改码单的「lark task:」、开头的需求号、末尾的原消息 id
 * （「fix: PR-02838 划转…」→「划转…」；「lark task: PR-02838：隐藏仓位 [om_x…]」→「隐藏仓位」）。
 */
export const changePointOf = (subject) => String(subject || '').trim()
  .replace(/^(?:\w+(?:\([^)]*\))?!?|lark task):\s*/i, '').replace(LEADING_SHIP_REFS_RE, '').replace(/\s*\[om_\w+\]$/, '').trim()

/** MR 标题（纯）。 */
export const onlineMrTitle = ({ projectId, title, branch }) => `${projectId ? `[${projectId}] ` : ''}${title || `Merge ${branch} into ${ONLINE_ENV}`}`

/** MR 描述（纯）：改动要点，一条提交一行，去重，最多 20 条。 */
export const onlineMrDescription = ({ subjects = [] }) => {
  const points = [...new Set(subjects.map(changePointOf).filter(Boolean))]
  if (!points.length) return ''
  return ['改动要点：', ...points.slice(0, MAX_POINTS).map((point) => `- ${point}`), ...(points.length > MAX_POINTS ? [`- …另有 ${points.length - MAX_POINTS} 条`] : [])].join('\n')
}

const atOf = (person) => mentionTag(person.openId, person.name)

/** Web组 送审那句（纯）。reviewer 必须认出了 openId（调用方核）；pm / qa：[{ name, openId }]，没有就不写。 */
export const shipOnlineReviewText = ({ mrUrl, projectId = null, title = null, conflict = false, reviewer, pm = [], qa = [] }) => {
  const what = projectId ? ` [${projectId}]${title || ''}` : title ? ` ${title}` : ''
  const head = `${mrUrl}${what} 验收通过，需发 OL，麻烦帮助 review & mr${conflict ? '，有冲突麻烦帮忙解决' : ''} [双手合十] ${atOf(reviewer)}`
  const roles = [qa.length ? `QA: ${qa.map(atOf).join(' ')}` : null, pm.length ? `PM: ${pm.map(atOf).join(' ')}` : null].filter(Boolean)
  return roles.length ? `${head}  ${roles.join('  ')}` : head
}

/**
 * 推分支 + 建 / 复用 MR + 查冲突。deps：git(args)、gitlab（lib/lark-gitlab）、prdText、lookupTitle、dirtyWorktreeOf。
 * 返回 { status: 'ready', branch, projectId, title, labels, mr: { iid, url, created }, conflict, notes, headSha } 或 { status: 'done' | 'blocked' | 'failed', text }。
 */
export const prepareOnlineMr = async ({ task, action, deps, dryRun = false }) => {
  const { git, gitlab } = deps
  const say = (status, text) => ({ status, text })
  const fetchAll = git(['fetch', '-q', '--prune', 'origin'])
  if (fetchAll.status !== 0) return say('failed', `git fetch 失败，没动手：${tail(fetchAll)}`)
  const refs = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes/origin'])
  const branches = String(refs.stdout || '').split('\n').map((line) => line.trim().replace(/^origin\//, '')).filter(Boolean)
  const fromGroup = !isDmOriginTask(task)
  const picked = resolveShipBranch({ action: { ...action, env: ONLINE_ENV }, quotedBranch: task.quotedBranch || null, quotedProjectId: task.quotedProject || null, chatProjectId: fromGroup ? task.project || null : null, branches })
  if (picked.error) return say('blocked', picked.error)
  const branch = picked.branch
  const projectId = action.projectId || matchShippableId(branch)

  // 推分支（本地有才推；不强推）。dryRun 不推：按本地分支算（就是要推上去的那份）
  const notes = []
  const hasLocal = git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0
  if (hasLocal && !dryRun) {
    const push = git(['push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`])
    if (push.status !== 0) return say('failed', `推 ${branch} 被拒，没建 MR：${tail(push)}\n（多半是远程有本地没有的提交，先拉下来合好再说。）`)
    const dirty = deps.dirtyWorktreeOf?.(branch)
    if (dirty) notes.push(`${dirty} 里还有没提交的改动，这次没带上。`)
    git(['fetch', '-q', 'origin', branch])
  }
  const ref = dryRun && hasLocal ? `refs/heads/${branch}` : `origin/${branch}`
  const head = git(['rev-parse', '--verify', '--quiet', ref])
  if (head.status !== 0) return say('failed', `远程没有 ${branch}（本地也没有可推的），没建 MR。`)
  const headSha = String(head.stdout).trim()
  if (git(['merge-base', '--is-ancestor', headSha, `origin/${ONLINE_ENV}`]).status === 0) {
    return say('done', `${branch}（${short(headSha)}）已经整个在 online 上了，不用再建 MR。`)
  }

  // 本需求自己的提交：Labels、MR 描述都按它
  const own = ownCommitRange({ git, ref, env: ONLINE_ENV })
  const changed = [...new Set(String(git(['log', '--no-merges', '--name-only', '--format=', ...own]).stdout || '').split('\n').map((line) => line.trim()).filter(Boolean))]
  const subjects = String(git(['log', '--no-merges', '--format=%s', ...own]).stdout || '').split('\n').map((line) => line.trim()).filter(Boolean)
  const known = await gitlab.listLabels()
  const labelPick = pickShipLabels({ changed, known, text: task.text, prdText: deps.prdText, projectId })
  if (labelPick.note) notes.push(labelPick.note)
  if (!labelPick.labels.length) {
    return say('blocked', `${branch} 只改了公共目录（${changed.slice(0, 5).join('、')}${changed.length > 5 ? ' 等' : ''}），判断不出该打哪些 Labels，没建 MR。回我「发 OL ${branch} web-next admin」这样点名。`)
  }
  const labels = labelPick.labels
  const title = deps.lookupTitle?.(projectId) || null
  const mrTitle = onlineMrTitle({ projectId, title, branch })
  const description = onlineMrDescription({ subjects })

  const existing = await gitlab.findOpenMr({ source: branch, target: ONLINE_ENV })
  if (dryRun) {
    // 试合（只读，不落任何引用）：git merge-tree --write-tree 有冲突退出 1
    const trial = git(['merge-tree', '--write-tree', '--name-only', `origin/${ONLINE_ENV}`, headSha])
    const conflict = trial.status === 1
    return { status: 'ready', dryRun: true, branch, projectId, title, labels, mrTitle, description, headSha, notes, conflict,
      mr: existing ? { iid: existing.iid, url: existing.web_url, created: false } : { iid: null, url: null, created: true } }
  }
  let mr = existing
  if (!mr) mr = await gitlab.createMr({ source: branch, target: ONLINE_ENV, title: mrTitle, labels, description })
  else {
    const missing = labels.filter((label) => !(mr.labels || []).includes(label))
    if (missing.length) mr = { ...mr, ...(await gitlab.addLabels({ iid: mr.iid, labels: missing })) }
  }
  const verdict = await gitlab.waitMergeState(mr.iid)
  if (verdict.state === 'merged') return say('done', `${branch} 的 online MR 已经合了：${mr.web_url}`)
  if (verdict.state === 'blocked') notes.push(`GitLab 说现在合不了：${verdict.reason || '不能合'}（照常送审，Marlow 看）。`)
  return { status: 'ready', branch, projectId, title, labels, mrTitle, description, headSha, notes, conflict: verdict.state === 'conflict',
    mr: { iid: mr.iid, url: mr.web_url, created: !existing } }
}

/** 送审那句里要 @ 的人：Marlow（名录 → Web组 成员按名字找）、本需求登记的 PM / QA。返回 { reviewer, pm, qa }（reviewer 认不出为 null）。 */
export const reviewPeopleOf = async ({ projectId, config = {}, settings, deps = {} }) => {
  // 名录没有再在 Web组 成员里按名字找（只读，负责人身份列成员）；成员只列一次
  let members = null
  const lookup = deps.listMembers ? async (name) => {
    members ||= (await deps.listMembers({ chatId: settings.chatId })) || []
    return members.find((member) => member.name === name)?.id || null
  } : null
  const person = await (deps.resolvePerson || resolvePerson)(settings.reviewer, { config, lookup })
  const holders = async (role) => (projectId ? (await (deps.holdersOf || holdersOf)({ project: projectId, role, config })).map((h) => ({ name: h.name, openId: h.id })).filter((h) => h.openId && h.name) : [])
  return { reviewer: person?.openId ? { name: settings.reviewer, openId: person.openId } : null, pm: await holders('产品'), qa: await holders('测试') }
}

/**
 * 跑一次「发 OL」：建 MR → 组 Web组 那句 → 发（dryRun 只返回要发的）。deps 除 prepareOnlineMr 的之外：sendChatNote、listMembers、resolvePerson / holdersOf（单测换）。
 * 返回 { status, text, review? }：text 是给负责人的结果（运维出口私信他）。
 */
export const runShipOnline = async ({ task, action, config = {}, deps, dryRun = false }) => {
  const settings = shipOnlineSettingsOf(config)
  if (!settings.chatId) return { status: 'blocked', text: '没动手：运行配置里没有 shipOnline.chatId（送审发到哪个群），没推、没建 MR。' }
  const prepared = await prepareOnlineMr({ task, action, deps, dryRun })
  if (prepared.status !== 'ready') return prepared
  const people = await reviewPeopleOf({ projectId: prepared.projectId, config, settings, deps })
  const mrUrl = prepared.mr.url || '<MR 链接（建好后）>'
  const mrLine = `- MR：${prepared.mr.url || `（将新建）${prepared.mrTitle}`}（Labels ${prepared.labels.join('、')}${prepared.mr.created ? '' : '，复用已开的'}）${prepared.conflict ? '，有冲突' : ''}`
  const lines = [...prepared.notes.map((note) => `- ${note}`)]
  if (!people.reviewer) {
    const draft = shipOnlineReviewText({ mrUrl, projectId: prepared.projectId, title: prepared.title, conflict: prepared.conflict, reviewer: { name: settings.reviewer, openId: '?' }, pm: people.pm, qa: people.qa })
    return { status: 'blocked', text: [`${prepared.branch} 的 online MR 建好了，但认不出 ${settings.reviewer}（名录和 Web组 成员里都没找到），没发群。要发的这句你看下、自己发：`, mrLine, ...lines, draft].join('\n') }
  }
  const text = shipOnlineReviewText({ mrUrl, projectId: prepared.projectId, title: prepared.title, conflict: prepared.conflict, reviewer: people.reviewer, pm: people.pm, qa: people.qa })
  const review = { chatId: settings.chatId, text, conflict: prepared.conflict, mr: prepared.mr, mrTitle: prepared.mrTitle, description: prepared.description, labels: prepared.labels, branch: prepared.branch, headSha: prepared.headSha }
  if (dryRun) return { status: 'done', dryRun: true, review, text: [`（演示，没推、没建 MR、没发群）${prepared.branch} → online`, mrLine, ...lines, `MR 标题：${prepared.mrTitle}`, `MR 描述：\n${prepared.description || '（没有改动要点）'}`, `Web组（${settings.chatId}）要发的：\n${text}`].join('\n') }
  const sent = await deps.sendChatNote({
    config, store: null, phase: 'ship_online_review', text,
    chat: { chatId: settings.chatId, chatType: 'group', messageId: null, inThread: false, operator: null, taskId: task.id || null },
    idempotencyKey: `ship-online-${prepared.mr.iid}-${short(prepared.headSha)}`,
  })
  if (!sent?.ok) return { status: 'blocked', review, text: [`${prepared.branch} 的 online MR 建好了，但发 Web组 没成：${sent?.reason || '发送失败'}。要发的这句：`, mrLine, ...lines, text].join('\n') }
  return { status: 'done', review, text: [`已建 online MR、发到 Web组 @${settings.reviewer} 送审${prepared.conflict ? '（有冲突，交他解）' : ''}：${prepared.branch}`, mrLine, ...lines, '合 MR、Jenkins 构建、发 OPS 邮件是他的事，我不盯。'].join('\n') }
}
