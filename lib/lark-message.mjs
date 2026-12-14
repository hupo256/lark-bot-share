/**
 * Lark 消息归一化 + 信任判定（纯函数层，零副作用，可 `node --test` 直测）。
 *
 * 两种信封需统一：
 *   · lark-cli event consume（本项目采用）吐「拍平顶层」结构——message_id / chat_id /
 *     sender_id 均在顶层，content 是已内联 mention 名的纯文本，mentions[].id 是字符串。
 *   · 官方 webhook im.message.receive_v1 是「嵌套」结构——event.message.* + content 为
 *     JSON 字符串，sender.sender_id.open_id，mentions[].id 为 { open_id }。
 * 实测 lark-cli 形态样例见 docs_tdd 归档 prds/PR-01947/agent/lark-integration.md（只作历史参考）。
 */

export const parseLine = (line) => {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

// mention.id：官方是 { open_id }，lark-cli 拍平结构是字符串
const mentionOpenId = (mention) => (typeof mention?.id === 'string' ? mention.id : mention?.id?.open_id)

// 去掉正文开头 / 结尾的 @mention（lark-cli 把占位符 @_user_1 替换成了 mention.name；官方 webhook 里还是占位符，先换成 @名字）。
// 句中的 @ 留成「@名字」（11-05 b3 ep-1014-c631b0：「注册、登录 这两个功能现在分给 @Aven.t 做」剥成「分给 做」，分析判「负责人名字没带出来」、
// 模块负责人没改）；开头结尾那串是在叫人，剥掉（是不是 @ 了机器人 / 别人看 mentions，lark-conversation-bundle mentionNote 另注）。
const stripMentions = (text, mentions) => {
  let out = text || ''
  for (const mention of mentions) if (mention.key) out = out.split(mention.key).join(mention.name ? `@${mention.name}` : ' ')
  out = out.replace(/\s+/g, ' ').trim()
  const tags = mentions.filter((mention) => mention.name).map((mention) => `@${mention.name}`).sort((a, b) => b.length - a.length)
  for (let changed = true; changed;) {
    changed = false
    for (const tag of tags) {
      if (out.startsWith(tag)) [out, changed] = [out.slice(tag.length).trim(), true]
      if (out.endsWith(tag)) [out, changed] = [out.slice(0, -tag.length).trim(), true]
    }
  }
  return out
}

// 本地判实质内容、解析 ^ 锚定的指令（取消任务 / 继续任务 / 就这样回 / 状态：…）前先按 msg.mentions 剥掉「@名字」，
// 不然「@Aven.Bot 取消任务 x」全解析不出（livesite review C10）。只用于判定；任务正文 / 摘要仍保留 @名字。
export const stripMentionNames = (text, mentions = []) => {
  let out = String(text || '')
  for (const mention of mentions || []) if (mention?.name) out = out.split(`@${mention.name}`).join(' ')
  return out.replace(/[ \t]+/g, ' ').trim()
}
export const textForParse = (msg) => stripMentionNames(msg?.text, msg?.mentions)

// 附件里是否带「文档类」文件（PRD / 对接文档 / 接口说明）：上下文挑「更早的文档」用。
const DOC_FILE_RE = /\.(?:md|markdown|pdf|docx?|txt|json|ya?ml|xlsx?|csv)$/i
export const hasDocAttachment = (attachments = []) =>
  attachments.some((item) => item?.type === 'file' && DOC_FILE_RE.test(String(item.fileName || '')))

// create_time 三种形态：毫秒 / 秒数字串、ISO、lark-cli 列消息的 `2026-10-15 13:21`（本机时区）；统一成毫秒，解析不了返回 0。
// livesite 教训 #23：列消息形态走 Number() 成 NaN → createTimeMs 为空 → 「群里这条之前的消息」从没拉过。
export const toEpochMs = (value) => {
  if (value == null || value === '') return 0
  const asNumber = Number(value)
  if (Number.isFinite(asNumber)) return asNumber < 1e12 ? asNumber * 1000 : asNumber
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : 0
}

// lark-cli 拉取引用消息 / 合并转发时，图片有时不会保留 post 结构，而是降成
// `[Image: img_xxx]` 或 `![Image](img_xxx)` 占位文本。把 image_key 恢复成附件，
// 后续仍由带 messageId 的下载接口取真实二进制；仅接受 image_key 形态并去重。
export const extractInlineImageAttachments = (text) => {
  const input = String(text || '')
  const keys = []
  const patterns = [
    /\[Image:\s*(img_[\w-]+)\]/gi,
    /!\[Image\]\((img_[\w-]+)\)/gi,
  ]
  for (const pattern of patterns) {
    for (const match of input.matchAll(pattern)) keys.push(match[1])
  }
  return [...new Set(keys)].map((imageKey) => ({ type: 'image', imageKey }))
}

// 文件消息（lark-cli 拍平成 `<file key="file_v3_…" name="x.md"/>`，11-02 真机）：认成 file 附件，正文里换成「[文件：名字]」。
// 原来只认图片，「先发文档再 @bot」「回复一个文件 @bot」都拿不到文件本身。
const FILE_TAG_RE = /<file\s+key="(file_[^"]+)"(?:\s+name="([^"]*)")?\s*\/?>/gi
const unescapeXml = (value) => String(value || '').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
export const extractInlineFileAttachments = (text) => {
  const seen = new Set()
  const files = []
  for (const [, fileKey, name] of String(text || '').matchAll(FILE_TAG_RE)) {
    if (seen.has(fileKey)) continue
    seen.add(fileKey)
    files.push({ type: 'file', fileKey, fileName: unescapeXml(name) || null })
  }
  return files
}
const describeFileTags = (text) => String(text || '').replace(FILE_TAG_RE, (_, __, name) => `[文件：${unescapeXml(name) || '未命名'}]`)

export const parseTextAndAttachments = ({ messageType, rawContent, mentions }) => {
  // lark-cli 拍平：content 已是纯文本；官方 webhook：content 是 JSON 字符串
  const looksJson = typeof rawContent === 'string' && rawContent.trim().startsWith('{')
  if (typeof rawContent === 'string' && !looksJson) {
    return { text: stripMentions(describeFileTags(rawContent), mentions), attachments: [...extractInlineImageAttachments(rawContent), ...extractInlineFileAttachments(rawContent)] }
  }
  try {
    const content = typeof rawContent === 'string' ? JSON.parse(rawContent || '{}') : rawContent || {}
    if (messageType === 'post') {
      const blocks = Object.values(content).flatMap((locale) => locale?.content || [])
      const flat = blocks.flat()
      const text = flat
        .filter((el) => el.tag === 'text' || el.tag === 'a')
        .map((el) => el.text || el.href || '')
        .join(' ')
        .trim()
      const attachments = flat
        .filter((el) => el.tag === 'img')
        .map((el) => ({ type: 'image', imageKey: el.image_key, width: el.width, height: el.height }))
      return { text: stripMentions(text, mentions), attachments }
    }
    // 官方 webhook 的文件消息：content = { file_key, file_name }
    if (messageType === 'file' && content.file_key) {
      return { text: `[文件：${content.file_name || '未命名'}]`, attachments: [{ type: 'file', fileKey: content.file_key, fileName: content.file_name || null }] }
    }
    return {
      text: stripMentions(content.text || '', mentions),
      attachments: extractInlineImageAttachments(content.text || ''),
    }
  } catch {
    return { text: '', attachments: [] }
  }
}

// 把任意信封归一成 canonical message；非消息事件（无 message_id）返回 null
export const normalizeMessage = (raw) => {
  if (!raw || typeof raw !== 'object') return null
  const nested = raw.event || raw.data?.event
  const message = nested?.message ? nested.message : raw
  const messageId = message.message_id || raw.message_id
  if (!messageId) return null

  const mentions = (message.mentions || raw.mentions || []).map((mention) => ({
    id: mentionOpenId(mention),
    key: mention.key,
    name: mention.name,
  }))
  const messageType = message.message_type || raw.message_type
  const { text, attachments } = parseTextAndAttachments({
    messageType,
    rawContent: message.content ?? raw.content,
    mentions,
  })

  return {
    messageId,
    chatId: message.chat_id || raw.chat_id,
    chatType: message.chat_type || raw.chat_type,
    messageType,
    senderType: nested?.sender?.sender_type || raw.sender_type || raw.sender?.sender_type || 'unknown',
    senderOpenId: nested?.sender?.sender_id?.open_id || raw.sender_id || raw.sender?.sender_id?.open_id || 'unknown',
    mentions,
    text,
    attachments,
    // 回复/引用上下文：用户常在 QA 的原始 bug 消息下回复 + @bot，真正 bug 正文在被引用消息里。
    // replyTo 合并 reply_to 与 root_id 供「引用正文合并 / 是否有上下文」判断；replyToDirect 只取真正的
    // reply_to（明确回复某条消息）。续跑目标解析要区分二者：root_id 只是会话线程根、可能是任意旧消息，
    // 拿它直接 store.get 会误命中，故仅当它命中机器人回执索引时才作续跑锚点（见 lark-ingest 续跑解析）。
    replyTo: message.reply_to || raw.reply_to || message.root_id || raw.root_id,
    replyToDirect: message.reply_to || raw.reply_to || null,
    // 话题根（root_id）：话题里直接发言只带它、不带 reply_to；会话包据此分清「真引用了某条」和「只是在话题里说」（lark-conversation-bundle）。
    rootId: message.root_id || raw.root_id || null,
    // 话题(thread)稳定身份：同一话题内的多条消息共享它，用作「同话题任务归并」的对称键。
    // thread_id 是 Lark 话题的稳定 id，优先；root_id 兜底（老事件或非话题回复）。非话题的普通
    // @ 两者皆空 → null，同话题归并逻辑自然退回「按消息/回执卡精确匹配」的既有行为，零回归。
    threadRootId: message.thread_id || raw.thread_id || message.root_id || raw.root_id || null,
    // 真正的话题 id（只有话题里的消息才有）：回复它要 --reply-in-thread 才落在话题流里；普通回复（只有 root_id）不加，否则会另起话题。
    threadId: message.thread_id || raw.thread_id || null,
    // 消息时刻（毫秒）：拉「群里这条之前的消息」要以它为界；长连接与开盖补拉的 create_time 形态都认（toEpochMs）。
    createTimeMs: toEpochMs(message.create_time ?? raw.create_time) || null,
  }
}

// 消息触发类型：p2p / @bot 直接入队；@所有人 与只 @ 配置中负责人的消息先走 AI 意图分类。
// taskMentionOpenIds 必须显式配置，避免「任意 @ 某个人」扩大成自动改代码入口。
// 本条有没有 @ 机器人（回复 bot 消息的也可能没 @：在 bot 卡片下的话题里跟同事说话，分类器要知道这一点，11-04 livesite 回放）。
// 长连接事件里 @bot 的 mention id 是 open_id（botOpenId）；拉消息接口（+messages-mget / +chat-messages-list，
// 开盖补拉走这条）里是应用 id（cli_…，botAppId）。两种都认，否则补拉回来的 @bot 会被当成没叫它（2026-10-24 试跑）。
export const mentionsBot = ({ msg, config }) => {
  const botIds = [config?.botOpenId, config?.botAppId].filter(Boolean)
  return (msg?.mentions || []).some((mention) => botIds.includes(mention.id))
}

export const resolveMessageTrigger = ({ msg, config, isBotReceiptReply = false }) => {
  // 开通群全量消息后可能看到 bot 消息；机器人自己发出的含 @负责人卡片
  // 不得回流成新任务。未知 sender_type 仍按旧事件兼容，只拒绝明确的 bot。
  if (msg.senderType === 'bot') return null
  if (msg.chatType === 'p2p') return 'direct'
  // 回复已登记的 Bot 回执本身就是显式控制动作，不要求再次 @bot。只认 reply_to 精确命中，
  // 普通群回复与 thread/root 兜底仍维持 mention 门槛，避免扩大自动执行入口。
  if (msg.replyToDirect && isBotReceiptReply) return 'bot_reply'
  const mentions = msg.mentions || []
  if (mentionsBot({ msg, config })) return 'direct'
  const taskMentionOpenIds = Array.isArray(config.taskMentionOpenIds) ? config.taskMentionOpenIds : []
  // @所有人 不是「找机器人」：群里任何人喊一句全体通知即可直接入队改代码，是明显过宽的入口。
  // 降级走只读意图分类（与 @负责人 同档），仍能接住「@所有人 这个页面报错了」这类真实反馈。
  if (mentions.some((mention) => mention.key === '@_all')) return 'task_mention'
  if (mentions.some((mention) => taskMentionOpenIds.includes(mention.id))) return 'task_mention'
  // 旧配置兼容（未配 botOpenId）同样收紧到只读分类：无法判定「是否在叫机器人」时不该直接入队。
  if (!config.botOpenId && mentions.length > 0) return 'task_mention'
  return null
}

// 白名单校验（纯同步）。信任边界是**白名单群**：群里 QA / PM / 后台 @ 都要能触发，故群消息只按群放行、
// 不再按发送人过滤。硬规则：完全没配任何白名单（群 + 用户皆空）时 fail-closed 拒绝所有事件，
// 避免配置漏填导致任何人 @ 都能触发无监督改代码（曾经是 fail-open）。
// p2p 直发没有群作信任锚点，只放行显式配置的白名单用户（auto 与静态模式一致）。
// 动态成员制（allowedChatIds:'auto'）：白名单 = bot 当前所在的群。「群成员资格」本身即信任边界，
// 由调用方用 lark-cli 解析后把结果作 isMember 注入进来（保持本函数纯同步、可单测）。
export const isWhitelisted = ({ msg, config, isMember = false }) => {
  const users = config.allowedOpenIds || []
  const chats = config.allowedChatIds
  // p2p 无群锚点：任何模式都只放行显式白名单用户（users 为空即 fail-closed）
  if (msg.chatType === 'p2p') return users.includes(msg.senderOpenId)
  if (chats === 'auto') return isMember
  const list = Array.isArray(chats) ? chats : []
  if (!list.length && !users.length) return false // fail-closed：未配置 = 拒绝
  return list.includes(msg.chatId)
}

export const summarize = (text) => (text || '').split('\n').find((line) => line.trim())?.trim().slice(0, 80) || '群内任务'

// 命令类型：任务首行以「类型：…」（中/英前缀 + 冒号）开头时归一为规范命令类型。
// 首个命中规则胜出，都不命中则 null（普通 bug 修复正文）。Gateway 落 task.commandType，
// worker 据此对只读命令走轻量分流（跳过临时 worktree 准备与代码提交）。
const COMMAND_TYPE_RULES = [
  { type: 'status', re: /^\s*(?:状态|status)\s*[:：]/i },
  { type: 'docs', re: /^\s*(?:文档|docs)\s*[:：]/i },
  { type: 'fix', re: /^\s*(?:修复|fix)\s*[:：]/i },
  { type: 'test', re: /^\s*(?:自测|test)\s*[:：]/i },
  { type: 'api', re: /^\s*(?:api)\s*[:：]/i },
  { type: 'qa', re: /^\s*(?:qa)\s*[:：]/i },
  // 运维指令（aven 11-01，lib/lark-ops-task.mjs）：只在负责人私信里成立，别处由 resolveOpsCommandType 降级
  { type: 'ops', re: /^\s*(?:运维|ops)\s*[:：]/i },
]

// 只读命令：不改代码，worker 跳过临时 worktree 准备与代码提交闸，无本地 worktree 时就地在主仓只读回答。
export const READ_ONLY_COMMAND_TYPES = new Set(['status'])

export const parseCommandType = (text) => {
  const firstLine = String(text || '').split('\n').find((line) => line.trim()) || ''
  return COMMAND_TYPE_RULES.find(({ re }) => re.test(firstLine))?.type || null
}

// 自然语言只读查询兜底：显式「状态：」仍优先。误判代价不对称——把一条真 bug 判成 status 会让它
// 走只读沙箱、零改动 done、还把 bug 表记录写成完成态而无人再看见，故这里三重收紧：
//   1. 主题必须是**项目级**问法（项目/需求/任务…的状态·进度·阶段，或「做到哪」「下一步」），
//      单独出现「状态」二字不算（「状态字段不显示」是缺陷描述，不是查询）；
//   2. 必须带问句/查询信号；
//   3. 出现任一缺陷信号或写操作动词即否决（一票veto）。
// 仍有歧义一律返回 null，继续走普通变更任务。
const STATUS_QUERY_TOPIC_RE = /(?:(?:项目|需求|任务|迭代|排期|工单|这边|目前|现在|整体)[^。；\n]{0,8}(?:状态|进度|阶段|情况)|(?:做|进行|完成)到哪|还剩什么|下一步|project\s*status|progress|next\s*step)/i
const STATUS_QUERY_CUE_RE = /(?:[?？]|是什么|怎么样|如何|怎样|到哪|了吗|了没|是否|查询|查看|看看|告诉我|汇总|汇报|报告|说一下|说说|说下|讲一下|讲讲|介绍|what|how|where|show|tell|report)/i
const WRITE_INTENT_RE = /(?:修复|修改|调整|新增|增加|删除|更新|实现|改成|优化|处理|补充|fix|change|update|implement|remove|add)/i
// 信息查询（要测试/预览/环境的访问 URL、链接、地址）：这不是需求也不是缺陷，而是只读信息查询——
// 能从项目文档/配置/Git 推导就答，答不出就说明缺什么，绝不改代码、绝不因零改动判失败（PR-02172 “web的测试链接给我”被误判成新需求、又判 failed）。
// 名词词族（环境 + 链接/地址/url）与请求/问句信号均命中才算，且仍受写操作/缺陷信号一票否决（“把 url 改成 x”“测试链接报错”不当信息查询）。
const ENV_URL_NOUN_RE = /(?:测试|预览|体验|演示|访问|部署|上线|线上|开发|dev|test|pre|prod|staging|uat|beta)\s*(?:环境)?[的\s]*(?:链接|地址|url|网址|入口)|环境[的\s]*(?:链接|地址|url|网址|入口)|访问(?:方式|入口|地址|链接)|(?:怎么|怎样|如何|在哪(?:里)?)\s*访问/i
const GIVE_OR_ASK_RE = /给我|发我|发个|来(?:个|一条|一个)|提供|分享|是(?:什么|多少|怎样|啥|哪)|多少|怎样|怎么|如何|在哪|哪(?:个|里)|[?？]|吗|呢|一下/i
// 仓库事实查询（分支还在吗 / 是哪个分支 / 合并了没 / 上线了吗）：答案就在 Git 里，同样是只读——
// 此前「当前这个项目所在的分支还在吗」主题词不命中，落成新需求被放行闸拦下（2026-10-11 真机）。
// 只认「对象 + 存在/身份问法」或「动作 + 了吗/了没」的完成态问法；「合并到 dev」「新建分支」这类指令式说法
// 由 REPO_WRITE_RE 否决，写操作 / 缺陷信号的一票否决照旧在前面生效。
const REPO_FACT_RE = /(?:分支|branch|worktree|工作区)[^。；\n]{0,12}(?:还在|在不在|存在|有没有|还有|是哪|叫什么|在哪|是什么)|(?:合并|合入|上线|发布|部署|提交|推送)了(?:吗|没|么)|(?:有没有|是否)(?:合并|合入|上线|发布|部署|提交|推送)/i
const REPO_WRITE_RE = /(?:合并到|合入到|切到|切换到|部署到|发布到|推到|push|新建|创建|拉(?:一?个)?分支|删掉|删了|回滚|revert|rebase|cherry-?pick|重命名)/i
// 缺陷信号：出现即说明这是在报问题，绝不能当只读查询处理（此前「项目状态一直转圈」会被误判成 status）。
const DEFECT_SIGNAL_RE = /(?:不显示|没显示|没有显示|不见了|没反应|无反应|点不动|报错|错误|异常|失败|空白|空的|还是空|白屏|转圈|加载不出|出不来|不对|不一致|不正确|丢失|错位|重复|卡住|不生效|闪退|崩|超时|为空|样式|文案|接口|字段|null|undefined|error|crash|bug)/i

// 命令类型 + 来源。source：'explicit' = 首行显式前缀（权威口径，可据此改写外部系统状态）；
// 'inferred' = 自然语言兜底（可能误判，调用方必须降级处理，不得据此写回 bug 表完成态）。
export const classifyCommandType = (text) => {
  const explicit = parseCommandType(text)
  if (explicit) return { type: explicit, source: 'explicit' }
  const input = String(text || '').trim()
  if (!input || WRITE_INTENT_RE.test(input) || DEFECT_SIGNAL_RE.test(input)) return { type: null, source: null }
  const isStatusQuery = STATUS_QUERY_TOPIC_RE.test(input) && STATUS_QUERY_CUE_RE.test(input)
  // 信息查询（要测试/预览/环境 URL、访问方式）也是只读——归入 status 走只读路径：不新建 worktree、
  // 不改代码、不因零 diff 判失败；能从文档/配置推导就答，否则说明缺什么。
  const isInfoQuery = ENV_URL_NOUN_RE.test(input) && GIVE_OR_ASK_RE.test(input)
  const isRepoFactQuery = REPO_FACT_RE.test(input) && !REPO_WRITE_RE.test(input)
  return isStatusQuery || isInfoQuery || isRepoFactQuery
    ? { type: 'status', source: 'inferred' }
    : { type: null, source: null }
}

// 任务级 SSOT：worker / 卡片 / 回写等所有分流点只走这一个入口，避免各处重复
// `task.commandType || classifyCommandType(task.text).type`（曾有 7 处，口径一漂移就分流不一致）。
// 旧任务无 commandTypeSource 时按正文回推来源，无需数据迁移。
export const resolveCommandType = (task) => {
  const persisted = task?.commandType || null
  if (!persisted) return classifyCommandType(task?.text)
  return {
    type: persisted,
    source: task?.commandTypeSource
      || (parseCommandType(task?.text) === persisted ? 'explicit' : 'inferred'),
  }
}

// 本条原话（【本条 @】/【xx 私聊指示】那行，没有就首行），不含被引用的卡片（livesite 教训 #58）——bot 自己的回复里常写「请测试同学在 pre 看一眼」，
// 按全文取会把别人的话当成本条的。
const OWN_LINE_RE = /【(?:本条 @|[^】]{0,12}私聊指示)】([^\n]*)/
export const ownMessageText = (text) => {
  const value = String(text || '')
  return (value.match(OWN_LINE_RE)?.[1] || value.split('\n').find((line) => line.trim()) || '').trim()
}
// 本条原话的显式命令前缀（「api：」「修复：」…）：开头的 @Aven.Bot 不算原话。任务契约与任务性质共用（livesite #78）。
export const ownCommandPrefix = (text) => parseCommandType(ownMessageText(text).replace(/^(?:@\S+\s*)+/, ''))

// 本仓任务 id 的形状（11-03 静态 review R5）：Lark 消息 id `om_…`（群 / 私信任务、指示任务、运维任务）、bug 表记录 id `rec…`、
// 日报 `daily-YYYYMMDD-aN`、自修 `sf-YYYYMMDD-…`。控制 / 续跑指令只认这些形状当 taskId——原先「指令词 + 任意 ≥4 位 ASCII 单词」
// 就算，「关闭 Google 登录入口」「继续 debug 一下」被当成指令、回「没找到任务 Google」，需求丢了。
// 会话登记的在等单 `sw-om_…`、部署复测 `retest-…`、发版修复 `wave-fix-…`、分身旁观 `twin-…` 也是任务库里的 id，bot 会叫他回「取消任务 <id>」（aven 12-01：
//「取消任务 sw-om_…」不认，落去分类、赶上 claude 没登录直接 intake_failed）。
const TASK_ID_SHAPE_RE = /^(?:om_[a-z0-9_-]+|rec[a-z0-9_]{6,}|(?:daily|sf|sw|retest|wave|twin)-[a-z0-9_-]+)$/i
export const isTaskIdShape = (value) => TASK_ID_SHAPE_RE.test(String(value || ''))
const DIRECTIVE_TARGET_RE = /^(\S+)(?:\s+([\s\S]*))?$/

// 口令两端的引号 / 书名号不算内容：人直接复制提醒里的「取消任务 <id>」就会把 」 一起贴上（aven 12-05：
// 「取消任务 sw-om_…」带了个」，isTaskIdShape 不认 → 落进分类器，赶上 claude 配额没了直接 intake_failed）。
const QUOTE_EDGE_LEFT_RE = /^[\s「『"“'‘《【（([<]+/
const QUOTE_EDGE_RIGHT_RE = /[\s」』"”’'》】）)\]>。，、；：！？]+$/
const unquoteDirective = (value) => String(value || '').trim().replace(QUOTE_EDGE_LEFT_RE, '').replace(QUOTE_EDGE_RIGHT_RE, '')

// 待确认任务除了“回复回执卡”外，还支持显式兜底：@应用 继续任务 <taskId> <补充内容>。
// 返回 null 表示普通新任务，防止正文中随口提到「继续」就误续跑旧任务；id 不是本仓形状的也 null（整句按普通消息走分类）。
export const parseResumeDirective = (text) => {
  const rest = unquoteDirective(text).match(/^(?:继续|续跑|resume)\s*(?:任务)?\s*[:：#]?\s*([\s\S]*)$/i)?.[1]
  const match = rest?.match(DIRECTIVE_TARGET_RE)
  const taskId = match && unquoteDirective(match[1])
  return taskId && isTaskIdShape(taskId) ? { taskId, supplementText: (match[2] || '').trim() } : null
}

// 自然语言里的结单 / 暂停 / 重开 / 问进度不在这里用词表认（11-19 前这里有一族结单规则：原因词、否决词、转折、疑似结单、问句、
// 重试、宾语判定、残余请求…认一种说法补一条）：带了人话的消息一律交分类器结合上下文读（解读字段 control，lib/lark-routes-intake 落地）。
// 这里只留带任务 id 的固定口令。

// —— L3 显式控制指令：@应用 结单 / 取消任务 / 重开任务 <taskId> [残余说明] ——
// 与 parseResumeDirective 对称：带**显式 taskId**，不依赖回复锚定，人可主动结单或纠正误结单。
// 首个命中规则决定 action 与默认 closureReason；重开规则排在最前，避免「重新…」被取消/关闭抢词。
// 未带合法 taskId 一律返回 null，交由自然语言 + 回复锚定路径处理（防「取消」二字随口出现就误结单）。
const CONTROL_DIRECTIVE_RULES = [
  { action: 'reopen', re: /^(?:重开任务|重新打开(?:任务)?|重新开启(?:任务)?|重启任务|恢复任务|重开|reopen)/i },
  { action: 'close', closureReason: 'cancelled', re: /^(?:取消任务|撤销任务|作废任务|取消|撤销|作废|cancel)/i },
  { action: 'close', closureReason: 'completed_elsewhere', re: /^(?:结单|完结任务|关闭任务|结束任务|关闭|close)/i },
]
export const parseControlDirective = (text) => {
  const input = unquoteDirective(text)
  const rule = CONTROL_DIRECTIVE_RULES.find(({ re }) => re.test(input))
  if (!rule) return null
  const rest = input.replace(rule.re, '').replace(/^\s*(?:任务)?\s*[:：#]?\s*/, '')
  const match = rest.match(DIRECTIVE_TARGET_RE)
  const taskId = match && unquoteDirective(match[1])
  if (!taskId || !isTaskIdShape(taskId)) return null // 「关闭 Google 登录入口」不是指令（R5）
  return {
    action: rule.action,
    taskId,
    closureReason: rule.closureReason || null,
    supplementText: (match[2] || '').trim(),
  }
}

export const isReadOnlyCommand = (commandType) => READ_ONLY_COMMAND_TYPES.has(commandType)

// 任务是否走只读分流（唯一判据，含来源回推）。
// 任务契约（lib/lark-task-contract.mjs，分类回写时算一次）在就以它为准：代答 / 只记一笔不改代码；没契约的老任务照旧按命令类型。
export const isReadOnlyTask = (task) =>
  (task?.contract && typeof task.contract.readOnly === 'boolean') ? task.contract.readOnly : isReadOnlyCommand(resolveCommandType(task).type)

// 项目群与 bug 表里的产品 / QA 测试反馈本身就是变更依据；其它来源不扩权。
// 注意：本集合只回答「来源是否有资格进快车道」，**不回答「这条消息是 bug 还是新需求」**——
// 后者由 lark-work-policy.mjs 的 resolveWorkKind 判定（曾经两件事挤在一个布尔里，
// 导致群里一句「加个导出功能」与「导出点了没反应」走完全相同的路径）。
export const FAST_LANE_SOURCES = new Set(['lark', 'lark-bugtable'])
export const isFastLaneSource = (task) => FAST_LANE_SOURCES.has(task?.source)
