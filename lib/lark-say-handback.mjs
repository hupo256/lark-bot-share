/**
 * 群里那句（say.text）不能自称做不了、把活推回给 aven（aven 11-24 PR-02698：Lena 要 pre 截图，bot 回「bot 也发不了图，麻烦 @Aven.t
 * 用你电脑截一张」——bot 能截能发图，91dc0cf 起提示词里写过，照样被无视）。bot 是 aven 的分身：自己能做的自己做，真做不到就说清卡在哪、
 * 找具体的人要具体的东西，不在群里让 aven 替做。
 * 分类器 / 前台直接回的那句（cls.reply）同样核（aven 11-24）：命中就扣下、私信负责人放行或改（lib/lark-routes-intake），不在群里说。
 * 命中时续同一会话让它把事做了再整份重写结果（runSayHandbackPass，最多一次，只 claude 有会话可续）；重写后仍命中的，回写时收回不用
 *（lib/lark-run-report supportedSayOf，出口按没写 say 处理）。只核 text；principal 是私信 aven 的那句，跟他说要他做什么是正当的。
 */

import { execAiExecutor } from './lark-ai-executor.mjs'
import { egressScopeOf } from './lark-egress-policy.mjs'
import { P2C_PATCH_REAL_LIB } from './lark-paths.mjs'
import { normalizeSay } from './lark-report-render.mjs'

// 判句子的纯函数在 lib/lark-say-handback-gap（网关的分类入口也用它，不能把执行器带进网关闭包）。
import { handbackGap } from './lark-say-handback-gap.mjs'

export { handbackGap }

export const buildHandbackPrompt = ({ text, reason }) => `你结果里 say.text「${String(text || '').slice(0, 200)}」${reason}。bot 是 aven 的分身：能开页面截图、能在群里发图（结果顶层 images 填本地截图的绝对路径），不让 aven 替做。现在把这件事做了：
1. 用页面工具或 Playwright 打开对方要看的页面截图。环境数据触发不了要截的场景（地区 / 权限 / 开关类字段，比如出口 IP 不在封禁名单、isRegLogin=false），用 ${P2C_PATCH_REAL_LIB} 的 patchRealJson 只改那个字段再截，不找人配环境、不干等；改过字段的在 say.text 里说一句「接口这个字段是本地改的」。
2. 做完按原来的结果格式整份重写结果文件：say.text 照实说、images 填截图。
3. 真做不到（要写数据、要真机、要别人的账号）就说清卡在哪、找具体的人要具体的东西；不写「bot 做不了 / 发不了」，不找 aven。`

// 返回 true = 重写过（aiRun.result 已换成新的）；false = 没命中 / 没写 / 没会话可续 / 重写失败。
export const runSayHandbackPass = async ({ task, aiRun, exec = execAiExecutor, ...execOptions }) => {
  const text = normalizeSay(aiRun?.result?.say)?.text
  const reason = handbackGap(text, { config: execOptions.localConfig || {} })
  if (!reason || !aiRun.sessionId || aiRun.executor !== 'claude') return false
  console.warn(`[lark-worker] ${task.id} 群里那句${reason}，续会话让它去做了再重写`)
  try {
    const pass = await exec({ ...execOptions, executor: aiRun.executor, promptText: buildHandbackPrompt({ text, reason }), resumeSessionId: aiRun.sessionId, egressScope: egressScopeOf(task) })
    if (!normalizeSay(pass?.result?.say)) return false
    aiRun.result = { ...aiRun.result, ...pass.result }
    return true
  } catch (error) {
    console.warn(`[lark-worker] ${task.id} 推活重写异常（回写时收回这句）：${String(error?.message || error).slice(0, 160)}`)
    return false
  }
}
