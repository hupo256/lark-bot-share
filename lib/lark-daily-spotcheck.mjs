/**
 * 日报「抽查」节（aven 11-26：改了分诊 / 档案规则要靠真单子核，交给日报，不在会话里定时查）。
 * 列出那天 bot 替负责人下的、最值得扫一眼的判断，负责人看一眼就知道规则有没有走样：
 *   · 待确认文档：bug 判成要人定（needs_info），发到群里问的那份（发件簿 bug_confirm_file）——看是不是说人话、该不该问产品；
 *   · 验退单：QA 打回后 bot 重查的结论（lib/lark-bug-remark isQaReturnTask）——看补料带没带、定过的事有没有重问；
 *   · 档案推翻：「定过的事」新记的推翻（decisions.jsonl 带 supersedes）——看推翻的对不对。
 * 只按结构挑（发件簿阶段、任务类型、字段），不解读人话。三样都没有就不出这节。只进私发负责人那份。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { BUG_CONFIRM_PHASES } from './lark-bug-confirm-doc.mjs'
import { isQaReturnTask } from './lark-bug-remark.mjs'
import { readBugMetaFromText } from './lark-bugtable-parse.mjs'
import { localDateKey } from './lark-daily-schedule.mjs'
import { firstClause } from './lark-human-text.mjs'
import { localHHMM, outboxDir } from './lark-outbox.mjs'
import { prdCacheRoot } from './lark-paths.mjs'
import { isConcluded, isParked } from './lark-task-status.mjs'

const MAX_ITEMS = 6
// QA 打回那单今天停下了：出了结论、挂起等人、没做成或被结掉（在飞 / 收尾中的不算）。
const stoppedToday = (status) => isConcluded(status) || isParked(status) || status === 'failed' || status === 'superseded'

const onDate = (at, date) => Number.isFinite(Date.parse(at || '')) && localDateKey(Date.parse(at)) === date
const bugLabel = (task) => {
  const no = readBugMetaFromText(task?.text || '').bugNo || task?.recordId || task?.id
  return task?.project ? `${no}（${task.project}）` : no
}
const shortSha = (source = []) => (Array.isArray(source) ? source : [source]).map((s) => /^commit:(\w{7})/.exec(String(s))?.[1]).find(Boolean)

// 纯函数：tasks = 任务库，outbox = 发件簿条目，decisions = [{ project, ...档案一行 }]。
export const summarizeSpotcheck = ({ tasks = [], outbox = [], decisions = [], date }) => {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const docs = outbox
    .filter((entry) => entry.phase === BUG_CONFIRM_PHASES.file && !entry.gated && onDate(entry.at, date))
    .map((entry) => {
      const task = byId.get(entry.taskId)
      const asks = Array.isArray(task?.outcome?.blockers) ? task.outcome.blockers.length : 0
      // 任务文件清掉了（任务库只留近期）就报发出去的文件名（我们自己起的：待确认-<需求>-<bug>-<日期>.md）
      const label = task ? bugLabel(task) : String(entry.text || entry.taskId).replace(/^\[文件\]\s*/, '')
      const ask = [task?.outcome?.owner && `问 ${task.outcome.owner}`, asks && `${asks} 条`].filter(Boolean).join(' ')
      return `${label}${ask ? `，${ask}` : ''}（${localHHMM(entry.at)}）`
    })
  const returns = tasks
    .filter((task) => isQaReturnTask(task) && stoppedToday(task.status) && onDate(task.updatedAt, date))
    .map((task) => `${bugLabel(task)}：${firstClause(task.outcome?.summary) || '没有结论'}（${localHHMM(task.updatedAt)}）`)
  const overturned = decisions
    .filter((item) => item.supersedes && onDate(item.at, date))
    .map((item) => `${item.project} ${item.key} 推翻 ${item.supersedes}${shortSha(item.source) ? `（提交 ${shortSha(item.source)}）` : ''}：${firstClause(item.text)}`)
  return { docs, returns, overturned }
}

export const renderSpotcheck = ({ docs = [], returns = [], overturned = [] }) => {
  if (!docs.length && !returns.length && !overturned.length) return []
  const block = (label, items) => (items.length ? [`- ${label} ${items.length}：`, ...items.slice(0, MAX_ITEMS).map((item) => `  · ${item}`), ...(items.length > MAX_ITEMS ? [`  · 还有 ${items.length - MAX_ITEMS} 条`] : [])] : [])
  return ['抽查（今天替你下的判断，扫一眼对不对）：', ...block('待确认文档', docs), ...block('验退重查', returns), ...block('档案推翻旧拍板', overturned)]
}

const readJsonl = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)] } catch { return [] } })

// 读那天要用的三份数据：发件簿全部会话、各需求档案的 decisions.jsonl。任务库由日报传进来（同一份）。
export const collectSpotcheckFacts = ({ outboxRoot = outboxDir, cacheRoot = prdCacheRoot } = {}) => {
  const outbox = existsSync(outboxRoot) ? readdirSync(outboxRoot).filter((name) => name.endsWith('.jsonl')).flatMap((name) => readJsonl(join(outboxRoot, name))) : []
  const decisions = existsSync(cacheRoot)
    ? readdirSync(cacheRoot).flatMap((project) => {
      const path = join(cacheRoot, project, 'archive', 'decisions.jsonl')
      return existsSync(path) ? readJsonl(path).map((item) => ({ project, ...item })) : []
    })
    : []
  return { outbox, decisions }
}

// 日报里那一节：读不到不挡日报，只说一句；单测进程默认不读真实档案（deps 注入）。
export const spotcheckSection = ({ date, tasks, collect = collectSpotcheckFacts }) => {
  if (process.env.NODE_TEST_CONTEXT && collect === collectSpotcheckFacts) return null
  try {
    return renderSpotcheck(summarizeSpotcheck({ tasks, date, ...collect() }))
  } catch (error) {
    return [`抽查这次没算出来：${String(error?.message || error).split('\n')[0].slice(0, 120)}`]
  }
}
