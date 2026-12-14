/**
 * 讨论该结的结掉；结的时候还记着欠下文的，建一条核对任务（aven 12-08，规则在 lib/lark-discussion settleDiscussions）。
 * 从 lib/lark-twin-watch 那一轮调。不在这里直接私信：记录是 24 小时前的，worker 先核现在办没办，还欠着才告诉他（lib/lark-discussion-check，aven 12-10）。
 */
import { settleDiscussions } from './lark-discussion.mjs'

// 没核成时的兜底说法：照记录说。
export const discussionOwedText = ({ chatName, about, owed = [] }) => `「${chatName || '群'}」里那段${about ? `（${about}）` : ''}安静 24 小时了，分身还欠着：${owed.join('；')}，没人接。`

/** buildTask：lib/lark-twin-watch buildTwinTask（mode=owed），由调用方给（避开循环引用）。返回欠着的段数。 */
export const runDiscussionSettle = async ({ config, store, buildTask, now = Date.now(), deps = {} }) => {
  const owedList = (deps.settle || settleDiscussions)({ now })
  for (const owed of owedList) {
    const task = store.upsert({ ...buildTask({ config, now, mode: 'owed' }), id: `twin-owed-${owed.id}-${now}`, text: '核一下讨论里欠的下文', summary: '核一下讨论里欠的下文', owedCheck: owed })
    console.log(`[lark-gateway] 讨论结了还记着欠下文：建核对任务 ${task.id}`)
  }
  return owedList.length
}
