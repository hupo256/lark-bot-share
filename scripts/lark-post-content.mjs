#!/usr/bin/env node
/**
 * 会话里手发群 post 时用它生成 --content，别自己拼 JSON（aven 11-23 PR-02766：手拼把 [双手合十] 放进 text 段，群里只显示方括号原文）。
 * 和 bot 代码同一个 lib/lark-post-content leadPostContent：首行转原生 at / text / 链接段、表情码转 emotion、其余行进 md 段。
 *   node scripts/lark-post-content.mjs <markdown 文件> > post.json
 *   printf '%s' '<at user_id="ou_x">名字</at> 首行 [双手合十]\n其余行' | node scripts/lark-post-content.mjs - > post.json
 *   lark-cli im +messages-reply --as bot --message-id om_x --reply-in-thread --msg-type post --content @post.json
 * 输出空（首行是代码块 / 表格或正文带图片）时退回 --markdown 发。
 */
import { readFileSync } from 'node:fs'

import { leadPostContent } from '../lib/lark-post-content.mjs'

const [source, flag] = process.argv.slice(2)
if (!source) {
  console.error('用法：node scripts/lark-post-content.mjs <markdown 文件 | -> [--headline]')
  process.exit(2)
}
const content = leadPostContent(readFileSync(source === '-' ? 0 : source, 'utf8'), { bold: flag === '--headline' })
if (!content) {
  console.error('这段不适合拼 post（首行是代码块 / 表格或带图片），改用 --markdown 发')
  process.exit(1)
}
process.stdout.write(content)
