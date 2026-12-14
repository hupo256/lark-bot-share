/**
 * 发版前自测（收口，lib/lark-wave-gate waveVerdictOf）这一项的拦截权和记账：拦不拦只看检查表（lib/lark-check-policy 'ship-selftest'），
 * 每次出结论记进检查账（lib/lark-check-ledger），拦错自动降级、够不够格拦从账上算（11-29 复查 P2：原来红了在检查表外面直接拦，不记账、拦错也不降级）。
 * 一次 = 一次发版（同一个需求提交合进同一个环境提交），重复问同一轮的结论账上只算一次（countedRowsOf）。
 * 构建不过的那种（state.buildBroken）归 ship-build，由 lib/lark-wave 记账、判拦不拦，这里原样放过。
 */

import { appendLedgerRows, demotedChecks, failureFieldsOf } from './lark-check-ledger.mjs'
import { enforceOf } from './lark-check-policy.mjs'

export const SELFTEST_CHECK_ID = 'ship-selftest'

/**
 * waveVerdictOf 的结论 → 按检查表判过的结论（形状不变）：没过但现在不许拦 → ok:true、line 说明没过没拦。纯逻辑 + 记一行账（记不上不影响发版）。
 * deps：{ demotedChecks?, appendLedger?, now?, dir? }（单测把 dir 指到临时目录时不碰真账，同 lib/lark-wave）。
 */
export const judgeShipSelftest = ({ verdict, state, project, env, headSha, deps = {} }) => {
  if (!verdict || (!verdict.ok && state?.buildBroken?.blocking)) return verdict
  const status = verdict.ok ? (verdict.empty ? 'not-run' : 'passed') : 'failed'
  const enforce = enforceOf(SELFTEST_CHECK_ID, { demoted: (deps.demotedChecks || demotedChecks)() })
  const row = {
    at: new Date((deps.now || Date.now)()).toISOString(),
    taskId: `wave-${project}-${env}`,
    epoch: 0,
    id: SELFTEST_CHECK_ID,
    status,
    enforce,
    blocked: status === 'failed' && enforce === 'block',
    diffHash: `${headSha || ''}@${state?.commit || ''}`,
    ...failureFieldsOf({ status, reason: verdict.blocked || verdict.line || '' }),
  }
  const append = deps.appendLedger || (deps.dir ? null : appendLedgerRows)
  try {
    append?.([row])
  } catch {}
  if (verdict.ok || enforce === 'block') return verdict
  return { ok: true, noted: true, line: `${String(verdict.blocked || '发版前自测没过').split('\n')[0]}——没拦（检查账上「发版前自测」还没攒够或近期拦错过，先只记，scripts/lark-check-ledger.mjs）` }
}
