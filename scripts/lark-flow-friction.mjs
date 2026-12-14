#!/usr/bin/env node
// 流程自己造成的停顿（lib/lark-flow-friction，aven 11-27）：某天哪些单做完了却被我们自己的检查拦下、哪些 bug 开工晚了。
// usage: node scripts/lark-flow-friction.mjs [YYYY-MM-DD]   不给日期 = 今天
import { localDateKey } from '../lib/lark-daily-schedule.mjs'
import { collectFriction, renderFrictionSection } from '../lib/lark-flow-friction.mjs'

const date = process.argv[2] || localDateKey(Date.now())
const lines = renderFrictionSection(collectFriction({ date }))
console.log(lines ? lines.join('\n') : `${date} 没有流程自己造成的停顿`)
