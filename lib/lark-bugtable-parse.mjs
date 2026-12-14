/**
 * Lark bug 表轮询的纯解析层（零 IO，可 `node --test` 直测）：任务状态分流、人员/状态/项目号
 * 字段读取、bug 正文拼装、列式记录 zip 回对象。轮询器只保留 IO 与编排。
 */

import { parseCommandType } from './lark-message.mjs'
import { isInFlight, isParked, isWrappingUp, QA_RETURN_REOPENABLE_STATUSES } from './lark-task-status.mjs'
import { isBugTableTask } from './lark-task-kind.mjs'

// bug 表字段名默认值：config.bugTable 未显式配置时的兜底列名，poller 的列投影与本文件解析共用同一份，
// 避免两处各写一份 `|| '项目ID'` 式字面量、字段改名时只改一处却另一处悄悄读旧名。
export const BUGTABLE_FIELD_DEFAULTS = {
  projectField: '项目ID',
  titleField: '问题标题',
  descField: '问题描述（复现步骤）',
  // 分诊用元信息：环境（判断是否版本未部署）、涉及端口（BE/App 是非前端强信号）、创建时间（对比修复提交时间）
  bugNoField: 'bug编号',
  // 设计如此改表（aven 11-23，~/.ai-rules/rules/bug-triage.md）：bug类型改「非缺陷」（表里没有「不是 bug」「设计如此」选项）。
  bugTypeField: 'bug类型',
  notBugValue: '非缺陷',
  // 严重程度（P0–P3）：P0 修完、部署、复测通过后私信负责人（aven 11-13：bug 工作流尽量静默，只有 P0 要报）。
  severityField: '严重程度',
  envField: '环境',
  portField: '涉及端口',
  createdField: '创建时间',
  // 问题截图（附件列）：QA 的截图是 bug 最直接的证据，原来没投影，bot 看不到还回「请补截图」（2026-10-24 试跑 BUG-6754）。
  screenshotField: '问题截图',
  // 返工测试结果截图（附件列）：QA 复验没过时贴的证据，原来没读（aven 11-26 BUG-8366：两张复验截图 bot 都没看到）。
  retestScreenshotField: '返工测试结果截图',
  // 验退单要看 QA 这次怎么说（aven 11-01 B4，livesite bugpoll 教训：只看原描述会照原方案再修一遍）；备注里后端常写对接信息。
  testResultField: '测试结果',
  retestResultField: '返工测试结果',
  reopenCountField: '重开次数',
  remarkField: '备注',
  // 测试人员（提 bug 的 QA）：群里发待确认文档时 cc 他（aven 11-25：问产品的那句也要让提单的 QA 看到）。
  testerField: '测试人员',
}

// 备注可能很长：只带最后 REMARK_TAIL 字（最新的在后面）。
export const REMARK_TAIL = 800

// 附件列 → 截图清单：问题截图、返工测试结果截图各最多 4 张，只认带 file_token 的（from 记来自哪一列）。纯函数。
export const MAX_BUG_SCREENSHOTS = 4
export const readBugScreenshots = ({ fields, bug = {} }) => [
  ['screenshotField', '问题截图'],
  ['retestScreenshotField', '返工测试结果截图'],
].flatMap(([key, from]) => {
  const value = fields?.[bug[key] || BUGTABLE_FIELD_DEFAULTS[key]]
  return (Array.isArray(value) ? value : [])
    .filter((item) => item && typeof item.file_token === 'string' && item.file_token)
    .slice(0, MAX_BUG_SCREENSHOTS)
    .map((item) => ({ fileToken: item.file_token, name: typeof item.name === 'string' ? item.name : null, from }))
})

// 多选列（环境 / 涉及端口）的选项名数组（写表 / 定端口用）；单个值也当一项。只这一份（原来回写、部署核对各写一份）。
export const readOptionNames = (value) => (Array.isArray(value) ? value : [value]).map((item) => readStatusText(item).trim()).filter(Boolean)

// 多选列（环境 / 涉及端口）是字符串数组，用顿号拼接，与 readStatusText 的无分隔拼接区分开
const readListText = (value) => Array.isArray(value)
  ? value.map((item) => readStatusText(item)).filter(Boolean).join('、')
  : readStatusText(value)

// 分诊元信息行：写进任务正文（随任务持久化、AI 可直接读到），并由 readBugMetaFromText 反解给 Worker 用。
const BUG_META_LINES = [
  ['bugNo', 'bugNoField', 'bug 编号'],
  ['severity', 'severityField', '严重程度'],
  ['env', 'envField', '环境'],
  ['ports', 'portField', '涉及端口'],
  ['createdAt', 'createdField', 'bug 创建时间'],
]

// gateway 任务状态 → 轮询去重分流：done / in-flight / waiting / no-change / failed / new。
export const classifyBugTaskStatus = (status) => {
  if (status === 'done') return 'done'
  // 收尾中（回写挂起 / 回执没送达）也算在飞：结论还没落定，不重新入队
  if (isInFlight(status) || isWrappingUp(status)) return 'in-flight'
  if (isParked(status)) return 'waiting'
  // no_change_needed：本仓无对应改动（转后端/别的仓）。终局，不自动重跑（否则每轮都重判、刷群烧钱），
  // 留在表里待人工重新分派；与 failed 一样仅计数暴露，不入 seen（表格状态未回写完成态）。
  if (status === 'no_change_needed') return 'no-change'
  // superseded：人工结单（取消 / 外部已修）同属终局（aven 2026-10-20 review）：原来落到 'new'，每轮都按新 bug 入队。
  if (status === 'superseded') return 'no-change'
  if (status === 'failed') return 'failed'
  return 'new'
}

// 表格状态 + Gateway 任务状态 → poller 动作。QA 把记录明确改为「验退」时，代表一次新的人工
// 验收结论：即使 record_id 已 seen、旧任务已 done/failed，也要开启新一轮；活动/等待态仍去重。
// bug 表终局任务的「墓碑」：不改表格状态的终态（无需改动 / 人工结单），记录在表里仍是待处理——任务一旦被清理，
// poller 就查不到它、按新 bug 重跑。定期清理必须留着它们（aven 2026-10-20 review）。
export const isBugtableTombstone = (task) => isBugTableTask(task) && (task.status === 'no_change_needed' || task.status === 'superseded')

export const classifyBugPollAction = ({ recordStatus, taskStatus, seen, rejectedValue }) => {
  const isQaReturn = Boolean(rejectedValue) && recordStatus === rejectedValue
  if (!isQaReturn && seen) return 'seen'
  if (isQaReturn && QA_RETURN_REOPENABLE_STATUSES.has(taskStatus)) return 'reopen'

  const disposition = classifyBugTaskStatus(taskStatus)
  if (disposition === 'new') return 'enqueue'
  return disposition
}

// lark-cli Base filter：未配置 rejectedValue 时保持原来的单状态查询；配置后一次查「待处理 OR 验退」。
// extraValues：对账另外要读的状态（「修复中」，lib/lark-bug-watch-round）。
export const buildBugStatusFilter = ({ statusField, pendingValue, rejectedValue, extraValues = [] }) => {
  const values = [...new Set([pendingValue, rejectedValue, ...extraValues].filter(Boolean))]
  return {
    logic: values.length > 1 ? 'or' : 'and',
    conditions: values.map((value) => [statusField, '==', value]),
  }
}

// 人员字段值形如 [{id/open_id, name}]；判断是否含目标 open_id
export const assigneeHasOpenId = (value, openId) => {
  if (!openId || !Array.isArray(value)) return false
  return value.some((person) => person?.id === openId || person?.open_id === openId)
}

// 单选/文本状态字段取文本值
export const readStatusText = (value) => {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((item) => typeof item === 'string' ? item : item?.text || item?.name || '')
      .join('')
  }
  return value?.text || value?.name || ''
}

// 项目ID 列值形如 "PR-01947" / "PM-1469\n"（探针见过尾部换行），取文本并去空白
export const readProjectId = ({ fields, bug }) => readStatusText(fields[bug.projectField || BUGTABLE_FIELD_DEFAULTS.projectField]).trim()

// bug 表记录只按**显式前缀**（首行「状态：/status:」等）判命令类型，绝不做自然语言兜底：
// 误把一条真 bug 推断成 status，会让它走只读沙箱 + 零改动 done + 回写完成值后离开待处理筛选，
// 整条记录静默关闭且无人再看见（P0-1）。QA 验退始终按 fix 处理。缺陷正文里出现「状态」二字
// 也不会命中——只有 QA/PM 在标题里显式写「状态：xxx」才当只读查询。
export const readBugCommandType = ({ fields, bug }) => {
  const status = readStatusText(fields[bug.statusField])
  if (bug.rejectedValue && status === bug.rejectedValue) return 'fix'
  const title = readStatusText(fields[bug.titleField || BUGTABLE_FIELD_DEFAULTS.titleField])
  const desc = readStatusText(fields[bug.descField || BUGTABLE_FIELD_DEFAULTS.descField])
  return parseCommandType([title, desc].filter(Boolean).join('\n'))
}

// 把记录正文拼成给 AI 的 task 文本
export const buildBugText = ({ record, bug }) => {
  const fields = record.fields || {}
  const title = readStatusText(fields[bug.titleField || BUGTABLE_FIELD_DEFAULTS.titleField]) || '(无标题)'
  const desc = readStatusText(fields[bug.descField || BUGTABLE_FIELD_DEFAULTS.descField]) || ''
  const projectId = readProjectId({ fields, bug })
  const status = readStatusText(fields[bug.statusField])
  const isQaReturn = Boolean(bug.rejectedValue) && status === bug.rejectedValue
  const commandType = readBugCommandType({ fields, bug })
  return [
    commandType === 'status'
      ? `状态：${title}`
      : `修复：Lark bug 表${isQaReturn ? '验退' : '待处理'}项 [${title}]`,
    commandType === 'status' ? '来源：Lark bug 表只读查询项；只返回项目当前状态，不修改代码。' : null,
    isQaReturn
      ? 'QA 验退：QA 复测说没过。先看下面的 QA 返工测试结果和 QA 写的复测说明，再到这单「环境」对应的已部署站点按原复现步骤实测，查清这次为什么没过：修复没部署到那个环境 / 实测其实已经好了（多是 QA 复测时还没部署）→ 不改代码、判 already_fixed_in_code，summary 写实测证据；根因转到后端 → not_frontend 并给接口证据；前端确实没修好 → 对照当前代码、上一轮改动和问题描述深入分析未解决的根因，再继续修复，不要原样重复上一轮方案。summary 第一句写验退原因：QA 怎么说 + 实测现象和证据 + 根因在前端还是后端 + 下一步谁做；不许只写「待后端」而没有实测证据。'
      : null,
    projectId ? `项目：${projectId}` : '项目：(表格未填项目ID，无法确定目标仓库，请在结果里说明)',
    `记录 ID：${record.record_id}`,
    ...BUG_META_LINES.map(([, fieldKey, label]) => {
      const value = readListText(fields[bug[fieldKey] || BUGTABLE_FIELD_DEFAULTS[fieldKey]]).trim()
      return value ? `${label}：${value}` : null
    }),
    `描述：${desc || '(表格未填描述，请结合标题与项目文档定位)'}`,
    // QA 的测试 / 返工结果只要有就带（aven 11-26：原来只在验退那一轮带，别的轮次重开看不到 QA 上次复验怎么说）
    ...qaReturnLines({ fields, bug }, isQaReturn),
    remarkLine({ fields, bug }),
    // 不按模块归属限改动（aven 11-04 决策：acme 没有模块归属表，需求定边界、改码不超界）：原 bugTable.fixScope.modules=owned
    //「只改负责人的模块」已删，改动边界只由范围契约（lib/lark-scope-contract.mjs）按需求 / 缺陷核对。
  ].filter(Boolean).join('\n')
}

const fieldText = ({ fields, bug }, key) => readListText(fields[bug[key] || BUGTABLE_FIELD_DEFAULTS[key]]).trim()

// QA 的测试结果 / 返工测试结果 / 重开次数（有才写）；验退那一轮标明返工结果是这次验退的原因。
const qaReturnLines = (ctx, isQaReturn) => [
  ['testResultField', 'QA 测试结果'],
  ['retestResultField', isQaReturn ? 'QA 返工测试结果（本次验退的原因，先看这个）' : 'QA 返工测试结果（上次复验）'],
  ['reopenCountField', '重开次数'],
].map(([key, label]) => {
  const value = fieldText(ctx, key)
  return value ? `${label}：${value}` : null
})

const remarkLine = (ctx) => {
  const value = fieldText(ctx, 'remarkField')
  if (!value) return null
  return `备注${value.length > REMARK_TAIL ? `（只取最后 ${REMARK_TAIL} 字）` : ''}：${value.slice(-REMARK_TAIL)}`
}

// buildBugText 的反解：只认描述之前的元信息行，描述正文里出现同名字样不会被误读
export const readBugMetaFromText = (text = '') => {
  const head = String(text).split('\n描述：')[0]
  const meta = {}
  for (const [key, , label] of BUG_META_LINES) {
    const match = head.match(new RegExp(`^${label}：(.+)$`, 'm'))
    if (match) meta[key] = match[1].trim()
  }
  return meta
}

// base +record-list 返回列式结构：data.fields 是列名字符串数组，data.data 是行（单元格数组），
// data.record_id_list 是并行的 record_id。这里 zip 回 { record_id, fields } 记录对象。
export const parseColumnarRecords = (data) => {
  const cols = data.fields || []
  const rows = data.data || []
  const ids = data.record_id_list || []
  return rows.map((row, rowIndex) => {
    const fields = {}
    cols.forEach((name, colIndex) => {
      fields[name] = row[colIndex]
    })
    return { record_id: ids[rowIndex], fields }
  })
}
