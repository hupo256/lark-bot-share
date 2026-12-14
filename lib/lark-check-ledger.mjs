/**
 * 终检各道检查的账（aven 11-27）：每次终检每道检查记一行——跑了、过没过、拦没拦。
 * 用来回答三件事（体检里出一张表，lib/lark-doctor）：这道检查跑过几次、拦过几次、拦错过几次。
 *
 * 「拦错」怎么判，两种：
 *   · 结构：同一份改动（diffHash 相同）先被这道检查拦下，后来同一道检查在这份改动上又过了——改动一个字没变，结论却变了，
 *     说明当时拦的不是改动的问题（检查自己不稳、检查的 bug 修了、环境好了）。拦下一般就结束这单、临时 worktree 也收了，这种很少碰得上；
 *   · 判定：被拦的那次和只记的一样进「没判」的单子，谁处理谁记（--verdict），判成 stale / env 的就是拦错（11-29 复查 P3）。
 * 有拦错的检查，从拦错那次（判定的拦错从判定那刻）起 DEMOTE_DAYS 天内自动只记不拦；运行时现在不许拦的检查 = demotedChecks()。
 * 12-09 D4 起能拦的只剩提交前提和当面定过的几道（lib/lark-check-policy），不再从账上攒够次数自动升成拦：账只用来降级和给人看。
 *
 * 一行：{ at, taskId, epoch, id, status, enforce, blocked, diffHash, run?, rules?, reason?, evidence? }（rules：分规则的检查这次命中了哪几条，code-rules 记规则 id、规范闸 quality-* 记违规种类）。只追加；读坏的行跳过。
 * 没过 / 没跑成的行带 reason（一句，截短）和 evidence（能找到全文的地方：审计 json、用例产物目录、日志），判的人不用翻审计猜（12-06 周检：6 条没判的、2 条完全没证据）。
 * 这两个字段只由 failureFieldsOf 拼，各记账处只给原文和路径。
 *
 * 「一次」按什么算：这道检查要是拦，拦下的是什么，就按什么算一次。终检的检查一行就是一次（拦的是一张单的一次提交）；
 * 一次要记好几行的检查（构建期间跑历史用例：一次发版跑好几个用例）每行带同一个 run（合并提交），同一个 run 算一次，里面有一行没过这次就算没过。
 *
 * 只记不拦的检查没拦过，上面的「拦错」量不出来。它没过的那几次是不是真问题靠判定行（appendVerdict，一行 { at, id, diffHash, verdict, note }，
 * verdict：real 真问题（改了业务代码才过）/ stale 用例或检查过期 / env 环境、数据）：谁处理这条红谁记，同一条后记的顶掉先记的。
 * 汇总里一次没过的算哪种：里面有一条真问题 = 真问题；没有真问题、还有没判的 = 没判；全判了都不是真问题 = 要是拦就拦错了。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { DEMOTE_DAYS, enforceOf } from './lark-check-policy.mjs'
import { larkCheckLedgerPath } from './lark-paths.mjs'

const DAY_MS = 24 * 3_600_000
// 单测进程里（node --test 设 NODE_TEST_CONTEXT）没给路径就不读不写：测试不碰真实的账。
const defaultPath = () => (process.env.NODE_TEST_CONTEXT ? null : larkCheckLedgerPath)
const RECORDED = new Set(['passed', 'failed', 'not-run'])
const REASON_LIMIT = 160

/**
 * 没过 / 没跑成那行带上的 { reason?, evidence? }：reason 取原文第一行非空的、截 REASON_LIMIT 字；evidence 是能找到全文的路径。
 * 过了的行什么都不带。只在这里截、拼（各记账处给原文：回执的 reason / stderr / stdout、用例红在哪一步、构建报错）。纯函数。
 */
export const failureFieldsOf = ({ status, reason = '', evidence = null }) => {
  if (status !== 'failed' && status !== 'not-run') return {}
  const line = String(reason || '').split('\n').map((part) => part.trim()).find(Boolean)?.slice(0, REASON_LIMIT) || ''
  return { ...(line ? { reason: line } : {}), ...(evidence ? { evidence: String(evidence) } : {}) }
}

/** 一份终检回执 → 账上的几行。纯函数；审计里的回执（补记历史）也用它。evidence：这份回执全文在哪（worker 给审计 json 的路径）。 */
export const ledgerRowsOf = ({ taskId, epoch = 0, receipt, at = null, evidence = null }) => (receipt?.checks || [])
  .filter((check) => check?.id && RECORDED.has(check.status))
  .map((check) => ({
    at: at || receipt.generatedAt || check.completedAt || new Date().toISOString(),
    taskId: taskId || null,
    epoch,
    id: check.id,
    status: check.status,
    enforce: check.enforce || 'block',
    blocked: !check.ok && (check.enforce || 'block') === 'block',
    diffHash: receipt.fingerprint?.diffHash || null,
    // 一道检查里分好多条规则的（code-rules 的规则 id、quality-color / quality-note 的违规种类）记下命中的，留给人按规则翻账
    ...(Array.isArray(check.rules) && check.rules.length ? { rules: check.rules } : {}),
    ...failureFieldsOf({ status: check.status, reason: check.reason || check.stderr || check.stdout, evidence }),
  }))

export const appendLedgerRows = (rows, { path = defaultPath() } = {}) => {
  if (!rows.length || !path) return 0
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`)
  return rows.length
}

/** worker 终检跑完记一笔。evidence：这次的审计 json（回执全文在里面）。记不上只告警，不影响任务。 */
export const recordCheckRuns = ({ task, receipt, evidence = null, path = defaultPath() }) => {
  try {
    return appendLedgerRows(ledgerRowsOf({ taskId: task?.id, epoch: task?.epoch || 0, receipt, evidence }), { path })
  } catch (error) {
    console.warn(`[lark-worker] 检查账没记上（不影响任务）：${String(error?.message || error).slice(0, 120)}`)
    return 0
  }
}

export const readLedger = ({ path = defaultPath() } = {}) => {
  if (!path || !existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
}

const NOT_REAL = new Set(['stale', 'env'])

/**
 * 拦错：[{ row, at }]。row 是被拦下（blocked）的那行，at 是认定拦错的时刻：
 * 之后同一道检查在同一份改动上过了（at = 被拦那次），或者那次被判成 stale / env（at = 判定时刻，晚判的从判定起降级）。纯函数。
 */
export const wrongBlocksOf = (rows = []) => {
  const verdicts = verdictsOf(rows)
  return rows.filter((row) => row.blocked && row.diffHash && !row.verdict).flatMap((row) => {
    const passedLater = rows.some((later) => !later.verdict && later.id === row.id && later.diffHash === row.diffHash && later.status === 'passed' && Date.parse(later.at) > Date.parse(row.at))
    if (passedLater) return [{ row, at: row.at }]
    const verdict = verdicts[`${row.id}|${row.diffHash}`]
    return verdict && NOT_REAL.has(verdict.verdict) ? [{ row, at: String(verdict.at) > String(row.at) ? verdict.at : row.at }] : []
  })
}

/** 拦错的那几行（见 wrongBlocksOf）。纯函数。 */
export const falseBlocksOf = (rows = []) => wrongBlocksOf(rows).map((item) => item.row)

/** 近期有拦错、该自动降成只记不拦的检查 id。纯函数。 */
export const demotedChecksOf = (rows = [], { now = Date.now(), days = DEMOTE_DAYS } = {}) =>
  [...new Set(wrongBlocksOf(rows).filter((item) => now - Date.parse(item.at) <= days * DAY_MS).map((item) => item.row.id))]

/**
 * worker / 发版用：现在不许拦的检查 id（交给 lib/lark-check-policy enforceOf 的 demoted）= 近期拦错降级的。
 * 单测进程里没给路径（不碰真实的账）返回 []。账读不到按没有降级：能拦的只剩当面定过的几道，拿不出拦错的凭据就照定的拦。
 */
export const demotedChecks = ({ path = defaultPath(), now = Date.now() } = {}) => {
  if (!path) return []
  try {
    return demotedChecksOf(readLedger({ path }), { now })
  } catch {
    return []
  }
}

/**
 * 汇总时算数的行。同一道检查、同一个任务代次、同一份改动记了多次（补跑、打断后接着跑：11-27 PR-02679 发 dev 补跑一条，3 个用例记成了 6 行）：
 * 连着同一个结论只算一次；这份改动上跑出过结果的，没跑成的那几次不算。结论变了的（先红后绿）各算各的——那是检查不稳的信号，不能抹掉。
 * 没有 diffHash 的认不出是不是同一份改动，原样算。纯函数。
 */
export const countedRowsOf = (all = []) => {
  const rows = all.filter((row) => !row.verdict)
  const groups = new Map()
  for (const row of rows) {
    if (!row.diffHash) continue
    const key = [row.id, row.taskId, row.epoch, row.diffHash].join('|')
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  const dropped = new Set()
  for (const list of groups.values()) {
    if (list.length < 2) continue
    const settled = list.some((row) => row.status !== 'not-run')
    let last = null
    for (const row of [...list].sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
      if ((settled && row.status === 'not-run') || row.status === last) dropped.add(row)
      else last = row.status
    }
  }
  return rows.filter((row) => !dropped.has(row))
}

export const VERDICTS = Object.freeze({ real: '真问题', stale: '用例 / 检查过期', env: '环境 / 数据' })

/** 判定：{ 'id|diffHash': 判定行 }，同一条后记的顶掉先记的。纯函数。 */
export const verdictsOf = (rows = []) => {
  const out = {}
  for (const row of rows) if (row.verdict && row.diffHash && (!out[`${row.id}|${row.diffHash}`] || String(row.at) >= String(out[`${row.id}|${row.diffHash}`].at))) out[`${row.id}|${row.diffHash}`] = row
  return out
}

/** 还没判的没过行（近 days 天）：给脚本列出来、给 appendVerdict 核对用。纯函数。 */
export const unjudgedOf = (rows = [], { now = Date.now(), days = 30 } = {}) => {
  const verdicts = verdictsOf(rows)
  const seen = new Set()
  return countedRowsOf(rows).filter((row) => {
    const key = `${row.id}|${row.diffHash}`
    if (row.status !== 'failed' || !row.diffHash || verdicts[key] || seen.has(key) || now - Date.parse(row.at) > days * DAY_MS) return false
    seen.add(key)
    return true
  })
}

/**
 * 给一条没过的记判定。diffHash 可以只给前缀（历史用例是「用例名@合并提交」，提交给前 8 位就行），必须正好对上一条没过的行。
 * 返回 { ok, row? , error? }。
 */
export const appendVerdict = ({ id, diffHash, verdict, note = '', path = defaultPath(), now = Date.now() }) => {
  if (!VERDICTS[verdict]) return { ok: false, error: `判定只能是 ${Object.keys(VERDICTS).join(' / ')}` }
  const hits = [...new Set(readLedger({ path }).filter((row) => !row.verdict && row.id === id && row.status === 'failed' && String(row.diffHash || '').startsWith(diffHash)).map((row) => row.diffHash))]
  if (hits.length !== 1) return { ok: false, error: hits.length ? `对上了 ${hits.length} 条，写全一点：${hits.slice(0, 4).join('、')}` : `账上没有 ${id} 在 ${diffHash} 上没过的记录` }
  const row = { at: new Date(now).toISOString(), id, diffHash: hits[0], verdict, note: String(note || '').slice(0, 300) }
  appendLedgerRows([row], { path })
  return { ok: true, row }
}

// 一次 = 带 run 的同 id 同 run 的几行，或不带 run 的一行
const unitsOf = (rows) => {
  const out = []
  const byRun = new Map()
  for (const row of rows) {
    const key = row.run ? `${row.id}|${row.run}` : null
    let unit = key ? byRun.get(key) : null
    if (!unit) {
      unit = { id: row.id, at: row.at, rows: [] }
      if (key) byRun.set(key, unit)
      out.push(unit)
    }
    unit.rows.push(row)
    if (String(row.at) > String(unit.at)) unit.at = row.at
  }
  return out
}

/**
 * 按检查汇总：[{ id, runs, notRun, failed, blocked, falseBlocks, lastFalseAt, real, notReal, unjudged }]，跑得多的在前。
 * 按「次」算（见文件头）；重复记的行按 countedRowsOf 只算一次；一行结果都没出的那次（全是 not-run：构建不过、环境挂了）记 notRun、不算跑过一次；
 * real / notReal / unjudged 是没过的那几次按判定分的三种。纯函数。
 */
export const summarizeLedger = (rows = [], { now = Date.now(), days = 30 } = {}) => {
  const recent = unitsOf(countedRowsOf(rows)).filter((unit) => now - Date.parse(unit.at) <= days * DAY_MS)
  const wrong = new Set(falseBlocksOf(rows))
  const verdicts = verdictsOf(rows)
  const byId = new Map()
  for (const unit of recent) {
    const item = byId.get(unit.id) || { id: unit.id, runs: 0, notRun: 0, failed: 0, blocked: 0, falseBlocks: 0, lastFalseAt: null, real: 0, notReal: 0, unjudged: 0 }
    byId.set(unit.id, item)
    if (unit.rows.every((row) => row.status === 'not-run')) {
      item.notRun += 1
      continue
    }
    item.runs += 1
    const reds = unit.rows.filter((row) => row.status === 'failed')
    if (reds.length) {
      item.failed += 1
      const judged = reds.map((row) => verdicts[`${row.id}|${row.diffHash}`]?.verdict || null)
      if (judged.includes('real')) item.real += 1
      else if (judged.includes(null)) item.unjudged += 1
      else item.notReal += 1
    }
    if (unit.rows.some((row) => row.blocked)) item.blocked += 1
    const falseAt = unit.rows.filter((row) => wrong.has(row)).map((row) => row.at).sort().pop()
    if (falseAt) {
      item.falseBlocks += 1
      if (!item.lastFalseAt || falseAt > item.lastFalseAt) item.lastFalseAt = falseAt
    }
  }
  return [...byId.values()].sort((a, b) => b.runs - a.runs)
}

/**
 * 体检里那一行（lib/lark-doctor）：近 30 天每道没过过的检查跑了几次、没过几次、拦了几次、拦错几次。
 * 有检查因为拦错被自动降级时出 warn（要人看一眼是检查的毛病还是该修）；账是空的不出。纯函数。
 */
export const checkLedgerCheck = ({ rows = [], now = Date.now() } = {}) => {
  const summary = summarizeLedger(rows, { now })
  if (!summary.length) return null
  const demoted = demotedChecksOf(rows, { now })
  const judged = (item) => `；没过的里真问题 ${item.real} / 不是 ${item.notReal} / 没判 ${item.unjudged}`
  const mode = { fix: '交回去改、还红照常提交', note: '只记不拦' }
  const line = (item) => {
    const enforce = enforceOf(item.id, { demoted })
    const tail = demoted.includes(item.id) ? '（已自动降成只记）' : mode[enforce] ? `（${mode[enforce]}${judged(item)}）` : ''
    return `${item.id} 跑 ${item.runs} / 没过 ${item.failed} / 拦 ${item.blocked} / 拦错 ${item.falseBlocks}${tail}`
  }
  const shown = summary.filter((item) => item.failed > 0)
  const text = `终检各道检查（近 30 天，共 ${summary.reduce((sum, item) => sum + item.runs, 0)} 次）：${shown.length ? shown.map(line).join('；') : '没有没过的'}`
  return demoted.length
    ? { id: 'check-ledger', level: 'warn', text, action: `${demoted.join('、')} 把没问题的改动拦下过（同一份改动后来又过了），${DEMOTE_DAYS} 天内只记不拦；看一眼是检查不稳还是该修：runtime/lark-check-ledger.jsonl` }
    : { id: 'check-ledger', level: 'info', text, action: '' }
}
