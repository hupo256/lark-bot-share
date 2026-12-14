/**
 * 收口验哪份代码：需求分支「合进最新 origin/<环境>」之后的那份（plan-retest-fast 第 3 步补完，aven 11-26）。
 * 11-25 ~ 11-26 回放：收口测的是需求分支，发出去的是它合进环境分支的结果；环境分支上有别人的提交（如 af80a338 碰了 Campaign/），
 * 36 条受影响用例里 20 条因为「合进去以后关联文件和本地测的那版不一样」只能部署后照跑。
 *
 * 怎么合：只在 git 对象库里合，不检出、不碰任何工作区——`git merge-tree --write-tree` 算出合并后的树，`git commit-tree` 包成一个提交
 *（父提交顺序和 GitLab 合 MR 一样：环境在前、需求分支在后）。不建分支 / 标签、不推；业务主仓的各个 worktree 共用一个对象库，
 * 自测服务（PTC selftest-service）在它自己的专用 worktree（~/github/.p2c-selftest/<需求>-<环境>）里切到这个提交跑，人和 bot 的需求 worktree 不动。
 * 这个提交没有引用，git gc 按 gc.pruneExpire（默认两周）自己清；收口结果 7 天清，用不到那么久。
 * 作者、时间都写死：同一个需求提交合同一个环境提交，得到的永远是同一个提交号（后台先跑的和发版时的对得上，自测服务也不用来回切）。
 * 有冲突（发版时要模型解的那种）就照旧在需求分支上验，并说明；发版解完冲突、推之前，lark-ship 再在解完的提交上验一次（conflictFilesOf 算出解过的文件，关联用例必须真跑）。
 */

const IDENTITY = Object.freeze({
  GIT_AUTHOR_NAME: 'lark-wave',
  GIT_AUTHOR_EMAIL: 'lark-wave@localhost',
  GIT_AUTHOR_DATE: '2000-01-01T00:00:00+0000',
  GIT_COMMITTER_NAME: 'lark-wave',
  GIT_COMMITTER_EMAIL: 'lark-wave@localhost',
  GIT_COMMITTER_DATE: '2000-01-01T00:00:00+0000',
})

const short = (sha) => String(sha || '').slice(0, 8)
const firstLine = (text) => String(text || '').trim().split('\n')[0]

/**
 * 算出要验的那份代码。run(args, env?) → { code, out }（git 的退出码和标准输出）。
 * 返回 { commit（要验的提交）, head（需求分支提交）, onto（合进的环境提交；没合 = null）, note（没合成的原因，合成了 / 不用合为 null） }。
 *   · 读不到 origin/<环境> → 在需求分支上验；
 *   · 需求分支已经包含环境分支 → 合进去就是它自己，不用另合（GitLab 合出来的提交树也一样）；
 *   · 需求分支已经整个在环境上 → 也按它自己（lark-ship 这种情况不发）；
 *   · 有冲突 → 在需求分支上验，note 带冲突文件；合树 / 建提交失败 → 在需求分支上验，note 带原因。
 */
export const mergedCommitOf = ({ run, head, ontoRef }) => {
  const self = (note = null, onto = null) => ({ commit: head, head, onto, note })
  const ontoOut = run(['rev-parse', '--verify', '--quiet', `${ontoRef}^{commit}`])
  const onto = ontoOut.code === 0 ? firstLine(ontoOut.out) : null
  if (!onto) return self(`读不到 ${ontoRef}，在需求分支上验`)
  if (onto === head || run(['merge-base', '--is-ancestor', onto, head]).code === 0) return self(null, onto)
  if (run(['merge-base', '--is-ancestor', head, onto]).code === 0) return self(null, onto)
  const merged = run(['merge-tree', '--write-tree', '--name-only', '--no-messages', onto, head])
  if (merged.code === 1) {
    const files = String(merged.out || '').trim().split('\n').slice(1).filter(Boolean)
    return self(`合进 ${ontoRef}（${short(onto)}）有冲突（${files.slice(0, 5).join('、') || '冲突文件没列出来'}），在需求分支上验`)
  }
  const tree = merged.code === 0 ? firstLine(merged.out) : null
  if (!tree) return self(`合进 ${ontoRef} 没算出来（git merge-tree 退出码 ${merged.code}），在需求分支上验`)
  const made = run(['commit-tree', '--no-gpg-sign', tree, '-p', onto, '-p', head, '-m', `lark-wave：${short(head)} 合进 ${ontoRef}（${short(onto)}），本地收口自测用，不推`], IDENTITY)
  const commit = made.code === 0 ? firstLine(made.out) : null
  if (!commit) return self(`合进 ${ontoRef} 建提交失败，在需求分支上验`)
  return { commit, head, onto, note: null }
}

/**
 * 一个解过冲突的提交里，哪些文件是解出来的（lark-ship 发版合并有冲突、模型解完提交后、推之前验它，plan-retest-fast 第 3 步补，aven 11-26）：
 * 从 commit 往回、不在 excludeRefs（环境分支、需求分支）里的合并提交，逐个拿它的两个父提交重算一次 merge-tree，有冲突的文件就是当时解的。
 * 只看提交图，不靠解冲突那一趟记下来：上次停下后人在现场解完再接着推、推被拒又合了一次最新环境分支，都能算全。
 * run(args) → { code, out }。返回文件列表（去重、按字母序）；git 失败 / 不是两个父提交的合并返回 null（调用方按「认不出解了哪些」处理）。
 */
export const conflictFilesOf = ({ run, commit, excludeRefs = [] }) => {
  const listed = run(['rev-list', '--merges', commit, ...excludeRefs.map((ref) => `^${ref}`)])
  if (listed.code !== 0) return null
  const files = new Set()
  for (const merge of String(listed.out || '').split('\n').map((line) => line.trim()).filter(Boolean)) {
    const parents = run(['rev-list', '--parents', '-n', '1', merge])
    const [, ...two] = firstLine(parents.out).split(' ')
    if (parents.code !== 0 || two.length !== 2) return null
    const merged = run(['merge-tree', '--write-tree', '--name-only', '--no-messages', two[0], two[1]])
    if (merged.code === 0) continue
    if (merged.code !== 1) return null
    for (const file of String(merged.out || '').trim().split('\n').slice(1)) if (file) files.add(file)
  }
  return [...files].sort()
}
