#!/usr/bin/env node
// 把通用编码规则打成 Claude Code 插件（内容和取舍在 lib/lark-rules-plugin）。只在本机写一个目录，不推送、不发消息；发给别人要负责人自己把它推到一个仓库。
// usage: node scripts/lark-rules-plugin.mjs --out <目录>    生成（目录得是空的，或上次生成的：只重写插件自己的文件，.git 不动）
//        node scripts/lark-rules-plugin.mjs --check         只核能不能出包，不写文件
// 规则取 ~/.ai-rules 已提交的内容，没提交的改动不进包。有问题列出来、退出码 1、一个文件都不写。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { buildRulesPlugin, MARKETPLACE_NAME, PLUGIN_NAME, PLUGIN_SKILLS } from '../lib/lark-rules-plugin.mjs'
import { readRuleFile, ruleRoutesAiRulesRoot } from '../lib/lark-rule-routes.mjs'

const fail = (text) => {
  console.error(text)
  process.exit(1)
}
const outAt = process.argv.indexOf('--out')
const out = outAt > -1 && process.argv[outAt + 1] ? resolve(process.argv[outAt + 1]) : null
if (!out && !process.argv.includes('--check')) fail('用法：node scripts/lark-rules-plugin.mjs --out <目录> | --check')

const root = ruleRoutesAiRulesRoot()
const listed = spawnSync('git', ['-C', root, 'ls-tree', '-r', '--name-only', 'HEAD', '--', 'AGENT.md', ...PLUGIN_SKILLS.map((name) => `skills/${name}`)], { encoding: 'utf8' })
if (listed.status !== 0) fail(`读不到 ${root} 的提交：${String(listed.stderr || listed.error?.message || '').trim()}`)
const sources = Object.fromEntries(listed.stdout.split('\n').filter(Boolean).map((path) => [path, readRuleFile(join(root, path)) ?? '']))

const { files, problems } = buildRulesPlugin({ sources })
if (problems.length) fail(`没出包，${problems.length} 处要先处理（改规则原文，或在 lib/lark-rules-plugin 的 REWRITES 加一行）：\n${problems.map((line) => `- ${line}`).join('\n')}`)
if (!out) {
  console.log(`能出包：${Object.keys(files).length} 个文件`)
  process.exit(0)
}

const manifest = join(out, '.claude-plugin/marketplace.json')
const ours = () => {
  try {
    return JSON.parse(readFileSync(manifest, 'utf8')).name === MARKETPLACE_NAME
  } catch {
    return false
  }
}
if (existsSync(out) && readdirSync(out).some((name) => name !== '.git') && !ours()) fail(`${out} 里有别的东西，没动。换一个空目录。`)
rmSync(join(out, 'plugins', PLUGIN_NAME), { recursive: true, force: true })
for (const [path, text] of Object.entries(files)) {
  mkdirSync(dirname(join(out, path)), { recursive: true })
  writeFileSync(join(out, path), text)
}
console.log(`写好了：${out}（${Object.keys(files).length} 个文件）`)
