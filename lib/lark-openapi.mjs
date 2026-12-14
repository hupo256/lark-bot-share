/**
 * 进程内直调飞书开放平台（感知层，aven 11-21 快准省第 1 步）：取消息元数据、下附件不再一次起一个 lark-cli 子进程。
 *
 * 实测（11-21，同一条消息）：lark-cli `+messages-mget` 5.1 秒（它顺带展开话题回复、补表情回应），直调 `GET /im/v1/messages/mget` 0.5 秒；
 * 下一张图 lark-cli 1.1 秒、直调 0.5 秒，字节一致。只用应用身份（tenant_access_token，与 lark-cli bot 身份同一个应用、同一份令牌缓存，
 * lib/lark-tenant-token），不碰用户身份。
 *
 * 只放「结构化、不需要渲染」的接口：消息正文的可读渲染（post / 卡片 → 文本）仍以 lark-cli 为准（本地镜像存的就是长连接里 lark-cli 渲染好的正文），
 * 这里取的是「有哪些消息、谁发的、撤回了没有、在不在话题里」（列消息 / mget，带发送人名字），以及附件二进制。
 * 令牌没开（没放 secret / 单测进程）时 enabled() 为 false，调用方照旧走 lark-cli。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { createTenantTokenProvider, TOKEN_INVALID_CODES } from './lark-tenant-token.mjs'

export const OPENAPI_TIMEOUT_MS = Number(process.env.LARK_OPENAPI_TIMEOUT_MS || 15_000)
// 同时在飞的请求上限：一条 @ 群里之前的最多 8 张图 + 4 个文件，再加本条 / 引用 / 话题里的和两批 mget；实测 6 个时 11 张图要 3 秒。
export const OPENAPI_MAX_CONCURRENT = 10
export const MGET_BATCH = 50

// 单测进程里永远不开（同 lark-cli：开发机 shell 里恰好有 secret 也不真去调）。
const defaultProvider = createTenantTokenProvider(process.env.NODE_TEST_CONTEXT ? { settings: null } : {})

// 简单的并发闸：超过 max 的排队，先来先跑。
export const createLimiter = (max = OPENAPI_MAX_CONCURRENT) => {
  let active = 0
  const queue = []
  const next = () => {
    if (active >= max || !queue.length) return
    active += 1
    const { fn, resolve, reject } = queue.shift()
    Promise.resolve().then(fn).then(resolve, reject).finally(() => {
      active -= 1
      next()
    })
  }
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject })
    next()
  })
}

// tokenProvider / fetchImpl 可注入（单测）。请求失败一律返回 { ok:false, reason }，不抛。
export const createOpenApi = ({ tokenProvider = defaultProvider, fetchImpl = (...args) => fetch(...args), timeoutMs = OPENAPI_TIMEOUT_MS, limit = createLimiter() } = {}) => {
  const enabled = () => Boolean(tokenProvider.enabled?.() && tokenProvider.host?.())
  // 令牌无效（99991663 / 99991661）：作废缓存换新令牌重试一次，冷却规则同 lark-cli（lib/lark-tenant-token）。
  const request = async (path, { binary = false } = {}) => {
    const host = tokenProvider.host?.()
    if (!host) return { ok: false, reason: '没开进程内直调（没有应用令牌）' }
    const once = async (grant) => {
      const response = await fetchImpl(`${host}${path}`, { headers: { authorization: `Bearer ${grant.token}` }, signal: AbortSignal.timeout(timeoutMs) })
      const type = response.headers?.get?.('content-type') || ''
      if (binary && response.ok && !type.includes('application/json')) return { ok: true, bytes: Buffer.from(await response.arrayBuffer()) }
      const payload = await response.json().catch(() => null)
      if (response.ok && payload?.code === 0) return { ok: true, data: payload.data || {} }
      return { ok: false, code: payload?.code ?? null, reason: `HTTP ${response.status} code=${payload?.code ?? '?'}${payload?.msg ? ` ${String(payload.msg).slice(0, 120)}` : ''}` }
    }
    return limit(async () => {
      try {
        const grant = await tokenProvider.acquire()
        if (!grant) return { ok: false, reason: '取不到应用令牌' }
        const first = await once(grant)
        if (first.ok || !TOKEN_INVALID_CODES.has(Number(first.code)) || tokenProvider.canRetryInvalid?.() === false) return first
        tokenProvider.invalidate(grant.token)
        const fresh = await tokenProvider.acquire()
        const retried = fresh ? await once(fresh) : first
        if (!retried.ok && TOKEN_INVALID_CODES.has(Number(retried.code))) tokenProvider.markStillInvalid?.()
        return retried
      } catch (error) {
        return { ok: false, reason: String(error?.message || error).slice(0, 160) }
      }
    })
  }

  // 批量取消息元数据（带发送人名字）：返回 Map<message_id, 原始 item>；某批失败那批就没有（调用方当「没核实」处理）。
  const mgetMessages = async (ids = []) => {
    const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.startsWith('om_')))]
    const batches = []
    for (let index = 0; index < unique.length; index += MGET_BATCH) batches.push(unique.slice(index, index + MGET_BATCH))
    const results = await Promise.all(batches.map((batch) => request(`/open-apis/im/v1/messages/mget?with_sender_name=true&${batch.map((id) => `message_ids=${encodeURIComponent(id)}`).join('&')}`)))
    const items = new Map()
    let failed = 0
    for (const result of results) {
      if (!result.ok) failed += 1
      for (const item of result.data?.items || []) if (item?.message_id) items.set(item.message_id, item)
    }
    return { items, failed, batches: batches.length }
  }

  // 列一页消息（带发送人名字），新的在前：container = chat（群里的主消息，话题回复不在里面）/ thread（一个话题，含首条）。
  // 时间是毫秒，接口按秒；返回 { ok, items, hasMore, pageToken, reason }。
  const listMessages = async ({ container, containerId, startMs = null, endMs = null, pageToken = null, pageSize = 50 }) => {
    const query = [
      `container_id_type=${container}`, `container_id=${encodeURIComponent(containerId)}`, 'sort_type=ByCreateTimeDesc', `page_size=${pageSize}`, 'with_sender_name=true',
      ...(startMs ? [`start_time=${Math.floor(startMs / 1000)}`] : []), ...(endMs ? [`end_time=${Math.ceil(endMs / 1000)}`] : []), ...(pageToken ? [`page_token=${encodeURIComponent(pageToken)}`] : []),
    ].join('&')
    const result = await request(`/open-apis/im/v1/messages?${query}`)
    if (!result.ok) return { ok: false, items: [], hasMore: false, pageToken: null, reason: result.reason }
    return { ok: true, items: result.data.items || [], hasMore: Boolean(result.data.has_more), pageToken: result.data.page_token || null }
  }

  // 下载消息里的图片 / 文件到 outPath（同 lark-cli +messages-resources-download：GET /im/v1/messages/:id/resources/:key?type=）。
  const downloadResource = async ({ messageId, key, type, outPath }) => {
    const result = await request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}?type=${type === 'file' ? 'file' : 'image'}`, { binary: true })
    if (!result.ok) return result
    if (!result.bytes) return { ok: false, reason: '返回的不是文件内容' }
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, result.bytes)
    return { ok: true, size: result.bytes.length }
  }

  return { enabled, request, mgetMessages, listMessages, downloadResource }
}

export const openApi = createOpenApi()
