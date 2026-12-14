/** bug 单验退 / 表更新重开时的新正文（纯函数，lark-task-store reopenFromQaReturn 用；从 task-store 拆出来守 600 行体量预算）。 */
// 正文里我们自己追加的【补料】段（续跑 / 重跑时负责人补的话、定的口径），原样取出、按先后排（纯函数）。
// QA 验退 / 表里有人更新重开时正文按 bug 表重建，原来这些段跟着旧正文丢了：11-24 aven 给 BUG-8444 定「H5 断网冷刷新不做」，
// 11-25 QA 验退重开那轮没看到，又去问产品。段尾到下一个我们自己加的【…】标记（下一段补料 / 重开说明 / 上一轮结果）为止。
const SUPPLEMENT_MARK = '\n\n【补料】\n'
const OWN_MARKS = ['\n\n【补料】\n', '\n\n【重新处理】', '\n\n【验退轮次】', '\n\n【上一轮执行结果】']
export const supplementBlocksOf = (text) => {
  const parts = `\n\n${String(text || '')}`.split(SUPPLEMENT_MARK).slice(1)
  return parts.map((part) => {
    const end = Math.min(...OWN_MARKS.map((mark) => part.indexOf(mark)).filter((i) => i >= 0), part.length)
    return part.slice(0, end).trim()
  }).filter(Boolean).map((body) => `【补料】\n${body}`)
}

// 新正文：bug 表最新正文 + 上一轮的【补料】+ 这轮为什么重开 + 上一轮结果（截 4000 字）。
export const reopenedTextOf = ({ text, oldText, reason, status, previousRound, previousResult }) => [
  String(text || '').trim(),
  ...supplementBlocksOf(oldText),
  reason === 'record_changed'
    ? `【重新处理】上一轮（${status}）之后 bug 表有人更新，进入第 ${previousRound + 1} 轮。`
    : reason === 'wave_red'
      ? `【发版前自测续修】上一轮（${status}）修完合进需求分支后，发版前自测没过（证据在上面），进入第 ${previousRound + 1} 轮修复。`
      : `【验退轮次】QA 第 ${previousRound} 次验退，当前进入第 ${previousRound + 1} 轮修复。`,
  previousResult ? `【上一轮执行结果】\n${previousResult.slice(0, 4000)}` : null,
].filter(Boolean).join('\n\n')
