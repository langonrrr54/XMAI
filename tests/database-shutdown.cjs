// Verify that clean launches do not consume backup slots and failed writes keep the live DB open.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

const electronStub = 'data:text/javascript,' + encodeURIComponent('export const app={getAppPath:()=>process.cwd(),getPath:()=>process.env.XM_DATA_DIR,isPackaged:false}; export const safeStorage={isEncryptionAvailable:()=>false}; export default {}')
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: electronStub, shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name, context)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

test('opening and closing an unchanged database does not create a backup', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-db-shutdown-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  const db = await load('src/main/db/database.ts')
  t.after(() => {
    db.closeDatabase(true)
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await db.initDatabase()
  assert.equal(db.closeDatabase(), true)
  const backupDir = path.join(dir, 'backups')
  const countAfterFirstClose = fs.existsSync(backupDir) ? fs.readdirSync(backupDir).length : 0

  await db.initDatabase()
  assert.equal(db.closeDatabase(), true)
  const countAfterCleanClose = fs.existsSync(backupDir) ? fs.readdirSync(backupDir).length : 0
  assert.equal(countAfterCleanClose, countAfterFirstClose)
})

test('a failed close-time write keeps the database open and dirty for retry', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-db-write-fail-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  const db = await load('src/main/db/database.ts')
  const repo = await load('src/main/db/repo.ts')
  let restored = false
  const originalWriteFileSync = fs.writeFileSync
  t.after(() => {
    if (!restored) fs.writeFileSync = originalWriteFileSync
    db.closeDatabase(true)
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await db.initDatabase()
  repo.bookRepo.create({ id: 'retry-book', title: '待保存作品' })
  fs.writeFileSync = function (file, ...args) {
    if (String(file).endsWith('.tmp')) throw new Error('simulated disk write failure')
    return originalWriteFileSync.call(this, file, ...args)
  }
  assert.equal(db.closeDatabase(), false)
  assert.equal(db.isDirty(), true)
  assert.equal(repo.bookRepo.get('retry-book').title, '待保存作品')

  fs.writeFileSync = originalWriteFileSync
  restored = true
  assert.equal(db.closeDatabase(), true)
  assert.equal(db.isDirty(), false)
})

