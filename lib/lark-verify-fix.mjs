/**
 * worker 自己跑的检查红了：续同一个实施会话接着改，最多 2 轮（aven 11-27 自测策略，docs/plan/plan-bug-flow-2026-11-27.md 5.4）。
 * biome 12-09 补进来（TR-02342：改完只差改动文件里一条原有的 biome error，提交钩子同样会拦，终检直接判失败、私信「没做成」，模型没机会修）；
 * 12-09 D4 起交回去改的是检查表里所有 enforce=fix 的（basis definition：git diff --check、biome、本机配的 typecheck / tests、应用内单测，
 * lib/lark-check-policy），跑的是终检同一把尺子（lib/lark-final-verification runDefinitionChecks）。改完还红不判失败：照常提交，红在哪进结论。
 * 放在 AI 跑完之后、范围核对和终检之前（lib/lark-runner-steps runResultPasses）：改完再量改了哪些文件、再终检。
 * 只有 claude 有会话可续；没有会话 / 不是 claude / 没改文件 / 检查工具跑不了（not-run）都不做。
 */

import { execAiExecutor } from './lark-ai-executor.mjs'
import { egressScopeOf } from './lark-egress-policy.mjs'
import { needsFix, runDefinitionChecks } from './lark-final-verification.mjs'
import { isCompletedAiStatus } from './lark-status-meta.mjs'

export const MAX_VERIFY_FIX_ROUNDS = 2
const LABEL = {
  'git-diff-check': '改动行里有冲突标记 / 空白错误（git diff --check）',
  biome: '改动文件的 biome 报错（提交钩子会拦）',
  'app-tests': '改动相关的单测没过',
  typecheck: '类型检查没过',
  tests: '改到的测试没过',
}
const tail = (text, n = 3000) => {
  const body = String(text || '').trim()
  return body.length > n ? `…${body.slice(-n)}` : body
}

/**
 * 这一轮检查里要交回去改的那几项：检查表里 enforce=fix 的红（needsFix）。纯函数。
 * 只记的（enforce=note，像 app-typecheck）不交回去：它的结论本身不够确定，让模型去「修」只会空转（11-27 BUG-8482 空转了 6 轮）。
 */
export const fixableChecks = (checks = []) => checks.filter(needsFix)

/** 续会话的提示：把 worker 跑出来的原始输出交回去。纯函数。 */
export const buildVerifyFixPrompt = (failures) => [
  'worker 独立跑了这次改动的检查，没过（下面是原始输出）：',
  ...failures.flatMap((check) => ['', `## ${LABEL[check.id] || check.id}`, tail([check.stdout, check.stderr].filter(Boolean).join('\n')) || check.reason || '（没有输出）']),
  '',
  '接着改到都过：单测失败先分清是代码没改对还是测试写错了——代码的问题改代码，别为了让它过把断言改松；类型报错只管这次改动带来的新增，仓库里原来就有的不用修。改完自己再跑一遍确认。改不过也照实说清还红在哪，不用为了过检查扩大改动范围。',
  ...(failures.some((check) => check.id === 'biome') ? ['biome 的 error 不分新旧：业务仓提交钩子对改过的文件整份跑 biome check，文件里原来就有的 error 也会拦住提交。能自动修的先 `biome check --write`；修不了的先看仓库里同类文件怎么处理同一条规则，照先例做（例如别的 app 的 environment.d.ts 对 noNamespace 是带理由的单条 biome-ignore）；没有先例就在那个文件里最小改掉，或者这个文件其实不用改就退回不改。不加不带理由 / 整文件的 ignore；warning 不拦、不用管。'] : []),
  '不 git commit。结果 JSON 照原任务的要求重写一份（summary 说最终改了什么）。',
].join('\n')

/**
 * 跑检查 → 有要改的红就续会话改 → 再跑，最多 maxRounds 轮。就地更新 aiRun.result / aiRun.sessionId。
 * changedFilesOf() → 现在工作区相对 HEAD 改了哪些文件；runChecks（缺省 runDefinitionChecks）/ exec 可注入（单测）。
 * 返回 { rounds, ok }：ok = 最后一次检查没有要改的红（或不用查）；rounds = 交回去改了几轮。出错只记日志，按原结果走。
 */
export const runVerifyFixPass = async ({ task, aiRun, cwd, baselineCwd = null, finalChecks = null, changedFilesOf, runChecks = runDefinitionChecks, exec = execAiExecutor, maxRounds = MAX_VERIFY_FIX_ROUNDS, ...execOptions }) => {
  if (!isCompletedAiStatus(aiRun?.result?.status) || aiRun.executor !== 'claude' || !aiRun.sessionId) return { rounds: 0, ok: true }
  let rounds = 0
  try {
    for (;;) {
      const files = changedFilesOf()
      if (!files.length) return { rounds, ok: true }
      const failures = fixableChecks((await runChecks({ cwd, changedFiles: files, baselineCwd, finalChecks }))?.checks || [])
      if (!failures.length) return { rounds, ok: true }
      if (rounds >= maxRounds) return { rounds, ok: false }
      rounds += 1
      console.warn(`[lark-worker] ${task.id} worker 自己跑的检查没过（${failures.map((check) => check.id).join('、')}），续会话改第 ${rounds} 轮`)
      const pass = await exec({ ...execOptions, cwd, executor: aiRun.executor, promptText: buildVerifyFixPrompt(failures), resumeSessionId: aiRun.sessionId, egressScope: egressScopeOf(task) })
      if (pass?.sessionId) aiRun.sessionId = pass.sessionId
      if (typeof pass?.result?.status !== 'string' || typeof pass.result.summary !== 'string' || !pass.result.summary.trim()) return { rounds, ok: false }
      aiRun.result = { ...aiRun.result, ...pass.result }
      if (!isCompletedAiStatus(pass.result.status)) return { rounds, ok: false }
    }
  } catch (error) {
    console.warn(`[lark-worker] ${task.id} 检查没过的续改出错（按原结果走，终检会再查）：${String(error?.message || error).slice(0, 160)}`)
    return { rounds, ok: false }
  }
}
