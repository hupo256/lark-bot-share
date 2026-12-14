/**
 * 各环境当前跑的版本（aven 11-02「把各环境怎么部署、怎么看版本写成固定知识给 bot」）。纯函数；IO 在 tools/env-version.mjs。
 *
 * acme-web 的两个站点都把构建时的 git 版本带出来了（apps/*\/infra/<ENV>/Jenkinsfile：`GIT_VER=$(git describe --tags --always)`）：
 *   老站 apps/web（Next）：`<站点>/version` 页面打印 `Version: <短 sha>`（apps/web/src/app/version/page.tsx，next.config env.gitVersion）；
 *   新站 apps/web-next：`<站点>/wn-version` 页面同样打印 `Version: <短 sha>`（四个环境都有，先读它）；走 CDN 的 dev / test 页面 HTML 里
 *   还有静态资源路径 `cdn.<域名>/wn/<短 sha>/…`，pre / online 不走 CDN、HTML 里没有（aven 12-04 PR-02838 pre 复测误报「站点版本没读到」）。
 * 一个环境可能只部署了其中一个（11-02 实测：pre / online 还没有 web-next）。
 */
import { P2C_ENV_VERSION_LIB, importShared } from './lark-paths.mjs'

// 构建提交的解析（老站 /version、新站 /wn/<sha>/）只在 PTC lib/env-version.mjs 一份（部署后自测同用），直接用它的（aven 11-13）。
export const { WEB_NEXT_VERSION_PATH, parseLegacyVersion, parseWebNextCommit, parseWebNextVersionPage } = await importShared(P2C_ENV_VERSION_LIB)

// 环境 → 分支：默认同名，online 对 online；config.envBranches 可覆盖（如 { prod: 'online' }）。
export const branchForEnv = (env, envBranches = {}) => envBranches?.[env] || env

// 一个构建版本对上分支后的人话：在分支最新 / 落后 N 个 / 不在该分支上。
export const describeBuild = ({ label, sha, branch, info }) => {
  if (!sha) return `${label}：没查到`
  if (!info?.found) return `${label} ${sha}：本地仓库里找不到这个提交（先 git fetch，或不是这个仓库构建的）`
  const head = info.onBranch == null
    ? `（没核 origin/${branch}）`
    : info.onBranch
      ? (info.behind === 0 ? `= origin/${branch} 最新` : `比 origin/${branch} 最新落后 ${info.behind} 个提交`)
      : `不在 origin/${branch} 上（手动选了别的分支部署？）`
  return `${label} ${sha} ${head}；这个提交：${info.date} ${info.author}「${info.subject}」`
}
