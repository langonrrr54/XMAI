/**
 * 数据目录的位置管理。
 *
 * 书库（数据库、封面、导出文件）默认放在软件自己的数据目录下。
 * 用户可以把它改到别的磁盘（比如 C 盘空间不够时移到 D 盘），选择结果记在一个
 * 独立于书库的小配置文件里，所以软件一启动就知道书库在哪里。
 */
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

/** 记录"书库放在哪"的配置文件。它自己放在软件的设置目录里，不随书库移动 */
function pointerFile(): string {
  return path.join(app.getPath('userData'), 'data-location.json')
}

/** 软件自带数据目录（在 C 盘的设置目录下） */
export function defaultDataDir(): string {
  if (!app.isPackaged) return path.join(process.cwd(), 'data')
  return path.join(app.getPath('userData'), 'data')
}

/** 用户指定的数据目录；没有指定过时返回空字符串 */
export function customDataDir(): string {
  try {
    const raw = JSON.parse(fs.readFileSync(pointerFile(), 'utf8')) as { dir?: unknown }
    return typeof raw.dir === 'string' ? raw.dir : ''
  } catch {
    return ''
  }
}

/** 当前使用的数据目录：测试环境变量 > 用户指定的目录 > 默认目录 */
export function getDataDir(): string {
  if (process.env.XM_DATA_DIR) return process.env.XM_DATA_DIR
  const custom = customDataDir()
  if (custom && fs.existsSync(custom)) return custom
  return defaultDataDir()
}

/** 数据目录是否是用户另外指定的（而不是默认位置） */
export function isCustomDataDir(): boolean {
  if (process.env.XM_DATA_DIR) return false
  const custom = customDataDir()
  return !!custom && path.resolve(custom) !== path.resolve(defaultDataDir())
}

function writePointer(dir: string): void {
  const file = pointerFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ dir }, null, 2))
}

/** 判断一个目录是否像一个书库数据目录（有数据库文件） */
function looksLikeDataDir(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'xiongmao.db'))
}

export interface DataDirChangeResult {
  /** 现在生效的数据目录 */
  dataDir: string
  /** 是否把原来的数据复制了过去 */
  moved: boolean
  /** 生效需要重启软件 */
  needsRestart: boolean
}

/** 数据目录里需要一起搬走的内容 */
const DATA_ITEMS = ['xiongmao.db', 'backups', 'covers', 'exports']

/**
 * 复制一个文件或整个文件夹。
 * 不用 fs.cpSync：目标路径里有中文时（比如"D:\我的书库"），它复制文件夹会不报错也不复制。
 */
function copyEntry(from: string, to: string): void {
  const stat = fs.statSync(from)
  if (stat.isFile()) {
    fs.copyFileSync(from, to)
    return
  }
  fs.mkdirSync(to, { recursive: true })
  for (const name of fs.readdirSync(from)) copyEntry(path.join(from, name), path.join(to, name))
}

export interface DriveInfo {  /** 盘符，例如 "C:" */
  letter: string
  /** 剩余空间（字节） */
  free: number
  /** 总空间（字节） */
  total: number
  /** 书库现在是否在这个盘上 */
  isCurrent: boolean
}

/** 列出这台电脑上所有能写入的盘，以及各自的剩余空间。C 盘排在最前 */
export function listDrives(): DriveInfo[] {
  const current = path.resolve(getDataDir())
  // 从 C 到 Z 逐个检查：U 盘、移动硬盘也会被列出来
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
  const drives: DriveInfo[] = []
  for (const letter of letters) {
    const root = `${letter}:\\`
    try {
      if (!fs.existsSync(root)) continue
      const stat = fs.statfsSync(root)
      drives.push({
        letter: `${letter}:`,
        free: stat.bavail * stat.bsize,
        total: stat.blocks * stat.bsize,
        isCurrent: current.toLowerCase().startsWith(`${letter}:`.toLowerCase())
      })
    } catch {
      /* 这个盘符不能用，跳过 */
    }
  }
  return drives
}

/** 数据目录占用的空间（字节），文件夹不存在时返回 0 */
export function dataDirSize(): number {
  const dir = getDataDir()
  if (!fs.existsSync(dir)) return 0
  let total = 0
  const walk = (at: string): void => {
    for (const name of fs.readdirSync(at)) {
      const full = path.join(at, name)
      try {
        const stat = fs.statSync(full)
        if (stat.isFile()) total += stat.size
        else if (stat.isDirectory()) walk(full)
      } catch {
        /* 单个文件读不了不影响统计 */
      }
    }
  }
  walk(dir)
  return total
}

/** 数一数一个文件或文件夹里一共有多少个文件（文件夹不存在时返回 -1） */
function countFiles(at: string): number {
  if (!fs.existsSync(at)) return -1
  const stat = fs.statSync(at)
  if (stat.isFile()) return 1
  let total = 0
  for (const name of fs.readdirSync(at)) total += countFiles(path.join(at, name))
  return total
}

/**
 * 更改数据目录。
 * - 目标目录里已经有书库：直接改用那里的数据（换一个已有的书库）。
 * - 目标目录是空的：把当前书库完整复制过去，核对无误后再切换。原来的数据不删除。
 * 更改后需要重启软件才生效，因为数据库已经打开着。
 */
export function changeDataDir(target: string, moveData: boolean): DataDirChangeResult {
  const raw = String(target || '').trim()
  if (!raw) throw new Error('没有选择文件夹')
  const dir = path.resolve(raw)
  const current = path.resolve(getDataDir())
  if (dir === current) throw new Error('书库已经在这个位置了')
  // 目标文件夹可以还不存在（比如想放到"D:\我的书库"），这里创建它
  if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) throw new Error('选择的位置不是一个文件夹')
  fs.mkdirSync(dir, { recursive: true })

  const targetHasLibrary = looksLikeDataDir(dir)
  if (targetHasLibrary && moveData) throw new Error('目标文件夹里已经有一份书库。请换一个空文件夹，或者取消勾选"同时移动数据"直接改用那份书库')

  if (moveData && !targetHasLibrary) {
    // 移动数据之前，先把内存里的书库写到磁盘，保证复制的是最新内容（用户刚编辑的章节不会丢）
    if (!beforeMoveHook()) throw new Error('书库暂时无法写入磁盘，已取消更改。请确认磁盘空间充足后再试')
    for (const name of DATA_ITEMS) {
      const from = path.join(current, name)
      if (!fs.existsSync(from)) continue
      copyEntry(from, path.join(dir, name))
    }
    // 核对：每一项都要完整复制过去（文件数一致），数据库文件大小也要一致。
    // 复制不完整就报错并保留原来的位置，用户不会拿到一份缺了备份或封面的书库
    for (const name of DATA_ITEMS) {
      const from = path.join(current, name)
      if (!fs.existsSync(from)) continue
      const sourceFiles = countFiles(from)
      const copiedFiles = countFiles(path.join(dir, name))
      if (sourceFiles !== copiedFiles) throw new Error(`数据没有完整复制到新位置（${name}），已取消更改。原来的数据没有受影响`)
    }
    const sourceDb = path.join(current, 'xiongmao.db')
    const copiedDb = path.join(dir, 'xiongmao.db')
    if (fs.existsSync(sourceDb)) {
      const sourceSize = fs.statSync(sourceDb).size
      const copiedSize = fs.existsSync(copiedDb) ? fs.statSync(copiedDb).size : -1
      if (sourceSize !== copiedSize) throw new Error('复制后的书库不完整，已取消更改。原来的数据没有受影响')
    }
  } else if (!targetHasLibrary) {
    // 只指定位置、不移动数据：目标目录必须是空的，避免把书库混进别的文件夹
    if (fs.readdirSync(dir).length) throw new Error('这个文件夹不是空的。请换一个空文件夹，或者勾选"同时移动数据"')
    fs.mkdirSync(path.join(dir), { recursive: true })
  }

  writePointer(dir)
  return { dataDir: dir, moved: moveData && !targetHasLibrary, needsRestart: true }
}

/**
 * 复制书库之前先把内存里的数据落盘。
 * 由数据库模块在初始化时注册，避免这里直接依赖数据库模块（它本身又从这里取数据目录）。
 */
let beforeMoveHook: () => boolean = () => true
export function setBeforeDataMoveHook(hook: () => boolean): void {
  beforeMoveHook = hook
}

/** 恢复到默认的数据目录位置（不移动、不删除任何数据） */
export function resetDataDir(): { dataDir: string; needsRestart: boolean } {
  try {
    fs.rmSync(pointerFile(), { force: true })
  } catch {
    /* 配置文件本来就不存在 */
  }
  return { dataDir: defaultDataDir(), needsRestart: true }
}
