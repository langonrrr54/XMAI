/**
 * SQLite 持久层（sql.js / WASM，无原生依赖）
 * - 启动时从磁盘加载 .db，变更后防抖写回
 * - 提供同步 query/run 接口，业务层无需感知底层
 */
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js'
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema'
import { getDataDir, setBeforeDataMoveHook } from '../dataLocation'
import { tidyBookMemory } from '../memory/tidy'

let SQL: SqlJsStatic | null = null
let raw: Database | null = null
let dbFile = ''
let persistTimer: NodeJS.Timeout | null = null
let dirty = false
let forcePersist = false

function resolveWasm(): string {
  const candidates = [
    path.join(process.resourcesPath || '', 'sql-wasm.wasm'),
    path.join(app.getAppPath(), 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
    path.join(process.cwd(), 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm')
  ]
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p
  }
  return path.join(process.cwd(), 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm')
}

export { getDataDir } from '../dataLocation'

function openBookDatabase(sql: SqlJsStatic, file: string): { db: Database; recoveredFrom?: string } {
  const invalid: string[] = []
  function tryOpen(candidate: string): Database | null {
    if (!fs.existsSync(candidate)) return null
    const bytes = fs.readFileSync(candidate) // 文件访问错误交给启动入口报告
    let db: Database | undefined
    try {
      if (!bytes.length) throw new Error('空文件')
      db = new sql.Database(bytes)
      // sql.js 延迟读取页，构造成功并不能证明文件是有效书库。
      const check = db.exec('PRAGMA quick_check(1)')[0]?.values[0]?.[0]
      if (check !== 'ok') throw new Error(String(check))
      if (!db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='books'").length) {
        throw new Error('缺少书库表')
      }
      return db
    } catch (err) {
      db?.close()
      invalid.push(candidate)
      console.warn('[db] 跳过无效书库', candidate, err)
      return null
    }
  }

  const primary = tryOpen(file)
  if (primary) return { db: primary }
  const tmp = `${file}.tmp`
  const backupDir = path.join(path.dirname(file), 'backups')
  // 备份名有三种：按天的（xiongmao-2026-12-11.db）、带时间的（xiongmao-2026-12-11-203000.db）、
  // 升级前的（xiongmao-before-upgrade-…db）。都认，新的优先
  const backups = fs.existsSync(backupDir)
    ? fs
        .readdirSync(backupDir)
        .filter((name) => /^xiongmao-.*\.db$/.test(name))
        .map((name) => ({ name, at: fs.statSync(path.join(backupDir, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at || (a.name < b.name ? 1 : -1))
        .map((entry) => path.join(backupDir, entry.name))
    : []
  for (const candidate of [tmp, ...backups]) {
    const recovered = tryOpen(candidate)
    if (!recovered) continue
    // 首次保存会替换主库与 .tmp；留下损坏现场和可独立使用的临时快照。
    const stamp = Date.now()
    for (const original of invalid.filter((name) => name === file || name === tmp)) {
      fs.copyFileSync(original, `${original}.broken-${stamp}`, fs.constants.COPYFILE_EXCL)
    }
    if (candidate === tmp) fs.copyFileSync(tmp, `${file}.recovered-${stamp}`, fs.constants.COPYFILE_EXCL)
    console.warn('[db] 书库已从快照恢复', candidate)
    return { db: recovered, recoveredFrom: candidate }
  }
  if (invalid.length) throw new Error(`书库及可用快照均未通过校验，原文件已保留。请检查：${path.dirname(file)}`)
  return { db: new sql.Database() }
}

export async function initDatabase(): Promise<string | undefined> {
  SQL = await initSqlJs({ locateFile: () => resolveWasm() })
  const dir = getDataDir()
  fs.mkdirSync(dir, { recursive: true })
  dbFile = path.join(dir, 'xiongmao.db')

  const opened = openBookDatabase(SQL, dbFile)
  raw = opened.db
  forcePersist = !!opened.recoveredFrom
  try {
    raw.run('PRAGMA foreign_keys = ON;')
    raw.exec(SCHEMA_SQL)
    // 升级会改动书库内容：先留一份升级前的文件，出问题可以退回去
    const version = Number(getRaw<{ v: string }>('SELECT value AS v FROM meta WHERE key = ?', ['schema_version'])?.v || 0)
    if (version > 0 && version < SCHEMA_VERSION && !opened.recoveredFrom) backupBeforeUpgrade()
    migrate()
    if (!persistNow()) throw new Error(`书库无法写入，请检查磁盘空间和文件权限：${dbFile}`)
  } catch (err) {
    // 启动失败时丢弃未完成的迁移，退出钩子也不应写回它。
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = null
    raw.close()
    raw = null
    forcePersist = false
    throw err
  }
  console.log('[db] ready at', dbFile)
  // 用户移动数据目录之前，先把内存里的书库写到磁盘，保证复制的是最新内容
  setBeforeDataMoveHook(() => persistNow())
  return opened.recoveredFrom
}

/** 升级书库结构到当前版本（导出供测试单独运行） */
export function migrate(): void {
  const current = Number(getRaw<{ v: string }>('SELECT value AS v FROM meta WHERE key = ?', ['schema_version'])?.v || 0)
  if (current >= SCHEMA_VERSION) return

  // v2：区分长篇小说 / 短故事
  if (current < 2) {
    const cols = allRaw<{ name: string }>('PRAGMA table_info(books)')
    if (!cols.some((c) => c.name === 'work_type')) {
      execRaw("ALTER TABLE books ADD COLUMN work_type TEXT NOT NULL DEFAULT 'novel'")
    }
  }

  // v3：多套供应商配置
  if (current < 3) {
    const existing = Number(getRaw<{ c: number }>('SELECT COUNT(*) AS c FROM providers')?.c || 0)
    if (!existing) {
      const row = getRaw<{ value: string }>("SELECT value FROM settings WHERE key = 'app_settings'")
      if (row?.value) {
        try {
          const stored = JSON.parse(row.value) as {
            model?: {
              baseUrl?: string
              apiKey?: string
              models?: Record<string, string>
              temperature?: number
              maxTokens?: number
              extraHeaders?: string
            }
          }
          const m = stored.model
          if (m?.baseUrl) {
            const id = 'pr_migrated'
            const t = Date.now()
            runRaw(
              `INSERT INTO providers(id,name,base_url,api_key,models,temperature,max_tokens,extra_headers,preset,created_at,updated_at)
               VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
              [
                id,
                '默认配置',
                m.baseUrl,
                m.apiKey || '',
                JSON.stringify(m.models || {}),
                m.temperature ?? 0.85,
                m.maxTokens ?? 8192,
                m.extraHeaders || '',
                'custom',
                t,
                t
              ]
            )
            runRaw(
              "INSERT INTO settings(key,value) VALUES('active_provider_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
              [JSON.stringify(id)]
            )
          }
        } catch (err) {
          console.warn('[db] 旧模型配置迁移失败', err)
        }
      }
    }
  }

  // v4：番茄阅读标签（主分类 / 主题 / 角色 / 情节）
  if (current < 4) {
    const cols = allRaw<{ name: string }>('PRAGMA table_info(books)')
    if (!cols.some((c) => c.name === 'fanqie_tags')) {
      execRaw("ALTER TABLE books ADD COLUMN fanqie_tags TEXT NOT NULL DEFAULT '{}'")
    }
  }

  // v5：去AI味标记 + 原稿备份表
  if (current < 5) {
    const cols = allRaw<{ name: string }>('PRAGMA table_info(chapters)')
    if (!cols.some((c) => c.name === 'deai_done_at')) {
      execRaw('ALTER TABLE chapters ADD COLUMN deai_done_at INTEGER NOT NULL DEFAULT 0')
    }
    execRaw(`CREATE TABLE IF NOT EXISTS deai_backups (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  chapter_id TEXT NOT NULL,
  chapter_no INTEGER NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
)`)
    execRaw('CREATE INDEX IF NOT EXISTS idx_deai_backups_book ON deai_backups(book_id, chapter_id)')
  }

  // v6：章节检索关键词
  if (current < 6) {
    const cols = allRaw<{ name: string }>('PRAGMA table_info(chapters)')
    if (!cols.some((c) => c.name === 'search_terms')) {
      execRaw('ALTER TABLE chapters ADD COLUMN search_terms TEXT NOT NULL DEFAULT \'[]\'')
    }
  }

  // v7：章节审校完成时间（0 = 待审校）
  if (current < 7) {
    const cols = allRaw<{ name: string }>('PRAGMA table_info(chapters)')
    if (!cols.some((c) => c.name === 'review_done_at')) {
      execRaw('ALTER TABLE chapters ADD COLUMN review_done_at INTEGER NOT NULL DEFAULT 0')
    }
  }

  // v8：伏笔类型（主线 / 人物 / 道具 / 世界观 / 误导）
  if (current < 8) {
    const cols = allRaw<{ name: string }>('PRAGMA table_info(foreshadowing)')
    if (!cols.some((c) => c.name === 'kind')) {
      execRaw("ALTER TABLE foreshadowing ADD COLUMN kind TEXT NOT NULL DEFAULT ''")
    }
  }

  // v9：供应商的接口协议 + 模型列表缓存
  if (current < 9) {
    const cols = allRaw<{ name: string }>('PRAGMA table_info(providers)')
    if (!cols.some((c) => c.name === 'api_format')) {
      execRaw("ALTER TABLE providers ADD COLUMN api_format TEXT NOT NULL DEFAULT 'openai'")
    }
    if (!cols.some((c) => c.name === 'fetched_models')) {
      execRaw("ALTER TABLE providers ADD COLUMN fetched_models TEXT NOT NULL DEFAULT '[]'")
    }
  }

  // v10：按章号自动分卷（每 100 章一卷）。
  // 以前所有章节都记在第 1 卷，几千章的书只有一份卷摘要，只能概括最近几十章。
  runRaw('UPDATE chapters SET volume_no = MAX(1, (chapter_no + 99) / 100) WHERE volume_no = 1 AND chapter_no > 100')
  // 旧书的卷摘要都记在第 1 卷名下，把它挪到这本书已写到的最后一卷，内容不丢。
  // 这里直接查表，不引用 repo（repo 依赖本模块，直接引用会形成循环）
  for (const row of allRaw<{ book_id: string; last: number }>(
    'SELECT c.book_id, MAX(c.volume_no) AS last FROM chapters c GROUP BY c.book_id'
  )) {
    if (row.last <= 1) continue
    const old = getRaw<{ content: string }>('SELECT content FROM volume_summaries WHERE book_id=? AND volume_no=1', [row.book_id])
    if (!old) continue
    const exists = getRaw('SELECT 1 FROM volume_summaries WHERE book_id=? AND volume_no=?', [row.book_id, row.last])
    if (!exists) {
      runRaw('INSERT INTO volume_summaries(book_id,volume_no,content,updated_at) VALUES(?,?,?,?)', [row.book_id, row.last, old.content, Date.now()])
    }
  }

  // v11：设定档案增加"最后一次出场的章号"。已有的书没有这个记录，先填成它当时的"更新章号"，
  // 之后每写完一章会按正文里实际出现的人物和设定更新
  {
    const cols = allRaw<{ name: string }>('PRAGMA table_info(bible_entries)')
    if (!cols.some((c) => c.name === 'last_seen_chapter_no')) {
      execRaw('ALTER TABLE bible_entries ADD COLUMN last_seen_chapter_no INTEGER NOT NULL DEFAULT 0')
      runRaw('UPDATE bible_entries SET last_seen_chapter_no = last_chapter_no')
    }
  }

  // v12：清理以前存下的重复记忆。
  // 以前每一章的摘要都会把前面章节记过的事再写一遍，同一样东西也会有几个名字不同的条目。
  // 写到几千章时，这些重复会占掉写作时留给记忆的名额。这里把每本书已有的重复清理一次
  if (current < 12) {
    try {
      for (const row of allRaw<{ book_id: string }>('SELECT DISTINCT id AS book_id FROM books')) {
        const removed = tidyBookMemory(row.book_id)
        if (removed.facts || removed.entries) {
          console.log(`[db] 已清理重复记忆：${removed.facts} 条重复事实，${removed.entries} 条重复设定`)
        }
      }
    } catch (err) {
      // 清理失败不影响打开书库，重复的内容只是暂时还留着
      console.warn('[db] 清理重复记忆失败', err)
    }
  }

  // v13：事实记下出自哪一章（同一章重新写摘要时替换，不再叠加）；
  // 恢复被摘要步骤改写的"主线句"；再清理一次重复（同一个名字的两种类型、同一个人的两个称呼）
  if (current < 13) {
    const cols = allRaw<{ name: string }>('PRAGMA table_info(memories)')
    if (!cols.some((c) => c.name === 'chapter_no')) {
      execRaw('ALTER TABLE memories ADD COLUMN chapter_no INTEGER NOT NULL DEFAULT 0')
    }
    // "主线句"是建书时从构思里写进来的核心设定。以前的版本允许摘要步骤改写它，
    // 结果它会变成最近一章的一句情节。这里按构思里的原句恢复
    for (const row of allRaw<{ id: string; concept: string }>('SELECT id, concept FROM books')) {
      try {
        const mainline = String((JSON.parse(row.concept || '{}') as { mainline?: string }).mainline || '').trim()
        if (!mainline) continue
        const entry = getRaw<{ id: string; content: string }>("SELECT id, content FROM bible_entries WHERE book_id=? AND name='主线句' AND kind='rule'", [row.id])
        if (entry && entry.content !== mainline) {
          runRaw("UPDATE bible_entries SET content=?, state='{}' WHERE id=?", [mainline, entry.id])
          console.log('[db] 已恢复被改写的"主线句"')
        }
      } catch (err) {
        console.warn('[db] 恢复主线句失败', err)
      }
    }
    try {
      for (const row of allRaw<{ book_id: string }>('SELECT DISTINCT id AS book_id FROM books')) {
        const removed = tidyBookMemory(row.book_id)
        if (removed.facts || removed.entries) {
          console.log(`[db] 已清理重复记忆：${removed.facts} 条重复事实，${removed.entries} 条重复设定`)
        }
      }
    } catch (err) {
      // 清理失败不影响打开书库，重复的内容只是暂时还留着
      console.warn('[db] 清理重复记忆失败', err)
    }
  }

  runRaw('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [
    'schema_version',
    String(SCHEMA_VERSION)
  ])
}

function ensure(): Database {
  if (!raw) throw new Error('数据库尚未初始化')
  return raw
}

export function runRaw(sql: string, params: unknown[] = []): void {
  ensure().run(sql, params as never[])
  markDirty()
}

export function getRaw<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T | undefined {
  const stmt = ensure().prepare(sql)
  try {
    stmt.bind(params as never[])
    if (stmt.step()) return stmt.getAsObject() as unknown as T
    return undefined
  } finally {
    stmt.free()
  }
}

export function allRaw<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
  const stmt = ensure().prepare(sql)
  const out: T[] = []
  try {
    stmt.bind(params as never[])
    while (stmt.step()) out.push(stmt.getAsObject() as unknown as T)
    return out
  } finally {
    stmt.free()
  }
}

export function execRaw(sql: string): void {
  ensure().exec(sql)
  markDirty()
}

export function markDirty(): void {
  dirty = true
  if (persistTimer) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    persistNow()
  }, 700)
}

export function persistNow(): boolean {
  if (!raw || !dbFile) return false
  // 当前库没有未落盘变更时，不重写数据库文件，也不把它误记为一次新变更。
  if (!dirty && !forcePersist && fs.existsSync(dbFile)) return true
  try {
    const data = Buffer.from(raw.export())
    raw.run('PRAGMA foreign_keys = ON;') // export 会重开连接并重置 PRAGMA
    const tmp = `${dbFile}.tmp`
    fs.writeFileSync(tmp, data)
    try {
      fs.renameSync(tmp, dbFile)
    } catch (renameErr) {
      // Windows 上重命名可能因杀软/同步盘占用返回 EXDEV/EPERM，退化为覆盖复制
      try {
        fs.copyFileSync(tmp, dbFile)
        fs.unlinkSync(tmp)
      } catch (copyErr) {
        console.error('[db] 持久化失败（重命名与复制均失败）', renameErr, copyErr)
        return false
      }
    }
    dirty = false
    changedSinceBackup = true
    forcePersist = false
    return true
  } catch (err) {
    console.error('[db] 持久化失败', err)
    return false
  }
}

/**
 * 自动备份。书库写到几百章后，一次误操作就可能丢稿，这个兜底比任何界面都重要。
 * - 启动时和运行中：距离上一份备份超过 6 小时就再留一份
 * - 关闭软件时：上次备份之后书库有改动，就再留一份（改动可能只在内存里，关闭前会先写盘）
 * - 书库升级前：先留一份升级前的，出问题可以退回去
 * 文件名带时间，保留最新的 30 份
 */
const BACKUP_EVERY = 6 * 60 * 60 * 1000
const BACKUP_KEEP = 30
let changedSinceBackup = false

function localStamp(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function backupFiles(dir: string): { name: string; at: number }[] {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((n) => /^xiongmao-.*\.db$/.test(n))
    .map((n) => ({ name: n, at: fs.statSync(path.join(dir, n)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
}

function writeBackup(prefix = 'xiongmao'): string | null {
  if (!dbFile || !fs.existsSync(dbFile)) return null
  const dir = path.join(path.dirname(dbFile), 'backups')
  fs.mkdirSync(dir, { recursive: true })
  const target = path.join(dir, `${prefix}-${localStamp()}.db`)
  fs.copyFileSync(dbFile, target)
  for (const old of backupFiles(dir).slice(BACKUP_KEEP)) {
    try {
      fs.unlinkSync(path.join(dir, old.name))
    } catch {
      /* 删不掉旧的备份不影响新的备份 */
    }
  }
  changedSinceBackup = false
  console.log('[db] 已备份', target)
  return target
}

/** 距离上一份备份超过 6 小时就再留一份 */
export function backupIfDue(): string | null {
  try {
    const dir = path.join(path.dirname(dbFile), 'backups')
    const newest = backupFiles(dir)[0]?.at || 0
    if (newest && Date.now() - newest < BACKUP_EVERY) return null
    return writeBackup()
  } catch (err) {
    console.warn('[db] 备份失败', err)
    return null
  }
}

/** 上次备份之后书库有改动，就再留一份（关闭软件时调用） */
export function backupIfChanged(): string | null {
  if (!changedSinceBackup) return null
  try {
    return writeBackup()
  } catch (err) {
    console.warn('[db] 备份失败', err)
    return null
  }
}

/** 书库升级会改动内容：先把升级前的文件留一份 */
function backupBeforeUpgrade(): void {
  try {
    writeBackup('xiongmao-before-upgrade')
  } catch (err) {
    console.warn('[db] 升级前备份失败', err)
  }
}

export function isDirty(): boolean {
  return dirty
}

export function getDbFilePath(): string {
  return dbFile
}

export function closeDatabase(force = false): boolean {
  if (!raw) return true
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  const persisted = persistNow()
  if (!persisted && !force) return false
  if (persisted) backupIfChanged()
  else console.error('[db] 用户选择退出，仍有未保存变更')
  raw?.close()
  raw = null
  return persisted
}

/** 生成短 id */
export function newId(prefix = ''): string {
  const t = Date.now().toString(36)
  const r = Math.random().toString(36).slice(2, 8)
  return `${prefix}${t}${r}`
}
