/**
 * 给评委 / 人工盲评看的上下文（aven 11-23：评委判「该不该贴 OK、该不该回字」时要看到 bot 当时看到的那份）。
 * 原文就是任务正文（回归集 / 影子记录里存的那份，入口 lib/lark-conversation-bundle 拼的：被引用的那条、【本条 @】、所在那一串…），不另编。
 * 太长时只截「那一串」里最旧的几行：【本条 @】【被引用消息】这两块整块保留；别的块从最旧的一行开始去，去了多少在块头写明。
 * 纯函数（scripts/lark-front-voice-eval、scripts/lark-front-shadow-report --blind 共用）。
 */

export const JUDGE_CONTEXT_MAX = 6000
const KEEP_WHOLE = /^【(?:本条|被引用消息)/

// 正文按「空行 + 【块名】」切块；第一块（块名前的开头）也算一块。
const blocksOf = (text) => String(text || '').split(/\n\n(?=【)/).map((raw) => {
  const lines = raw.split('\n')
  const head = lines[0].startsWith('【') && !KEEP_WHOLE.test(lines[0]) ? lines[0] : null
  return { head, body: head ? lines.slice(1) : lines, whole: !head, dropped: 0 }
})
const render = (blocks) => blocks.map((block) => [block.head ? `${block.head}${block.dropped ? `（更早的 ${block.dropped} 行没带，留的是最近的）` : ''}` : null, ...block.body].filter((line) => line !== null).join('\n')).join('\n\n')

export const judgeContextOf = (text, { max = JUDGE_CONTEXT_MAX } = {}) => {
  const blocks = blocksOf(text)
  let out = render(blocks)
  // 每次从最长的那块（不是整块保留的）去掉最旧的一行，直到够短或去无可去。
  while (out.length > max) {
    const target = blocks.filter((block) => !block.whole && block.body.length > 1).sort((a, b) => b.body.join('\n').length - a.body.join('\n').length)[0]
    if (!target) break
    target.body.shift()
    target.dropped += 1
    out = render(blocks)
  }
  return out
}
