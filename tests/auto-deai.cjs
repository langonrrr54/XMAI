// Run with node --test tests/auto-deai.cjs (Node 22.15+).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

// Run the real writing pipeline against a local stub model and check the automatic de-AI step,
// without opening an Electron window and without any real model call.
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

const DRAFT = '他眼中闪过一丝复杂，嘴角勾起一抹弧度。他深吸一口气，把虎符按在案上。'
const REWRITTEN = '他没接话，拇指在虎符缺掉的那一角上蹭了两下，才按到案上。'
const REVIEW_CLEAN = JSON.stringify({ issues: [], score: 90 })

/**
 * Stub model. Streaming requests are the chapter body and then the de-AI rewrite, in that order;
 * everything else is told apart by the model name the app picks for that purpose.
 */
function startStub() {
  const state = { deai: 'ok', streamCalls: 0, deaiRequests: [], reviewTexts: [], streamPrompts: [], outlineConflict: null }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      if (body.stream) {
        state.streamCalls++
        const system = (body.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n')
        state.streamPrompts.push((body.messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n'))
        // The app asks for a continuation when the draft comes out short. Answer with nothing,
        // so the test sees the draft as written (the continuation itself has its own behaviour).
        if (system.includes('紧接着往下写')) return sse(res, '')
        // The rewrite request is the one whose instructions mention removing AI traces.
        if (system.includes('AI 写出来的痕迹')) {
          state.deaiRequests.push({ system, user: (body.messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n') })
          if (state.deai === 'fail') return reply(res, 500, { error: { message: 'stub failure' } })
          if (state.deai === 'same') return sse(res, DRAFT)
          return sse(res, REWRITTEN)
        }
        return sse(res, DRAFT)
      }
      if (body.model === 'stub-planner') return reply(res, 200, chatOk(JSON.stringify({ chapters: [{ title: '虎符', goal: '交出虎符', beats: ['推门', '对峙', '交符'] }] })))
      if (body.model === 'stub-judge') {
        const user = (body.messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n')
        // The outline check before writing: asked about "核心设定" and "细纲"
        if (state.outlineConflict && /核心设定/.test(user) && /细纲/.test(user)) {
          return reply(res, 200, chatOk(JSON.stringify({ conflicts: [state.outlineConflict] })))
        }
        state.reviewTexts.push(user)
        return reply(res, 200, chatOk(REVIEW_CLEAN))
      }
      reply(res, 500, { error: { message: 'stub failure' } })
    })
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, state, base: `http://127.0.0.1:${server.address().port}` })))
}

async function setup(t, stub, writing) {
  const db = await load('src/main/db/database.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const R = await load('src/main/db/repo.ts')
  const { writingRunner } = await load('src/main/pipeline/runner.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-deai-'))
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
    model: { baseUrl: stub.base, apiKey: 'test-key', models: { default: 'stub', planner: 'stub-planner', judge: 'stub-judge', writer: 'stub-writer' } },
    writing: { autoReview: true, consistencyCheck: true, ...writing }
  })
  R.bookRepo.create({ id: 'book', title: '去AI味测试', workType: 'novel', targetChapters: 1, wordsPerChapter: 100, styleProfile: null, concept: null })
  return { ...R, writingRunner }
}

test('after writing, the AI traces are removed automatically, the original is backed up, and the chapter is marked', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { chapterRepo, deaiRepo, writingRunner } = await setup(t, stub, {})
  await writingRunner.run('book', 1, 1, { autoReview: true, consistencyCheck: true })

  const chapter = chapterRepo.getByNo('book', 1)
  assert.equal(stub.state.deaiRequests.length, 1, 'one rewrite request is made for the chapter')
  assert.equal(chapter.content, REWRITTEN, 'the chapter holds the rewritten text')
  assert.equal((chapter.deaiDoneAt || 0) > 0, true, 'the chapter is marked as de-AI processed')
  assert.equal(deaiRepo.getBackup(chapter.id)?.content, DRAFT, 'the original draft is backed up and can be restored')
  // The rewrite is told what to fix and is given the draft.
  assert.match(stub.state.deaiRequests[0].system, /像真人写的/)
  assert.ok(stub.state.deaiRequests[0].user.includes(DRAFT), 'the draft is sent to be rewritten')
  // The rewrite runs before the review, so what the review reads is the final text (a rewrite after the review
  // could undo a fix or open a new inconsistency that nobody would check). The ending check comes before the
  // rewrite on purpose, so only the review requests are looked at here
  const reviews = stub.state.reviewTexts.filter((text) => text.includes('【待审章节正文】'))
  assert.ok(reviews.length > 0, 'the chapter is reviewed')
  assert.ok(reviews.every((text) => text.includes(REWRITTEN)), 'the review reads the rewritten text')
  assert.ok(reviews.every((text) => !text.includes(DRAFT)), 'not the original draft')
})

test('a failed rewrite keeps the written chapter unchanged', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { chapterRepo, deaiRepo, writingRunner } = await setup(t, stub, {})
  stub.state.deai = 'fail'
  const phases = []
  writingRunner.on('event', (e) => phases.push(e.phase))
  await writingRunner.run('book', 1, 1, { autoReview: true, consistencyCheck: true })

  const chapter = chapterRepo.getByNo('book', 1)
  assert.equal(chapter.content, DRAFT, 'the original chapter is kept')
  assert.equal((chapter.deaiDoneAt || 0) > 0, false, 'the chapter is not marked as processed')
  assert.equal(deaiRepo.getBackup(chapter.id), null, 'nothing is backed up when nothing changed')
  assert.ok(phases.includes('deai-failed'), 'the failure is reported')
})

test('when the rewrite brings no change, the chapter is left as written', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { chapterRepo, deaiRepo, writingRunner } = await setup(t, stub, {})
  stub.state.deai = 'same'
  await writingRunner.run('book', 1, 1, { autoReview: true, consistencyCheck: true })

  const chapter = chapterRepo.getByNo('book', 1)
  assert.equal(chapter.content, DRAFT)
  assert.equal(deaiRepo.getBackup(chapter.id), null, 'no backup is made when the text did not change')
})

test('the automatic rewrite can be switched off in the writing settings', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { chapterRepo, writingRunner } = await setup(t, stub, { autoDeAi: false })
  await writingRunner.run('book', 1, 1, { autoReview: true, consistencyCheck: true })

  assert.equal(stub.state.deaiRequests.length, 0, 'no rewrite request is made')
  assert.equal(chapterRepo.getByNo('book', 1).content, DRAFT)
})

test('before writing, an outline step that contradicts the book rules is rewritten, and the chapter is written from the rewritten step', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { outlineRepo, bibleRepo, writingRunner } = await setup(t, stub, {})
  bibleRepo.upsert({ bookId: 'book', kind: 'rule', name: '硬设定', content: '对峙时任何人不得拔剑。' })
  // The planned steps are 推门 / 对峙 / 交符; the check says "对峙" contradicts the rule
  stub.state.outlineConflict = { beat: '对峙', rule: '对峙时任何人不得拔剑。', why: '拔剑对峙违反设定', replacement: '隔案对峙' }

  await writingRunner.run('book', 1, 1, { autoReview: true, consistencyCheck: true })

  assert.deepEqual(outlineRepo.chapters('book')[0].beats, ['推门', '隔案对峙', '交符'], 'the rewritten step is saved with the outline, the others stay')
  assert.ok(stub.state.streamPrompts.some((p) => p.includes('隔案对峙')), 'the writer is given the rewritten step')
})

test('the automatic rewrite is switched on by default', async () => {
  const { DEFAULT_SETTINGS } = await load('src/main/settings.ts')
  assert.equal(DEFAULT_SETTINGS.writing.autoDeAi, true)
})

test('the writing instructions tell the model to write like a human, not like AI', async () => {
  const P = await load('src/main/llm/prompts.ts')
  const novel = P.writerSystem(null, 2000)
  const short = P.shortStorySystem(null, 2000)
  const deai = P.deAiSystem('novel')
  for (const [name, text] of [['novel', novel], ['short story', short], ['de-AI', deai]]) {
    assert.match(text, /像真人写的，不要像 AI 写的/, `${name}: the human-voice rule is present`)
    // The rule must describe the faults themselves, not only a few fixed phrases.
    for (const fault of ['万能细节', '情绪直接说出来', '替读者总结', '句式整齐划一', '对话像念台词']) {
      assert.ok(text.includes(fault), `${name}: mentions "${fault}"`)
    }
  }
  // The writing rules no longer rely on a short list of banned phrases alone.
  assert.ok(!novel.includes('命运的齿轮开始转动'), 'the old short list of banned phrases is gone from the novel rules')
})

test.after(() => {
  hooks.deregister()
})
