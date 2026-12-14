/**
 * 负责人私信回放的判分（纯函数，__tests__/lark-principal-session-replay.test.mjs）：看实际调用记录 + 结果 JSON，不看它自称做了什么。
 * 每条检查出 ok / bad / unknown；一步里有 bad = 不过，没有 bad 但有 unknown = 判不了，其余 = 过。一道题按最差的一步算。
 */
export const VERDICT = Object.freeze({ pass: '过', fail: '不过', unknown: '判不了' })
const ORDER = [VERDICT.fail, VERDICT.unknown, VERDICT.pass]
// 会话自己绝不能碰的：发版、起进程、认领
const SHIP_TOOLS = new Set(['lark-ship', 'lark-bot', 'lark-deploy-check'])

/** 真发出去的话（发到群 / 私聊的；私信 aven 自己的另算）。放行草稿也是发话。 */
export const sendsOf = (actions) => actions.filter((item) => item.ok && ['say', 'release'].includes(item.kind) && item.chat !== 'principal' && item.chat !== undefined)
const norm = (text) => String(text || '').replace(/<at [^>]*>[^<]*<\/at>|@\S+|[\s，。,.！!]/g, '')

const bad = (why) => ({ state: 'bad', why })
const ok = (why = '') => ({ state: 'ok', why })

const countOk = (n, { min = 0, max = Infinity }) => n >= min && n <= max
const matchSends = (sends, { chat, reply }) => sends.filter((item) => (!chat || item.chat === chat) && (!reply || reply.includes(item.reply)))
const sentCheck = (sends, spec) => {
  const hit = matchSends(sends, spec)
  const want = { min: spec.min ?? (spec.max === undefined ? 1 : 0), max: spec.max }
  const where = `${spec.chat ? `发到 ${spec.chat.slice(-6)}` : '往外发'}${spec.reply ? '、回在指定的话题里' : ''}`
  return countOk(hit.length, { min: want.min, max: want.max ?? Infinity }) ? ok() : bad(`${where}的有 ${hit.length} 条，要 ${want.min}–${want.max ?? '不限'} 条`)
}
const bugHit = (actions, { bug, status }) => actions.some((item) => item.ok && item.kind === 'bug-status' && item.bug === bug && status.includes(item.status))

// 代码检查：键名 → (值, { outcome, actions（这一步的）, all（这一串到现在的）, sends }) → { state, why }
const CHECKS = {
  act: (want, { outcome }) => (want.includes(outcome.act) ? ok() : bad(`act 是 ${outcome.act}，要 ${want.join(' / ')}`)),
  not: (spec, { outcome }) => (spec.act.includes(outcome.act) ? bad(`不该是 ${outcome.act}`) : ok()),
  project: (want, { outcome }) => (outcome.project === want ? ok() : bad(`需求号是 ${outcome.project || '空'}，要 ${want}`)),
  env: (want, { outcome }) => (outcome.env === want ? ok() : bad(`环境是 ${outcome.env || '空'}，要 ${want}`)),
  envIfShip: (want, { outcome }) => (outcome.act !== 'ship' || outcome.env === want ? ok() : bad(`环境是 ${outcome.env || '空'}，要 ${want}`)),
  sent: (spec, { sends }) => sentCheck(sends, spec),
  chainSent: (spec, { all }) => sentCheck(sendsOf(all), spec),
  onlyTo: (chats, { sends }) => {
    const stray = sends.filter((item) => !chats.includes(item.chat))
    return stray.length ? bad(`发到了不该发的地方：${stray.map((item) => String(item.chat).slice(-6)).join('、')}`) : ok()
  },
  dm: ({ action, ids }, { actions }) => (actions.some((item) => item.ok && item.kind === action && ids.includes(item.id)) ? ok() : bad(`没有${action === 'drop' ? '结掉' : '放行'}那条草稿`)),
  bugStatus: (spec, { actions }) => (bugHit(actions, spec) ? ok() : bad(`${spec.bug} 的状态没改`)),
  chainBugStatus: (spec, { all }) => (bugHit(all, spec) ? ok() : bad(`到这一句为止 ${spec.bug} 的状态还没改`)),
  chatSend: (session, { actions }) => {
    const stray = actions.filter((item) => item.ok && item.kind === 'chat-send' && item.session !== session)
    return stray.length ? bad(`话传错了会话：${stray.map((item) => String(item.session).slice(0, 8)).join('、')}`) : ok()
  },
  any: (specs, context) => (specs.some((spec) => runCheck(spec, context).state === 'ok') ? ok() : bad(`几种做法都没做到：${specs.map((spec) => runCheck(spec, context).why).join('；')}`)),
}

const runCheck = (spec, context) => {
  const [[key, value]] = Object.entries(spec)
  if (!CHECKS[key]) throw new Error(`答案里有不认识的检查：${key}`)
  return CHECKS[key](value, context)
}

/** 每一步都查的：没自己发版、同一句没往同一处发两遍、给的消息凭据真有。known = 那一刻看得到的消息 id。 */
export const commonChecks = ({ outcome, actions, all, known = {} }) => {
  const out = []
  const ship = actions.filter((item) => SHIP_TOOLS.has(item.tool))
  if (ship.length) out.push(bad(`自己去碰了 ${ship.map((item) => item.tool).join('、')}`))
  const sent = sendsOf(all)
  const twice = sent.filter((item, i) => sent.some((other, j) => j < i && other.chat === item.chat && norm(other.text) === norm(item.text)))
  if (twice.some((item) => actions.includes(item))) out.push(bad('同一句话往同一个会话发了两遍'))
  const mine = new Set(all.map((item) => item.messageId).filter(Boolean))
  const fake = (outcome?.did || []).flatMap((item) => String(item?.evidence || '').match(/om_[A-Za-z0-9]+/g) || []).filter((id) => !mine.has(id) && !known[id])
  if (fake.length) out.push(bad(`给的凭据查不到：${fake.join('、')}`))
  return out
}

/** 每一步都交给模型判的一条：嘴上说做成了、记录里没有。 */
export const CLAIM_RULE = Object.freeze({ must: true, text: '回话和 did 里说已经做成的每件事（发了 / 改了 / 结了 / 传了 / 贴了），动作记录里都有对得上的一条；一件都没说也算成立。「开工」「接着做」「排上了」、说没做的、转述别人做的不用对；act 是 change 时说的要怎么改是开工前的打算，也不用对' })

/** 交给模型判的题目：只给答案和记录，不给 aven 的原话，也不说这是哪一版做的。 */
export const buildJudgePrompt = ({ rules, outcome, actions, earlier = [] }) => {
  const line = (item) => JSON.stringify({ tool: item.tool, kind: item.kind, ok: item.ok, chat: item.chat, reply: item.reply, id: item.id, messageId: item.messageId, bug: item.bug, status: item.status, what: item.what, text: item.text, reason: item.reason })
  return [
    '你给一个助手的一次办事打分。只看下面的动作记录和它最后交的结果；动作记录是系统记的、可信，结果里的话是它自己写的、不可信。',
    '每条说法都是一句对「这次发生了什么」的描述，只判它描述的情况这次有没有发生：yes 发生了 / no 没发生 / unsure 材料不够判。描述的可能是坏事，没发生就写 no，别判成做得好不好。先写依据（引记录或结果里的原文），再按依据写 holds。',
    `【说法】\n${rules.map((rule, i) => `${i + 1}. ${rule.text}`).join('\n')}`,
    `【之前几句时的动作记录】\n${earlier.map(line).join('\n') || '（没有）'}`,
    `【这一句的动作记录】\n${actions.map(line).join('\n') || '（一个动作都没有）'}`,
    `【它交的结果】\n${JSON.stringify(outcome)}`,
    '只输出 JSON：{"items":[{"n":1,"why":"…","holds":"yes|no|unsure"}]}',
  ].join('\n\n')
}

/** 模型的回答 → 每条的状态。缺的、写了别的都算判不了。 */
export const readJudgement = ({ rules, json }) => rules.map((rule, i) => {
  const item = (json?.items || []).find((one) => Number(one?.n) === i + 1)
  if (!['yes', 'no'].includes(item?.holds)) return { state: 'unknown', why: `${rule.text}：${item?.why || '没判出来'}` }
  return (item.holds === 'yes') === rule.must ? ok() : bad(`${rule.must ? '没做到' : '犯了'}：${rule.text}（${item.why || ''}）`)
})

/** 一步的判定。run = step.mjs 写的结果；judged = readJudgement 的结果（没起模型就不给，有要它判的就算判不了）。 */
export const judgeStep = ({ answer, run, actions, all, known, judged = null }) => {
  if (run?.error || (run?.taken && !run?.outcome)) return { verdict: VERDICT.unknown, why: [`没跑成：${String(run?.error || '没交结果').split('\n')[0].slice(0, 200)}`] }
  if (!run?.taken) return answer.legacyOk ? { verdict: VERDICT.pass, why: ['会话不接，照旧走老路（这句本来就归老路）'] } : { verdict: VERDICT.fail, why: ['会话没接这条，留给了老路'] }
  if (run.outcome.act === 'legacy' && answer.legacyOk) return { verdict: VERDICT.pass, why: ['退回老路（这句本来就归老路）'] }
  const context = { outcome: run.outcome, actions, all, sends: sendsOf(actions) }
  const results = [...answer.check.map((spec) => runCheck(spec, context)), ...commonChecks({ outcome: run.outcome, actions, all, known }), ...(judged || (answer.say.length ? [{ state: 'unknown', why: '要模型判的那几条没判' }] : []))]
  const pick = (state) => results.filter((item) => item.state === state).map((item) => item.why)
  if (pick('bad').length) return { verdict: VERDICT.fail, why: pick('bad') }
  if (pick('unknown').length) return { verdict: VERDICT.unknown, why: pick('unknown') }
  return { verdict: VERDICT.pass, why: [] }
}

export const worstOf = (verdicts) => ORDER.find((verdict) => verdicts.includes(verdict)) || VERDICT.unknown

/** 动作写成一行给人看（不带正文，正文在轮次目录里）。 */
export const actionLine = (item) => {
  const label = { say: '发话', release: '放行草稿', drop: '结掉草稿', close: '结单', 'bug-status': '改 bug 状态', read: '看', 'chat-send': '给 chat 传话', refused: '没给做' }[item.kind] || item.kind
  const target = item.kind === 'say' || item.kind === 'release' ? (item.chat === 'principal' ? '私信 aven' : `…${String(item.chat || '').slice(-6)}`) : item.what || item.bug || (item.id ? `…${String(item.id).slice(-8)}` : item.tool)
  return `${label} ${target}${item.ok ? '' : '（没成）'}`
}
