/**
 * 「一段会话做到底」的开关和「这条接不接」（docs/plan/plan-principal-session-2026-12-10.md）。网关 / worker 都能引
 *（会话本体起子进程、带判断规则，是 worker 专属，不能进网关闭包，__tests__/lark-gateway-purity.test.mjs）。
 *
 * 三个场景各一个开关（aven 12-10「做成能一键切换过去方式，有什么问题也可以一键切回来」）：
 *   dm     aven 私信 bot（lib/lark-principal-session）
 *   group  群里 @bot / 回复 bot、同事私信 bot（lib/lark-group-session）
 *   twin   分身替他接的：群里 @aven、别人私聊他（同上；判成不用回 / 贴表情 / 一句就答完的在判断那一步就了结，到不了这里）
 * 开关存在 runtime/lark-session-switch.json，每条消息现读：切换不用重启，下一条就按新的走；没切过的看运行配置 principalSession。
 * 切的入口：私信「新方法 开 / 关」（lib/lark-session-switch）、命令行 scripts/lark-session-switch.mjs。
 */

import { readFileSync } from 'node:fs'

import { larkSessionSwitchPath } from './lark-paths.mjs'

export const PRINCIPAL_SESSION_LEGACY = 'legacy'

export const SESSION_SCOPES = Object.freeze(['dm', 'group', 'twin'])

/** 切过的开关 { dm?, group?, twin?, at, by }；没切过 / 读不到返回 {}（单测进程不读本机那份）。 */
export const readSessionSwitch = ({ path = larkSessionSwitchPath } = {}) => {
  if (process.env.NODE_TEST_CONTEXT && path === larkSessionSwitchPath) return {}
  try {
    return JSON.parse(readFileSync(path, 'utf8')) || {}
  } catch {
    return {}
  }
}

/** 这个场景开没开：切过的为准，没切过看运行配置（principalSession.enabled 管 dm，principalSession.group / twin 管另外两个；缺省都关）。 */
export const sessionScopeOn = ({ scope, localConfig, state = readSessionSwitch() }) => (typeof state[scope] === 'boolean'
  ? state[scope]
  : localConfig?.principalSession?.[scope === 'dm' ? 'enabled' : scope] === true)

export const principalSessionEnabled = (localConfig) => sessionScopeOn({ scope: 'dm', localConfig })

/**
 * 这张待分类的单由不由会话接。只看结构，不看他说了什么：
 *   · 开关开着、claude 执行；
 *   · aven 本人私信 bot（p2p、fromPrincipal），不是替他接的别人的私聊（onBehalf）；
 *   · 还没分类（intake.required）、没有被会话退回过（intake.principalSession = 'legacy'，接线时记，免得在两条路之间来回）；
 *   · 不是运维 / 显式前缀的固定命令单（commandType），不是在回一个登记过的问（askId，读成 waitReply 的账在前台那条路上）；
 *   · 不是「对某条群消息的指示」（privateOrigin）：那种单的会话、发令人、回复目标都是群里那条的，按它落地会从他账号回进群。
 */
export const takesPrincipalSession = ({ task, localConfig } = {}) => Boolean(
  principalSessionEnabled(localConfig)
  && task
  && task.chatType === 'p2p'
  && task.fromPrincipal === true
  && !task.onBehalf
  && !task.privateOrigin
  && !task.commandType
  && !task.askId
  && !task.correctionOf
  && (!task.aiExecutor || task.aiExecutor === 'claude')
  && task.intake?.required === true
  && task.intake.principalSession !== PRINCIPAL_SESSION_LEGACY,
)

/** 这张单属于群里那两个场景的哪个；aven 自己的私信（dm 和「对某条群消息的指示」）返回 null。只看结构。 */
export const groupScopeOf = (task) => {
  if (!task || task.privateOrigin) return null
  if (task.onBehalf) return 'twin'
  return task.chatType === 'p2p' && task.fromPrincipal === true ? null : 'group'
}

/** 群里 / 分身的会话记在哪个聊天名下：只有同一个聊天的消息能续它（别的群、aven 的私信不会串进来）。 */
export const sessionScopeKeyOf = (task) => `chat:${task.chatId}`

/**
 * 群里 / 分身的这张待分类单由不由会话接。会话交的是和前台同一份分类结果（lib/lark-group-session），什么都表达得了，
 * 所以不用像私信那样挑单子：要分类的都接；会话没跑成的当场退回前台（它不往外发话，退回不会重复）。
 */
export const takesGroupSession = ({ task, localConfig } = {}) => {
  const scope = groupScopeOf(task)
  return Boolean(
    scope
    && task.intake?.required === true
    && (!task.aiExecutor || task.aiExecutor === 'claude')
    && sessionScopeOn({ scope, localConfig }),
  )
}

/**
 * 这条由会话接时排在哪条道上（worker 调度 lib/lark-requirement cwdLaneKeyOf）；不由会话接返回 null。一条能跑几分钟，所以不按整个聊天排：
 * aven 私信各走各的；群里 / 分身按话题——同一个话题前后两条一条一条来（后一条要看得到前一条答了什么，不然两条各答各的），别的话题不等它。
 */
export const sessionLaneOf = ({ task, localConfig } = {}) => (takesPrincipalSession({ task, localConfig }) ? task.id
  : takesGroupSession({ task, localConfig }) ? task.threadRootId || task.id : null)
