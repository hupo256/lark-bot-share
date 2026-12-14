#!/usr/bin/env node
/**
 * 「新方法」（一段会话做到底）一键切换，和私信「新方法 开 / 关」写同一个开关（lib/lark-session-switch）。下一条消息生效，不用重启。
 *   node scripts/lark-session-switch.mjs                      看现在开着哪些
 *   node scripts/lark-session-switch.mjs on|off               三个场景一起切
 *   node scripts/lark-session-switch.mjs on|off dm|group|twin 只切一个（私信 / 群里 @bot / 分身代接）
 */
import { readFileSync } from 'node:fs'

import { larkLocalConfigPath } from '../lib/lark-paths.mjs'
import { SESSION_SCOPES } from '../lib/lark-principal-session-mode.mjs'
import { renderSessionSwitch, sessionSwitchStates, setSessionSwitch } from '../lib/lark-session-switch.mjs'

const [action = 'status', ...picked] = process.argv.slice(2)
if (!['status', 'on', 'off'].includes(action) || picked.some((scope) => !SESSION_SCOPES.includes(scope))) {
  console.error('用法：node scripts/lark-session-switch.mjs [status|on|off] [dm|group|twin]')
  process.exit(2)
}
const localConfig = JSON.parse(readFileSync(larkLocalConfigPath, 'utf8'))
const states = action === 'status' ? sessionSwitchStates({ localConfig }) : setSessionSwitch({ scopes: picked.length ? picked : [...SESSION_SCOPES], on: action === 'on', by: 'cli', localConfig })
console.log(renderSessionSwitch(states))
