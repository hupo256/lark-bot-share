/**
 * 发 pre 被收口闸「没做累计冷读」拦下时，bot 自己补一轮（PTC v1.14 O5，aven 11-28）。
 * 起因：累计冷读按规定提测 / 发 pre 前派，应派 5 次只派了 1 次，漏到 online 的 2 个前端问题都在该派没派的那次发 pre 里（PR-02766）；
 * 发 pre 都走 bot，闸拦下以后从 PTC 会话发的由会话自己派（skills/ptc/references/ship.md），私信让 bot「发 pre」的只能回话让负责人处理。
 *
 * 做法（都在这一次发版单里做，占着这个需求的车道，不另开任务、不另写「等前面那单」）：
 *   1. 起一趟只读的模型会话（和解冲突那一步同一个执行器入口）：提示词就是 PTC 的冷读提示（只给路径，模型自己读——那份文档是 PTC / bot
 *      共用的唯一一份，这边不抄、不拆），占位由代码填，加「累计复查时加」那一行；看需求分支对 base（和 online 的分叉点）的全量 diff。
 *   2. 没有发现：跑 PTC 的 `ship-gate.mjs <需求号> --coldread-done` 往 run-log 记一笔，重新过闸，过了接着发。
 *   3. 有发现：不发，逐条私信负责人（随发版单的结论回去），完整的落在 ~/.prd-cache/<需求号>/ 里；等他处理，或回「发 pre 不复查」。
 *   4. 「台账没定去向」bot 不代定：冷读补完它还拦着，照实列给负责人。
 * 同一个提交只跑一遍：结果按「需求 + 要发的提交」记在 runtime/lark-ship-coldread/，有发现后没新提交又说一次「发 pre」不重跑。
 * 跑不成（没有落盘的 PRD、提示词文件读不到 / 里面没有累计复查那一行、模型没给结果、记不上）一律不放行：照原来的拦截话回，带一句没跑成的原因。
 * 只认结构：拦在哪一类看闸给的 groups（lib/lark-ship-run shipGateBlocked），有没有发现看模型结果的 blockers 数组，不解读文字。
 * 纯函数在前；外部调用（模型、git、命令行、读写盘）走 deps，真的在 lib/lark-ship-run。
 */
import { join } from 'node:path'

/** 冷读提示里「累计复查」那一行的开头（文档里就是这么写的；找不到说明文档改了口径，不硬跑）。 */
export const CUMULATIVE_MARK = '累计复查时加'
export const COLDREAD_TIMEOUT_MS = 30 * 60_000
const MAX_FINDINGS_SHOWN = 10
const short = (sha) => String(sha || '').slice(0, 8)

/** 需求缓存目录里最新一版 PRD：r<版本号>/prd.md，版本号最大的那个。names = 目录下的名字；hasPrd(名字) → 有没有 prd.md。没有返回 null。纯函数。 */
export const latestPrdDirOf = ({ names = [], hasPrd }) => names
  .map((name) => ({ name, rev: /^r(\d+)$/.exec(name)?.[1] }))
  .filter((row) => row.rev && hasPrd(row.name))
  .sort((a, b) => Number(b.rev) - Number(a.rev))[0]?.name || null

/**
 * 给模型的那段话。冷读要求本身不在这里写：指给它 PTC 的冷读提示（promptPath），这里只填占位、说清看哪两个提交之间的改动、结果怎么交。纯函数。
 */
export const coldreadPromptOf = ({ projectId, promptPath, repo, base, head, prdPath, mediaPath, inputsPath = null }) => [
  `[PTC:冷读] ${projectId}（lark-bot 发 pre 前补的累计复查）`,
  `先读 ${promptPath}：引用块（每行以 > 开头）里那段话就是这次冷读的全部要求，照它做。占位这样填：`,
  `- <ID> = ${projectId}`,
  `- PRD = ${prdPath}（内嵌表格已展开）；图片在 ${mediaPath}`,
  inputsPath ? `- 额外输入在 ${inputsPath}` : '- 没有额外输入：提示里说额外输入的那句不适用',
  `- 代码改动：\`git -C ${repo} diff ${base} ${head}\`（<BASE> = ${base}，是本需求分支和 online 的分叉点；${head} 是这次要发 pre 的提交）。`,
  `  ${repo} 的工作区就停在 ${short(head)}（开跑前核过）：读文件、全仓搜索（rg / grep）直接在这个目录里做；里面没提交的改动不算这次要发的，以 \`git -C ${repo} show ${head}:<路径>\` 为准。`,
  `- 结尾那几行带尖括号的可选项：只加「${CUMULATIVE_MARK}」那一行（去掉尖括号，冒号后面的就是要多查的三件事）；「复核补缺模式时加」「额外约束」两行不加。`,
  '',
  '硬边界：只读。不改任何文件（结果文件除外）、不 git add / commit / push / checkout、不起 dev server、不跑浏览器。',
  '',
  '完成后的结果 JSON：',
  '- 没有任何问题：status = done，blockers = []，summary 写「MISSING 0 / MISMATCH 0 / SIBLING-MISSED 0」。',
  '- 有问题：status = blocked，blockers 里一条问题一项，写成「<MISSING | MISMATCH | SIBLING-MISSED>：<一句话说清是什么>｜PRD 原句：<…>｜证据：<文件:行 或 搜索结果>」；summary 写各类几条。',
  '- 拿不准、不算问题但值得提一句的放 warnings。checks 写你实际看了什么（PRD 哪几节、diff 多少个文件）。',
  '- changedFiles = []；taskState / rootCauseLayer / evidence / owner / failureKind / nextStep / report / groupReply / detailDoc / followUps / apiDoc / apiBlocker / webChangeAfter 填 null。',
].join('\n')

/** 模型结果 → { ok, clean, findings, summary, notes } 或 { ok: false, reason }。有没有发现只看 blockers 数组。label：原因里怎么称呼那趟会话（修 bug 的复核 lib/lark-fix-review 同一种结果形状、也用它读）。纯函数。 */
export const coldreadOutcomeOf = (result, { label = '冷读' } = {}) => {
  if (!result || !['done', 'blocked'].includes(result.status)) return { ok: false, reason: `${label}那趟会话没给出结论（${result?.status || '没有结果'}${result?.summary ? `：${String(result.summary).slice(0, 120)}` : ''}）` }
  const findings = (Array.isArray(result.blockers) ? result.blockers : []).map((line) => String(line || '').replace(/\s+/g, ' ').trim()).filter(Boolean)
  // 说了有问题却一条没列：不当成没有发现
  if (result.status === 'blocked' && !findings.length) return { ok: false, reason: `${label}那趟会话说有问题，但一条都没列出来` }
  return { ok: true, clean: findings.length === 0, findings, summary: String(result.summary || '').replace(/\s+/g, ' ').trim().slice(0, 200), notes: (Array.isArray(result.warnings) ? result.warnings : []).map((line) => String(line || '').trim()).filter(Boolean).slice(0, 5) }
}

/** 落在需求缓存里给人 / PTC 会话看的那份（有发现才写）。纯函数。 */
export const coldreadReportOf = ({ projectId, base, head, at, outcome }) => [
  `# ${projectId} 发 pre 前的累计冷读（lark-bot 补的）`,
  '',
  `- 时间：${at}`,
  `- 范围：${short(base)}..${short(head)}（需求分支对 online 分叉点的全量改动）`,
  `- 结论：${outcome.summary || `${outcome.findings.length} 条问题`}`,
  '',
  '## 问题',
  ...outcome.findings.map((line, i) => `${i + 1}. ${line}`),
  ...(outcome.notes.length ? ['', '## 拿不准的（不算问题）', ...outcome.notes.map((line) => `- ${line}`)] : []),
  '',
].join('\n')

/**
 * 补一轮累计冷读。返回：
 *   { status: 'clean', minutes, reused }            没有发现，已记进 run-log（重新过闸就不拦了）
 *   { status: 'findings', findings, file, reused }   有发现，没记
 *   { status: 'failed', reason }                     没跑成 / 没记上
 * deps：{ mergeBase(head) → sha | null, prdOf(projectId) → { prdPath, mediaPath, inputsPath } | null, promptFile() → { path, text } | null,
 *         repoOf(projectId, head) → { repo } | { problem }（需求自己的 worktree，且就停在要发的提交上——冷读要全仓搜索，工作区得是这一版）,
 *         exec({ promptText, cwd }) → 模型结果, markDone({ projectId, repo, head, summary }) → { ok, reason? },
 *         readRecord(key) → 记录 | null, writeRecord(key, 记录), writeReport({ projectId, name, text }) → 路径 | null, now() }。
 */
export const runShipColdread = async ({ projectId, headSha, deps }) => {
  const now = deps.now || Date.now
  if (!projectId || !headSha) return { status: 'failed', reason: '没认出需求号或要发的提交' }
  const key = `${projectId}-${short(headSha)}`
  const { repo = null, problem: repoProblem = null } = deps.repoOf(projectId, headSha) || {}
  if (!repo) return { status: 'failed', reason: repoProblem || '没有能读这一版代码的目录' }
  const mark = async (summary) => {
    const done = await deps.markDone({ projectId, repo, head: headSha, summary })
    return done?.ok ? null : `冷读没有发现，但没记上（${done?.reason || '原因不明'}）`
  }
  // 这个提交已经跑过：不跑第二遍
  const prev = deps.readRecord(key)
  if (prev?.head === headSha && prev.clean === false && prev.findings?.length) return { status: 'findings', findings: prev.findings, file: prev.file || null, reused: true }
  if (prev?.head === headSha && prev.clean === true) {
    const problem = await mark(prev.summary || 'MISSING 0 / MISMATCH 0（lark-bot 发 pre 前补的）')
    return problem ? { status: 'failed', reason: problem } : { status: 'clean', minutes: 0, reused: true }
  }
  const base = deps.mergeBase(headSha)
  if (!base) return { status: 'failed', reason: '算不出需求分支和 online 的分叉点' }
  const prd = deps.prdOf(projectId)
  if (!prd) return { status: 'failed', reason: `${projectId} 没有落盘的 PRD（需求缓存里没有 r<版本>/prd.md），冷读没有对照` }
  const prompt = deps.promptFile()
  if (!prompt || !String(prompt.text).includes(CUMULATIVE_MARK)) return { status: 'failed', reason: `冷读提示词读不到，或里面没有「${CUMULATIVE_MARK}」那一行（${prompt?.path || '路径没定位到'}）` }
  const started = now()
  let result = null
  try {
    result = await deps.exec({ promptText: coldreadPromptOf({ projectId, promptPath: prompt.path, repo, base, head: headSha, ...prd }), cwd: repo })
  } catch (error) {
    return { status: 'failed', reason: `冷读那趟会话出错：${String(error?.message || error).split('\n')[0].slice(0, 160)}` }
  }
  const outcome = coldreadOutcomeOf(result)
  if (!outcome.ok) return { status: 'failed', reason: outcome.reason }
  const at = new Date(now()).toISOString()
  const minutes = Math.max(1, Math.round((now() - started) / 60_000))
  if (!outcome.clean) {
    const file = deps.writeReport({ projectId, name: `coldread-pre-${short(headSha)}.md`, text: coldreadReportOf({ projectId, base, head: headSha, at, outcome }) })
    deps.writeRecord(key, { project: projectId, head: headSha, base, at, clean: false, findings: outcome.findings, summary: outcome.summary, file })
    return { status: 'findings', findings: outcome.findings, file, reused: false }
  }
  const summary = `${outcome.summary || 'MISSING 0 / MISMATCH 0'}（lark-bot 发 pre 前补的）`
  deps.writeRecord(key, { project: projectId, head: headSha, base, at, clean: true, findings: [], summary })
  const problem = await mark(summary)
  return problem ? { status: 'failed', reason: problem } : { status: 'clean', minutes, reused: false }
}

/**
 * 发 pre 被闸拦下之后：拦的里面有「没做累计冷读」、又是 bot 自己发的，就补一轮，再定发不发。
 * blocked：闸的拦截（lib/lark-ship-run shipGateBlocked 的结果）；regate() → 重新过一遍闸，返回 { lines, blocked }（blocked 为 null = 不拦了）；
 * textOf(blocked) → 原来的拦截话。返回 { proceed: true, lines, note } 接着发，或 { proceed: false, text, hint, groups } 不发。
 */
export const settleColdreadBlock = async ({ branch, env, projectId, headSha, blocked, coldRead, regate, textOf }) => {
  const stop = (text, now = blocked) => ({ proceed: false, text, hint: now?.hint || null, groups: now?.groups || [] })
  const cold = await coldRead({ projectId, branch, env, headSha }).catch((error) => ({ status: 'failed', reason: String(error?.message || error).split('\n')[0].slice(0, 160) }))
  if (cold.status === 'failed') return stop(`${textOf(blocked)}\n（想自己补一轮累计冷读，没补成：${cold.reason}）`)
  if (cold.status === 'findings') {
    const shown = cold.findings.slice(0, MAX_FINDINGS_SHOWN)
    // 冷读以外还拦着的（台账没定去向、联调前的东西）照实列；冷读那一行换成发现
    const others = (blocked.groups || []).flatMap((group) => (group.kind === 'closure' ? group.ledgerLines || [] : group.lines || []))
    return stop([
      `${branch} 没合进 ${env}：发前我补了一轮累计冷读（看需求分支对 online 分叉点的全量改动）${cold.reused ? '，这个提交上次跑过、结果没变' : ''}，有 ${cold.findings.length} 条要处理——`,
      ...shown.map((line) => `- ${line}`),
      cold.findings.length > shown.length ? `- …另外 ${cold.findings.length - shown.length} 条` : null,
      cold.file ? `完整的在 ${cold.file}` : null,
      others.length ? '另外还拦着：' : null,
      ...others.map((line) => `- ${line}`),
      `处理完再说一次「发 ${env}」，我重新冷读；确认就这样上 ${env} 回我「${blocked.hint}」。`,
    ].filter(Boolean).join('\n'))
  }
  // 没有发现、已记：重新过闸
  const again = await regate()
  const note = `发前补了一轮累计冷读（需求分支对 online 分叉点的全量改动${cold.reused ? '，这个提交之前跑过' : `，${cold.minutes} 分钟`}）：没有发现，已记`
  if (!again.blocked) return { proceed: true, lines: again.lines || [], note }
  return stop(`${textOf(again.blocked)}\n（${note}；上面这些我不代你定）`, again.blocked)
}

/** 记录文件名（runtime/lark-ship-coldread/<需求>-<提交前 8 位>.json）。 */
export const coldreadRecordPath = ({ dir, key }) => join(dir, `${key}.json`)
