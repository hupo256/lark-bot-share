/**
 * 入口摆的候选（从 lark-ingest 拆出，12-10 体量预算）：需求号候选的输入、事项键候选；和运维指令任务的建单（固定动作、不过分类）。
 */

import { resolveGatewayAiExecutor } from './lark-ai-executor-select.mjs'
import { summarize, textForParse } from './lark-message.mjs'
import { loadProjectChats } from './lark-project-chats.mjs'
import { chatProjectsOf, collectProjectCandidates, soleProjectOf } from './lark-project-candidates.mjs'
import { OPS_COMMAND_TYPE } from './lark-ops-task.mjs'
import { resolveChatName } from './lark-cli.mjs'
import { deriveContract } from './lark-task-contract.mjs'
import { subjectCandidatesOf } from './lark-subject-keys.mjs'
import { i18nKeyChecker } from './lark-i18n-keys.mjs'

// 需求号（aven 12-08 判断标准收口，judgment.md §2）：入口只摆候选（lib/lark-project-candidates），不定——
// 候选恰好一个（或回的是登记的问）才先填 task.project，好几个 / 没有都留 null，最后以前台工作单挑的为准（lib/lark-intake-resolve）。
// 原来这里按「正文唯一 > 群绑定最近那个 > 群名唯一 > 被引用那条唯一」自己定，PR-02875 三次挂错（11-30 / 12-07 / 12-08）。
export const baseCandidatesInput = ({ msg, chatName, askProject = null, predecessor = null, chats = loadProjectChats() }) => ({
  ask: askProject,
  text: msg.text,
  thread: predecessor?.project || null,
  chat: msg.chatType === 'p2p' ? [] : chatProjectsOf(msg.chatId, chats),
  chatName: chatName || '',
})

// 本条的事项键候选：出错当没有（不挡建单）。
export const subjectCandidatesOfMsg = ({ msg, quote }) => {
  let check = null
  try {
    return subjectCandidatesOf({ texts: [{ text: msg.text, from: 'text' }, { text: quote, from: 'quote' }], isI18nKey: (key) => (check ||= i18nKeyChecker())(key) })
  } catch (error) {
    console.warn(`[lark-gateway] ${msg.messageId} 收事项键候选出错（当没有）：${String(error?.message || error).slice(0, 120)}`)
    return []
  }
}

// 运维指令任务：固定动作，直接排队给 worker（lib/lark-ops-run.mjs），不建上下文包、不过分类。
export const createOpsTask = async ({ msg, config, store, commandTypeSource }) => {
  // 回复的是某个任务的卡（「部署 test」回在结果卡上）：带上那单的 id 和分支，worker 据此定要部署的分支（lib/lark-ship.mjs）。
  const quoted = msg.replyTo ? store.findTaskByAnyReceipt?.(msg.replyTo) || store.findByReceiptMessageId?.(msg.replyTo) || null : null
  // 只存本条自己的话（去掉 @ 名字）：群里「@bot 发 pre」带着 @ 名字，「发」开头的说法就认不出（lib/lark-ship parseShipAction）。
  const text = textForParse(msg)
  // 群里下的（aven 11-16）：原话没写分支 / 项目号时用这个群绑定的项目号（lib/lark-ship resolveShipBranch 的最后一档）。
  // 照样只认候选恰好一个（正文 + 群绑定 + 群名）；好几个不挑，发版那头定不出分支会问（aven 12-08 定不出就问）。
  const project = msg.chatType === 'p2p' ? null : soleProjectOf(collectProjectCandidates(baseCandidatesInput({ msg: { ...msg, text }, chatName: (await resolveChatName(msg.chatId)) || null }))).project
  const base = {
    id: msg.messageId,
    source: 'lark',
    chatId: msg.chatId,
    chatType: msg.chatType || null,
    messageId: msg.messageId,
    replyTarget: { messageId: msg.messageId, inThread: false },
    threadRootId: msg.threadRootId || msg.replyTo || null,
    operator: msg.senderOpenId,
    project,
    commandType: OPS_COMMAND_TYPE,
    commandTypeSource,
    ...(quoted ? { quotedTaskId: quoted.id, ...(quoted.branch ? { quotedBranch: quoted.branch } : {}), ...(quoted.project ? { quotedProject: quoted.project } : {}) } : {}),
    projectTitle: null,
    text,
    summary: summarize(text),
    attachments: [],
    addressedToBot: true,
    fromPrincipal: true,
    aiExecutor: resolveGatewayAiExecutor({ requestedExecutor: undefined, config }),
    status: 'queued',
    intake: null,
    createdAt: new Date().toISOString(),
    messageCreatedAt: msg.createTimeMs ? new Date(msg.createTimeMs).toISOString() : null,
  }
  const task = store.upsert({ ...base, contract: deriveContract(base) })
  console.log(`[lark-gateway] queued ops ${task.id}（${commandTypeSource}）: ${task.summary}`)
  return task
}
