# lark-bot Agent 规则

> 常驻文件，只放「做什么 / 不做什么、去哪个模块」。机制、出处、数字在 `docs/agents-detail.md`（同名小节，引用写成「详见 §小节名」），碰到那件事再读那一节。新规则先写这里一行，展开写那边。

## 提交与上线（详见 §运行中的服务）

- 只本地提交，未经当次明确授权不 `git push`。
- launchd 常驻的 gateway / worker / poller 直接跑本仓工作区，**只有提交才上线**：运行分支有新提交（只算 `.mjs` / `.json`，`scripts/`、`tools/` 不算）、`runtime/lark-bot.local.json` 改了、或 `~/.ai-rules` 共用清单里 `kind=lib` 的共用库有新提交 → 10 分钟合并窗口 → 排空 → 自检（预检 + 全量单测 + `shared-check --no-bot`）→ 自己重启；自检红不重启、私信一次，继续跑旧代码。
- 所以合进运行分支 ≈ 十几分钟上线；之后用 `node scripts/lark-wait-live.mjs [<提交>]` 等（0 已上线 / 2 自检红 / 3 超时），不现拼等待循环。
- 运行目录有未提交改动（源码 / `__tests__`，或 ai-rules 的共用库）就不重启：**多步改动在 worktree 里做**，合进运行分支才上线。
- `scripts/`、`tools/` 只当子进程现起、提交即生效；常驻进程不许 import 它们（`__tests__/lark-runtime-version.test.mjs` 会红），共用逻辑放 `lib/`。
- 除非任务明确要求，不执行 `lark-bot restart|start|stop|poll-on`、`launchctl`，不改 `~/Library/LaunchAgents/*`、`~/.config/acme-lark/*`。要立刻生效才手动 `lark-bot restart`（先过预检，硬来加 `--force`）。

## 验证（详见 §验证方式）

- 改的 `.mjs` 先 `node --check`；改的过程中只跑 `node scripts/test-affected.mjs`（`--fast` 跳集成层，`--list` 看挑了哪些）；合并进运行分支前跑 `node scripts/test-affected.mjs --base acme-stable`，不手动跑全量（自检兜底）；守卫（体量 / 纯度 / 测试卫生…）每次自动带上，红了先修再合。文件 ≤ 600 行，体量超线不挡上线但挡合并，拆文件不加预算。本仓没有 Biome / tsc。
- 动了测试基础设施（`__tests__/support/`、`test-all` / `test-affected`、预算类测试）、大范围重构、或新增可能拖慢的测试：合并前加跑 `node scripts/test-all.mjs`（全量 ≤ 18s、单文件 ≤ 12s）。超了先删（功能已下线的、重复覆盖的、锁死旧字面的）再提速。
- 写测试四条：① 一条规则只在它收口的模块的测试里测；② 改规则同一提交改掉 / 删掉旧断言；③ 锁行为不锁文案，不断言整句中文；④ 同一函数的新用例进已有的表，只有新模块才开新文件。删测试先过 `node scripts/test-prove.mjs`，删了记 `docs/notes/test-deletions.md`。
- 改提示要真跑回归：执行器提示（`lark-worker-prompts` / `lark-worker-modes`）→ `node scripts/lark-replay-prompts.mjs --audits <目录>`；分类提示 / intake（`lark-classify-prompt` / `lark-intake-resolve`）→ `node scripts/lark-replay-intake.mjs --live --show`；前台（`lib/lark-front-desk*.mjs`）→ 加 `--front --live`，再跑 `node scripts/lark-front-voice-eval.mjs`；说人话（`lib/lark-voice.mjs`）→ `node scripts/lark-voice-eval.mjs`（动私信口吻加 `--principal`）。旧分类器独有部分（`REPLY_RULES` 等）冻结，只修线上事故。
- 回归题库只收真实消息，期望只写出错的字段；规则删了守它的题一起删。提示好坏只对固定上限（`lib/lark-metric-caps.mjs`），不设、不刷新基线；翻转的题回放闸自己复核，不手动重跑；不做逐条删规则的花钱实验。
- 驾驶规则（换一条任务还成立）进系统层 `buildWorkerSystemPrompt`，只对本轮成立的留 user。

## 修乌龙（详见 §修了线上乌龙要记台账）

- 修完线上乌龙（答非所问、废话、重复 / 漏回、说发没发、问句当指令…）提交后记台账：`node scripts/lark-incident.mjs --kind not-ai|bug --what "<现象，带需求号和人>" --fix "<方案>" --commit <提交>… [--message <om_>…]`；带 `--message` 的用 `node scripts/lark-fixture-candidate.mjs <id> --expect '<出错字段>'` 转回归题。
- 先看破的是哪条不变式、那个模块为什么没挡住，改那个模块，不在别处再加判断。

## 每类事只有一处（详见 §四条不变式 起各节）

- **人话只由模型理解一次**：不许新增解释人话的词表 / 正则；代码只凭结构和整句固定命令动手，其余交分类器给字段（`lib/lark-intake-resolve.mjs` / `lib/lark-routes-intake.mjs`），解读经 `lib/lark-reading.mjs` 往下传。认不准改分类提示，原样输入进回归集。
- **判断标准只有一份**：谁接、归哪个需求、做不做、何时做在 `~/.ai-rules/rules/judgment.md`，回不回 / 回什么在 `lark-outbound.md`；bot 按标题抽原文（`lib/lark-judgment-rules.mjs`），本仓提示只留字段定义和格式，不写带「aven 日期」的判断口径。一条消息只判一次，写成工作单（`lib/lark-work-order.mjs`），下游照走，单子不对报 `contractConflict` 停下。需求号只从 `lib/lark-project-candidates.mjs` 的候选里挑，不在就停下问。加能力前答三问：chat 也做这个判断吗、标准在哪、有没有第二份。
- **同一需求一条车道**：先后只在 `lib/lark-requirement.mjs`（`isSettled`）。
- **对人说话一个出口**：发 / 撤只走 `lib/lark-group-exit.mjs`，每种消息先在 `lib/lark-group-phases.mjs` 加一行；用谁的账号只问 `senderIdentityOf`（群里一律分身）；会话手发群消息用 `node scripts/lark-say.mjs`；外部群接口发不了，由出口改走网页版（`twin.webSend`）（`lib/lark-web-send.mjs`）。
- **人与角色**：名字 / 角色 / @谁只问 `lib/lark-people.mjs`，数据只在 `lib/lark-people-directory.mjs`，需求分工由 `lib/lark-project-roster.mjs` 读项目管理的排期；认不出不猜、问 aven；手发前 `node scripts/lark-people.mjs <名字> --project <需求号>` 核。bug 换负责RD 只在 `lib/lark-bug-reassign.mjs`；发去哪只问 `lib/lark-outbound-routes.mjs`。
- **结论带凭据、承诺有着落**：部署复测结论只在 `lib/lark-verdict.mjs` 的 `judgeDeploy`；「通过」凭什么算在 `lib/lark-report-render.mjs`；许诺 / 欠账在 `lib/lark-reply-obligation.mjs`（出口按阶段表记，调用方不自己记）；在等谁写 `task.waits`。
- **负责人私信由一段会话做到底**（试运行）：听懂、查证、动手都在 `lib/lark-principal-session.mjs`，结果只经 `lib/lark-principal-session-land.mjs` 译成分类结果走现有落地口；会话能动的手只在 `lib/lark-principal-actions.mjs`（加动作加在那里），给本机别的 chat 传话只走 `scripts/lark-chat.mjs`。改会话提示 / 挑会话跑 `node scripts/lark-principal-session-replay.mjs`，每天的数看 `node scripts/lark-principal-session-report.mjs`。详见 `docs/plan/plan-principal-session-2026-12-10.md`。
- **群里 @bot、分身代接也可走会话**（试运行）：`lib/lark-group-session.mjs` 是带手的前台，字段、落地和前台同一份，没跑成退回前台；三个场景的开关只在 `lib/lark-principal-session-mode.mjs`，切换用私信「新方法 开 / 关」或 `scripts/lark-session-switch.mjs`。
- **bug 表写入**只走 `lib/lark-bug-record-io.mjs` 的 `writeBugRecord`，新动作先在 `lib/lark-bug-flow.mjs` 的 `BUG_TRANSITIONS` 加一行。
- **权限**只问 `lib/lark-grants.mjs`（`isPrincipal` / `canTrigger`），新动作先加一行，表外不放行。
- **终检能不能拦**只问 `lib/lark-check-policy.mjs`：新检查一律先只记；`fix` 级红了交回执行器改、还红照常提交并写明；`block` 只给提交不了的前提和当面定过的决定。别反射式加闸。
- **路径**只从 `lib/lark-paths.mjs` 取（共用件按清单 id `sharedConst`）。
- 以上各条大多有源码扫描测试锁着，绕开会红；白名单逐条写理由。

## 共用件与其他（详见 §编码规则不在本仓、§与 PTC 共用的工具、规则只有一份、§CLI 契约）

- 给执行器的编码规则全来自 `~/.ai-rules`（经 `lib/lark-rule-routes.mjs` 按工程 × 场景取），本仓不留副本。
- 与 PTC 共用的工具 / 规则只在 `~/.ai-rules`，登记在 `~/.ai-rules/shared/manifest.json`；要改就改那边、在那边提交。bot 改了使用点跑 `node scripts/test-affected.mjs --shared [id…]`；在 ai-rules worktree 里验用 `LARK_BOT_AI_RULES_ROOT`。「发 dev / test」只有 `scripts/lark-ship.mjs` 一份。
- `scripts/lark-bot` 入口 / 参数变了同步 `scripts/lark-bot-shim` 并提醒重装 `~/.local/bin/lark-bot`；Gateway HTTP 契约变了同步检查 `scripts/lark-bot` 里的 curl。
- docs_tdd 已归档，不读写。
- 本机数据（`runtime/*.local.json`、任务 / 附件 / 审计 / state）不进仓库，不 `git add -f`。
