// Run with node --test tests/review-mark-fix.cjs (Node 22.15+).
// What happens to the "reviewed" mark of a chapter that still has open problems, and to a summary
// that came back from the model almost empty?
// Seen in a real book: chapters 22 and 23 had been marked as reviewed, were reviewed again later, the review
// found problems, and the old mark stayed. The chapters page showed them as reviewed and counted two
// chapters too few as waiting for review. One chapter's summary was saved as a single comma, so that
// chapter had no memory.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

const ELECTRON_STUB = [
  'export const app={getAppPath:()=>process.cwd(),getPath:()=>process.cwd(),isReady:()=>true,isPackaged:false,on:()=>{},whenReady:async()=>{},quit:()=>{}};',
  'export const safeStorage={isEncryptionAvailable:()=>false};',
  'export const ipcMain={handle:(channel,fn)=>{globalThis.__xmHandlers.set(channel,fn)}};',
  'export const BrowserWindow=class{static getAllWindows(){return[]}};',
  'export const nativeTheme={themeSource:"system"};',
  'export const session={fromPartition:()=>({on:()=>{},webRequest:{onBeforeSendHeaders:()=>{},onHeadersReceived:()=>{}}})};',
  'export const dialog={};export const clipboard={};export const shell={};export const Menu={buildFromTemplate:()=>({})};',
  'export const net={request:()=>({on:()=>{},end:()=>{}})};'
].join('')
const call = (name, ...args) => globalThis.__xmHandlers.get(name)({}, ...args)
globalThis.__xmHandlers = new Map()

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: 'data:text/javascript,' + encodeURIComponent(ELECTRON_STUB), shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

const ISSUE = { type: 'logic', severity: 'high', description: '时刻对不上：22:59 到 23:41 是 42 分钟，正文却说九十五分钟', evidence: '', suggestion: '' }
const GOOD_SUMMARY = {
  summary: '沈一舟清点了箱子，一共一百二十箱，签字后离开。',
  keyEvents: ['清点箱子'],
  stateUpdates: [],
  facts: [],
  foreshadowPlanted: [],
  foreshadowResolved: [],
  nextHook: '',
  searchTerms: ['箱子']
}

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-markfix-'))
  process.env.XM_DATA_DIR = dir
  // Removed after the database has been closed (the later t.after callbacks run first)
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    delete process.env.XM_DATA_DIR
  })
  // A stand-in model. The review reports a problem or nothing (`mode`); each summary request is answered with
  // the next entry of `summaries` (a string is sent as it is, an object as JSON), then with a good summary
  const state = { mode: 'issues', summaries: [], summaryAsks: 0 }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw)
      const system = (body.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (system.includes('这一章的结尾写完了没有')) {
        return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ finished: true, reason: '' }) } }] }))
      }
      if (/指出.*修改的地方|original.*replacement/.test(system)) {
        // A fix that changes nothing: the problem stays
        return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ edits: [] }) } }] }))
      }
      if (body.model === 'stub-judge') {
        const reply = state.mode === 'issues' ? { issues: [ISSUE], score: 60 } : { issues: [], score: 95 }
        return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }))
      }
      if (body.model === 'stub-summarizer') {
        // After a chapter's summary is saved the app also refreshes the summary of the whole volume: that is a
        // different request, answered with plain text and not counted
        if (system.includes('卷') && !system.includes('本章')) {
          return res.end(JSON.stringify({ choices: [{ message: { content: '第一卷：沈一舟清点箱子。' } }] }))
        }
        const next = state.summaries[state.summaryAsks] ?? GOOD_SUMMARY
        state.summaryAsks++
        const content = typeof next === 'string' ? next : JSON.stringify(next)
        return res.end(JSON.stringify({ choices: [{ message: { content } }] }))
      }
      return res.end(JSON.stringify({ choices: [{ message: { content: '{}' } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))

  const db = await load('src/main/db/database.ts')
  // Stop the database before the task centre and the model server are closed, and before the folder goes
  t.after(() => db.closeDatabase())
  t.after(async () => {
    const { taskCenter } = await load('src/main/tasks.ts')
    for (const task of taskCenter.list().filter((x) => x.status === 'running')) {
      try { taskCenter.cancel(task.id) } catch { /* already finished */ }
    }
  })
  await db.initDatabase()
  const { saveSettings } = await load('src/main/settings.ts')
  saveSettings({
    model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'test-key', models: { default: 'stub', judge: 'stub-judge', summarizer: 'stub-summarizer', writer: 'stub-writer', embedding: '' } },
    writing: { autoReview: true, consistencyCheck: true, autoDeAi: false }
  })
  const ipc = await load('src/main/ipc/index.ts')
  ipc.registerIpc()
  const R = await load('src/main/db/repo.ts')
  const { taskCenter } = await load('src/main/tasks.ts')
  const book = await call('books:createBlank', { title: '审校标记修正', workType: 'novel', genre: '都市' })
  const text = Array.from({ length: 30 }, (_, i) => `沈一舟数了数箱子，这是第${i + 1}次清点，一共一百二十箱。`).join('')
  const chapter = R.chapterRepo.upsert({ bookId: book.id, chapterNo: 1, volumeNo: 1, title: '第一章', outline: '', content: text, status: 'drafted', summary: '' })
  const run = async (fn, ...args) => {
    const before = new Set(taskCenter.list().map((x) => x.id))
    await fn(...args)
    let task = null
    for (let i = 0; i < 800 && !task; i++) {
      task = taskCenter.list().find((x) => !before.has(x.id) && x.status !== 'running') || null
      if (!task) await new Promise((r) => setTimeout(r, 25))
    }
    assert.ok(task, 'the task finished')
    await new Promise((r) => setTimeout(r, 100))
    return task
  }
  return { R, book, chapter, state, run, call, dir, text }
}

test('a chapter that still has open problems loses its old "reviewed" mark when the start-up check runs', async (t) => {
  const { R, book, chapter } = await setup(t)
  // The state the real book was in: marked as reviewed, and an open problem on record
  R.chapterRepo.markReviewed(chapter.id)
  R.reviewIssueRepo.keep(book.id, 1, 'sig-a', [ISSUE], [], new Map())
  assert.equal(R.chapterRepo.pendingReview(book.id).length, 0, 'before the check the chapter does not count as waiting for review')

  const fixed = R.chapterRepo.fixReviewedMarks(book.id)

  assert.deepEqual(fixed, [1], 'the chapter is corrected')
  assert.equal(R.chapterRepo.get(chapter.id).reviewDoneAt || 0, 0, 'the mark is gone')
  assert.equal(R.chapterRepo.pendingReview(book.id).length, 1, 'the chapter counts as waiting for review')
  assert.deepEqual(R.chapterRepo.fixReviewedMarks(book.id), [], 'running the check again changes nothing')
})

test('a chapter with no open problems keeps its "reviewed" mark when the check runs', async (t) => {
  const { R, book, chapter } = await setup(t)
  R.chapterRepo.markReviewed(chapter.id)
  assert.deepEqual(R.chapterRepo.fixReviewedMarks(book.id), [])
  assert.ok((R.chapterRepo.get(chapter.id).reviewDoneAt || 0) > 0, 'the mark stays')
})

test('the review button on the chapter page takes the "reviewed" mark off a chapter it just found problems in', async (t) => {
  const { R, book, chapter, state, run, call, text } = await setup(t)
  R.chapterRepo.markReviewed(chapter.id)

  state.mode = 'issues'
  const task = await run(call, 'chapters:check', chapter.id)

  assert.equal(task.status, 'done', 'the review finished: ' + (task.error || ''))
  assert.ok((task.result || []).length > 0, 'the review reported the problem')
  assert.equal(R.chapterRepo.get(chapter.id).reviewDoneAt || 0, 0, 'the chapter is waiting for review again')

  // The model says the chapter is clean now, but the text has not changed: a problem on record cannot have
  // gone away by itself, so it is kept and the chapter stays waiting for review (nothing is waved through)
  state.mode = 'clean'
  await run(call, 'chapters:check', chapter.id)
  assert.equal(R.chapterRepo.get(chapter.id).reviewDoneAt || 0, 0, 'an unchanged text with a problem on record is still waiting for review')

  // The text is changed and the review is clean: now the chapter is marked as reviewed
  R.chapterRepo.update(chapter.id, { content: text.replace('一百二十箱', '一百三十箱') })
  await run(call, 'chapters:check', chapter.id)
  assert.ok((R.chapterRepo.get(chapter.id).reviewDoneAt || 0) > 0, 'a clean review of the changed text marks the chapter as reviewed')
  assert.equal(R.reviewIssueRepo.open(book.id, 1).length, 0, 'the old problem is closed')
})

test('what counts as a usable summary', async () => {
  const { usefulSummary } = await load('src/main/memory/memoryService.ts')
  const content = '沈一舟数了数箱子，一共一百二十箱。'.repeat(40)
  assert.equal(usefulSummary(',', content), false, 'a lone comma is not a summary')
  assert.equal(usefulSummary('', content), false, 'an empty string is not a summary')
  assert.equal(usefulSummary('沈一舟清点了箱子，一共一百二十箱，签字后离开。', content), true, 'a real summary is')
  assert.equal(usefulSummary('很短', '开头两句。'), true, 'a very short chapter does not need a long summary')
})

test('an almost empty summary is not saved: the model is asked again, and the second answer is used', async (t) => {
  const { R, book, chapter, state, run, call } = await setup(t)
  state.summaries = [JSON.stringify({ summary: ',', keyEvents: [], stateUpdates: [], facts: [], foreshadowPlanted: [], foreshadowResolved: [], nextHook: '', searchTerms: [] })]

  const task = await run(call, 'chapters:summarize', chapter.id)

  assert.equal(task.status, 'done', 'writing the memory finished: ' + (task.error || ''))
  assert.equal(state.summaryAsks, 2, 'the empty answer was not accepted, so the model was asked a second time')
  const saved = R.chapterRepo.get(chapter.id)
  assert.equal(saved.summary, GOOD_SUMMARY.summary, 'the second answer is what was saved')
  assert.deepEqual(saved.keyEvents, GOOD_SUMMARY.keyEvents)
})

test('a chapter whose saved summary is empty gets its memory written at start-up', async (t) => {
  const { R, book, chapter, state } = await setup(t)
  R.chapterRepo.update(chapter.id, { summary: ',' })
  const { fillMissingSummaries } = await load('src/main/memory/memoryService.ts')

  const filled = await fillMissingSummaries(book, { isWriting: () => false })

  assert.deepEqual(filled, [1], 'the chapter was filled in')
  assert.equal(state.summaryAsks, 1, 'one summary request was made')
  assert.equal(R.chapterRepo.get(chapter.id).summary, GOOD_SUMMARY.summary, 'the chapter now has a summary')
  // Nothing left to do the next time
  assert.deepEqual(await fillMissingSummaries(book, { isWriting: () => false }), [])
  assert.equal(state.summaryAsks, 1, 'no further request was made')
})

test('a chapter that is being written, or whose summary is fine, is left alone at start-up', async (t) => {
  const { R, book, chapter, state } = await setup(t)
  const { fillMissingSummaries } = await load('src/main/memory/memoryService.ts')
  const other = R.chapterRepo.upsert({ bookId: book.id, chapterNo: 2, volumeNo: 1, title: '第二章', outline: '', content: '正文。'.repeat(300), status: 'drafted', summary: '' })

  const filled = await fillMissingSummaries(book, { isWriting: (no) => no === 2 })

  assert.deepEqual(filled, [1], 'only the chapter that is not being written was filled in')
  assert.equal(state.summaryAsks, 1)
  assert.equal(R.chapterRepo.get(other.id).summary, '', 'the chapter being written was not touched')
})

test('when the model keeps answering with an empty summary, a summary is made from the text itself', async (t) => {
  const { R, book, chapter, state } = await setup(t)
  R.chapterRepo.update(chapter.id, { summary: ',' })
  state.summaries = [
    JSON.stringify({ summary: ',', keyEvents: [], stateUpdates: [], facts: [], foreshadowPlanted: [], foreshadowResolved: [], nextHook: '', searchTerms: [] }),
    JSON.stringify({ summary: '', keyEvents: [], stateUpdates: [], facts: [], foreshadowPlanted: [], foreshadowResolved: [], nextHook: '', searchTerms: [] }),
    JSON.stringify({ summary: '.', keyEvents: [], stateUpdates: [], facts: [], foreshadowPlanted: [], foreshadowResolved: [], nextHook: '', searchTerms: [] }),
    JSON.stringify({ summary: '', keyEvents: [], stateUpdates: [], facts: [], foreshadowPlanted: [], foreshadowResolved: [], nextHook: '', searchTerms: [] })
  ]
  const { fillMissingSummaries } = await load('src/main/memory/memoryService.ts')

  const filled = await fillMissingSummaries(book, { isWriting: () => false })

  // The app has always done this: when the model cannot be made to answer, the start of the text itself is
  // saved as the summary, so that the chapter is not left without any memory at all
  assert.deepEqual(filled, [1], 'the chapter was filled in from its own text')
  // Two empty answers in a row: the fallback is used at once. Its result is a usable summary, so there is no second attempt
  assert.equal(state.summaryAsks, 2, 'asked twice, then the text itself was used')
  const saved = R.chapterRepo.get(chapter.id).summary
  assert.ok(saved.length > 20 && saved.startsWith('沈一舟'), 'the fallback summary starts with the chapter text')
})

