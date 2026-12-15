// Run with node --test tests/data-location.cjs (Node 22.15+).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

// Run the real data-location module without opening an Electron window.
// Electron's userData folder is pointed at a temp directory so nothing on the machine is touched.
let userDataDir = ''
const electronStub =
  'data:text/javascript,' +
  encodeURIComponent(
    "export const app={getAppPath:()=>process.cwd(),isPackaged:true,getPath:(n)=>{if(n!=='userData')throw new Error('unexpected path: '+n);return globalThis[Symbol.for('xm.userData')]}}"
  )
globalThis[Symbol.for('xm.userData')] = ''
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: electronStub, shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = () => import(pathToFileURL(path.resolve(__dirname, '..', 'src/main/dataLocation.ts')).href)

/** A fresh sandbox: a separate userData folder and a separate default data folder. */
function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-dataloc-'))
  userDataDir = path.join(root, 'userData')
  fs.mkdirSync(userDataDir)
  globalThis[Symbol.for('xm.userData')] = userDataDir
  const prior = process.env.XM_DATA_DIR
  delete process.env.XM_DATA_DIR
  t.after(() => {
    if (prior !== undefined) process.env.XM_DATA_DIR = prior
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, defaultData: path.join(userDataDir, 'data') }
}

/** Write a small library into a data directory */
function makeLibrary(dir) {
  fs.mkdirSync(path.join(dir, 'backups'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'covers'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'xiongmao.db'), 'the manuscript database')
  fs.writeFileSync(path.join(dir, 'backups', 'xiongmao-2026-12-09.db'), 'a backup')
  fs.writeFileSync(path.join(dir, 'covers', 'bk_1.png'), 'a cover')
}

test('without a custom location the default data directory is used', async (t) => {
  const { defaultData } = sandbox(t)
  makeLibrary(defaultData)
  const m = await load()
  assert.equal(m.getDataDir(), defaultData)
  assert.equal(m.isCustomDataDir(), false)
})

test('moving the library copies every data item, switches over, and keeps the original', async (t) => {
  const { root, defaultData } = sandbox(t)
  makeLibrary(defaultData)
  const m = await load()
  const target = path.join(root, 'on-another-drive')

  const result = m.changeDataDir(target, true)

  assert.equal(result.moved, true)
  assert.equal(result.needsRestart, true)
  assert.equal(result.dataDir, target)
  // The pointer is stored outside the library, so the app can find the library on next start.
  assert.equal(m.getDataDir(), target, 'the new location takes effect for data lookups')
  assert.equal(m.isCustomDataDir(), true)
  // Everything was copied and matches the original.
  for (const rel of ['xiongmao.db', 'backups/xiongmao-2026-12-09.db', 'covers/bk_1.png']) {
    assert.equal(fs.readFileSync(path.join(target, rel), 'utf8'), fs.readFileSync(path.join(defaultData, rel), 'utf8'), rel + ' was copied')
  }
  // The original data is left in place.
  assert.ok(fs.existsSync(path.join(defaultData, 'xiongmao.db')), 'the original library is not deleted')
})

test('a fresh app start picks up the moved library from the pointer file', async (t) => {
  const { root, defaultData } = sandbox(t)
  makeLibrary(defaultData)
  const m = await load()
  const target = path.join(root, 'moved')
  m.changeDataDir(target, true)
  // Simulate a restart: reload the module so it reads the pointer file again.
  const fresh = await import(pathToFileURL(path.resolve(__dirname, '..', 'src/main/dataLocation.ts')).href + '?restart=1')
  assert.equal(fresh.getDataDir(), target)
  assert.equal(fresh.isCustomDataDir(), true)
})

test('pointing at a folder that already holds a library switches to it without copying', async (t) => {
  const { root, defaultData } = sandbox(t)
  makeLibrary(defaultData)
  const m = await load()
  const existing = path.join(root, 'existing')
  makeLibrary(existing)
  fs.writeFileSync(path.join(existing, 'xiongmao.db'), 'a different manuscript')

  const result = m.changeDataDir(existing, false)
  assert.equal(result.moved, false)
  assert.equal(m.getDataDir(), existing)
  assert.equal(fs.readFileSync(path.join(existing, 'xiongmao.db'), 'utf8'), 'a different manuscript', 'the existing library is not overwritten')

  // Moving data onto a folder that already has a library is refused rather than merging two libraries.
  const other = path.join(root, 'other')
  makeLibrary(other)
  assert.throws(() => m.changeDataDir(other, true), /已经有一份书库/)
})

test('changing to a non-empty folder without moving data is refused', async (t) => {
  const { root, defaultData } = sandbox(t)
  makeLibrary(defaultData)
  const m = await load()
  const messy = path.join(root, 'messy')
  fs.mkdirSync(messy)
  fs.writeFileSync(path.join(messy, 'something-else.txt'), 'not a library')
  assert.throws(() => m.changeDataDir(messy, false), /不是空的/)
  assert.equal(m.getDataDir(), defaultData, 'a refused change leaves the location as it was')
})

test('an empty folder can be chosen without moving data', async (t) => {
  const { root, defaultData } = sandbox(t)
  const m = await load()
  const empty = path.join(root, 'empty')
  fs.mkdirSync(empty)
  const result = m.changeDataDir(empty, false)
  assert.equal(result.moved, false)
  assert.equal(m.getDataDir(), empty)
})

test('a folder that does not exist yet is created, so the library can move to a brand-new place', async (t) => {
  const { root, defaultData } = sandbox(t)
  makeLibrary(defaultData)
  const m = await load()
  // e.g. the user wants the library at "D:\我的书库", which does not exist yet
  const target = path.join(root, 'new-place', '我的书库')
  const result = m.changeDataDir(target, true)
  assert.equal(result.moved, true)
  assert.equal(m.getDataDir(), target)
  assert.equal(fs.readFileSync(path.join(target, 'xiongmao.db'), 'utf8'), 'the manuscript database', 'the library was copied into the new folder')
})

test('backups and covers are copied too when the new place has a Chinese name', async (t) => {
  // fs.cpSync copies folders into a Chinese-named path without an error but without copying anything,
  // so the move has its own copy step and checks the result.
  const { root, defaultData } = sandbox(t)
  makeLibrary(defaultData)
  // A file inside a sub-folder must be copied as well.
  fs.mkdirSync(path.join(defaultData, 'covers', 'thumbs'), { recursive: true })
  fs.writeFileSync(path.join(defaultData, 'covers', 'thumbs', 't.png'), 'thumb')
  const m = await load()
  const target = path.join(root, 'D盘', '我的书库')
  m.changeDataDir(target, true)
  assert.equal(fs.readFileSync(path.join(target, 'backups', 'xiongmao-2026-12-09.db'), 'utf8'), 'a backup', 'backups were copied')
  assert.equal(fs.readFileSync(path.join(target, 'covers', 'bk_1.png'), 'utf8'), 'a cover', 'covers were copied')
  assert.equal(fs.readFileSync(path.join(target, 'covers', 'thumbs', 't.png'), 'utf8'), 'thumb', 'files inside sub-folders are copied')
})

test('a target that is a file is refused', async (t) => {
  const { root, defaultData } = sandbox(t)
  makeLibrary(defaultData)
  const m = await load()
  const notAFolder = path.join(root, 'a-file.txt')
  fs.writeFileSync(notAFolder, 'not a folder')
  assert.throws(() => m.changeDataDir(notAFolder, true), /不是一个文件夹/)
  assert.equal(m.getDataDir(), defaultData)
})

test('the move is cancelled when the library cannot be written to disk first', async (t) => {
  const { root, defaultData } = sandbox(t)
  makeLibrary(defaultData)
  const m = await load()
  // While the library cannot be flushed, moving would copy stale data, so it must be refused.
  m.setBeforeDataMoveHook(() => false)
  t.after(() => m.setBeforeDataMoveHook(() => true))
  const target = path.join(root, 'flush-fails')
  assert.throws(() => m.changeDataDir(target, true), /无法写入磁盘/)
  assert.equal(m.getDataDir(), defaultData, 'a refused move leaves the location as it was')
  assert.equal(fs.existsSync(path.join(target, 'xiongmao.db')), false, 'nothing is copied when the flush fails')
})

test('other invalid targets are refused and nothing changes', async (t) => {
  const { defaultData } = sandbox(t)
  makeLibrary(defaultData)
  const m = await load()
  assert.throws(() => m.changeDataDir('', true), /没有选择文件夹/)
  assert.throws(() => m.changeDataDir(defaultData, true), /已经在这个位置/)
  assert.equal(m.getDataDir(), defaultData)
})

test('restoring the default location removes the pointer but never deletes data', async (t) => {
  const { root, defaultData } = sandbox(t)
  makeLibrary(defaultData)
  const m = await load()
  const target = path.join(root, 'somewhere')
  m.changeDataDir(target, true)
  makeLibrary(target)

  const result = m.resetDataDir()
  assert.equal(result.dataDir, defaultData)
  assert.equal(result.needsRestart, true)
  assert.equal(m.getDataDir(), defaultData)
  assert.equal(m.isCustomDataDir(), false)
  assert.ok(fs.existsSync(path.join(target, 'xiongmao.db')), 'the moved library is still there after restoring the default')
})

test('if the custom folder disappears, the app falls back to the default instead of failing', async (t) => {
  const { root, defaultData } = sandbox(t)
  makeLibrary(defaultData)
  const m = await load()
  const target = path.join(root, 'will-vanish')
  m.changeDataDir(target, false)
  fs.rmSync(target, { recursive: true, force: true })
  assert.equal(m.getDataDir(), defaultData, 'a missing custom folder falls back to the default data directory')
})

test('the library can be moved to any folder the user types or picks, even one that does not exist yet', async (t) => {
  const { root, defaultData } = sandbox(t)
  makeLibrary(defaultData)
  const m = await load()
  // e.g. the user types "D:\Program Files\ATAS X\书库" or picks a folder with the Browse button
  const target = path.join(root, 'Program Files', 'ATAS X', '书库')

  const result = m.changeDataDir(target, true)
  assert.equal(result.moved, true)
  assert.equal(result.needsRestart, true)
  assert.equal(m.getDataDir(), target)
  assert.ok(fs.existsSync(path.join(target, 'xiongmao.db')), 'the library was copied into the new folder')
  assert.ok(fs.existsSync(path.join(target, 'backups', 'xiongmao-2026-12-09.db')), 'backups were copied')
  assert.ok(fs.existsSync(path.join(target, 'covers', 'bk_1.png')), 'covers were copied')
  assert.ok(fs.existsSync(path.join(defaultData, 'xiongmao.db')), 'the original library is kept')
})

test('an empty target is refused instead of moving the library somewhere unexpected', async (t) => {
  const { defaultData } = sandbox(t)
  makeLibrary(defaultData)
  const m = await load()
  assert.throws(() => m.changeDataDir('   ', true), /没有选择文件夹/)
  assert.equal(m.getDataDir(), defaultData, 'the library stays where it is')
})

test('listDrives marks the drive the library is on and reports free space for each', async (t) => {
  sandbox(t)
  const m = await load()
  const drives = m.listDrives()
  assert.ok(drives.some((d) => d.letter === 'C:'), 'the C drive is listed')
  // The test library lives in the temp folder, which is on the C drive of this machine.
  const c = drives.find((d) => d.letter === 'C:')
  assert.equal(typeof c.free, 'number')
  assert.ok(c.free > 0 && c.total > 0, 'free and total space are reported')
  assert.ok(c.isCurrent === true, 'the drive holding the library is marked as current')
  assert.ok(drives.every((d) => d.letter !== d.letter.toUpperCase() || /^[A-Z]:$/.test(d.letter)), 'drive letters look like "C:"')
})

test.after(() => {
  hooks.deregister()
})
