/**
 * 同一个 bug 修过几轮还没好：先看前几轮做过什么，修过 2 轮没好就不许照原方向再补，换了方向还定不下来就停下交给人（12-10，借鉴 obra/superpowers 的 systematic-debugging）。
 *
 * 原来每一轮都是从头来的新会话：任务正文里有 QA 这次怎么说，却没有「前几轮各认为原因是什么、改了哪」，模型容易在同一处再补一刀。
 * 发版前自测退回那条路有 2 轮上限（lib/lark-wave-red MAX_FIX_ROUNDS），QA 验退、负责人重开、评论叫醒这几条路没有。
 *
 *   · 数几轮：只数这单自己已经落到当前分支上的提交（提交正文 trailer `lark-task: <id>` / 12-09 前标题末尾的 [<记录 id>]，同 lib/lark-triage envFixStateOf 的认法）。
 *     没提交成的那几代（终检没过、被打断、停下等人）没有修过任何东西，不算一轮。提交在、这单又开工了 = 那一轮没修好。
 *   · 只管修 bug 的单（lib/lark-task-kind isRepairRun）。读不到 git 当没修过，不挡开工。
 *   · 1 轮：分析前先看那次改了什么、为什么没解决。≥ CHANGE_COURSE_AFTER 轮：按 STUCK_BUG_RULES 换方向；定不下来判 blocked（hard），走现有的停下问人。
 *     superpowers 是失败 3 次才停；这里取 2：每一轮都要发一次版、QA 重测一次，和上面那条 2 轮上限同口径。
 *   · 这一轮要的其实是新东西（换个文案、加个条件）、或上次只是合并冲突没进去时照常分析：是不是「没修好」由分析的模型读正文定，代码不判。
 * STUCK_BUG_RULES 是通用做法，规则插件（lib/lark-rules-plugin）也从这里取：里面不写 bot 的字段和流程。
 */

import { isRepairRun } from './lark-task-kind.mjs'
import { gitAt } from './lark-worker-git.mjs'

export const CHANGE_COURSE_AFTER = 2
const MAX_LISTED = 8
const SEP = '\x1f'

/** 同一个 bug 反复修不好时的做法（bot 的分析提示、规则插件共用的唯一一份）。 */
export const STUCK_BUG_RULES = `前几轮都没修好，说明对原因的判断错了，不是改得不够多。不在原来那处继续补，按顺序来：
1. 逐轮过一遍：当时认为原因是什么、改了哪里、为什么现象还在。看那几次提交的真实 diff，不凭提交说明。
2. 丢开之前的结论，从现象重新查：页面实际由哪份代码出、发了什么请求、返回了什么、数据经过哪几层。先拿到看得见的证据，再下结论。
3. 新的原因要能同时解释两件事：现象为什么在，前几轮为什么没用。只解释得了前一件，就是还没找到。
4. 前几轮没起作用的改动撤掉，不往上叠。
5. 换了方向仍然定不下来就停：写清试过什么、排除了什么、还缺什么、谁能给。不交碰运气的改动。`

/**
 * 这单之前修过几轮：{ count, commits: [{ sha, at, subject }], changeCourse }，commits 旧的在前、最多列 MAX_LISTED 条（取最近的）；不是修 bug 的单 / 没修过 / 读不到 git → null。
 * git 可注入（单测）。
 */
export const priorFixRoundsOf = ({ task, workContext = {}, git = gitAt }) => {
  const id = task?.recordId || task?.id
  if (!id || !workContext.cwd || !isRepairRun(task, workContext)) return null
  const log = git(workContext.cwd, ['log', '--fixed-strings', `--grep=[${id}]`, `--grep=lark-task: ${id}`, '--date=format:%m-%d %H:%M', `--format=%h${SEP}%ad${SEP}%s`, 'HEAD'])
  if (log?.status !== 0) return null
  const commits = String(log.stdout || '').split('\n').filter(Boolean).map((line) => {
    const [sha, at, subject] = line.split(SEP)
    return { sha, at, subject }
  })
  if (!commits.length) return null
  return { count: commits.length, commits: commits.slice(0, MAX_LISTED).reverse(), changeCourse: commits.length >= CHANGE_COURSE_AFTER }
}

/** 前几轮的提交，一行一条。分析提示和复核提示（lib/lark-fix-review）共用。纯函数。 */
export const fixRoundLines = (rounds) => (rounds?.commits || []).map((commit) => `- ${commit.sha}（${commit.at}）${commit.subject}`).join('\n')

/** 分析提示里的那一段；没修过返回空串。纯函数。 */
export const buildFixRoundsBlock = (rounds) => {
  if (!rounds) return ''
  const head = `这单之前修过 ${rounds.count} 轮，都已提交在当前分支上（\`git show <提交>\` 看改了什么）：\n${fixRoundLines(rounds)}\n正文最新的话说的不是「还没好」（要的是新东西、或上次只是没合进去）时，下面这段不适用，照常分析。`
  if (!rounds.changeCourse) return `${head}\n上一轮没修好：先看那次改了什么、为什么没解决，再定这次的原因，不照原方向再补一处。requirements 第一条写「上一轮为什么没修好」。`
  return `${head}\n【换思路】\n${STUCK_BUG_RULES}\n落到本阶段的输出：
- 找到新原因、有证据 → ready：requirements 开头几条依次写前几轮各为什么没用、这次的原因和证据、哪些旧改动要撤（要撤的文件也列进 scope.targets）。
- 定不下来 → blocked：blockers 写一条 kind=hard，text 写清试过什么、排除了什么、还缺什么，asks 写谁能给。`
}
