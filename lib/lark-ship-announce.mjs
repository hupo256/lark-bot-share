/**
 * 发到环境后回原话题说一声（aven 12-04 纠错「回复话题说已经发了」，重做自修单 sf-20261204-fix95846bd4）：
 * PR-02838 是 Perry 在项目群话题里提的，bot 答过「部署后就能看到」，之后会话用命令行发了 pre，话题里一直没有下文。
 *
 * 时机：站点换上这次的构建、开复测那一刻（lib/lark-deploy-watch openRetest，dev / test 和 pre 两条路都走它）。
 * 认单只按结构，不读人话：
 *   · 这次带进环境的提交里带「[<任务 id>]」的单（bot 改码单的提交标题格式，shippedInDeploy），加上登记点名的原任务（watch.sourceTaskId）；
 *   · 只取别人提的：去向表认成群任务 / 代答私聊（taskKindOf group / twin_dm），提单人不是负责人（lib/lark-grants isPrincipal）；
 *   · 同一话题只回一次（话题根 > 回的那条 > 原消息）；
 *   · QA 用例修复单（task.qaFix）不在这里回：它部署好由 lib/lark-qa-followup 自己回「可以测了」（aven 12-07 PR-02653），这里再回就重了。
 * 走出口 sendReply 阶段 shipped（lib/lark-group-phases）：回原话题、@ 提需求的人；从他账号发的「主动发的」那一格，降级规则照管（lib/lark-twin-lanes）。
 * 复测结论照旧只私信负责人，不在这里说。
 */
import { sendReply } from './lark-group-exit.mjs'
import { isPrincipal } from './lark-grants.mjs'
import { taskKindOf } from './lark-outbound-routes.mjs'
import { mentionOf } from './lark-people.mjs'

/** bot 任务的提交标题带「[<任务 id>]」：这单的改动在不在这次带进环境的提交里。 */
export const shippedInDeploy = (task, commits = []) => Boolean(task?.id) && commits.some((line) => String(line).includes(`[${task.id}]`))

// 别人在群里 / 私聊里找过来的单才回（去向表的类别）：负责人私信 bot 的、系统建的、bug 表的都不在这里说。
const ANNOUNCE_KINDS = new Set(['group', 'twin_dm'])
const threadKeyOf = (task) => task.threadRootId || task.replyTarget?.messageId || task.messageId || task.id

/** 这次发版要回哪几张单（纯函数）：登记点名的在前，其余按建单先后；同一话题只留第一张。 */
export const pickShipAnnounceTasks = ({ watch, tasks = [], get = () => null, config = {} }) => {
  const named = watch?.sourceTaskId ? get(watch.sourceTaskId) : null
  const shipped = watch?.commits?.length
    ? tasks.filter((task) => shippedInDeploy(task, watch.commits)).sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
    : []
  const seen = new Set()
  return [named, ...shipped].filter((task) => {
    if (!task?.id || !task.chatId || task.qaFix || !ANNOUNCE_KINDS.has(taskKindOf(task)) || isPrincipal(config, task.operator)) return false
    const key = threadKeyOf(task)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** 回话题那句（按事实拼，原样发）：哪个需求、发到了哪个环境。@ 提需求的人由出口补在行首。 */
export const shipAnnounceText = ({ watch, task }) => `${task.project || watch.projectId || watch.branch} 已经发 ${watch.env} 了，可以看下`

/**
 * 回原话题。返回 [{ taskId, ok, reason }]。send 默认出口 sendReply（测试注入）。
 * 幂等键 = 环境 + 话题：同一话题同一环境 24 小时只回一次（出口 per_key_24h），dev → test → pre 各说一次。
 */
export const announceShipped = async ({ watch, config = {}, store, send = sendReply }) => {
  const tasks = pickShipAnnounceTasks({ watch, tasks: store?.list?.() || [], get: (id) => store?.get?.(id) || null, config })
  const results = []
  for (const task of tasks) {
    const asker = mentionOf(task.operator, { task, config })
    const sent = await send({
      config, store, task, phase: 'shipped', text: shipAnnounceText({ watch, task }),
      mentions: asker ? [asker] : [], idempotencyKey: `shp-${watch.env}-${threadKeyOf(task)}`.slice(0, 50),
    })
    results.push({ taskId: task.id, ok: Boolean(sent?.ok), reason: sent?.reason || null })
  }
  return results
}
