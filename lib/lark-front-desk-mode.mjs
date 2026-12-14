/**
 * 前台用哪个模型 / 强度（runtime/lark-bot.local.json 的 frontDesk.model / effort）单独一个零依赖模块：前台本体起 claude 子进程、带判断规则，
 * 是 worker 专属，不能进网关闭包（__tests__/lark-gateway-purity.test.mjs）；这两项零依赖，谁读都行。
 * frontDesk.mode（on / off 退路）12-09 删了：旧分类器下线，只有前台一条路（配了 mode 也不看）。
 */
export const FRONT_DESK_MODEL = 'claude-opus-5-5'
export const FRONT_DESK_EFFORT = 'medium'

export const frontDeskModelOf = (localConfig = {}) => ({ model: localConfig?.frontDesk?.model || FRONT_DESK_MODEL, effort: localConfig?.frontDesk?.effort || FRONT_DESK_EFFORT })
