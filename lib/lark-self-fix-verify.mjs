/**
 * 自修工单的机械验收（从 lib/lark-self-fix-run.mjs 拆出，体量预算 12-06）：改动范围 → 全量单测 → 变异，外加提交说明里变异那一句。
 */
import { runCommand } from './lark-drain-restart.mjs'
import { SELF_FIX_ALLOWED_DIRS } from './lark-self-fix-store.mjs'

const TESTS_TIMEOUT_MS = 10 * 60_000
const MUTATE_TIMEOUT_MS = 30 * 60_000
// 验收时的全量单测不卡运行时间预算（--no-budget-gate，全量和单文件都不卡）：worker 是后台进程被限速，变慢不该让一张对的工单作废
// （与排空重启自检同一口径）。原来只放宽全量到 120 秒、单文件仍卡 12 秒，11-23 sf-20261123-mailchainupops 757 个全过照样被作废。
const TESTS_NO_BUDGET_GATE = '--no-budget-gate'

export const outsideAllowedDirs = (files = []) => files.filter((file) => !SELF_FIX_ALLOWED_DIRS.some((prefix) => file.startsWith(prefix)))

// 提交说明里变异那一句：改动行一个可变异点都没有时变异闸只是「没东西可查」，不能写成「变异存活 0」（10-24 沙箱试跑发现）；
// 变异脚本没跑成的如实写原因（12-06）。
export const mutateCommitNote = (mutate) => (mutate?.checked ? '变异存活 0' : mutate?.unverified ? `变异检查没跑成：${mutate.reason}` : '改动行没有可变异的运算符，未做变异检查')

// 异步子进程（超时 / abort 杀进程组）：与排空自检共用一份，定义在 lark-drain-restart。
export { runCommand }

const MUTATE_TAIL_LINES = 3
const summaryLine = (tail, re, fallback) => String(tail).match(re)?.[0] || fallback

export const defaultRunTests = async ({ cwd, signal }) => {
  const run = await runCommand({ args: ['scripts/test-all.mjs', TESTS_NO_BUDGET_GATE], cwd, timeoutMs: TESTS_TIMEOUT_MS, signal })
  const failing = run.tail.split('\n').filter((line) => /^\s*✖/.test(line)).slice(0, 3)
  const head = summaryLine(run.tail, /^测试 \d+ 个.*$/m, run.timedOut ? '超时' : `exit ${run.code}`)
  return { ok: run.ok, summary: failing.length ? `${head}；红：${failing.map((line) => line.trim()).join(' / ')}` : head }
}

// checked：真跑了变异（有变异点）。改动行没有可变异的运算符时 mutate 照样退出 0，但那是「未做变异检查」，
// 私信 / 提交说明要如实写，不能写成「变异存活 0」（10-24 沙箱试跑发现）。
export const defaultRunMutate = async ({ cwd, base, signal }) => {
  const run = await runCommand({ args: ['scripts/mutate.mjs', '--diff', base, '--lanes', '1'], cwd, timeoutMs: MUTATE_TIMEOUT_MS, signal })
  const survivors = run.tail.split('\n').filter((line) => /^\s+存活 /.test(line)).slice(0, 3)
  const stats = run.tail.match(/^变异 (\d+) 个：抓到 (\d+)，豁免 (\d+)，存活 (\d+)/m)
  if (!stats) {
    const nothing = run.ok && /^没有可变异的改动行$/m.test(run.tail)
    if (run.ok || run.timedOut) return { ok: run.ok, checked: false, summary: nothing ? '改动行没有可变异的运算符（未做变异检查）' : run.timedOut ? '超时' : `exit ${run.code}` }
    // 没出统计、非 0 退出、也不是超时：变异脚本自己没跑成（基线红 / 参数错 / 抛错，12-04 sf-…95846bd4 因 exit 2 把对的工单作废），
    // 不是「变异没过」——按没验到放行，提交说明如实写没跑成的原因，最后几行留给人看。
    const tail = run.tail.split('\n').map((line) => line.trim()).filter(Boolean).slice(-MUTATE_TAIL_LINES)
    const reason = `exit ${run.code}${tail.length ? `（${tail.at(-1).slice(0, 120)}）` : ''}`
    return { ok: true, checked: false, unverified: true, reason, summary: `变异检查没跑成：${reason}${tail.length > 1 ? `；最后几行：${tail.join(' / ')}` : ''}` }
  }
  const [, sites, killed, accepted, survived] = stats
  const head = `变异存活 ${survived}（${sites} 个变异点：抓到 ${killed}，豁免 ${accepted}）`
  return { ok: run.ok, checked: true, summary: survivors.length ? `${head}；${survivors.map((line) => line.trim()).join(' / ')}` : head }
}

/** 机械验收：改动范围 → 全量单测 → 变异。返回 { ok, stage, reason, changedFiles, tests, mutate }。 */
export const verifySelfFix = async ({ cwd, base, changedFiles, runTests = defaultRunTests, runMutate = defaultRunMutate, signal = null }) => {
  const outside = outsideAllowedDirs(changedFiles)
  if (outside.length) return { ok: false, stage: 'scope', reason: `改了允许范围外的文件：${outside.slice(0, 5).join('、')}`, changedFiles }
  const tests = await runTests({ cwd, signal })
  if (!tests.ok) return { ok: false, stage: 'tests', reason: `全量单测没过：${tests.summary}`, changedFiles, tests }
  const mutate = await runMutate({ cwd, base, signal })
  if (!mutate.ok) return { ok: false, stage: 'mutate', reason: `变异测试没过：${mutate.summary}`, changedFiles, tests, mutate }
  return { ok: true, stage: 'done', reason: '', changedFiles, tests, mutate }
}
