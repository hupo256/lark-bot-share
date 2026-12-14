/**
 * 把通用编码规则打成一个 Claude Code 插件，别人一条命令就能装（12-10）。写盘在 scripts/lark-rules-plugin.mjs，这里只出「路径 → 内容」，纯函数。
 *
 * 源头仍只有一份：skill 和 TS 硬规则取 ~/.ai-rules 已提交的内容，修 bug 的两份（复核、反复修不好）取 bot 自己在用的常量。插件是按需生成的产物，不进仓库、不手改。
 *
 *   · 装什么：PLUGIN_SKILLS 那几个换个仓库还成立的 skill。PTC、飞书发消息、Acme 项目事实、bug 判定不装：离了这台机器的账号和目录跑不起来，或者只对 Acme 成立。
 *   · REWRITES：规则原文里指到本机路径的地方换成插件里的位置，装不过去的指针换成一句通用说法。一处一行，写明换成什么。
 *   · 出包前 localOnlyRefsOf 逐行扫：还留着本机路径 / 飞书 id / 邮箱 / 人名 / 设计稿地址就不出包，报文件和行号。规则原文改了、REWRITES 没跟上，会在这里停住，不会悄悄带出去。
 */

import { FIX_REVIEW_RULES, REVIEW_REPLY_RULES } from './lark-fix-review.mjs'
import { STUCK_BUG_RULES } from './lark-fix-rounds.mjs'

export const PLUGIN_NAME = 'coding-rules'
export const MARKETPLACE_NAME = 'coding-rules-market'
export const PLUGIN_SKILLS = Object.freeze(['change-scoping', 'coding-quality', 'figma-read', 'tailwind-cleanup'])
export const HARD_RULES_HEADING = '## React / TypeScript Hard Rules'
const HARD_RULES_FILE = 'skills/coding-quality/references/hard-rules.md'
// Claude Code 加载 SKILL.md 时会把它换成插件的安装目录；references 里的文件是模型自己读的，不会换，别在那里用。
const PLUGIN_ROOT = '${CLAUDE_PLUGIN_ROOT}'

const HOME = String.raw`(?:~|/Users/[\w.-]+)`
const REWRITES = [
  [/^skills\/coding-quality\/SKILL\.md$/, new RegExp(`${HOME}/\\.ai-rules/AGENT\\.md`, 'g'), 'references/hard-rules.md'],
  [/^skills\/coding-quality\/references\/api-schema-mapper\.md$/, /see `~\/\.ai-rules\/rules\/acme\/[\w-]+\.md`/g, "follow the repo's own layering standard"],
  [/^skills\/coding-quality\/references\/query-freshness\.md$/, /after aven's review note/g, 'after a review note'],
  [/^skills\/coding-quality\/references\/hard-rules\.md$/, /repo standards > personal Acme rules \(`[^`]+`\) > this section/g, 'repo standards > this section'],
  [/^skills\/coding-quality\/references\/hard-rules\.md$/, / Details: `~\/\.ai-rules\/skills\/coding-quality\/SKILL\.md`\./g, ''],
  // 「两份脚本保持一致」只对维护这两个仓库的人有意义：整条去掉
  [/^skills\/figma-read\/SKILL\.md$/, /^- Canonical copy for [^]*?Keep them in sync\.\n/gm, ''],
  [/^skills\/figma-read\/scripts\//, /~\/\.prd-cache\/[\w/-]+/g, './figma'],
  [/^skills\/figma-read\/scripts\//, /figma\.com\/design\/[A-Za-z0-9]{16,}/g, 'figma.com/design/<KEY>'],
  [/\/SKILL\.md$/, new RegExp(`${HOME}/\\.ai-rules/skills/`, 'g'), `${PLUGIN_ROOT}/skills/`],
]

/** 一份规则原文 → 插件里的内容。纯函数。 */
export const rewriteForPlugin = ({ path, text }) => REWRITES.reduce((out, [files, find, to]) => (files.test(path) ? out.replace(find, () => to) : out), text)

const LOCAL_ONLY = [
  ['本机路径', /(?:^|[^\w])~\/|\/(?:Users|home)\/[\w.-]+/],
  ['飞书 id', /\b(?:oc|ou|om|on|cli)_[0-9a-z]{12,}/],
  ['邮箱', /[\w.+-]+@[a-z][\w-]*\.[a-z]{2,}/i],
  ['人名', /\baven\b/i],
  ['设计稿地址', /figma\.com\/design\/[A-Za-z0-9]{16,}/],
]

/** 别人机器上用不了、或不该带出去的内容：[{ path, line, kind, text }]。files：{ 路径: 内容 }。纯函数。 */
export const localOnlyRefsOf = (files) => Object.entries(files).flatMap(([path, text]) => text.split('\n').flatMap((line, index) =>
  LOCAL_ONLY.filter(([, re]) => re.test(line)).map(([kind]) => ({ path, line: index + 1, kind, text: line.trim().slice(0, 120) }))))

/** 一份 md 里某个二级标题那一节（含标题，到下一个二级标题为止）；没有返回 null。纯函数。 */
const sectionOf = (text, heading) => {
  const lines = String(text || '').split('\n')
  const start = lines.indexOf(heading)
  if (start < 0) return null
  const next = lines.findIndex((line, index) => index > start && line.startsWith('## '))
  return lines.slice(start, next < 0 ? undefined : next).join('\n').trim()
}

const skillText = ({ name, description, title, body }) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${title}\n\n${body}\n`

// bot 修 bug 在用的两份做法，写成别人也能用的 skill。
const ownSkills = () => ({
  'skills/bug-fix-review/SKILL.md': skillText({
    name: 'bug-fix-review',
    description: '修 bug 改完、提交之前，另开一个没参与修改的子 agent 复核：对不对症、同因的别处改全没有、带没带出新问题、测试是不是真在测。修完 bug 准备提交或说「修好了」之前用；纯文案 / 注释改动不用。',
    title: '修 bug 的独立复核',
    body: `改完、提交前，另开一个没参与修改的子 agent 只读复核。只给它三样：bug 原文和截图、怎么看这次改动（\`git diff HEAD\`）、之前修过几轮。不给自己的结论和过程，给了它容易顺着你说。\n\n## 给复核的人\n\n${FIX_REVIEW_RULES}\n\n## 收到意见之后\n\n${REVIEW_REPLY_RULES}\n\n只来回一次，不反复辩。`,
  }),
  'skills/stuck-bug/SKILL.md': skillText({
    name: 'stuck-bug',
    description: '同一个 bug 修过 2 轮还没好（被退回、现象还在、又被重开）时用：停止在原处继续补，逐轮复盘为什么没用，从现象重新找原因，定不下来就停下交给人。第一次修某个 bug 不用。',
    title: '同一个 bug 反复修不好',
    body: `同一个 bug 修过 2 轮还没好就用这份，不直接试第 3 次。\n\n${STUCK_BUG_RULES}`,
  }),
})

const readmeOf = (skills) => `# ${PLUGIN_NAME}

React / TypeScript 前端的通用编码规则，加上修 bug 的两份做法。

## 安装

这个目录推到一个 git 仓库之后，在 Claude Code 里：

\`\`\`text
/plugin marketplace add <仓库地址>
/plugin install ${PLUGIN_NAME}@${MARKETPLACE_NAME}
\`\`\`

拿到的是文件夹也行，把 <仓库地址> 换成文件夹路径。

## 里面有什么

${skills.map((name) => `- \`${name}\``).join('\n')}

每个 skill 在对上场景时由 Claude 自己加载，也可以用 \`/${PLUGIN_NAME}:<名字>\` 直接叫。figma-read 的脚本要自己准备 \`FIGMA_API_KEY\`。

这里的文件是生成的，别直接改；要改规则找发布的人。规则里的证据带内部需求号，只在公司内部用。
`

/**
 * 出插件市场目录的全部文件。sources：~/.ai-rules 里的 { 相对路径: 内容 }（AGENT.md + PLUGIN_SKILLS 各目录）。
 * 返回 { files: { 路径: 内容 }, problems: [一句] }；problems 非空 = 不能发：缺 skill、缺硬规则那一节、还有只在本机成立的内容。纯函数。
 */
export const buildRulesPlugin = ({ sources }) => {
  const problems = []
  const plugin = ownSkills()
  for (const name of PLUGIN_SKILLS) {
    const paths = Object.keys(sources).filter((path) => path.startsWith(`skills/${name}/`))
    if (!paths.includes(`skills/${name}/SKILL.md`)) problems.push(`ai-rules 里没有 skills/${name}/SKILL.md`)
    for (const path of paths) plugin[path] = rewriteForPlugin({ path, text: sources[path] })
  }
  const hardRules = sectionOf(sources['AGENT.md'], HARD_RULES_HEADING)
  if (hardRules) plugin[HARD_RULES_FILE] = `${rewriteForPlugin({ path: HARD_RULES_FILE, text: hardRules })}\n`
  else problems.push(`AGENT.md 里没有「${HARD_RULES_HEADING}」这一节`)
  problems.push(...localOnlyRefsOf(plugin).map((ref) => `${ref.path}:${ref.line} 有${ref.kind}：${ref.text}`))

  const description = 'React / TypeScript 通用编码规则，修 bug 的独立复核和换思路做法'
  const skills = Object.keys(plugin).map((path) => /^skills\/([^/]+)\/SKILL\.md$/.exec(path)?.[1]).filter(Boolean).sort()
  const owner = { name: 'lark-bot' }
  const json = (value) => `${JSON.stringify(value, null, 2)}\n`
  // 不写 version：Claude Code 按发布仓库的提交认新旧，推一次就能更新，不用每次记着改版本号
  const files = {
    '.claude-plugin/marketplace.json': json({ name: MARKETPLACE_NAME, owner, metadata: { description }, plugins: [{ name: PLUGIN_NAME, source: `./plugins/${PLUGIN_NAME}`, description }] }),
    'README.md': readmeOf(skills),
    [`plugins/${PLUGIN_NAME}/.claude-plugin/plugin.json`]: json({ name: PLUGIN_NAME, description, author: owner }),
    [`plugins/${PLUGIN_NAME}/README.md`]: readmeOf(skills),
    ...Object.fromEntries(Object.entries(plugin).map(([path, text]) => [`plugins/${PLUGIN_NAME}/${path}`, text])),
  }
  return { files, problems }
}
