/**
 * 「新方法」（一段会话做到底）一键切换（aven 12-10）。开关本身和读法在 lib/lark-principal-session-mode，这里管怎么切、切完怎么说。
 *   私信 bot 整句：「新方法 开 / 关」三个场景一起切；前面带「私信」「群里」「分身」只切那一个（「分身新方法 关」）；「新方法」看现在开着哪些。
 *   命令行：scripts/lark-session-switch.mjs。两个入口写同一个文件，下一条消息就按新的走，不用重启；在跑的那条照原来的走完。
 */

import { writeJsonAtomic } from './lark-fs.mjs'
import { larkSessionSwitchPath } from './lark-paths.mjs'
import { SESSION_SCOPES, readSessionSwitch, sessionScopeOn } from './lark-principal-session-mode.mjs'

export const SCOPE_NAMES = Object.freeze({ dm: '你私信我', group: '群里 @bot / 回复 bot', twin: '分身代接（群里 @你、私聊你）' })
const WORDS = Object.freeze({ 私信: 'dm', 群里: 'group', 分身: 'twin' })
const COMMAND_RE = /^(私信|群里|分身)?\s*新方法\s*(开|关|打开|关掉|开启|关闭)?\s*[。.!！]?$/

/** 整句固定命令 → { scopes, on }；on=null 是只看状态。不是这句返回 null。 */
export const parseSessionSwitch = (text) => {
  const hit = String(text || '').trim().match(COMMAND_RE)
  if (!hit) return null
  return { scopes: hit[1] ? [WORDS[hit[1]]] : [...SESSION_SCOPES], on: hit[2] ? /开/.test(hit[2]) : null }
}

export const sessionSwitchStates = ({ localConfig = {}, state = readSessionSwitch() } = {}) => Object.fromEntries(SESSION_SCOPES.map((scope) => [scope, sessionScopeOn({ scope, localConfig, state })]))

/** 切。返回切完三个场景各自的状态。 */
export const setSessionSwitch = ({ scopes, on, by = 'aven', localConfig = {}, path = larkSessionSwitchPath, now = Date.now() }) => {
  const next = { ...readSessionSwitch({ path }), ...Object.fromEntries(scopes.map((scope) => [scope, on === true])), at: new Date(now).toISOString(), by }
  writeJsonAtomic(path, next)
  return sessionSwitchStates({ localConfig, state: next })
}

export const renderSessionSwitch = (states) => SESSION_SCOPES.map((scope) => `${states[scope] ? '新方法' : '老方法'}：${SCOPE_NAMES[scope]}`).join('\n')

/** 私信里的这句命令（调用方已核是 aven 本人的私信）。是就切好、回一句，返回 true。 */
export const maybeHandleSessionSwitch = async ({ msg, config = {}, say, path = larkSessionSwitchPath }) => {
  const command = parseSessionSwitch(msg?.text)
  if (!command) return false
  const states = command.on === null ? sessionSwitchStates({ localConfig: config, state: readSessionSwitch({ path }) }) : setSessionSwitch({ ...command, localConfig: config, path })
  await say(`${command.on === null ? '现在' : '切好了，下一条起'}：\n${renderSessionSwitch(states)}`, 'session-switch')
  console.log(`[lark-gateway] 新方法开关：${JSON.stringify(states)}`)
  return true
}
