/**
 * 群里那句自称 bot 做不了 / 把活推回给 aven 的判定（只读配置和名录，不碰子进程）。从 lib/lark-say-handback 拆出来（aven 11-24）：
 * 网关的分类入口（lib/lark-routes-intake）也要核分类器那句，原来 import 整个 lark-say-handback 把执行器（lark-ai-executor → worker-git）
 * 带进了网关闭包，自检 lark-gateway-purity 红、排空重启一直卡住。续会话重写那部分仍在 lark-say-handback，只给 worker 用。
 */

import { principalIds, principalNames } from './lark-grants.mjs'

const SELF_CANT_RE = /(?:发不了|发不出|截不了|截不出|截不到|没法截|不能截|没法发图|不能发图)/
// 自称 bot 整件事做不了（aven 11-24 PR-02374：Lena @bot「下午6点再提醒我」，分类器回「定时提醒 bot 这边做不了哈」）。只认 bot 自称的说法，
// 「前端这边测不了」这类说的是环境条件的不算。这是核 bot 自己写的话，不是读人话。
const SELF_UNABLE_RE = /(?:bot|机器人|我这边|我们这边|这边)\s*(?:暂时|目前|还)?\s*(?:做不了|弄不了|办不了|搞不了|实现不了|不支持|没这个功能|没有这个功能|没这功能)/i
// 推回给负责人：「麻烦 / 请 / 让 … @他 / 他的名字 / <at> 他」。名字只从名录取（lib/lark-grants principalNames，12-01 C7：原来正则写死
// 「Aven / Aven.t」），<at> 标签再按负责人 open_id 认。名录认不出名字、也没配负责人时这一项不核（不猜名字）。
const escapeRe = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const handbackReOf = ({ names = [], ids = [] }) => {
  const nameAlt = [...names].sort((a, b) => b.length - a.length).map(escapeRe).join('|')
  const parts = [
    ...(nameAlt ? [`@\\s*(?:${nameAlt})`, `(?:${nameAlt})(?![.\\w])`, `<at user_id="[^"]*">\\s*(?:${nameAlt})[^<]*<\\/at>`] : []),
    ...(ids.length ? [`<at user_id="(?:${ids.map(escapeRe).join('|')})">[^<]*<\\/at>`] : []),
  ]
  return parts.length ? new RegExp(`(?:麻烦|请|辛苦|让|得|需要)\\s*(?:${parts.join('|')})`, 'i') : null
}

// 返回理由或 null。config：运行配置（负责人 open_id + 名录）；people 只给单测注入。
export const handbackGap = (text, { config = {}, people } = {}) => {
  const value = String(text || '')
  if (SELF_CANT_RE.test(value)) return '说了 bot 截不了 / 发不了图'
  if (handbackReOf({ names: principalNames({ config, people }), ids: principalIds(config) })?.test(value)) return '在群里把活推回给 aven'
  if (SELF_UNABLE_RE.test(value)) return '自称 bot 做不了'
  return null
}
