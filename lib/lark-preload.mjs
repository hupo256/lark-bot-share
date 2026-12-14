/**
 * 常驻进程启动时把「用到才 import()」的模块一次加载完（aven 12-10）。
 *
 * 进程跑着旧代码、磁盘上已经合进新提交（合并窗口 + 排空，十几分钟）时，这时才第一次加载的模块读到的是新文件，
 * 它依赖的模块却是内存里的旧版，缺导出就整条链报错——12-06 / 12-09 / 12-10 上午 / 12-10 15:13 四次，
 * 最后一次分身判好了要接的私聊一直没回出去。启动时加载完，整个进程就只有一个版本。
 *
 * 只给 runtime/ 下三个入口用，排在入口主模块后面；各处的 import() 照旧写（避开循环依赖）。
 * 新增 import('./…') 要在这里加一行，漏了 __tests__/lark-runtime-version.test.mjs 会红。
 */
import './lark-archive-retest-run.mjs'
import './lark-bug-handoff.mjs'
import './lark-bug-waiting-note.mjs'
import './lark-claude-json.mjs'
import './lark-env-down-post.mjs'
import './lark-feedback-log.mjs'
import './lark-group-exit.mjs'
import './lark-ingest.mjs'
import './lark-ops-task.mjs'
import './lark-paths.mjs'
import './lark-twin-context.mjs'
import './lark-twin-dm-judge.mjs'
import './lark-twin-shadow.mjs'
import './lark-twin-takeover.mjs'
import './lark-work-context.mjs'
