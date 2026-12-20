/**
 * 书的封面图片。
 *
 * 支持 AI 生成候选图、采用候选图、导入现成图片，并供书库和发布中心读取。
 */
import fs from 'node:fs'
import path from 'node:path'
import { getDataDir } from '../db/database'
import { bookRepo } from '../db/repo'
import { loadSettings } from '../settings'
import { normalizeBaseUrl } from '../llm/client'

/** 番茄封面规格：600×800 像素 */
export const COVER_WIDTH = 600
export const COVER_HEIGHT = 800
/** 番茄封面：JPG / PNG / JPEG，不超过 5MB */
export const COVER_MAX_BYTES = 5 * 1024 * 1024

interface GeneratedCandidate {
  token: string
  bytes: Buffer
  ext: '.png' | '.jpg' | '.webp'
  mime: string
}

/** 绘图服务返回的原始画面 */
interface GeneratedImage {
  bytes: Buffer
  mime: string
}

/** 生成图仅在内存中作为候选，用户点击采用后才会替换作品封面。 */
const generatedCandidates = new Map<string, GeneratedCandidate>()
let candidateSeq = 0

function extraHeaders(raw: string): Record<string, string> {
  try {
    const value = JSON.parse(raw || '{}') as Record<string, unknown>
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item)]))
  } catch {
    return {}
  }
}

function imageFormat(bytes: Buffer): Pick<GeneratedCandidate, 'ext' | 'mime'> | null {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes.toString('ascii', 1, 4) === 'PNG') return { ext: '.png', mime: 'image/png' }
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return { ext: '.jpg', mime: 'image/jpeg' }
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return { ext: '.webp', mime: 'image/webp' }
  return null
}

/**
 * 在网页里把封面画出来的一段程序：画面铺满（居中裁切），底部压一层渐变，上面排书名和笔名。
 * 按两倍大小绘制，再缩小到 600×800，文字边缘更平滑。最后交出一张 JPEG 的数据地址。
 *
 * 写成一段文字，是因为它要原样交给一个看不见的窗口去执行。里面不要用反引号和 ${…}
 */
const COVER_PAINTER = String.raw`async function (input) {
  var W = 1200, H = 1600
  var font = '"Microsoft YaHei","Noto Sans CJK SC","PingFang SC",sans-serif'
  var img = new Image()
  img.src = 'data:' + input.mime + ';base64,' + input.bytes
  try { await img.decode() } catch (err) { throw new Error('bad image') }
  if (!img.naturalWidth || !img.naturalHeight) throw new Error('bad image')
  if (document.fonts && document.fonts.ready) await document.fonts.ready
  var canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  var ctx = canvas.getContext('2d')
  var scale = Math.max(W / img.naturalWidth, H / img.naturalHeight)
  var drawnWidth = img.naturalWidth * scale
  var drawnHeight = img.naturalHeight * scale
  ctx.drawImage(img, (W - drawnWidth) / 2, (H - drawnHeight) / 2, drawnWidth, drawnHeight)
  var shade = ctx.createLinearGradient(0, H - 640, 0, H)
  shade.addColorStop(0, 'rgba(9,9,11,0)')
  shade.addColorStop(1, 'rgba(9,9,11,0.86)')
  ctx.fillStyle = shade
  ctx.fillRect(0, H - 640, W, 640)
  var lines = input.lines
  var size = lines.length === 1 ? 100 : lines.length === 2 ? 84 : lines.length === 3 ? 68 : 56
  var lineHeight = Math.round(size * 1.2)
  var baseline = H - 176
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'
  ctx.lineJoin = 'round'
  ctx.font = '700 ' + size + 'px ' + font
  for (var i = lines.length - 1; i >= 0; i--) {
    ctx.strokeStyle = 'rgba(23,19,26,0.68)'
    ctx.lineWidth = 6
    ctx.strokeText(lines[i], 84, baseline)
    ctx.fillStyle = '#fff'
    ctx.fillText(lines[i], 84, baseline)
    baseline -= lineHeight
  }
  ctx.font = '500 42px ' + font
  var author = '作者：' + input.penName
  ctx.strokeStyle = 'rgba(23,19,26,0.7)'
  ctx.lineWidth = 4
  ctx.strokeText(author, 88, H - 72)
  ctx.fillStyle = '#fff'
  ctx.fillText(author, 88, H - 72)
  var output = document.createElement('canvas')
  output.width = 600
  output.height = 800
  var out = output.getContext('2d')
  out.imageSmoothingEnabled = true
  out.imageSmoothingQuality = 'high'
  out.drawImage(canvas, 0, 0, 600, 800)
  return output.toDataURL('image/jpeg', 0.92)
}`

/**
 * 把书名和笔名排到画面上，返回 600×800 的 JPEG。
 *
 * 绘图模型常把中文写错，所以文字不让模型画，由软件自己排。Electron 自带的图片工具只认 PNG 和 JPEG，
 * 画不了文字，也读不了带文字的矢量图（实测读出来是空图片）。所以这里开一个看不见的小窗口，
 * 让它用网页画布把整张封面画出来。画布不受屏幕大小限制（窗口本身会被屏幕高度卡住，截图会缺掉下半张，实测如此）
 */
async function renderCover(image: GeneratedImage, title: string, penName: string): Promise<Buffer> {
  const { BrowserWindow } = await import('electron')
  const win = new BrowserWindow({ width: 320, height: 240, show: false, webPreferences: { sandbox: true } })
  try {
    await win.loadURL('data:text/html,<body></body>')
    const input = JSON.stringify({ mime: image.mime, bytes: image.bytes.toString('base64'), lines: titleLines(title), penName })
    let dataUrl: unknown
    try {
      dataUrl = await win.webContents.executeJavaScript(`(${COVER_PAINTER})(${input})`, true)
    } catch {
      throw new Error('无法读取绘图服务返回的图片')
    }
    const prefix = 'data:image/jpeg;base64,'
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith(prefix)) throw new Error('封面文字排版失败，请重新生成')
    const output = Buffer.from(dataUrl.slice(prefix.length), 'base64')
    if (output.length > COVER_MAX_BYTES) throw new Error('生成的封面压缩后仍超过 5MB，请重新生成')
    return output
  } finally {
    win.destroy()
  }
}

function titleLines(title: string): string[] {
  const chars = Array.from(title.trim())
  const lineSize = chars.length > 28 ? 12 : chars.length > 16 ? 10 : 8
  const lines: string[] = []
  for (let i = 0; i < chars.length; i += lineSize) lines.push(chars.slice(i, i + lineSize).join(''))
  return lines.length ? lines : ['未命名作品']
}

function createImagePrompt(book: NonNullable<ReturnType<typeof bookRepo.get>>, brief: string): string {
  const concept = book.concept
  const context = [
    `书名：${book.title}`,
    `题材：${book.genre || '小说'}`,
    book.synopsis ? `故事简介：${book.synopsis.slice(0, 1600)}` : '',
    concept?.protagonist ? `主角：${concept.protagonist}` : '',
    concept?.sellingPoints?.length ? `故事看点：${concept.sellingPoints.join('、')}` : '',
    brief.trim() ? `作者补充要求：${brief.trim().slice(0, 1800)}` : ''
  ].filter(Boolean).join('\n')
  return `为网络小说创作一张原创、高品质的竖版封面插画底图，供后期排版书名与作者笔名。最终画布为 600×800 像素、3:4 比例。主体、人物面部和关键情节元素放在中央安全区域，底部约三分之一保持简洁、低细节并留出文字空间。根据题材与故事内容设计画面，视觉焦点突出，色彩与光影有层次，适合手机书库缩略图。画面不要出现任何文字、字母、数字、签名、水印、二维码、平台标志或品牌 Logo。只画原创内容，不要临摹现有作品或角色，不要仿制在世艺术家的独特风格，不要包含可识别的版权角色。\n\n作品信息：\n${context}`
}

/** 调用当前供应商配置的绘图模型，生成一张尚未应用到作品的候选封面。 */
export async function generateAiCover(bookId: string, brief = ''): Promise<{ token: string; dataUrl: string; model: string }> {
  const book = bookRepo.get(bookId)
  if (!book) throw new Error('书籍不存在')
  const appSettings = loadSettings()
  const settings = appSettings.model
  const penName = String(appSettings.fanqie?.penName || '').trim()
  const model = settings.models?.image?.trim() || ''
  if (!settings.baseUrl || !settings.apiKey) throw new Error('请先在设置中配置并启用 AI 供应商')
  if (!model) throw new Error('请先在设置的模型分工中填写绘图模型')
  if (!penName) throw new Error('请先到设置 → 番茄后台填写作者笔名，封面需要同时显示书名与笔名')
  if (settings.apiFormat === 'anthropic') throw new Error('当前启用的是 Anthropic 接口，封面生成需要 OpenAI 兼容图片接口')

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 180_000)
  try {
    const response = await fetch(`${normalizeBaseUrl(settings.baseUrl)}/images/generations`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey}`,
        ...extraHeaders(settings.extraHeaders)
      },
      body: JSON.stringify({
        model,
        prompt: createImagePrompt(book, brief),
        n: 1,
        size: '1024x1536',
        quality: 'high',
        output_format: 'png'
      })
    })
    const raw = await response.text()
    if (!response.ok) {
      let detail = raw
      try {
        const parsed = JSON.parse(raw) as { error?: { message?: string } }
        detail = parsed.error?.message || raw
      } catch {
        /* 保留服务端原始错误文本 */
      }
      throw new Error(`封面生成失败 HTTP ${response.status}：${detail.replace(/\s+/g, ' ').slice(0, 360)}`)
    }

    let payload: { data?: { b64_json?: string }[] }
    try {
      payload = JSON.parse(raw) as typeof payload
    } catch {
      throw new Error('绘图服务返回的内容无法解析')
    }
    const encoded = payload.data?.[0]?.b64_json
    if (!encoded) throw new Error('绘图服务没有返回图片数据，请确认所选模型支持图片生成')
    const bytes = Buffer.from(encoded, 'base64')
    const format = imageFormat(bytes)
    if (!format) throw new Error('绘图服务返回的文件不是受支持的图片格式')
    if (bytes.length > 20 * 1024 * 1024) throw new Error('生成的图片超过 20MB，无法载入预览')
    const finishedCover = await renderCover({ bytes, mime: format.mime }, book.title, penName)

    candidateSeq++
    const token = `${Date.now().toString(36)}-${candidateSeq.toString(36)}`
    generatedCandidates.set(bookId, { token, bytes: finishedCover, ext: '.jpg', mime: 'image/jpeg' })
    return { token, dataUrl: `data:image/jpeg;base64,${finishedCover.toString('base64')}`, model }
  } catch (err) {
    if (controller.signal.aborted) throw new Error('封面生成请求超时（180 秒），请稍后重试')
    throw err
  } finally {
    clearTimeout(timeout)
  }
}

/** 将已预览的 AI 生成候选设为作品封面。 */
export function adoptGeneratedCover(bookId: string, token: string): { path: string; dataUrl: string } {
  if (!bookRepo.get(bookId)) throw new Error('书籍不存在')
  const candidate = generatedCandidates.get(bookId)
  if (!candidate || candidate.token !== token) throw new Error('这张候选封面已失效，请重新生成')
  const dir = path.join(getDataDir(), 'covers')
  fs.mkdirSync(dir, { recursive: true })
  const dest = path.join(dir, `${bookId}-ai${candidate.ext}`)
  fs.writeFileSync(dest, candidate.bytes)
  bookRepo.update(bookId, { coverPath: dest })
  generatedCandidates.delete(bookId)
  return { path: dest, dataUrl: `data:${candidate.mime};base64,${candidate.bytes.toString('base64')}` }
}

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
  if (!['.png', '.jpg', '.jpeg'].includes(ext)) {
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
