/**
 * 一条消息只读一次、往下传（docs/plan/plan-architecture-2026-11-19.md 不变式 1；aven 11-19「不会分析上下文，张口就来，答非所问」）。
 *
 * 以前是三段各读各的：代码先用词表 / 正则看本条字面（不看上下文）、分类器看全上下文却只交标签、执行器和出口再各读一遍。
 * 现在第一次模型调用先交一份「读局面」（classification.reading：对谁说 / 在做什么 / 接的哪一句 / 对方等什么 / 眼下状况），
 * 它就是这条消息唯一的一份理解：
 *   · 入口给模型的材料里，多一段【本条落在这张单上】——那张单什么状态、bot 在这个话题里最后说了什么、在等谁（anchorTaskSnapshot）；
 *   · 落地时按解读字段执行（lib/lark-routes-intake）；
 *   · 执行器提示和出口重写都带上这份解读（renderReadingBlock），不再自己从头猜。
 * 纯函数，网关和 worker 都引。
 */

const STATUS_LABEL = {
  received: '刚收到、还没开始看',
  queued: '排队中',
  running: '正在做',
  waiting_confirmation: '停着，在等人确认 / 补材料',
  blocked: '停着，在等人确认 / 补材料',
  done: '已经做完、回过结论',
  done_with_warnings: '已经做完、回过结论',
  no_change_needed: '看过了、判了不用改',
  answered: '已经答过',
  ignored: '判了不用处理',
  failed: '上次没做成',
  superseded: '已经结掉 / 并进别的单',
}
export const statusLabelOf = (task) => (task?.status === 'superseded' && task.externalResolution ? '已被人结掉（取消 / 不用做了）' : STATUS_LABEL[task?.status] || task?.status || '未知')

const oneLine = (text, max) => String(text || '').replace(/<at (?:user_)?id="?[^">]*"?>([^<]*)<\/at>/g, '@$1').replace(/\s+/g, ' ').trim().slice(0, max)
const hhmm = (iso) => {
  const at = new Date(iso)
  return Number.isNaN(at.getTime()) ? '' : `${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')} ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

// 锚到的那张单的快照（ingest 时拍，放进 task.conversation.anchorTask）：分类器据此知道「这句话落在哪件事上、那件事走到哪了、bot 在等谁」。
// outboxEntries：这个会话的发件簿（lib/lark-outbox listOutbox），取这张单没被闸拦的最后两句；nameOf：open_id → 名字。
// senderOpenId：本条发送人。他和这张单的关系直接算好给模型（它只看得到 open_id，对不上名字）：提单人 / bot 在这张单里 @ 过请他做事的人 / 旁人。
export const anchorTaskSnapshot = ({ task, outboxEntries = [], nameOf = () => null, senderOpenId = null }) => {
  if (!task?.id) return null
  const said = outboxEntries.filter((entry) => entry.taskId === task.id && !entry.gated).slice(-2)
  const askedIds = [...new Set(outboxEntries.filter((entry) => entry.taskId === task.id && !entry.gated).flatMap((entry) => entry.mentions || []))]
  const asked = [...new Set(said.flatMap((entry) => entry.mentions || []))].map((openId) => nameOf(openId) || openId)
  const sender = !senderOpenId ? null : senderOpenId === task.operator ? 'operator' : askedIds.includes(senderOpenId) ? 'asked' : 'other'
  const outcome = task.outcome || null
  return {
    id: task.id,
    status: statusLabelOf(task),
    summary: oneLine(task.summary || task.text, 80),
    operatorName: task.operatorName || nameOf(task.operator) || null,
    botSaid: said.map((entry) => ({ at: entry.at || null, text: oneLine(entry.fullText || entry.text, 200) })),
    asked,
    ...(sender ? { sender } : {}),
    waiting: [...(outcome?.blockers || []), ...(outcome?.followUps || []).flatMap((item) => (item?.items || []).map((line) => `${item.owner}：${line}`)), task.waitsFor].filter(Boolean).map((line) => oneLine(line, 100)).slice(0, 4),
  }
}

const SENDER_LABEL = { operator: '就是这张单的提单人', asked: '是 bot 在这张单里 @ 过、请他做事 / 答复的人（不是提单人）', other: '不是这张单的提单人，bot 也没在这张单里 @ 过他' }
export const renderAnchorTaskBlock = (snapshot) => {
  if (!snapshot?.id) return ''
  const lines = [
    `【本条落在这张单上】id=${snapshot.id}｜${snapshot.status}｜${snapshot.summary}${snapshot.operatorName ? `｜提单人 ${snapshot.operatorName}` : ''}`,
    ...snapshot.botSaid.map((entry) => `- bot ${hhmm(entry.at)} 在这里说：${entry.text}`),
    snapshot.asked?.length ? `- bot 那句 @ 了：${snapshot.asked.join('、')}` : null,
    snapshot.waiting?.length ? `- 这张单还在等：${snapshot.waiting.join('；')}` : null,
    SENDER_LABEL[snapshot.sender] ? `- 本条发送人${SENDER_LABEL[snapshot.sender]}` : null,
    '本条多半是对这张单说的：先看它接的是 bot 哪一句、这张单在等谁，再判；确是接着它就 continues 填这个 id。',
  ]
  return lines.filter(Boolean).join('\n')
}

// 这条消息的解读：分类落地的那份；本轮是别人一句话续起来的（task.roundAsk）就用那句话的。
export const readingOf = (task) => task?.roundAsk?.reading || task?.intake?.classification?.reading || null

const TO_LABEL = { bot: '对机器人', principal: '对负责人（aven）', others: '对别的同事' }
const ACT_LABEL = { ask: '在提问', inform: '在告知（做完了 / 部署了 / 给材料 / 定口径）', instruct: '在交办', manage: '在管一张单（结束 / 暂停 / 重开 / 催）', social: '在寒暄应声' }

// 给执行器提示和出口重写用的一段。没有解读返回空串。
export const renderReadingBlock = (task) => {
  const reading = readingOf(task)
  if (!reading) return ''
  return [
    '【这句话的解读（收到消息时结合上下文读出来的，后面都以它为准；和你看到的最新上下文冲突时以最新的为准并说明）】',
    `- ${TO_LABEL[reading.to] || reading.to}说，${ACT_LABEL[reading.act] || reading.act}`,
    reading.refersTo ? `- 接的是：${reading.refersTo}` : null,
    reading.wants ? `- 他现在等我们：${reading.wants}` : null,
    reading.state ? `- 眼下状况：${reading.state}` : null,
  ].filter(Boolean).join('\n')
}
