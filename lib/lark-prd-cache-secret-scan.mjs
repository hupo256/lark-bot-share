/**
 * PRD 缓存备份提交前的泄密扫描（aven 11-14：配了远端后提交会自动推走，推之前要先看一眼）。
 * 两类规则，命中只报「类型」，绝不带出命中的内容：
 *   1. 精确值：本机已知的密钥原值——PTC 账号文件（p2cAccountsPath）里 password / totpSecret / token 类字段，
 *      bot 配置（lark-bot.local.json）里密钥类字段；少于 8 个字符的值不比（太短会误伤正文）。文件读不到就没有这一类，不报错。
 *   2. 通用形状：私钥头、AWS 访问密钥 ID、Bearer 后跟长串、JWT。规则故意收得窄：宁可漏报，不把正常 PRD 文本大面积拦下。
 * scanTextForSecrets / collectSecretValues 是纯函数；loadKnownSecrets 只读那两个文件（可注入）。
 */

import { readFileSync } from 'node:fs'

import { larkLocalConfigPath, p2cAccountsPath } from './lark-paths.mjs'

export const SECRET_MIN_LENGTH = 8
const SECRET_KEY_RE = /pass(?:word|wd)|pwd|secret|totp|token|api[-_]?key|private[-_]?key|cookie/i
// 名字带 token、但只是资源标识的字段（多维表格 URL 里那一段），不算密钥。
const IDENTIFIER_KEYS = new Set(['appToken'])

export const SECRET_PATTERNS = [
  ['私钥', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ['AWS 访问密钥 ID', /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/],
  // 长串里要同时有字母和数字：「Bearer <token>」「Bearer ${token}」这类说明文字不算。
  ['Bearer 令牌', /\bBearer\s+(?=[A-Za-z0-9._~+/-]*[0-9])(?=[A-Za-z0-9._~+/-]*[A-Za-z])[A-Za-z0-9._~+/-]{24,}/],
  ['JWT', /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
]

// 从一份 JSON 里挑出密钥类字段的值：[{ type, value }]，type 只含来源和字段路径。数组里的值跟所在字段的名字走。
export const collectSecretValues = (json, { source, minLength = SECRET_MIN_LENGTH } = {}) => {
  const found = []
  const walk = (node, path) => {
    if (typeof node === 'string') {
      const key = path.at(-1) || ''
      if (node.length >= minLength && SECRET_KEY_RE.test(key) && !IDENTIFIER_KEYS.has(key)) found.push({ type: `已知密钥值（${source} 的 ${path.join('.')}）`, value: node })
    } else if (Array.isArray(node)) node.forEach((item) => walk(item, path))
    else if (node && typeof node === 'object') for (const [key, value] of Object.entries(node)) walk(value, [...path, key])
  }
  walk(json, [])
  return found
}

// 同一个值在几个字段里重复出现（各环境同一个密码）只留第一个。
const uniqueByValue = (items) => items.filter((item, index) => items.findIndex((other) => other.value === item.value) === index)

export const loadKnownSecrets = ({ accountsPath = p2cAccountsPath, configPath = larkLocalConfigPath, read = (path) => readFileSync(path, 'utf8') } = {}) => {
  const from = (source, path) => {
    try {
      return collectSecretValues(JSON.parse(read(path)), { source })
    } catch {
      return []
    }
  }
  return uniqueByValue([...from('accounts.json', accountsPath), ...from('lark-bot.local.json', configPath)])
}

// 一段文本命中了哪些类型（没命中返回 []）。
export const scanTextForSecrets = (text, { known = [] } = {}) => {
  const body = String(text || '')
  return [...known.filter(({ value }) => body.includes(value)).map(({ type }) => type), ...SECRET_PATTERNS.filter(([, pattern]) => pattern.test(body)).map(([type]) => type)]
}

// 只命中「本机已知的密钥原值」的文本：把值换成占位（只写来源和字段路径，不带值），返回脱敏后的全文；
// 换完再扫一遍，还有命中（通用形状，或换不干净）就返回 null——这种文件照旧拦下。纯函数。
// 用处：对接档按规矩要写测试账号密码（aven 11-18），备份的泄密扫描又不许把它们推上远端，原来整份拦下、19 个文件一直没备份上（11-29）。
export const redactKnownSecrets = (text, { known = [] } = {}) => {
  let body = String(text || '')
  const hits = known.filter(({ value }) => body.includes(value))
  if (!hits.length) return null
  for (const { type, value } of [...hits].sort((a, b) => b.value.length - a.value.length)) body = body.split(value).join(`<已脱敏：${type}>`)
  return scanTextForSecrets(body, { known }).length ? null : body
}
