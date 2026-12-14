/**
 * spawnSync 的异步替身（aven 11-25）：返回与 spawnSync 同形的 { status, signal, stdout, stderr, error? }，
 * 超时 / maxBuffer 也按 spawnSync 的样子报（error.code = ETIMEDOUT / ENOBUFS，status = null），调用方的判断和报错文案不用改。
 * 给 worker 里跑得久的子进程用（装依赖、停验证服务），不卡事件循环。stdin 立刻关掉，和 spawnSync 不传 input 一样读到即 EOF。
 */

import { spawn } from 'node:child_process'

import { killGroup, trackGroup } from './lark-process-group.mjs'

const syncLikeError = (file, code) => Object.assign(new Error(`spawn ${file} ${code}`), { code })

// killSignal：超时用什么信号停（缺省 SIGTERM，和 spawnSync 一样）。不理会 SIGTERM 的程序（原生 tsc）要给 SIGKILL，否则超时到了它照跑、这里要等它自己跑完才返回。
// 子进程自成一个进程组（detached），超时给整组发信号（lib/lark-process-group）：vitest 的 fork worker、pnpm 的子进程不会在父进程被停后成孤儿
// 一直占着内存（12-09 九个孤儿 vitest worker 吃掉 24GB）；SIGTERM 停不住的，过 KILL_GRACE_MS 整组 SIGKILL。
const KILL_GRACE_MS = 5_000
export const spawnResult = (file, args, { cwd, env, timeout = 0, maxBuffer = 1024 * 1024, killSignal = 'SIGTERM' } = {}) => new Promise((resolve) => {
  let child
  try {
    // execFile 不认 detached（实测进程组还是父进程的），所以直接 spawn、自己收输出 / 计超时 / 管上限。
    child = spawn(file, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
  } catch (error) {
    resolve({ status: null, signal: null, stdout: '', stderr: '', error })
    return
  }
  const out = { stdout: '', stderr: '' }
  const size = { stdout: 0, stderr: 0 } // 和 spawnSync 一样按每路输出各自算上限
  let failure = null // 'ETIMEDOUT' | 'ENOBUFS'
  let spawnError = null
  let settled = false
  const stop = (code, signal) => {
    if (failure) return
    failure = code
    killGroup(child, signal)
    if (signal !== 'SIGKILL') setTimeout(() => killGroup(child, 'SIGKILL'), KILL_GRACE_MS).unref()
  }
  const collect = (key) => (chunk) => {
    const text = String(chunk)
    size[key] += Buffer.byteLength(text)
    if (size[key] > maxBuffer) {
      out[key] += text.slice(0, Math.max(0, text.length - (size[key] - maxBuffer)))
      stop('ENOBUFS', 'SIGTERM')
      return
    }
    out[key] += text
  }
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', collect('stdout'))
  child.stderr.on('data', collect('stderr'))
  const timer = timeout > 0 ? setTimeout(() => stop('ETIMEDOUT', killSignal), timeout) : null
  const finish = (code, signal) => {
    if (settled) return
    settled = true
    clearTimeout(timer) // 补刀不取消：子进程退了、不理 SIGTERM 又没攥着管道的孙进程还在组里，到点照样 SIGKILL
    if (failure) return resolve({ status: null, signal: signal || null, ...out, error: syncLikeError(file, failure) })
    if (spawnError) return resolve({ status: null, signal: null, ...out, error: spawnError }) // 起不来（ENOENT 等）
    if (signal) return resolve({ status: null, signal, ...out }) // 被别人用信号杀掉：spawnSync 也只给 signal、不给 error
    resolve({ status: code, signal: null, ...out })
  }
  child.on('error', (error) => {
    spawnError = error
    if (!child.pid) finish(null, null) // 没起来不保证还有 close
  })
  child.on('close', finish)
  trackGroup(child) // 本进程（worker）退出时整组杀：detached 之后不再跟着 launchd 停服务一起走
  child.stdin?.on('error', () => {})
  child.stdin?.end()
})
