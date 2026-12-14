/**
 * bug 修复单实施提示里「修好的标准」那一段（从 lib/lark-worker-prompts 拆出来，那个文件到体量线了）。
 */

import { ENV_LOGIN_TOOL, PTC_BUG_SELFTEST_RULES } from './lark-paths.mjs'
import { bugSelfTestText } from './lark-shared-rules.mjs'

// 修好的标准（aven 11-28：「这个工作流最核心的是把 bug 修好、不带入新 bug，加闸只是事后补救」）。
// 修好 = 报的现象不再出现，由改代码的那趟模型会话改完自己在真实环境上看到，不是「定位的那处改了」。
// 依据是 11-27 BUG-8482 的审计：第一轮分析里写了验收点「各保存一次，都不再报 160002」，实施只改了领取方式那一处、单测 68 条全绿就报了完成，
// checks 里自己写着「test 环境真实保存未在本地跑」——发到 test 保存仍被拒（奖励名缺英文、奖励类型不对，后端一次只报一个错）。
// 第二轮先在 test 把请求重放了一遍，三处一次改对。会话本来就能带登录态往 dev / test 发业务写（tools/env-login --curl，lib/lark-egress-policy），
// 原来的提示没让它用，还写着「不用自己跑」。所以这一段不是加检查：是把「看到现象消失」放回修的那一步里。
//   · 验收点从截图、接口实际返回和代码定，不建在 bug 单的复现步骤 / 标题上（aven 11-27：这两样不靠谱）；
//   · 用最省的办法看：后端认不认 → 把改后的请求真发一次（秒级，不起浏览器）；算错 / 映射错 → 单测，输入用真实返回；只在界面上 → 浏览器检查，合进需求分支前由 worker 跑；
//   · 验不了不拦，warnings 里写原因。单测和类型检查 worker 收尾时自己再跑一遍（lib/lark-final-verification），不看模型自述。
// 12-09 统一审查：「什么算修好、怎么自测」的标准收成 PTC selftest.md「## bug 单改完的自测」一份（PTC 回改轮同读），这里按标题抽原文；
// 本段只留 bot 这边谁做什么（往哪个环境用哪个工具真发、spec 放哪、谁跑 spec、结果写进哪个字段）。抽不到原文 = 规则缺失，抛错停单。
const sendRule = (r) => {
  const envs = (r.loginEnvs || []).join(' / ')
  return envs ? `\`node ${ENV_LOGIN_TOOL} --env <${envs}> --curl <curl 参数>\`（凭证位置写 \`__TOKEN__\`）` : `在本地连 ${r.env} 发`
}

export const buildSelfTestBlock = (task, { standard = null } = {}) => {
  const r = task?.selfTestSpec
  if (!r) return ''
  const rule = standard ?? bugSelfTestText()
  return `修好的标准（原文取自 ${PTC_BUG_SELFTEST_RULES}，PTC 与 bot 同一份）：报的现象不再出现，不是「定位的那处改了」——同一个现象常不止一个原因，后端一次只报一个错，改掉一处就停会漏。动手前按截图、接口实际返回和代码定验收点（用户做什么、该看到什么）。
<<<BUG_SELFTEST
${rule}
BUG_SELFTEST
bot 这边谁做什么：
- 要真发的请求在 ${r.env} 发：${sendRule(r)}，请求体用改后的代码生成、不手拼；会改数据的发在测试号自己的或新建的数据上，不动 QA 正在用的那条。看到成功才算；又报别的错就接着查——前端的接着改，后端的写进 blockers。
- 补的单测放在被测文件旁边（同目录或 test/ 下的 <名字>.test.ts），照仓库现有写法。
- 浏览器检查存到 ${r.path}（文件已经在就改它），文件头照同目录已有的 bug-*.mjs 写；不用自己跑 selftest-service：提交后 worker 在合进需求分支前跑它，红了带着报告回来让你接着改。
- checks 里写验收点和实际看到的结果（如「${r.env} 实发保存：code 0」）；共用原文说的「没自测：<原因>」写进 warnings，照常收尾，不写成验过。
- 收尾前给改到的应用装好依赖，跑改动相关的单测和类型检查（worker 会自己再跑一遍，不看你怎么说）。`
}
