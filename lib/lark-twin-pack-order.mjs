/**
 * 资料包里消息的先后（lib/lark-twin-pack 用，plan-twin-pack-2026-12-04 1.4 seq 一行）：
 * 先按分钟；同一分钟里有毫秒时间的（推送）按毫秒排在前，只有分钟时间的（搜索）排在那一分钟末尾；
 * 只有分钟时间的同一分钟里，主流按飞书给的 message_position、同一话题按 thread_message_position 排，主流和话题之间、没有序号的按收到的先后。
 * 「同串按序号、跨串按收到先后」直接写成比较函数不满足传递性，所以分两步：先稳定排序，再在每一分钟里把同一串有序号的几条在它们占的位子里重排。
 */

const minuteOf = (m) => Math.floor(m.atMs / 60_000)
const rankOf = (m) => (m.atPrecision === 'minute' ? 1 : 0)
const coarse = (a, b) => (minuteOf(a) - minuteOf(b)) || (rankOf(a) - rankOf(b)) || (rankOf(a) === 0 ? a.atMs - b.atMs : 0)
const seqOf = (m) => (m.in === 'main' ? m.pos : m.threadPos)

// 一段同一分钟、只有分钟时间的消息：每一串有序号的那几条按序号在原位子里重排，别的不动。
const reorderRun = (run) => {
  const out = [...run]
  const streams = new Map()
  run.forEach((m, index) => {
    if (!Number.isFinite(seqOf(m))) return
    if (!streams.has(m.in)) streams.set(m.in, [])
    streams.get(m.in).push(index)
  })
  for (const slots of streams.values()) {
    const sorted = slots.map((index) => run[index]).sort((a, b) => seqOf(a) - seqOf(b))
    slots.forEach((slot, i) => { out[slot] = sorted[i] })
  }
  return out
}

export const sortPackMessages = (messages) => {
  const sorted = [...messages].sort(coarse)
  const out = []
  for (let i = 0; i < sorted.length;) {
    let j = i + 1
    if (rankOf(sorted[i]) === 1) while (j < sorted.length && rankOf(sorted[j]) === 1 && minuteOf(sorted[j]) === minuteOf(sorted[i])) j += 1
    out.push(...(j - i > 1 ? reorderRun(sorted.slice(i, j)) : sorted.slice(i, j)))
    i = j
  }
  return out
}
