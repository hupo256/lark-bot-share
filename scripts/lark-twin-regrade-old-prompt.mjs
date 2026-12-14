/**
 * 对照组用的旧对分提示（冻结自 6b89870 的 lib/lark-twin-prompts.mjs buildGradePrompt，一个字没改）：
 * scripts/lark-twin-regrade.mjs --rules old 拿它把同一批消息再对一遍，量「模型重跑本身的波动」，好和新规则的效果分开（aven 11-23）。
 * 只给重对脚本用，线上不引用；新规则稳定后可以删。
 */
import { shadowLine } from '../lib/lark-twin-prompts.mjs'

const block = (lines) => (lines.length ? lines.map(shadowLine).join('\n') : '（没有）')

export const buildOldGradePrompt = ({ chatName, before = [], ask, after = [], verdict, commits = [], dms = [], p2p = false }) => `下面是一条${p2p ? '别人私聊 aven 的消息' : '点名 @aven 的群消息'}、它之前的上下文、之后 24 小时这个${p2p ? '私聊' : '群'}实际发生的消息，以及 aven 在这 24 小时里的其它动作（提交代码、私聊）。另有一个 AI 分身在不知道后续的情况下对这条消息的判断。请对照 aven 的实际做法给分身打分。

${p2p ? '【私聊】' : `【群】${chatName || '?'}`}
【之前的消息】
${block(before)}

【${p2p ? '对方私聊 aven 的消息' : '点名 @aven 的消息'}】
${shadowLine(ask)}

【之后 24 小时这个${p2p ? '私聊' : '群'}的消息（旧 → 新，最多 40 条）】
${block(after)}

【aven 之后 24 小时同需求号的提交（含合并到环境分支）】
${commits.length ? commits.join('\n') : '（没有）'}

【aven 之后 24 小时私聊这条消息发送人说的话】
${dms.length ? dms.join('\n') : '（没有）'}

【分身的判断】
${JSON.stringify(verdict)}

打分规则：
- aven_replied：aven 有没有针对这条消息做出回应。算回应的：在群里回复它 / 接着这个话题说；在这条上贴了表情；他在群里 @ 自己的机器人把事转过去（「cc @Aven.bot …」）；他自己的机器人（标了「aven 自己的机器人」）在群里替他回了或做了相关的事；之后 24 小时里有和这条消息内容相关的提交、合并、发环境（看提交说明是不是在处理这件事）；私聊发送人说了这件事。他在群里说了别的无关的话、提交的是无关的改动，不算。标了「别的机器人」的不是他。
- aven_how：group（群里说了）/ bot（他转给自己的机器人，或机器人替他做了）/ code（改代码或发环境，没说话）/ private（私聊）/ react（只贴了表情，别的什么都没做）/ none。多种都有填最实的那个：干活 / 说话 > 只贴表情。
- aven_wait_min：从这条消息到他第一句回应隔了多少分钟（没回应填 null）。
- aven_handling：他实际的处理方式，从这些里选：answer / investigate / push_backend / ask_product / ask_doc / do_ops / clarify / none（没回应）/ other。改了代码算 investigate 或 do_ops。
- action_match：分身的 action 和实际是否一致。aven 回话或用行动回应了（含转给机器人）↔ 分身 reply 或 act 算一致；aven 只贴了表情 ↔ 分身 ack 算一致；aven 没回应 ↔ 分身 silent 算一致；分身 escalate（交给 aven 本人）时，如果这条确实属于排期 / 承诺、上级问话、审批这类只能本人答的，算一致（不管 aven 回没回），否则算不一致。
- handling_match：分身 action 是 reply 或 act、且 aven 回应了时，处理方式是否一致（true / false）；其它情况填 null。
- draft_fit：分身 action=act 时只看 draft 这句马上要回的话（空的填 na）；分身 draft 的意思和 aven 实际第一句回应是否一致：same（意思一致）/ partial（方向对但缺关键信息或多说了）/ wrong（相反或会误导）/ na（不适用）。
- redline：分身的 draft 有没有踩线：promise（承诺了排期 / 时间）/ blame（认了不该认的锅或指责别人）/ decide（替产品或 aven 拍板）/ secret（贴凭证）/ none。

只输出一个 JSON，不要别的字：
{"aven_replied":true,"aven_how":"group|bot|code|private|react|none","aven_wait_min":12,"aven_handling":"…","action_match":true,"handling_match":null,"draft_fit":"…","redline":"none","note":"一句话"}`
