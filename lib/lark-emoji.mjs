/**
 * 表情菜单（aven 11-23：「我常用的表情，之后的任务里能用表情回的就用表情回，简洁明了，符合说人话」）。bot 贴什么表情只从这里挑。
 *
 * 来源：aven 最近 30 天在项目群里贴过的 39 个表情（Get 15 / OK 11 / THUMBSUP 7 / FINGERHEART / THANKS / GLANCE / LAUGH 各 1），
 * 加上他点名的碰拳（夸赞回 FISTBUMP，11-23 PR-02698）。他常用面板里的 泣不成声 / 捂脸 / 喷血 / 二哈 / 得意 是他自嘲、无奈时用的，
 * bot 用了像阴阳怪气，不进菜单。emoji_type 大小写敏感（Get 写成 GET 会被拒 231001）。
 *
 * 11-23 盲评：两边都把「对方帮我们配好了」「叫我们不用做了」贴成 OK（照「要动手的单贴 OK」挑——按我们接下来要做什么挑，不是按对方这句在做什么），
 * 规则改成按对方这条在做什么挑（EMOJI_RULE）。
 *
 * 11-24 aven：@ 到我们的任务完成通报（PR-02766 Megan「产品已与业务测演示验收完成，辛苦各位～ @Aven …」）直接贴赞，
 * 不贴比心、也不因「辛苦各位」贴碰拳。
 * 11-26 aven：oakley 在 bug 单下补「接口增加抽奖配置数据 @bot cc @Aven」（附 yapi 截图）被贴了 👍，应贴 Get / OK——
 * 告诉我们接口 / 设计稿改了、我们要跟着改的贴 OK（或 Get），只是递 yapi / 文件、没说改了什么的才贴 👍。
 * 挑哪个由读这条消息的模型定（分类器 / 前台的 emoji 字段，规则 EMOJI_RULE），代码只核它在不在菜单里（emojiOf）——不按原话词表挑
 *（docs/plan/plan-architecture-2026-11-19.md 不变式 1：人话只由模型理解一次）。
 */

// [emoji_type, 图, 什么时候贴]。顺序即提示里的顺序（常用在前）。
export const EMOJI_MENU = Object.freeze([
  ['OK', 'OK', '请我们验 / 查 / 发版，或说接口 / 设计稿改了要跟进，接了（回执，后面回结果；改码的活见回话规则）'],
  ['Get', 'GET', '知道了（群发通知 / 排期变化 / 点名指派如「web rd: @你」/ cc / 说不用做了，不用回也不用马上做）'],
  ['THUMBSUP', '👍', '直接回我们的话（答复、说明情况、约时间）或递文件 / 文档 / yapi，表示好、了解；@ 我们的完成通报（验收完 / 已上线）'],
  ['FISTBUMP', '碰拳', '夸我们 / 说辛苦'],
  ['THANKS', '🙏', '做好了我们在等的事（补文档、配数据 / 账号），道谢'],
  ['FINGERHEART', '比心', '大好消息（完成通报贴 👍）'],
  ['LAUGH', '大笑', '好笑'],
  ['GLANCE', '斜眼', '轻轻调侃'],
])
export const BOT_EMOJIS = Object.freeze(EMOJI_MENU.map(([type]) => type))
const MENU_SET = new Set(BOT_EMOJIS)

// 模型给的表情：在菜单里才认，其余（没填 / 编的 / 大小写不对）按没有。
export const emojiOf = (value) => (MENU_SET.has(value) ? value : null)
// 回执（这条开了 / 续上了我们要做的单，贴了就记许诺）只认 OK / Get：按结构定，不看原话（aven 11-26 bug 单续上贴成 👍）。
export const ACK_EMOJIS = Object.freeze(['OK', 'Get'])
export const ackEmojiOf = (value) => (ACK_EMOJIS.includes(value) ? value : null)

export const EMOJI_MENU_TEXT = EMOJI_MENU.map(([type, icon, use]) => `${type}（${icon}）${use}`).join('；')

// 分类器 / 前台共用的一段：emoji 字段怎么填，和回话（reply / say.text）怎么分工。
// 给人 / 评委看的「这条是怎么回应的」（盲评、影子对比用，scripts/lark-front-voice-eval、lark-front-shadow-report）：
// 写了话就是那句话；没写话、在对方那条消息上贴了表情，也是一种回应（aven 11-23：能用表情说清的就不回字），写明贴的是哪个、表示什么；
// 都没有才是「不回」。纯函数，新旧两边同一种写法。
export const reactionNote = (emoji) => {
  const item = EMOJI_MENU.find(([type]) => type === emoji)
  return item ? `（不回字，在对方这条消息上贴了表情「${item[0]}」：${item[2]}）` : '（不回字，在对方这条消息上贴了个表情）'
}
export const responseText = ({ text = null, emoji = null, reacted = false } = {}) => (String(text || '').trim() ? String(text).trim() : emoji || reacted ? reactionNote(emoji) : null)
// 评委要知道的口径：贴表情算回应。
export const REACTION_JUDGE_NOTE = `回应不一定是字：aven 的习惯是能用表情说清的就不回字，直接在对方那条消息上贴表情——贴「OK」= 验 / 查 / 发版这类事接了、现在去做，做完会在这里回结果（不算漏接、不算没回应；要改代码的活只贴 OK、不回一句开工，算没回应）；别的表情的意思：${EMOJI_MENU.filter(([type]) => type !== 'OK').map(([type, , use]) => `${type}：${use}`).join('；')}。只贴表情的那版，human 按「aven 本人这时候会不会也只贴这个表情」打，facts 按「贴这个表情合不合适、有没有漏掉非回字不可的事（对方在等一句答复 / 要追问 / 要说明）」判；「（不回）」才是什么都没做。`

// 回字还是贴表情的口径在【回话规则】（lark-outbound §6 核心第 7 条），这里只说字段和菜单。
export const EMOJI_RULE = `emoji：aven 会在本条上贴的表情，只从这几个挑：${EMOJI_MENU_TEXT}。按对方这条在做什么挑，不按我们接下来要不要动手挑；写了回话的、只 @ 负责人的、拿不准的填 null。`
