/**
 * 「还能读什么」（aven 11-23，docs/plan/plan-context-2026-11-23.md 2.1 末行 / 2.2；A3）：默认上下文之外、本机上现成能读的东西的目录——
 * 这个会话的消息存档（目录 + 最近几天的文件名，不让模型猜）、这个需求的档案（目录页 + 各本）、会话定下的方案（feedback/，lib/lark-session-plan）、代码地图、已下到本机的附件。
 * 只列路径（结构），只列真存在的；一个都没有就不出这块。前台有只读的 Read，这些目录都在它能读的范围里（lib/lark-executor-dirs）。
 * 什么时候读、读几次的规则在前台系统层（lib/lark-front-desk-prompt LOOKUP_RULES）。旧分类器不带这块（它要下线了）。
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { archiveIndexPath } from './lark-archive.mjs'
import { larkMsgMirrorDir, prdCacheRoot } from './lark-paths.mjs'
import { feedbackDirOf, recentFeedback } from './lark-session-plan.mjs'

const PROJECT_ID_RE = /^[A-Za-z]+-\d+$/
const DAY_FILE_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/
const MIRROR_RECENT_DAYS = 5
const safeList = (list, dir) => { try { return list(dir) } catch { return [] } }

// { mirror, mirrorDays:[最近几天的文件名，新的在前], archiveIndex, archiveDir, books:[文件名], plansDir, plans:[{ file, title }]（新的在前）, maps, branchMaps, attachments:n }：没有的是 null / [] / 0。
// 单测进程里没显式给目录就什么都不列（不让本机恰好有的档案混进断言）。目录页的路径问 lib/lark-archive（共用库定的），各本在它旁边的 archive/。
export const readablesOf = ({ task, mirrorDir = undefined, cacheRoot = undefined, exists = existsSync, list = readdirSync, now = Date.now() } = {}) => {
  const inTest = Boolean(process.env.NODE_TEST_CONTEXT)
  const mirrorRoot = mirrorDir === undefined ? (inTest ? null : larkMsgMirrorDir) : mirrorDir
  const cache = cacheRoot === undefined ? (inTest ? null : prdCacheRoot) : cacheRoot
  const project = PROJECT_ID_RE.test(String(task?.project || '')) ? task.project : null
  const chatDir = mirrorRoot && task?.chatId ? join(mirrorRoot, String(task.chatId).replace(/[^\w.-]/g, '_')) : null
  const mirror = chatDir && exists(chatDir) ? chatDir : null
  const indexPath = cache && project ? archiveIndexPath(project, { cacheRoot: cache, exists }) : null
  const archiveDir = cache && project ? join(cache, project, 'archive') : null
  const hasArchive = Boolean(indexPath)
  const hasBooks = hasArchive && exists(archiveDir)
  const maps = cache ? join(cache, '_maps') : null
  const branchMaps = cache && project ? join(cache, project, '_maps') : null
  // 会话定下的方案（aven 12-04 PR-02838：06:36 前台替他答应「历史仓位也藏」，会话早定了不藏）：和执行器读的是同一份（recentFeedback）。
  const plans = cache && project ? recentFeedback({ cacheRoot: cache, id: project, now }).map(({ file, title }) => ({ file, title })) : []
  return {
    mirror,
    mirrorDays: mirror ? safeList(list, mirror).filter((name) => DAY_FILE_RE.test(name)).sort().reverse().slice(0, MIRROR_RECENT_DAYS) : [],
    archiveIndex: hasArchive ? indexPath : null,
    archiveDir: hasBooks ? archiveDir : null,
    books: hasBooks ? safeList(list, archiveDir).filter((name) => name.endsWith('.jsonl')).sort() : [],
    plansDir: plans.length ? feedbackDirOf({ cacheRoot: cache, id: project }) : null,
    plans,
    maps: maps && exists(maps) ? maps : null,
    branchMaps: branchMaps && exists(branchMaps) ? branchMaps : null,
    attachments: (task?.attachments || []).filter((item) => item?.localPath).length,
  }
}

// 目录块；没有可列的返回 ''。
export const renderReadablesBlock = (found = {}) => {
  const lines = [
    found.mirror ? `- 这个会话更早的消息：\`${found.mirror}/\`，一天一个文件${found.mirrorDays?.length ? `，最近的：${found.mirrorDays.join('、')}` : ''}（一行一条：ct 时间戳、sname / sid 发送人、content 正文、thread_id 所在话题、reply_to 回的哪条）` : '',
    found.archiveIndex ? `- 这个需求的档案：目录页 \`${found.archiveIndex}\`（范围、定过的事、进度、各环境部署、用例上次结果）${found.books?.length ? `；细节各本在 \`${found.archiveDir}/\`：${found.books.join('、')}` : ''}` : '',
    found.plans?.length ? `- 会话定下的方案（aven 在会话里拍板的范围 / 做法，新的在前）：\`${found.plansDir}/\`：${found.plans.map((item) => `${item.file}（${item.title}）`).join('、')}` : '',
    found.maps ? `- 代码地图：\`${found.maps}/\`（<应用>.md 概览、.routes.md 路由、.api.md 接口）${found.branchMaps ? `；这个需求分支上的在 \`${found.branchMaps}/\`` : ''}` : '',
    found.attachments ? `- 附件：${found.attachments} 个已下到本机，路径见下面「附件」` : '',
  ].filter(Boolean)
  return lines.length ? `【还能读什么】（上面的材料答不上四问里的哪一问，才读对应的那一项，只读；够了就不读）\n${lines.join('\n')}` : ''
}
