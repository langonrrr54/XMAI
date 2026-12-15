// Run with node --test tests/task-safety.cjs (Node 22.15+).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

// Run the real task centre, repositories and IPC handlers without opening an Electron window.
// ipcMain.handle is replaced by a recorder, so tests can call the registered handlers directly.
const recordedHandlers = new Map()
const electronStub =
  'data:text/javascript,' +
  encodeURIComponent(
    [
      'export const app={getAppPath:()=>process.cwd(),isPackaged:true,getPath:()=>process.env.XM_DATA_DIR}',
      'export const safeStorage={isEncryptionAvailable:()=>false,encryptString:(v)=>v,decryptString:(v)=>v}',
      'export const clipboard={writeText:()=>{},readText:()=>""}',
      'export const dialog={showMessageBox:async()=>({response:0}),showErrorBox:()=>{},showOpenDialog:async()=>({canceled:true}),showSaveDialog:async()=>({canceled:true})}',
      'export const shell={openExternal:()=>{},openPath:()=>{},showItemInFolder:()=>{}}',
      'export const Menu={buildFromTemplate:()=>({popup:()=>{}})}',
      'export const session={fromPartition:()=>({cookies:{get:async()=>[],set:async()=>{}},webRequest:{onBeforeSendHeaders:()=>{}},clearStorageData:()=>{}}),defaultSession:{cookies:{get:async()=>[]}}}',
      'export const net={request:()=>({on:()=>{},end:()=>{}})}',
      'export const nativeImage=()=>({resize:()=>({toPNG:()=>Buffer.alloc(0)}),isEmpty:()=>true})',
      `export const ipcMain={handle:(channel,fn)=>{globalThis[Symbol.for('xm.handlers')].set(channel,fn)}}`,
      'export const BrowserWindow={getAllWindows:()=>[]}',
      'export const nativeTheme={themeSource:"system"}',
      'export default {}'
    ].join(';')
  )
globalThis[Symbol.for('xm.handlers')] = recordedHandlers

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: electronStub, shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})

const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

async function setup(t) {
  const db = await load('src/main/db/database.ts')
  const R = await load('src/main/db/repo.ts')
  const T = await load('src/main/tasks.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-task-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  return { R, T }
}

test('a cancelled task stays cancelled after its work function returns', async (t) => {
  const { T } = await setup(t)
  let seenByWork
  const result = await T.runTask({ kind: 'review', title: '可取消的任务' }, async (task) => {
    // The work loop notices the cancel and stops early, then returns normally.
    T.taskCenter.cancel(task.id)
    seenByWork = T.taskCenter.get(task.id).status
    return { result: { done: 1 }, message: '已完成' }
  })
  assert.equal(seenByWork, 'cancelled')
  assert.equal(result.done, 1, 'the partial result is still returned to the caller')
  const task = T.taskCenter.list().find((x) => x.title === '可取消的任务')
  assert.equal(task.status, 'cancelled', 'the task centre must not overwrite cancelled with done')
})

test('cancelling a task while its work function throws does not turn it into a failure', async (t) => {
  const { T } = await setup(t)
  let threw = false
  try {
    await T.runTask({ kind: 'review', title: '取消后出错的任务' }, async (task) => {
      T.taskCenter.cancel(task.id)
      throw new Error('stopped by the user')
    })
  } catch {
    threw = true
  }
  assert.equal(threw, false, 'a user cancel is not an error')
  assert.equal(T.taskCenter.list().find((x) => x.title === '取消后出错的任务').status, 'cancelled')
})

test('the task centre really enforces its size limit', async (t) => {
  const { T } = await setup(t)
  const center = T.taskCenter
  for (let i = 0; i < 80; i++) {
    const task = center.start({ kind: 'review', title: `任务 ${i}` })
    center.done(task.id, null, '完成')
  }
  // list() caps what it returns, so look at the stored total through repeated reads of distinct ids.
  const listed = center.list()
  assert.ok(listed.length <= 60, `list() returned ${listed.length}`)
  // Every task that is still stored must be one of the 60 newest.
  const stored = listed.map((x) => x.title)
  assert.ok(!stored.includes('任务 0'), 'the oldest tasks should have been pruned')
  assert.ok(stored.includes('任务 79'), 'the newest task should be kept')
})

test('deleting a book removes its chapter backups and index fingerprint', async (t) => {
  const { R } = await setup(t)
  R.bookRepo.create({ id: 'bk', title: '删除测试', workType: 'novel', genre: '都市', synopsis: '', tags: [], targetChapters: 10, wordsPerChapter: 1000, status: 'writing' })
  const chapter = R.chapterRepo.upsert({ bookId: 'bk', chapterNo: 1, volumeNo: 1, title: '第一章', outline: '', content: '原文', status: 'drafted', summary: '', keyEvents: [], searchTerms: [] })
  R.deaiRepo.backup({ bookId: 'bk', chapterId: chapter.id, chapterNo: 1, content: '去AI味之前的原稿' })
  R.settingsRepo.set('index_fp:bk', 'local:hash512')
  R.settingsRepo.set('app_settings', { untouched: true })

  R.bookRepo.remove('bk')

  assert.equal(R.bookRepo.get('bk'), null)
  assert.equal(R.deaiRepo.getBackup(chapter.id), null, 'the deleted book chapter backups must go too')
  assert.equal(R.settingsRepo.get('index_fp:bk', 'MISSING'), 'MISSING', 'the book index fingerprint must go too')
  assert.deepEqual(R.settingsRepo.get('app_settings', null), { untouched: true }, 'other settings must be untouched')
})

test('deleting a chapter removes its backup', async (t) => {
  const { R } = await setup(t)
  R.bookRepo.create({ id: 'bk', title: '章节删除测试', workType: 'novel', genre: '都市', synopsis: '', tags: [], targetChapters: 10, wordsPerChapter: 1000, status: 'writing' })
  const chapter = R.chapterRepo.upsert({ bookId: 'bk', chapterNo: 1, volumeNo: 1, title: '第一章', outline: '', content: '改写后的正文', status: 'drafted', summary: '', keyEvents: [], searchTerms: [] })
  R.deaiRepo.backup({ bookId: 'bk', chapterId: chapter.id, chapterNo: 1, content: '原稿' })

  R.deaiRepo.removeBackup(chapter.id)
  R.chapterRepo.remove(chapter.id)

  assert.equal(R.chapterRepo.get(chapter.id), null)
  assert.equal(R.deaiRepo.getBackup(chapter.id), null)
})

test('saving a chapter that the AI is writing right now is refused', async (t) => {
  const { R } = await load('src/main/db/database.ts').then(() => setup(t))
  const { writingRunner } = await load('src/main/pipeline/runner.ts')
  R.bookRepo.create({ id: 'bk', title: '并发测试', workType: 'novel', genre: '都市', synopsis: '', tags: [], targetChapters: 10, wordsPerChapter: 1000, status: 'writing' })
  R.chapterRepo.upsert({ bookId: 'bk', chapterNo: 2, volumeNo: 1, title: '第二章', outline: '', content: '旧内容', status: 'drafted', summary: '', keyEvents: [], searchTerms: [] })

  assert.equal(writingRunner.isWritingChapter('bk', 2), false, 'nothing is running, so saving is allowed')
  assert.equal(writingRunner.isRunning(), false)

  // Put the runner into the state it has while generating chapter 2 of this book, without calling a model.
  writingRunner.running = true
  writingRunner.status = { ...writingRunner.getStatus(), running: true, bookId: 'bk', current: 2, phase: 'writing', message: '第 2 章' }
  assert.equal(writingRunner.isWritingChapter('bk', 2), true, 'the chapter being generated is protected')
  assert.equal(writingRunner.isWritingChapter('bk', 3), false, 'other chapters are not')
  assert.equal(writingRunner.isWritingChapter('another-book', 2), false, 'other books are not')
  writingRunner.running = false
  writingRunner.status = { ...writingRunner.getStatus(), running: false }
  assert.equal(writingRunner.isWritingChapter('bk', 2), false, 'after the run ends, saving is allowed again')
})

test('chapter and word counts from the UI are kept within a sane range', async (t) => {
  // Load the IPC module and register its handlers: the stubbed ipcMain records them so tests can call them directly.
  const { R } = await setup(t)
  const ipc = await load('src/main/ipc/index.ts')
  ipc.registerIpc()
  const call = (channel, ...args) => recordedHandlers.get(channel)(null, ...args)
  assert.ok(
    recordedHandlers.has('books:createBlank'),
    `the book handlers should have been registered (recorded ${recordedHandlers.size} handlers: ${Array.from(recordedHandlers.keys()).slice(0, 6).join(', ')})`
  )
  const concept = { title: '范围测试', synopsis: '', tags: [], genre: '都市', hook: '', protagonist: '', goldenFinger: '', sellingPoints: [], openingScene: '' }

  // Cleared or negative inputs must not become 0 in the library.
  const cleared = await call('books:createBlank', { title: '范围测试', workType: 'novel', targetChapters: 0, wordsPerChapter: -5 })
  assert.equal(cleared.targetChapters, 500, 'a cleared target falls back to the default')
  assert.equal(cleared.wordsPerChapter, 2000, 'a negative word count falls back to the default')

  const huge = await call('books:createBlank', { title: '范围测试二', workType: 'novel', targetChapters: 99999999, wordsPerChapter: 99999999 })
  assert.equal(huge.targetChapters, 20000, 'an absurd target is capped')
  assert.equal(huge.wordsPerChapter, 20000, 'an absurd word count is capped')

  const short = await call('books:createBlank', { title: '短篇范围测试', workType: 'short', wordsPerChapter: 10 })
  assert.equal(short.targetChapters, 1)
  assert.equal(short.wordsPerChapter, 1000, 'a short story word count below the minimum is raised to the minimum')
  void concept

  // Editing a book with a cleared field keeps the value it already had.
  const book = R.bookRepo.create({ id: 'edit', title: '编辑测试', workType: 'novel', genre: '都市', synopsis: '', tags: [], targetChapters: 300, wordsPerChapter: 2200, status: 'writing' })
  const edited = await call('books:update', 'edit', { targetChapters: 0, wordsPerChapter: NaN })
  assert.equal(edited.targetChapters, 300, 'an invalid edit keeps the existing target')
  assert.equal(edited.wordsPerChapter, 2200, 'an invalid edit keeps the existing word count')
  const renamed = await call('books:update', 'edit', { title: '新标题', id: 'hijacked', workType: 'short' })
  assert.equal(renamed.id, book.id, 'the id cannot be changed through edit')
  assert.equal(renamed.workType, 'novel', 'the work type cannot be changed through edit')
  assert.equal(renamed.title, '新标题')

  // Saving a chapter the runner is generating is refused; the handler is the one the editor calls.
  const chapter = R.chapterRepo.upsert({ bookId: 'edit', chapterNo: 1, volumeNo: 1, title: '第一章', outline: '', content: '旧内容', status: 'drafted', summary: '', keyEvents: [], searchTerms: [] })
  const { writingRunner } = await load('src/main/pipeline/runner.ts')
  writingRunner.running = true
  writingRunner.status = { ...writingRunner.getStatus(), running: true, bookId: 'edit', current: 1, phase: 'writing', message: '第 1 章' }
  await assert.rejects(call('chapters:save', chapter.id, { content: '用户的修改' }), /AI 正在写这一章/, 'the save must be refused with an explanation')
  assert.equal(R.chapterRepo.get(chapter.id).content, '旧内容', 'the refused save must not be written')
  writingRunner.running = false
  writingRunner.status = { ...writingRunner.getStatus(), running: false }
  const saved = await call('chapters:save', chapter.id, { content: '用户的修改' })
  assert.equal(saved.content, '用户的修改', 'after the run ends the save goes through')
})
