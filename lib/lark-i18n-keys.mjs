/**
 * acme-web 语言包里有哪些文案 key（事项键 i18n 的存在性检查，lib/lark-subject-keys）：只读本机文件，不起子进程、不联网（网关里跑）。
 * 读各应用 src/i18n/locales/zh-CN/*.json（没有 zh-CN 读 en-US），一个文件是一个命名空间（文件名），嵌套键用点连起来。
 * 认三种写法：ns:a.b（代码里 t('ns:a.b')）、ns.a.b、a.b（至少两段的才认，单段的太容易撞普通单词）。
 * 结果缓存 10 分钟；读不到（主仓不在）就是空集合——文案 key 不收，别的键照常。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { consumerRoot } from './lark-paths.mjs'

export const I18N_INDEX_TTL_MS = 10 * 60_000
const LOCALES = ['zh-CN', 'en-US']

const flatten = (value, prefix, out) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    if (prefix) out.push(prefix)
    return out
  }
  for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out)
  return out
}

const localeDirsOf = (root) => {
  const dirs = []
  for (const top of ['apps', 'packages']) {
    const base = join(root, top)
    let names = []
    try {
      names = readdirSync(base)
    } catch {
      continue
    }
    for (const name of names) {
      for (const locale of LOCALES) {
        const dir = join(base, name, 'src', 'i18n', 'locales', locale)
        if (existsSync(dir)) {
          dirs.push(dir)
          break
        }
      }
    }
  }
  return dirs
}

/** 建一份索引（纯读盘）：Set<string>。 */
export const buildI18nKeyIndex = ({ root = consumerRoot } = {}) => {
  const keys = new Set()
  for (const dir of localeDirsOf(root)) {
    let files = []
    try {
      files = readdirSync(dir).filter((name) => name.endsWith('.json'))
    } catch {
      continue
    }
    for (const file of files) {
      const ns = file.replace(/\.json$/, '')
      let json = null
      try {
        json = JSON.parse(readFileSync(join(dir, file), 'utf8'))
      } catch {
        continue
      }
      for (const path of flatten(json, '', [])) {
        keys.add(`${ns}:${path}`)
        keys.add(`${ns}.${path}`)
        if (path.includes('.')) keys.add(path)
      }
    }
  }
  return keys
}

let cache = { at: 0, root: null, keys: null }
/** 带缓存的查询函数：isI18nKey(key) → boolean。 */
export const i18nKeyChecker = ({ root = consumerRoot, now = Date.now(), build = buildI18nKeyIndex } = {}) => {
  if (!cache.keys || cache.root !== root || now - cache.at > I18N_INDEX_TTL_MS) {
    try {
      cache = { at: now, root, keys: build({ root }) }
    } catch {
      cache = { at: now, root, keys: new Set() }
    }
  }
  const keys = cache.keys
  return (key) => keys.has(String(key || ''))
}
export const resetI18nKeyCache = () => {
  cache = { at: 0, root: null, keys: null }
}
