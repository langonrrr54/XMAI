// Run with node --test tests/chapter-ending.cjs (Node 22.15+).
// A chapter can come to an end in the middle of things: a character is about to speak, or the ending
// the outline planned was never written. The whole-chapter review does not always notice that (with the
// real model it saw it once and missed it once on the same text). So after a chapter is written the app
// asks one question on its own: is the ending finished? When it is not, the chapter is written on from
// where it stops, and only the new part is added.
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
    if (name === 'electron') return { url: 'data:text/javascript,export const app={getAppPath:()=>process.cwd()},safeStorage={isEncryptionAvailable:()=>false};', shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

const OUTLINE = ['本章目标：陈默接下第一单生意。', '结尾钩子：周婆婆的遗体当晚进馆，大伯在院门口撂话，陈默把排期表按在桌上。', '1. 第一拍', '2. 第二拍'].join('\n')
const STOPPED = ['第一段。', '第二段。', '陈广发把烟头拧灭在鞋底，拉开车门，又回过头。'].join('\n\n')
const CONTINUED = '“办完这一单，你就把字签了。”他说。\n\n陈默没答话，把排期表按在桌上。'

/**
 * What each kind of request is answered with.
 * Plain requests are the ending check; streamed ones write text on. The review and the fix that follow
 * in a full chapter review are plain requests too: they are answered with an empty list of problems,
 * so that they do not get in the way of what these tests are about.
 */
async function startModel(answers) {
  const seen = []
  const state = { streamed: 0 }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw)
      const system = (body.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n')
      const user = (body.messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n')
      const isCheck = system.includes('这一章的结尾写完了没有')
      const isReview = !isCheck && /找错|审校/.test(system)
      // A streamed request is either the chapter being written, or the ending being written on
      const isWritingOn = system.includes('接着写完')
      const step = seen.filter((s) => s.check === isCheck).length
      seen.push({ check: isCheck, writingOn: isWritingOn, user, step })
      // Writing the chapter itself (when a test writes a whole chapter) gives the text that stops halfway
      const answer = answers[isCheck ? 'check' : isWritingOn ? 'write' : 'chapter'] ?? answers.write
      const value = Array.isArray(answer) ? answer[Math.min(step, answer.length - 1)] : answer
      if (!body.stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        // The review and the fix get an empty answer; anything else gets the answer it was given
        const content = isReview ? '{"issues":[],"edits":[]}' : typeof value === 'string' ? value : JSON.stringify(value)
        res.end(JSON.stringify({ choices: [{ message: { content } }] }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (isWritingOn) state.streamed++
      for (const piece of String(value).match(/[\s\S]{1,30}/g) || []) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    server,
    seen,
    /** How many requests were answered with streamed text (the ones that write text on) */
    get streamed() {
      return state.streamed
    },
    url: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise((r) => server.close(r))
  }
}

async function openLibrary(t, model) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-ending-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  let closeDatabase = () => {}
  t.after(() => {
    closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const db = await load('src/main/db/database.ts')
  closeDatabase = () => db.closeDatabase()
  await db.initDatabase()
  const { saveSettings } = await load('src/main/settings.ts')
  saveSettings({ model: { baseUrl: model.url, apiKey: 'k', models: { default: 'stub', writer: 'stub', judge: 'stub', summarizer: 'stub', embedding: '' } } })
  const R = await load('src/main/db/repo.ts')
  R.bookRepo.create({ id: 'bk', title: '我在殡仪馆听遗言', workType: 'novel', genre: '悬疑', synopsis: '', tags: [], targetChapters: 100, wordsPerChapter: 2200 })
  const chapter = R.chapterRepo.upsert({ bookId: 'bk', chapterNo: 1, title: '一', outline: OUTLINE, content: STOPPED, status: 'drafted' })
  return { R, chapter }
}

test('the planned ending is picked out of the chapter outline', async () => {
  const P = await load('src/main/llm/prompts.ts')
  assert.equal(P.endingHookOf(OUTLINE), '周婆婆的遗体当晚进馆，大伯在院门口撂话，陈默把排期表按在桌上。')
  assert.equal(P.endingHookOf('本章目标：只有目标。'), '', 'no planned ending in the outline')
  assert.equal(P.endingHookOf(''), '')
})

test('the ending check asks only one thing and is given the planned ending and the last paragraphs', async () => {
  const P = await load('src/main/llm/prompts.ts')
  assert.match(P.endingCheckSystem(), /只[印写]*判断.*一件事|你要判断的只有一件事/)
  assert.match(P.endingCheckSystem(), /"finished"/)
  const user = P.endingCheckUserPrompt('周婆婆的遗体当晚进馆', '最后一段。\n\n最后第二段。')
  assert.match(user, /【这一章安排好的结尾】周婆婆的遗体当晚进馆/)
  assert.match(user, /【正文最后几段】/)
})

test('an ending that is finished is left alone: nothing is written on', async (t) => {
  const model = await startModel({ check: { finished: true, reason: '' }, write: CONTINUED })
  t.after(model.close)
  const { R, chapter } = await openLibrary(t, model)
  const book = R.bookRepo.get('bk')
  const M = await load('src/main/memory/memoryService.ts')
  const result = await M.ensureChapterEnding(book, chapter, STOPPED)
  assert.equal(result.content, STOPPED, 'the text is not touched')
  assert.equal(result.note, '')
  assert.equal(model.seen.length, 1, 'only the check was asked')
  assert.ok(model.seen[0].user.includes('拉开车门，又回过头'), 'the check is given the last paragraphs')
})

test('an ending that stopped halfway is written on, and only the new part is added', async (t) => {
  const model = await startModel({ check: [{ finished: false, reason: '大伯回头后没有下文' }, { finished: true, reason: '' }], write: CONTINUED })
  t.after(model.close)
  const { R, chapter } = await openLibrary(t, model)
  const book = R.bookRepo.get('bk')
  const M = await load('src/main/memory/memoryService.ts')
  const result = await M.ensureChapterEnding(book, chapter, STOPPED)
  assert.ok(result.content.startsWith(STOPPED), 'everything that was written stays as it was')
  assert.ok(result.content.endsWith(CONTINUED), 'the new part follows it')
  assert.match(result.note, /结尾没有写完：大伯回头后没有下文/)
  assert.match(result.note, /已接着写完结尾/)
  assert.equal(model.seen.filter((s) => s.check).length, 2, 'the ending is checked again after it is written on')
  // The request to write on carries the planned ending and where the text stops
  const write = model.seen.find((s) => !s.check)
  assert.ok(write.user.includes('周婆婆的遗体当晚进馆') && write.user.includes('拉开车门，又回过头'))
})

test('a written-on ending that repeats the last line of the text, or starts with a label, is cleaned up', async () => {
  const { tidyContinuedEnding } = await load('src/main/memory/memoryService.ts')
  const last = '陈广发把烟头拧灭在鞋底，拉开车门，又回过头。'
  const body = `第一段。\n\n${last}`
  // The model copies the last line before going on
  const repeated = tidyContinuedEnding(body, `${last}\n\n“办完这一单，你就把字签了。”他说。`)
  assert.equal(repeated.added, '“办完这一单，你就把字签了。”他说。', 'the copied part is removed')
  // The model starts from the middle of the last sentence
  const half = tidyContinuedEnding(body, '又回过头。\n\n“办完这一单，你就把字签了。”他说。')
  assert.equal(half.added, '“办完这一单，你就把字签了。”他说。')
  // A label or a code fence in front
  const labelled = tidyContinuedEnding(body, '以下是补写的结尾：\n\n“办完这一单，你就把字签了。”他说。')
  assert.equal(labelled.added, '“办完这一单，你就把字签了。”他说。')
  // Nothing of the new part is new: it is the last line of the text all over again
  const same = tidyContinuedEnding(body, `  ${last}  `)
  assert.equal(same.added, null)
})

test('a written-on ending that is too long, or that says nothing, is not used', async () => {
  const { tidyContinuedEnding } = await load('src/main/memory/memoryService.ts')
  const body = '一段正文。'.repeat(60)
  const long = tidyContinuedEnding(body, '新写的一句话。'.repeat(80))
  assert.equal(long.added, null, 'a written-on ending that runs into new scenes is not an ending')
  assert.match(long.reason, /太长/)
  // 300 字以内是合理的结尾长度（够收束一拍加最后一个画面）
  const right = tidyContinuedEnding(body, '新写的一句话。'.repeat(30))
  assert.ok(right.added, 'an ending of a reasonable length is kept')
  assert.equal(tidyContinuedEnding(body, '   ').added, null, 'nothing written')
  assert.equal(tidyContinuedEnding(body, '短').added, null, 'a single character is not an ending')
  const shortEnough = tidyContinuedEnding(body, '新写的一句话。'.repeat(20))
  assert.ok(shortEnough.added, 'an ending of a reasonable length is kept')
})

test('when the ending cannot be written on, the text is left as it was and the reason is passed on', async (t) => {
  const model = await startModel({ check: { finished: false, reason: '停在半截' }, write: '' })
  t.after(model.close)
  const { R, chapter } = await openLibrary(t, model)
  const book = R.bookRepo.get('bk')
  const M = await load('src/main/memory/memoryService.ts')
  const result = await M.ensureChapterEnding(book, chapter, STOPPED)
  assert.equal(result.content, STOPPED)
  assert.match(result.note, /补写结尾没有成功/)
})

test('when the ending check itself fails, the chapter counts as finished and writing goes on', async (t) => {
  const model = await startModel({ check: '这不是 JSON', write: CONTINUED })
  t.after(model.close)
  const { R, chapter } = await openLibrary(t, model)
  const book = R.bookRepo.get('bk')
  const M = await load('src/main/memory/memoryService.ts')
  const result = await M.ensureChapterEnding(book, chapter, STOPPED)
  assert.equal(result.content, STOPPED, 'nothing is written on when there is no answer to the check')
})

test('reviewing a chapter writes the ending on first, even when the review finds nothing else to fix', async (t) => {
  // Seen with the real model: the whole-chapter review missed that the chapter stopped halfway and
  // reported only a small problem. The ending is therefore checked before the review, on its own.
  // Ending checks: not finished, then finished. Writing on: the new part. The review itself finds no problems.
  const model = await startModel({
    check: [{ finished: false, reason: '大伯回头后没有下文' }, { finished: true, reason: '' }],
    write: CONTINUED
  })
  t.after(model.close)
  const { R, chapter } = await openLibrary(t, model)
  const book = R.bookRepo.get('bk')
  const M = await load('src/main/memory/memoryService.ts')
  const messages = []
  const result = await M.reviewOneChapter(book, chapter, (m) => messages.push(m))
  assert.equal(result, 'fixed', 'the chapter changed, so it is not simply marked as reviewed')
  const saved = R.chapterRepo.get(chapter.id)
  assert.ok(saved.content.startsWith(STOPPED) && saved.content.endsWith(CONTINUED), 'the saved chapter carries the written-on ending')
  assert.ok(messages.some((m) => m.includes('已接着写完结尾')), 'the user is told that the ending was written on')
  // The ending was checked before the review was asked anything
  const firstWrite = model.seen.findIndex((s) => !s.check)
  const firstReview = model.seen.findIndex((s) => !s.check && false)
  assert.ok(model.seen[0].check, 'the first request is the ending check')
})

test('after a chapter is written, the ending is checked before the summary is written from the text', async (t) => {
  const model = await startModel({
    check: [{ finished: false, reason: '停在半截' }, { finished: true, reason: '' }],
    // Writing the chapter gives the text that stops halfway; writing the ending on gives the rest
    chapter: STOPPED,
    write: CONTINUED
  })
  t.after(model.close)
  const { R } = await openLibrary(t, model)
  // A chapter outline, so that the writer does not have to make one first
  R.outlineRepo.upsertChapter({ bookId: 'bk', seq: 2, title: '二', goal: OUTLINE, beats: ['第一拍', '第二拍'] })
  const { writeChapter } = await load('src/main/pipeline/chapterWriter.ts')
  const phases = []
  await writeChapter({
    bookId: 'bk',
    chapterNo: 2,
    autoReview: false,
    consistencyCheck: false,
    autoDeAi: false,
    onPhase: (phase, message) => phases.push(`${phase}: ${message}`)
  })
  const saved = R.chapterRepo.getByNo('bk', 2)
  assert.ok(saved.content.startsWith(STOPPED) && saved.content.endsWith(CONTINUED), `the saved chapter carries the written-on ending (phases: ${phases.join(' | ')}; text: ${saved.content.slice(0, 80)} … ${saved.content.slice(-80)})`)
  assert.ok(phases.some((p) => p.startsWith('ending:') && p.includes('已接着写完结尾')), 'the user is told that the ending was written on')
  // The order of the steps: the chapter is written, then the ending is checked, then the summary is made
  const endingAt = phases.findIndex((p) => p.startsWith('ending:'))
  const memoryAt = phases.findIndex((p) => p.startsWith('memory:'))
  assert.ok(endingAt > 0 && memoryAt > endingAt, `the ending is checked after the chapter is written and before the summary (${phases.map((p) => p.split(':')[0]).join(' → ')})`)
  // The check is given the planned ending
  const check = model.seen.find((s) => s.check)
  assert.ok(check.user.includes('周婆婆的遗体当晚进馆'), 'the check is given the planned ending')
})

test('when the ending is finished from the start, reviewing adds nothing and writes nothing on', async (t) => {
  const model = await startModel({ check: { finished: true, reason: '' }, write: CONTINUED })
  t.after(model.close)
  const { R, chapter } = await openLibrary(t, model)
  const book = R.bookRepo.get('bk')
  const M = await load('src/main/memory/memoryService.ts')
  const result = await M.reviewOneChapter(book, chapter)
  assert.equal(result, 'reviewed')
  assert.equal(R.chapterRepo.get(chapter.id).content, STOPPED, 'the text is not changed')
  // Streamed requests are the ones that write text on; there must be none of them
  assert.equal(model.streamed, 0, 'nothing is written on')
})

test.after(() => {
  hooks.deregister()
})
