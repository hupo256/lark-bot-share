/**
 * 回归集（__tests__/fixtures/intake-real-1208.json，scripts/lark-replay-intake.mjs）的纯函数：
 * fixture 条目 → 分类器看到的任务形状；分类结果对照 expected（可接受值集合）判过没过。
 */

// expected：decision / deliverable / continues 是可接受值数组（单值也行），selfAnswer / botSelf / social 是布尔；缺的字段不比（social 缺省按 false 比）。
// onlyListed（aven 12-08，题库只留真实消息、期望只定出过错的那个字段）：social / command / qaCases 没写也不按默认值核，只比写出来的。
export const judgeIntakeCase = (expected = {}, cls = {}, { onlyListed = false } = {}) => {
  const mismatches = []
  const accepts = (field, got) => {
    if (!(field in expected)) return
    const allowed = (Array.isArray(expected[field]) ? expected[field] : [expected[field]]).map((v) => v ?? null)
    if (!allowed.includes(got ?? null)) mismatches.push(`${field}=${got ?? null}（应为 ${allowed.map(String).join(' / ')}）`)
  }
  accepts('decision', cls?.decision)
  accepts('deliverable', cls?.deliverable)
  accepts('continues', cls?.continues)
  if (typeof expected.selfAnswer === 'boolean' && Boolean(cls?.selfAnswer) !== expected.selfAnswer) mismatches.push(`selfAnswer=${Boolean(cls?.selfAnswer)}（应为 ${expected.selfAnswer}）`)
  if (typeof expected.botSelf === 'boolean' && Boolean(cls?.botSelf) !== expected.botSelf) mismatches.push(`botSelf=${Boolean(cls?.botSelf)}（应为 ${expected.botSelf}）`)
  // social（11-17）：没写的默认 false——判成寒暄就只贴表情不回字，工作消息误判代价大，每条都核。
  // social 写成数组 = 两种都接受（认可 / 应一声这类贴表情和回一句都对的）。
  const social = typeof expected.social === 'boolean' ? expected.social : false
  if (!(onlyListed && !('social' in expected)) && !Array.isArray(expected.social) && Boolean(cls?.social) !== social) mismatches.push(`social=${Boolean(cls?.social)}（应为 ${social}）`)
  // 解读字段（11-19）：control / expects / reading.to / reading.act 写了才比（可接受值数组）。
  accepts('control', cls?.control)
  // emoji（11-23）：写了才比（可接受值数组，null = 该回字、不贴）。
  accepts('emoji', cls?.emoji)
  accepts('expects', cls?.expects)
  // waitReply（11-30，lib/lark-wait-reply）：在等的人回话是好了还是还在处理；写了才比。
  accepts('waitReply', cls?.waitReply)
  // waitEta（12-08）：对方给了时间要读出来（true = 有 eta，false = 没有）；写了才比。
  if (typeof expected.waitEta === 'boolean' && Boolean(cls?.waitEta) !== expected.waitEta) mismatches.push(`waitEta=${cls?.waitEta ?? null}（应${expected.waitEta ? '有' : '为 null'}）`)
  if ('readingTo' in expected) accepts('readingTo', cls?.reading?.to)
  if ('readingAct' in expected) accepts('readingAct', cls?.reading?.act)
  // env（11-20）：写了才比，按集合相等比（顺序不论）——任务的 envTargets 以它为准，点错环境就是去错的地方测。
  if ('env' in expected) {
    const envText = (list) => [...new Set(list || [])].sort().join('+') || '[]'
    if (envText(cls?.env) !== envText(expected.env)) mismatches.push(`env=${envText(cls?.env)}（应为 ${envText(expected.env)}）`)
  }
  // needs（11-21）：写了才比，只比写出来的几项（布尔）。
  if (expected.needs && typeof expected.needs === 'object') {
    for (const [key, want] of Object.entries(expected.needs)) if (Boolean(cls?.needs?.[key]) !== want) mismatches.push(`needs.${key}=${Boolean(cls?.needs?.[key])}（应为 ${want}）`)
  }
  // replyClaims（11-21）：写了才比；asserts 比布尔，sourced 比有没有给依据（source 非空）。
  if (expected.replyClaims && typeof expected.replyClaims === 'object') {
    const got = cls?.replyClaims || {}
    if (typeof expected.replyClaims.asserts === 'boolean' && Boolean(got.asserts) !== expected.replyClaims.asserts) mismatches.push(`replyClaims.asserts=${Boolean(got.asserts)}（应为 ${expected.replyClaims.asserts}）`)
    if (typeof expected.replyClaims.sourced === 'boolean' && Boolean(got.source) !== expected.replyClaims.sourced) mismatches.push(`replyClaims.source=${got.source ?? null}（应${expected.replyClaims.sourced ? '有' : '为 null'}）`)
  }
  // command（11-21 由 ops 扩成）每条都核——没写的默认必须是 null（把别人的话、问进度当成指令代价最大）；写了比 kind，发版再比 env / when，
  // 写了 projectId 的比 projectId。写成 'any'：两种读法都说得通的题（带条件的「如果是就部署 online」），不核；写成数组 = 几种都接受。
  if (expected.command !== 'any' && !(onlyListed && !('command' in expected))) {
    const commandText = (command) => (command ? [command.kind, command.kind === 'ship' ? `${command.env}/${command.when}` : null, command.projectId ? command.projectId : null].filter(Boolean).join(' ') : 'null')
    const wantText = (want) => (want ? commandText({ ...want, projectId: want.projectId || null }) : 'null')
    const gotFor = (want) => (want && !want.projectId && cls?.command ? { ...cls.command, projectId: null } : cls?.command ?? null)
    const wants = Array.isArray(expected.command) ? expected.command : [expected.command ?? null]
    if (!wants.some((want) => wantText(want) === commandText(gotFor(want)))) mismatches.push(`command=${commandText(cls?.command ?? null)}（应为 ${wants.map(wantText).join(' / ')}）`)
  }
  // qaCases（aven 12-07 PR-02653）每条都核——没写的默认必须是 null（误认成 QA 交用例会开一整轮实跑）；写了比 projectId，'any' 不核。
  if (expected.qaCases !== 'any' && !(onlyListed && !('qaCases' in expected))) {
    const want = expected.qaCases?.projectId ?? null
    const got = cls?.qaCases ? cls.qaCases.projectId || '(无需求号)' : null
    if (want !== got) mismatches.push(`qaCases=${got}（应为 ${want}）`)
  }
  // 按需读（11-23，前台才有 lookups；分类器没有这个字段就不比）：reads { min, max } 比读了几次；mentions 比读懂了没有——
  // 解读 / 概括 / 回话里要出现的事实，每项一个字符串或几种写法（数组，出现一种就行）。只读得到的事实才写进 mentions。
  if (Array.isArray(cls?.lookups)) {
    const count = cls.lookups.length
    if (Number.isFinite(expected.reads?.min) && count < expected.reads.min) mismatches.push(`读了 ${count} 次（应至少 ${expected.reads.min} 次：默认材料不够）`)
    if (Number.isFinite(expected.reads?.max) && count > expected.reads.max) mismatches.push(`读了 ${count} 次（应至多 ${expected.reads.max} 次：默认材料够）`)
    const said = JSON.stringify([cls.reading, cls.summary, cls.reply])
    for (const want of expected.mentions || []) {
      const options = Array.isArray(want) ? want : [want]
      if (!options.some((text) => said.includes(text))) mismatches.push(`解读 / 回话里没提到 ${options.join(' / ')}`)
    }
  }
  // replies（11-26，前台才比）：true = 对方在等一句答复，必须回字，只贴表情不算（PR-02374 Felix 问字段被只贴了 OK）。
  if (expected.replies === true && Array.isArray(cls?.lookups) && !(typeof cls?.reply === 'string' && cls.reply.trim())) mismatches.push(`没回字${cls?.emoji ? `（只贴了 ${cls.emoji}）` : ''}：对方在等答复`)
  // remindAt（11-24）：要按时提醒的，排的时刻要对上（同一刻，时区写法不论）；写 null 是不该排提醒。
  if ('remindAt' in expected) {
    const got = cls?.remind?.at ? Date.parse(cls.remind.at) : null
    const want = expected.remindAt === null ? null : Date.parse(expected.remindAt)
    if (got !== want) mismatches.push(`remind.at=${cls?.remind?.at ?? null}（应为 ${expected.remindAt}）`)
  }
  // answer（11-26，lib/lark-ask）：负责人在答 bot 的提问——{ ask, value: [可接受的答案] } 要答对哪一问、答案是其中之一；写 null 是不该当成答案。
  if ('answer' in expected) {
    const got = cls?.answer || null
    const want = expected.answer
    const ok = want === null ? got === null : Boolean(got) && got.ask === want.ask && (want.value || []).some((v) => String(got.value || '').toLowerCase() === String(v).toLowerCase())
    if (!ok) mismatches.push(`answer=${got ? `${got.ask}:${got.value}` : null}（应为 ${want ? `${want.ask}:${(want.value || []).join('/')}` : null}）`)
  }
  // workOrder（12-09 判断标准收口）：写了哪几项比哪几项——handler / project / when / speak 比取值（可接受值数组，null = 定不出 / 没填）；
  // waitFor / owes 写 true / false 比有没有。题只写那次出错的那项（如 PR-02875 挂错：{ project: 'PR-02875' }）。
  if (expected.workOrder && typeof expected.workOrder === 'object') {
    const order = cls?.workOrder || {}
    for (const [key, want] of Object.entries(expected.workOrder)) {
      if (typeof want === 'boolean') {
        if (Boolean(order[key]) !== want) mismatches.push(`workOrder.${key}=${order[key] ? '有' : '无'}（应${want ? '有' : '为 null'}）`)
        continue
      }
      const allowed = (Array.isArray(want) ? want : [want]).map((v) => v ?? null)
      if (!allowed.includes(order[key] ?? null)) mismatches.push(`workOrder.${key}=${order[key] ?? null}（应为 ${allowed.map(String).join(' / ')}）`)
    }
  }
  // replyAvoids（11-23）：回话里不该出现的说法（几种写法，出现一种就算）——只用来判「读到了却还让对方再发一遍」这类回归，
  // 是测试断言，不是线上规则；回话为空不比。
  const replyText = typeof cls?.reply === 'string' ? cls.reply : ''
  for (const bad of expected.replyAvoids || []) if (replyText.includes(bad)) mismatches.push(`回话里不该有「${bad}」（读到了就直接用，别让对方再发一遍）`)
  return { ok: mismatches.length === 0, mismatches }
}

// fixture 里 fromPrincipal：true = 负责人本人，null = 存档里没记发送人（describeSender 显示「未知」）。
export const regressionTaskOf = (item, { principalOpenId = 'ou_aven' } = {}) => ({
  id: item.id,
  source: 'lark',
  text: item.text,
  ...(item.messageCreatedAt ? { messageCreatedAt: item.messageCreatedAt } : {}),
  operator: item.fromPrincipal ? principalOpenId : item.operator || null,
  fromPrincipal: item.fromPrincipal === true,
  operatorName: item.operatorName || null,
  chatType: item.trigger === 'dm' ? 'p2p' : 'group',
  // 会话 id 按会话形态给（线上的单都带）：说话身份按去向表认群 / 私信（lib/lark-front-desk-prompt speakerBlockOf），没有就被当成机器人自己的会话。
  chatId: item.chatId || (item.trigger === 'dm' ? 'oc_dm' : 'oc_group'),
  addressedToBot: item.addressedToBot !== false,
  privateOrigin: Boolean(item.privateOrigin),
  conversation: item.conversation || null,
  attachments: item.attachments || [],
  // 需求候选（12-09，lib/lark-project-candidates）：题目写了就带上（前台的【需求候选】块和落地核候选都读它）。
  ...(Array.isArray(item.projectCandidates) ? { projectCandidates: item.projectCandidates } : {}),
  // 分身代答单（题目写了 twinVerdict）：带上判断交过来的读法（lib/lark-twin-prompts twinHandoffBlock）。
  ...(item.twinVerdict ? { onBehalf: 'principal', twinVerdict: item.twinVerdict, twinVenue: item.trigger === 'dm' ? 'p2p' : 'group' } : {}),
  intake: { required: true, trigger: item.trigger === 'dm' ? 'dm' : item.trigger === 'bot_reply' ? 'bot_reply' : 'bot_mention', ...(typeof item.mentionedBot === 'boolean' ? { mentionedBot: item.mentionedBot } : {}) },
})

// 线上一趟前台的输入 → 能回放的那几项（aven 12-08：题库只留真实消息，前台记录每趟存一份，出了乌龙原样冻结成题）。
// 和 regressionTaskOf 互逆：回放时按这几项拼回任务。正文另存在记录的 text 上，这里不重复。附件只留定位用的几项。
export const replayInputOf = (task = {}) => {
  const trigger = task.intake?.trigger || null
  return {
    trigger: task.chatType === 'p2p' ? 'dm' : trigger === 'bot_reply' ? 'bot_reply' : 'bot_mention',
    fromPrincipal: task.fromPrincipal === true,
    operatorName: task.operatorName || null,
    ...(typeof task.intake?.mentionedBot === 'boolean' ? { mentionedBot: task.intake.mentionedBot } : {}),
    ...(task.addressedToBot === false ? { addressedToBot: false } : {}),
    ...(task.privateOrigin ? { privateOrigin: true } : {}),
    ...(task.messageCreatedAt ? { messageCreatedAt: task.messageCreatedAt } : {}),
    conversation: task.conversation || null,
    attachments: (task.attachments || []).map(({ type, imageKey, fileKey, name, localPath }) => ({ type, ...(imageKey ? { imageKey } : {}), ...(fileKey ? { fileKey } : {}), ...(name ? { name } : {}), ...(localPath ? { localPath } : {}) })),
    ...(task.twinVerdict ? { twinVerdict: task.twinVerdict } : {}),
    ...(Array.isArray(task.projectCandidates) && task.projectCandidates.length ? { projectCandidates: task.projectCandidates } : {}),
  }
}

// 题库里不留真实 open_id：同一个人同一个占位（ou_personN，接着题库里已有的编号往下排）。
export const redactOpenIds = (text, { taken = '' } = {}) => {
  const used = [...String(taken).matchAll(/ou_person(\d+)/g)].map((m) => Number(m[1]))
  let next = (used.length ? Math.max(...used) : 0) + 1
  const ids = new Map()
  return String(text).replace(/ou_[0-9a-f]{20,}/g, (id) => {
    if (!ids.has(id)) ids.set(id, `ou_person${next++}`)
    return ids.get(id)
  })
}

// 前台记录一行（lib/lark-front-desk frontRecordOf，带 input 的）→ 回归集的一道题。expected 由修的人只写出过错的那个字段。
export const fixtureCaseOf = ({ record, expected, note = '', set = 'incident', source = null }) => {
  if (!record?.input) throw new Error(`前台记录 ${record?.id || '?'} 没存回放输入（12-08 之前的记录）`)
  if (!expected || typeof expected !== 'object' || !Object.keys(expected).length) throw new Error('expected 至少写一个字段')
  return { set, id: record.id, ...(note ? { note } : {}), ...record.input, text: record.text, source: source || `runtime/lark-front-shadow.jsonl（${record.id}，${record.at}，前台当时输入）`, expected }
}
