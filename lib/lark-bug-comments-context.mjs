/**
 * bug 记录的评论带进任务（aven 11-26 PR-02374 BUG-8366：oakley 在评论里写「拒绝原因字段和文档中不一致」还附了接口文档截图，
 * bot 处理这单时没看到——原来任务正文只有描述 / 备注 / 验退时的返工结果，评论一条不带）。
 *   · 正文：每次建单 / 重开（lark-bugtable-poller enqueueTask，新单、验退、表里有更新都走这一处）都附上这单的全部评论：几点、谁、说了什么、带没带图；bot 自己发的标（bot）；
 *   · 图：评论带的图挑最新的几张，跟问题截图一起交给网关下载成附件（kind=comment 走云文档素材下载，lib/lark-cli downloadBugScreenshots）。
 * 评论读自增量缓存（lib/lark-bug-comments-read）；读不到不挡建单，正文写一句「评论没读到」。
 */

import { readRecordComments } from './lark-bug-comments-read.mjs'
import { nameOfOpenId } from './lark-people.mjs'

export const MAX_COMMENT_IMAGES = 4
const BLOCK_MAX = 3000

const pad = (n) => String(n).padStart(2, '0')
// 秒级时间戳 → 「11-26 08:32」（本机时区，同备注口径）。纯函数。
export const commentTime = (sec) => {
  const d = new Date(Number(sec) * 1000)
  return Number.isNaN(d.getTime()) ? '--' : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 纯函数：挑要下载的评论图（最新的在前，最多 max 张）→ [{ fileToken, name, from, kind, commentId }]。 */
export const commentImagesOf = ({ comments = [], nameOf = () => null, max = MAX_COMMENT_IMAGES }) => {
  const picked = []
  for (const c of [...comments].sort((a, b) => b.at - a.at)) {
    for (const token of c.images || []) {
      if (picked.length >= max) return picked
      picked.push({ fileToken: token, name: `评论图（${nameOf(c.user) || '未知'} ${commentTime(c.at)}）`, from: '评论', kind: 'comment', commentId: c.id })
    }
  }
  return picked
}

/**
 * 纯函数：正文里的评论段。comments 按时间正序；nameOf(openId) → 名字；botId = bot 自己的 open_id；picked = commentImagesOf 的结果。
 * 超长从最早的评论开始省略（最新的最要紧）。没有评论返回空串。
 */
export const commentsBlock = ({ comments = [], nameOf = () => null, botId = null, picked = [] }) => {
  if (!comments.length) return ''
  const downloaded = new Map()
  for (const img of picked) downloaded.set(img.commentId, (downloaded.get(img.commentId) || 0) + 1)
  const lines = comments.map((c) => {
    const who = c.user && c.user === botId ? 'bot（我们自己发的）' : nameOf(c.user) || c.user || '未知'
    const images = c.images?.length || 0
    const got = downloaded.get(c.id) || 0
    const imageNote = images ? `（附图 ${images} 张${got === images ? '，已下载成附件「评论图」' : got ? `，下载了最新的 ${got} 张` : '，超出张数上限没下载'}）` : ''
    const text = String(c.text || '').replace(/@(ou_[A-Za-z0-9]+)/g, (_, id) => `@${id === botId ? 'bot' : nameOf(id) || '某人'}`)
    return `- ${commentTime(c.at)} ${who}：${text || '（没有文字）'}${imageNote}`
  })
  const head = '【记录评论】这单在 bug 表里的评论（按时间，QA / 后端 / 产品常在这里补证据、改口径；bot 的标了出来）：'
  const kept = [...lines]
  let omitted = 0
  while (kept.length > 1 && kept.join('\n').length > BLOCK_MAX) {
    kept.shift()
    omitted += 1
  }
  return `${head}\n${omitted ? `- （更早的 ${omitted} 条省略）\n` : ''}${kept.join('\n')}`
}

/** poller 建单 / 重开时调：→ { block, images }。读不到评论 block 写明没读到、images 为空。read 可注入。 */
export const bugCommentsContext = async ({ config = {}, recordId, read }) => {
  // 单测进程没注入 read 不真去读飞书（同 lib/lark-bug-retest-mark 的口径）
  if (!read && process.env.NODE_TEST_CONTEXT) return { block: '', images: [] }
  read ||= readRecordComments
  const got = await read({ config, recordId }).catch((error) => ({ ok: false, reason: String(error?.message || error), comments: [] }))
  if (!got.ok) return { block: `【记录评论】这单的评论没读到（${String(got.reason || '').slice(0, 80)}），要看评论请到 bug 表里看。`, images: [] }
  const nameOf = (openId) => nameOfOpenId({ openId, config })
  const images = commentImagesOf({ comments: got.comments, nameOf })
  return { block: commentsBlock({ comments: got.comments, nameOf, botId: config.botOpenId || null, picked: images }), images }
}
