/**
 * 需求的 not-covered 台账（~/.prd-cache/<需求号>/not-covered.md）：解析用 PTC 的共用库（清单 not-covered），这里只做 bot 侧的读取与成文。
 * 日报只列「转给负责人本人」的 open 行（状态格 `open（转 <人>：<要他做什么>）`，<人> 是他）：aven 12-01——原来列各需求还剩几行，
 * 他看了没法动手、也没人跟；已上线需求的旧行已按「已上线，随上线带走」关掉。没有转给他的就不占篇幅，读不到台账也不说。
 * 部署后复测原来也把 open 行附进去顺带验，aven 11-18 撤了：部署复测只测这次带上的提交，没改动的不复测（提测前有全量复测）。
 * 读不到台账 / 共用库不挡日报，只少这一段。
 */
import { existsSync, readdirSync } from 'node:fs'
import { P2C_NOT_COVERED_LIB, importShared, prdCacheRoot } from './lark-paths.mjs'
import { isProjectId } from './lark-project-id.mjs'


const loadLib = async () => {
  try {
    return await importShared(P2C_NOT_COVERED_LIB)
  } catch {
    return null
  }
}

// 状态格去向「转 <人>：<要他做什么>」（PTC 台账格式，共用库 dispositionOf 取括号里那段）→ { to, ask }；不是转人的 null。
export const handoffOf = (disposition) => {
  const m = /^转\s*([^：:]+?)\s*[：:]\s*(.+)$/.exec(String(disposition || '').trim())
  return m ? { to: m[1].trim(), ask: m[2].trim() } : null
}

/** 日报用：各需求台账里 open 行的去向（转给谁、要他做什么）。 */
export const collectLedgerFacts = async ({ cacheRoot = prdCacheRoot, lib = null } = {}) => {
  const shared = lib || (await loadLib())
  if (!shared) return { ok: false, reason: '台账解析库读不到' }
  try {
    const ids = existsSync(cacheRoot) ? readdirSync(cacheRoot).filter((name) => isProjectId(name)) : []
    const handed = ids.sort().flatMap((id) => (shared.readOpenRows({ cacheRoot, id }) || []).flatMap((row) => {
      const to = handoffOf(shared.dispositionOf?.(row))
      return to ? [{ id, item: row.item, ...to }] : []
    }))
    return { ok: true, handed }
  } catch (error) {
    return { ok: false, reason: String(error?.message || error).split('\n')[0] }
  }
}

// principalNames：负责人在名录里的名字 / 别名（不分大小写比）。只出转给他的；读不到 / 没有都不出。
export const renderLedgerSection = (facts, { principalNames = [] } = {}) => {
  if (!facts?.ok || !principalNames.length) return []
  const mine = new Set(principalNames.map((name) => String(name).toLowerCase()))
  const rows = (facts.handed || []).filter((row) => mine.has(row.to.toLowerCase()))
  if (!rows.length) return []
  return ['补验台账里转给你的：', ...rows.map((row) => `- ${row.id} ${row.item}：${row.ask}`)]
}
