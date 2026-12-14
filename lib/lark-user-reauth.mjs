/**
 * 用户身份掉了自动发重新授权链接（aven 11-09「做」）。
 *
 * 背景：bug 通知会话只能用负责人身份读。lark-cli 刷新用户凭证遇到异常响应会把本机凭证清掉（11-09 08:52：令牌接口返回非 JSON，
 * 日志 `token cleared`），之后每次都报 need_user_authorization，要人扫码重新授权。原来只私信「外部原因，只告警」，
 * 这次从 08:52 掉到约 17:20 才恢复，中间要人来找 Claude 生成二维码。
 *
 * 现在：poller 读通知失败、识别出是用户身份缺失，就
 *   1. `lark-cli auth login --domain … --no-wait --json` 拿授权链接（设备码 10 分钟有效）；
 *   2. 私信负责人链接 + 二维码图片；
 *   3. 后台跑 `lark-cli auth login --device-code …` 等他扫码，成了再私信一句「已恢复」。
 * 防刷屏：同一次掉线，工作时间每小时最多发一次（上一个链接过期了才再发），下班时间只发第一次；恢复后清记录。
 * 别的进程（gateway 的分身轮询、出口用他的身份发话）的用户身份调用报授权掉了，记在 lib/lark-user-call-budget（authLostAt）；
 * 轮询进程每轮看它（userAuthLost），掉了就走同一个 maybeSendReauth（11-29 复查 F3：重新授权的私信只有这一处发）。
 * 只给 poller 用（gateway 闭包不许 child_process）。所有外部依赖可注入。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { writeJsonAtomic } from './lark-fs.mjs'
import { larkCliBin } from './lark-cli.mjs'
import { larkCliEnv } from './lark-cli-output.mjs'
import { larkRuntimeDir } from './lark-paths.mjs'
import { clearUserAuthLost, isUserAuthMissing } from './lark-user-call-budget.mjs'

// 授权的业务域：读群消息 / 建文档 / 抓文档 / 读表 / 读邮件（邮件转发在 Mac mini，留着以防切回本机）。
export const REAUTH_DOMAINS = Object.freeze(['im', 'base', 'docs', 'drive', 'mail'])
export const REAUTH_COOLDOWN_MS = 60 * 60_000
// 超过这么久没恢复也没再发：当成新的一次掉线（下班时间只发一次的口子不会永远关着）。
export const REAUTH_OUTAGE_RESET_MS = 12 * 60 * 60_000
export const reauthStatePath = (runtimeDir = larkRuntimeDir) => join(runtimeDir, 'lark-user-reauth-state.json')

// 「用户身份没了」怎么认只有一份（lib/lark-user-call-budget）；这里转出去给老调用方。
export { isUserAuthMissing }

/** 这次要不要发：没发过 / 上次太久（新的一次掉线）→ 发；工作时间且过了冷却 → 再发；下班时间同一次掉线不再发。 */
export const shouldSendReauth = ({ state, now, inWorkTime, cooldownMs = REAUTH_COOLDOWN_MS, outageResetMs = REAUTH_OUTAGE_RESET_MS }) => {
  const sentAt = Date.parse(state?.sentAt || '')
  if (!Number.isFinite(sentAt) || now - sentAt >= outageResetMs) return true
  return Boolean(inWorkTime) && now - sentAt >= cooldownMs
}

/** `auth login --no-wait --json` 的输出 → { deviceCode, url, expiresIn }；认不出返回 null。 */
export const parseLoginStart = (stdout) => {
  try {
    const data = JSON.parse(String(stdout || ''))
    if (!data?.device_code || !data?.verification_url) return null
    return { deviceCode: data.device_code, url: data.verification_url, expiresIn: Number(data.expires_in) || 600 }
  } catch {
    return null
  }
}

export const reauthText = ({ url, expiresIn, reason }) => [
  `⚠ 飞书用户授权掉了（${reason}），bug 通知会话读不到，分身也先停着不从你的账号发（要发的改私信你）。`,
  `扫下面的二维码或点链接重新授权，${Math.round(expiresIn / 60)} 分钟内有效；授权完我会自动接上，不用再回我：`,
  url,
  '过期了没扫也没关系，下次读通知失败时我会再发一个。',
].join('\n')

const spawnCli = (args, { timeoutMs = 60_000, cwd } = {}) => new Promise((resolve) => {
  const child = spawn(larkCliBin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: larkCliEnv(), ...(cwd ? { cwd } : {}) })
  let stdout = ''
  let stderr = ''
  const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs)
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.on('error', (error) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(error) }) })
  child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }) })
})

const readState = (path) => {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
  } catch {
    return null
  }
}

/** 真实依赖（poller 用）。sendText / sendImage 由调用方给（私信负责人）。 */
export const defaultReauthDeps = ({ statePath = reauthStatePath() } = {}) => ({
  authStatusMissing: async () => isUserAuthMissing((await spawnCli(['auth', 'status'])).stdout),
  start: () => spawnCli(['auth', 'login', '--domain', REAUTH_DOMAINS.join(','), '--no-wait', '--json']),
  makeQr: async (url) => {
    const dir = mkdtempSync(join(tmpdir(), 'lark-reauth-'))
    // --output 只认 cwd 相对路径（绝对路径会被拒）
    const result = await spawnCli(['auth', 'qrcode', url, '--output', 'qr.png'], { cwd: dir })
    return result.code === 0 && existsSync(join(dir, 'qr.png')) ? { dir, file: 'qr.png', cleanup: () => rmSync(dir, { recursive: true, force: true }) } : null
  },
  // 设备码有效期内阻塞等扫码（lark-cli 自己轮询，最长约 10 分钟）。
  waitAuthorized: (deviceCode, expiresIn) => spawnCli(['auth', 'login', '--device-code', deviceCode], { timeoutMs: (expiresIn + 60) * 1000 }),
  readState: () => readState(statePath),
  writeState: (state) => {
    mkdirSync(join(statePath, '..'), { recursive: true })
    writeJsonAtomic(statePath, state)
  },
  // 授权恢复了：重新授权的记录清掉，用户身份调用的「授权掉了」也清掉（分身接着发，lib/lark-user-call-budget）。
  clearState: () => {
    rmSync(statePath, { force: true })
    clearUserAuthLost()
  },
})

/**
 * 读通知失败时调用（不等扫码：等待在后台 promise 里，返回值里带着给测试用）。
 * 返回 { sent, reason, waiting? }。
 */
export const maybeSendReauth = async ({ error, now = Date.now(), inWorkTime = true, deps, sendText, sendImage, log = console.log }) => {
  const message = String(error?.message || error || '')
  if (!isUserAuthMissing(message)) return { sent: false, reason: 'not_auth' }
  const state = deps.readState()
  if (!shouldSendReauth({ state, now, inWorkTime })) return { sent: false, reason: 'cooldown' }
  // 读通知报缺凭证，但这会儿可能已经有人手动授权过了：再看一眼，不白发。
  if (!(await deps.authStatusMissing())) {
    deps.clearState()
    return { sent: false, reason: 'already_restored' }
  }
  const started = parseLoginStart((await deps.start()).stdout)
  if (!started) {
    log('[bugtable-poller] 用户授权掉了，但取不到重新授权链接（lark-cli auth login --no-wait 没给 device_code）')
    return { sent: false, reason: 'no_link' }
  }
  deps.writeState({ sentAt: new Date(now).toISOString(), expiresAt: new Date(now + started.expiresIn * 1000).toISOString() })
  await sendText(reauthText({ url: started.url, expiresIn: started.expiresIn, reason: 'lark-cli 本机凭证被清' }))
  const qr = await deps.makeQr(started.url)
  if (qr) {
    await sendImage({ cwd: qr.dir, file: qr.file })
    qr.cleanup()
  }
  log(`[bugtable-poller] 用户授权掉了，已私信重新授权链接（${started.expiresIn}s 内有效），后台等扫码`)
  const waiting = deps.waitAuthorized(started.deviceCode, started.expiresIn).then(async (result) => {
    if (result.code === 0 && /登录成功|OK/i.test(`${result.stdout}${result.stderr}`)) {
      deps.clearState()
      await sendText('飞书用户授权已恢复，bug 通知会话接着读，分身接着从你的账号发。')
      log('[bugtable-poller] 用户授权已恢复')
      return 'restored'
    }
    log(`[bugtable-poller] 重新授权链接过期 / 没扫（exit ${result.code}），下次读通知失败再发`)
    return 'expired'
  })
  return { sent: true, reason: 'sent', waiting }
}
