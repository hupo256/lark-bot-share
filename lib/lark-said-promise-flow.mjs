/**
 * aven 亲口许的下文（aven 12-09 E1，纯逻辑与口径见 lib/lark-said-promise.mjs）——gateway 侧两步，都不调模型、不调接口：
 *   · noteSaidPromise：观察账刚记下他在群里说的一句（lib/lark-ingest observeForTwin），被回的那条从本地消息镜像读（lib/lark-msg-mirror），
 *     过结构预筛就建一条读法系统任务（commandType said_promise）交给 worker（lib/lark-said-promise-read）；同一条只建一次（任务 id 去重）。
 *   · landSaidPromise：worker 回写 done（lark-gateway onStatus）时照读法登记——许了要等、带事项键的，调 lib/lark-twin-owes registerWorkAfter，
 *     drafted 是被回的那条（等到了从他的账号回在它下面）；读成在催某张开着的单（chase）的，把被 @ 的人记进那张单的被等的人。
 *     读法由模型读过一次，这里只照字段走、不重判。
 * 任何异常吞掉（记账 / 登记失败不挡消息处理）。
 */
import { i18nKeyChecker } from './lark-i18n-keys.mjs'
import { mirrorLookup } from './lark-msg-mirror.mjs'
import { personName } from './lark-people-directory.mjs'
import { SAID_PROMISE_COMMAND_TYPE, buildSaidPromiseTask, prefilterSaid, saidPromiseEnabled, saidPromiseTaskId, saidTargetIdOf, saidTargetOfMirror } from './lark-said-promise.mjs'
import { registerWorkAfter } from './lark-twin-owes.mjs'
import { appendWaitLog, openWaitMatches, subjectsOfWait } from './lark-subject-waits.mjs'
import { subjectId } from './lark-subject-keys.mjs'
import { isParked } from './lark-task-status.mjs'
import { waitsFrom, waitsOf } from './lark-people.mjs'
import { owesOf } from './lark-work-order.mjs'

const brief = (error) => String(error?.message || error).slice(0, 160)

/** 被回的那条（本地镜像；没有返回 null）。名字镜像里没有就查名录。 */
export const saidTargetOf = ({ record, config = {}, deps = {} }) => {
  const id = saidTargetIdOf(record)
  if (!id) return null
  const row = (deps.lookup || mirrorLookup({ chatId: record.chatId }))(id)
  const target = saidTargetOfMirror(row)
  if (!target) return null
  return target.senderName || !target.sender ? target : { ...target, senderName: (deps.personName || personName)(target.sender, { config }) }
}

/** 他还开着的许诺单 → 给读法看的摘要（最新几张，登记在这句之前的）。纯函数（store 只读）。 */
export const openWaitsBrief = ({ store, atMs = Date.now(), names = {} }) => openWaitMatches({ store, atMs }).map(({ wait }) => ({
  id: wait.id,
  todo: String(wait.sessionWait?.resume?.owes?.todo || wait.sessionWait?.item || wait.summary || '').slice(0, 120),
  what: wait.sessionWait?.resume?.owes?.waitFor?.what || null,
  subjects: subjectsOfWait(wait).map(subjectId),
  chatName: wait.chatName || null,
  asker: names[wait.sessionWait?.origin?.askerId] || wait.sessionWait?.resume?.drafted?.senderName || null,
}))

/**
 * 观察账记下 said 后调（gateway）。返回 { scheduled, reason, taskId? }。
 * deps：lookup（镜像查找器）、isI18nKey、personName、now——单测注入。
 */
export const noteSaidPromise = ({ record, config = {}, store, deps = {} }) => {
  try {
    if (!store || !record || !saidPromiseEnabled(config)) return { scheduled: false, reason: 'off' }
    if (record.kind !== 'said') return { scheduled: false, reason: 'not_said' }
    const id = saidPromiseTaskId(record.messageId)
    if (store.has(id)) return { scheduled: false, reason: 'seen', taskId: id }
    const now = deps.now ?? Date.now()
    const target = saidTargetIdOf(record) ? saidTargetOf({ record, config, deps }) : null
    const isI18nKey = deps.isI18nKey || i18nKeyChecker({ now })
    const openWaits = record.mentions?.length ? openWaitsBrief({ store, atMs: Date.parse(record.at || '') || now }) : []
    const filtered = prefilterSaid({ record, target, principal: config.notifyOpenId, botOpenId: config.botOpenId || null, isI18nKey, openWaits, now })
    if (!filtered.pass) return { scheduled: false, reason: filtered.reason }
    const chatName = record.chatName || config.chatNames?.[record.chatId] || null
    const task = store.upsert(buildSaidPromiseTask({ config, record, target, candidates: filtered.candidates, chased: filtered.chased, openWaits: filtered.chased.length ? openWaits : [], promise: filtered.promise, chatName, now }))
    console.log(`[lark-gateway] aven 亲口说的一句（${record.messageId}${record.source === 'search' ? '，bot 不在的群' : ''}）${filtered.promise ? `回在 ${target.senderName || target.sender} 那条下、带事项键 ${filtered.candidates.length} 个` : ''}${filtered.chased.length ? ` @ 了 ${filtered.chased.map((m) => m.name || m.id).join('、')}、他有开着的单 ${openWaits.length} 张` : ''}：建读法任务 ${task.id}`)
    return { scheduled: true, reason: null, taskId: task.id }
  } catch (error) {
    console.warn(`[lark-gateway] aven 亲口许的下文：预筛 / 建任务失败（忽略）：${brief(error)}`)
    return { scheduled: false, reason: 'error' }
  }
}

/**
 * worker 回写读法任务的状态后调（lark-gateway onStatus）：done 且读法是「许了要等、带事项键」才登记。返回 registerWorkAfter 的结果或 null。
 * owes 在这里按任务上记的候选再收口一次（回写走了一趟 HTTP，规整只核格式）；不重读、不改读法。
 */
export const landSaidPromise = async ({ status, task, config = {}, store, deps = {} }) => {
  if (task?.commandType !== SAID_PROMISE_COMMAND_TYPE || status !== 'done') return null
  try {
    const reading = task.outcome?.saidPromise
    const spec = task.saidPromise
    if (reading?.chase) noteSaidChase({ store, spec, waitId: reading.chase, now: deps.now ?? Date.now() })
    if (!reading?.register || !spec?.drafted?.id) return null
    const owes = owesOf(reading.owes, { subjectCandidates: spec.candidates || [] })
    if (!owes || owes.when !== 'after' || !owes.waitFor?.subjects?.length) return null
    const drafted = { ...spec.drafted, owes }
    const out = await (deps.registerWorkAfter || registerWorkAfter)({ config, store, drafted, owes })
    console.log(`[lark-gateway] aven 亲口许的下文（${spec.said?.messageId}）：${out?.existing ? '被回的那条已有在等单' : '登记在等'} ${out?.waitId}`)
    return out
  } catch (error) {
    console.warn(`[lark-gateway] aven 亲口许的下文：登记在等失败（忽略）：${brief(error)}`)
    return null
  }
}

/**
 * 读成在催某张开着的单（chase）：被 @ 的人记进那张单的被等的人（对方回了、冲着他，按「被等的人说的」认到它，lib/lark-subject-waits subjectWaitMatches），
 * 记一笔「aven 在哪儿找谁要」（原提问人追问时照实答还在等谁）。单已经结了、或 id 不是摆给它看过的，不动。返回改后的单或 null。
 */
export const noteSaidChase = ({ store, spec, waitId, now = Date.now() }) => {
  try {
    const offered = (spec?.openWaits || []).some((w) => w.id === waitId)
    const wait = offered ? store.get?.(waitId) : null
    const chased = spec?.chased || []
    if (!wait || !isParked(wait.status) || !chased.length) return null
    const known = new Set(waitsOf(wait).map((w) => w.openId))
    const added = waitsFrom({ mentions: chased.filter((m) => !known.has(m.id)).map((m) => ({ openId: m.id, name: m.name })), item: wait.sessionWait?.item || '', messageId: spec.said?.messageId || null, now })
    wait.waits = [...(Array.isArray(wait.waits) ? wait.waits : []), ...added]
    const where = spec.said?.chatName ? `「${spec.said.chatName}」` : '别的群'
    appendWaitLog(wait, { at: new Date(now).toISOString(), from: 'said', source: 'said_chase', verdict: 'chase', evidence: `aven 在${where}找 ${chased.map((m) => m.name || m.id).join('、')} 要：${String(spec.said?.text || '').replace(/\s+/g, ' ').slice(0, 80)}`, ref: spec.said?.messageId || null })
    store.upsert(wait)
    console.log(`[lark-gateway] aven 在${where}催人（${spec.said?.messageId}）：${chased.map((m) => m.name || m.id).join('、')} 记进在等单 ${wait.id} 的被等的人`)
    return wait
  } catch (error) {
    console.warn(`[lark-gateway] aven 去催人：记进在等单失败（忽略）：${brief(error)}`)
    return null
  }
}
