/**
 * 固定上限（aven 12-09 定，docs/plan/plan-no-ratchet-2026-12-09.md）：去掉「拿这次跟上次记下的数比、超了就把记下的数改成现在」的棘轮
 *（12 天刷了 6 次基线、没有一次往下，11-30 那次把两道挂着的题藏了 8 天）。这里的数不随跑出来的结果变，没有「改成现在」的命令；
 * 要动只能负责人在运行配置里改（runtime/lark-bot.local.json 的 metricCaps / metricTargets）。
 *   · 上限（超了拦 / 报 warn，先清理再提速）：前台每趟输入 token 中位 ≤ 25k；执行器会话首轮输入 token 中位 ≤ 80k；回放一趟 ≤ $3、≤ 3 分钟。
 *   · 目标线（不拦，超了体检报出来、拆原因）：前台耗时中位 ≤ 15s、P90 ≤ 30s。执行器耗时不设线（按单子类型差太多，只观察）。
 * token 放在上限上：它由提示本身决定，接口快慢、单子类型都不影响它；耗时只当目标线，免得为接口慢去删规则。
 */

export const METRIC_CAPS = Object.freeze({
  front: Object.freeze({ promptTokensMedian: 25_000 }),
  executor: Object.freeze({ promptTokensMedian: 80_000 }),
  replay: Object.freeze({ usdPerRun: 3, msPerRun: 180_000 }),
})
export const METRIC_TARGETS = Object.freeze({
  front: Object.freeze({ msMedian: 15_000, msP90: 30_000 }),
})

const LABELS = {
  promptTokensMedian: ['输入 token 中位', (v) => String(Math.round(v))],
  msMedian: ['耗时中位', (v) => `${(v / 1000).toFixed(1)}s`],
  msP90: ['耗时 P90', (v) => `${(v / 1000).toFixed(1)}s`],
  usdPerRun: ['一趟花费', (v) => `$${v.toFixed(2)}`],
  msPerRun: ['一趟用时', (v) => `${Math.round(v / 1000)}s`],
}

const pick = (defaults, override) => Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, Number.isFinite(override?.[key]) ? override[key] : value]))
// 某一类（front / executor / replay）的上限 / 目标线：配置里写了就用配置的（负责人手改），没写用上面的。
export const capsOf = (kind, localConfig = {}) => pick(METRIC_CAPS[kind] || {}, localConfig.metricCaps?.[kind])
export const targetsOf = (kind, localConfig = {}) => pick(METRIC_TARGETS[kind] || {}, localConfig.metricTargets?.[kind])

/**
 * 当前值对上限 / 目标线：返回 { ok, over, missed, lines }。
 *   over = 超了上限的（ok=false）；missed = 没达到目标线的（不影响 ok）；lines 每项一行（✓ / ✗ 超上限 / △ 没到目标线 / · 没量到）。
 */
export const checkAgainstCaps = ({ current = {}, caps = {}, targets = {} }) => {
  const lines = []
  const over = []
  const missed = []
  for (const [table, list, mark, word] of [[caps, over, '✗', '上限'], [targets, missed, '△', '目标线']]) {
    for (const [key, limit] of Object.entries(table)) {
      const [label, show] = LABELS[key] || [key, String]
      const value = current[key]
      if (!Number.isFinite(value)) {
        lines.push(`· ${label}没量到（${word} ${show(limit)}）`)
        continue
      }
      const bad = value > limit
      if (bad) list.push({ key, label, value, limit })
      lines.push(`${bad ? mark : '✓'} ${label} ${show(value)}（${word} ${show(limit)}）`)
    }
  }
  return { ok: over.length === 0, over, missed, lines }
}
