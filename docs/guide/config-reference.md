# 运行配置速查

> 配置文件是 `runtime/lark-bot.local.json`（不进仓库），改完约十几分钟自动生效，急用 `lark-bot restart`。最小的样子见 [lark-bot.example.json](../../runtime/lark-bot.example.json)。这里按用途列常用键；对话层各键的细节见 [gateway-and-worker.md](./gateway-and-worker.md) §6。2026-12-10 从 README 挪出并按现状订正。

## 路径

统一在 `lib/lark-paths.mjs` 解析，优先级：环境变量 > 配置文件 > 默认值。

| 名称 | 环境变量 | 配置键 | 默认 |
|---|---|---|---|
| 业务主仓 | `LARK_BOT_CONSUMER_ROOT` | `consumerRoot` | `/Users/you/github/acme-web`（worktree 建在它的同级目录） |
| PRD 缓存 | `LARK_BOT_PRD_CACHE` | — | `~/.prd-cache` |
| 共用规则仓 | `LARK_BOT_AI_RULES_ROOT` | — | `~/.ai-rules` |

`scripts/lark-bot`、`scripts/lark-bot-shim` 和 `runtime/*.plist` 里写着本机绝对路径，换机器要一起改。

## 身份和人

| 键 | 含义 |
|---|---|
| `botAppId` / `botOpenId` / `notifyOpenId` | 飞书应用、bot 自己、私信发给谁（负责人） |
| `allowedChatIds` / `allowedOpenIds` / `taskMentionOpenIds` | 收哪些群、谁算负责人、@ 谁算找他 |
| `people` | 同事名录：`{ 名字: { openId, role, projects, aliases, internal } }`。旧键 `ownerMap` / `memberRoles` / `projectOwners` / `projectProducts` / `internalNames` 已并进这里，不再读 |
| `personaPath` | 人格文件，默认 `runtime/persona/aven.md` |

负责人维护的固定知识放 `runtime/knowledge/*.md`，每条任务现读，改了不用重启。

## 分身（`twin`）

| 键 | 含义 |
|---|---|
| `batches` | 开哪些场所：`group`（bot 在的群）、`p2p`（私聊）、`group_out`（bot 不在的群）。默认都不开 |
| `rehearse` | 演练的场所：要发的话改投负责人私信 |
| `onlyChats` / `onlyPeers` | 试点名单：只对这些群 / 这些人开 |
| `externalGroups` / `webSend` | 接不接外部群；用网页版 Lark 在外部群发话（`{ enabled, chatIds? }`） |
| `listenExclude` / `listenExcludeNames` / `listenAutoJoin` | 不接的群（id / 群名词）；有人 @ 他的群自动拉应用进去听 |
| `dmPollMs` / `watchPollMs` | 私聊轮询、群 @ 搜索的间隔，现配都是 15 秒 |
| `chase` | 主动催办 |
| `takeover` | 设为 `false` 停掉代答，同私信「分身停」 |

线上值班的键在 `duty` 下，见 `lib/lark-duty-roster.mjs` 文件头。

## 会话试运行（`principalSession`）

`enabled`（私信）、`group`（群里 @bot）、`twin`（分身）三个开关，缺省关。用私信「新方法 开 / 关」或 `node scripts/lark-session-switch.mjs` 切过之后，以 `runtime/lark-session-switch.json` 为准，下一条消息就生效。

## 执行器

选择顺序：任务里的 `[claude]` / `[codex]` / `[pi]` / `[cursor]` 标签 > `aiExecutor` > 默认 `claude`，入队时锁定。

| 键 | 含义 |
|---|---|
| `claudeModel` / `claudeEffort` | 模型和强度。**别删**：没配时会继承本机个人设置 |
| `claudeAnalysisModel` / `claudeAnalysisEffort` | 只读分析阶段单独指定 |
| `claudeIntentModel` / `claudeIntentEffort` | 读消息那一步单独指定；换之前先跑 `node scripts/lark-replay-intake.mjs --live` |
| `codexModel`、`piModel`、`cursorModel` 等 | 其它执行器的模型 |
| `executorGuard` / `executorSandbox` | 权限层（默认开）、系统沙箱（默认关） |
| `finalChecks` | 额外的终检命令：`{ typecheck, tests, timeoutMs }` |
| `fixReview` | `enabled: false` 关掉修 bug 后的独立复核 |
| `scopeBudgets` / `claudeMemoryDir` / `commitPrefix` | 改动行数提醒线、共用记忆目录、提交标题前缀 |

环境变量：`LARK_KEEP_AWAKE=0` 关防睡眠，`LARK_WAKE_CATCHUP=0` 关开盖补拉，`LARK_TASK_BUDGET_MS` 单任务总预算（默认 150 分钟）。

## 环境、测试号、出网

| 键 | 含义 |
|---|---|
| `envSites` | 环境地址。dev / test / pre 取自 PTC 的登记表，这里只补它没有的（如 `online`） |
| `envBranches` | 环境对应的分支，默认同名 |
| `testAccounts.<环境>` | 测试号和登录方式，`tools/env-login.mjs` 用 |
| `testData` | 原话明确要造测试数据时，放开哪些环境 |
| `egress` | 出网范围的补充：`testWriteEnvs`、`readPostPaths`、`loginCodeTypes`，口径见 `lib/lark-egress-policy.mjs` |

## bug 表、汇报、群

| 键 | 含义 |
|---|---|
| `bugTable` | 表格位置、字段和状态的对应；`watch.enabled` 打开两档调度：平时读通知 60 分钟、对账 120 分钟；测试中工作时间读通知 1 分钟、对账 15 分钟 |
| `shipOnline` | 「发 OL」送审发到哪个群、@ 谁：`{ chatId, reviewer }`。`chatId` 必填，没配就不推、不建 MR |
| `dailyReport` / `digest` | 日报（默认工作日 19:00）、「等你决定的」汇总（默认工作日 09:30–19:30 每小时一次，没有条目不发） |
| `chatRetention` | 自动退群：30 天没人说话，或听群里负责人已不在。`keep` 里的不退 |
| `recentContextHours` | 读上文时近几小时的消息全留，默认 4 |
| `intake` / `docIdentity` / `joinGreeting` | 连发去抖、建文档的身份、进群打招呼 |
| `selfHeal` | 自修和维护开关：`drainRestart`、`doctor`、`autoApplyCorrections` |

## 凭据

都在 `~/.config/acme-lark/`，0600：`gateway-secret`（首次 `lark-bot start` 自动生成）、`claude.env`、`claude-auth`。网页版 Lark 的登录态在 `~/.config/lark-web`，掉了用 `node scripts/lark-web-send.mjs login` 扫码恢复。
