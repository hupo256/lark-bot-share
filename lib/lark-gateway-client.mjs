/**
 * Lark Worker 与本地 Gateway 的 HTTP 客户端层：统一注入共享密钥头、对幂等请求做瞬时错误重试，
 * 并用 createGatewayClient 把 worker 用到的各条任务 API 封成一组绑定 gatewayUrl 的方法。
 */

import { secretHeaders } from './lark-config.mjs'
import { createReportOutbox, reportErrorKindOf } from './lark-report-outbox.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const TRANSIENT_GATEWAY_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET'])

const isTransientGatewayError = (error) =>
  TRANSIENT_GATEWAY_CODES.has(error?.code) ||
  TRANSIENT_GATEWAY_CODES.has(error?.cause?.code) ||
  (error instanceof TypeError && /fetch failed/i.test(error.message))

// 本地 Gateway 偶发 ECONNRESET 时，仅幂等请求可自动重试；claim/next 绝不重试，避免响应丢失后重复领取。
export const requestJson = async (
  gatewayUrl,
  path,
  options = {},
  { fetchImpl = fetch, sleepImpl = sleep } = {},
) => {
  const { retryTransient = false, ...fetchOptions } = options
  const attempts = retryTransient ? 3 : 1
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(`${gatewayUrl}${path}`, {
        ...fetchOptions,
        headers: {
          'Content-Type': 'application/json',
          ...secretHeaders(),
          ...(fetchOptions.headers || {}),
        },
      })

      if (!response.ok) {
        throw new Error(`${fetchOptions.method || 'GET'} ${path} failed: ${response.status} ${await response.text()}`)
      }
      return response.json()
    } catch (error) {
      if (attempt === attempts || !isTransientGatewayError(error)) throw error
      console.warn(`[lark-worker] Gateway 瞬时连接失败，重试 ${attempt}/${attempts - 1}：${path} (${error.cause?.code || error.code || error.message})`)
      await sleepImpl(attempt * 150)
    }
  }
}

// 绑定单个 gatewayUrl，暴露 worker 调度/回写用到的一组任务 API。
// 写请求（status）走 reliable（幂等重试）；claim/next 用非重试 request（避免重复领取）。
// reportOutboxDir：给了就把「网关没接住的终态回报」落盘重发（lib/lark-report-outbox），updateTask 返回 { ok, queued: true }，调用方见到 queued
// 不再读状态 / 补报 failed（lib/lark-task-runner）。不给（--once、单测）照旧直接抛。
export const createGatewayClient = (gatewayUrl, { reportOutboxDir = null } = {}) => {
  const request = (path, options) => requestJson(gatewayUrl, path, options)
  const reliableRequest = (path, options = {}) => requestJson(gatewayUrl, path, { ...options, retryTransient: true })
  const postStatus = (taskId, body) => reliableRequest(`/lark/tasks/${encodeURIComponent(taskId)}/status`, { method: 'POST', body: JSON.stringify(body) })
  const reportOutbox = reportOutboxDir ? createReportOutbox({ dir: reportOutboxDir, send: (record) => postStatus(record.taskId, record.body) }) : null

  const listTasks = async () => {
    const { tasks = [] } = await reliableRequest('/lark/tasks')
    return tasks
  }

  return {
    request,
    reliableRequest,
    listTasks,
    // scopeRequest：范围契约越界时的待批准请求，gateway 持久化到 task.scopeRequest，供续跑时转成批准记录。
    // outcome：结构化结果（summary / blockers / report / 分支 / 改了几个文件…），网关出口只读它说人话（11-01 对话层）。
    // 终态（running 以外）网关没接住（连不上 / 408 / 5xx 网关错误）且开了落盘：落盘待重发、返回 { ok: true, queued: true }，不抛。
    updateTask: async (taskId, status, result, executor, epoch, owner, branch, { noChangeReason, scopeRequest, outcome } = {}) => {
      const body = { status, result, aiExecutor: executor, epoch, owner, branch, noChangeReason, scopeRequest, outcome }
      try {
        return await postStatus(taskId, body)
      } catch (error) {
        if (!reportOutbox || status === 'running' || reportErrorKindOf(error) !== 'retry') throw error
        reportOutbox.enqueue({ taskId, epoch, status, body, error })
        return { ok: true, queued: true }
      }
    },
    reportOutbox,
    resolveIntake: (taskId, { epoch, classification, error, docProject, failure } = {}) =>
      reliableRequest(`/lark/tasks/${encodeURIComponent(taskId)}/intake`, {
        method: 'POST',
        body: JSON.stringify({ epoch, classification, error, ...(docProject ? { docProject } : {}), ...(failure ? { failure } : {}) }),
      }),
    // 按 id 取（GET /lark/tasks/:id）：取消监控每秒调一次，不能再拉全量 dump 再 find。404 → undefined（与旧语义一致）。
    getTask: async (taskId) => {
      try {
        return (await reliableRequest(`/lark/tasks/${encodeURIComponent(taskId)}`)).task
      } catch (error) {
        if (/failed: 404\b/.test(String(error?.message))) return undefined
        throw error
      }
    },
    // 续租：worker 在跑时每 leaseMs/3 调一次；409 表示 epoch 已变（本次执行被作废），返回 { ok:false } 不抛。
    heartbeatTask: async (taskId, epoch) => {
      try {
        return await reliableRequest(`/lark/tasks/${encodeURIComponent(taskId)}/heartbeat`, { method: 'POST', body: JSON.stringify({ epoch }) })
      } catch (error) {
        if (/failed: 409\b/.test(String(error?.message))) return { ok: false, code: 409, error: String(error.message).slice(0, 160) }
        throw error
      }
    },
    getNextPendingTask: async () => (await request('/lark/tasks/next', { method: 'POST' })).task,
    claimTask: async (taskId) => (await request(`/lark/tasks/${encodeURIComponent(taskId)}/claim`, { method: 'POST' })).task,
    // 优雅退出时交还在跑任务：让 gateway 把该 running 任务重置回 queued（epoch++），重启后的 worker 立刻重领。
    // 用 reliableRequest 带瞬时重试——退出瞬间 gateway 可能也在重启，值得多试几次。
    releaseTask: (taskId) => reliableRequest(`/lark/tasks/${encodeURIComponent(taskId)}/release`, { method: 'POST' }),
    // 长轮询「有活了」（lib/lark-work-signal）：不重试，失败由 createWorkWaiter 退回超时等待。
    waitForWork: ({ since = null, timeoutMs, signal } = {}) =>
      request(`/lark/work/wait?${new URLSearchParams({ ...(since == null ? {} : { since: String(since) }), timeoutMs: String(timeoutMs) })}`, { signal }),
    // 可领取任务（queued/received）按创建时间升序，供调度器挑选
    listClaimable: async () =>
      (await listTasks())
        .filter((item) => item.status === 'queued' || item.status === 'received')
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)),
    // bug 表 poller 用：新记录入队 / QA 验退开新一轮。两者共用同一 body 形状，仅 endpoint 不同。
    // 与原 poller 实现保持一致：不重试（幂等性靠 store.upsert/reopenFromQaReturn 兜底，但避免引入行为变化）。
    enqueueTask: (body) => request('/lark/tasks', { method: 'POST', body: JSON.stringify(body) }),
    reopenTask: (recordId, body) =>
      request(`/lark/tasks/${encodeURIComponent(recordId)}/reopen`, { method: 'POST', body: JSON.stringify(body) }),
    // 挂起的 bug 单表里有人更新了（lib/lark-bug-record-watch）：带着「更新了什么」续跑，同终端 lark-bot resume。
    // 挂起的 bug 单表里已转走 / 已结（lib/lark-bug-record-watch planLeftTableClosure）：同终端 lark-bot close，只改状态不发卡。
    closeTask: (taskId, body) =>
      request(`/lark/tasks/${encodeURIComponent(taskId)}/close`, { method: 'POST', body: JSON.stringify(body) }),
    resumeTask: (taskId, body) =>
      request(`/lark/tasks/${encodeURIComponent(taskId)}/resume`, { method: 'POST', body: JSON.stringify(body) }),
  }
}

export { sleep }
