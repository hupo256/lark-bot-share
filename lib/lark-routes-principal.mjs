/**
 * 负责人私信会话的动作接口（POST /lark/principal/<动作>，命令行 scripts/lark-dm.mjs；动作在 lib/lark-principal-actions）。
 * 一律带 asTask：会话正在办的那条私信的单。核它确实是 aven 自己发来的私信、正在跑，才动手——群里 / 别人私聊来的单，
 * 和替他建的系统单（分身旁观、日报…也写 fromPrincipal + p2p）都不能借这个口子拿负责人的权限。不满足 403。
 * 网关密钥在 lib/lark-routes 对所有 POST 统一核过。
 */
import { runPrincipalAction } from './lark-principal-actions.mjs'

export const PRINCIPAL_ROUTE = /^\/lark\/principal\/([a-z-]+)$/

const CODE_STATUS = Object.freeze({ bad_request: 400, forbidden: 403, not_found: 404 })

/** 这张单能不能拿来动手：能返回 null，不能返回原因。只看结构。纯函数。 */
export const asTaskRefusal = (task) => {
  if (!task) return '没有这张单'
  if (task.source !== 'lark') return '不是飞书消息来的单'
  if (task.fromPrincipal !== true) return '不是负责人发起的'
  if (task.chatType !== 'p2p') return '不是私信'
  if (task.onBehalf) return '是替他接的别人的话'
  if (task.status !== 'running') return `没在跑（${task.status}）`
  return null
}

/** 返回 { status, body }。动作没做成一律非 2xx，body 带 ok=false + code + reason。 */
export const handlePrincipalAction = async ({ config, store, action, body = {}, deps = {} }) => {
  const asTask = body.asTask ? store.get(String(body.asTask)) : null
  const refusal = body.asTask ? asTaskRefusal(asTask) : '没带 asTask'
  if (refusal) {
    console.warn(`[lark-gateway] 负责人动作 ${action} 拒了：asTask=${body.asTask || '-'} ${refusal}`)
    return { status: 403, body: { ok: false, code: 'forbidden', reason: `asTask 不能用：${refusal}` } }
  }
  const out = await runPrincipalAction({ action, config, store, asTask, body, deps })
  return { status: out.ok ? 200 : CODE_STATUS[out.code] || 409, body: out }
}
