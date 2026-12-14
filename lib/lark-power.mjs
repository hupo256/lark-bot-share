/**
 * 机器电源态（合盖 / 睡眠）单采样点：ioreg / sysctl 各 30s 缓存，keep-awake 与开盖补拉共用一份，不各自起子进程。
 * 非 macOS / 命令失败：合盖按「开盖」、入睡时间按 null，宁可照常工作。
 */

import { execFile } from 'node:child_process'

const SAMPLE_TTL_MS = Number(process.env.LARK_POWER_SAMPLE_MS || 30_000)

// ioreg 的 AppleClamshellState：Yes = 合盖。纯函数。
export const parseClamshellState = (text) => /"AppleClamshellState"\s*=\s*Yes/.test(String(text || ''))
// sysctl -n kern.sleeptime / kern.waketime：`{ sec = 1792204239, usec = 128033 } Sat Oct 17 06:30:39 2026`；sec = 0 表示没睡过。纯函数。
export const parseKernSleepTime = (text) => {
  const sec = Number(String(text || '').match(/sec\s*=\s*(\d+)/)?.[1] || 0)
  return sec > 0 ? sec * 1000 : null
}

const run = (cmd, args) =>
  new Promise((resolve) => execFile(cmd, args, { timeout: 2_000 }, (error, stdout) => resolve(error ? null : String(stdout))))

const cache = { lid: { at: 0, value: false, pending: null }, sleep: { at: 0, value: null, pending: null }, wake: { at: 0, value: null, pending: null } }
// maxAgeMs：缓存多旧还能用（默认 30s）；AI 执行器判「刚才睡没睡过」要现采（lib/lark-ai-sleep-gate 传 0）。
const sample = async (slot, now, fetcher, maxAgeMs = SAMPLE_TTL_MS) => {
  if (now - cache[slot].at < maxAgeMs) return cache[slot].value
  if (!cache[slot].pending) {
    cache[slot].pending = fetcher().then((value) => {
      cache[slot] = { at: now, value, pending: null }
      return value
    })
  }
  return cache[slot].pending
}

export const isLidClosed = ({ platform = process.platform, now = Date.now, maxAgeMs } = {}) =>
  platform !== 'darwin' ? Promise.resolve(false) : sample('lid', now(), async () => parseClamshellState(await run('ioreg', ['-r', '-k', 'AppleClamshellState', '-d', '1'])), maxAgeMs)

export const lastSystemSleepAt = ({ platform = process.platform, now = Date.now, maxAgeMs } = {}) =>
  platform !== 'darwin' ? Promise.resolve(null) : sample('sleep', now(), async () => parseKernSleepTime(await run('sysctl', ['-n', 'kern.sleeptime'])), maxAgeMs)

// 最近一次被唤醒的时刻（排空自检的超时只算醒着的时间，lib/lark-drain-restart：两拍间隔大时看它落没落在间隔里）。
export const lastSystemWakeAt = ({ platform = process.platform, now = Date.now, maxAgeMs } = {}) =>
  platform !== 'darwin' ? Promise.resolve(null) : sample('wake', now(), async () => parseKernSleepTime(await run('sysctl', ['-n', 'kern.waketime'])), maxAgeMs)

// worker 领任务前看一眼（lib/lark-claim-policy halfAwake）：盖子开着就不再采入睡 / 唤醒时刻（开盖不多花一次子进程）；
// 合着才现采——Power Nap 半醒只有十几秒，30 秒缓存里会是入睡前的旧值。
export const sampleWakeState = async ({ platform = process.platform, now = Date.now } = {}) => {
  const lidClosed = await isLidClosed({ platform, now })
  if (!lidClosed) return { lidClosed }
  const [wakeAt, sleepAt] = await Promise.all([lastSystemWakeAt({ platform, now, maxAgeMs: 0 }), lastSystemSleepAt({ platform, now, maxAgeMs: 0 })])
  return { lidClosed, wakeAt, sleepAt }
}

// 历史睡眠区间的原始材料：`pmset -g log`（只读，约一周、十几 MB、跑 3 秒左右）。解析与缓存在 lib/lark-sleep-intervals；
// 这里只负责起异步子进程（gateway 纯度闸只放行本文件起子进程），失败 / 非 macOS 返回 null。
export const readPmsetLog = ({ platform = process.platform } = {}) =>
  platform !== 'darwin'
    ? Promise.resolve(null)
    : new Promise((resolve) => execFile('pmset', ['-g', 'log'], { timeout: 30_000, maxBuffer: 256 * 1024 * 1024 }, (error, stdout) => resolve(error ? null : String(stdout))))

// 测试 / 强制重采样用。
export const resetPowerCache = () => {
  cache.lid = { at: 0, value: false, pending: null }
  cache.sleep = { at: 0, value: null, pending: null }
  cache.wake = { at: 0, value: null, pending: null }
}
