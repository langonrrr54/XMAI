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

let SQL: SqlJsStatic | null = null
let raw: Database | null = null
let dbFile = ''
let persistTimer: NodeJS.Timeout | null = null
let dirty = false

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

export function getDataDir(): string {
  if (process.env.XM_DATA_DIR) return process.env.XM_DATA_DIR
  if (!app.isPackaged) return path.join(process.cwd(), 'data')
  return path.join(app.getPath('userData'), 'data')
}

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
  const backups = fs.existsSync(backupDir) ? fs.readdirSync(backupDir)
    .filter((name) => /^xiongmao-\d{4}-\d{2}-\d{2}\.db$/.test(name))
    .sort().reverse().map((name) => path.join(backupDir, name)) : []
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
  try {
    raw.run('PRAGMA foreign_keys = ON;')
    raw.exec(SCHEMA_SQL)
    migrate()
    if (!persistNow()) throw new Error(`书库无法写入，请检查磁盘空间和文件权限：${dbFile}`)
  } catch (err) {
    // 启动失败时丢弃未完成的迁移，退出钩子也不应写回它。
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = null
    raw.close()
    raw = null
    throw err
  }
  console.log('[db] ready at', dbFile)
  return opened.recoveredFrom
}

function migrate(): void {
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
    return true
  } catch (err) {
    console.error('[db] 持久化失败', err)
    return false
  }
}

/**
 * 每日自动备份：一天最多一份，保留最近 14 份。
 * 长篇写到几百章后，一次误操作就可能丢稿，这个兜底比任何 UI 都重要。
 */
let lastBackupDay = ''

export function backupDaily(): string | null {
  if (!dbFile || !fs.existsSync(dbFile)) return null
  const day = new Date().toISOString().slice(0, 10)
  if (lastBackupDay === day) return null
  try {
    const dir = path.join(path.dirname(dbFile), 'backups')
    fs.mkdirSync(dir, { recursive: true })
    const target = path.join(dir, `xiongmao-${day}.db`)
    if (!fs.existsSync(target)) fs.copyFileSync(dbFile, target)
    lastBackupDay = day
    // 只留 14 份
    const files = fs
      .readdirSync(dir)
      .filter((n) => n.startsWith('xiongmao-') && n.endsWith('.db'))
      .sort()
    while (files.length > 14) {
      const old = files.shift()!
      try {
        fs.unlinkSync(path.join(dir, old))
      } catch {
        /* 忽略 */
      }
    }
    console.log('[db] 已备份', target)
    return target
  } catch (err) {
    console.warn('[db] 备份失败', err)
    return null
  }
}

export function isDirty(): boolean {
  return dirty
}

export function getDbFilePath(): string {
  return dbFile
}

export function closeDatabase(): void {
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  persistNow()
  raw?.close()
  raw = null
}

/** 生成短 id */
export function newId(prefix = ''): string {
  const t = Date.now().toString(36)
  const r = Math.random().toString(36).slice(2, 8)
  return `${prefix}${t}${r}`
}
