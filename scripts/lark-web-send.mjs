#!/usr/bin/env node
// 用负责人扫码登录的网页版 Lark 往外部群发一句（lib/lark-web-send 起的子进程，规则见那边）。
//   node scripts/lark-web-send.mjs login            开一个窗口给他扫码，登录好自动关
//   node scripts/lark-web-send.mjs check            看登录还在不在（不打开任何会话）
//   node scripts/lark-web-send.mjs send <请求.json>  发一句或一个图片 / 文件；{ chatId, anchorId, markdown | file: { path, name, image, type }, openId, dry, internal }，dry = 走到点发送之前停下、清掉输入；internal = 内部测试群也让发（只给手测）
// 标准输出一行一个 JSON：{ stage: 'pressed' } 点下发送的那一刻；{ stage: 'done', ok, messageId, reason, login }。
import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

import { withDirLock, writeJsonAtomic } from '../lib/lark-fs.mjs'
import { principalRun } from '../lib/lark-group-exit-fresh.mjs'
import { larkWebFeedsPath, larkWebHome } from '../lib/lark-paths.mjs'
import { carriesText, isTopicChat, pickFeed, pickSent, sameMoment, secondsOfWebId, threadRootIdOf, webSegments } from '../lib/lark-web-send.mjs'

const MESSENGER_URL = 'https://your-tenant.sg.larksuite.com/next/messenger/'
const MAX_FILE_BYTES = 30 * 1024 * 1024
const FEED_LIST = '.lark_feedMainList'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const emit = (line) => process.stdout.write(`${JSON.stringify(line)}\n`)
const fail = (reason, extra = {}) => Object.assign(new Error(reason), extra)

// ── 接口这一侧：群、要回的消息、成员、读回 ──
const api = async (path, params = null) => {
  const result = await principalRun(['api', 'GET', `/open-apis/im/v1/${path}`, ...(params ? ['--params', JSON.stringify(params)] : []), '--format', 'json'])
  let body = null
  try { body = JSON.parse(String(result.stdout || '{}')) } catch { /* 下面按失败报 */ }
  if (!body?.data || body.ok === false) throw fail(`接口读不到 ${path.split('?')[0]}：${body?.error?.message || String(result.stderr || '').slice(0, 120)}`)
  return body.data
}
const messageOf = async (id) => (await api(`messages/${id}`)).items?.[0] || null
const feedCache = () => { try { return JSON.parse(readFileSync(larkWebFeedsPath, 'utf8')) || {} } catch { return {} } }
const rememberFeed = (chatId, entry) => writeJsonAtomic(larkWebFeedsPath, { ...feedCache(), [chatId]: entry })
// 建群时间只有搜群的结果里有：按群名搜、按会话 id 认。
const createdMsOf = async (chatId, name) => {
  const cached = feedCache()[chatId]?.createdMs
  if (cached) return cached
  const result = await principalRun(['im', '+chat-search', '--query', name, '--page-size', '20', '--format', 'json'])
  let chats = []
  try { chats = JSON.parse(String(result.stdout || '{}'))?.data?.chats || [] } catch { /* 当没搜到 */ }
  const ms = Date.parse(chats.find((chat) => chat.chat_id === chatId)?.create_time || '')
  if (!Number.isFinite(ms)) throw fail(`查不到「${name}」的建群时间，认不准是哪个群`)
  return ms
}
const membersOf = async (chatId) => {
  const names = new Map()
  for (let token = ''; ;) {
    const data = await api(`chats/${chatId}/members`, { page_size: 100, ...(token ? { page_token: token } : {}) })
    for (const item of data.items || []) names.set(item.member_id, item.name)
    if (!data.has_more || !data.page_token) return names
    token = data.page_token
  }
}
const planOf = async ({ chatId, anchorId, markdown, file = null, internal = false }) => {
  if (file && statSync(file.path).size > MAX_FILE_BYTES) throw fail('文件太大，网页上不传')
  const chat = await api(`chats/${chatId}`)
  if (!chat.name) throw fail('这个群没有群名，认不准是哪个群')
  if (!chat.external && !internal) throw fail('不是外部群，不走网页')
  if (isTopicChat(chat) && !anchorId) throw fail('话题模式的群没有要回的那条，网页上不另开话题')
  let root = null
  if (anchorId) {
    const anchor = await messageOf(anchorId)
    const rootId = threadRootIdOf(anchor)
    root = rootId === anchor?.message_id ? anchor : rootId ? await messageOf(rootId) : null
    if (!root || root.deleted || root.chat_id !== chatId) throw fail('要回的那条消息读不到（撤回了或不在这个群）')
  }
  const segments = webSegments(markdown)
  const members = segments.some((segment) => segment.openId) ? await membersOf(chatId) : new Map()
  return { chatId, topicGroup: chat.chat_mode === 'topic', name: chat.name, createdMs: await createdMsOf(chatId, chat.name), root, segments: segments.map((segment) => (segment.openId ? { ...segment, member: members.get(segment.openId) || '' } : segment)) }
}

// ── 网页这一侧 ──
const openBrowser = async ({ headless = true } = {}) => {
  const { chromium } = createRequire(join(larkWebHome, 'node_modules', 'playwright-core', 'package.json'))('playwright-core')
  const context = await chromium.launchPersistentContext(join(larkWebHome, 'profile'), { channel: 'chrome', headless, viewport: { width: 1280, height: 860 } })
  return { context, page: context.pages()[0] || await context.newPage() }
}
const openMessenger = async (page, { timeout = 45_000 } = {}) => {
  await page.goto(MESSENGER_URL, { timeout, waitUntil: 'domcontentloaded' })
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(300)) {
    if (await page.locator(`${FEED_LIST} [data-feed-id]`).count()) return
    if (/\/accounts\//.test(page.url())) throw fail('网页版 Lark 登录掉了', { login: true })
  }
  throw fail('网页版 Lark 没打开（会话列表一直没出来）', { retry: true })
}
const readFeeds = (page) => page.locator(`${FEED_LIST} [data-feed-id]`).evaluateAll((nodes) => nodes.map((node) => {
  // 标题是卡片里第一段文字（后面才是「外部」标签、时间、最近一条的预览）。
  const main = node.querySelector('.a11y_feed_card_main') || node
  const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT)
  let title = ''
  while (!title && walker.nextNode()) title = walker.currentNode.textContent.trim()
  return { id: node.dataset.feedId, title }
}))
// 两种界面：普通群和「话题形式」的群是消息列表，话题在右侧面板里回；「话题群」（chat_mode=topic）是一串话题卡片，在卡片下面的输入框里回。
const viewOf = ({ topicGroup }) => (topicGroup ? { list: '.chatThreads', items: '.chatThreads .threadWrapper' } : { list: '.messageList', items: '.messageList .js-message-item' })
const openChat = async (page, plan) => {
  const list = page.locator(FEED_LIST).first()
  await list.evaluate((node) => { node.scrollTop = 0 })
  for (let step = 0; step < 60; step += 1) {
    const feedId = pickFeed({ feeds: await readFeeds(page), name: plan.name, createdMs: plan.createdMs })
    if (feedId) {
      await page.locator(`${FEED_LIST} [data-feed-id="${feedId}"]`).first().click()
      const title = page.locator('.chatWindow_chatName, .groupWindow_groupName')
      await title.filter({ hasText: plan.name }).first().waitFor({ timeout: 15_000 })
      if ((await title.first().innerText()).trim() !== plan.name) throw fail('打开的不是要去的群')
      await page.locator(viewOf(plan).items).first().waitFor({ timeout: 15_000 })
      rememberFeed(plan.chatId, { name: plan.name, createdMs: plan.createdMs, feedId })
      return
    }
    const moved = await list.evaluate((node) => { const before = node.scrollTop; node.scrollTop += node.clientHeight * 0.8; return node.scrollTop > before })
    await sleep(350)
    if (!moved && step > 2) break
  }
  throw fail(`会话列表里没找到「${plan.name}」`, { retry: true })
}
// 翻到要回的那条：按 message_position 定上下方向，找到后再核发出的时刻。
const findRoot = async (page, plan) => {
  const { root } = plan
  const view = viewOf(plan)
  const position = Number(root.message_position)
  const items = page.locator(view.items)
  const box = await page.locator(view.list).first().boundingBox()
  for (let step = 0; step < 80; step += 1) {
    const seen = await items.evaluateAll((nodes) => nodes.map((node) => ({ id: node.dataset.threadId || node.id, position: Number(node.dataset.threadPosition ?? node.dataset.position) })).filter((item) => Number.isFinite(item.position)))
    const hit = seen.find((item) => item.position === position)
    if (hit) {
      if (!sameMoment(hit.id, Number(root.create_time))) throw fail('网页上那条消息和要回的对不上')
      const item = page.locator(plan.topicGroup ? `${view.items}[data-thread-id="${hit.id}"]` : `${view.list} [id="${hit.id}"]`).first()
      await item.scrollIntoViewIfNeeded()
      return { id: hit.id, item }
    }
    if (!seen.length) { await sleep(400); continue }
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.wheel(0, Math.min(...seen.map((item) => item.position)) > position ? -700 : 700)
    await sleep(350)
  }
  throw fail('翻不到要回的那条消息')
}
const openThread = async (page, plan) => {
  const { id, item } = await findRoot(page, plan)
  if (plan.topicGroup) {
    const inline = item.locator('.fastReply--editor [contenteditable=true]')
    if (!await inline.count()) await item.locator('.threadFooterActions button:has([data-icon="ReplyOutlined"])').first().click({ timeout: 8000 })
    return { editor: inline.first(), rootId: id }
  }
  const existing = item.getByText('回复话题', { exact: true })
  if (await existing.count()) await existing.first().click()
  else {
    await item.hover()
    await item.locator('.toolbar-item.reply:has([data-icon="ThreadChatFilled"])').first().click({ timeout: 8000 })
  }
  // 右侧话题面板的 id 里带着首条消息的 id：就是这一条的话题才往里写。
  await page.locator(`[id^="groupDetailMessages_${id}_"]`).first().waitFor({ state: 'attached', timeout: 12_000 })
  const toChat = page.locator('.groupDetail_content label', { hasText: '同时发送到群' }).locator('input[type=checkbox]')
  if (await toChat.count() && await toChat.first().isChecked()) throw fail('话题输入框勾着「同时发送到群」')
  return { editor: page.locator('.groupDetailEditor [contenteditable=true]').first(), rootId: id }
}
// @ 一个人：候选里名字对得上的只有一个才选，否则按纯文字写「@名字」（在他那条的话题里回，对方照样收得到）。
const typeMention = async (page, { name, member }) => {
  const names = [...new Set([name, member, String(member || '').split('.')[0]].map((value) => String(value || '').trim()).filter(Boolean))]
  for (const candidate of names) {
    await page.keyboard.insertText('@')
    await sleep(250)
    await page.keyboard.type(candidate, { delay: 30 })
    await sleep(900)
    const options = page.locator('.mention-suggestion')
    const texts = (await options.allInnerTexts()).map((text) => text.split('\n').map((line) => line.trim()).filter(Boolean))
    const hits = texts.flatMap((lines, index) => (lines.some((line) => line === candidate || line === member || line.startsWith(`${candidate}.`)) ? [index] : []))
    if (hits.length === 1) {
      await options.nth(hits[0]).click()
      await sleep(250)
      return true
    }
    for (let i = 0; i <= candidate.length; i += 1) await page.keyboard.press('Backspace')
  }
  if (names.length) await page.keyboard.insertText(`@${names[0]} `)
  return false
}
const typeBody = async (page, segments) => {
  for (const segment of segments) {
    if (segment.openId) { await typeMention(page, segment); continue }
    for (const [index, line] of segment.text.split('\n').entries()) {
      if (index) await page.keyboard.press('Shift+Enter')
      if (line) await page.keyboard.insertText(line)
    }
  }
  await sleep(300)
}
// 图片 / 文件：往输入框里「粘贴」。图片进输入框、回车发；文件网页会弹「单独发送」的确认框，点里面的发送。
// 话题群里一贴图，卡片下的输入框会换成整页的话题详情（12-10 实测）：核一眼还是这个话题，后面都用新的那个输入框。
const pasteFile = async (page, { editor, rootId }, file) => {
  const data = readFileSync(file.path).toString('base64')
  await editor.evaluate((node, { data, name, type }) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], name, { type }))
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
  }, { data, name: file.name, type: file.type })
  if (file.image) {
    await page.locator('[contenteditable=true] img.editor-image').first().waitFor({ timeout: 15_000 })
    await sleep(800)
    const holder = page.locator('[contenteditable=true]:has(img.editor-image)').first()
    if (rootId && !await editor.count() && !await page.locator(`[id^="groupDetailMessages_${rootId}_"]`).count()) throw fail('贴图后打开的不是要回的话题')
    await holder.press('End')
    return { editor: holder, press: () => page.keyboard.press('Enter'), cancel: async () => {} }
  }
  const dialog = page.locator('.file-upload-reconfirm-modal')
  await dialog.waitFor({ timeout: 15_000 })
  if (!(await dialog.innerText()).includes(file.name)) throw fail('确认框里的文件名对不上')
  return { editor, press: () => dialog.getByRole('button', { name: '发送', exact: true }).click({ timeout: 8000 }), cancel: () => dialog.getByRole('button', { name: '取消', exact: true }).click({ timeout: 3000 }).catch(() => {}) }
}
// 输入框里真写着的字：占位提示（「发送给 某群」「分享你的想法…」）也在同一个元素里，不算。
const textIn = (editor) => editor.evaluate((node) => {
  const hints = [...node.querySelectorAll('[class*="placeholder"]')].map((hint) => [hint, hint.style.display])
  for (const [hint] of hints) hint.style.display = 'none'
  const text = node.innerText
  for (const [hint, display] of hints) hint.style.display = display
  return text
})
const readBack = async ({ plan, file, openId, sinceMs }) => {
  for (const end = Date.now() + (file ? 60_000 : 25_000); Date.now() < end; await sleep(800)) {
    try {
      const threadId = plan.root ? (await messageOf(plan.root.message_id))?.thread_id : null
      if (plan.root && !threadId) continue
      const data = await api('messages', { container_id_type: threadId ? 'thread' : 'chat', container_id: threadId || plan.chatId, sort_type: 'ByCreateTimeDesc', page_size: 10 })
      const hit = pickSent({ messages: data.items || [], openId, sinceMs, segments: plan.segments, file })
      if (hit) return hit
    } catch { /* 接口一时读不到，接着等 */ }
  }
  return null
}
const sendOnce = async (page, request, plan) => {
  await openMessenger(page)
  await openChat(page, plan)
  const place = plan.root ? await openThread(page, plan) : { editor: page.locator('.chatEditor [contenteditable=true]').first(), rootId: null }
  const { editor } = place
  await editor.waitFor({ timeout: 10_000 })
  // 刚打开时输入框里可能闪一下旧草稿（同步还没到，12-10 实测）：等一会儿还在，才算他真没发完。
  const leftover = async () => (await textIn(editor)).replace(/[\s​-‍⁠﻿]/g, '') || (await editor.locator('img.editor-image').count() ? '[图]' : '')
  if (await leftover()) await sleep(2500)
  if (await leftover()) throw fail('输入框里有他没发完的字，没动')
  await editor.click()
  let pressed = false
  let action = { editor, press: () => page.keyboard.press('Enter'), cancel: async () => {} }
  try {
    if (request.file) action = await pasteFile(page, place, request.file)
    else await typeBody(page, plan.segments)
    if (!request.file && !carriesText(await textIn(editor), plan.segments)) throw fail('写进输入框的字和要发的对不上')
    if (request.dry) return { ok: false, reason: '演练：写好了没点发送' }
    const sinceMs = Date.now()
    pressed = true
    emit({ stage: 'pressed' })
    await action.press()
    const hit = await readBack({ plan, file: request.file, openId: request.openId, sinceMs })
    return hit ? { ok: true, messageId: hit.message_id } : { ok: false, reason: '点了发送，接口没读到这条' }
  } finally {
    // 没点发送：清掉写进去的字，不给他的账号留草稿。
    if (!pressed) {
      await action.cancel()
      await action.editor.click({ timeout: 5000 }).catch(() => {})
      await page.keyboard.press('Meta+A').catch(() => {})
      await page.keyboard.press('Backspace').catch(() => {})
// 清空要等输入框收起来才存：不关话题面板就退，会留下写到一半的字，下一次当成他没发完的（12-10 实测留了个「@」）。
      await page.locator('.groupDetail_content [data-icon="CloseOutlined"]').last().click({ timeout: 3000 }).catch(() => {})
      await sleep(2000)
    }
  }
}
// 同一份登录目录一次只能开一个浏览器：跨进程排队（网关、worker、会话手发都会用）。
const withBrowser = (options, fn) => withDirLock(join(larkWebHome, 'send.lock'), async () => {
  const { context, page } = await openBrowser(options)
  try { return await fn(page) } finally { await context.close().catch(() => {}) }
}, { staleMs: 170_000, attempts: 400, intervalMs: 250, label: '网页版 Lark' })

const [command, file] = process.argv.slice(2)
try {
  if (command === 'login') {
    await withBrowser({ headless: false }, (page) => openMessenger(page).catch(async (error) => {
      if (!error.login) throw error
      console.error('在打开的窗口里用 Lark 扫码，登录好会自动关（等 2 分钟）')
      await page.locator(`${FEED_LIST} [data-feed-id]`).first().waitFor({ timeout: 150_000 })
      await sleep(3000)
    }))
    emit({ stage: 'done', ok: true })
  } else if (command === 'check') {
    const feeds = await withBrowser({}, async (page) => { await openMessenger(page); return readFeeds(page) })
    emit({ stage: 'done', ok: true, feeds: feeds.length, newest: feeds[0] ? secondsOfWebId(feeds[0].id) : null })
  } else if (command === 'send' && file) {
    const request = JSON.parse(readFileSync(file, 'utf8'))
    const plan = await planOf(request)
    const result = await withBrowser({}, (page) => sendOnce(page, request, plan).catch((error) => {
      if (!error.retry) throw error
      return sendOnce(page, request, plan)
    }))
    emit({ stage: 'done', ...result })
  } else {
    console.error('用法：lark-web-send.mjs login | check | send <请求.json>')
    process.exitCode = 2
  }
} catch (error) {
  emit({ stage: 'done', ok: false, reason: String(error?.message || error).split('\n')[0].slice(0, 200), ...(error?.login ? { login: true } : {}) })
}
