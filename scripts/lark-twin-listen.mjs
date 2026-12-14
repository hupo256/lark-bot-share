#!/usr/bin/env node
/**
 * 听群（aven 11-23，lib/lark-twin-listen）：把应用拉进 aven 的内部工作群只听不说。
 *   node scripts/lark-twin-listen.mjs check <oc_群id…>   只读：应用在不在、是不是外部群、谁能加成员、在不在排除名单（按群 id / 按群名）——会怎么处理，不真拉
 *   node scripts/lark-twin-listen.mjs join <oc_群id…> --yes   真拉（用 aven 的身份加群成员，群里会出现「邀请 Aven.bot 入群」的系统提示；不发任何消息）
 *   node scripts/lark-twin-listen.mjs list                现在标着听群的群
 * join 是对外动作：要负责人当次明确同意才跑，所以必须带 --yes。拉之前先记「听群」那一笔（群活跃账），没拉进去会撤掉。
 * 自动拉（群搜索发现有人直接 @aven 而应用不在）另由运行配置 twin.listenAutoJoin 开，默认关。
 */
import { readFileSync } from 'node:fs'

import { fileActivityIo } from '../lib/lark-chat-activity.mjs'
import { isChatMember, runLarkCli } from '../lib/lark-cli.mjs'
import { larkLocalConfigPath } from '../lib/lark-paths.mjs'
import { excludedByNameText, excludedNameOf, fetchChatInfo, joinListenChat, listenSettings } from '../lib/lark-twin-listen.mjs'

const argv = process.argv.slice(2)
const command = argv[0]
const chatIds = argv.slice(1).filter((arg) => arg.startsWith('oc_'))

// 只读地看一个群会怎么处理（纯判断在这里，取数注入）。
export const checkListenChat = async ({ config, chatId, deps = {} }) => {
  const settings = listenSettings(config)
  const excluded = settings.exclude.includes(chatId)
  const member = await (deps.isMember || isChatMember)(chatId)
  const info = await (deps.chatInfo || fetchChatInfo)({ chatId })
  const detail = info.ok ? await (deps.chatDetail || (async () => {
    const result = await runLarkCli(['im', 'chats', 'get', '--chat-id', chatId, '--format', 'json'], { identity: 'user' })
    try { return JSON.parse(result.stdout).data || {} } catch { return {} }
  }))() : {}
  const nameHit = info.ok ? excludedNameOf(info.name, settings) : null
  const would = excluded ? '群 id 在排除名单里，不拉' : member ? '应用已经在群里，不用拉（也不标听群）' : !info.ok ? `群信息读不到（${info.reason || info.code || '?'}），拉不了` : info.external ? '外部群，不拉' : nameHit ? `${excludedByNameText(nameHit)}，不拉` : '会拉'
  return { chatId, name: info.name || '', member, external: info.ok ? info.external : null, addMemberPermission: detail.add_member_permission || null, membershipApproval: detail.membership_approval || null, would }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = JSON.parse(readFileSync(larkLocalConfigPath, 'utf8'))
  if (command === 'list') {
    const chats = Object.entries(fileActivityIo().read().chats).filter(([, entry]) => entry?.listen)
    console.log(chats.length ? chats.map(([chatId, entry]) => `${chatId} 自 ${entry.listen.since}（${entry.listen.by === 'auto' ? '自动拉的' : '手动拉的'}）最后直接 @负责人 ${entry.lastPrincipalMentionAt || '--'}`).join('\n') : '现在没有听群')
  } else if (command === 'check' && chatIds.length) {
    for (const chatId of chatIds) {
      const row = await checkListenChat({ config, chatId })
      console.log(`${chatId}「${row.name || '?'}」应用在群里：${row.member ? '是' : '否'}；外部群：${row.external === null ? '?' : row.external ? '是' : '否'}；谁能加成员：${row.addMemberPermission || '?'}；进群审批：${row.membershipApproval || '?'} → ${row.would}`)
    }
  } else if (command === 'join' && chatIds.length) {
    if (!argv.includes('--yes')) {
      console.error('join 会用负责人的身份把应用加进群（对外动作），要带 --yes；先用 check 看一眼')
      process.exit(2)
    }
    let failed = 0
    for (const chatId of chatIds) {
      const result = await joinListenChat({ config, chatId, by: 'manual' })
      if (result.status === 'failed') failed += 1
      console.log(`${chatId}「${result.name || '?'}」→ ${result.status}${result.reason ? `（${result.reason}）` : ''}`)
    }
    process.exit(failed ? 1 : 0)
  } else {
    console.error('用法：lark-twin-listen.mjs check <oc_…>… | join <oc_…>… --yes | list')
    process.exit(2)
  }
}
