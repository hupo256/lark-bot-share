/**
 * 分类落地时本条并进哪张单（从 lib/lark-routes-intake.mjs 拆出，12-07 体量预算）：延续目标只在这里定——
 * 分类器点名的 continues > 回复的卡 > 控制通道锚点；superseded 顺 supersededBy 找承接的那条、控制指令单不当目标；交付物 / 环境不兼容另起。只读 store，不写。
 */
import { CONTROL_ONLY } from './lark-intake-resolve.mjs'
import { isInFlight, isParked } from './lark-task-status.mjs'

const MERGE_DECISIONS = new Set(['bug', 'requirement', 'api_reply'])
const SUPERSEDED_HOPS_MAX = 5

// superseded 的任务不能当并入目标（11-02 复核：回复「好，「X」取消了」那条再报一个 bug、或回复被并进兄弟的那条的「收到」，
// 原先都掉进 mergeTaskObjects 的「终态重开」把取消 / 并掉的任务复活再跑一遍）：被兄弟归并掉的（supersededBy）顺着指到真正
// 承接的那条（最多追 5 跳）；人工结单 / 取消的（externalResolution，没有 supersededBy）没有目标，本条按新任务走；结单 / 暂停 / 催进度这类控制指令单本身不是活，也不当目标（12-04 4a92cf1d「取消任务」被下一条判延续、终态重开跑了一轮）。
export const mergeableTarget = ({ store, id, selfId = null }) => {
  let current = id && id !== selfId ? store.get(id) || null : null
  for (let hop = 0; current && current.status === 'superseded' && hop < SUPERSEDED_HOPS_MAX; hop += 1) {
    const nextId = current.supersededBy || null
    current = nextId && nextId !== selfId ? store.get(nextId) || null : null
  }
  return current && current.status !== 'superseded' && !CONTROL_ONLY.has(current.intake?.classification?.control) ? current : null
}

// 延续要交付物兼容（11-03 livesite 回放 smoke：Desmond 问「api 待处理清单」答完后，Howard「portal 不用带头，更新清单」、Desmond「你写脚本造测试帖」
// 都被判 continues 并进那条答疑任务重跑，整份清单作为对第一条消息的回复连发三遍）：目标在等补料的，什么都能并；
// 其它状态（排队 / 在跑 / 已了结）只有同一种交付物才算延续（追问 → 原答疑、补料 → 改码单），另一种诉求另起任务。没有契约的（老任务）照旧。
// 排队中（queued）也不例外（11-03 fix-a 回放：答疑并进排队中的改码单，结论混在一起连发两条）；只有在等补料的（waiting_confirmation / blocked）什么都能并。
// 点名环境不相交就算另一件事，只对「在某个环境上看 / 答」的交付物成立：实测 / 答疑（uat 那条答完，又要「复测 OL」）。
// 改码不看环境（11-03 合入前 review）：「test 环境 xx 按钮错位」改码单在跑，「pre 也有这个问题」改的是同一处代码，照交付物规则并入，不另起平行改码。
// 只查本条：本条是实测 / 答疑而目标交付物不同的，下面 mine === theirs 本来就不成立。
export const ENV_SCOPED_DELIVERABLES = new Set(['verification', 'answer'])
// 别人的只读活正在跑（答疑 / 实测），另一个人来的答疑 / 实测不排在它后面（rerun_after_done 要等这轮跑完再整单重跑一轮）：另起、并行答。
// 同一个人在跑时补一句 / 改口照旧并入（下一轮按改过的问题答）；改码不拆（同一处代码两张单会打架）。见下面 target.status === 'running' 那行。
// 提问不并进别的交付物的单，挂起的也不并（11-05 b3 ep-1021-d4e64d「1. x9 有没有这个功能 2. api 是不是 ready 了」并进挂起的开播改码单，
// 答案进了改码流程、群里一直没答）：问的要另起代答当场答，改码单照旧挂着等它的料。
export const compatibleContinuation = ({ task, target }) => {
  const mine = task?.contract?.deliverable || null
  const theirs = target?.contract?.deliverable || null
  if (mine === 'answer' && theirs && theirs !== 'answer') return false
  // 运维单（发 dev / test / pre）是一次性命令，挂着时也只接运维类的后续（「发 pre 带占位」）；别的请求另起（aven 11-23 PR-02698：
  //「api ready 了，请去 pre 完整复测」并进挡在检查上的「发 pre」单续跑，运维认不出这句、私信了帮助菜单，群里回了「好的」却没人去测）。
  if (theirs === 'ops' && mine && mine !== 'ops') return false
  if (!mine || !theirs || isParked(target.status)) return true
  const envA = task?.envTargets || []
  const envB = target?.envTargets || []
  if (ENV_SCOPED_DELIVERABLES.has(mine) && envA.length && envB.length && !envA.some((env) => envB.includes(env))) return false
  if (ENV_SCOPED_DELIVERABLES.has(mine) && target.status === 'running' && task.operator && target.operator && task.operator !== target.operator) return false
  return mine === theirs
}

// 锚点（回复了哪张 bot 卡 / 在哪个话题里）只说明本条落在哪，不说明是同一件事：只有还没了结的锚点才凭它并入（在跑 / 排队的改码单收补充、
// 挂起的等补料）；已了结的锚点要重开，得分类器自己判 continues（它看过候选和锚点仍没填，就是另一件事）。
// 11-04 livesite 回放 b2 ep-1031-35935b：Bruno 在卡片话题里先要账号密码，后两条（交付物不同 / continues=null）都凭锚点重开了那条，一个任务连干三件事。
// 没了结 = 在飞或挂起（比控制通道的活动态少 failed：没做成的锚点要重开，同样得分类器自己判 continues）。
const anchorOpen = (status) => isInFlight(status) || isParked(status)

// 延续目标：分类器点名的 continues 最强；点名了但交付物 / 环境对不上 = 同一主题的另一件事，另起，不再退到锚点（分类器已经判过主题）。
// 没点名时控制通道锚到的任务（anchorTaskId）只对改码 / 对接类生效（提问 / 闲聊不并进别人的工单），且锚点要还没了结、交付物兼容。
// 直接回复 bot 的某张卡（quotedOwnCard，锚点就是那张卡的任务）：本条归那张卡的事，分类器点名别的任务也不并过去（11-04 b2 ep-1014-d74f19：
// Seth 回 R6 复测卡「麻烦再看看」被并进同话题 Bruno 的 123456 / token 复测单，R6 一直没测）；按锚点规则判（没了结 + 交付物兼容才并）。
export const resolveMergeTarget = ({ task, store }) => {
  const cls = task.intake?.classification || null
  const card = task.quotedOwnCard && task.intake?.anchorTaskId ? mergeableTarget({ store, id: task.intake.anchorTaskId, selfId: task.id }) : null
  const namedRaw = cls?.continues ? mergeableTarget({ store, id: cls.continues, selfId: task.id }) : null
  if (card && namedRaw && namedRaw.id !== card.id) {
    console.log(`[lark-gateway] ${task.id} 回复的是 ${card.id} 的卡，continues=${namedRaw.id} 是别的任务，不并过去`)
    return anchorOpen(card.status) && MERGE_DECISIONS.has(cls?.decision) && compatibleContinuation({ task, target: card }) ? card : null
  }
  const named = namedRaw
  if (named && compatibleContinuation({ task, target: named })) return named
  if (named) {
    console.log(`[lark-gateway] ${task.id} continues=${named.id} 但交付物不同（${task.contract?.deliverable} vs ${named.contract?.deliverable}，${named.status}），另起任务`)
    return null
  }
  const anchorId = task.intake?.anchorTaskId || null
  if (!anchorId || !MERGE_DECISIONS.has(cls?.decision)) return null
  const anchor = mergeableTarget({ store, id: anchorId, selfId: task.id })
  if (!anchor) return null
  // 分类器写了 continues 但那条找不到（编错 id / 指向人工取消的）：它判了是延续，锚点就是它要接的那张卡，已了结的也可以重开。
  if (!anchorOpen(anchor.status) && !cls.continues) {
    console.log(`[lark-gateway] ${task.id} 锚在已了结的 ${anchor.id}（${anchor.status}），分类器没判延续，另起任务`)
    return null
  }
  if (!compatibleContinuation({ task, target: anchor })) {
    console.log(`[lark-gateway] ${task.id} 锚在 ${anchor.id} 但交付物不同（${task.contract?.deliverable} vs ${anchor.contract?.deliverable}，${anchor.status}），另起任务`)
    return null
  }
  return anchor
}
