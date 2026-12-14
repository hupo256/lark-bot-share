# Lark-bot 接入工作流

> Lark Bot 子系统文档之一，索引见 README.md（未随包）。
> 本文是**入门介绍**：这个系统是什么、怎么跑起来的、一条群消息如何变成一次代码修复。深入细节请按 README 路由到三份专题文档。

## 1. 这是什么

lark-bot 是跑在**本机**的一套常驻服务：群里 @ 一下机器人、私信它、回它的消息（或在 bug 多维表格里派一条记录），它就自动领取任务、调 AI CLI（Claude / Codex / Pi / Cursor）在 git worktree 里修代码、跑校验、本地提交，然后把结论用一段人话回在原消息下（11-01 起不发卡片；群里的话 12-01 起从 aven 的账号发、结尾带「（Aven.bot）」，私信负责人仍用 bot 身份）。

它是**机器级全局单例**（一个 gateway + 一个 worker + 按需的 poller），代码集中在 lark-bot 仓库（`/Users/you/github/lark-bot`），由 macOS launchd 托管，不依赖公网 tunnel。

## 2. 整体架构

```text
┌─ Lark 侧 ──────────────────────────────┐
│ 群消息 @bot / @负责人                    │
│ bug 多维表格（负责人=我 且 待处理/验退）    │
└──────┬───────────────────┬─────────────┘
       │ 长连接事件          │ 定时轮询
       ▼                   ▼
┌─ lark-gateway.mjs ──┐  ┌─ lark-bugtable-poller.mjs ─┐
│ lark-cli event       │  │ base +record-list → 投递   │
│ consume 收事件        │◄─┤ POST /lark/tasks           │
│ 白名单/幂等/入队       │  │ done 后回写表格状态          │
│ HTTP 任务队列 :3005   │  └────────────────────────────┘
│ 回话 / 私信（出口）    │
└──────┬──────────────┘
       │ claim / status 回写（本地 HTTP + 共享密钥）
       ▼
┌─ lark-worker.mjs ───────────────────────┐
│ 按 worktree 并行调度（同 worktree 串行）    │
│ → spawn AI CLI 执行                     │
│ → 规范闸 / 终检 / 可信度交叉校验            │
│ → git 本地 commit（干活这步不 push）        │
└─────────────────────────────────────────┘
```

三个进程，三种来源，一条统一链路：

| 进程 | 角色 | 常驻方式 |
|------|------|----------|
| `lark-gateway.mjs` | 事件接入 + 任务队列 + 对人说话（出口） | launchd `KeepAlive` |
| `lark-worker.mjs` | 领任务、跑 AI、提交、回写 | launchd `KeepAlive` |
| `lark-bugtable-poller.mjs` | bug 表 → 投递任务 → 回写状态 | launchd，按需开关、空闲自动收工 |

## 3. 一条消息的旅程

```text
群里 @bot /xxx 页面 light 模式背景色不对   （或：私信 bot、回复 bot 的消息、群里光一条 @bot；只 @ 负责人 / @所有人 的不处理，编辑过的消息不管）
  ↓ ① lark-cli 长连接投递 im.message.receive_v1 事件
  ↓ ② Gateway：白名单校验（fail-closed）→ message_id 幂等 → 带任务 id 的固定口令（结单 / 取消任务 / 重开任务 / 继续任务 <id>、「发 <环境> <需求号>」）直达；
       锚到挂起单的回复只按结构判（lib/lark-control-channel.mjs）：没话只有材料的直接续跑，只 @ 了别的同事的静默，带了人话的一律交前台读、带上锚点
  ↓ ③ 上下文包：被引用消息 + 话题回复 + 本群最近的消息（含 bot 自己的话）+ 这个人正在进行的事 + 锚点 → 落盘为 received task
  ↓ ④ 前台（lib/lark-front-desk.mjs，frontDesk.mode 默认 on）一趟读懂这条：是什么、要不要动手、接不接着已有的单（结单 / 先放着 / 问进度 / 重开 / 补料，解读字段 control / continues），
       再用 aven 的口吻直接写好回话；代码只按解读字段执行、核权限和状态（lib/lark-intake-resolve.mjs）。能用表情说清的只贴表情（要动手的单贴 OK 当回执）；
       问 bot 自己的直接答完；拿不准的落疑似单私信负责人放行；分类失败不回话、私信负责人
  ↓ ⑤ 分流：代答 / 实测 → 单趟只读；改码 → 准备 / 复用 worktree（有人类 WIP 则改路由到隔离 hotfix 分支）；
       新需求 + PRD 定出唯一需求号的改码单走 PTC（见下）；bug 表来的走 bug 流程（见下）
  ↓ ⑥ 注入规则上下文 + 项目文档 → spawn AI CLI：先只读分析出修改范围契约，再实施（默认 30min 硬超时）
       修 bug 的单：同一单已提交过 2 轮还没好，分析要换方向、定不下来就停下问人（lib/lark-fix-rounds.mjs）；改完另开只读会话复核一遍，有发现交回改的会话处理一次（lib/lark-fix-review.mjs，只记不拦）
  ↓ ⑦ Worker 亲自跑终检：git diff --check + 触达文件 Biome + 改动相关单测 / 类型检查 + done 可信度评估 + 范围契约核对（拦不拦只看 lib/lark-check-policy.mjs）
  ↓ ⑧ 通过 → 本地 commit（带 lark-task: <id> trailer）；不通过 → failed（越界 → 待确认扩大范围）
  ↓ ⑨ 回写 Gateway（status + 结构化 outcome）→ 出口（lib/lark-group-exit.mjs）回原消息一段人话：群里从 aven 的账号发、带「（Aven.bot）」，分身停着就改投负责人私信；
       负责人的事项进私信（bot 身份）
  ↓ ⑩ bug 表来源额外按流转表回写记录状态（lib/lark-bug-record-io.mjs，回写成功才落 done）
```

- **PTC 分流**：新需求、PRD 定出唯一需求号、要改码的单（`lib/lark-work-context.mjs` `isPtcTask`）在 `~/github/<需求号>` 按 PTC SKILL 单趟跑完整个需求，bot 收尾做终检和提交；被重启 / 超预算打断时下一代续原会话接着做（见 plan-ptc-resume-2026-12-01.md（未随包））。谁能触发只看授权表 `ptc_start`：aven / Marlow / Ralph 发的 PRD 直接开工，别人发的落疑似单，私信负责人回「继续任务 <id> 做」才放行（aven 12-01）。
- **bug 流程一句话**：表通知 / 对账 / 评论 @bot / 表里改动 → 领单改「修复中」→ 分诊（不是前端的转交、设计如此、等人拍板）→ 改码，worker 自己跑改动相关单测 / 类型检查 → 提交 → 合并队列（只改界面的跑浏览器检查）→「待推版」→ 收口绿了私信 aven「可以发了」，他说「发 test <需求号>」才发 → 发之前本地自测 check.mjs 必须过 → 发之后只核部署（版本 / 产物 / 冒烟）→「已推版」、表评论 @ 测试复验（评论走出口、bot 身份）。负责人重开已修完的单，表状态回「修复中」。细节见 plan-bug-flow-2026-11-27.md（未随包）。

关键边界：**干活的这一步只本地 commit，不 push、不开 PR、不合并**——产出的是「候选修复」。**bot 不自动发版**（aven 12-01：dev / test / 修好重发 / 被拦下续发全关）：能发了只私信负责人「可以发了」，负责人当次说「发 <环境> <需求号>」，才由发版流程（`lib/lark-ship.mjs`，命令行同一份 `scripts/lark-ship.mjs`）推分支、建 MR 合进环境分支，每说一次做一次。收信、分类、出口的细则见 [task-boundaries-and-reply.md](./task-boundaries-and-reply.md) §4 / §7。

## 4. 信任与安全模型（为什么是这样做）

- **fail-closed 白名单**：信任边界是白名单群（推荐 `allowedChatIds:"auto"` = bot 所在群动态成员制）；没配任何白名单就拒绝所有事件。`@所有人`/`@负责人`（没叫 bot）的消息 2026-11-02 起不再触发（之前经只读意图分类入队，判归属太复杂、准确性低，aven 决定先关掉）。
- **本地 API 鉴权**：Gateway 写接口必须带 `LARK_GATEWAY_SECRET`（0600 文件注入，不落 plist）；缺失即拒绝启动——「只绑 127.0.0.1」不构成边界。
- **身份复用 lark-cli**：收消息、读话题、下图、读写多维表格走 lark-cli 已登录的 bot 身份（keychain），配置里不放 appSecret；发消息用谁的身份只问去向表 `senderIdentityOf`（群里用 aven 的用户身份、私信负责人和 bug 表评论用 bot 身份，12-01）；应用令牌由 lark-bot 铸一次共用（`lib/lark-tenant-token.mjs`，secret 只在 0600 的 `~/.config/acme-lark/lark-app-secret`，见 runtime-and-scheduling.md）。
- **人类 WIP 不可侵犯**：目标 worktree 已有未提交改动时，任务改道隔离 hotfix worktree；命中人类分支时只 scoped 提交本任务实测文件。
- **无人值守防线**：任务租约回收孤儿（40min）+ claim epoch fencing（迟到回写 409）+ 死信 cap + AI 超时 < 租约的启动断言。
- **不谎报完成**：done 但零 diff、修复类只动测试文件 → 降级人工复核，不报「做完了」；L2 契约改动看 worker 自己跑的类型检查（app-typecheck），有新增报错 / 没验到只在结论里带一句。三道都登记在检查表（`lib/lark-check-policy.mjs` 的 `done-empty-diff` / `done-tests-only` / `done-l2-typecheck`），拦不拦只看表、每次记账（12-01 C4）。
- **改动边界可核对**：会改代码的任务先只读分析出 `scope` 契约，收尾用实测 diff 核对；越界 / 碰禁区 / 超行数不提交，负责人回那条话「确认扩大范围」后续跑（只认负责人，授权表 `approve_scope`）。

## 5. 配置与运维

- **单例配置**（gitignore）：`runtime/lark-bot.local.json` —— 项目、白名单、执行器与模型、bug 表字段映射。
- **执行器切换**：任务 `[claude]`/`[codex]`/`[pi]`/`[cursor]` 标签 > 配置 `aiExecutor` > 内置默认 `claude`；入队时锁定，审计里可查。
- **运维入口**：`lark-bot {start|stop|restart|status|logs|poll-on|poll-off|failed|retry|clean}`（`scripts/lark-bot`，`~/.local/bin/lark-bot` 为薄入口）。
- **观测**：`lark-bot status` 汇总 gateway/worker/poller 健康、执行器与模型 readiness、任务积压、挂起盘点、代码/配置 stale。
- **审计**：`runtime/lark-audits/<PROJECT>/<taskId>-e<epoch>.json/.log`，标记 `assuranceMode=lark-lightweight`、`deliveryAuthority=false`。

## 6. 进一步阅读

| 想了解 | 看 |
|--------|-----|
| 入队契约、命令类型、执行器细节 | [gateway-and-worker.md](./gateway-and-worker.md) |
| 生命周期、确认边界、任务控制通道（回 bot 的话怎么落到原单） | [task-boundaries-and-reply.md](./task-boundaries-and-reply.md) |
| 长连接健壮性、bug 表路由、并行调度 | [runtime-and-scheduling.md](./runtime-and-scheduling.md) |
</content>
