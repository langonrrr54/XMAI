// Run with node --test tests/review-fallback.cjs (Node 22.15+).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

// Run the real writing pipeline against a local stub model, without opening an Electron window.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: 'data:text/javascript,export const app={getAppPath:()=>process.cwd()},safeStorage={}', shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})

const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}
function sse(res, text) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const piece of text.match(/.{1,4}/gs) || []) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}
const chatOk = (content) => ({ choices: [{ message: { content } }] })

const BODY = '陈舟推开殿门，风从长街尽头灌进来。他把半块虎符按在案上，等对面的人先开口。'
const REVIEW_ISSUES = JSON.stringify({ issues: [{ type: 'logic', severity: 'high', description: '对峙缺少动机', evidence: '等对面的人先开口', suggestion: '补一句动机' }] })
const REVIEW_CLEAN = JSON.stringify({ issues: [], score: 90 })

/**
 * Stub model. Requests are told apart by the model name, which the app picks per purpose:
 *   stream      → writer (chapter body)
 *   stub-planner→ chapter outline JSON
 *   stub-judge  → review JSON
 *   stub-writer → rewrite (fix) body
 * `mode` can be switched between runs to simulate failures.
 */
function startStub() {
  const state = { review: 'clean', fix: 'ok', judgeCalls: 0, fixCalls: 0 }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      if (body.stream) return sse(res, BODY)
      if (body.model === 'stub-planner') return reply(res, 200, chatOk(JSON.stringify({ chapters: [{ title: '虎符', goal: '交出虎符', beats: ['推门', '对峙', '交符'] }] })))
      const system = (body.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n')
      // Review and fixing both go to the judge model. A fix request asks for the places to change.
      const isFix = /指出.*修改的地方|original.*replacement/.test(system)
      if (body.model === 'stub-judge' || isFix) {
        if (isFix) {
          state.fixCalls++
          if (state.fix === 'fail') return reply(res, 500, { error: { message: 'stub failure' } })
          // A fix is a list of exact replacements; this one appends a sentence to the chapter's last paragraph.
          const lastLine = BODY.split('\n').pop()
          return reply(res, 200, chatOk(JSON.stringify({ edits: [{ original: lastLine, replacement: `${lastLine}他说完便把虎符推了过去。` }] })))
        }
        state.judgeCalls++
        if (state.review === 'fail') return reply(res, 500, { error: { message: 'stub failure' } })
        return reply(res, 200, chatOk(state.review === 'issues' ? REVIEW_ISSUES : REVIEW_CLEAN))
      }
      // summary / embedding / anything else: fail so each takes its own fallback path
      reply(res, 500, { error: { message: 'stub failure' } })
    })
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, state, base: `http://127.0.0.1:${server.address().port}` })))
}

async function setup(t, stub, models) {
  const db = await load('src/main/db/database.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const { bookRepo, chapterRepo, memoryRepo } = await load('src/main/db/repo.ts')
  const { writingRunner } = await load('src/main/pipeline/runner.ts')
  const { checkConsistency } = await load('src/main/memory/memoryService.ts')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-review-'))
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
    model: { baseUrl: stub.base, apiKey: 'test-key', models: { default: 'stub', ...models } },
    writing: { autoReview: true, consistencyCheck: true }
  })
  return { db, bookRepo, chapterRepo, memoryRepo, writingRunner, checkConsistency }
}

const reviewed = (c) => (c.reviewDoneAt || 0) > 0

test('review failure keeps chapters pending, writing continues, and the run-end pass reviews them', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { bookRepo, chapterRepo, memoryRepo, writingRunner, checkConsistency } = await setup(t, stub, {
    planner: 'stub-planner',
    judge: 'stub-judge'
  })
  bookRepo.create({ id: 'book', title: '审校降级测试', workType: 'novel', targetChapters: 3, wordsPerChapter: 100, styleProfile: null, concept: null })

  // Reviews fail during writing; the run-end pass succeeds once the judge recovers.
  // A review now runs several passes at once, and counts as failed only when every pass fails.
  // The judge recovers after the second chapter's review has failed, so the third chapter's review succeeds
  // as a whole and that chapter needs no run-end review.
  stub.state.review = 'fail'
  let recovered = false
  writingRunner.on('event', (e) => {
    if (e.phase === 'review-failed' && !recovered && e.message.includes('第 2 章')) {
      recovered = true
      stub.state.review = 'clean'
    }
  })
  await writingRunner.run('book', 1, 3, { autoReview: true, consistencyCheck: true })

  const chapters = chapterRepo.list('book', true)
  assert.deepEqual(chapters.map((c) => c.chapterNo), [1, 2, 3])
  assert.ok(chapters.every((c) => c.content.includes('陈舟')))
  // The failed reviews were logged, and the run-end pass then reviewed those chapters.
  for (const no of [1, 2]) assert.ok(memoryRepo.list('book').some((m) => m.content.includes(`第 ${no} 章审校未完成`)), `chapter ${no} review failure was logged`)
  assert.ok(!memoryRepo.list('book').some((m) => m.content.includes('第 3 章审校未完成')), 'the third review succeeded and was not logged as failed')
  assert.equal(reviewed(chapters[2]), true, 'the third chapter was reviewed while it was written')
  assert.ok(chapters.every(reviewed), 'run-end pass should mark every chapter reviewed')

  // Manual review from the editor must still surface a real failure.
  stub.state.review = 'fail'
  const failure = await checkConsistency('正文', '设定摘要', 'novel', 1).catch((e) => e)
  assert.match(failure.message, /第 1 章审校未完成/)
})

test('a failed automatic fix keeps the original text and does not stop writing', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { bookRepo, chapterRepo, memoryRepo, writingRunner } = await setup(t, stub, {
    planner: 'stub-planner',
    judge: 'stub-judge',
    writer: 'stub-writer'
  })
  bookRepo.create({ id: 'book', title: '修稿失败测试', workType: 'novel', targetChapters: 2, wordsPerChapter: 100, styleProfile: null, concept: null })

  stub.state.review = 'issues'
  stub.state.fix = 'fail'
  await writingRunner.run('book', 1, 2, { autoReview: true, consistencyCheck: true })

  const chapters = chapterRepo.list('book', true)
  assert.deepEqual(chapters.map((c) => c.chapterNo), [1, 2])
  assert.ok(stub.state.fixCalls >= 2, 'a fix should have been attempted for each chapter')
  // Original text is untouched and the chapters stay pending review for the run-end pass.
  assert.ok(chapters.every((c) => !c.content.includes('推了过去')))
  assert.ok(chapters.some((c) => memoryRepo.list('book').some((m) => m.content.includes(`第 ${c.chapterNo} 章自动修稿未完成`))))
  // The judge reports the same problems again in the run-end pass and the fix fails again.
  // A chapter whose problems are still in the text must NOT be marked as reviewed: it stays pending
  // so the writer can see it needs attention.
  assert.ok(chapters.every((c) => !reviewed(c)), 'chapters with unfixed problems stay pending review')
})

test('editing the text clears the reviewed mark; a successful review sets it', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { bookRepo, chapterRepo, writingRunner } = await setup(t, stub, { planner: 'stub-planner', judge: 'stub-judge' })
  bookRepo.create({ id: 'book', title: '审校标记测试', workType: 'novel', targetChapters: 1, wordsPerChapter: 100, styleProfile: null, concept: null })
  await writingRunner.run('book', 1, 1, { autoReview: true, consistencyCheck: true })

  const chapter = chapterRepo.getByNo('book', 1)
  assert.ok(reviewed(chapter), 'a clean review should mark the chapter reviewed')
  assert.equal(chapterRepo.pendingReview('book').length, 0)

  // Saving edited text through the same path the editor uses.
  chapterRepo.update(chapter.id, { content: `${chapter.content}（作者改了一句）` })
  const edited = chapterRepo.get(chapter.id)
  assert.equal(edited.reviewDoneAt, 0, 'editing the text should clear the reviewed mark')
  assert.equal(chapterRepo.pendingReview('book').length, 1)

  // A rewrite / de-AI adopt goes through upsert and must clear the mark as well.
  chapterRepo.markReviewed(chapter.id)
  assert.ok(reviewed(chapterRepo.get(chapter.id)))
  chapterRepo.upsert({ bookId: 'book', chapterNo: 1, volumeNo: 1, title: chapter.title, content: '改写后的正文', status: 'drafted' })
  assert.equal(chapterRepo.get(chapter.id).reviewDoneAt, 0)
  // Saving without changing the text keeps the mark.
  chapterRepo.markReviewed(chapter.id)
  chapterRepo.update(chapter.id, { title: '只改标题' })
  assert.ok(reviewed(chapterRepo.get(chapter.id)))
})
