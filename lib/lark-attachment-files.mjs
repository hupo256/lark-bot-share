/**
 * 附件落盘的小工具（从 lib/lark-cli.mjs 拆出，体量预算）：下载键 → 本地文件名、下过的直接复用、进程内直调下载、图片按文件头改扩展名。
 * 不 import lark-cli（lark-cli 用它们），避免循环。
 */

import { closeSync, openSync, readSync, renameSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'

// 附件 → 下载键与本地文件名。下载键 / 文件名会拼进本地文件名，sanitize 掉路径分隔符等，避免越目录写入。
export const attachmentTarget = (a, index) => {
  const isFile = a.type === 'file'
  const key = isFile ? a.fileKey : a.imageKey
  const safeKey = String(key || 'img').replace(/[^\w.-]/g, '_').slice(0, 80)
  const safeName = String(a.fileName || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').slice(0, 120)
  return { isFile, key, fileName: isFile ? `${index + 1}-${safeName || safeKey}` : `${index + 1}-${safeKey}.img` }
}
// 已经下好的：文件按原名、图片按 .img 或改过扩展名的那几种找，有内容才算。
const IMAGE_EXTS = ['img', 'png', 'jpg', 'gif', 'webp']
export const reuseDownloaded = ({ outDir, a, index }) => {
  const { isFile, key, fileName } = attachmentTarget(a, index)
  if (!key) return null
  const candidates = isFile ? [join(outDir, fileName)] : IMAGE_EXTS.map((ext) => join(outDir, fileName.replace(/\.img$/, `.${ext}`)))
  const hit = candidates.find((path) => {
    try {
      return statSync(path).size > 0
    } catch {
      return false
    }
  })
  return hit ? { ...a, localPath: hit } : null
}
export const touchDir = (dir) => {
  try {
    utimesSync(dir, new Date(), new Date())
  } catch {
    // 刷不了时间不影响用
  }
}
// 直调下一个：成功返回带 localPath 的附件，失败 / 缺键返回 null（交给 lark-cli 那条路）。
export const directDownload = async ({ api, messageId, a, index, outDir }) => {
  const { isFile, key, fileName } = attachmentTarget(a, index)
  if (!key) return null
  const outPath = join(outDir, fileName)
  const result = await api.downloadResource({ messageId, key, type: isFile ? 'file' : 'image', outPath })
  return result.ok ? { ...a, localPath: isFile ? outPath : renameByImageMagic(outPath) } : null
}

// 图片按文件头改成真实扩展名：Claude 的 Read 按扩展名判类型，`.img` 会被当文本读成乱码（livesite 教训 #27：
// 分类器称「截图内容也读不出来」）。认不出的保持原名。纯函数部分可直测。
export const imageExtFromBytes = (bytes) => {
  if (!bytes || bytes.length < 12) return null
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg'
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png'
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'gif'
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'webp'
  return null
}
export const renameByImageMagic = (path) => {
  try {
    const fd = openSync(path, 'r')
    const head = Buffer.alloc(12)
    try {
      readSync(fd, head, 0, 12, 0)
    } finally {
      closeSync(fd)
    }
    const ext = imageExtFromBytes(head)
    if (!ext || path.endsWith(`.${ext}`)) return path
    const renamed = `${path.replace(/\.[A-Za-z0-9]+$/, '')}.${ext}`
    renameSync(path, renamed)
    return renamed
  } catch {
    return path
  }
}
