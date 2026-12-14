/**
 * claude 命令行的「宿主层」参数（从 lark-ai-executor 拆出，体量预算）：模型 / 强度、宿主隔离（--strict-mcp-config /
 * --setting-sources）、系统层（--append-system-prompt）、无头摘工具与 git 硬拦。纯函数，不起进程。
 * 设计见 docs/plan/upgrade-plan-context-layers-2026-11-01.md（S1 / S2）。
 */

// 各执行器在本地配置里的模型/推理强度/Provider 键名不同；缺省时返回空，由 CLI 自己决定默认值。
// claude：`claudeModel` / `claudeEffort`（兼容旧键 model / reasoningEffort）；`claudeAnalysisModel` / `claudeAnalysisEffort`
// 给只读分析 / 分诊阶段单独指定（分析要全面精确，实施要快），缺省同任务模型与强度。
// `claudeIntentModel` / `claudeIntentEffort` 给前置意图分类单独指定（11-02 实测：分类耗时几乎全是生成输出，
// Opus low 比 high 中位快 40%、53 条回归集无新增误判；换 Sonnet / Haiku 不更快、反而漏判），缺省同任务模型与强度。
export const resolveAiModelConfig = (localConfig, executor) => {
  if (!localConfig || typeof localConfig !== 'object') return { model: null, reasoningEffort: null, provider: null, analysisModel: null, analysisEffort: null, intentModel: null, intentEffort: null }
  switch (executor) {
    case 'codex':
      return { model: localConfig.codexModel, reasoningEffort: localConfig.codexReasoningEffort, provider: null }
    case 'pi':
      return { model: localConfig.piModel, reasoningEffort: localConfig.piReasoningEffort, provider: localConfig.piProvider }
    case 'cursor':
      return { model: localConfig.cursorModel, reasoningEffort: null, provider: null }
    case 'claude':
    default: {
      const model = localConfig.claudeModel || localConfig.model || null
      const reasoningEffort = localConfig.claudeEffort || localConfig.reasoningEffort || null
      return {
        model,
        reasoningEffort,
        provider: null,
        analysisModel: localConfig.claudeAnalysisModel || model,
        analysisEffort: localConfig.claudeAnalysisEffort || reasoningEffort,
        intentModel: localConfig.claudeIntentModel || model,
        intentEffort: localConfig.claudeIntentEffort || reasoningEffort,
      }
    }
  }
}

// 模型命名空间：同一个模型在不同 API 线路上名字不同（uniaix / 本机订阅用裸名 `claude-opus-5-5`，reachvpn 要
// `@hqex-react-aventong-3/claude-opus-5-5`）。运行配置只钉裸名，前缀由 claude.env 的 LARK_CLAUDE_MODEL_NAMESPACE
// 给出——它和 key / base_url 由 `apikey <线路>` 一起写，切线路不用改运行配置（11-04 切线路后 bot 停摆的教训）。
// 已带 `@…/` 前缀或已带本前缀的模型名原样传，不重复加。
export const namespacedClaudeModel = (model, namespace = process.env.LARK_CLAUDE_MODEL_NAMESPACE) => {
  if (!model) return model
  const ns = String(namespace || '').trim()
  if (!ns || model.startsWith('@') || model.startsWith(ns)) return model
  // 以 `-` 结尾的是直接拼的前缀（reachvpn LiteLLM：`HQEX-REACT-Aven.t-3-claude-opus-5-5`），否则按 `ns/` 拼
  if (ns.endsWith('-') || ns.endsWith('/')) return `${ns}${model}`
  return `${ns}/${model}`
}

// claude 的模型 / 推理强度参数：缺省不传，由 claude.env 的 ANTHROPIC_MODEL（proxy）或账号默认（local）决定。
// 所有 claude 调用（任务 / 分析 / 分类 / 启动探针）都从这里出 --model，命名空间只在这一处加。
export const claudeModelArgs = ({ model, effort, namespace }) => {
  const m = namespacedClaudeModel(model, namespace)
  return [
    ...(m ? ['--model', m] : []),
    ...(effort ? ['--effort', effort] : []),
  ]
}


// 无头任务模式摘掉的 Claude 内建工具：会结束本轮 / 排程到未来（ScheduleWakeup、Cron*）、把活甩到别的会话或云端
// （Workflow、RemoteTrigger）、切换工作目录（EnterWorktree / ExitWorktree）。这些在交互式会话里合理，在 `-p` 一次性
// 工单里只会让会话提前结束、结果文件没写（livesite 教训 #31：模型把长命令放后台再 ScheduleWakeup「等它」，活干成了却报失败）。
export const CLAUDE_HEADLESS_DISALLOWED_TOOLS = Object.freeze([
  'ScheduleWakeup',
  'CronCreate',
  'CronDelete',
  'CronList',
  'RemoteTrigger',
  'Workflow',
  'EnterWorktree',
  'ExitWorktree',
])
// 「不 commit / 不 push」的硬拦（提交由 Worker 在终检后统一做）：只写在提示词里是软约束，跳过权限模式下照样能执行。
// deny 规则在 --dangerously-skip-permissions 下仍生效（11-01 探针：`cd x && git push`、`git -C x push`、`git -c a=b commit`
// 全拦，`git -c … status` 不误伤）。`git * push*` 兜住 git 与子命令之间夹 -C / -c 选项的写法。
export const CLAUDE_GIT_DENY_RULES = Object.freeze([
  'Bash(git push:*)',
  'Bash(git * push*)',
  'Bash(git commit:*)',
  'Bash(git * commit*)',
])
// 只读会话（分诊 / 分析 / 只读任务）Bash 白名单里不随配置变的那部分：查提交历史 / 搜代码。-p 模式下白名单外的调用直接被拒、
// 模型白走一轮再换写法（11-10 ~ 11-13 审计 187 次，E3）。11-14 按被拒最多的写法补四个，都不改工作区：
// - git fetch（15 次）：只更新远端引用，复测要核「修复在不在 origin/<环境分支>」；git 自己出网，不经 curl 壳 / node 预载，出网核对不拦它；
// - git ls-tree / ls-remote（7 次）：列某个提交里的文件、看远端分支在不在；
// - grep（23 次）：`curl … | grep -oE '…{0,60}'` 这类——grep 本来免审批，但正则里带 {n,m} / $ 时 Claude Code 认不出是只读就拒；
//   放行后路径仍受工作目录限制（11-14 探针：`grep -c x /etc/hosts` 照拒）。
// jq 不用放（Claude Code 内置免审批，探针里取字段 / select / 拼字符串都过）；node -e / python / sed 不放（等于任意代码 / 能写文件）。
export const CLAUDE_READ_ONLY_COMMANDS = Object.freeze(['git log', 'git show', 'git diff', 'git status', 'git branch', 'git rev-parse', 'git merge-base', 'git blame', 'git fetch', 'git ls-tree', 'git ls-remote', 'rg', 'grep'])
// 宿主隔离（docs/plan/upgrade-plan-context-layers-2026-11-01.md S1）：bot 的 claude 会话默认会吃进本机个人设置
// （~/.claude/settings.json 的 hooks / outputStyle / model / modelSettings 强度表、个人 skills）和账号级 claude.ai 连接器
// （Google Drive / Sheets / Docs / Figma，livesite 96 个实施会话里 40 个挂着）。换台机器这些全变，行为变了无处可查。
// - --strict-mcp-config：不给 --mcp-config = 一个 MCP 都不连（bot 的 Figma / Lark 文档都是 Worker 确定性预取，不靠模型选工具）。
// - --setting-sources project：只读业务仓 .claude/settings.json。前提是模型 / 强度已在本仓配置钉住——否则隔离后会静默
//   变成账号默认，所以没钉就不隔离（返回 null）并由 validateConfig / doctor 告警。claudeSettingSources 显式配置优先（回滚用，
//   如 "user,project,local" = 旧行为）。纯函数。
export const resolveClaudeSettingSources = (localConfig = {}) => {
  const explicit = localConfig?.claudeSettingSources
  if (typeof explicit === 'string' && explicit.trim()) return { value: explicit.trim(), isolated: !/\buser\b/.test(explicit), reason: '配置 claudeSettingSources' }
  const { model, reasoningEffort } = resolveAiModelConfig(localConfig, 'claude')
  if (model && reasoningEffort) return { value: 'project', isolated: true, reason: '已钉 claudeModel / claudeEffort，只读业务仓项目设置' }
  return { value: null, isolated: false, reason: '未钉 claudeModel / claudeEffort：不隔离个人设置（否则模型 / 强度会静默变成账号默认）' }
}
export const claudeIsolationArgs = (settingSources) => [
  '--strict-mcp-config',
  ...(settingSources ? ['--setting-sources', settingSources] : []),
]
// 前置意图分类的瘦身（11-04 livesite 回放省钱，b2 一趟分类 ~$0.10、146 趟占花费 11%）：分类是单发只读、一趟出 JSON，
// - --safe-mode：不注入本机 ~/.claude/CLAUDE.md（前端 React 规则）和自动记忆索引——分类用不上，每趟白吃 ~3.7k token；
//   也是更彻底的宿主隔离（换机器分类口径不变）。模型 / 强度 / 内置工具 / 权限照常（claude --help）。
// - DISABLE_PROMPT_CACHING：-p 每次都把整段提示按 1 小时缓存写入（2 倍输入价），单发调用下次根本读不到（实测跨调用命中 0）；
//   关掉后按普通输入计，同一提示实测 $0.112 → $0.064（两项合计）。只对分类关：分析 / 实施是多轮工具会话，缓存读是大头。
export const CLAUDE_INTENT_LEAN_ARGS = Object.freeze(['--safe-mode'])
// 单发只读调用（前台、分类 / 分身判断）关掉 Claude Code 的非必要请求（aven 12-09）：每趟另起一次 generate_session_title（haiku），
// 外加遥测、更新检查——-p 单发用不上，主请求照常（12-09 实测：开着 4 个请求来源，关了只剩 sdk 一个）。执行器的多轮会话不动。
export const CLAUDE_QUIET_ENV = Object.freeze({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' })
export const CLAUDE_INTENT_ENV = Object.freeze({ DISABLE_PROMPT_CACHING: '1', ...CLAUDE_QUIET_ENV })
// 执行器多轮会话（分诊 / 分析 / 实施）不读自动记忆（aven 12-09 token 不够用盘账）：执行器的 cwd 是业务仓 worktree，
// Claude Code 按 git 根把 ~/.claude/projects/-Users-aven-github-acme-web/memory/MEMORY.md（aven 自己在 acme-web 交互会话攒的，22KB）
// 塞进每一单的系统提示——12-09 实测首轮 80.6k → 69.2k（-11.4k），且每轮都按缓存读重付一遍；还会让执行器往他的记忆里写。
// 执行器要的规则走 ai-rules 路由（lib/lark-rule-routes），不靠这份记忆。单发调用已带 --safe-mode（同样不读），不用再加。
export const CLAUDE_EXECUTOR_LEAN_ENV = Object.freeze({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' })
// 系统层（驾驶规则）：追加到默认系统提示后面，不用 --system-prompt（那会把默认的工具指导与安全指令整个换掉）。
// --exclude-dynamic-system-prompt-sections 把 cwd / git status / 记忆路径挪进首条 user 消息，系统层跨任务、跨 worktree 逐字相同，
// 才可能命中提示缓存。分析与实施共用同一份：续会话沿用首轮快照（--system-prompt-snapshot 默认 on），两阶段口径一致。
export const claudeSystemPromptArgs = (systemPromptText) => systemPromptText
  ? ['--append-system-prompt', systemPromptText, '--exclude-dynamic-system-prompt-sections']
  : []

// 只读任务（readOnly answer / record）的结果文件写权限：只读任务不跳过权限、工具面只有只读白名单，结果却要模型写进
// Worker 给的临时 result.json。权限模式本仓不钉，跟着宿主走——业务主仓（已信任）是 auto，分类器放行 `cat > result.json`；
// 项目 worktree（如 ~/github/PR-02263，未信任）落回 default，Write / Bash 写全被拒，两轮都写不出结果（11-10 result_missing:92747837）。
// 这里给 Write 工具 + 只放行这一个文件的 Edit 规则（文件编辑类工具共用 Edit 规则；`//` 开头 = 绝对路径，按模型拿到的原样路径匹配，
// 11-10 探针：default 模式下 Edit(//var/…/result.json) 放行该文件、同目录其它文件仍拒；Write(…) 写法与 /private/var 写法都不生效）。
// 非绝对路径返回 null（不放行任何写）。纯函数。
export const claudeResultFileEditRule = (resultPath) =>
  typeof resultPath === 'string' && resultPath.startsWith('/') ? `Edit(/${resultPath})` : null
