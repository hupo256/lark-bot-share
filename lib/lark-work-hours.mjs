/**
 * 上下班时间的唯一一份（aven 12-07：「工作时间统一成 9:30-19:30，其他时间为下班时间」）。
 * 工作日（周一到周五）09:30–19:30 是上班，其余（含周末全天）是下班。
 * 时区钉死 UTC+4（aven 的工作时区，之前 bot 跑的这台机器就是 +04:00）：分身之后部署到 24 小时在线的 Mac mini，
 * 不能跟着那台机器的系统时区走（aven 12-07）。
 * 用它的地方：下班不回群 / 不 @ 人（lib/lark-env-down-ask isQuietHour）、「等你决定的」汇总发送窗（lib/lark-daily-digest）、
 * bug 表轮询的工作时段（lib/lark-bug-watch）。别处要判上下班都从这里取，不另写时间点。
 */
export const WORK_HOURS = Object.freeze({ start: '09:30', end: '19:30', days: Object.freeze([1, 2, 3, 4, 5]), utcOffsetMin: 240 })

const toMin = (text) => {
  const [h, m] = String(text).split(':').map(Number)
  return h * 60 + m
}
export const WORK_START_MIN = toMin(WORK_HOURS.start)
export const WORK_END_MIN = toMin(WORK_HOURS.end)

const pad = (n) => String(n).padStart(2, '0')
/** 工作时区里的钟面（纯函数）：{ day 0–6, min 当天第几分钟, date 'YYYY-MM-DD' }。 */
export const workClockOf = (now = Date.now(), { utcOffsetMin = WORK_HOURS.utcOffsetMin } = {}) => {
  const d = new Date(Number(now) + utcOffsetMin * 60_000)
  return { day: d.getUTCDay(), min: d.getUTCHours() * 60 + d.getUTCMinutes(), date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` }
}

/**
 * 下一次上班的时刻（ms，纯函数）：现在在上班就是 now 本身；下班就是下一个工作日 09:30（工作时区）。
 * 用在「下班到期的先不做、顺延到上班」（lib/lark-parked-reminder 挂起催办，aven 12-07）。
 */
export const nextWorkStartAt = (now = Date.now(), { utcOffsetMin = WORK_HOURS.utcOffsetMin } = {}) => {
  const { day, min } = workClockOf(now, { utcOffsetMin })
  if (WORK_HOURS.days.includes(day) && min >= WORK_START_MIN && min < WORK_END_MIN) return now
  const midnight = Number(now) - (min * 60_000) - ((Number(now) + utcOffsetMin * 60_000) % 60_000)
  for (let add = min < WORK_START_MIN ? 0 : 1; add <= 7; add += 1) {
    if (WORK_HOURS.days.includes((day + add) % 7)) return midnight + add * 86_400_000 + WORK_START_MIN * 60_000
  }
  return now
}

const DAY_MS = 86_400_000
// 工作时区里 ms 所在那天的 0 点（UTC ms）。
const localMidnightOf = (ms, utcOffsetMin) => Math.floor((Number(ms) + utcOffsetMin * 60_000) / DAY_MS) * DAY_MS - utcOffsetMin * 60_000

/** ms 所在那天（工作时区）的某个钟点（纯函数）：dayAt(周五 10:30, 18 * 60) = 周五 18:00。 */
export const dayAt = (ms, minOfDay, { utcOffsetMin = WORK_HOURS.utcOffsetMin } = {}) => localMidnightOf(ms, utcOffsetMin) + minOfDay * 60_000

/** ms 所在那天之后的第一个工作日的某个钟点（工作时区，纯函数）。 */
export const nextWorkdayAt = (ms, minOfDay, { utcOffsetMin = WORK_HOURS.utcOffsetMin } = {}) => {
  const midnight = localMidnightOf(ms, utcOffsetMin)
  const { day } = workClockOf(ms, { utcOffsetMin })
  for (let add = 1; add <= 7; add += 1) if (WORK_HOURS.days.includes((day + add) % 7)) return midnight + add * DAY_MS + minOfDay * 60_000
  return Number(ms) + DAY_MS
}

/**
 * from → to 之间有多少上班时间（ms，纯函数）：只数工作日 09:30–19:30 那几段。
 * 「工作小时」只按它算（judgment.md §5：4 个工作小时没答在话题里 @ 一次，aven 12-09——原来按墙上时间算，16:43 问、第二天 09:47 就催了，实际才 3 个工作小时）。
 */
export const workMsBetween = (from, to, { utcOffsetMin = WORK_HOURS.utcOffsetMin } = {}) => {
  const a = Number(from)
  const b = Number(to)
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 0
  let total = 0
  for (let midnight = localMidnightOf(a, utcOffsetMin), n = 0; midnight < b && n < 400; midnight += DAY_MS, n += 1) {
    if (!WORK_HOURS.days.includes(workClockOf(midnight + 12 * 3_600_000, { utcOffsetMin }).day)) continue
    const start = Math.max(a, midnight + WORK_START_MIN * 60_000)
    const end = Math.min(b, midnight + WORK_END_MIN * 60_000)
    if (end > start) total += end - start
  }
  return total
}
