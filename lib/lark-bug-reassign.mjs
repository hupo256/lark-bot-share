/**
 * bug 转交：把单从我（前端）手里交给别人、或多端一起改时，负责RD 怎么排、涉及端口怎么改、状态走哪条流转、备注尾巴怎么写——只在这里定。
 * aven 11-26：「bug 的责任人将我切为别人时，写好评论/备注，涉及端口也顺手改成对应的。如果多端要改，则将多端都加上，主责任人放在第一位。」
 * 调用方：lib/lark-bug-handoff（分诊判不归前端）、lib/lark-bug-waiting-note（等人拍板、前端不用改）、lib/lark-bug-retest-mark（部署核对通过、
 * 前端那部分做完而别的端还没改完，planFrontDone）。原来三处各写各的（第三处 11-26 另起了 lark-bug-front-handoff，已并回这里）。
 * 另有 lib/lark-bug-reply-note（已收尾的单收到后端答复、只记一笔，判归后端的去掉前端，11-26 BUG-8441）。
 * 交给谁也在这里：按归属（partiesForOwner）、按还没改完的端（partiesForPorts）；找人本身只走 lib/lark-people。
 *
 *   · 负责RD：对方按主次排（第一个是主责），去掉我；前端还要跟进（webFollowUp=true）时我留着、排在最后；
 *   · 状态：只交给别人、去掉我 → handover（待处理，对方开工）；留着我 → askInfo（修复中）——poller 拉的是「负责RD 含我 且 待处理」，
 *     留我又写待处理会被当成新单重开、bot 去改前端（11-26 BUG-8441 手动改表踩到）；
 *   · 涉及端口：对方的角色映射成端（名录 ROLES：后端→BE、App→App、H5→H5），主责在前；前端还要跟进就加上前端的端（记录里已有 Web / 后台前端沿用，没有就 Web）；
 *     一个端都映射不出（只有产品 / 测试）就不改端口；
 *   · 备注尾巴：「负责RD 已转 oakley（后端，主责）、Aven（前端，对方改完再跟进）；涉及端口改成 BE、Web。」
 * 纯函数；读写表在调用方（走 lib/lark-bug-record-io writeBugRecord）。
 */

import { peopleOf } from './lark-bug-comment.mjs'
import { frontPortOf, isFrontPort } from './lark-bug-other-ports.mjs'
import { holdersOf, resolvePerson, splitPersonLabel } from './lark-people.mjs'
import { personName, portOfRole, roleOfPerson, roleOfPort, rolesOf } from './lark-people-directory.mjs'

const unique = (list, keyOf) => [...new Map(list.map((item) => [keyOf(item), item])).values()]

/**
 * parties：要交给的人，主责在前 [{ id, name, role }]（role 为规范角色或 null）；roles：结论里的归属角色（规范名，对方角色都不知道时定端口用）；
 * ports：涉及端口原值（选项名数组）；webFollowUp：对方改完前端还要改 true / 不用 false / 不知道 null（按不用算，不留我）。
 * → { to: [{ id, name, role }] | null, assignees: [{ id }] | null, transition, ports: [名] | null, tail }。to 为 null = 没人可交（调用方去问）。
 */
export const planReassign = ({ myOpenId, myName = '我', parties = [], ports = [], roles = [], webFollowUp = null }) => {
  const to = unique((parties || []).filter((p) => p?.id && p.id !== myOpenId), (p) => p.id)
  if (!to.length) return { to: null, assignees: null, transition: null, ports: null, tail: '负责RD 待转（没定到具体人）。' }
  const keepMe = webFollowUp === true && Boolean(myOpenId)
  // 端按对方的角色定；对方角色都不知道（负责RD 里原有的人没登记角色）就按结论的归属角色（roles）定。
  const byParty = to.map((p) => portOfRole(p.role)).filter(Boolean)
  const mapped = unique(byParty.length ? byParty : (roles || []).map(portOfRole).filter(Boolean), (port) => port)
  const current = (ports || []).map((p) => String(p || '').trim()).filter(Boolean)
  const nextPorts = mapped.length ? unique([...mapped.filter((port) => !isFrontPort(port)), ...(keepMe || mapped.some(isFrontPort) ? [frontPortOf(current)] : [])], (port) => port) : null
  const samePorts = nextPorts && nextPorts.length === current.length && nextPorts.every((port, i) => port === current[i])
  const total = to.length + (keepMe ? 1 : 0)
  const label = (p, i) => {
    const notes = [p.role, i === 0 && total > 1 ? '主责' : null].filter(Boolean)
    return `${p.name || p.id}${notes.length ? `（${notes.join('，')}）` : ''}`
  }
  const who = to.map(label)
  const tail = [
    `负责RD 已转 ${[...who, ...(keepMe ? [`${myName}（前端，对方改完再跟进）`] : [])].join('、')}`,
    nextPorts && !samePorts ? `涉及端口改成 ${nextPorts.join('、')}` : null,
  ].filter(Boolean).join('；')
  return {
    to,
    assignees: [...to.map((p) => ({ id: p.id })), ...(keepMe ? [{ id: myOpenId }] : [])],
    transition: keepMe ? 'askInfo' : 'handover',
    ports: nextPorts && !samePorts ? nextPorts : null,
    tail: `${tail}。`,
  }
}

// 归属串拆段：「产品 / 后端」「后端（oakley）、App」→ 每段一个点名。
const ownerParts = (owner) => String(owner || '').split(/\s*[\/／、,，]\s*(?![^（(]*[）)])/).map((part) => part.trim()).filter(Boolean)

/**
 * 按归属交给谁（分诊判不归前端，lib/lark-bug-handoff）：归属里点了名的人 → 负责RD 里除我之外、角色对得上的人 → 这个需求担该角色的人（名录）；都没有返回空（调用方问 aven）。
 * → { parties: [{ id, name, role }], roles: 归属里的规范角色 }。assignees：负责RD 原值 [{ id, name }]。
 * deps 透传 lib/lark-people（lookup 通讯录、readPrd、people 名录）。
 */
export const partiesForOwner = async ({ owner = '', assignees = [], myOpenId, project = null, task = null, config = {}, lookup, readPrd, people } = {}) => {
  const parts = ownerParts(owner).map((part) => ({ part, ...splitPersonLabel(part) }))
  const roles = [...new Set(parts.flatMap((p) => p.roles))]
  // 角色只问名录（需求分工 → 常任 → 部门），认不出就是 null：不拿结论的归属角色给人套（12-01 BUG-8370：App 端的 Felix 被写成「Felix（后端）」、@ 了他）。
  const roleOf = (openId) => roleOfPerson({ openId, project, config, people })
  const named = []
  for (const { part, names, roles: partRoles } of parts) {
    if (!names.length) continue
    const person = await resolvePerson(part, { task, config, people, lookup, readPrd })
    if (person?.openId && person.openId !== myOpenId) named.push({ id: person.openId, name: person.name, role: partRoles[0] || roleOf(person.openId) })
  }
  if (named.length) return { parties: named, roles }
  // 负责RD 里原有的人：归属定了角色时，只要角色认得出且对得上的；没有就找名录里这个需求的对口人。
  const others = (Array.isArray(assignees) ? assignees : []).filter((p) => p?.id && p.id !== myOpenId)
    .map((p) => ({ id: p.id, name: p.name || p.en_name || personName(p.id, { config, people }) || '', role: roleOf(p.id) }))
    .filter((p) => !roles.length || !p.role || roles.includes(p.role))
  const matched = others.filter((p) => p.role)
  if (matched.length || !roles.length) return { parties: roles.length ? matched : others, roles }
  const holders = []
  for (const role of roles) {
    for (const holder of await holdersOf({ project, role, task, config, people, lookup, readPrd })) {
      if (holder.id !== myOpenId) holders.push({ ...holder, role })
    }
  }
  // 都没有就空着：调用方去问 aven「这个需求的后端是谁」（lib/lark-ask），不把单交给认不出角色的人（aven 12-01：不清楚就问我，不要猜）。
  return { parties: holders, roles }
}

// 按还没改完的端交给谁（前端那部分做完，lib/lark-bug-retest-mark）：负责RD 里除我之外的人 → 名录里这个需求缺的那几端的对口人（前端的端不找）。
// → [{ id, name, role }]。holders 可注入（单测）。
export const partiesForPorts = async ({ assignees = [], missing = [], myOpenId = null, project = null, config = {}, people, holders = holdersOf } = {}) => {
  const others = peopleOf(assignees).filter((p) => p.id !== myOpenId)
  if (others.length) return others.map((p) => ({ id: p.id, name: p.name || personName(p.id, { config, people }) || '', role: roleOfPerson({ openId: p.id, project, config, people }) }))
  const found = []
  for (const role of [...new Set(missing.map(roleOfPort).filter((role) => role && role !== '前端'))]) {
    for (const holder of (await holders({ project, role, config, people }).catch(() => [])) || []) if (holder?.id && holder.id !== myOpenId) found.push({ ...holder, role })
  }
  return [...new Map(found.map((p) => [p.id, p])).values()]
}

/**
 * 前端那部分做完、剩下是别的端的（aven 11-26 BUG-8366：「将我从责任人里删除，涉及端口也更新一下，并写好评论」；部署核对通过后，lib/lark-bug-retest-mark）：
 * 负责RD 交给 parties（去掉我）；涉及端口去掉前端的端（Web / 后台前端），别的端原样留着（改完的端也还是涉及过）；没人可交就先留着我、端口照改。
 * → { assignees: [{ id }] | null, ports: [名] | null, tail: 备注尾巴, note: 评论里接的一句 | null }。
 */
export const planFrontDone = ({ parties = [], ports = [], myOpenId = null }) => {
  const { to, assignees } = planReassign({ myOpenId, parties, webFollowUp: false })
  const current = ports.map((p) => String(p || '').trim()).filter(Boolean)
  const rest = current.filter((p) => !isFrontPort(p))
  const nextPorts = rest.length && rest.length !== current.length ? rest : null
  const portLine = nextPorts ? `，涉及端口改成 ${nextPorts.join('、')}` : ''
  if (!to) return { assignees: null, ports: nextPorts, tail: `前端这部分做完了${portLine}；负责RD 里没有别的端的人、名录里也没登记，先留着我`, note: null }
  return { assignees, ports: nextPorts, tail: `前端这部分做完了，负责RD 去掉前端${portLine}`, note: `前端这部分已完成，负责RD 已去掉前端${portLine}。` }
}
