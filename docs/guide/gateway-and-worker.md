# Gateway 与 Worker

> Lark Bot 子系统文档之一，索引见 README.md（未随包）。
> 本文覆盖群内 @ 应用触发任务的基础链路、Gateway 契约、命令类型、Job 字段、Worker 执行规则与项目级配置。

## 1. 基础链路

```text
Lark 群 @应用，或 @配置的项目负责人
  ↓
Lark 事件订阅 im.message.receive_v1
  ↓
Bot Gateway 校验、解析、幂等入队
  ↓
Claude / Codex / Pi / Cursor Worker 领取任务
  ↓
读取 PRD 缓存 / 存量项目文档与当前项目代码
  ↓
按任务类型改文档 / 改代码 / 自测 / 输出差异
  ↓
回群通知结果
```

## 2. Bot Gateway 要求

Bot Gateway 是独立的本机常驻服务，不放进 `apps/web` 运行时。当前由 `lark-cli event consume im.message.receive_v1` 长连接接收事件，不需要公网 tunnel 或自建 challenge / 验签端点。它负责：

- 只接受白名单群和白名单用户。信任边界是**白名单群**：群内 QA / PM / 后台 @ 都能触发，群消息只按群放行、不按发送人过滤；p2p 直发才按白名单用户放行。**推荐动态成员制 `allowedChatIds:"auto"`**：白名单 = bot 当前所在的群（`im +chat-list`），新群拉进去即时响应、无需改配置或重启（未知 chat 首次 @ 自动刷新再判）。**fail-closed 硬规则**：完全没配任何白名单（`allowedChatIds` 非 `"auto"` 且群 + 用户皆空）时拒绝所有事件，绝不因配置漏填而放行所有人。
- 只处理三种触发：群里 `@应用`、私信、回复 bot 的消息，都先过意图分类再决定开跑 / 自答 / 追问 / 疑似 / 只记一笔 / 忽略。**只 `@所有人` 或只 @ 负责人（`taskMentionOpenIds`）的消息 11-02 起不再送分类**（判「是不是负责人的活」太难、准确性低），只作为之后 @bot 时的上下文。普通群聊永远不调用 AI。
- `@负责人` 代理触发依赖 Lark 应用的“获取群组中所有消息”只读权限（申请项为 `im:message.group_msg:readonly`；当前应用 scope API 展示 tenant `im:message:readonly`）及 `im.message.receive_v1` 事件订阅；未获该权限时 Lark 不会投递未 @bot 的群消息，代码侧无法补救。
- 前置分类必须持久化 `received` 后由 Worker 执行；Claude 仅开放 Read + plan 权限，Codex 使用 read-only + network off。分类失败（瞬时错误先重试两次）落 `intake_failed`、不改代码、不发群失败卡，挂着的「收到」也撤掉不发（先说「稍后回你」再永久静默等于骗人），只私信负责人一句（11-03 R6）；分类结论与 CLI 输出进入执行审计。全量消息中的 `sender_type=bot` 必须在触发判定前丢弃，防自身卡片回流。
- 使用 `message_id` 做幂等，避免重复执行。
- 私信里的空消息丢掉；群里光一条「@bot」（没正文、没附件、没引用）照样建 `received` 进分类，上下文包标「无附言，只 @ 了机器人」，按本人上一条的事判（11-03 livesite 回放 10-26：人在自己上一条后面单独 @ 一下催 / 接话，原来被丢）。
- 将消息解析为 Job，写入任务队列。
- 提供任务领取、任务状态回写和群通知能力。

上下文与图片读取要求：

- 收发消息、读取话题和下载图片统一使用 `lark-cli` 已登录的 bot 身份（keychain）；自定义机器人 `webhookUrl/secret` 只能作为发消息通道，不能读取上下文或图片。
- 当 @ 消息位于话题内，Gateway 会合并被引用消息和同话题其他真人回复，并下载父消息、当前消息及兄弟回复中的图片；机器人卡片不回灌给 AI。读取话题需群消息历史权限。
- 图片按实际任务项目保存到 `runtime/lark-attachments/<PROJECT-ID>/<messageId>/`，`localPath` 写入 task；下载失败时保留 `imageKey/width/height/downloadError`，明确报告技术原因，不泛化成“任务信息不足”。
- 附件目录默认保留 7 天，Gateway 启动时及此后每小时按目录 mtime 清扫；可用 `attachmentRetentionDays` 调整。

## 3. 推荐命令类型

群内 @ 应用时，建议把意图写清楚：

```text
@Codex 文档：整理 docs_tdd，补充 QA 用例流程
@Codex 修复：/xxx 页面 light 模式背景色不对
@Codex 自测：跑页面桌面和 390px 移动端
@Codex API：根据 Swagger 校准 service 和 mock
@Codex QA：比对 QA 用例与 PRD 差异
@Codex 状态：汇总当前分支、未提交变更、验证结果
```

支持的通用类型：

- `文档 / docs`：只改文档或补规则。
- `修复 / fix`：修 bug 或 UI 偏差。
- `自测 / test`：运行验证并汇总结果。
- `API / api`：校准接口、schema、mapper、mock。
- `QA / qa`：比对 QA 用例、执行回归。
- `状态 / status`：只读状态并回群。

QA 测试用例实跑（aven 11-16）：负责人私信或 @bot「PR-xxxx 跑用例 <用例文档链接>」（没给链接按「<需求号> 测试用例」搜）/「PR-xxxx 重跑没过的用例」，或本机 `node scripts/lark-qa-run.mjs <需求号> [链接]`：dev 上先建共用准备活动并对照 PRD 查用例，按模块每 6 条一批、各批同时跑（`qaRun.maxParallel`，默认 3），报告建飞书文档只私信负责人。代码在 `lib/lark-qa-cases.mjs`（纯函数）+ `lib/lark-qa-run.mjs`（网关）。

命令类型判定分两条来源，`classifyCommandType` 统一返回 `{type, source}`：

- **显式前缀（`source:'explicit'`）优先**：首行以上述前缀开头即为权威口径，可据此改写外部系统状态（如 bug 表回写完成值）。
- **自然语言兜底（`source:'inferred'`，仅群消息）**：无显式前缀时，只在文本**同时**满足「项目级主题（项目/需求/任务…的状态·进度·阶段，或"做到哪""下一步"）」+「明确问句/查询信号」，且**不含任一缺陷信号或写操作动词**时才推断为 `status`。缺陷信号（如"转圈""白屏""报错""不显示""字段""接口"…）或写操作动词（修复/修改/更新/实现…）**一票否决**。例："这个项目现在做到哪了？"→ 只读查询；"项目状态一直转圈"「状态字段不显示」"修复项目状态显示错误"→ 均按变更任务处理。
- **bug 表只认显式前缀**（`readBugCommandType` 走 `parseCommandType`，不做自然语言兜底）：把一条真 bug 误判成 status 会让它走只读沙箱、零改动 done、并把记录回写成完成值离开待处理筛选而无人再复核，代价不对称，故 bug 表记录只有标题显式写「状态：…」才当只读查询；QA「验退」恒按 `fix` 处理。
- **推断来源绝不写回完成值**（纵深防御）：`source:'inferred'` 的只读判定不回写 bug 表 `readOnlyDoneValue`，保留原状态待人工复核；结果卡追加「本条按只读查询处理，如判断有误请回复」，可纠偏。

不清晰的消息只回复需要补充的信息，不自动猜测执行。

## 4. Job 字段

Job 至少包含：

| 字段 | 说明 |
|------|------|
| `jobId` | 任务 id |
| `source` | 固定为 `lark` |
| `chatId` | 来源群 |
| `messageId` | Lark 消息 id，用于幂等 |
| `operator` | 触发人 |
| `project` | 项目名 / 当前需求 |
| `commandType` | `docs / fix / test / api / qa / status` |
| `rawText` | 原始消息摘要 |
| `scope` | 影响范围 |
| `approvalRequired` | 是否需要人工确认 |
| `createdAt` | 创建时间 |

## 5. Worker 执行规则

Claude / Codex / Pi / Cursor Worker 领取任务后：

1. 先读取 Worker 在提示词里列出的文档：本仓 `docs/guide/task-boundaries-and-reply.md`，以及当前项目文档。项目文档优先取 PRD 缓存 `~/.prd-cache/<ID>/`：rev 最大的 `r<rev>/prd.md`（没有则 `manual/prd.md`）加 `<ID>/` 下的 `checklist.md` / `plan.md`；缓存里没有该项目时不列项目文档（docs_tdd 已归档，不再读取）。
2. 按命令类型决定只改文档、改代码、跑自测或输出差异；任务正文含 Figma 链接时，非只读任务先用 `figma-spec.mjs` 把规格落到本轮审计目录并注入 prompt。
3. 改代码前先更新必要文档或任务说明。
4. 代码变更后运行触达文件 Biome。
5. UI / 交互变更后验证桌面、390px H5、dark / light。
6. 输出 diff 摘要、验证结果、风险和待确认项。
7. 完成后回原消息一段人话（11-01 起不发卡片，走出口 `lib/lark-group-exit.mjs`）。结论连续发送失败时持久化为 `result_pending_receipt`，由 Gateway 定时重试，送达前不进入可自动清理的终态；修复发送能力后可用 `lark-bot receipt-retry <id>` 恢复重试，且不会重复执行 AI 或提交。Worker 仍会用内置扫描器（`scripts/code-rules.mjs --json`，默认基线 `origin/online`，见 [lark-code-rules.mjs](../../lib/lark-code-rules.mjs)；扫描器缺失或跑不成时只记 `ran:false`）在任务 worktree 里跑规则扫描：命中本次改动文件的 error 会阻断（出口是修掉，或在该行/上一行写 `code-rules-ignore <RULE-ID>: <理由>`），扫描详情或解析失败原因只写审计与日志，不展示在普通群结果卡中。
8. 完成后 bot 会把**自己产生的改动**本地提交（临时 worktree 提交到其 hotfix 分支；命中已有 worktree 提交到其当前分支），但干活这一步**不 push、不开 PR、不合并**，留待人工 review；发版只在负责人当次说「发 <环境> <需求号>」时由发版流程推分支、合进环境，bot 不自动发版（aven 12-01）。临时 worktree 的提交标题是 `<commitPrefix>: <摘要> [<id>]`，前缀缺省 `lark hotfix`，业务仓 commit-msg 钩子要求 `<type>(<scope>): 主题` 时在运行配置填 `commitPrefix`（11-03 livesite 回放：livesite-react 钩子把「lark hotfix: …」全拒了、任务降级 failed）；命中已有 worktree 的提交标题仍是 `lark task: …`。提交正文带 `lark-task: <id>` trailer（标题里的 `[<id>]` 给人看，trailer 供 `git log --grep '^lark-task: <id>'` 精确对到「群里哪条反馈 → 哪个提交」）。绝不自动提交人类的既存 WIP：命中的已有 worktree 在任务开始前若已有未提交改动，任务会改路由到隔离的临时 worktree，bot 的改动落隔离分支、完全不碰人类工作区。

任务生命周期、自动执行 / 必须确认的具体边界与回复格式见 [task-boundaries-and-reply.md](./task-boundaries-and-reply.md)。

## 6. 项目级配置要求

该 bot 是**机器级全局单例**（一个 gateway + 一个 worker，launchd 常驻），代码与运行时集中在 lark-bot 仓库（`/Users/you/github/lark-bot`）：启动薄包装 `runtime/lark-worker.mjs` 只调用仓库根的 `lark-worker.mjs` 并传入 `runtime/lark-bot.local.json` 的绝对路径。Gateway 轮询、任务领取、Codex prompt、状态回写、空任务失败处理和兜底完成消息都由公共 Worker 维护；不得在项目目录复制完整 Worker 实现。单例配置（webhook/appToken/bug 表等，gitignore）为 `runtime/lark-bot.local.json`；路径类配置（`consumerRoot`、`prdCacheRoot`）与环境变量的优先级见 [../README.md](../../README.md)。

AI 执行器固定为 `claude` / `codex` / `pi` / `cursor` 四种，内置默认值是 `claude`。选择优先级为：任务指定的 `aiExecutor` > `lark-bot.local.json.aiExecutor` > wrapper 参数 > 内置默认值。执行器选择**不读取环境变量**，避免 launchd 或终端残留环境覆盖本机配置。

群消息首个文本位置可用 `[claude]` / `[codex]` / `[pi]` / `[cursor]` 单次覆盖，标签后可直接接正文；消息最前面的连续图片占位符不算正文，因此“图片 + `[pi]` + 正文”仍由 Pi 执行。正文已经开始后出现的标签不触发切换。外部投递可在任务体中传 `aiExecutor`。未知值拒绝；Gateway 在入队时确定并持久化执行器，审计记实际执行器，因此修改默认配置不会改写已经入队的任务。

机器级默认值写在 `runtime/lark-bot.local.json` 的 `aiExecutor`，修改后执行 `lark-bot restart`，再用 `lark-bot status` 检查实际执行器。模型配置按执行器分开：Codex 使用 `codexModel` / `codexReasoningEffort`，Pi 使用 `piProvider` / `piModel` / `piReasoningEffort`，Cursor 使用 `cursorModel`；未配置时由对应 CLI 使用自身默认值。范围契约的改动行数上限用 `scopeBudgets` 覆盖（如 `{ "bugfix": 150, "qaFeedback": 250 }`，键可写 workKind 取值或 `WORK_KINDS` 键名，填 `null` / `0` 表示不设上限），缺省 bugfix 120 / qa_feedback 200 / requirement 400。

Claude 鉴权用 `lark-bot claude-auth local|proxy` 一键切换（不带参数查看当前模式，`status` 的 executor 行也显示 `auth=`）：`proxy`（默认）走 `~/.config/acme-lark/claude.env` 里的第三方网关 key，`local` 由 `launchd-node.sh` 剥掉 `ANTHROPIC_*` 网关变量、改走本机钥匙串登录。只写模式文件 `~/.config/acme-lark/claude-auth`，不改 `claude.env`；切换会自动 restart。Codex、Pi、Claude 的 Worker 启动时都会真实调用一次模型做就绪探针（claude 的 `--version` 不验鉴权，网关欠费 402 或本机未登录只有真实调用才暴露），探针失败则 restart 失败。

bug 表来源的修复任务在实施前先跑**只读分诊**（`lib/lark-triage.mjs`，四种执行器都跑，前后 git 快照必须一致）：Worker 先确定性采集 bug 的环境 / 涉及端口 / 创建时间、分支上未推送与 bug 创建之后的提交、已迁移到 `apps/web-next` 的模块清单，分诊结论四选一——`frontend_fix` 才进入实施（结论随实施提示下发，只改分诊定位的 app / 位置）；`already_fixed_in_code`（当前代码已符合预期，多为环境未部署含修复的版本）与 `not_frontend`（后端 / App / 产品口径）直接落 `no_change_needed` 回群说明判定、依据、相关提交与下一步，不改代码；`needs_info` 落 `waiting_confirmation`。Web 双实现口径：已迁移到 web-next 的页面以 web-next 为准，apps/web 同名旧实现不作为依据；未迁移的页面看 apps/web。群里 @ 交办的任务不分诊。

非只读任务四种执行器都走两阶段：先只读分析（输出结构化修改范围契约 `scope`），前后校验 git status/diff 不变，分析可继续才进入实施；只读查询中 Claude、Pi、Cursor 仍单趟（Codex 保持原两阶段）。只读分析的权限：Codex 用 `read-only` 沙箱，Claude 只放 Read/Grep/Glob 与只读 git/rg（`--json-schema` 结构化输出），Pi / Cursor 靠前后快照兜底。收尾时 Worker 用实测改动核对契约，越界 / 碰禁区 / 超行数不提交、挂起待人回复「确认扩大范围」，详见 [task-boundaries-and-reply.md](./task-boundaries-and-reply.md) §3.1.1。四种执行器都接收同一份精准规则上下文，并把结构化结果落盘后由 Worker 统一回写 Gateway；执行器自身不直接回调 Gateway。

审计写入 `runtime/lark-audits/<PROJECT>/<taskId>-e<epoch>.json/.log`：记录附件、规则来源/版本、分析/最终结果、Gateway 状态和 CLI 输出；该目录已 gitignore。

对话层（2026-11-01）起新增的可选配置键（11-03 加了 `repoLabel` / `commitPrefix`），都有默认值：

| 键 | 含义 |
|---|---|
| `ownerMap` / `memberRoles` | 名字 → open_id / 名字 → 角色：分类器识别发送人、群里 @ 待跟进的人 |
| `projectOwners` | `{ 需求号: { 角色: 名字或 open_id } }`：bug 判了不归前端、结论没点名且负责RD 只有负责人时，按归属（后端 / 产品…）把负责RD 转给这个需求的对口人 |
| `internalNames` | 内部同事名单：阻塞要材料时不往群里 @ 他们 |
| `intake` | `{ quietGapMs, maxWaitMs, fastLaneMs }` 分类去抖：@bot / 私信走快道不等；只 @ 负责人的等安静期（默认 60s，封顶 180s） |
| `envSites` | 环境地址：实测任务按上下文点名的环境 curl。PTC `browser-sites.json` 登记了的（`_envHosts`：dev / test / pre）自动取 `https://www.<主域>`，这里只补 PTC 没有的（如 `online`）；同名的以 PTC 为准，体检报重复 / 冲突（`lib/lark-env-sites.mjs`）。放写的环境 `egress.testWriteEnvs` 缺省取 PTC 的 `_envRealWrites`，这里写了只能收窄 |
| `docIdentity` | 建 Lark 文档（超长群消息 / 材料）用的身份，`bot` / `user`（默认 user） |
| `joinGreeting` | 进群时在群里说的一句；默认 `false` 不说，只私信负责人绑定结果 |
| `digest` | `{ at: "09:30", enabled }` 每日「等你决定的 n 条」私信 |
| `dailyReport` | `{ enabled, at: "19:00", days: [1, 2, 3, 4, 5] }` acme 日报（11-02）：工作日到点 gateway 建系统任务、worker 脚本生成（今天经手的任务 / bug 表我名下进度 / acme-web 各环境今天的提交 / 等你决定的），**只私发** `notifyOpenId`，不发群；记账 `runtime/lark-daily-report-state.json`，同一天不重发，合盖错过的开盖后 24h 内补发。私信 bot「发日报」现要一份（已发过就提示），「重发日报」照发。`enabled: false` 只关定时。实现 `lib/lark-daily-schedule.mjs` / `lib/lark-daily-report.mjs` |
| `chatRetention` | `{ enabled, idleDays: 30, at: "09:35", keep: [] }` 自动退死群（11-02 起，aven 12-08 改口径：留不留看群死没死，不看多久没人 @——分身要接住所有 @aven，bot 在群里是实时推送，不在只能靠搜慢一分钟）：每天到点查一次 bot 所在群，退两种：① 群里 30 天没有任何人说话（最后有消息那天取本地消息镜像、抄进群活跃账；有人找 bot、有人直接 @负责人、拉进听群那一刻也算动静）；② 听群里负责人自己已经不在（用户身份列他的群，读不到不判）。退了合并私信「已退出」，不提前提醒；之后有人在里面 @负责人，听群会自动拉回。时钟从新口径第一次跑那一刻起算、不回填历史。永远不退：`keep` 里的 chat_id、bug 表群（`bugTable.chatId` / `bugTable.watch.notifyChatId`）（livesite-bot 是同一个飞书应用，它的流量这边看不见）、私信「留下 群名里的几个字」标过的；私信「退群列表」看待退 / 不退的群。退群要应用开通 `im:chat`、`im:chat.members:write_only`，没开时私信一次要开哪个、之后每天静默再试。记账 `runtime/lark-chat-activity-state.json`，实现 `lib/lark-chat-retention.mjs` / `lib/lark-chat-activity.mjs`。例：`"chatRetention": { "keep": ["oc_要永远留的群"] }`（其余用默认值；`enabled: false` 关掉巡检，私信指令照样能用） |
| `personaPath` | 负责人 persona 文件（默认 `runtime/persona/aven.md`）：口吻 / 取舍 / 常见问题怎么答，进分类器与代答提示 |
| `principalReplyWindowMs` | 负责人私信锚到上一条通知的窗口（默认 12h） |
| `repoLabel` | 分类提示里「只做 X 的事」的仓名（默认 `acme-web 前端仓`；11-03 livesite 回放台填 livesite-react） |
| `commitPrefix` | 临时 worktree（hotfix 分支）提交标题前缀（默认 `lark hotfix`，命中已有 worktree 的不受影响）；业务仓 commit-msg 钩子要求约定式标题时填，如 `feat(bot)` |

回写接口 `POST /lark/tasks/:id/status` 多一个 `outcome`（结构化结果：summary / nextStep / blockers / report / groupReply / detailDoc / followUps / changedFiles / change），网关 `normalizeOutcome` 后存 `task.outcome`，人话出口只读它。
