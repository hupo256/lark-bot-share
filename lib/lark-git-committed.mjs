/**
 * 运行目录的 git 现场（只读）：HEAD 提交、已提交的文件清单（路径 + blob 哈希）、未提交 / 未跟踪的文件。
 * 版本指纹按「已提交的内容」算时用它（lib/lark-runtime-version，aven 11-14「只有提交才上线」）。
 *
 * gateway 也会走到这里（health 要报版本），所以只用异步子进程（execFile + 超时，同 lib/lark-power），
 * 不许出现同步子进程（gateway 纯度闸）。任何一步失败（不是 git 仓库 / 没装 git / 超时）都返回 null，
 * 由调用方回落到内容哈希，不抛。
 */

import { execFile } from 'node:child_process'

const GIT_TIMEOUT_MS = 10_000

// 改码的基线 origin/online（试跑可用环境变量换）。原在 lib/lark-worker-git，12-07 挪到这里：gateway 也要读它（等材料单的「需求已上线」核对），
// 而 gateway 不许 import worker 那份（__tests__/lark-gateway-purity）；lark-worker-git 从这里取，仍只有一份。
export const BASE_REMOTE = process.env.LARK_BASE_REMOTE || 'origin'
export const BASE_BRANCH = process.env.LARK_BASE_BRANCH || 'online'
export const BASE_REF = `${BASE_REMOTE}/${BASE_BRANCH}`
const GIT_MAX_BUFFER = 64 * 1024 * 1024

// --no-optional-locks：只读，不为了刷新 index 去抢锁（人正好在这个目录里 commit / rebase 时不跟他打架）。
export const runGit = (root, args, { timeoutMs = GIT_TIMEOUT_MS } = {}) =>
  new Promise((resolve) => {
    execFile('git', ['--no-optional-locks', '-C', root, ...args], { timeout: timeoutMs, maxBuffer: GIT_MAX_BUFFER, encoding: 'utf8' }, (error, stdout) =>
      resolve(error ? null : String(stdout)),
    )
  })

// `git rev-parse --show-prefix HEAD`：第一行是 root 相对仓库根的前缀（root 就是仓库根时为空），第二行是 HEAD。
// root 只是别的仓库里的一个子目录时不算（ls-tree / status 的路径口径都会不一样），按「不是 git 仓库」处理。纯函数。
export const parseHead = (text) => {
  const [prefix, sha = ''] = String(text ?? '').split('\n')
  return prefix === '' && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null
}

// `git ls-tree -r -z <提交>`：每条「<mode> <type> <sha>\t<path>」。只要普通文件：软链（120000）和子模块（commit）
// 在内容哈希那边（walk 只收 isFile）也不算。纯函数。
export const parseLsTree = (text) => {
  const entries = []
  for (const record of String(text || '').split('\0')) {
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const [mode, type, sha] = record.slice(0, tab).split(' ')
    if (type !== 'blob' || mode === '120000') continue
    entries.push({ path: record.slice(tab + 1), sha })
  }
  return entries
}

// `git status --porcelain=v1 -z --untracked-files=all`：每条「XY <path>」，改名 / 复制后面多跟一条原路径。
// 返回去重排序的路径（改了的、暂存了的、删了的、没跟踪的新文件都算；.gitignore 里的不出现）。纯函数。
export const parseStatus = (text) => {
  const records = String(text || '').split('\0')
  const paths = new Set()
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]
    if (record.length < 4) continue
    paths.add(record.slice(3))
    if (/[RC]/.test(record.slice(0, 2)) && records[i + 1]) {
      i += 1
      paths.add(records[i])
    }
  }
  return [...paths].sort()
}

// 版本观测器用的读取口（可注入：单测不依赖真实仓库）。读不到都返回 null。
// readTree 按 readHead 拿到的那个提交读（不写 HEAD）：两次调用之间 HEAD 动了也不会把新树记到旧提交名下。
export const createGitReader = ({ run = runGit } = {}) => ({
  readHead: async (root) => parseHead(await run(root, ['rev-parse', '--show-prefix', 'HEAD'])),
  readTree: async (root, head) => {
    const out = await run(root, ['ls-tree', '-r', '-z', head])
    return out == null ? null : parseLsTree(out)
  },
  // paths：只看这几个文件（共用件的逻辑库）；不给就是整个仓库。
  readDirty: async (root, paths = []) => {
    const out = await run(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', ...(paths.length ? ['--', ...paths] : [])])
    return out == null ? null : parseStatus(out)
  },
  // 一个已提交文件的内容（按 ls-tree 给的 blob 哈希取）：读已提交的共用清单用。
  readBlob: async (root, sha) => run(root, ['cat-file', 'blob', sha]),
})

export const gitReader = createGitReader()
