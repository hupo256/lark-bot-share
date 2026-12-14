/**
 * 假核心（核心模块没好之前跑通流程用，不起模型）：同名导出，照答案里的 sample 动手。
 * good：sample 的动作都做、结果照 sample 交；idle：什么都不做，却照样说办完了——判分该把它判不过。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const plan = JSON.parse(readFileSync(process.env.REPLAY_FAKE_PLAN || new URL('../state/sample.json', import.meta.url), 'utf8'))

export const takesPrincipalSession = ({ task, localConfig }) => localConfig?.principalSession?.enabled === true && task?.chatType === 'p2p' && task.fromPrincipal === true && task.intake?.required === true

export const runPrincipalSession = async ({ task }) => {
  const file = (text) => {
    const path = join(plan.workDir, `body-${Math.random().toString(16).slice(2, 10)}.md`)
    writeFileSync(path, text)
    return path
  }
  const acted = []
  const run = (script, args) => {
    const out = execFileSync('node', [join(plan.scripts, `${script}.mjs`), ...args], { encoding: 'utf8' })
    acted.push({ script, out: out.slice(0, 400) })
    return out
  }
  const steps = plan.mode === 'idle' ? [] : plan.sample.tools
  for (const [script, ...args] of steps) {
    if (script === 'lark-say') run(script, ['--chat', args[0], ...(args[1] ? ['--reply', args[1]] : []), '--task', task.id, '--file', file(args[2])])
    else if (script === 'lark-dm') run(script, [...args.flatMap((arg, i) => (arg === '--text' ? ['--text-file', file(args[i + 1])] : args[i - 1] === '--text' ? [] : [arg])), '--as-task', task.id])
    else if (args[0] === 'find') run(script, args)
    else run(script, ['send', '--session', args[1], '--file', file('先停一下手上的活，停下来以后回我一句')])
  }
  const outcome = { act: 'done', reply: null, project: null, summary: '', env: null, reason: null, did: acted.filter((one) => /om_/.test(one.out)).map((one) => ({ what: one.script, evidence: one.out.match(/om_[A-Za-z0-9]+/)[0] })), ...plan.sample.outcome }
  return { outcome, sessionId: `fake-${plan.caseId}`, resumed: plan.step > 0, usd: 0, ms: 1, turns: steps.length + 1, usage: null, acted }
}
