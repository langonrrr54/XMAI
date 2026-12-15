// Run with node --test tests/interrupted-writing.cjs (Node 22.15+).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

// When writing a chapter is cut short (connection dropped, stopped, paused), the text already written
// must be kept as a draft. Runs the real writing flow against a local stand-in model.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: 'data:text/javascript,export const app={getAppPath:()=>process.cwd()},safeStorage={}', shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

const SENTENCE = '陈舟把最后一车灰倒进坑里，天刚蒙蒙亮，营地的人还在睡。'

/**
 * Stand-in model. The chapter body arrives one sentence at a time, and then the connection is cut
 * without a proper end of stream, the way a dropped network looks.
 */
function startStub(piecesBeforeCut, paceMs) {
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
      if (!body.stream) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        return res.end('{}')
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      let sent = 0
      const step = () => {
        if (sent >= piecesBeforeCut) {
          req.socket.destroy()
          return
        }
        const ok = res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: SENTENCE } }] })}\n\n`)
        sent++
        if (ok) setTimeout(step, paceMs)
        else res.once('drain', () => setTimeout(step, paceMs))
      }
      step()
    })
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, base: `http://127.0.0.1:${server.address().port}` })))
}

async function setup(t, stub) {
  const db = await load('src/main/db/database.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const R = await load('src/main/db/repo.ts')
  const { writingRunner } = await load('src/main/pipeline/runner.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-interrupted-'))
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
    model: { baseUrl: stub.base, apiKey: 'test-key', models: { default: 'stub', planner: 'stub-planner', writer: 'stub-writer', embedding: '' } },
    writing: { autoReview: false, consistencyCheck: false, autoDeAi: false }
  })
  R.bookRepo.create({ id: 'book', title: '断线测试', workType: 'novel', genre: '都市', synopsis: '', tags: [], targetChapters: 1, wordsPerChapter: 2000, status: 'writing' })
  R.outlineRepo.upsertChapter({ bookId: 'book', seq: 1, title: '扫灰的人', goal: '扫地', beats: ['倒灰'], status: 'done' })
  return { ...R, writingRunner }
}

const guarded = (promise, ms, label) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${label}: still running after ${ms} ms`)), ms))])

test('when the connection drops mid-chapter, writing stops promptly and the text already written is kept as a draft', async (t) => {
  const stub = await startStub(10, 150)
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { chapterRepo, writingRunner } = await setup(t, stub)
  const events = []
  writingRunner.on('event', (e) => {
    if (e.type === 'error') events.push(String(e.message))
  })

  await guarded(writingRunner.run('book', 1, 1, {}).catch(() => undefined), 20000, 'writing')

  const chapter = chapterRepo.getByNo('book', 1)
  assert.ok(chapter, 'the chapter exists in the library')
  assert.equal(chapter.status, 'planned', 'it is kept as a draft, not marked as finished')
  assert.equal(chapter.content, SENTENCE.repeat(10), 'exactly the text that arrived before the cut is kept')
  assert.ok(events.some((m) => m.includes('已存为草稿')), 'the writer is told that the text was saved')
})

test('even a very short start is kept, and writing does not hang', async (t) => {
  const stub = await startStub(2, 150)
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { chapterRepo, writingRunner } = await setup(t, stub)

  const started = Date.now()
  await guarded(writingRunner.run('book', 1, 1, {}).catch(() => undefined), 20000, 'writing')

  assert.ok(Date.now() - started < 15000, 'writing stops soon after the cut instead of waiting for the request timeout')
  assert.equal(chapterRepo.getByNo('book', 1)?.content, SENTENCE.repeat(2), 'the few characters written before the cut are kept')
})

test('a draft is never allowed to overwrite a chapter that already has a finished text', async (t) => {
  const stub = await startStub(4, 100)
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { chapterRepo, writingRunner } = await setup(t, stub)
  const finished = '这是一章已经写好的正文，共一百多字。'.repeat(6)
  chapterRepo.upsert({ bookId: 'book', chapterNo: 1, title: '扫灰的人', outline: '', content: finished, status: 'reviewed' })

  await guarded(writingRunner.run('book', 1, 1, {}).catch(() => undefined), 20000, 'writing')

  assert.equal(chapterRepo.getByNo('book', 1).content, finished, 'the finished chapter is left untouched')
  assert.equal(chapterRepo.getByNo('book', 1).status, 'reviewed')
})

test('the periodic draft save grows with the text and does not shrink it', async (t) => {
  const { chapterRepo, writingRunner } = await setup(t, { base: 'http://127.0.0.1:1' })
  const save = writingRunner.savePartial.bind(writingRunner)
  assert.equal(save('book', 1, '短'), 0, 'a couple of characters are not worth a draft yet')
  assert.ok(save('book', 1, SENTENCE) > 0, 'a real start is saved')
  const first = chapterRepo.getByNo('book', 1).content
  assert.ok(save('book', 1, SENTENCE + SENTENCE) > first.length, 'a longer text replaces the draft')
  const longer = chapterRepo.getByNo('book', 1).content
  assert.equal(save('book', 1, SENTENCE), 0, 'a shorter text does not replace a longer draft')
  assert.equal(chapterRepo.getByNo('book', 1).content, longer)
})

test.after(() => {
  hooks.deregister()
})
