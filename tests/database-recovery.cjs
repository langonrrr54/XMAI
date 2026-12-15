// Run with node --test tests/database-recovery.cjs (Node 22.15+).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

// Run the real sql.js storage layer without opening an Electron window.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: 'data:text/javascript,export const app={getAppPath:()=>process.cwd()},safeStorage={}', shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) {
      return next(`${name}.ts`, context)
    }
    return next(name, context)
  }
})

test('recover a manuscript from snapshots and preserve unreadable files', async (t) => {
  const db = await import(pathToFileURL(path.resolve(__dirname, '../src/main/db/database.ts')).href)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-recovery-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    hooks.deregister()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const primary = path.join(dir, 'xiongmao.db')
  const tmp = primary + '.tmp'
  assert.equal(await db.initDatabase(), undefined)
  db.runRaw('INSERT INTO books(id,title,created_at,updated_at) VALUES(?,?,0,0)', ['book', '恢复测试'])
  db.runRaw('INSERT INTO chapters(id,book_id,chapter_no,content,created_at,updated_at) VALUES(?,?,1,?,0,0)', ['ch', 'book', '快照中的正文'])
  db.closeDatabase()
  const snapshot = fs.readFileSync(primary)
  const verifyBody = () => assert.equal(db.getRaw('SELECT content FROM chapters WHERE id=?', ['ch']).content, '快照中的正文')

  fs.writeFileSync(tmp, 'stale temp')
  assert.equal(await db.initDatabase(), undefined)
  verifyBody()
  db.closeDatabase()

  fs.writeFileSync(primary, 'broken')
  fs.writeFileSync(tmp, snapshot)
  assert.equal(await db.initDatabase(), tmp)
  verifyBody()
  db.closeDatabase()
  assert.ok(fs.readdirSync(dir).some(name => name.startsWith('xiongmao.db.broken-') && fs.readFileSync(path.join(dir, name), 'utf8') === 'broken'))

  const backupDir = path.join(dir, 'backups')
  // The app leaves a backup whenever it is closed after a change. Clear those, so the files below are the only backups.
  fs.rmSync(backupDir, { recursive: true, force: true })
  fs.mkdirSync(backupDir)
  const older = path.join(backupDir, 'xiongmao-2026-01-01.db')
  fs.writeFileSync(older, snapshot)
  fs.writeFileSync(path.join(backupDir, 'xiongmao-2026-01-02.db'), 'damaged backup')
  fs.writeFileSync(primary, '')
  assert.equal(await db.initDatabase(), older)
  verifyBody()
  await t.test('export mixed line endings and Windows reserved book titles', async () => {
    const { buildTxt, buildEpub } = await import('../src/main/exporter.ts')
    db.runRaw('UPDATE books SET title=? WHERE id=?', ['CON', 'book'])
    db.runRaw('UPDATE chapters SET content=? WHERE id=?', ['甲\r乙\n丙\r\n丁<&', 'ch'])
    const txt = buildTxt('book')
    assert.equal(txt.filename, '_CON.txt')
    assert.ok(txt.data.toString().startsWith('\uFEFF'))
    assert.ok(txt.data.toString().includes('甲\r\n乙\r\n丙\r\n丁<&'))
    const epub = buildEpub('book')
    assert.equal(epub.filename, '_CON.epub')
    assert.ok(epub.data.includes(Buffer.from('<p>甲</p>\n<p>乙</p>\n<p>丙</p>\n<p>丁&lt;&amp;</p>')))
  })
  db.closeDatabase()
  fs.rmSync(backupDir, { recursive: true, force: true })
  fs.mkdirSync(backupDir)

  fs.writeFileSync(primary, 'broken primary')
  fs.writeFileSync(older, 'broken backup')
  await assert.rejects(db.initDatabase(), /原文件已保留/)
  assert.equal(fs.readFileSync(primary, 'utf8'), 'broken primary')
})
