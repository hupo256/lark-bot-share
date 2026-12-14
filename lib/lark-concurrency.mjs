/**
 * 限并发跑一组异步活（aven 12-02「任务能并行的尽可能并行」）：items 按 keyOf 分组，同一组里按原顺序一条一条跑（同一个会话的先后不乱），
 * 不同组之间最多 limit 组同时跑。返回和 items 同序的结果；单条抛错由调用方自己在 fn 里接，这里不吞。纯工具，零依赖。
 */
export const mapGrouped = async ({ items = [], limit = 4, keyOf = (_, index) => index, fn }) => {
  const groups = new Map()
  items.forEach((item, index) => {
    const key = keyOf(item, index)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(index)
  })
  const queue = [...groups.values()]
  const results = new Array(items.length)
  const worker = async () => {
    for (let group = queue.shift(); group; group = queue.shift()) {
      for (const index of group) results[index] = await fn(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, queue.length)) }, worker))
  return results
}
