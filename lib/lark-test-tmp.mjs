/**
 * 跑全量单测时给子进程的临时总目录（12-02 修测试临时目录泄漏）：scripts/test-all.mjs 和排空重启自检（lib/lark-drain-restart runSelfTests）共用。
 * 本次跑建一个 lbt-* 总目录，子进程的 TMPDIR 指进去（test-all 按测试文件再分一格），测试漏删的临时目录都落在里面：
 * 跑完点名还剩什么（只提示，不改判红绿），然后整个删掉；上次被打断（Ctrl-C、被杀、重启）留下、超过 1 小时没动的 lbt-* 顺手删
 *（没超的可能是别的工作区正在跑）。放 lib/ 是因为常驻进程不许 import scripts/。
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const TEST_TMP_PREFIX = 'lbt-'
export const TEST_TMP_STALE_MS = 3_600_000

// 删掉 base 下超过 maxAgeMs 没动的 lbt-*，返回删了几个
export const sweepStaleTestTmp = ({ base = tmpdir(), maxAgeMs = TEST_TMP_STALE_MS, now = Date.now() } = {}) => {
  let removed = 0
  let entries = []
  try { entries = readdirSync(base) } catch { return 0 }
  for (const entry of entries) {
    if (!entry.startsWith(TEST_TMP_PREFIX)) continue
    const dir = join(base, entry)
    try {
      if (now - statSync(dir).mtimeMs <= maxAgeMs) continue
      rmSync(dir, { recursive: true, force: true })
      removed += 1
    } catch {}
  }
  return removed
}

// 目录里的条目；读不了当空
export const entriesOf = (dir) => {
  try { return readdirSync(dir) } catch { return [] }
}

// 纯函数：条目按前缀（去掉 mkdtemp 的 6 位随机尾巴）计数，'regress-sum-×2 lark-mirror-'
export const prefixSummary = (entries) => {
  const counts = new Map()
  for (const entry of entries) {
    const prefix = entry.replace(/[A-Za-z0-9]{6}$/, '') || entry
    counts.set(prefix, (counts.get(prefix) || 0) + 1)
  }
  return [...counts].map(([prefix, n]) => (n > 1 ? `${prefix}×${n}` : prefix)).join(' ')
}

// 建本次的总目录（先清上次留下的）。root：整个当 TMPDIR 用；slot(name)：按名字分一格；remove()：整个删，可重复调
export const createTestTmp = ({ base = tmpdir() } = {}) => {
  sweepStaleTestTmp({ base })
  const root = mkdtempSync(join(base, TEST_TMP_PREFIX))
  return {
    root,
    slot: (name) => {
      const dir = join(root, name)
      mkdirSync(dir, { recursive: true })
      return dir
    },
    remove: () => {
      try { rmSync(root, { recursive: true, force: true }) } catch {}
    },
  }
}

export const LEAK_HINT = '测试建了没删，改用 __tests__/support/tmp-dir.mjs 的 tmpDir'
