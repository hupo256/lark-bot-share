/**
 * 部署复测碰上环境接口报错（5xx / 打不开 / 超时）时回群 @ 后端——纯函数部分（aven 11-30 PR-02679：test 复测私信只说「关键接口 5xx，没复测」，
 * 该直接在项目群说「web 端已经发到 test 了，但接口报错」并 @ 后端；后端说好了再去 test 验）。发和等在 lib/lark-env-down-post.mjs。
 *
 *   · 什么时候发：只看结构——部署复测单（task.deployRetest）、结论里带 envDown（lib/lark-archive-retest envDownAiResult：部署核对没叫停、
 *     开跑前 / 跑的时候环境接口不通）。部署核对没过、真红的用例都不发（那两种不带 envDown）。
 *   · 后端修好之后：他在这条的话题里回，入口照常交分类器（锚到这张复测单），判成接着复测就重开这单再跑一遍（不加词表，不变式 1）；
 *     再跑环境通了 → 话题里回「上面的问题已解决[赞]」（lark-outbound.md「通用硬规则」：别人帮我们修好了才点赞）；还是不通 → 同一个话题里再说一句。
 *   · 晚上 / 周末不往群里发、不 @ 人（aven 的常设偏好：下班后发版照发，结论只私信他）：只私信他一句没发。没有排程补发。
 *
 * 话怎么写：首行 @ 后端 + 一句人话 + [双手合十]（出口 leadPostContent 把首行转成原生 at / text / emotion 段），下面几行列哪些接口、几点查的，
 * 末行「好了说一声，我再去 <环境> 验」。不写提交号 / 版本号 / 文件名（lark-outbound.md「回人是回话」）。每句按 envDown 的事实拼，不同情形说法不同。
 */

import { isParked } from './lark-task-status.mjs'
import { WORK_END_MIN, WORK_HOURS, WORK_START_MIN, workClockOf } from './lark-work-hours.mjs'

// 结论里的 envDown（worker → 网关）：{ env, at, status, paths, stage, why }。不像样返回 null。
export const normalizeEnvDown = (raw) => {
  if (!raw || typeof raw !== 'object' || typeof raw.env !== 'string' || !raw.env.trim()) return null
  const str = (value, max = 120) => (value == null || value === '' ? null : String(value).slice(0, max))
  return {
    env: raw.env.trim().slice(0, 20),
    at: str(raw.at, 20),
    status: str(raw.status),
    paths: (Array.isArray(raw.paths) ? raw.paths : []).map((path) => String(path).slice(0, 120)).filter(Boolean).slice(0, 5),
    stage: str(raw.stage, 20),
    why: str(raw.why, 160),
  }
}

// 下班时段：工作日 19:30 之后到次日 09:30 之前、周六周日全天（时间点、时区只在 lib/lark-work-hours，aven 12-07 统一）。
export const QUIET_HOURS = Object.freeze({ endMin: WORK_END_MIN, startMin: WORK_START_MIN })
export const isQuietHour = (now = Date.now(), { endMin = QUIET_HOURS.endMin, startMin = QUIET_HOURS.startMin } = {}) => {
  const { day, min } = workClockOf(now)
  return !WORK_HOURS.days.includes(day) || min >= endMin || min < startMin
}

const codesOf = (envDown) => [...new Set((envDown?.paths || []).map((path) => /(\d{3})\s*$/.exec(path)?.[1]).filter(Boolean))]
const STAGE_WORD = { probe: '开跑前探的', recheck: '跑完再探的', run: '跑用例的时候碰上的' }

/** 环境怎么不行的那半句（「test 接口这会儿报 503」）。 */
export const envDownProblemOf = (envDown) => {
  const env = envDown.env
  const codes = codesOf(envDown)
  if (codes.length) return `${env} 接口这会儿报 ${codes.join(' / ')}`
  if (envDown.why) return `${env} 接口这会儿出错（${envDown.why}）`
  const status = String(envDown.status ?? '').trim()
  if (/^\d{3}$/.test(status)) return `${env} 站点这会儿打不开（${status}）`
  const sub = /^(\S+)\s+(\d{3})$/.exec(status)
  if (sub) return `${env} 的 ${sub[1]} 这会儿报 ${sub[2]}`
  return `${env} 站点这会儿连不上`
}

// 下面几行：哪些接口回了什么、几点查的。
const detailLines = (envDown) => {
  const apis = (envDown.paths || []).map((path) => {
    const hit = /^(.*\S)\s+(\d{3})$/.exec(path)
    return hit ? `- \`${hit[1]}\` 回 ${hit[2]}` : `- ${path}`
  })
  const when = [envDown.at, STAGE_WORD[envDown.stage] || null].filter(Boolean).join(' ')
  return [...apis, ...(when ? [`- ${when}`] : [])]
}

// 卡在哪一步（ctx.stage）：pre_ship 发版前本地连环境自测（需求的发版闸 lib/lark-wave、bug 的自测闸 lib/lark-bug-selftest-gate）；post_deploy 部署后核对 / 补验（lib/lark-archive-retest）。
export const ENV_DOWN_STAGES = Object.freeze(['pre_ship', 'post_deploy'])

/**
 * 群里那条。again = 同需求同环境之前已经在这个话题里说过、后端说好了再跑还是不通。@ 不写在正文里（出口按 mentions 补在行首）。
 * subject：bug 编号（bug 单）；held：发版前卡住的那句「先没合进去 / 先没发」。
 */
export const envDownAskText = ({ envDown, again = false, stage = 'post_deploy', subject = null, held = null }) => {
  const problem = envDownProblemOf(envDown)
  const effect = codesOf(envDown).length ? '，页面加载不出来' : envDown.why ? '，复测跑不了' : ''
  const head = again
    ? `刚又去 ${envDown.env} 看了下，${problem.replace(new RegExp(`^${envDown.env} (的 )?`), '').replace('这会儿', '还是')}，再帮忙看下[双手合十]`
    : stage === 'pre_ship'
      ? `${subject ? `${subject} ` : ''}改好了，本地连 ${envDown.env} 自测时${problem.replace(`${envDown.env} `, '').replace('这会儿', '')}，没法验${held ? `、${held}` : ''}，帮忙看下[双手合十]`
      : `web 端已经发到 ${envDown.env} 了，但 ${problem}${effect}，帮忙看下[双手合十]`
  return [head, ...detailLines(envDown), `好了说一声，我再去 ${envDown.env} 验`].join('\n')
}
export const ENV_DOWN_RESOLVED_TEXT = '上面的问题已解决[赞]'

// 在等后端的那件事（登记在等谁时的 item；催办 4 小时那句「还等你回：<它>」就用它，所以是对他说的口吻）。
export const envDownWaitItem = (envDown) => `${envDownProblemOf(envDown)}，修好了回一声，我再去 ${envDown.env} 验`

/** 私信负责人那句（群里没发的几种）。names：要 @ 的后端名字。 */
export const envDownNoteText = ({ envDown, project, reason, names = [], subject = null }) => {
  const problem = envDownProblemOf(envDown)
  const who = names.length ? names.join('、') : '后端'
  const lead = `${[project, subject].filter(Boolean).join(' ')} ${envDown.env} 环境接口报错：${problem}`.trim()
  if (reason === 'quiet') return `${lead}。已经下班了，没往群里 @ ${who}。`
  if (reason === 'no_chat') return `${lead}。没找到 ${project} 的项目群，没往群里 @ ${who}。`
  if (reason === 'no_project') return `${lead}。这单没有需求号，找不到群和后端，没往群里发。`
  if (reason === 'no_backend') return `${lead}。不知道 ${project} 的后端是谁，没往群里发。`
  return `${lead}。没往群里发（${reason}）。`
}

// 会话登记那种在等单的 kind（lib/lark-session-wait BOT_WAIT_KINDS）
export const ENV_DOWN_WAIT_KIND = 'env_down'
const isEnvDownWait = (task, project, env) => task?.source === 'session-wait' && task.sessionWait?.kind === ENV_DOWN_WAIT_KIND && task.project === project && task.sessionWait?.env === env
// 同需求同环境还挂着的「等后端修环境」。
export const openEnvDownWaitOf = ({ tasks = [], project, env }) => tasks.find((task) => isEnvDownWait(task, project, env) && isParked(task.status)) || null
// 同需求同环境最近一条（不论挂没挂着，一天内）：后端说好了再跑还是不通，回在它的话题里（again）。
export const AGAIN_WINDOW_MS = 24 * 3600_000
export const lastEnvDownWaitOf = ({ tasks = [], project, env, now = Date.now() }) => tasks
  .filter((task) => isEnvDownWait(task, project, env) && !task.envDownResolvedAt && now - (Date.parse(task.createdAt || '') || 0) < AGAIN_WINDOW_MS)
  .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] || null

/**
 * 这一次要不要往群里说、说什么（纯函数）。ctx = { project, env, envDown, ... }（三处调用方各自拼，lib/lark-env-down-post raiseEnvDown）。
 * 返回 { kind, reason, again }：
 *   skip  同需求同环境已经有一条在等后端（openWait）：不重复发，这一步挂到那条上，后端说好了一起重跑
 *   note  群里不发、私信负责人一句（no_project / no_backend / no_chat / quiet）
 *   post  发；again = 之前那条（lastWait）答过了、这次再跑还是不通：回在它的话题里
 * backends：这个需求登记的后端（lib/lark-people holdersOf）；chatId：发到哪个群（lib/lark-outbound-routes envDownAskChatOf）；quiet：下班时段。
 */
export const planEnvDownAsk = ({ ctx, openWait = null, lastWait = null, backends = [], chatId = null, quiet = false }) => {
  const envDown = normalizeEnvDown(ctx?.envDown)
  if (!envDown) return { kind: 'none', reason: '环境没挂' }
  if (openWait) return { kind: 'skip', reason: `同需求 ${envDown.env} 已经有一条在等后端（${openWait.id}）`, envDown }
  if (!ctx.project) return { kind: 'note', reason: 'no_project', envDown }
  if (!backends.length) return { kind: 'note', reason: 'no_backend', envDown }
  const again = Boolean(lastWait?.messageId && lastWait.chatId)
  if (!chatId && !again) return { kind: 'note', reason: 'no_chat', envDown }
  if (quiet) return { kind: 'note', reason: 'quiet', envDown }
  return { kind: 'post', reason: null, envDown, again }
}

// 这张单之前因为环境挂了在群里说过（task.envDownPost），这一轮跑通了：在那条话题里说已解决（每条在等单只说一次）。纯函数。
export const resolvedDueOf = ({ task, outcome, status, wait = null }) => Boolean(task?.envDownPost?.waitId) && !normalizeEnvDown(outcome?.envDown)
  && !isParked(status) && status !== 'failed' && Boolean(wait?.messageId) && !wait.envDownResolvedAt
