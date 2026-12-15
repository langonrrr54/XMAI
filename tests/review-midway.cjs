// Run with node --test tests/review-midway.cjs (Node 22.15+).
// When many chapters are written in one go, the chapters whose review did not pass must not wait until
// the very end: every ten chapters the app reviews the pending ones before writing on. Runs the real
// writing flow against a local stand-in model.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: 'data:text/javascript,export const app={getAppPath:()=>process.cwd()},safeStorage={}', shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

const reply = (res, body) => {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ choices: [{ message: { content: body } }] }))
}
const ISSUE = { type: 'logic', severity: 'medium', description: '这一段说不通', evidence: '', suggestion: '改一下' }

/** Stand-in model. Writes a short chapter body; the review always finds a problem that cannot be fixed. */
function startStub() {
  const state = { reviews: 0 }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      let body = {}
      try {
        body = raw ? JSON.parse(raw) : {}
      } catch {
        /* not JSON */
      }
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '沈一舟把档案放进箱子，天已经黑了。' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '他数了一遍，一共十二箱，一箱都不少。' } }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      const system = (body.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n')
      if (/指出.*修改的地方|original.*replacement/.test(system)) {
        // Nothing can be fixed by a small change
        return reply(res, JSON.stringify({ edits: [] }))
      }
      if (/责任编辑/.test(system)) {
        state.reviews++
        return reply(res, JSON.stringify({ issues: [ISSUE], score: 60 }))
      }
      // Planning and summaries
      if (/细纲/.test(system)) {
        return reply(res, JSON.stringify({ chapters: Array.from({ length: 5 }, (_, i) => ({ title: `第${i + 1}节`, goal: '继续查档案', beats: ['翻档案'] })) }))
      }
      return reply(res, JSON.stringify({ summary: '沈一舟继续清点档案。', keyEvents: [], stateUpdates: [], facts: [], foreshadowPlanted: [], foreshadowResolved: [], nextHook: '', searchTerms: [] }))
    })
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, state, base: `http://127.0.0.1:${server.address().port}` })))
}

async function setup(t, stub) {
  const db = await load('src/main/db/database.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const R = await load('src/main/db/repo.ts')
  const { writingRunner } = await load('src/main/pipeline/runner.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-midway-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  saveSettings({
    model: { baseUrl: stub.base, apiKey: 'test-key', models: { default: 'stub', planner: 'stub', judge: 'stub', writer: 'stub', embedding: '' } },
    writing: { autoReview: true, consistencyCheck: true, autoDeAi: false }
  })
  R.bookRepo.create({ id: 'book', title: '中途补审测试', workType: 'novel', genre: '都市', synopsis: '', tags: [], targetChapters: 40, wordsPerChapter: 100 })
  return { ...R, writingRunner }
}

const finish = (promise, ms) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`still running after ${ms} ms`)), ms))])

test('while many chapters are written, pending chapters are reviewed again every ten chapters', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { chapterRepo, writingRunner } = await setup(t, stub)
  const passes = []
  writingRunner.on('event', (e) => {
    if (e.type === 'log' && /正在补审/.test(e.message)) passes.push(chapterRepo.last('book')?.chapterNo)
  })
  await finish(writingRunner.run('book', 1, 12, { untilComplete: false }), 120000)

  // One review pass while writing (after chapter 10) and one at the end of the run
  assert.equal(passes.length, 2, 'the pending chapters are reviewed once while writing and once at the end')
  assert.equal(passes[0], 10, 'the midway review runs right after the tenth chapter, before the eleventh is written')
  assert.equal(passes[1], 12, 'the final review pass runs after the last chapter')
  // Every chapter found a problem that could not be fixed, so none of them is marked as reviewed
  assert.equal(chapterRepo.pendingReview('book').length, 12)
})

test('stopping while the midway review is running does not go on to write the next chapter', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { chapterRepo, writingRunner } = await setup(t, stub)
  // Stop as soon as the midway review of the tenth chapter begins
  writingRunner.on('event', (e) => {
    if (e.type === 'log' && /正在补审/.test(e.message)) writingRunner.stop()
  })
  await finish(writingRunner.run('book', 1, 12, { untilComplete: false }), 120000)

  const written = chapterRepo.list('book', true).filter((c) => c.content.trim()).map((c) => c.chapterNo)
  assert.equal(written.length, 10, 'ten chapters are written and no more after the stop')
  assert.equal(Math.max(...written), 10, 'no chapter is written after the stop')
  assert.equal(writingRunner.isRunning(), false, 'the run has ended')
})
