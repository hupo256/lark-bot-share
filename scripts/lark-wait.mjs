#!/usr/bin/env node
/**
 * lark-bot wait：会话在话题里问了人（对接 md / 联调阻塞 / 等后端部署 / 等拍板）之后登记这个问，交给 bot（lib/lark-session-wait，网关 POST /lark/waits）：
 * 话题里有人回了 bot 当场读、有结论接住回一句（默认再私信 aven 谁回了什么），没人回按时催。发问时直接用 lark-say --ask 就不用另调这个。
 * 规则出处：~/.ai-rules/rules/lark-outbound.md「接口对接：md 对 md」「接口联调阻塞：截图 + 话题」「等后端 / 等拍板：直接问到人」三节的「会话自己发」；共用清单 id = lark-wait。
 *
 *   lark-bot wait --chat <oc_群> --message <话题里问的那条 om_> [--on <ou_被问的人>[,<ou_…>]] --item "<问的事，一句>"
 *                 [--kind api_doc|api_blocker|backend_deploy|decision|await] [--then principal|ack] [--project PR-xxxx] [--title "<标题>"]
 *
 * 同一条消息再登记一次不重复建（返回已有的那张）。问那条必须在话题里（主楼直发的拒收）。不发任何消息。
 * 退出码：0 登记了 / 已登记过；1 参数错、网关不通或网关拒绝。stdout 是网关返回的 JSON，说明打在 stderr。
 */

import { defaultGatewayUrl } from '../lib/lark-constants.mjs'
import { WAIT_USAGE, parseWaitArgs, postWait } from '../lib/lark-session-wait.mjs'
import { sessionOfEnv } from '../lib/lark-session-inbox.mjs'

const fail = (text) => {
  console.error(text)
  process.exit(1)
}

const parsed = parseWaitArgs(process.argv.slice(2))
if (!parsed.ok) fail(`${parsed.error}\n${WAIT_USAGE}`)
// 在会话里跑的顺带记下发起会话（aven 12-04，lib/lark-session-inbox）：有人回就投进它的收件箱（scripts/lark-inbox.mjs --follow 收）；认不出就不带。
const session = sessionOfEnv({ cwd: process.cwd() })
const res = await postWait({ body: { ...parsed.body, ...(session ? { session } : {}) }, url: defaultGatewayUrl })
if (res.raw) console.log(res.raw)
if (!res.ok) fail(res.out ? `✖ 没登记上：${res.error}` : `✖ ${res.error}。消息已经发出去了就不用重发，网关起来后再登记一次`)
const task = res.out.task || {}
const who = (task.waits || []).map((wait) => wait.name || wait.openId).join('、')
console.error(res.out.existing
  ? `• 这条已经登记过（${task.id}，${task.status}），没重复建`
  : `• 已登记 ${task.id}：${who ? `问的是 ${who}` : '没 @ 谁'}，话题里有人回 bot 当场读；${who ? '4 小时没人回在原话题催、8 小时私信 aven' : '4 小时没结论私信 aven'}${res.out.mirrored === false ? '（那条消息没补进本机镜像，核不了话题）' : ''}`)
