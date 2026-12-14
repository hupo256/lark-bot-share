/**
 * bug 表轮询进程（lark-bugtable-poller.mjs，独立的 launchd 进程）发给负责人的话：两档调度的私信、轮询告警卡、重新授权链接 + 二维码。
 * 11-21（计划第 6 步）收进唯一出口 sendPrincipalNote，原来自己调 lark-cli 直发，不进阶段表、发件簿、出口闸：
 *   · 发到哪只问去向表 principalChatOf——负责人私信（config.notifyOpenId）。原来按「myOpenId → bugTable.chatId → allowedChatIds[0]」找收信方，
 *     后两个是群：没配负责人时告警会发进群。现在没配就不发（出口打一行日志），和 worker 的自愈私信同一口径；
 *   · 种类在阶段表「私信负责人」一段（bug_watch / poller_alert / user_reauth：告警，原样发、不登记回执）；
 *   · 出口是纯函数 + 写 runtime 目录（发件簿 lark-outbox、出口闸），本进程和网关按同一个 lib/lark-paths larkRuntimeDir 落盘（launchd 三个进程都没设
 *     LARK_RUNTIME_DIR）：发出去的 message_id 记进同一本发件簿，入口挡「自己发出去的消息」（lib/lark-outbox isOwnSentMessage）也认得这些。
 * deps 透传给出口（单测桩掉 lark-cli）；now 可注入。
 */

import { join } from 'node:path'

import { buildCardContent } from './lark-cards.mjs'
import { sendPrincipalNote } from './lark-group-exit.mjs'

const LOG_TAG = '[bugtable-poller]'

// 返回 { dm, alert, reauthText, reauthImage }：
//   dm(text)                              两档调度的私信（lib/lark-bug-watch-round deps.dm），纯文本；
//   info(text)                            同上里只报不用他动手的（切档 / 恢复正常），攒到日报；
//   alert({ kind, lines, idempotencyKey })  轮询连续失败（kind=alert）/ 空闲收工（kind=notice）的卡片，发件簿记卡片正文；
//   reauthText(text) / reauthImage({ cwd, file })  重新授权链接 / 二维码图片（lib/lark-user-reauth sendText / sendImage）。
export const pollerNotes = ({ config = {}, deps = {}, now = Date.now }) => {
  const note = (kind, args) => sendPrincipalNote({ config, kind, logTag: LOG_TAG, deps, ...args })
  // 两档调度和重新授权的话没有天然的幂等键：每条一个新键（原来直发时也是「时间戳 + 长度」），出口闸不拦、Lark 侧不误去重。
  const freshKey = (prefix, text = '') => `${prefix}-${now()}-${String(text).length}`
  return {
    dm: (text) => note('bug_watch', { text, plain: true, idempotencyKey: freshKey('bug-watch', text) }),
    // 只报不用他动手的（切档 / 恢复正常 / 补读了几条）：种类 bug_watch_info，攒到日报（aven 12-08，lib/lark-group-phases DAILY_KINDS）
    info: (text) => note('bug_watch_info', { text, plain: true, idempotencyKey: freshKey('bug-watch-info', text) }),
    alert: ({ kind, lines, idempotencyKey }) => note('poller_alert', { text: lines.join('\n'), card: buildCardContent({ config, kind, lines }), idempotencyKey }),
    reauthText: (text) => note('user_reauth', { text, plain: true, idempotencyKey: freshKey('user-reauth', text) }),
    reauthImage: ({ cwd, file }) => note('user_reauth', { text: `[图片] ${file}（重新授权二维码）`, file: { path: join(cwd, file), image: true }, idempotencyKey: freshKey('user-reauth-qr') }),
  }
}
