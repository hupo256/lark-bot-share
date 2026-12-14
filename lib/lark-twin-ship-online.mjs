/**
 * 「发 OL」第 1 步（aven 12-04，docs/plan/plan-ship-online-2026-12-04.md）：群里有人 @aven 要发 OL / 上生产 / 上线，
 * 分身的判断（lib/lark-twin-prompts）读成 handling=ship_online 时不走草稿道，按这里接住（lib/lark-twin-takeover 调）：
 *   1. 用他的账号在原消息上贴 Get；
 *   2. 话题里从他的账号回「好的，稍等，我去生成 tag / 版本号」——下班时段（晚上 / 周末，同 lib/lark-env-down-ask isQuietHour）不回群，只私信；
 *   3. 私信他「<谁>（<群>）要发 OL：<需求号>，回「发 OL <需求号>」我就去建 MR」。他回的那句是这一次的授权（lib/lark-ops-run → lib/lark-ship-online）；
 *      分身不替他说。需求号按原话 > 群绑定（恰好一个）> 群名里恰好一个推，推不出就在私信里问。
 * 是不是要发 OL 只认判断的结构化结果（handling），不在这里认词（AGENTS 不变式：人话不靠词表）。
 * gateway 侧：只有异步的出口调用，不碰 git / 模型。
 */
import { reactAsPrincipal, sendPrincipalNote } from './lark-group-exit.mjs'
import { isQuietHour } from './lark-env-down-ask.mjs'
import { loadProjectChats, projectsForChat } from './lark-project-chats.mjs'
import { matchProjectIds } from './lark-project-id.mjs'
import { sendTwinReply } from './lark-twin-draft.mjs'
import { appendShadow } from './lark-twin-shadow-state.mjs'

export const SHIP_ONLINE_HANDLING = 'ship_online'
// 话题里回的那句（aven 12-04 定的原话）
export const SHIP_ONLINE_ACK_TEXT = '好的，稍等，我去生成 tag / 版本号'
export const isShipOnlineVerdict = (verdict) => verdict?.handling === SHIP_ONLINE_HANDLING

const unique = (ids) => [...new Set(ids.map((id) => String(id || '').toUpperCase()).filter(Boolean))]

/** 要发哪个需求（纯）：原话里恰好一个 > 群绑定恰好一个 > 群名里恰好一个。返回 { project } 或 { project: null, candidates }。 */
export const shipOnlineProjectOf = ({ record = {}, boundProjects = [] }) => {
  for (const ids of [unique(matchProjectIds(record.text || '')), unique(boundProjects), unique(matchProjectIds(record.chatName || ''))]) {
    if (ids.length === 1) return { project: ids[0] }
    if (ids.length > 1) return { project: null, candidates: ids }
  }
  return { project: null, candidates: [] }
}

/** 私信他的那句（纯）。口令「发 OL <需求号>」逐字照抄就能发（lib/lark-ship parseShipCommand）。 */
export const shipOnlineAskText = ({ who = null, chatName = null, project = null, candidates = [], quiet = false }) => {
  const asker = `${who || '有人'}${chatName ? `（${chatName}）` : ''}`
  const head = project
    ? `${asker} 要发 OL：${project}，回「发 OL ${project}」我就去建 MR`
    : `${asker} 要发 OL，但我推不出是哪个需求${candidates.length ? `（${candidates.join(' / ')} 都有可能）` : ''}：回「发 OL <需求号>」我就去建 MR`
  return quiet ? `${head}（下班时段，群里先没回）` : head
}

/**
 * 接住一条要发 OL 的消息：贴 Get → 话题里回一句（下班不回）→ 私信他。返回 { ok, project, reacted, replied, asked }。
 * deps（可注入）：react / reply / send / isQuietHour / loadProjectChats / appendEvent。
 */
export const askShipOnline = async ({ config, store, record, verdict, venue = 'group', outside = false, now = Date.now(), deps = {} }) => {
  const reacted = await (deps.react || reactAsPrincipal)({ config, messageId: record.messageId, chatId: record.chatId, emoji: 'Get', venue })
  const quiet = (deps.isQuietHour || isQuietHour)(now)
  const replied = quiet ? null : await (deps.reply || sendTwinReply)({ config, store, record, verdict: { ...verdict, draft: SHIP_ONLINE_ACK_TEXT }, venue, outside, now, deps: { appendEvent: () => {} } })
  const target = shipOnlineProjectOf({ record, boundProjects: projectsForChat((deps.loadProjectChats || loadProjectChats)(), record.chatId) })
  const text = shipOnlineAskText({ who: record.senderName || null, chatName: record.chatName || null, project: target.project, candidates: target.candidates || [], quiet })
  const asked = await (deps.send || sendPrincipalNote)({ config, store, text, kind: 'ship_online_ask', idempotencyKey: `ship-online-ask-${String(record.messageId).slice(-24)}` })
  ;(deps.appendEvent || appendShadow)({
    kind: 'takeover', id: record.messageId, at: new Date(now).toISOString(), category: verdict?.category || null, venue,
    ...(replied?.ok ? { replied: replied.messageId || null } : {}), ...(reacted?.ok ? { reacted: reacted.emoji || 'Get' } : {}),
    shipOnline: { project: target.project, asked: Boolean(asked?.ok), ...(quiet ? { quiet: true } : {}) },
  })
  return { ok: Boolean(asked?.ok || replied?.ok || reacted?.ok), project: target.project, reacted: Boolean(reacted?.ok), replied: Boolean(replied?.ok), asked: Boolean(asked?.ok) }
}
