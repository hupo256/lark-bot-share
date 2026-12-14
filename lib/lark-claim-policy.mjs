/**
 * worker 领任务的放行口径（aven 11-02「排空 / 自修期间照样分类和答疑」）。纯函数，不碰 IO（电源态由 lib/lark-power 采好传进来）。
 *
 * 原来排空重启、自修工单期间一律不领任务，连分类都停：11-02 真机一条 @bot 赶上排空，45 秒才回固定句、232 秒才领到。
 * 现在分三档：
 *   all     正常：什么都领。
 *   light   只领「轻活」——前置分类 + 只读任务（答疑 / 无页面工具的实测 / 日报），改代码、运维、起 dev 的实测都不领。
 *           自修工单在跑时一直是这一档（自修在 lark-bot 自己的 worktree 里改代码跑测试，和业务仓的只读任务互不相干）；
 *           排空开始后的头 DRAIN_LIGHT_WINDOW_MS 也是这一档。
 *   intake  只领前置分类（几秒一条）和分身判断（12-02 起在代答主路上）：排空超过窗口后，或后台自检在跑（aven 11-26：自检两分多钟，原来整个主循环停住，
 *           赶上的 @bot 排队 2–4 分钟才分类；现在自检放后台，期间只接分类，绿了等这几条分类跑完再重启）。
 *           只读答疑动辄几分钟，排空里一直接会让重启迟迟等不到「0 在飞」。
 *   woke    合盖刚半醒（aven 11-26）：照 intake 只领分类。Power Nap 半醒只有十几秒（pmset 11-20～26：305 次，p90 22 秒），
 *           11-26 一单 bug 分诊就是半醒时领到、随即睡过去，30 分钟硬超时判失败。分类几秒一条、睡过去也由 lib/lark-ai-sleep-gate
 *           等醒了续会话，照领；改码 / 答疑 / 实测等醒稳了再领。只在本来是 all / light 时换成这一档。
 *   paused  模型额度用完（lib/lark-ai-quota，11-29）：分类也要模型，什么都不领，到恢复时刻自动回来；在飞的由执行器原地等额度续会话。
 *   none    已发起 restart、等 SIGTERM：什么都不领（领了也会马上被优雅退出交还）。
 */

export const DRAIN_LIGHT_WINDOW_MS = 3 * 60_000

export const CLAIM_MODES = Object.freeze(['all', 'light', 'intake', 'woke', 'paused', 'none'])

// 醒来多久算醒稳：半醒 p99 24 秒，留到 90 秒。
export const WAKE_HOLD_MS = Math.max(0, Number(process.env.LARK_CLAIM_WAKE_HOLD_MS ?? 90_000))

/**
 * 是不是合盖半醒（lib/lark-power sampleWakeState 采的）：判据是「刚睡醒」，不是「盖子合着」——
 *   盖子开着：不是（开盖照常领，一点不拖）。
 *   合着、醒来不到 holdMs：是。合着、醒来早过了（外接屏合盖用，一直醒着）：不是。
 *   合着、入睡时刻晚于唤醒时刻（kern.waketime 没跟上这次醒）：按刚醒算。从没睡过（两个都 null）：不是。纯函数。
 */
export const halfAwake = ({ lidClosed = false, wakeAt = null, sleepAt = null, now = Date.now(), holdMs = WAKE_HOLD_MS } = {}) => {
  if (!lidClosed) return false
  if (sleepAt != null && (wakeAt == null || sleepAt > wakeAt)) return true
  return wakeAt != null && now - wakeAt < holdMs
}

const baseClaimMode = ({ draining, drainingSince, verifying, restartRequested, selfFixBusy, now, lightWindowMs }) => {
  if (restartRequested) return 'none'
  if (verifying) return 'intake'
  if (draining) {
    const since = Number(drainingSince)
    return Number.isFinite(since) && since > 0 && now - since < lightWindowMs ? 'light' : 'intake'
  }
  return selfFixBusy ? 'light' : 'all'
}

export const resolveClaimMode = ({ draining = false, drainingSince = null, verifying = false, restartRequested = false, selfFixBusy = false, justWoke = false, modelPaused = false, now = Date.now(), lightWindowMs = DRAIN_LIGHT_WINDOW_MS } = {}) => {
  const mode = baseClaimMode({ draining, drainingSince, verifying, restartRequested, selfFixBusy, now, lightWindowMs })
  if (modelPaused && mode !== 'none') return 'paused'
  return justWoke && (mode === 'all' || mode === 'light') ? 'woke' : mode
}

// 前置分类：received + intake.required，领了只跑只读分类、不建 worktree、不执行。
export const isIntakeTask = (task) => Boolean(task?.intake?.required)

// 分身判断（twinMode=judge，lib/lark-twin-watch）：12-02 起找 aven 的私聊 / 点名一律先判，判断在主路上——和分类一样只读、一趟十来秒，
// 排空 / 自检 / 半醒时照领（aven 12-02：Nora 13:44 连发 4 条，worker 排空了 15 分钟没判，分身一句没回）。对分（grade）和没写 twinMode 的老任务不算。
export const isTwinJudgeTask = (task) => task?.commandType === 'twin' && task?.twinMode === 'judge'

// 轻活：分类，或路由出来是只读的任务（resolveWorkContext 的 readOnly；运维动作 readOnly=false，自然排除）。
export const isLightTask = ({ task, workContext }) => isIntakeTask(task) || workContext?.readOnly === true

export const claimAllowed = (mode, { task, workContext }) => {
  if (mode === 'all') return true
  if (mode === 'light') return isLightTask({ task, workContext })
  if (mode === 'intake' || mode === 'woke') return isIntakeTask(task) || isTwinJudgeTask(task)
  return false
}

// 日志用：档位变化时打一行人话。
export const describeClaimMode = (mode) => ({
  all: '正常领任务',
  light: '只接分类和只读答疑（排空初期 / 自修工单在跑），改代码的任务等一等',
  intake: '只接分类（排空 / 自检中，等在飞任务跑完就重启）',
  woke: '合盖刚半醒，只接分类，醒稳了再领别的（怕领了又睡过去）',
  paused: '模型额度用完，到恢复时刻前不领任务（在飞的等额度回来接着做）',
  none: '已发起重启，不再领任务',
})[mode] || mode
