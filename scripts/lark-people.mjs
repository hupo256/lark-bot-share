#!/usr/bin/env node
// 查人员名录（lib/lark-people-directory，配置 people + runtime/people.json）：会话手发对接档 / 登记在等之前核「这个人是不是后端」（aven 12-01）。
//   node scripts/lark-people.mjs <名字|ou_…>[ …] [--project PR-xxxxx]   每人一行：名字、open_id、常任角色、本需求角色
//   node scripts/lark-people.mjs --role 后端 --project PR-xxxxx           本需求登记的这个角色的人（没有单独登记的看通配 *）
//   node scripts/lark-people.mjs --roster --project PR-xxxxx              本需求的分工表，每行带来源（aven 定的 / 项目群里依据的那句话），外加读不准的地方
//   node scripts/lark-people.mjs --sync [--project PR-xxxxx]              立刻重读项目群里项目管理的排期 / 调整（不给需求号 = 所有绑定的群），打印变化
import { loadConfig } from '../lib/lark-config.mjs'
import { describePerson, directoryOf, holdersInDirectory, personByName, personByOpenId, projectRoleOf, roleOfPerson } from '../lib/lark-people-directory.mjs'
import { loadProjectChats, projectChatFor } from '../lib/lark-project-chats.mjs'
import { buildProjectRoster, loadRosterState } from '../lib/lark-project-roster.mjs'
import { larkLocalConfigPath } from '../lib/lark-paths.mjs'

const argv = process.argv.slice(2)
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null }
const project = flag('--project')
const role = flag('--role')
const config = (() => { try { return loadConfig(larkLocalConfigPath) } catch { return {} } })()
const names = argv.filter((arg, i) => !arg.startsWith('--') && !['--project', '--role'].includes(argv[i - 1]))

if (argv.includes('--sync')) {
  const bound = loadProjectChats()
  const targets = project ? [[project, projectChatFor(bound, project)]] : Object.entries(bound.projects || {}).map(([p, e]) => [p, e?.chatId])
  let failed = 0
  for (const [p, chatId] of targets) {
    const r = chatId ? await buildProjectRoster({ project: p, chatId, config }) : { ok: false, reason: '没绑项目群' }
    if (!r.ok) failed += 1
    console.log(`${p}：${r.ok ? (r.changes.length ? r.changes.map((c) => `${c.name || c.openId} ${c.from || '-'} → ${c.to || '-'}`).join('，') : '没变化') : `没读成（${r.reason}）`}${r.unclear?.length ? `\n  读不准：${r.unclear.join('；')}` : ''}`)
  }
  process.exit(failed ? 1 : 0)
}
if (argv.includes('--roster')) {
  if (!project) { console.error('--roster 要带 --project PR-xxxxx'); process.exit(2) }
  const sourceOf = (value) => (typeof value === 'string' || value?.source !== 'group' ? 'aven 定的' : `项目群：${value.evidence || '排期'}`)
  const rows = directoryOf({ config }).filter((e) => projectRoleOf(e.projects?.[project])).map((e) => `${projectRoleOf(e.projects[project]).padEnd(4)}  ${e.name}  ${e.openId}  ${sourceOf(e.projects[project])}`)
  console.log(rows.length ? rows.sort().join('\n') : `${project} 还没有分工记录（node scripts/lark-people.mjs --sync --project ${project}）`)
  const unclear = loadRosterState().projects?.[project]?.unclear || []
  if (unclear.length) console.log(`读不准：\n  ${unclear.join('\n  ')}`)
  process.exit(0)
}
if (role) {
  const holders = holdersInDirectory({ project, role, config })
  console.log(holders.length ? holders.map((h) => `${h.name}  ${h.id}`).join('\n') : `名录里${project ? ` ${project} ` : ''}没登记「${role}」——别从群消息的 @ 名单里猜，问 aven 或看 bug 表负责RD`)
  process.exit(holders.length ? 0 : 1)
}
if (!names.length) {
  console.error('usage: lark-people.mjs <名字|ou_…>[ …] [--project PR-xxxxx] | --role <角色> --project PR-xxxxx')
  process.exit(2)
}
let missing = 0
for (const name of names) {
  const entry = name.startsWith('ou_') ? personByOpenId(name, { config }) : personByName(name, { config })
  if (!entry) { missing += 1; console.log(`${name}：名录里没有`); continue }
  const inProject = project ? roleOfPerson({ openId: entry.openId, project, config }) : null
  console.log(`${describePerson(entry.openId, { config })}  ${entry.openId}${project ? `  ${project}：${inProject || '角色不明'}` : ''}`)
}
process.exit(missing ? 1 : 0)
