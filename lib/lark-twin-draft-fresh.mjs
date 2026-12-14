/**
 * 放行草稿前先看这一串有没有新话（aven 12-09 PR-02418：Ruth 12:42 问冲销几号补完联调，分身起草「我对下 web 这边还差哪些，跟 oakley 碰下再定」；
 * oakley 12:44 已经回了「预计周5」，13:08 放行时照旧稿发出去）。
 * 起草之后同一串里又有人说了话：带上这些新话按最新情况改这句再发；改不成照原句发（他看过、放行了），回他的私信照实说改成了什么。
 * 只管群：私聊出口自己核（阶段表 twin_release fresh='dm'）。核这一串和出口同一套（lib/lark-group-exit-fresh preSendCheck，bot 不在的会话现拉）。
 */
import { outsideRowsFor, preSendCheck } from './lark-group-exit-fresh.mjs'
import { personName } from './lark-people-directory.mjs'
import { voiceRewrite } from './lark-voice.mjs'

// 草稿回的那一串，按出口认一串的单形给（话题里回的认话题，主消息流里的认回在原消息下的和原提问人接着说的）。
export const draftStreamOf = ({ drafted, outside = false }) => ({
  id: drafted.taskId || drafted.id, messageId: drafted.id, chatId: drafted.chatId, chatType: 'group', operator: drafted.sender || null,
  threadRootId: String(drafted.thread || '').startsWith('omt_') ? drafted.thread : null,
  freshSeenUntil: Date.parse(drafted.askedAt || drafted.at || '') || 0,
  ...(outside ? { twinOutside: true } : {}),
})

export const freshLinesOf = ({ fresh = [], config = {} }) => fresh.map((item) => `${item.byPrincipal ? 'aven' : item.sender || personName(item.senderOpenId, { config }) || '有人'}：${item.text || '（附件）'}`)

export const refreshContext = ({ drafted, lines }) => [
  `${drafted.senderName || '对方'} 在「${drafted.chatName || '群里'}」找 aven，起草时拟好、aven 放行的那句：${drafted.draft}`,
  '起草之后这一串里又有人说了下面这些（旧 → 新）：',
  ...lines,
  '按最新情况改这句再发：别人已经答掉的（给了日期 / 结论 / 材料）不再说成还要去问或还要去定，改成接着它说；还没被答掉的意思照留，承诺做的事不丢。',
].join('\n')

/**
 * 返回 { text, rewritten, lines, reason }：没有新话 text=原句、lines=[]；有新话改成了 rewritten=true；改不成 rewritten=false、text=原句、reason 写为什么。
 * deps：preSendCheck / outsideRowsFor / voiceRewrite / voiceDeps 可注入（单测）。
 */
export const refreshDraftBeforeRelease = async ({ config = {}, drafted, outside = false, deps = {} }) => {
  const draft = String(drafted?.draft || '')
  const task = draftStreamOf({ drafted, outside })
  if (!draft.trim() || !drafted?.chatId || !(task.freshSeenUntil > 0)) return { text: draft, rewritten: false, lines: [] }
  const rows = outside ? await (deps.outsideRowsFor || outsideRowsFor)({ task, config, deps }) : undefined
  if (rows === null) return { text: draft, rewritten: false, lines: [], reason: '核不了这一串（bot 不在、现拉失败）' }
  const { fresh } = (deps.preSendCheck || preSendCheck)({ task, config, sinceMs: task.freshSeenUntil, ...(rows ? { rows } : {}) })
  if (!fresh.length) return { text: draft, rewritten: false, lines: [] }
  const lines = freshLinesOf({ fresh, config })
  const out = await (deps.voiceRewrite || voiceRewrite)({ draft, context: refreshContext({ drafted, lines }), situation: 'reply', asPrincipal: true, config, deps: deps.voiceDeps || {} })
  if (out?.ok && String(out.text || '').trim()) return { text: String(out.text).trim(), rewritten: String(out.text).trim() !== draft.trim(), lines }
  return { text: draft, rewritten: false, lines, reason: out?.reason || '改写失败' }
}
