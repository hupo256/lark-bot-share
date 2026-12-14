/**
 * 内部群推送来的一条群消息，分身这边要顺手记 / 触发的（从 lib/lark-ingest 拆出）：记观察账（@ 他的、没 @ 但接着他的事说的、他自己说的）、
 * 开资料包、建判断任务、记群活跃、从 @ 里学名字、重读分工表。只记和触发，不回话、不调模型；各步自己吞错，不挡摄入。
 */
import { recordPrincipalMention } from './lark-chat-activity.mjs'
import { noteMentionNames } from './lark-people-directory.mjs'
import { noteRosterMessage } from './lark-project-roster.mjs'
import { noteSaidPromise } from './lark-said-promise-flow.mjs'
import { followUpOfPush } from './lark-twin-followup.mjs'
import { noteTwinObservation } from './lark-twin-ledger.mjs'
import { notePackFromPush, scheduleTwinWork } from './lark-twin-watch.mjs'

// supplementing：这条要并进同一个人 / 同话题还没分类的 bot 单（去抖），不另当没 @ 他的追问。
export const observeForTwin = ({ msg, config, store, toBot, supplementing = false }) => {
  if (msg.chatType === 'p2p') return
  // 新记了一条别人 @ 负责人的：当场建旁观任务去判（aven 11-23：到了就判，不等 5 分钟一轮的搜索；lib/lark-twin-watch scheduleTwinWork 自己吞错）。
  const observed = noteTwinObservation({ msg, config, toBot, followUp: supplementing ? null : followUpOfPush({ msg, config, toBot }) })
  if (observed?.kind === 'said') noteSaidPromise({ record: observed, config, store }) // aven 12-09 E1：他亲口许的下文——结构预筛过了建读法任务交 worker（lib/lark-said-promise-flow，自己吞错）
  if (observed?.kind === 'asked') {
    // 资料包（aven 12-04）：这条 @ 开包（开着就并进去），再建判断任务。
    notePackFromPush({ msg, record: observed, config, store })
    scheduleTwinWork({ config, store, why: '群里新 @' })
    // 有人直接 @负责人（@所有人不记成 asked）：群活跃账记一笔，退群判群死没死时算一次动静（lib/lark-chat-retention）。
    recordPrincipalMention({ chatId: msg.chatId, chatType: msg.chatType })
  }
  try {
    noteMentionNames({ mentions: msg.mentions, skip: [config.botOpenId] })
    // 项目群里项目管理发了消息 / 有人回在排期话题里：重读这个需求的分工表（lib/lark-project-roster，只看谁发的、回在哪条下；后台跑，不挡这条消息）。
    noteRosterMessage({ msg, config })
  } catch (error) {
    console.warn(`[lark-gateway] 从 @ 里记名字 / 分工表触发失败（忽略）：${String(error?.message || error).slice(0, 120)}`)
  }
}
