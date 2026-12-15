/**
 * 书的封面图片。
 *
 * 软件不再自己生成封面：封面在番茄那边生成（番茄有自己的 AI 生成封面）。
 * 这里只做两件事：
 * - readCoverAsDataUrl：读出一本书的封面图片，给书库和发布中心显示
 * - importCover：把一张现成的图片（例如在番茄生成的封面）用作这本书的封面
 */
import fs from 'node:fs'
import path from 'node:path'
import { getDataDir } from '../db/database'
import { bookRepo } from '../db/repo'

/** 番茄封面规格：600×800 像素 */
export const COVER_WIDTH = 600
export const COVER_HEIGHT = 800
/** 番茄封面：JPG / PNG / JPEG，不超过 5MB */
export const COVER_MAX_BYTES = 5 * 1024 * 1024

/** 这本书的封面图片；没有封面或文件不在了时返回 null */
export function readCoverAsDataUrl(bookId: string): string | null {
  const book = bookRepo.get(bookId)
  if (!book?.coverPath) return null
  try {
    if (fs.existsSync(book.coverPath)) {
      const ext = path.extname(book.coverPath).toLowerCase()
      const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png'
      return `data:${mime};base64,${fs.readFileSync(book.coverPath).toString('base64')}`
    }
  } catch {
    /* ignore */
  }
  return null
}

/** 解析 PNG / JPG 文件的像素尺寸；读不出来时返回 null */
function imageSizeOfFile(file: string): { width: number; height: number } | null {
  try {
    const buf = fs.readFileSync(file)
    // PNG: 宽高在固定位置
    if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    }
    // JPG: 逐段找 SOF 帧
    if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) {
          offset++
          continue
        }
        const marker = buf[offset + 1]
        // SOF0 ~ SOF15，除开 DHT(C4)、JPG(C8)、DAC(CC)
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5) }
        }
        offset += 2 + buf.readUInt16BE(offset + 2)
      }
    }
  } catch {
    /* 读不了就当作尺寸未知 */
  }
  return null
}

/** 用一张现成的图片作封面。按番茄的规格检查：JPG / PNG / JPEG，不超过 5MB，竖版 3:4 */
export function importCover(bookId: string, sourcePath: string): { path: string; dataUrl: string; warning: string } {
  const book = bookRepo.get(bookId)
  if (!book) throw new Error('书籍不存在')
  const ext = path.extname(sourcePath).toLowerCase()
  if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
    throw new Error('封面只支持 JPG / PNG / JPEG 图片')
  }
  const stat = fs.statSync(sourcePath)
  if (stat.size > COVER_MAX_BYTES) throw new Error('封面不能超过 5MB')

  // 规格不对时不阻止使用，只提醒
  let warning = ''
  const size = imageSizeOfFile(sourcePath)
  if (!size) {
    warning = '没能读出这张图片的尺寸，请自己确认它是竖版 3:4（建议 600×800）'
  } else if (size.width < COVER_WIDTH || size.height < COVER_HEIGHT) {
    warning = `这张图片是 ${size.width}×${size.height}，比番茄建议的 600×800 小，可能不够清晰`
  } else if (Math.abs(size.width / size.height - 0.75) > 0.02) {
    warning = `这张图片是 ${size.width}×${size.height}，不是竖版 3:4 的比例，番茄可能驳回，建议裁成 3:4（例如 600×800）`
  }

  const dir = path.join(getDataDir(), 'covers')
  fs.mkdirSync(dir, { recursive: true })
  const dest = path.join(dir, `${bookId}-upload${ext}`)
  fs.copyFileSync(sourcePath, dest)
  bookRepo.update(bookId, { coverPath: dest })

  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png'
  return {
    path: dest,
    dataUrl: `data:${mime};base64,${fs.readFileSync(dest).toString('base64')}`,
    warning
  }
}
