/**
 * 各执行器（codex / claude / pi / cursor）的命令行怎么拼：参数、结果 schema、只读会话放行哪些命令（从 lark-ai-executor 拆出，12-10 体量预算）。
 * 起进程、超时、重试、补写结果都在 lib/lark-ai-executor.mjs，这里只给 { cmd, args, stdin, … }。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { P2C_API_EVIDENCE_TOOL, BUG_SPEC_EDIT_RULE, SELFTEST_SERVICE_RULE, P2C_SELFTEST_TOOL, larkBotRoot, prdCacheRoot } from './lark-paths.mjs'
import { EGRESS_DENY_RULES } from './lark-egress-policy.mjs'
import { AI_EXECUTORS } from './lark-constants.mjs'
import { CLAUDE_EXECUTOR_LEAN_ENV, CLAUDE_GIT_DENY_RULES, CLAUDE_HEADLESS_DISALLOWED_TOOLS, CLAUDE_INTENT_ENV, CLAUDE_READ_ONLY_COMMANDS, CLAUDE_INTENT_LEAN_ARGS, claudeIsolationArgs, claudeResultFileEditRule, claudeModelArgs, claudeSystemPromptArgs } from './lark-claude-args.mjs'
import { cSiteLoginEnvsOf } from './lark-env-login.mjs'
import { BOT_SESSION_ENV } from './lark-session-inbox.mjs'
import { executorReadableDirs } from './lark-executor-dirs.mjs'
import { READ_ONLY_SESSION_ENV, STRICT_GUARD_ENV, pageToolOf } from './lark-verify-page.mjs'
import { resolveAiExecutorBinary } from './lark-ai-executor-cli.mjs'

const codexResultSchema = join(larkBotRoot, 'schemas/lark-ai-result.schema.json')
const codexAnalysisSchema = join(larkBotRoot, 'schemas/lark-ai-analysis.schema.json')
const intentClassificationSchema = join(larkBotRoot, 'schemas/lark-intent-classification.schema.json')

// claude --json-schema 不认 draft 2020-12 的 $schema 元声明（报 "not a valid JSON Schema"），传文本前剥掉；
// codex 走 --output-schema 文件路径，不受影响。
const claudeSchemaText = (schemaPath) => {
  const { $schema: _meta, ...schema } = JSON.parse(readFileSync(schemaPath, 'utf8'))
  return JSON.stringify(schema)
}
const intentClassificationSchemaText = claudeSchemaText(intentClassificationSchema)
const triageSchema = join(larkBotRoot, 'schemas/lark-ai-triage.schema.json')
const triageSchemaText = claudeSchemaText(triageSchema)
export const analysisSchemaText = claudeSchemaText(codexAnalysisSchema)

// 分诊 / 分析阶段 claude 只放行只读命令（清单与取舍见 lark-claude-args CLAUDE_READ_ONLY_COMMANDS）。-p 模式下未放行的工具调用直接被拒，不会卡在审批。
const triageReadOnlyBashRules = CLAUDE_READ_ONLY_COMMANDS.map((command) => `Bash(${command}:*)`).join(',')

// 只读阶段（不允许落任何写）：codex 用 read-only 沙箱；其余执行器由 Worker 前后快照校验兜底。
const isReadOnlyResultKind = (resultKind) => resultKind === 'analysis' || resultKind === 'triage'

// 只读会话额外放行的实测命令：配了 verify 放整个页面工具（与以前一样）；配了 C 端登录模块（acme-c）放 prd-to-commit 的部署后自测
// （selftest --deployed），没配 verify 时再只放页面工具查已部署站点那一种（check --base，不起本地 dev；lib/lark-worker-modes buildDeployedTestRule）。
// 只读会话里 --click-sweep 由工具自己拒（白名单按前缀放，表达不了「不带某参数」；见 READ_ONLY_SESSION_ENV）。--help 只打印用法（11-13 被拒 10 次）。
export const deployedCheckCommandsOf = (localConfig = null) => {
  const cSite = cSiteLoginEnvsOf(localConfig?.testAccounts).length > 0
  return [
    ...(localConfig?.verify ? [pageToolOf(localConfig.verify)] : cSite ? [`${pageToolOf(null)} check --base`, `${pageToolOf(null)} --help`] : []),
    ...(cSite ? [`node ${P2C_SELFTEST_TOOL}`] : []),
  ]
}

// 对接问题的证据（aven 11-17，规则见 ~/.ai-rules/rules/lark-outbound.md「接口对接」）：对接档由当天的重放结果生成、不手写，
// 所以分析 / 代答 / 实测这些只读会话也要跑得了它。只放这一个脚本的三个子命令，不开通配：check 只校验 case 元数据、
// render 只按已有结果出文档、run 真发请求（发到哪、能不能写仍由出网核对管，lib/lark-egress-policy）。
export const API_EVIDENCE_COMMANDS = ['check', 'run', 'render'].map((sub) => `node ${P2C_API_EVIDENCE_TOOL} ${sub}`)

// claude 的 --add-dir 吃多个值（一次传完）；cursor-agent 的 --add-dir 每次一个、可重复。
const addDirArgs = (executor, extra = []) => {
  const dirs = [...new Set([...executorReadableDirs(), ...(extra || [])])]
  if (!dirs.length) return []
  return executor === 'cursor' ? dirs.flatMap((dir) => ['--add-dir', dir]) : ['--add-dir', ...dirs]
}

// claude 只读任务的工具面：只读白名单 + 只写结果文件（claudeResultFileEditRule）+ 读目录放行。
// 另放一处写：已部署后台 e2e spec（~/.prd-cache/<需求号>/browser-specs/deployed-*.mjs，PTC references/deployed-admin-spec.md）——
// 部署后复测要真点真填，会话得能把操作步骤写成 spec 交给 selftest --deployed 跑（aven 11-13）；别的文件照旧写不了。
export const DEPLOYED_SPEC_EDIT_RULE = `Edit(/${prdCacheRoot}/*/browser-specs/deployed-*.mjs)`

// QA 用例实跑的本地 spec（lib/lark-qa-cases.mjs，aven 11-16「在本地跑」）：browser-specs/qa-*.mjs，本地 selftest 跑。
export const QA_SPEC_EDIT_RULE = `Edit(/${prdCacheRoot}/*/browser-specs/qa-*.mjs)`

// sharedTools：续的是别的会话（lib/lark-group-session），工具定义要和它逐字一样才读得到缓存——不摘工具，改由 dontAsk 拒掉白名单以外的。
const claudeReadOnlyTaskArgs = ({ readOnlyBashRules, resultFileRule, sharedTools }) => [
  ...(sharedTools ? ['--permission-mode', 'dontAsk'] : ['--tools', resultFileRule ? 'Read,Grep,Glob,Bash,Write' : 'Read,Grep,Glob,Bash']),
  '--allowedTools', [...(resultFileRule ? [resultFileRule, DEPLOYED_SPEC_EDIT_RULE, QA_SPEC_EDIT_RULE] : []), readOnlyBashRules].join(','), ...addDirArgs('claude'),
]

export const buildAiExecutorCommand = ({
  executor,
  promptText,
  cwd,
  resultPath,
  attachments = [],
  model,
  reasoningEffort,
  provider,
  codexModel,
  codexReasoningEffort,
  resultKind = 'task',
  readOnly = false,
  // 结果文件补写 / 实施续分析会话：续上一次 claude 会话（仅任务模式）。
  resumeSessionId = null, sharedTools = false,
  // 续会话时从它分出一段新会话（新 id、带着上文）：那段正被另一趟占着，两个进程同时写同一段记录会写乱（lib/lark-principal-session-store）。
  forkSession = false,
  // resultKind=principal（负责人私信会话，lib/lark-principal-session）：{ allow: 另外放行的权限规则, dirs: 另外可读的目录, settings: --settings 文本 }。
  principal = null,
  // 额外放行的只读命令（如读 bug 表记录的工具），分析 / 分诊 / 只读任务阶段也能用。
  extraReadOnlyCommands = [],
  // claude：--setting-sources 的值（resolveClaudeSettingSources），null = 不传（加载全部设置源）。
  settingSources = null,
  // claude：系统层驾驶规则（分析 / 实施阶段），null = 不追加。
  systemPromptText = null,
  // 出网核对开着（lib/lark-egress-policy，分类以外都开）：claude 再摘 WebFetch / WebSearch、拦绝对路径 curl / wget，只读白名单放 curl（走壳）。
  egressGuard = false, sandbox = null, // sandbox：改码执行器护栏 { text, env }（lib/lark-executor-sandbox），分析与实施同一份
}) => {
  // 出网核对开着时 curl 走壳（PATH 最前），只读任务的白名单才放 curl：auto / default 哪档权限下都能打配置的环境，范围外由壳拦。
  const readOnlyBashRules = [triageReadOnlyBashRules, ...[...extraReadOnlyCommands, ...(egressGuard ? ['curl'] : [])].map((command) => `Bash(${command}:*)`)].join(',')
  // 兼容旧调用点传入的 codexModel/codexReasoningEffort；新执行器走通用 model/reasoningEffort。
  const m = model ?? codexModel
  const re = reasoningEffort ?? codexReasoningEffort
  if (executor === 'codex') {
    const imageArgs = attachments
      .filter((item) => item.type === 'image' && item.localPath && existsSync(item.localPath))
      .flatMap((item) => ['--image', item.localPath])
    const workspaceWrite = !(isReadOnlyResultKind(resultKind) || readOnly)
    return {
      cmd: 'codex',
      args: [
        '--ask-for-approval', 'never',
        'exec', '--ephemeral',
        ...(m ? ['--model', m] : []),
        ...(re ? ['--config', `model_reasoning_effort=${JSON.stringify(re)}`] : []),
        '--sandbox', workspaceWrite ? 'workspace-write' : 'read-only',
        '-c', 'sandbox_workspace_write.network_access=false',
        // 仅 workspace-write 时放行存量项目文档根，read-only 阶段无写、无需加。
        '--cd', cwd,
        '--output-schema', resultKind === 'analysis'
          ? codexAnalysisSchema
          : resultKind === 'intent'
            ? intentClassificationSchema
            : resultKind === 'triage'
              ? triageSchema
              : codexResultSchema,
        '--output-last-message', resultPath,
        ...imageArgs,
        '-',
      ],
      stdin: promptText,
      resultMode: 'structured',
    }
  }
  if (executor === 'claude') {
    // @负责人消息的前置分类必须是严格只读：只开放 Read（便于识别已下载截图），plan 模式禁写，
    // 结构化结果直接走 stdout，不要求 Claude 写临时结果文件。
    if (resultKind === 'intent') {
      return {
        cmd: resolveAiExecutorBinary('claude'),
        args: [
          '-p',
          ...CLAUDE_INTENT_LEAN_ARGS,
          '--permission-mode', 'plan',
          '--tools', 'Read',
          ...claudeModelArgs({ model: m, effort: re }),
          ...claudeIsolationArgs(settingSources),
          // --add-dir 是变长参数：必须紧跟下一个 -- 选项，绝不能放在末尾 prompt 前面（会把 prompt 吞成目录）。
          ...addDirArgs('claude'),
          '--no-session-persistence',
          '--json-schema', intentClassificationSchemaText,
          '--output-format', 'json',
          promptText,
        ],
        stdin: null,
        resultMode: 'stdout-structured',
        env: CLAUDE_INTENT_ENV,
      }
    }
    // bug 分诊：只读决定「改不改代码」。不给 Write/Edit，Bash 只放行只读 git/rg；结构化结果走 stdout。
    if (resultKind === 'triage') {
      return {
        cmd: resolveAiExecutorBinary('claude'),
        args: [
          '-p',
          '--tools', 'Read,Grep,Glob,Bash',
          '--allowedTools', readOnlyBashRules,
          ...claudeModelArgs({ model: m, effort: re }),
          ...claudeIsolationArgs(settingSources),
          ...addDirArgs('claude'),
          '--no-session-persistence',
          '--json-schema', triageSchemaText,
          '--output-format', 'json',
          promptText,
        ],
        stdin: null,
        resultMode: 'stdout-structured',
        env: { ...READ_ONLY_SESSION_ENV, ...CLAUDE_EXECUTOR_LEAN_ENV },
      }
    }
    const analysis = resultKind === 'analysis'
    // 负责人私信会话：权限与分析同档（dontAsk + 白名单，工具定义与分析 / 实施逐字相同，改码阶段 --resume 它才读得到缓存），
    // 只多放它自己的几个脚本和草稿目录；最后一条消息就是结果 JSON，走 stdout（不写结果文件，也不带 --json-schema——那会多一个工具）。
    const dm = resultKind === 'principal'
    return {
      cmd: resolveAiExecutorBinary('claude'),
      // 事件流（stream-json）供 Worker 做「外部命令卡死」的空闲超时与审计定位：headless `-p` 默认只在结束时吐一坨
      // 文本，一旦某步（如把校验误跑成 watch 模式的 vitest、卡网络的命令）挂住，就只能死等满硬超时被强杀，且审计日志为空、
      // 无从定位。改用 stream-json 后每个工具/消息事件都会落审计，且 idle 超时可在无事件 N 分钟后终止并转瞬时重试。
      // --include-partial-messages 让思考/文本增量持续刷新 idle 计时器，只有真正阻塞的工具调用才触发 idle。结果仍由模型写 resultPath。
      args: [
        '-p',
        // 只读任务（状态查询）跑在人的主仓里：工具面与分析阶段同档（Bash 只放行只读命令，写只许结果文件），
        // 绝不带 --dangerously-skip-permissions——由命令构造保证只读任务拿不到可写面，不靠 prompt 自觉。
        // 结果文件例外：多给 Write，但 allow 只放行 resultPath 这一个文件（claudeResultFileEditRule），宿主是 default 权限也写得出；
        // --add-dir 放行附件 / 预取文档 / PRD 缓存（同分析阶段，变长参数后面紧跟 --model / --strict-mcp-config）。
        // 改代码前的只读分析（范围契约）：工具定义与实施阶段逐字相同（同一组 --disallowedTools、不带 --tools / --json-schema），
        // 实施 --resume 续它的会话才读得到提示缓存（aven 11-24：原来分析只给 5 个只读工具，实施 13 个，工具定义一变缓存整段失效，
        // 实施第一轮把约 11 万 token 的分析上下文按写入价重付，每次约 $0.87）。只读改由权限层保证：dontAsk = 没放行的一律拒，
        // 只放行只读 Bash 白名单、读目录和结果文件（11-24 探针：Write 新建 / Edit 改 / Bash touch 全拒，结果文件写得进，
        // 实施续会话首轮缓存读 38k、写 0.5k）；worker 分析前后的工作区快照比对照旧兜底。结果写文件（buildClaudeAnalysisResultFileInstruction）。
        ...(dm
          ? ['--permission-mode', 'dontAsk', '--allowedTools', [...(principal?.allow || []), readOnlyBashRules].join(','), ...addDirArgs('claude', principal?.dirs)]
          : analysis
          ? ['--permission-mode', 'dontAsk', '--allowedTools', [claudeResultFileEditRule(resultPath), BUG_SPEC_EDIT_RULE, SELFTEST_SERVICE_RULE, readOnlyBashRules].filter(Boolean).join(','), ...addDirArgs('claude')]
          : readOnly ? claudeReadOnlyTaskArgs({ readOnlyBashRules, resultFileRule: claudeResultFileEditRule(resultPath), sharedTools }) : ['--dangerously-skip-permissions']),
        ...claudeModelArgs({ model: m, effort: re }),
        ...claudeIsolationArgs(settingSources), ...(dm ? (principal?.settings ? ['--settings', principal.settings] : []) : sandbox?.text && !readOnly ? ['--settings', sandbox.text] : []),
        ...claudeSystemPromptArgs(systemPromptText),
        // 无头 `-p` 里一调用就结束本轮（ScheduleWakeup / Cron*）或把工作甩给别处（Workflow / RemoteTrigger /
        // 切 worktree）的工具一律摘掉；可写任务再硬拦 git commit / push（只读任务本来只有只读白名单）。
        // 变长参数，必须紧跟下一个 -- 选项。
        '--disallowedTools', ...CLAUDE_HEADLESS_DISALLOWED_TOOLS, ...(readOnly ? [] : CLAUDE_GIT_DENY_RULES), ...(egressGuard ? EGRESS_DENY_RULES : []),
        // 续上一次会话（结果文件补写 / 实施续分析）。
        ...(resumeSessionId ? ['--resume', resumeSessionId, ...(forkSession ? ['--fork-session'] : [])] : []),
        '--output-format', 'stream-json',
        '--verbose',
        '--include-partial-messages',
        promptText,
      ],
      stdin: null,
      resultMode: dm ? 'stdout-structured' : 'structured',
      eventStream: true,
      env: { ...(readOnly || analysis || dm ? READ_ONLY_SESSION_ENV : STRICT_GUARD_ENV), ...CLAUDE_EXECUTOR_LEAN_ENV, ...(dm ? { [BOT_SESSION_ENV]: '1' } : {}), ...(!readOnly && sandbox?.env ? sandbox.env : {}) },
    }
  }
  // Pi/Cursor 都是带工具循环的 Agent CLI，统一用「prompt 指示写入 resultPath + Worker 读盘」的结构化模式。
  if (executor === 'pi') {
    const fileArgs = attachments
      .filter((item) => item.type === 'image' && item.localPath && existsSync(item.localPath))
      .flatMap((item) => [`@${item.localPath}`])
    return {
      cmd: resolveAiExecutorBinary('pi'),
      args: [
        '--print',
        '--no-session',
        // 事件流供 Worker 做空闲超时与审计；最终业务结果仍由模型写 resultPath。
        '--mode', 'json',
        ...(provider ? ['--provider', provider] : []),
        ...(m ? ['--model', m] : []),
        ...(re ? ['--thinking', re] : []),
        '--',
        ...fileArgs,
        promptText,
      ],
      stdin: null,
      resultMode: 'structured',
      eventStream: true,
    }
  }
  if (executor === 'cursor') {
    return {
      cmd: resolveAiExecutorBinary('cursor'),
      args: [
        '--print',
        '--trust',
        '--yolo',
        '--workspace', cwd,
        ...addDirArgs('cursor'),
        '--skip-worktree-setup',
        '--sandbox', 'enabled',
        ...(m ? ['--model', m] : []),
        promptText,
      ],
      stdin: null,
      resultMode: 'structured',
    }
  }
  throw new Error(`unknown AI executor: ${executor} (expected ${[...AI_EXECUTORS].join(', ')})`)
}
