// 执行器一次尝试报错后，先问「是不是外面的事、等一等再续会话就好」（lib/lark-ai-executor 重试循环里调，按顺序只认一种）：
//   · 额度用完（lib/lark-ai-quota）：等到额度恢复；
//   · 机器睡过 / 合盖（lib/lark-ai-sleep-gate，11-26 量的空闲被杀全是合盖）：等醒稳，不退避；
//   · 模型线路掉线（lib/lark-ai-outage，aven 12-09 R5）：登录失效 / 模型不可用，断网、网关出错先跑完执行器自己的瞬时重试；
//     原地退避等恢复，连续 30 分钟调不通私信负责人一次，一单最多等 2 小时。
// 认出来就返回是哪种（调用方不扣重试次数、续最近的会话接着做），都不是返回 null、照原逻辑走。
import { sleepInterruption } from './lark-ai-sleep-gate.mjs'
import { quotaInterruption } from './lark-ai-quota.mjs'
import { outageInterruption } from './lark-ai-outage.mjs'

export const interruptionOf = async ({ error, signal, executor, localConfig, audit, quotaGate = null, outageGate = null, outageState, transientLeft = false, taskId = null, sleep = {} } = {}) => {
  if (await quotaInterruption({ error, signal, executor, localConfig, audit, ...(quotaGate || {}) })) return 'quota'
  if (await sleepInterruption({ error, since: error?.since ?? sleep.since, resumes: sleep.resumes, signal, executor, probe: sleep.probe, audit })) return 'sleep'
  if (await outageInterruption({ error, signal, state: outageState, transientLeft, taskId, localConfig, audit, ...(outageGate || {}) })) return 'outage'
  return null
}
