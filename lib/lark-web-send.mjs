/**
 * 外部群从负责人账号说话（aven 12-10）：接口往外部群发一律被飞书拒（230027），改用他本人扫码登录的网页版 Lark 发。
 *   · 开关是运行配置 twin.webSend = { enabled: true }，缺省关；开了就是所有外部群（aven 12-10「要开应该是都开了」），另给 chatIds: ['oc_…'] 则只开这几个。
 *     只有出口 sendReply 用它：已知的外部群直接走网页，不知道的先走接口、被拒了再走。哪些群分身不接（排除名单）照旧在上游挡。
 *   · 收消息、贴表情照旧走接口；网页只在真要发话时才打开（打开群等于他本人已读），发完就关。
 *   · 浏览器在子进程里（scripts/lark-web-send.mjs），这里只起它、等结果。子进程点下发送前先报一行 { stage: 'pressed' }：
 *     在那之前出的错都是「没发」，照 denied 交回出口、私信他贴；点过之后没核到的是「不知道发没发」（unconfirmed），不重发、私信他看一眼。
 *   · 认群：群名完全相等 + 建群时间一致（网页会话 id 的高 32 位就是建群秒数）；认消息：message_position + 发出秒数。对不上不发。
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import { larkBotRoot } from './lark-paths.mjs'
import { spawnResult } from './lark-spawn-async.mjs'

export const WEB_SEND_SCRIPT = join(larkBotRoot, 'scripts', 'lark-web-send.mjs')
// 子进程的总时限：排队等前一条（同一份登录态一次只能开一个浏览器）+ 打开网页 + 发 + 读回。
export const WEB_SEND_TIMEOUT_MS = 180_000

export const webSendOpen = ({ config = {}, chatId = null } = {}) =>
  config?.twin?.webSend?.enabled === true && Boolean(chatId) && (!Array.isArray(config.twin.webSend.chatIds) || config.twin.webSend.chatIds.includes(chatId))

// 网页里的数字 id 高 32 位是创建时间（epoch 秒）：会话 = 建群时间，消息 = 发出时间。
export const secondsOfWebId = (id) => (/^\d{16,20}$/.test(String(id || '')) ? Number(BigInt(id) >> 32n) : null)
const CLOCK_SLACK_SEC = 2
export const sameMoment = (webId, ms) => {
  const seconds = secondsOfWebId(webId)
  return seconds !== null && Number.isFinite(ms) && Math.abs(seconds - Math.floor(ms / 1000)) <= CLOCK_SLACK_SEC
}

// 会话列表里哪一个是要去的群：群名完全相等且建群时间对得上，只认唯一一个。feeds = [{ id, title }]。
export const pickFeed = ({ feeds = [], name, createdMs }) => {
  const ids = new Set(feeds.filter((feed) => feed.title === name && sameMoment(feed.id, createdMs)).map((feed) => feed.id))
  return ids.size === 1 ? [...ids][0] : null
}

// 要在哪条消息的话题里说：话题里的回复（message_position 为负）回到话题首条，其余就是它自己。
export const threadRootIdOf = (message) => (Number(message?.message_position) < 0 ? message.root_id || null : message?.message_id || null)

// 话题模式的群：回某条和普通群一样（12-10 实测）；没有主输入框，直接发等于新开一个话题，网页上没接。
export const isTopicChat = (chat) => chat?.chat_mode === 'topic' || chat?.group_message_type === 'thread'

const plainMarkdown = (text) => text
  .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (all, label, url) => (label === url ? url : `${label} ${url}`))
  .replace(/\*\*([^*\n]+)\*\*/g, '$1')
  .replace(/`([^`\n]+)`/g, '$1')
  .replace(/^#{1,6}\s+/gm, '')
// 出口拼好的 markdown → 网页输入框里依次输入的东西：[{ text }] / [{ openId, name }]（@ 人）。输入框不认 markdown，加粗 / 行内代码 / 标题的记号去掉，链接摊开。
export const webSegments = (markdown) => {
  const segments = []
  let last = 0
  const body = String(markdown || '').replace(/\r\n/g, '\n').trim()
  for (const hit of body.matchAll(/<at user_id="(ou_[^"]*)">([^<]*)<\/at>/g)) {
    if (hit.index > last) segments.push({ text: plainMarkdown(body.slice(last, hit.index)) })
    segments.push({ openId: hit[1], name: hit[2] || '' })
    last = hit.index + hit[0].length
  }
  if (last < body.length) segments.push({ text: plainMarkdown(body.slice(last)) })
  return segments
}

// 文字有没有一字不差地进去 / 发出去：去掉空白和零宽字符，每段文字按顺序都在（@ 的显示名各处写法不同，不比）。
const squash = (text) => String(text || '').replace(/[\s​-‍⁠﻿]/g, '')
export const carriesText = (actual, segments) => {
  const hay = squash(actual)
  let from = 0
  const texts = segments.map((segment) => squash(segment.text)).filter(Boolean)
  for (const text of texts) {
    const at = hay.indexOf(text, from)
    if (at < 0) return false
    from = at + text.length
  }
  return texts.length > 0
}

// 接口读回的消息正文（text / post 两种）摊成一段文字。
export const textOfMessage = (message) => {
  try {
    const content = JSON.parse(message?.body?.content || '{}')
    if (typeof content.text === 'string') return content.text
    const out = []
    const walk = (node) => {
      if (Array.isArray(node)) node.forEach(walk)
      else if (node && typeof node === 'object') {
        if (typeof node.text === 'string') out.push(node.text)
        else Object.values(node).forEach(walk)
      }
    }
    walk(content)
    return out.join('')
  } catch {
    return ''
  }
}
// 图片 / 文件读回时认什么：图片看类型（话题群里发出来是带图的 post），文件还看文件名。
const carriesFile = (message, file) => (file.image ? message.msg_type === 'image' || (message.msg_type === 'post' && /"image_key"/.test(message.body?.content || '')) : message.msg_type === 'file' && (() => { try { return JSON.parse(message.body.content).file_name === file.name } catch { return false } })())
// 读回的消息里哪条是刚发的：他本人发的、在点发送之后、正文（图片 / 文件）对得上。
export const pickSent = ({ messages = [], openId, sinceMs, segments = [], file = null }) =>
  messages.find((message) => message?.sender?.id === openId && Number(message.create_time) >= sinceMs - CLOCK_SLACK_SEC * 1000
    && (file ? carriesFile(message, file) : carriesText(textOfMessage(message), segments))) || null

// 网页输入框认得的图片格式；别的按文件发。
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
export const webFileOf = ({ path, image = false }) => {
  const type = IMAGE_TYPES[String(path).split('.').pop().toLowerCase()]
  return { path: resolve(path), name: basename(path), image: Boolean(image && type), type: type || 'application/octet-stream' }
}

// 网页发送要他本人知道的两件事：登录掉了（一天说一次）、点了发送却没核到（每句说一次）。给出口 sendPrincipalNote 用。
export const webTroubleNote = ({ sent, chatName = '', body, now = new Date() }) => {
  const key = (text) => createHash('sha1').update(text).digest('hex').slice(0, 16)
  if (sent.login) return { kind: 'private', text: '网页版 Lark 登录掉了，外部群的话先私信你贴。在本机跑一次 `node ~/github/lark-bot/scripts/lark-web-send.mjs login` 扫码就恢复。', idempotencyKey: `web-login-${now.toLocaleDateString('sv-SE')}` }
  return { kind: 'private', text: `「${chatName || '外部群'}」里这句点了发送、没核到发没发出去，你看一眼（我不会重发）：\n${body}`, idempotencyKey: `web-unk-${key(`${now.toISOString()}${body}`)}` }
}

/**
 * 在网页上把这句（markdown）或一个图片 / 文件（file = { path, image }）发出去，一次一样。anchorId：回哪条（开话题 / 回到它所在的话题里），没有就直接发到群里。
 * 返回 { ok: true, messageId, via: 'web' } / { ok: true, messageId: null, unconfirmed: true }（点了发送、没核到）/
 *   { ok: false, denied: true, reason, login? }（确定没发；login：登录掉了，要他重新扫码）。
 */
export const sendViaWeb = async ({ config = {}, chatId, anchorId = null, markdown = null, file = null, deps = {} }) => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-web-send-'))
  try {
    const request = join(dir, 'request.json')
    writeFileSync(request, JSON.stringify({ chatId, anchorId, ...(file ? { file: webFileOf(file) } : { markdown }), openId: config.notifyOpenId || null }), { mode: 0o600 })
    const run = await (deps.spawn || spawnResult)(process.execPath, [WEB_SEND_SCRIPT, 'send', request], { timeout: WEB_SEND_TIMEOUT_MS })
    const lines = String(run?.stdout || '').split('\n').flatMap((line) => { try { return line.trim() ? [JSON.parse(line)] : [] } catch { return [] } })
    const done = lines.find((line) => line?.stage === 'done') || null
    const pressed = lines.some((line) => line?.stage === 'pressed')
    const reason = String(done?.reason || run?.error?.message || run?.stderr || '网页发送没给结果').trim().slice(0, 200)
    if (done?.ok && done.messageId) return { ok: true, messageId: done.messageId, via: 'web' }
    if (pressed) return { ok: true, messageId: null, unconfirmed: true, via: 'web', reason }
    return { ok: false, messageId: null, denied: true, via: 'web', reason, ...(done?.login ? { login: true } : {}) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
