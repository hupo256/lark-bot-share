/**
 * 发版合进环境之后的收尾（登记部署等待、记当轮用例、排历史用例），以及合并做到一半进程没了时的补登记（11-29）。
 *
 * 原来 lib/lark-ship 合完 MR 才写部署等待：MR 合了、还没写登记时 worker 被排空重启 / 崩了，就没有登记——网关不盯建置通知、
 * 不核部署、bug 一直停在待推版；再发一次又因为「已经整个在环境上了」直接说不用合。现在合并之前先把登记的草稿记进发版登记簿
 *（lib/lark-ship-registry 的 intent，除了合并提交和合进时刻都齐了），合完登记、再标 settled；中间断了，worker 下一拍
 *（lib/lark-ship-exec）按草稿核：要发的提交已经进了 origin/<环境> 就补登记，没进就退回重发（bot 发起的）或记中断。
 */

import { deployWatchOriginOf } from './lark-outbound-routes.mjs'
import { slotRecordOf } from './lark-frontend-slot.mjs'

const short = (sha) => String(sha || '').slice(0, 8)

/** 部署等待登记的草稿（合并前就能算好的部分）。纯函数。 */
export const watchDraftOf = ({ task, env, branch, labels, projectId, shippedCommits, headCommittedAt, shipStartedAt, waveMs, slot, title = null, now }) => ({
  id: task.id,
  env,
  branch,
  mergeBranch: null,
  labels,
  // 进展回到哪问去向表（deployWatchOriginOf）：私信里下的记那条「部署 X」；群里下的不挂群消息，留空由网关回落私信负责人
  ...deployWatchOriginOf(task),
  // 原任务按 id 记：随改码单建的发版单记那张改码单（shipAfter），回复结果卡说的记那张卡的任务；都没有才由复测按提交标题里的 [任务 id] 找
  sourceTaskId: task.shipAfter || task.quotedTaskId || null,
  commits: shippedCommits,
  projectId,
  // pre：等人去 Jenkins 点构建（lib/lark-pre-release.mjs 推进）；邮件主题要需求名称，合完就查好存下
  status: env === 'pre' ? 'waiting_build' : 'waiting',
  ...(env === 'pre' ? { title } : {}),
  // 发版端到端（lib/lark-ship-e2e）：改完 / 发起 / 等发版前自测多久；合进 = startedAt，之后的由网关和复测补
  timing: { headCommittedAt, shipStartedAt, waveMs },
  // 合进时在跑的前台构建数（lib/lark-frontend-slot）：供以后核对「≥ 2 个就等」准不准；没等槽位（test / pre、不带前台）不记
  ...(slot ? { frontSlot: slotRecordOf(slot, now) } : {}),
  // 谁发的：bot 自动发 dev / 命令行 --auto（aven 12-01 都撤了，只剩旧任务上的 autoShip）。
  // 日报按它统计；人说「发 X」发的不记
  ...(task.autoShip ? { auto: task.autoShip } : {}),
})

/**
 * 合进之后：登记部署等待、记当轮用例（说了不等发的不记——没验的改动下次照算）、排这次改动碰到的历史用例（构建期间并行跑，只记不拦）。
 * intent：{ watch（草稿）, mr, waveSkipped, headSha, branch }；deps：{ writeWatch, afterShipped?, queueRegress?, now }。
 */
export const finishShip = async ({ intent, mergeSha, deps, reconciled = false }) => {
  const { watch } = intent
  deps.writeWatch({ ...watch, mr: intent.mr || watch.mr || null, mergeSha, startedAt: new Date(deps.now()).toISOString(), ...(reconciled ? { reconciled: true } : {}) })
  if (!intent.waveSkipped) await Promise.resolve(deps.afterShipped?.({ projectId: watch.projectId, env: watch.env, mergeSha })).catch(() => {})
  await Promise.resolve(deps.queueRegress?.({ projectId: watch.projectId, env: watch.env, mergeSha, headSha: intent.headSha, branch: intent.branch })).catch(() => {})
}

/**
 * 合并做到一半进程没了的那次发版（登记簿里 stage = critical、主人进程不在了）：核一下合进去没有。
 * deps：{ git(args) → spawnSync 结果, gitlab.getMr?, listWatches(), writeWatch, afterShipped?, queueRegress?, now }。
 * 返回 { merged: false } / { merged: true, wrote, mergeSha, text } / { error }。
 */
export const reconcileIntent = async ({ entry, deps }) => {
  const intent = entry?.intent
  const env = intent?.watch?.env || entry?.env
  if (!intent?.watch || !intent.headSha || !env) return { merged: false }
  if (deps.git(['fetch', '-q', 'origin', env]).status !== 0) return { error: `git fetch ${env} 失败` }
  if (deps.git(['merge-base', '--is-ancestor', intent.headSha, `origin/${env}`]).status !== 0) return { merged: false }
  const branch = intent.branch || intent.watch.branch
  // 已经有登记了（同一次的，或者之后别人又发了这条分支、登记了更晚的一次）：不再补
  const since = Date.parse(intent.at || entry.startedAt || entry.createdAt || 0)
  const tracked = deps.listWatches().find((watch) => watch?.id === intent.watch.id || (watch?.env === env && watch.branch === branch && Date.parse(watch.startedAt || 0) >= since))
  if (tracked) return { merged: true, wrote: false, mergeSha: tracked.mergeSha || null, text: `已经合进 ${env}，部署等待已有登记（${tracked.id}）` }
  let mergeSha = null
  if (intent.mr?.iid && deps.gitlab?.getMr) {
    const mr = await deps.gitlab.getMr(intent.mr.iid).catch(() => null)
    mergeSha = mr?.merge_commit_sha || mr?.squash_commit_sha || null
  }
  if (!mergeSha) {
    // 推环境分支解冲突的那条路 / MR 上没记合并提交：环境分支 first-parent 上最早一个包含要发提交的
    const path = deps.git(['rev-list', '--first-parent', '--ancestry-path', `${intent.headSha}..origin/${env}`])
    mergeSha = String(path.stdout || '').trim().split('\n').filter(Boolean).pop() || null
  }
  if (!mergeSha) return { error: `${short(intent.headSha)} 在 origin/${env} 上，但认不出是哪个合并提交带进去的` }
  await finishShip({ intent, mergeSha, deps, reconciled: true })
  return { merged: true, wrote: true, mergeSha, text: `已合进 ${env}：${branch}（合并提交 ${short(mergeSha)}；发到一半 worker 重启了，部署等待重启后补登记，部署好照常核对）` }
}
