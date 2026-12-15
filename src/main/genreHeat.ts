/**
 * 题材热度：读番茄小说公开排行榜，看每种题材现在有多少人在读。
 *
 * 番茄的排行榜按题材分（男频 19 类、女频 19 类），每本书都标着"在读"人数。一种题材有多火，
 * 用它榜单前几本书的在读人数加起来比，是从番茄自己的数据算出来的，不是估计。
 * 排行榜页面要靠浏览器脚本才显示内容，所以用软件内置的浏览器窗口逐个打开来读。
 */
import { BrowserWindow } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { GenreHeat, GenreHeatReport } from '@shared/types'
import { getDataDir } from './dataLocation'

/** 一个题材在番茄排行榜上的分类 */
export interface RankCategory {
  /** 番茄排行榜的分类编号 */
  id: number
  /** 番茄上的分类名 */
  name: string
  /** 对应软件里新建书时可以选的题材（选中这个分类时填进去） */
  genre: string
}

/** 男频阅读榜的各个分类。编号来自番茄排行榜页面 */
export const MALE_CATEGORIES: RankCategory[] = [
  { id: 261, name: '都市日常', genre: '都市' },
  { id: 262, name: '都市脑洞', genre: '脑洞' },
  { id: 8, name: '科幻末世', genre: '科幻' },
  { id: 539, name: '悬疑脑洞', genre: '脑洞' },
  { id: 751, name: '悬疑灵异', genre: '悬疑' },
  { id: 273, name: '历史古代', genre: '历史' },
  { id: 272, name: '历史脑洞', genre: '脑洞' },
  { id: 258, name: '传统玄幻', genre: '玄幻' },
  { id: 257, name: '玄幻脑洞', genre: '玄幻' },
  { id: 1140, name: '东方仙侠', genre: '仙侠' },
  { id: 1141, name: '西方奇幻', genre: '奇幻' },
  { id: 124, name: '都市修真', genre: '玄幻' },
  { id: 1014, name: '都市高武', genre: '玄幻' },
  { id: 27, name: '战神赘婿', genre: '都市' },
  { id: 263, name: '都市种田', genre: '都市' },
  { id: 746, name: '游戏体育', genre: '游戏' },
  { id: 504, name: '抗战谍战', genre: '历史' },
  { id: 718, name: '动漫衍生', genre: '脑洞' },
  { id: 1016, name: '男频衍生', genre: '脑洞' }
]

/** 女频阅读榜的各个分类 */
export const FEMALE_CATEGORIES: RankCategory[] = [
  { id: 1139, name: '古风世情', genre: '古代言情' },
  { id: 248, name: '玄幻言情', genre: '古代言情' },
  { id: 267, name: '现言脑洞', genre: '现代言情' },
  { id: 23, name: '种田', genre: '古代言情' },
  { id: 79, name: '年代', genre: '现代言情' },
  { id: 246, name: '宫斗宅斗', genre: '古代言情' },
  { id: 253, name: '古言脑洞', genre: '古代言情' },
  { id: 24, name: '快穿', genre: '脑洞' },
  { id: 749, name: '青春甜宠', genre: '现代言情' },
  { id: 745, name: '星光璀璨', genre: '现代言情' },
  { id: 747, name: '女频悬疑', genre: '悬疑' },
  { id: 750, name: '职场婚恋', genre: '现代言情' },
  { id: 748, name: '豪门总裁', genre: '现代言情' },
  { id: 1017, name: '民国言情', genre: '现代言情' },
  { id: 539, name: '悬疑脑洞', genre: '脑洞' },
  { id: 1015, name: '女频衍生', genre: '脑洞' }
]

const CACHE_FILE = 'genre-heat.json'
/** 榜单一天更新一次，读过的结果一天内直接用 */
const CACHE_AGE = 20 * 60 * 60 * 1000
/** 每个榜单算进热度的书的本数 */
const TOP = 10
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** "145.3万" -> 145.3；"9800" -> 0.98（万人） */
export function parseReaders(text: string): number {
  const m = String(text || '').replace(/\s/g, '').match(/([\d.]+)\s*(亿|万)?/)
  if (!m) return 0
  const n = Number(m[1]) || 0
  if (m[2] === '亿') return n * 10000
  if (m[2] === '万') return n
  return n / 10000
}

/** 在页面里找出榜单上的书：书名、作者、在读人数 */
const READ_RANK_JS = `JSON.stringify((() => {
  const items = Array.from(document.querySelectorAll('.rank-book-item'))
  const books = items.map((item) => {
    const text = (item.querySelector('.book-item-text') || item).innerText.split('\\n').map((s) => s.trim()).filter(Boolean)
    return { title: text[0] || '', author: text[1] || '', readers: (item.querySelector('.book-item-count') || {}).innerText || '' }
  }).filter((b) => b.title)
  const until = (document.body.innerText.match(/统计时间截止至[^\\n]+/) || [''])[0]
  return { books: books, until: until }
})())`

let reading: Promise<GenreHeatReport> | null = null

function cacheFile(): string {
  return path.join(getDataDir(), CACHE_FILE)
}

/** 以前读过的结果；太旧的不要 */
export function loadCachedHeat(): GenreHeatReport | null {
  try {
    const data = JSON.parse(fs.readFileSync(cacheFile(), 'utf8')) as GenreHeatReport
    if (!data || !Array.isArray(data.male) || !Array.isArray(data.female)) return null
    if (Date.now() - data.at > CACHE_AGE) return null
    return data
  } catch {
    return null
  }
}

/** 读一个分类的榜单 */
async function readCategory(gender: 'male' | 'female', category: RankCategory, win: BrowserWindow): Promise<GenreHeat> {
  const url = `https://fanqienovel.com/rank/${gender === 'male' ? 1 : 0}_2_${category.id}`
  const heat: GenreHeat = { gender, id: category.id, name: category.name, genre: category.genre, heat: 0, books: [] }
  try {
    await win.loadURL(url)
    // 榜单内容是页面脚本加载出来的，加载完再等一会儿才有
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 500))
      const ready = await win.webContents
        .executeJavaScript(`document.querySelectorAll('.rank-book-item').length`, true)
        .catch(() => 0)
      if (ready > 0) break
    }
    const raw = await win.webContents.executeJavaScript(READ_RANK_JS, true)
    const data = JSON.parse(raw) as { books: { title: string; author: string; readers: string }[]; until?: string }
    heat.books = data.books.slice(0, TOP).map((b) => ({ ...b, readers: parseReaders(b.readers) }))
    heat.heat = Math.round(heat.books.reduce((sum, b) => sum + b.readers, 0) * 10) / 10
    if (data.until) heat.until = data.until
    if (!heat.books.length) heat.error = '榜单里没有读到书'
  } catch (err) {
    // 软件在读榜单途中关闭时，这个窗口已经没了：停下即可，不算读取失败
    if (win.isDestroyed()) throw new Error('软件正在关闭，题材热度没有读完')
    heat.error = (err as Error)?.message || '读取失败'
  }
  return heat
}

/** 读全部题材榜单。同一时间只读一次，反复调用共用同一个结果 */
export function readGenreHeat(onProgress?: (done: number, total: number) => void): Promise<GenreHeatReport> {
  if (reading) return reading
  reading = (async () => {
    const win = new BrowserWindow({
      width: 1320,
      height: 900,
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
    })
    win.webContents.setUserAgent(UA)
    try {
      const male: GenreHeat[] = []
      const female: GenreHeat[] = []
      const all = [...MALE_CATEGORIES.map((c) => ['male', c] as const), ...FEMALE_CATEGORIES.map((c) => ['female', c] as const)]
      let done = 0
      for (const [gender, category] of all) {
        const heat = await readCategory(gender, category, win)
        ;(gender === 'male' ? male : female).push(heat)
        done++
        onProgress?.(done, all.length)
      }
      const sort = (list: GenreHeat[]) => list.sort((a, b) => b.heat - a.heat)
      sort(male)
      sort(female)
      const report: GenreHeatReport = { at: Date.now(), until: male.find((h) => h.until)?.until || '', male, female }
      try {
        fs.writeFileSync(cacheFile(), JSON.stringify(report), 'utf8')
      } catch {
        /* 存不下来也不影响这次的结果 */
      }
      return report
    } catch (err) {
      // 读榜单途中窗口没了（软件正在关闭）：不再往下做，也不打一条报错出来
      if (win.isDestroyed()) return new Promise<GenreHeatReport>(() => {})
      throw err
    } finally {
      if (!win.isDestroyed()) win.destroy()
      reading = null
    }
  })()
  return reading
}
