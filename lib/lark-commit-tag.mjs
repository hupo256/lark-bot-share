// bot 提交标题末尾的任务 id「[om_…] / [rec…]」（lib/lark-worker-git commitMessage 的格式，bug 单记 recordId、其余记任务 id）：只这一份。
// 发前自测记录（lib/lark-selftest-record）、部署改动名（lib/lark-deploy-changes）、挂起单在别处已完成（lib/lark-parked-elsewhere）都用它。
// 纯常量、零依赖：12-01 从 lib/lark-selftest-record 拆出——那边带同步子进程，网关闭包引不得（__tests__/lark-gateway-purity）。
export const COMMIT_TASK_TAG_RE = /\s*\[((?:om_|rec)[A-Za-z0-9_]+)\]\s*$/

/** 提交标题末尾记的任务 id；不是 bot 的提交（没带）返回 null。纯函数。 */
export const commitTaskTagOf = (subject) => COMMIT_TASK_TAG_RE.exec(String(subject || '').trim())?.[1] || null

// 12-09 起 bot 的提交标题照 acme-local Git Flow 写（`<type>: <需求号> [BUG-<n>] <一句>`），任务 id 只在正文 trailer `lark-task: <id>`（lib/lark-worker-git commitMessage）。
// 读提交的地方 git log 多取这一列（COMMIT_TASK_TRAILER_FORMAT），再用 withTaskTag 把它接回标题末尾，下游照旧按「[<id>]」认——新旧两种提交都认得。
export const COMMIT_TASK_TRAILER_FORMAT = '%(trailers:key=lark-task,valueonly,separator=%x2C)'

/** 标题已带「[<id>]」（旧格式）原样返回；没带而 trailer 有任务 id（新格式）就接在末尾。纯函数。 */
export const withTaskTag = (subject, trailer = '') => {
  const text = String(subject || '').trim()
  const id = String(trailer || '').split(',').map((part) => part.trim()).find((part) => /^(?:om_|rec)[A-Za-z0-9_]+$/.test(part))
  return !id || commitTaskTagOf(text) ? text : `${text} [${id}]`
}
