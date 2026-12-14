// 前置意图分类失败怎么重试。失败属于哪一类只问 lib/lark-ai-outage 的 intakeFailureKindOf（worker 认完带过来的 failure.kind 优先），这里不认错误原文：
//   · 掉线类（登录失效 / 额度用完 / 模型不可用 / 断网、网关出错，aven 12-09 R5）：整条线路的事，放回 received、按 OUTAGE_WAIT_STEPS_MS 退避，
//     重试到恢复为止——不计 retries、不落 intake_failed、不私信（连续 30 分钟调不通由 lib/lark-routes-intake 私信一次）。
//     intake.outage 记这一条的掉线（几点起、哪种、哪条线路、第几次）：恢复后补判据它带上「现在」（前台提示 + 落地前核这一串）。
//   · 这一条自己超时（前台起不来 / 跑超时）：放回 received 按 INTAKE_RETRY_DELAYS_MS 重试，用完次数才算失败（livesite 教训 #37）。
//   · 其余（输出读不了、结构不对）：不重试，落 intake_failed。
import { OUTAGE_KINDS, OUTAGE_WAIT_STEPS_MS, intakeFailureKindOf } from './lark-ai-outage.mjs'

export const INTAKE_RETRY_DELAYS_MS = [60_000, 180_000]

const isOutageKind = (kind) => typeof kind === 'string' && Object.hasOwn(OUTAGE_KINDS, kind)

// 该重试 → 返回要合并进任务的字段；不该重试（不是掉线 / 超时，或超时次数用完）→ null。
// kind / line：worker 回写带的 failure（lib/lark-intake-stage）；没带（旧格式）按原文认。
export const planIntakeRetry = (task, error, { kind = null, line = null, now = Date.now() } = {}) => {
  if (!error) return null
  const failure = isOutageKind(kind) || kind === 'timeout' ? kind : intakeFailureKindOf(error)
  const lastError = String(error).slice(0, 300)
  const base = { status: 'received', claimedAt: null, updatedAt: new Date(now).toISOString() }
  if (isOutageKind(failure)) {
    const prev = task.intake?.outage || null
    const attempts = (prev?.attempts || 0) + 1
    const notBefore = new Date(now + OUTAGE_WAIT_STEPS_MS[Math.min(attempts - 1, OUTAGE_WAIT_STEPS_MS.length - 1)]).toISOString()
    const outage = { kind: failure, line: line || prev?.line || null, since: prev?.since || base.updatedAt, attempts }
    return { ...base, intake: { ...task.intake, lastError, notBefore, outage } }
  }
  const retries = task.intake?.retries || 0
  if (failure !== 'timeout' || retries >= INTAKE_RETRY_DELAYS_MS.length) return null
  const notBefore = new Date(now + INTAKE_RETRY_DELAYS_MS[retries]).toISOString()
  return { ...base, intake: { ...task.intake, retries: retries + 1, lastError, notBefore } }
}

// 掉线恢复后补判发现已经不用处理（aven 12-09 R5，lib/lark-routes-intake 判的）：这期间负责人已经在这一串回了（principal_answered）/ 这条已经答过（answered）。
// 这一轮分类结果不落地，直接结成 ignored、记原因（intake.staleReplay）；只收正在等分类回写的那一代，别的一律 409。改了才 persist。
export const dropStaleReplay = (task, { epoch = null, reason, persist = () => {}, now = Date.now() } = {}) => {
  if (!task || task.status !== 'running' || !task.intake?.required) return { ok: false, code: 409, error: 'task is not awaiting intake classification' }
  if (epoch != null && Number(epoch) !== (task.epoch || 0)) return { ok: false, code: 409, error: `stale epoch: got ${epoch}, current ${task.epoch || 0}` }
  const at = new Date(now).toISOString()
  Object.assign(task, {
    status: 'ignored',
    claimedAt: null,
    intake: { ...task.intake, required: false, resolvedAt: at, staleReplay: reason },
    result: `掉线恢复后补判：${reason === 'principal_answered' ? '这期间负责人已经在这一串回了' : '这条已经答过了'}，不再处理`,
    updatedAt: at,
  })
  persist(task)
  return { ok: true, task }
}

// 分类中被并入了话题补充（lark-intake-ack mergeThreadSupplement 标的 intake.reclassify，11-03 静态 review R7）：worker 拿旧正文算的
// 结果作废（成功 / 报错都一样），放回 received 立刻可领、带着补充重分类一次。不换代（没在执行代码）、不计瞬时重试次数。
// 标了才改任务、持久化并返回 resolveIntake 的结果；没标返回 null。
export const planReclassify = (task, { persist = () => {}, now = Date.now() } = {}) => {
  if (task?.intake?.reclassify !== true) return null
  delete task.intake.reclassify
  task.intake.notBefore = null
  task.status = 'received'
  task.claimedAt = null
  task.updatedAt = new Date(now).toISOString()
  persist(task)
  return { ok: true, actionable: false, retried: true, reclassify: true, task }
}
// 领取时清残留标记：标记只指「领走之后又并入了补充」，这次领取读的就是最新正文。
export const clearReclassify = (task) => {
  if (task?.intake?.reclassify) delete task.intake.reclassify
}

// 分类结果回来、还没落地时，这一串里读完之后又有人说了话（aven 11-23「不等」；有没有新消息只问出口 lib/lark-group-exit preSendCheck）：
// 把新消息并进正文、标 reclassify（上面 planReclassify 接着把这轮结果作废、放回重分类）。最多重判 max 次，之后照落地——
// 不管重不重判，这几条都记成「看过了」（freshSeenUntil / freshIds），出口发话时不再为它们拦。改了任务返回 true（调用方持久化）。
export const planFreshRejudge = (task, { fresh = [], newestAt = null, max = 2, timeOf = (ms) => new Date(ms).toTimeString().slice(0, 5) } = {}) => {
  if (!task?.intake || !fresh.length) return false
  const rounds = task.intake.rejudged || 0
  task.freshSeenUntil = Math.max(Number(task.freshSeenUntil) || 0, Number(newestAt) || 0)
  task.freshIds = [...(task.freshIds || []), ...fresh.map((item) => item.messageId)].slice(-50)
  if (rounds >= max) return true
  const lines = fresh.map((item) => `【话题补充 ${timeOf(item.at)}】${item.sender ? `${item.sender}：` : ''}${item.text || '（附件）'}`)
  task.text = `${task.text || ''}\n\n${lines.join('\n')}`.trim()
  task.intake.rejudged = rounds + 1
  task.intake.reclassify = true
  return true
}

// 人工 retry 分类失败的单（intake_failed，aven 12-01）：放回待分类重读，不进执行队列。
// 落 intake_failed 时 applyIntakeClassification 已把 intake.required 写成 false——不恢复的话 worker 领到就当正式任务、拿空契约开工（12-01 修）。
// 换代走 store 的 requeueTask（epoch++、清挂起回执、记新一轮），再改回 received：上一次分类的迟到回写 / 幂等重放按 epoch 被 409 挡掉。
// 上次的分类结果 / 报错清掉（resolveIntake 的幂等判断看 resolvedAt + classification / error），报错留进 lastError 备查（同瞬时重试的字段）。
export const reopenIntakeForRetry = (task, { requeueTask, now = Date.now() }) => {
  requeueTask(task, now, { newRound: true })
  const { classification: _classification, error, resolvedAt: _resolvedAt, waitReply: _waitReply, ...intake } = task.intake || {}
  task.status = 'received'
  task.intake = { ...intake, required: true, retries: 0, notBefore: task.requeuedAt, lastError: error ? String(error).slice(0, 300) : intake.lastError || null }
  delete task.error
  return task
}
