/**
 * 线上 bug 群的前端值班（aven 12-04）：「【Acme】【线上bug】沟通群」每天 10:00 由「排班管理」多维表格的自动化发「今日值班人员」卡，
 * 当天值班的人要响应群里提的问题 / bug。哪天他值前端只认排班表当天那行的前端那一列（表字段名 WEB = 卡片上的「前端值班人员」），不读卡片文字。
 * 值班窗口 = 当天 10:00 到第二天 06:00（表的时区，迪拜，固定 +04:00）；表里那天没排（列是空的）就不开、不猜。
 * 什么时候读表（aven 12-04：不轮询排班表、不搜卡）：每天 10:05 读一次，当天定死、不再读；那一行空着、那一行不是他，都当他不值班（临时换班要他说）。
 *   只有读表本身失败（网络 / 限流）才 5 分钟后再读一次，不算结论。
 * 窗口里群里人发的话由 lib/lark-duty-watch 收进分身观察账（带 duty），判断 / 草稿 / 建单走分身现成那条路。
 *
 * 配置 config.duty（运行配置，不进仓库）：
 *   { chatId, baseToken, tableId, viewId?, readMinute = 5, dateField = '值班日期', column = 'WEB', utcOffset = '+04:00', startHour = 10, endHour = 6, enabled? }
 * 没配 chatId / baseToken / tableId，或 enabled === false：整块不开。
 * 本文件：配置解析、窗口计算、从表行里认人（纯函数）+ 读表（他的身份，只读）。
 */
import { runLarkCli } from './lark-cli.mjs'

export const DUTY_DEFAULTS = Object.freeze({ dateField: '值班日期', column: 'WEB', utcOffset: '+04:00', startHour: 10, endHour: 6, readMinute: 5 })
// 读表失败后多久再试。
export const ROSTER_RETRY_MS = 5 * 60_000

const pad = (n) => String(n).padStart(2, '0')
const offsetMinutes = (utcOffset) => {
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(String(utcOffset || ''))
  if (!match) return null
  return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]))
}

// 运行配置 → 值班设置；没配齐 / 关了返回 null。
export const dutySettings = (config = {}) => {
  const raw = config?.duty
  if (!raw || raw.enabled === false || !raw.chatId || !raw.baseToken || !raw.tableId) return null
  const settings = { ...DUTY_DEFAULTS, ...raw }
  if (offsetMinutes(settings.utcOffset) === null) return null
  return settings
}

// 表时区里的「YYYY-MM-DD」和小时。
const localParts = (ms, utcOffset) => {
  const shifted = new Date(ms + offsetMinutes(utcOffset) * 60_000)
  return { day: `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`, hour: shifted.getUTCHours() }
}
const addDays = (day, n) => {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + n)
  return date.toISOString().slice(0, 10)
}

// 某个值班日的窗口：[当天 startHour:00, 第二天 endHour:00)（表时区）。
export const dutyWindowOf = ({ day, settings }) => ({
  day,
  startMs: Date.parse(`${day}T${pad(settings.startHour)}:00:00${settings.utcOffset}`),
  endMs: Date.parse(`${addDays(day, settings.endHour <= settings.startHour ? 1 : 0)}T${pad(settings.endHour)}:00:00${settings.utcOffset}`),
})

// now 落在哪个值班日的窗口里（10:00 之后算当天，第二天 06:00 之前算前一天）；落在两个窗口之间（06:00–10:00）返回 null。
export const dutyWindowAt = ({ now = Date.now(), settings }) => {
  const { day } = localParts(now, settings.utcOffset)
  for (const candidate of [day, addDays(day, -1)]) {
    const window = dutyWindowOf({ day: candidate, settings })
    if (now >= window.startMs && now < window.endMs) return window
  }
  return null
}

// now 之前最近一个已经结束的值班日（窗口结束后 withinMs 内才算，过了就不补）：值班小结用（lib/lark-duty-report）。没有返回 null。
export const lastEndedDutyDay = ({ now = Date.now(), settings, withinMs = 12 * 3_600_000 }) => {
  const { day } = localParts(now, settings.utcOffset)
  for (const candidate of [day, addDays(day, -1)]) {
    const window = dutyWindowOf({ day: candidate, settings })
    if (now >= window.endMs && now - window.endMs < withinMs) return window
  }
  return null
}

// 表格单元格里的人（user 字段：[{ id, name }]）。
const peopleIn = (cell) => (Array.isArray(cell) ? cell.filter((item) => item && typeof item === 'object' && item.id) : [])

/**
 * 从 +record-list --json 的返回里取某一天那行：{ found, onDuty, people }。
 * found=false：表里没有这一天；onDuty=false 且 people 为空：有这一天但前端那列没排。
 * 日期单元格是「2026-12-01T00:00:00.000+04:00」：取前 10 位（表时区的日期）。
 */
export const rosterDayOf = ({ data, day, principal, settings }) => {
  const fields = Array.isArray(data?.fields) ? data.fields : []
  const dateAt = fields.indexOf(settings.dateField)
  const columnAt = fields.indexOf(settings.column)
  if (dateAt < 0 || columnAt < 0) return { found: false, onDuty: false, people: [], error: `排班表里没有「${dateAt < 0 ? settings.dateField : settings.column}」这一列` }
  const row = (Array.isArray(data?.data) ? data.data : []).find((cells) => String(cells?.[dateAt] || '').slice(0, 10) === day)
  if (!row) return { found: false, onDuty: false, people: [] }
  const people = peopleIn(row[columnAt]).map((item) => ({ id: item.id, name: item.name || null }))
  return { found: true, onDuty: Boolean(principal) && people.some((item) => item.id === principal), people }
}

// 读排班表（他的身份，只读；一张表一百多行，一次读完）。返回 { ok, data } / { ok: false, reason }。
export const fetchRoster = async ({ settings, run = runLarkCli }) => {
  const args = ['base', '+record-list', '--base-token', settings.baseToken, '--table-id', settings.tableId, ...(settings.viewId ? ['--view-id', settings.viewId] : []), '--json', '--limit', '200']
  const result = await run(args, { identity: 'user' })
  if (result.code !== 0) return { ok: false, reason: String(result.stderr || result.stdout || '').trim().slice(-200) }
  try {
    const parsed = JSON.parse(result.stdout)
    if (parsed?.ok === false) return { ok: false, reason: String(parsed.error?.message || '读表失败').slice(0, 200) }
    return { ok: true, data: parsed?.data || {} }
  } catch (error) {
    return { ok: false, reason: `解析失败：${error.message}` }
  }
}

/**
 * 这一刻他在不在值班：cache = 断点里的结论 { day, decided, onDuty, people, checkedAt, failedAt }（调用方负责落盘）。
 * 不在任何窗口里、或还没到 10:05 → { open: false }，什么都不调；这个值班日已经定了 → 用它，不再读；
 * 否则读一次表：读成了按读到的定（那行空着 / 不是他 = 不值班）；读失败 5 分钟后再读。
 * 返回 { open, window, onDuty, people, settings, cache, reason? }：cache 是要写回的新结论。
 */
export const resolveDuty = async ({ config, now = Date.now(), cache = null, deps = {} }) => {
  const settings = dutySettings(config)
  if (!settings) return { open: false, settings: null, cache }
  const window = dutyWindowAt({ now, settings })
  if (!window) return { open: false, settings, cache }
  if (cache?.day === window.day && cache.decided) return { open: Boolean(cache.onDuty), window, onDuty: Boolean(cache.onDuty), people: cache.people || [], settings, cache }
  const waiting = { open: false, window, onDuty: false, people: [], settings }
  if (now < window.startMs + settings.readMinute * 60_000) return { ...waiting, cache }
  const pending = cache?.day === window.day ? cache : { day: window.day, decided: false }
  if (Number.isFinite(pending.failedAt) && now - pending.failedAt < ROSTER_RETRY_MS) return { ...waiting, cache: pending }
  const got = await (deps.fetchRoster || fetchRoster)({ settings })
  if (!got.ok) return { ...waiting, cache: { ...pending, failedAt: now }, reason: got.reason }
  const day = rosterDayOf({ data: got.data, day: window.day, principal: config.notifyOpenId, settings })
  const next = { day: window.day, decided: true, onDuty: day.onDuty, people: day.people, checkedAt: now, ...(day.error ? { error: day.error } : {}) }
  return { open: day.onDuty, window, onDuty: day.onDuty, people: day.people, settings, cache: next, ...(day.error ? { reason: day.error } : {}) }
}
