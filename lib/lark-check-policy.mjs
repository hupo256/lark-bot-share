/**
 * 终检里哪道检查有拦截权——只在这里定（aven 11-27 立表；12-09 D4 改口径，docs/plan/plan-bot-finish-work-2026-12-09.md R3）。
 *
 * 12-09 口径：检查红了不再把单子挂起或判失败。14 天检查账真拦 6 次，终检里的 4 次全是误拦或拦的是改动前就有的问题（tsc 报错顺序、存量 biome），
 * 拦下的代价是整单做不完、要 aven 出手；放过的代价是提交里带个小毛病，下一轮就能修。所以：
 *   · level 'block'：没过就停。只剩两类——
 *       'precondition'（PRECONDITION_CHECKS 那三道）：git add -N 失败、工作区不在开工时的分支 / 提交上、读不到最终改动，根本提交不了 / 会提交错地方；
 *       'decision'：有人当面定过、拦的是「不可逆动作之前的确认」或「谎报完成」（逐条写出处）：发版前三道（ship-*）、done 没改动 / 只改测试、
 *         范围契约里碰了禁区文件。拦错一次（lib/lark-check-ledger demotedChecks）DEMOTE_DAYS 天内自动降成只记。
 *   · level 'fix'（basis 'definition'：确定、只看这次改动的那几道）：红了先交回执行器自修（lib/lark-verify-fix，续同一个会话），还红就照常提交，
 *     红在哪（哪道检查、哪一处）写进结论的提醒和 outcome.change.redChecks（日报列出来）。提交本身被业务仓提交钩子拦下（biome error，
 *     ai-rules acme-local：本地提交不许 --no-verify）是「提交不了」，按提交失败收口，这里不另判。
 *   · level 'note'：只记，结论里带一句。靠跨目录比对 / 环境 / 工具状态下结论的，还有规则扫描、规范闸纠正一次后的残留，都在这一级。
 *   · 表里没登记的检查按只记。新检查一律先只记；要让它拦只能当面定（basis decision，写出处），不再有「账上攒够次数自动升成拦」。
 *   · 「次」按这道检查要是拦、拦下的是什么算（终检：一张单的一次提交；构建期间跑历史用例：一次发版；发版前自测 / 发之前本地自测：一次发版）。
 */
export const DEMOTE_DAYS = 14

// 没过就提交不了 / 会提交错地方的三道：不对代码下结论，不按账（拦截权测试只放过这三道和当面定过的，__tests__/lark-check-policy.test.mjs）
export const PRECONDITION_CHECKS = Object.freeze(['intent-to-add', 'git-identity', 'fingerprint'])

export const CHECK_POLICY = Object.freeze({
  'intent-to-add': { level: 'block', basis: 'precondition', why: 'git add -N 自己失败，后面没法提交' },
  'git-identity': { level: 'block', basis: 'precondition', why: '工作区不在开工时的分支 / 提交上，提交会落错地方' },
  fingerprint: { level: 'block', basis: 'precondition', why: '读不到最终改动，没法提交' },
  // 确定、只看这次改动：红了交回执行器改，还红照常提交、结论里写红在哪（12-09 D4）
  'git-diff-check': { level: 'fix', basis: 'definition', why: '改动行里的冲突标记 / 空白错误：git diff --check 只看这次改动的行' },
  // 不比基线：业务仓提交钩子对改过的文件整份跑 biome check，文件里原来就有的 error 也会让提交不了，所以存量的也交回去改（lib/lark-verify-fix 给了照先例处理的口径）
  biome: { level: 'fix', basis: 'definition', why: '改动文件的 biome error：只跑这次改动的文件，提交钩子同一把尺子' },
  'app-tests': { level: 'fix', basis: 'definition', why: '改动相关的单测红：只跑改动文件关联的测试' },
  typecheck: { level: 'fix', basis: 'definition', why: '本机 finalChecks 另配的类型检查命令' },
  tests: { level: 'fix', basis: 'definition', why: '本机 finalChecks 另配的测试命令，只跑改到的测试文件' },
  // 11-27 下午上线，头一张单（BUG-8482）跑了 3 轮、3 次全是误拦：和需求分支另一个目录的 tsc 输出比「新增」，
  // 联合类型成员的打印顺序两趟不一样，没改的文件被算成新增。只记不拦，也不交回去改（结论不够确定，交回去只会空转）。
  'app-typecheck': { level: 'note', why: '和另一个目录的 tsc 输出比新增，输出不稳定' },
  // 不在终检里：发版成功后、构建期间跑这次改动碰到的历史用例（lib/lark-wave-regress，aven 11-27 晚定「只记不拦」）。
  // 11-30 攒满 10 次后 aven 定维持只记：红 2 次里 1 次是早就有的问题（不是那次发版引入的）、1 次是登录注入写错（stale），直接来自那次改动的 0 次；且它在发完之后才跑，改成拦只能挪到发版前加时间。
  'ship-regression': { level: 'note', why: '连真实环境跑的历史用例，结论受环境和数据影响' },
  // 不在终检里：发版前自测（lib/lark-wave-build）把要发的提交合进最新 origin/<环境> 后正式构建，构建不过、且报错文件是这次改的才算没过。
  // 和 Jenkins 跑的是同一个 vite build；放过的代价是坏代码合进共用的环境分支（11-27 PR-02679：Jenkins #223 构建失败，dev 分支坏着；账上判 real）。
  // 11-29 复查定保留拦（basis decision）；12-09 D4 复核仍保留：发环境是不可逆动作，这道是发之前的确认，不是对这单提交下结论。拦错一次照样自动降级。
  'ship-build': { level: 'block', basis: 'decision', why: '合进环境分支后构建不过，报错在这次改的文件里' },
  // 不在终检里：发版前自测的浏览器用例（lib/lark-wave-gate waveVerdictOf：跑两次还红、退回修复 / 修不好 / 交回会话）。aven 11-26 定「修不好时整批等」，
  // 11-28 收窄成只有断言真红才拦、环境 / 登录 / 页面没打开的照发（45d1a13c）。11-29 复查收进来记账，拦错（判 stale / env）一次自动降级 14 天。
  'ship-selftest': { level: 'block', basis: 'decision', why: '发版前自测的浏览器用例断言真红（跑两次都红），aven 11-26 / 11-28 定' },
  // 不在终检里：发之前本地自测（lib/lark-selftest-record ensureShipSelfTest，发版闸 lib/lark-wave-gate waitForWave 调）——要发的提交里没有自测记录的，
  // 在需求 worktree 当场跑 PTC check.mjs（含 tsc / code-rules），没过不发；worktree 的 HEAD 不是要发的提交、补跑不了也不发。和上面 ship-selftest（浏览器用例）是两道。
  // aven 12-01 定：「回到 11-27 那版——发之前本地自测必须过」（提交 6b313b18）。拦错一次照样自动降级（降级后发版回复里说没拦）。
  'ship-check': { level: 'block', basis: 'decision', why: '发之前本地自测 check.mjs 没过（或补跑不了）不发，aven 12-01 定（6b313b18）' },
  // 在终检之后：PTC 的 code-rules.mjs 只扫这次 diff（基线 = 开工时的 HEAD，lib/lark-runner-steps taskScanBaseOf），一次扫描记一行（lib/lark-code-rules codeRulesReceiptOf）。
  // 11-29 起其中 8 条规则曾能拦（CODE_RULES_BLOCKING，账上一次都没够格）；12-09 D4 起不拦，命中的规则 id 记在账上那行的 rules 里。
  'code-rules': { level: 'note', why: 'PTC 规则扫描在这次改动文件里的命中：结论里带一句，不拦' },
  // 在终检里、确定的那几道之后（lib/lark-final-verification runChangeNotes）：PTC check.mjs 有、bot 原来没有的几道，判法用同一份（清单 ptc-change-checks / rsc-hooks-check，aven 12-09 一事一份）。
  // 新检查一律先只记（AGENTS.md），不交回去改；PTC 那边 rsc-hooks / route-tree / legacy-syntax 是拦的，要不要在 bot 升级当面定。
  'rsc-hooks': { level: 'note', why: '服务端组件经非 use client 模块引到调用 hook 的改动文件（PTC rsc-hooks-check.mjs）：新检查先只记' },
  'route-tree': { level: 'note', why: 'TanStack routes 增删了、routeTree.gen.ts 没跟着更新：新检查先只记' },
  'legacy-syntax': { level: 'note', why: 'legacy 后台 JS / .vue 语法错或构建链不支持的 ?. / ??：新检查先只记' },
  'check-test-layout': { level: 'note', why: 'web-next 自带的测试目录检查落在改动文件上的违规：PTC 也只记' },
  'check-pkgs-boundaries': { level: 'note', why: 'web-next 自带的包边界检查落在改动文件上的违规：PTC 也只记' },
  // 在终检之前：规范闸（lib/lark-quality-gate，扫这次 diff 的新增行，有违规先让 AI 定向纠正一次）纠正后还残留的，按 qualityCheckIdOf 分两道记账。
  // quality-color 08-08 起是硬拦，11-29 起按账（账上没够格过）；12-09 D4 起不拦：纠正那一轮已经交回去改过，还残留的照常提交、结论里点名。
  'quality-color': { level: 'note', why: '失效色类（class 不在所改工程的 token 来源里，Tailwind 静默丢弃）：定向纠正过一轮还残留，照常提交、结论里点名' },
  'quality-note': { level: 'note', why: 'arbitrary value / 裸 any / i18n 动态 key / JSX 硬编码中文：可能没有对应 token 或另有理由，先只记、结论里带一句' },
  // 在终检之前：修 bug 的单另开一个没参与修改的会话复核（lib/lark-fix-review，12-10）。有发现交回改的会话核实一次，不拦提交；账上看它提的是不是真问题。
  'fix-review': { level: 'note', why: '另开会话复核这次修复提的意见：模型的判断不是确定信号，交回去核实一次，不拦' },
  // 在终检、规则扫描之后：done 结果可信度（lib/lark-quality-gate assessDoneResult，经 lib/lark-runner-steps judgeDoneResult 记账）。
  // 「不谎报完成」两道：08-08 抽出 lark-bot 时就在（681ef858），写进 docs/guide/overview-workflow.md「不谎报完成」；12-09 D4 复核保留：
  // 这两道不是检查红，是没改动却报完成，放过去就是对人说假话。拦错一次照样自动降级。
  'done-empty-diff': { level: 'block', basis: 'decision', why: 'AI 报 done 但工作区零改动（分支上也没本单已有的提交、没改用例）：无改动 = 无修复，不谎报完成（08-08 起，overview-workflow「不谎报完成」）' },
  // 09-09 aeb67075 加：PR-02172「Telegram 绑定重复关联」Pi 只加一个测试文件报完成（docs/guide/task-boundaries-and-reply.md 只动测试那条）。
  'done-tests-only': { level: 'block', basis: 'decision', why: '修复类单只改了测试文件：拿测试凑 diff 冒充完成（09-09 aeb67075，PR-02172 Pi 只加测试报完成）' },
  // 08-11 2f3c5fec 原来看 AI 自报的 checks；改看 worker 自己跑的 app-typecheck，它只记不拦，这道跟着只记，不能比 app-typecheck 严（绕道拦截）。
  'done-l2-typecheck': { level: 'note', why: 'L2 契约 / 共享改动（schema / mapper / api / .d.ts / packages）worker 自己跑的类型检查有新增报错：跟 app-typecheck 一样只记' },
  // 提交之前：改动范围契约（lib/lark-scope-contract resolveScopeGate）。拦下不判失败，是不提交、挂起 waiting_confirmation 等人回「确认扩大范围」。
  // 10-11 e2cf0bf1 上线；aven 11-04（7a8e7327）收窄：超行数 / 归属只提醒。12-09 D4 再收窄：越界 / 缺兄弟清单 / 分析阶段没给范围是分析阶段自己定的边界，
  // 自己给自己设的门槛，照常提交、结论里点名；只剩碰禁区（package.json、锁文件、biome / tsconfig / turbo / .husky / CI 配置）还挂起——这些改的是整个 monorepo
  // 的依赖、构建和提交钩子（检查红不再拦之后，提交钩子是最后一道），不该无人值守改完提交。不记账：它的「过」靠人点头放行，批准后再过会被账当成拦错。
  'scope-contract': { level: 'block', basis: 'decision', onBlock: 'waiting_confirmation', why: '实测改动碰了禁区文件（依赖 / 构建 / 提交钩子配置）：不提交，等人确认扩大范围（10-11 起，aven 11-04、12-09 两次收窄）' },
})

export const LEVELS = Object.freeze(['block', 'fix', 'note'])

/** 有拦截权的检查拦下来之后这单成什么状态：缺省 'failed'；范围契约是 'waiting_confirmation'（不提交、等人放行）。 */
export const blockOutcomeOf = (id) => CHECK_POLICY[id]?.onBlock || 'failed'

/** 这道检查的依据：'precondition' | 'definition' | 'decision'；只记的没有依据（null）。 */
export const basisOf = (id) => CHECK_POLICY[id]?.basis || null

/** 规范闸一条残留违规（lib/lark-lint-diff 的 { kind }）记在哪道检查下：失效色类 → 'quality-color'，其余 → 'quality-note'。 */
export const qualityCheckIdOf = (violation) => (violation?.kind === 'invalid-color-class' ? 'quality-color' : 'quality-note')

/**
 * 这道检查现在怎么处理：'block'（没过就停）| 'fix'（没过交回去改、还红照常提交）| 'note'（只记）。
 * demoted：近期拦错过、现在不许拦的检查 id（lib/lark-check-ledger demotedChecks），只对当面定过的那几道有意义；提交前提一直拦。
 */
export const enforceOf = (id, { demoted } = {}) => {
  const level = CHECK_POLICY[id]?.level || 'note'
  if (level !== 'block') return level
  if (basisOf(id) === 'precondition') return 'block'
  return Array.isArray(demoted) && demoted.includes(id) ? 'note' : 'block'
}

/**
 * 一条命令跑完 → 回执的 status / ok，只在这里定（12-06 周检：没跑出结论的不能记成「没过」）。
 * 有退出码才算跑出了结论：0 过、非 0 没过。起不来（找不到命令 / 依赖没装）、超时被杀、被信号停、没有退出码 = 没跑成（not-run，ok），
 * cause 写明原因；提交前提那三道（PRECONDITION_CHECKS）没跑成照样没过——git 自己都跑不起来就提交不了。
 * 输入是 spawnSync 形状的结果（status / signal / error）。纯函数。
 */
export const commandOutcomeOf = ({ id, status, signal = null, error = null }) => {
  if (Number.isInteger(status)) return { status: status === 0 ? 'passed' : 'failed', ok: status === 0, cause: '' }
  const cause = error?.code === 'ETIMEDOUT' ? '超时被停' : error ? `起不来（${error.code || error.message || error}）` : signal ? `被信号 ${signal} 终止` : '没有退出码'
  return PRECONDITION_CHECKS.includes(id) ? { status: 'failed', ok: false, cause } : { status: 'not-run', ok: true, cause }
}

/** 给回执标上 enforce。 */
export const withEnforce = (check, options) => ({ ...check, enforce: enforceOf(check.id, options) })

/** 这条回执拦不拦：没过、且现在有拦截权。 */
export const isBlocking = (check) => Boolean(check) && !check.ok && (check.enforce || enforceOf(check.id)) === 'block'

// 红在哪：回执自己的一句（reason）> 工具输出的第一行（biome / git diff --check 的第一行就是「文件:行 规则」）。只取结构化回执里的原文，不读人话。
// 红在哪：回执原因 / 输出的第一行（biome 的诊断头带一串 ━ 分隔线，去掉）。
const whereOf = (check) => String(check?.reason || check?.stderr || check?.stdout || '').split('\n').map((line) => line.replace(/\s*━{2,}.*$/, '').trim()).find(Boolean)?.slice(0, 200) || '见回执'

/** 没过、但不拦（照常提交）的那几条：[{ id, enforce, where }]。给结论的提醒（checkNotesOf）和 outcome.change.redChecks（日报）用。纯函数。 */
export const redChecksOf = (checks = []) => checks
  .filter((check) => check && !check.ok && check.status !== 'not-run' && (check.enforce || enforceOf(check.id)) !== 'block')
  .map((check) => ({ id: check.id, enforce: check.enforce || enforceOf(check.id), where: whereOf(check) }))

// 没拦的原因：交回去改过的说照常提交了；当面定过的说近期拦错过；只记的说它为什么只记。
const noteWhyOf = ({ id, enforce }) => (enforce === 'fix'
  ? '不因检查红挂单，照常提交'
  : CHECK_POLICY[id]?.level === 'block' ? '近期拦错过，先只记' : CHECK_POLICY[id]?.why || '没登记的检查，先只记')

/** 没过但没拦的那几条，给结论里带一句用：[{ id, text }]。 */
export const checkNotesOf = (checks = []) => redChecksOf(checks).map((red) => ({ id: red.id, text: `${red.id} 还红（${noteWhyOf(red)}）：${red.where}` }))
