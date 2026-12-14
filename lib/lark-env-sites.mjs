/**
 * 环境 → 站点主域、哪些环境能真写：只有 PTC browser-sites.json 一份（共用清单 browser-sites 的 _envHosts / _readOnlyEnvHosts / _envRealWrites）。
 * 运行配置（runtime/lark-bot.local.json）的 envSites / egress.testWriteEnvs 只补 PTC 没有的：
 *   · envSites：PTC 没登记的环境（online 只读地址这类）由运行配置给；PTC 登记了的以 PTC 为准，运行配置里同名的忽略（不一样的体检报一条）；
 *   · egress.testWriteEnvs：以 PTC 的 _envRealWrites 为准，运行配置写了只能收窄（取交集，两边取更严的）。
 * 读不到 browser-sites.json（ai-rules 不在）就原样用运行配置，不挡启动。
 * 读运行配置的地方（lib/lark-config loadConfig、lib/lark-worker-run loadWorkerLocalConfig、直接读配置的脚本 / 工具）都过 withPtcEnvs，
 * 下游照旧读 config.envSites / config.egress.testWriteEnvs，不各自再认环境。
 */
import { readFileSync } from 'node:fs'

import { P2C_BROWSER_SITES, assertSharedPath } from './lark-paths.mjs'

const isPlain = (value) => value != null && typeof value === 'object' && !Array.isArray(value)

/** browser-sites.json 的内容；读不到返回 null。 */
export const readPtcSites = ({ read = (path) => readFileSync(path, 'utf8') } = {}) => {
  try {
    const sites = JSON.parse(read(assertSharedPath(P2C_BROWSER_SITES)))
    return isPlain(sites) ? sites : null
  } catch {
    return null
  }
}

/** 能自动登录 / 自动化的环境 → 主域（_envHosts，C 端登录、真写都只认这些）。纯函数。 */
export const ptcEnvHostsOf = (sites) => ({ ...(isPlain(sites?._envHosts) ? sites._envHosts : {}) })
/** 再加只许登录查看的环境（_readOnlyEnvHosts，后台只读登录用）。纯函数。 */
export const ptcAllEnvHostsOf = (sites) => ({ ...ptcEnvHostsOf(sites), ...(isPlain(sites?._readOnlyEnvHosts) ? sites._readOnlyEnvHosts : {}) })
/** 站点地址：C 端主站 https://www.<主域>（PTC browser.mjs 同一口径）。 */
export const siteUrlOf = (host) => `https://www.${host}`
/** 环境 → 站点地址（PTC 登记的全部环境）。纯函数。 */
export const ptcEnvSitesOf = (sites) => Object.fromEntries(Object.entries(ptcAllEnvHostsOf(sites)).map(([env, host]) => [env, siteUrlOf(host)]))
/** 能真写的环境（_envRealWrites）。纯函数。 */
export const ptcRealWriteEnvsOf = (sites) => (Array.isArray(sites?._envRealWrites) ? sites._envRealWrites.filter((env) => typeof env === 'string') : [])

/**
 * 运行配置 + PTC 的环境表 → 下游用的配置（新对象，不改入参）。纯函数（sites 由调用方读好传进来，缺省现读）。
 * 运行配置里 envSites / egress.testWriteEnvs 形状不对时原样留着，让启动校验报错，不在这里悄悄换掉。
 */
export const withPtcEnvs = (config, sites = readPtcSites()) => {
  if (!sites || !isPlain(config)) return config
  const out = { ...config }
  if (config.envSites == null || isPlain(config.envSites)) out.envSites = { ...(config.envSites || {}), ...ptcEnvSitesOf(sites) }
  const localWrites = config.egress?.testWriteEnvs
  if (localWrites == null || Array.isArray(localWrites)) {
    const real = ptcRealWriteEnvsOf(sites)
    out.egress = { ...(isPlain(config.egress) ? config.egress : {}), testWriteEnvs: localWrites == null ? real : real.filter((env) => localWrites.includes(env)) }
  }
  return out
}

const sameSite = (a, b) => String(a || '').replace(/\/+$/, '').toLowerCase() === String(b || '').replace(/\/+$/, '').toLowerCase()

/**
 * 体检用：运行配置里和 PTC 环境表重复 / 冲突的项（入参是没过 withPtcEnvs 的原始运行配置）。纯函数。
 * 返回 null（没得说）或 { level: 'warn' | 'info', text, action }：
 *   warn——envSites 里 PTC 登记了的环境地址不一样（按 PTC 的）、testWriteEnvs 写了 PTC 不放写的环境（不放）；
 *   info——同名同值的重复、testWriteEnvs 收窄了（照收窄的走），这几项可以从运行配置删掉。
 */
export const envSitesCheck = ({ config, sites }) => {
  if (!sites || !isPlain(config)) return null
  const ptc = ptcEnvSitesOf(sites)
  const local = isPlain(config.envSites) ? config.envSites : {}
  const shared = Object.keys(local).filter((env) => ptc[env])
  const conflicts = shared.filter((env) => !sameSite(local[env], ptc[env]))
  const repeats = shared.filter((env) => sameSite(local[env], ptc[env]))
  const writes = Array.isArray(config.egress?.testWriteEnvs) ? config.egress.testWriteEnvs : null
  const real = ptcRealWriteEnvsOf(sites)
  const dropped = writes ? writes.filter((env) => !real.includes(env)) : []
  const narrowed = writes ? real.filter((env) => !writes.includes(env)) : []
  const warns = [
    ...conflicts.map((env) => `envSites.${env}（${local[env]}）和 PTC 的 ${ptc[env]} 不一样，按 PTC 的`),
    ...(dropped.length ? [`egress.testWriteEnvs 的 ${dropped.join(' / ')} 不在 PTC 的 _envRealWrites 里，不放写`] : []),
  ]
  const infos = [
    ...(repeats.length ? [`envSites.${repeats.join(' / ')} 和 PTC 的一样`] : []),
    ...(narrowed.length ? [`egress.testWriteEnvs 比 PTC 少了 ${narrowed.join(' / ')}，照少的走（这几个环境不放写）`] : []),
    ...(writes && !dropped.length && !narrowed.length ? ['egress.testWriteEnvs 和 PTC 的 _envRealWrites 一样'] : []),
  ]
  if (!warns.length && !infos.length) return null
  const action = '环境 → 地址 / 能写的环境只认 PTC 的 browser-sites.json（_envHosts / _envRealWrites）；运行配置里重复的这几项可以删，PTC 那边不对就改 ~/.ai-rules 那份'
  return warns.length ? { level: 'warn', text: `运行配置的环境表和 PTC 对不上：${[...warns, ...infos].join('；')}`, action } : { level: 'info', text: `运行配置里有和 PTC 重复的环境表：${infos.join('；')}，可以删`, action }
}
