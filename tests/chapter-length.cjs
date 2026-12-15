// Run with node --test tests/chapter-length.cjs (Node 22.15+).
// A chapter of a serial novel reads best at 2000~2500 Chinese characters. The writer is told that range,
// and a chapter that comes out shorter than its lower limit is extended once.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: 'data:text/javascript,export const app={getAppPath:()=>process.cwd()},safeStorage={isEncryptionAvailable:()=>false};', shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

test('a chapter is asked for in the range 2000~2500 characters', async () => {
  const { chapterWordRange } = await load('src/main/llm/craftRules.ts')
  const { writerSystem } = await load('src/main/llm/prompts.ts')
  // The default when a book is created
  assert.deepEqual(chapterWordRange(2200), { min: 2000, max: 2500 })
  // A target inside the best range keeps to that range rather than drifting below or beyond it
  assert.deepEqual(chapterWordRange(2000), { min: 2000, max: 2300 })
  assert.deepEqual(chapterWordRange(2500), { min: 2250, max: 2500 })
  // A target well outside it is left to 90%~115% of the target
  assert.deepEqual(chapterWordRange(6000), { min: 5400, max: 6900 })
  assert.deepEqual(chapterWordRange(1200), { min: 1080, max: 1380 })
  // No target given: the default
  assert.deepEqual(chapterWordRange(0), { min: 2000, max: 2500 })
  // The writer's instructions carry the range
  assert.match(writerSystem(null, 2200), /正文 2000~2500 个汉字/)
})

test('a chapter that comes out shorter than 2000 characters is written on, not let through', async (t) => {
  const http = require('node:http')
  const fs = require('node:fs')
  const os = require('node:os')
  const db = await load('src/main/db/database.ts')
  const R = await load('src/main/db/repo.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const { writeChapter } = await load('src/main/pipeline/chapterWriter.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-length-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  R.bookRepo.create({ id: 'bk', title: 't', workType: 'novel', genre: '悬疑', synopsis: '', tags: [], targetChapters: 100, wordsPerChapter: 2200 })
  R.outlineRepo.upsertChapter({ bookId: 'bk', seq: 1, title: '一', goal: '本章发生的事', beats: ['开场', '冲突'] })
  R.outlineRepo.upsertChapter({ bookId: 'bk', seq: 2, title: '二', goal: '第二章发生的事', beats: ['开场', '冲突'] })
  // What the model writes: the first draft, then what it adds when asked to write on.
  // Writing the text is the only streamed request the app makes; the steps that follow (summary, review)
  // are plain requests, and they are answered with a server error so the app skips them.
  const drafts = []
  let askedToWriteOn = 0
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw)
      if (!body.stream) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        return res.end('{}')
      }
      const system = (body.messages || []).map((m) => m.content).join('\n')
      let text = ''
      if (/紧接着往下写/.test(system)) {
        askedToWriteOn++
        text = drafts[1] || ''
      } else {
        text = drafts[0] || ''
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const piece of text.match(/[\s\S]{1,40}/g) || []) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', writer: 'stub', judge: 'stub', summarizer: 'stub', embedding: '' } } })
  saveSettings({ writing: { autoReview: false, consistencyCheck: false, autoDeAi: false } })

  const line = '他把档案箱搬到库房最里面，又回来把门锁好。'
  // 1890 characters: above 80% of the target (1760), which used to be let through; below 2000, so it is written on
  drafts.length = 0
  drafts.push(line.repeat(90), line.repeat(30))
  const phases = []
  await writeChapter({ bookId: 'bk', chapterNo: 1, autoReview: false, consistencyCheck: false, autoDeAi: false, onPhase: (phase, message) => phases.push(`${phase}: ${message}`) })
  assert.equal(askedToWriteOn, 1, 'a chapter under 2000 characters is written on')
  assert.ok(phases.some((p) => p.startsWith('extend:') && p.includes('少于 2000 字')), 'and the reason is shown')

  // 2100 characters: inside the range, left as it is
  drafts.length = 0
  drafts.push(line.repeat(100))
  askedToWriteOn = 0
  await writeChapter({ bookId: 'bk', chapterNo: 2, autoReview: false, consistencyCheck: false, autoDeAi: false })
  assert.equal(askedToWriteOn, 0, 'a chapter inside 2000~2500 is not written on')
})

test.after(() => {
  hooks.deregister()
})
