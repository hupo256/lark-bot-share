/**
 * 本轮是谁的哪句话续起来的（task.roundAsk）：挂起任务被人在话题里回一句续跑（控制通道 handleResume）、
 * 或分类器判延续并进挂起 / 已了结的任务（lark-task-merge resumed / reopened）时记下，这一代的结论要先回这句话。
 *
 * 事故（aven 11-17 PR-02418）：Toby.c 在挂起的对接单话题里 @bot 问「前端的 biz_type 有枚举吗」，被当成补料续跑，
 * 分析阶段其实答出来了（写在内部的 requirements 里），群里只发了一份阻塞清单 @ 回他——答非所问；
 * 下一轮他纠正「biz_type 是在哪个接口提的」，又被并进同一单做了别的事。原因是一轮续跑只知道「来了补料」，
 * 不知道是谁说的、他在等什么，结果里也没有一个字段装「给他的回话」。
 *
 * 用法：记（roundAskFromMessage）在两条续跑入口；读（roundAskOf）在提示（lark-worker-modes buildRoundAskBlock）和
 * 出口（lark-delivery：groupReply 单独回到这条消息下，不论本单做没做完）。只认本代（epoch 对得上）——换代后的旧 roundAsk 不再生效。
 */

import { PROMISING_PHASES } from './lark-group-phases.mjs'

const TEXT_MAX = 500

// 记一笔：messageId / 说话人 / 原话 / 代次。没有消息 id 或原话（只发了附件）不记——没有可回的句子。
// reading / expects：这句话落地时的解读（lib/lark-reading）和「要回话还是要汇报」，由分类器结合上下文读出来；没过分类的（只补了材料）不带。
export const roundAskFromMessage = ({ messageId, operator = null, operatorName = null, text = '', inThread = false, epoch = 0, reading = null, expects = null }) => {
  const said = String(text || '').trim()
  if (!messageId || !said) return null
  return {
    messageId, operator: operator || null, operatorName: operatorName || null, text: said.slice(0, TEXT_MAX), inThread: Boolean(inThread), epoch: epoch || 0,
    ...(reading ? { reading } : {}), ...(expects ? { expects } : {}),
  }
}

// 说话人的名字：问 lib/lark-people（本单上下文里见过的人或名录，查不到返回 null）。控制通道从这里取，保留这个出口。
export { nameOfOpenId } from './lark-people.mjs'

// 本代的 roundAsk（没有 / 不是本代返回 null）。
export const roundAskOf = (task) => {
  const ask = task?.roundAsk
  return ask?.messageId && ask.text && (ask.epoch || 0) === (task.epoch || 0) ? ask : null
}

// 回话形还是汇报形（aven 11-19 PR-02766：Leon 话题里回「這個好了」，bot 复测完回了一大段接口明细 + 「完整内容」文档，该回「上面的问题已解决👍」）。
// 本轮是别人一句话续起来的，除非他要的是汇报（解读字段 expects=report，分类器结合上下文判，不再用正则认「汇报 / 报告」），一律按回话发：
// 群里只回一两句人话，条目 / 细节文档只给负责人。
export const replyRoundOf = (task) => {
  const ask = roundAskOf(task)
  return ask && ask.expects !== 'report' ? ask : null
}

// bot 对本轮那句话回过字、许了下文：发件簿里有回在那条消息下的许诺（阶段表 commit=promise：「收到，我翻下代码」这类）。只看结构——
// 只贴了表情的不进发件簿：对方是在拍板 / 知会，贴 OK 就是回应，不欠下文（aven 11-25 BUG-8444 那单：Lena「不展示按钮，app、web 保持统一吧」→ 贴 OK → 续跑，
// 结论只写表是对的；同一天她问「之前是咋样的」、bot 回了「之前有没有缓存我翻下代码」，那一轮的结论也只写了表，是漏）。
// entries：这个会话的发件簿（lib/lark-outbox listOutbox）。返回本代的 roundAsk 或 null。
export const promisedRoundOf = (task, entries = []) => {
  const ask = roundAskOf(task)
  return ask && entries.some((entry) => !entry.gated && entry.anchor === ask.messageId && PROMISING_PHASES.includes(entry.phase)) ? ask : null
}
