#!/usr/bin/env node

import { runLarkBugtablePoller } from '../lark-bugtable-poller.mjs'
import { useDirectGit } from '../lib/lark-direct-git.mjs'
import { larkLocalConfigPath } from '../lib/lark-paths.mjs'
import '../lib/lark-preload.mjs'

// 调 git 绕过 macOS 转发壳，本进程和子进程都生效（lib/lark-direct-git.mjs）
useDirectGit()

runLarkBugtablePoller({
  // 锚定 larkRuntimeDir 的绝对路径（runtime/lark-bot.local.json），与 launchd WorkingDirectory（acme-web）无关。
  configPath: larkLocalConfigPath,
}).catch((error) => {
  console.error(error)
  process.exit(1)
})
