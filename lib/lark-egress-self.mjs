/**
 * 出网策略里「自动化专用后台号自己」的标识（aven 2026-11-14 dev / test 写保护收窄，lib/lark-egress-policy 文件头「再收窄」一段）。
 * 放开写的环境（egress.testWriteEnvs）上，后台账号管理的写要认得出目标不是专用号才放：账号名取 PTC 账号文件的 <环境>.admin / adminBot，
 * 用户 id 取 bot 与 PTC 共用的后台会话文件（登录过才有）。取法在 PTC 共享库的 adminSelfOf（只有一份，browser.mjs 同用）；
 * 这里只管读文件、把几个环境的并起来（账号名 / id 并在一起，超管按环境记）。只取账号名与用户 id，不碰密码 / token。读不到 = null：那类写继续拦。
 */
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

import { P2C_ADMIN_LOGIN_LIB, p2cAccountsPath } from './lark-paths.mjs'

// deps（测试注入）：readFile / lib（共享库模块对象）。不抛。
export const egressAdminSelfOf = async ({ envs = [], readFile = (path) => readFileSync(path, 'utf8'), lib = null } = {}) => {
  if (!Array.isArray(envs) || !envs.length) return null
  try {
    const shared = lib || (await import(pathToFileURL(P2C_ADMIN_LOGIN_LIB).href))
    let accounts = null
    try {
      accounts = JSON.parse(readFile(p2cAccountsPath))
    } catch { /* 没有账号文件：只靠会话文件 */ }
    const selves = envs.map((env) => ({ env, ...shared.adminSelfOf({ accounts, env, session: shared.readAdminSession(shared.adminSessionFileOf(env), { readFile }) }) }))
    // 超管按环境记（dev 是、test 不是，aven 11-14）：出网策略按请求的站点域认，不能几个环境并成一个。
    const merged = { accounts: [...new Set(selves.flatMap((self) => self.accounts))], ids: [...new Set(selves.flatMap((self) => self.ids))], superAdminEnvs: selves.filter((self) => self.superAdmin === true).map((self) => self.env) }
    return merged.accounts.length || merged.ids.length ? merged : null
  } catch {
    return null
  }
}
