// Run with node --test tests/chapter-condense.cjs (Node 22.15+).
// A chapter is best at 2000~2500 characters. Short chapters used to be written on, but a chapter that came out
// far too long (a real run produced 3572 characters) was let through. It is now condensed once when it is more
// than 15% over the upper limit; a condensed text whose length is still out of range is not used.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

const electronStub =
  'data:text/javascript,' +
  encodeURIComponent(
    [
      'export const app={getAppPath:()=>process.cwd(),isPackaged:true,getPath:()=>process.env.XM_DATA_DIR}',
      'export const safeStorage={isEncryptionAvailable:()=>false,encryptString:(v)=>v,decryptString:(v)=>v}'
    ].join(';')
  )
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
  const { saveSettings } = await load('src/main/settings.ts')
  const { writeChapter } = await load('src/main/pipeline/chapterWriter.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-condense-'))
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
  // Streamed requests write text: the first draft, or the condensed version when the app asks for one.
  // The plain requests that follow (summary, review) are answered with a server error so the app skips them.
  const state = { draft: '', condensed: '', condensedAsks: 0 }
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
      let text
      if (/压缩篇幅/.test(system)) {
        state.condensedAsks++
        text = state.condensed
      } else {
        text = state.draft
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const piece of (text.match(/[\s\S]{1,40}/g) || [])) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', writer: 'stub', judge: 'stub', summarizer: 'stub', embedding: '' } } })
  saveSettings({ writing: { autoReview: false, consistencyCheck: false, autoDeAi: false } })
  return { R, writeChapter, state }
}

const line = '他把档案箱搬到库房最里面，又回来把门锁好。'
const count = (s) => s.replace(/\s/g, '').length

test('a chapter far over the upper limit is condensed once into the range', async (t) => {
  const { R, writeChapter, state } = await setup(t)
  // 21 characters per line: 170 lines = 3570 characters, 43% over 2500
  state.draft = line.repeat(170)
  state.condensed = line.repeat(105)
  const phases = []
  const res = await writeChapter({ bookId: 'bk', chapterNo: 1, autoReview: false, consistencyCheck: false, autoDeAi: false, onPhase: (phase, message) => phases.push(`${phase}: ${message}`) })
  assert.equal(state.condensedAsks, 1, 'the over-long chapter is condensed once')
  assert.ok(count(res.chapter.content) <= 2500 * 1.1, 'the saved chapter is back inside the range')
  assert.ok(phases.some((p) => p.startsWith('condense:') && p.includes('偏长')), 'the reason is shown')
  assert.equal(count(R.chapterRepo.getByNo('bk', 1).content), count(res.chapter.content), 'the condensed text is what gets saved')
})

test('a condensed text that is still out of range is not used', async (t) => {
  const { writeChapter, state } = await setup(t)
  state.draft = line.repeat(170)
  state.condensed = line.repeat(20) // far too short: would lose most of the chapter
  const phases = []
  const res = await writeChapter({ bookId: 'bk', chapterNo: 1, autoReview: false, consistencyCheck: false, autoDeAi: false, onPhase: (phase, message) => phases.push(`${phase}: ${message}`) })
  assert.equal(state.condensedAsks, 1)
  assert.equal(count(res.chapter.content), count(state.draft), 'the original chapter is kept')
  assert.ok(phases.some((p) => p.startsWith('condense-failed:')), 'the failed condense is reported')
})

test('a chapter inside or only slightly over the range is not condensed', async (t) => {
  const { writeChapter, state } = await setup(t)
  state.draft = line.repeat(115) // 2415 characters: inside the range
  await writeChapter({ bookId: 'bk', chapterNo: 1, autoReview: false, consistencyCheck: false, autoDeAi: false })
  state.draft = line.repeat(125) // 2625 characters: under 15% over 2500
  await writeChapter({ bookId: 'bk', chapterNo: 2, autoReview: false, consistencyCheck: false, autoDeAi: false })
  assert.equal(state.condensedAsks, 0, 'no condense request is made')
})

test.after(() => {
  hooks.deregister()
})
