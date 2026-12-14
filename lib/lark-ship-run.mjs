/**
 * 「部署 dev / test」的真实依赖（只给 worker）：业务主仓的 git、GitLab 客户端、PRD 缓存、Husky 工具准备、解冲突的模型、部署等待登记。
 * 流程本身在 lib/lark-ship.mjs（纯编排，deps 注入）；「发 OL」建 MR 送审在 lib/lark-ship-online.mjs（runShipOnlineTask 接这里的依赖）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { execAiExecutor } from './lark-ai-executor.mjs'
import { DEFAULT_NOTICE_CHAT_ID, listWatches, readBuildNotices, writeWatch } from './lark-deploy-watch.mjs'
import { runLarkCli } from './lark-cli.mjs'
import { FRONT_ENVS, SLOT_WINDOW_MS, createSlotLease, runningFrontBuilds } from './lark-frontend-slot.mjs'
import { newerShipOf } from './lark-requirement.mjs'
import { createGitlabClient, readGitlabToken, resolveGitlabSettings } from './lark-gitlab.mjs'
import { ACME_LOCAL_RULES, P2C_COLDREAD_PROMPT, P2C_FIND_PRD_TOOL, P2C_SHIP_GATE_LIB, P2C_SHIP_GATE_TOOL, consumerRoot, importShared, larkDeployWatchDir, larkFrontSlotDir, larkShipColdreadDir, prdCacheRoot, worktreesDir } from './lark-paths.mjs'
import { COLDREAD_TIMEOUT_MS, coldreadRecordPath, latestPrdDirOf, runShipColdread } from './lark-ship-coldread.mjs'
import { waitForWave } from './lark-wave-gate.mjs'
import { realWaveDeps } from './lark-wave-deps.mjs'
import { specFilesOf, writeRegressPending, writeShippedSpecs } from './lark-wave-store.mjs'
import { MERGE_CONFLICT_HEADING, buildConflictPrompt, extractMergeConflictRules, readPrdText, runShipAction, shipOriginOf } from './lark-ship.mjs'
import { reconcileIntent } from './lark-ship-finish.mjs'
import { runShipOnline } from './lark-ship-online.mjs'
import { sendChatNote } from './lark-group-exit.mjs'
import { listMembers } from './lark-project-roster.mjs'
import { createShipLane, defaultShipRegistry } from './lark-ship-registry.mjs'
import { prepareRootTools } from './lark-worktree-deps.mjs'

const gitIn = (cwd) => (args) => spawnSync('git', ['-C', cwd, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8', timeout: 5 * 60_000, maxBuffer: 32 * 1024 * 1024 })

// 分支挂在某个 worktree 上且有没提交的改动：返回那个 worktree 的路径（推送带不上，结果里提一句）。
const dirtyWorktreeOf = (git) => (branch) => {
  const list = String(git(['worktree', 'list', '--porcelain']).stdout || '')
  const block = list.split('\n\n').find((chunk) => chunk.includes(`branch refs/heads/${branch}\n`) || chunk.endsWith(`branch refs/heads/${branch}`))
  const path = /^worktree (.+)$/m.exec(block || '')?.[1]
  if (!path) return null
  return String(gitIn(path)(['status', '--porcelain']).stdout || '').trim() ? path : null
}

// 共用库结果里的各项清成空（只留要单独成段的那几项时用）
const EMPTY_GATE = { placeholders: [], zhOnlyKeys: [], contractRows: [], oneSidedShells: [], closure: { needed: false, commits: 0, since: null }, ledgerUndecided: [], foreignPaths: [], problems: [] }

/**
 * 发 pre 被发环境前检查拦下时：拦的是哪一类、各列哪几行、回哪句话放行。全部问共用库（shipGateBlocks / shipGateOverrideHint / formatShipGate），
 * 这边只把结果按类拆开——「联调前的东西」（占位 / 契约未证实 / 外壳单边，回「带占位」）和「发前收口」（没做累计冷读 / 台账没定去向，回「不复查」）
 * 是两句不同的放行话，不能对着收口项说「带占位」（v1.14 M1 / M2，aven 11-28）。没拦返回 null。
 */
export const shipGateBlocked = ({ lib, env, result, text = '' }) => {
  const hint = lib.shipGateOverrideHint({ env, result, text })
  if (!hint) return null
  const groups = []
  if (lib.shipGateBlocks({ env, result: { ...result, closureBlocking: 0 }, text })) {
    groups.push({ kind: 'placeholders', lines: lib.formatShipGate({ ...EMPTY_GATE, placeholders: result.placeholders || [], contractRows: result.contractRows || [], oneSidedShells: result.oneSidedShells || [] }) })
  }
  if (lib.shipGateBlocks({ env, result: { ...result, blocking: 0 }, text })) {
    // ledgerLines：只有台账那几行（bot 补完累计冷读、有发现时，冷读那一行换成发现，台账的照列，lib/lark-ship-coldread）
    groups.push({ kind: 'closure', coldread: Boolean(result.closure?.needed), ledger: (result.ledgerUndecided || []).length, lines: lib.formatShipGate({ ...EMPTY_GATE, closure: result.closure || EMPTY_GATE.closure, ledgerUndecided: result.ledgerUndecided || [] }), ledgerLines: lib.formatShipGate({ ...EMPTY_GATE, ledgerUndecided: result.ledgerUndecided || [] }) })
  }
  const shown = new Set(groups.flatMap((group) => group.lines))
  return { hint, groups, notes: lib.formatShipGate(result).filter((line) => !shown.has(line)) }
}

/**
 * 发 pre 前 bot 补累计冷读的真实依赖（流程在 lib/lark-ship-coldread）：只读的模型会话、业务主仓的 git、PTC 的 ship-gate 命令行、需求缓存。
 * 模型在需求自己的 worktree 里读（得就停在要发的提交上，不是就不跑）；结果记在 runtime/lark-ship-coldread/。
 */
export const coldreadDepsOf = ({ git, localConfig = {}, auditDir = null, task = null, recordDir = larkShipColdreadDir, cacheRoot = prdCacheRoot }) => {
  const readJson = (file) => {
    try {
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  }
  return {
    mergeBase: (head) => {
      const out = git(['merge-base', 'origin/online', head])
      return out.status === 0 ? String(out.stdout || '').trim() || null : null
    },
    prdOf: (projectId) => {
      const root = join(cacheRoot, projectId)
      let names = []
      try {
        names = readdirSync(root)
      } catch {
        return null
      }
      const dir = latestPrdDirOf({ names, hasPrd: (name) => existsSync(join(root, name, 'prd.md')) })
      if (!dir) return null
      return { prdPath: join(root, dir, 'prd.md'), mediaPath: join(root, dir, 'media'), inputsPath: existsSync(join(root, 'inputs')) ? join(root, 'inputs') : null }
    },
    promptFile: () => {
      try {
        return { path: P2C_COLDREAD_PROMPT, text: readFileSync(P2C_COLDREAD_PROMPT, 'utf8') }
      } catch {
        return { path: P2C_COLDREAD_PROMPT, text: '' }
      }
    },
    // 冷读要读文件、全仓搜索：得在需求自己的 worktree（~/github/<需求号>）里，而且它就停在要发的提交上；不是就不跑（不拿别的版本的工作区凑）
    repoOf: (projectId, head) => {
      const repo = join(worktreesDir, projectId)
      if (!existsSync(repo)) return { problem: `没有 ${repo} 这个 worktree，冷读没处读这一版代码` }
      const at = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
      const here = at.status === 0 ? String(at.stdout || '').trim() : null
      return here === head ? { repo } : { problem: `${repo} 现在停在 ${String(here || '?').slice(0, 8)}，不是要发的 ${String(head).slice(0, 8)}，冷读没处读这一版代码` }
    },
    exec: async ({ promptText, cwd }) => (await execAiExecutor({
      executor: 'claude', promptText, cwd, localConfig, resultKind: 'task', readOnly: true,
      auditLogPath: auditDir ? join(auditDir, `${task?.id || 'ship'}-coldread.log`) : undefined, timeoutMs: COLDREAD_TIMEOUT_MS,
    }))?.result || null,
    // 记一笔：PTC 的 ship-gate 命令行（它按 --worktree 里的提交算分叉点和 HEAD，写进 ~/.prd-cache/<需求号>/run-log.md）
    markDone: ({ projectId, repo, head, summary }) => {
      const run = spawnSync(process.execPath, [P2C_SHIP_GATE_TOOL, projectId, '--coldread-done', summary, '--worktree', repo, '--head', head], { encoding: 'utf8', timeout: 60_000 })
      return run.status === 0 ? { ok: true } : { ok: false, reason: String(run.stdout || run.stderr || `退出码 ${run.status}`).trim().split('\n').pop().slice(0, 160) }
    },
    readRecord: (key) => readJson(coldreadRecordPath({ dir: recordDir, key })),
    writeRecord: (key, record) => {
      mkdirSync(recordDir, { recursive: true })
      writeFileSync(coldreadRecordPath({ dir: recordDir, key }), `${JSON.stringify(record, null, 2)}\n`)
    },
    // 给人 / PTC 会话看的那份落在需求缓存里；目录不在就不写
    writeReport: ({ projectId, name, text }) => {
      const dir = join(cacheRoot, projectId)
      if (!existsSync(dir)) return null
      writeFileSync(join(dir, name), text)
      return join(dir, name)
    },
  }
}

/**
 * 前台构建槽位的真实依赖（lib/lark-frontend-slot，aven 11-28）：业务主仓 fetch dev / test，列最近 60 分钟 first-parent 的合并提交和各自改到的文件，
 * 负责人身份读建置通知（和网关的部署等待同一个读法）。哪一步失败返回 { error }（照常合，结果里说一句）。
 * claim / superseded：谁在等记在 runtime/lark-frontend-slot/<分支>-<环境>.json（命令行、worker 两边都看得到，后开始等的覆盖），
 * 外加任务库里同需求更晚的发版单（lib/lark-requirement newerShipOf；只有 worker 里跑的有 listTasks）。
 */
export const frontSlotDepsOf = ({ git, localConfig = {}, listTasks = null, dir = larkFrontSlotDir, now = Date.now, readNotices = null }) => {
  const fileOf = ({ branch, env }) => join(dir, `${String(branch).replace(/[^\w.-]+/g, '_')}-${env}.json`)
  return {
    count: async () => {
      const fetched = git(['fetch', '-q', 'origin', ...FRONT_ENVS])
      if (fetched.status !== 0) return { error: `git fetch ${FRONT_ENVS.join(' / ')} 失败` }
      const at = now()
      const merges = []
      for (const env of FRONT_ENVS) {
        const log = git(['log', '--first-parent', '--merges', `--since=${new Date(at - SLOT_WINDOW_MS).toISOString()}`, '--format=%H %cI', `origin/${env}`])
        if (log.status !== 0) return { error: `读 origin/${env} 的合并提交失败` }
        for (const line of String(log.stdout || '').split('\n').map((row) => row.trim()).filter(Boolean)) {
          const [sha, iso] = line.split(' ')
          const diff = git(['diff', '--name-only', `${sha}^1`, sha, '--', 'apps/web/', 'apps/web-next/'])
          if (diff.status !== 0) return { error: `比 ${sha.slice(0, 8)} 改了哪些应用失败` }
          merges.push({ sha, env, at: iso, files: String(diff.stdout || '').split('\n').map((row) => row.trim()).filter(Boolean) })
        }
      }
      if (!merges.length) return { builds: [] }
      try {
        const sinceIso = new Date(at - SLOT_WINDOW_MS - 5 * 60_000).toISOString()
        const notices = await (readNotices || ((args) => readBuildNotices({ chatId: localConfig.deployWatch?.noticeChatId || DEFAULT_NOTICE_CHAT_ID, run: runLarkCli, ...args })))({ sinceIso })
        return { builds: runningFrontBuilds({ merges, notices, now: at }) }
      } catch (error) {
        return { error: `读建置通知失败：${String(error?.message || error).split('\n')[0].slice(0, 120)}` }
      }
    },
    claim: ({ task, branch, env }) => {
      mkdirSync(dir, { recursive: true })
      writeFileSync(fileOf({ branch, env }), `${JSON.stringify({ holder: task.id, at: new Date(now()).toISOString() })}\n`)
    },
    superseded: async ({ task, branch, env }) => {
      let holder = null
      try {
        holder = JSON.parse(readFileSync(fileOf({ branch, env }), 'utf8')).holder || null
      } catch {
        holder = null
      }
      if (holder && holder !== task.id) return holder
      if (!listTasks) return null
      const newer = newerShipOf({ task, tasks: await listTasks().catch(() => []), env, branch })
      return newer?.id || null
    },
  }
}

/** 组 deps。缺令牌 / 认不出 GitLab 地址返回 { error }。listTasks：任务库（worker 里跑的发版单才有，槽位等待时看同需求有没有更晚的发版单）。 */
export const buildShipDeps = ({ localConfig = {}, auditDir = null, repo = consumerRoot, listTasks = null } = {}) => {
  const git = gitIn(repo)
  // 发版前自测的真实依赖（私信、模型分类 / 修用例、续回修任务、bug 表留待处理）：用到时才建
  let waveDepsCache = null
  const waveDeps = () => (waveDepsCache ||= realWaveDeps({ localConfig, auditDir }))
  const remote = String(git(['remote', 'get-url', 'origin']).stdout || '').trim()
  const settings = resolveGitlabSettings({ gitlab: localConfig.gitlab || {}, remote })
  if (!settings) return { error: `认不出 GitLab 地址（origin = ${remote || '空'}），配置 gitlab.baseUrl / projectPath。` }
  const token = readGitlabToken(settings.tokenPath)
  if (!token) return { error: `读不到 GitLab 令牌 ${settings.tokenPath}。` }
  return {
    deps: {
      git,
      gitAt: (cwd, args) => gitIn(cwd)(args),
      gitlab: createGitlabClient({ apiBase: settings.apiBase, projectPath: settings.projectPath, token }),
      prdText: (projectId) => readPrdText({ prdCacheRoot, projectId }),
      prepareTools: prepareRootTools,
      readFile: (path) => {
        try {
          return readFileSync(path, 'utf8')
        } catch {
          return ''
        }
      },
      dirtyWorktreeOf: dirtyWorktreeOf(git),
      resolveConflicts: async ({ cwd, files, branch, env, ref, task }) => {
        // 解法只认 acme-local.md 那一节（唯一一份）；读不到不拿旧口径硬解，停下让人看。
        let conflictRules = null
        try {
          conflictRules = extractMergeConflictRules(readFileSync(ACME_LOCAL_RULES, 'utf8'))
        } catch {
          conflictRules = null
        }
        if (!conflictRules) return { status: 'blocked', summary: '解冲突规则缺失', blockers: [`读不到 ${ACME_LOCAL_RULES} 的「${MERGE_CONFLICT_HEADING}」一节`] }
        const run = await execAiExecutor({
          executor: 'claude',
          promptText: buildConflictPrompt({ branch, env, files, cwd, ref, taskText: task?.text, conflictRules }),
          cwd,
          localConfig,
          resultKind: 'task',
          auditLogPath: auditDir ? join(auditDir, `${task.id}-merge.log`) : undefined,
          timeoutMs: 30 * 60_000,
        })
        return run?.result || { status: 'failed', summary: '执行器没给结果' }
      },
      writeWatch: (entry) => writeWatch({ dir: larkDeployWatchDir, entry }),
      // 发 pre 邮件主题里的需求名称：需求池（PTC find-prd.mjs，唯一一份）；查不到返回 null，邮件里只留项目号
      lookupTitle: (projectId) => {
        if (!projectId) return null
        const run = spawnSync(process.execPath, [P2C_FIND_PRD_TOOL, projectId, '--json'], { encoding: 'utf8', timeout: 60_000 })
        try {
          return JSON.parse(run.stdout || '{}').name || null
        } catch {
          return null
        }
      },
      // 发环境前检查（PTC 共用库 ship-gate）：占位、只加了 zh-CN 的新 key、台账里契约未证实的行；v1.14 起加收口两项（累计冷读、台账去向）。
      // 读不到库就跳过检查，不挡部署。targetRef 给目标环境分支：目标环境上已有的文案 key 不算新增
      // （aven 11-28，PR-02779 发 pre：基准只有 online，把 pre 上已有的 556 个 key 报成新增）。
      // blocked(env, text)：没拦返回 null；拦了返回 { hint, groups }——hint 是放行要回的那句（共用库 shipGateOverrideHint，按实际拦下的项给），
      // groups 是实际拦下的两类各自的几行（联调前的东西 / 发前收口），其余只提醒的在 notes。两类分别问共用库，不在这边再写一份放行词。
      shipGate: async ({ branch, env, projectId }) => {
        const lib = await importShared(P2C_SHIP_GATE_LIB)
        const run = (args) => {
          const out = git(args)
          if (out.status !== 0) throw new Error(String(out.stderr || '').trim().split('\n')[0] || `git ${args[0]} 失败`)
          return String(out.stdout || '')
        }
        const result = lib.runShipGate({ git: run, baseRef: 'origin/online', headRef: `origin/${branch}`, targetRef: env ? `origin/${env}` : null, id: projectId, cacheRoot: prdCacheRoot })
        return { result, lines: lib.formatShipGate(result), blocked: (shipEnv, text) => shipGateBlocked({ lib, env: shipEnv, result, text }) }
      },
      // 发 pre 被「没做累计冷读」拦下时 bot 自己补一轮（lib/lark-ship-coldread，aven 11-28）：只读的模型会话看需求分支对 online 分叉点的全量改动，
      // 没有发现就记一笔接着发，有发现不发。PTC 会话发的版不走这里（会话自己派冷读，lib/lark-ship 按任务来源定）
      coldRead: ({ projectId, headSha, task }) => runShipColdread({ projectId, headSha, deps: coldreadDepsOf({ git, localConfig, auditDir, task }) }),
      // 发之前验（lib/lark-wave-gate waitForWave，plan-retest-fast 第 3 步，aven 11-26 定稿）：在要发的提交合进最新 origin/<环境> 的结果上跑当轮用例
      // （能复用就复用），红了重跑一次，还红的环境问题记没验到、其余带证据退回修复（lib/lark-wave-red，aven 11-27 删了开模型分三类）；
      // 没过在修 / 修不好 / 跑不起来 / 等满时限都不发，跳过只能明说「不等了」。
      // 合并有冲突时解完、推之前再调一次：target = 解完的提交，forceFiles = 解冲突的文件（关联的 spec 必须真跑）
      // origin：谁要发的（lib/lark-ship shipOriginOf）——bot 发起的一律不发（lib/lark-wave-gate shipEligibility，aven 12-01），被拦下记待发时记上来源
      waveGate: ({ projectId, env, headSha, branch, text, target = null, forceFiles = null, fromSession = false, origin = 'principal' }) => waitForWave({ project: projectId, env, headSha, branch, text, target, forceFiles, returnReds: fromSession, origin, localConfig, deps: { ...waveDeps(), log: (line) => console.log(`[lark-ship] ${line}`) } }),
      // 发成功（验过才发的）：记下这时的用例内容，下次发这个环境只有改过 / 新写的算当轮用例
      afterShipped: ({ projectId, env, mergeSha }) => {
        if (projectId) writeShippedSpecs({ project: projectId, env, mergeSha, hashes: specFilesOf({ specsDir: join(prdCacheRoot, projectId, 'browser-specs') }).hashes })
      },
      queueRegress: ({ projectId, env, mergeSha, headSha, branch }) => {
        if (projectId && mergeSha) writeRegressPending({ project: projectId, env, mergeSha, head: headSha || null, branch: branch || null, at: new Date().toISOString(), attempts: 0 })
      },
      jenkinsBase: localConfig.deployWatch?.jenkinsBase || null,
      // 发 dev 带前台时等槽位（lib/lark-frontend-slot）；命令行跑的时候进度打在终端上。frontLease：能合的那一刻占位（跨进程）
      frontSlot: frontSlotDepsOf({ git, localConfig, listTasks }),
      frontLease: createSlotLease(),
      log: (line) => console.log(`[lark-ship] ${line}`),
      worktreesDir,
      now: Date.now,
    },
  }
}

/**
 * 发版入口（任务库发版单、命令行都走这里）：返回 { status, text }。
 * 每次发版都进发版登记簿（lib/lark-ship-registry）：同需求一次只发一次、合到一半进程没了按它补登记（lib/lark-ship-exec）。
 */
export const runShip = async ({ task, action, localConfig, auditDir, listTasks = null, build = buildShipDeps, registry = null }) => {
  const built = build({ localConfig, auditDir, listTasks })
  if (built.error) return { status: 'failed', text: `没动手：${built.error}` }
  const lane = createShipLane({ registry: registry || defaultShipRegistry(), task, origin: shipOriginOf(task), sleep: built.deps.sleep, log: (line) => console.log(`[lark-ship] ${line}`) })
  let out
  try {
    out = await runShipAction({ task, action, deps: { ...built.deps, lane } })
  } catch (error) {
    out = { status: 'failed', text: `部署 ${action.env} 中途出错：${String(error?.message || error).slice(0, 300)}` }
  }
  lane.close(out)
  return out
}

/** 合到一半进程没了的那次发版：核一下合进去没有、合了补登记（lib/lark-ship-finish reconcileIntent）。缺令牌返回 { error }。 */
export const reconcileShip = async ({ entry, localConfig = {}, build = buildShipDeps }) => {
  const built = build({ localConfig })
  if (built.error) return { error: built.error }
  return reconcileIntent({ entry, deps: { ...built.deps, listWatches: () => listWatches({ dir: larkDeployWatchDir }) } })
}

/**
 * 「发 OL」入口（运维单、命令行都走这里，lib/lark-ship-online，aven 12-04）：推分支、建 / 复用 feature→online 的 MR、发 Web组 送审。返回 { status, text }。
 * 不进发版登记簿：不合、不等构建，没有「合到一半」要补的状态；同一个 MR 同一个提交重复说只发一次群（出口按幂等键）。
 * dryRun：不推、不建 MR、不发群，只返回要建的 MR 和要发的那句。
 */
export const runShipOnlineTask = async ({ task, action, localConfig = {}, auditDir = null, dryRun = false, build = buildShipDeps, send = sendChatNote, members = listMembers }) => {
  const built = build({ localConfig, auditDir })
  if (built.error) return { status: 'failed', text: `没动手：${built.error}` }
  try {
    return await runShipOnline({ task, action, config: localConfig, dryRun, deps: { ...built.deps, sendChatNote: send, listMembers: members } })
  } catch (error) {
    return { status: 'failed', text: `发 OL 中途出错：${String(error?.message || error).slice(0, 300)}` }
  }
}
