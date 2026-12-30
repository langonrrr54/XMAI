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
  const state = { draft: '', condensed: '', condensedAsks: 0, condenseReplies: [], restoreReplies: [], restoreAsks: 0, condenseText: '' }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw)
      const system = (body.messages || []).map((m) => m.content).join('\n')
      // Putting back quantities the condensed text dropped is a plain request: the stub answers with a list of
      // sentences and the paragraphs they go after (the text of the condensed chapter is recorded for the check)
      if (/要补回来的数量/.test(system)) {
        state.restoreAsks++
        state.condenseText = /【压缩稿（已按段编号）】\n([\s\S]*?)\n\n【原文】/.exec(system)?.[1] || ''
        const reply = state.restoreReplies[Math.min(state.restoreAsks - 1, state.restoreReplies.length - 1)]
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ choices: [{ message: { content: typeof reply === 'string' ? reply : JSON.stringify(reply) } }] }))
      }
      if (!body.stream) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        return res.end('{}')
      }
      let text
      if (/压缩篇幅/.test(system)) {
        text = state.condenseReplies.length ? state.condenseReplies[Math.min(state.condensedAsks, state.condenseReplies.length - 1)] : state.condensed
        state.condensedAsks++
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
  assert.equal(state.condensedAsks, 1, 'a condense that came out far too short is not tried a second time')
  assert.equal(count(res.chapter.content), count(state.draft), 'the original chapter is kept')
  assert.ok(phases.some((p) => p.startsWith('condense-failed:')), 'the failed condense is reported')
})

test('when the first condense is still too long, it is condensed again; the second version lands inside the range', async (t) => {
  const { writeChapter, state } = await setup(t)
  // As in a real run: about 3100 characters written, the first condense brings it down to about 2750, which is still over
  state.draft = line.repeat(148)
  state.condenseReplies = [line.repeat(131), line.repeat(110)]
  const phases = []
  const res = await writeChapter({ bookId: 'bk', chapterNo: 1, autoReview: false, consistencyCheck: false, autoDeAi: false, onPhase: (phase, message) => phases.push(`${phase}: ${message}`) })
  assert.equal(state.condensedAsks, 2, 'a second condense is made')
  assert.ok(count(res.chapter.content) <= 2500 * 1.1, 'the saved chapter is inside the range')
  assert.ok(phases.some((p) => p.startsWith('condense:') && p.includes('再压一次')), 'the first condense not being enough is reported')
})

test('when both condenses stay too long but the text did get shorter, the shorter version is kept', async (t) => {
  const { writeChapter, state } = await setup(t)
  state.draft = line.repeat(148)
  // 21 characters a line: 2898 after the first condense, 2793 after the second. Both are over the limit of 2750
  state.condenseReplies = [line.repeat(138), line.repeat(133)]
  const phases = []
  const res = await writeChapter({ bookId: 'bk', chapterNo: 1, autoReview: false, consistencyCheck: false, autoDeAi: false, onPhase: (phase, message) => phases.push(`${phase}: ${message}`) })
  assert.equal(state.condensedAsks, 2)
  assert.equal(count(res.chapter.content), count(line.repeat(133)), 'the shortest condense is kept: still a little over, but much closer than the draft')
  assert.ok(phases.some((p) => p.startsWith('condense:') && p.includes('仍略高于')), 'it is said that the result is still slightly over')
})

test('a chapter inside or right at the limit is not condensed; one just over the limit is', async (t) => {
  const { R, writeChapter, state } = await setup(t)
  state.draft = line.repeat(115) // 2415 characters: inside the range
  await writeChapter({ bookId: 'bk', chapterNo: 1, autoReview: false, consistencyCheck: false, autoDeAi: false })
  state.draft = line.repeat(125) // 2625 characters: exactly 5% over 2500
  await writeChapter({ bookId: 'bk', chapterNo: 2, autoReview: false, consistencyCheck: false, autoDeAi: false })
  assert.equal(state.condensedAsks, 0, 'no condense request is made')
  // 2646 characters: a little over the limit. The reader's preferred length is 2000~2500, so it is condensed.
  // (It used to take nearly 2900 characters before anything was done, and 2700-character chapters were left as they were)
  R.chapterRepo.update(R.chapterRepo.getByNo('bk', 2).id, { reviewDoneAt: 0 })
  state.draft = line.repeat(126)
  state.condensed = line.repeat(110) // 2310 characters
  const res = await writeChapter({ bookId: 'bk', chapterNo: 2, autoReview: false, consistencyCheck: false, autoDeAi: false })
  assert.equal(state.condensedAsks, 1, 'a chapter just over the limit is condensed')
  assert.equal(count(res.chapter.content), count(line.repeat(110)), 'the condensed text is saved')
})

test('a quantity that the condensed text dropped is put back', async (t) => {
  const { writeChapter, state } = await setup(t)
  // The original mentions "two days" and "eleven cases"; the condensed text keeps only the second
  const opening = '现场勘查加身份核实压了两天，昨晚才送来。'
  const kept = '近三年，死因自杀的入库登记，一共十一例。'
  // The chapter has paragraphs the way a real one does: the first paragraph, then the rest
  const rest = (n) => Array.from({ length: Math.round(n / 4) }, () => line.repeat(4)).join('\n\n')
  state.draft = opening + kept + '\n\n' + rest(160) // 3564 characters
  state.condensed = kept + '\n\n' + rest(108) // 2508 characters
  // The stub answers with the sentence to add, the paragraph it goes into (paragraph 1), and that paragraph with the sentence in it
  state.restoreReplies = [{ paragraphs: [{ quantity: '两天', no: 1, added: opening, paragraph: opening + kept }] }]
  const phases = []
  const res = await writeChapter({ bookId: 'bk', chapterNo: 1, autoReview: false, consistencyCheck: false, autoDeAi: false, onPhase: (phase, message) => phases.push(`${phase}: ${message}`) })
  assert.equal(state.restoreAsks, 1, 'the model is asked where the missing quantity goes')
  assert.match(res.chapter.content, /压了两天/, 'the missing quantity is back in the saved chapter')
  assert.ok(res.chapter.content.startsWith(opening + kept + '\n\n'), 'the sentence is put into the paragraph it belongs to, where the model placed it')
  assert.equal(count(res.chapter.content), count(state.condensed) + count(opening), 'nothing else in the condensed text changes')
  assert.ok(phases.some((p) => p.startsWith('condense:') && p.includes('少了 1 处数量信息') && p.includes('两天')), 'it is said which quantity was put back')
})

test('an answer that changes other words of the paragraph while putting a quantity back is not used', async (t) => {
  const { writeChapter, state } = await setup(t)
  const opening = '现场勘查加身份核实压了两天，昨晚才送来。'
  const kept = '近三年，死因自杀的入库登记，一共十一例。'
  const rest = (n) => Array.from({ length: Math.round(n / 4) }, () => line.repeat(4)).join('\n\n')
  state.draft = opening + kept + '\n\n' + rest(160)
  state.condensed = kept + '\n\n' + rest(108)
  // Besides the sentence, the answer rewrites the paragraph's own words ("一共十一例" becomes "共有十一例")
  state.restoreReplies = [{ paragraphs: [{ quantity: '两天', no: 1, added: opening, paragraph: opening + kept.replace('一共', '共有') }] }]
  const res = await writeChapter({ bookId: 'bk', chapterNo: 1, autoReview: false, consistencyCheck: false, autoDeAi: false })
  // A rejected answer is sent back once with the reason, so the model is asked twice
  assert.equal(state.restoreAsks, 2)
  assert.equal(count(res.chapter.content), count(state.condensed), 'the condensed text is kept as it was')
})

test('an answer that repeats what the paragraph already says is sent back; the second answer adds only the missing half', async (t) => {
  const { writeChapter, state } = await setup(t)
  // Seen in a real run: the paragraph already says "the woman who was brought in last night"; the first answer
  // copies the whole sentence from the original ("the woman... held for two days... brought in last night")
  const said = '“还有，昨晚送来那个女的，身份核过了，登记你来做了。”'
  const whole = '还有，那个女的，现场勘查加身份核实压了两天，昨晚才送来。'
  const half = '现场勘查加身份核实压了两天。'
  const rest = (n) => Array.from({ length: Math.round(n / 4) }, () => line.repeat(4)).join('\n\n')
  state.draft = whole + '\n\n' + said + '\n\n' + rest(170) // about 3700 characters
  state.condensed = said + '\n\n' + rest(112) // about 2600 characters
  state.restoreReplies = [
    { paragraphs: [{ quantity: '两天', no: 1, added: whole, paragraph: said.replace('”', whole + '”') }] },
    { paragraphs: [{ quantity: '两天', no: 1, added: half, paragraph: said.replace('”', half + '”') }] }
  ]
  const res = await writeChapter({ bookId: 'bk', chapterNo: 1, autoReview: false, consistencyCheck: false, autoDeAi: false })
  assert.equal(state.restoreAsks, 2, 'the first answer is sent back and the model is asked again')
  assert.match(res.chapter.content, /压了两天/, 'the quantity is back')
  assert.equal((res.chapter.content.match(/那个女的/g) || []).length, 1, 'the part the paragraph already had ("那个女的") appears once, not twice')
  assert.equal(count(res.chapter.content), count(state.condensed) + count(half), 'only the missing half was added')
})

test('when both answers repeat what the paragraph already says, the condensed text is kept', async (t) => {
  const { writeChapter, state } = await setup(t)
  const said = '“还有，昨晚送来那个女的，身份核过了，登记你来做了。”'
  const whole = '还有，那个女的，现场勘查加身份核实压了两天，昨晚才送来。'
  const rest = (n) => Array.from({ length: Math.round(n / 4) }, () => line.repeat(4)).join('\n\n')
  state.draft = whole + '\n\n' + said + '\n\n' + rest(170)
  state.condensed = said + '\n\n' + rest(112)
  state.restoreReplies = [{ paragraphs: [{ quantity: '两天', no: 1, added: whole, paragraph: said.replace('”', whole + '”') }] }]
  const res = await writeChapter({ bookId: 'bk', chapterNo: 1, autoReview: false, consistencyCheck: false, autoDeAi: false })
  assert.equal(state.restoreAsks, 2, 'it is tried twice')
  assert.equal(count(res.chapter.content), count(state.condensed), 'the condensed text is kept')
})

test('whether an added sentence repeats what its paragraph already says', async () => {
  const { repeatsExisting } = await load('src/main/pipeline/chapterWriter.ts')
  const said = '“还有，昨晚送来那个女的，身份核过了，高坠自杀，手续齐全，今天入库，走快速流程，登记你来做了。”'
  assert.equal(repeatsExisting('还有，那个女的，现场勘查加身份核实压了两天，昨晚才送来。', said), true, 'a whole sentence copied from the original repeats the paragraph')
  assert.equal(repeatsExisting('现场勘查加身份核实压了两天。', said), false, 'only the missing half does not')
  assert.equal(repeatsExisting('护工在冷库里报号，陈默站在门外打钩。', '地下二层，冷库门口的管理台上摊着硬壳登记簿，纸页发黄。'), false, 'new content does not')
  assert.equal(repeatsExisting('陈默举起手机，把这一页拍下来。', '陈默翻开登记簿，手指停在七天前的那一行。'), false, 'sharing only a name does not count as repeating')
})

test('a quantity that cannot be put back leaves the condensed text as it is', async (t) => {
  const { writeChapter, state } = await setup(t)
  const opening = '现场勘查加身份核实压了两天，昨晚才送来。'
  const kept = '近三年，死因自杀的入库登记，一共十一例。'
  const rest = (n) => Array.from({ length: Math.round(n / 4) }, () => line.repeat(4)).join('\n\n')
  state.draft = opening + kept + '\n\n' + rest(160)
  state.condensed = kept + '\n\n' + rest(108)
  // The answer names a paragraph that does not exist, and a sentence without the quantity: neither is used
  state.restoreReplies = [
    { paragraphs: [{ quantity: '两天', no: 99, added: opening, paragraph: opening + kept }, { quantity: '两天', no: 1, added: '身份核过了。', paragraph: '身份核过了。' + kept }] }
  ]
  const res = await writeChapter({ bookId: 'bk', chapterNo: 1, autoReview: false, consistencyCheck: false, autoDeAi: false })
  assert.equal(state.restoreAsks, 2, 'it is tried twice')
  assert.equal(count(res.chapter.content), count(state.condensed), 'the condensed text is kept')
})

test('paired straight quotes in the text are turned into Chinese quotes; a lone one is left alone', async () => {
  const { cleanNovelText } = await load('src/main/pipeline/chapterWriter.ts')
  assert.equal(cleanNovelText('他说"走吧。"她答"好。"', 1), '他说“走吧。”她答“好。”', 'a pair of straight quotes becomes a Chinese pair')
  assert.equal(cleanNovelText('箱子有 5" 高。', 1), '箱子有 5" 高。', 'a single straight quote (inches) is not touched')
  assert.equal(cleanNovelText('他说“走吧。”', 1), '他说“走吧。”', 'Chinese quotes stay as they are')
})

test('the quantities of a text are found with their unit, each once', async () => {
  const { missingQuantities } = await load('src/main/pipeline/chapterWriter.ts')
  const before = '压了两天，一共十一例，七十二小时，十一个签名，十个箱子，又提了一次，三天后再看。'
  assert.deepEqual(missingQuantities(before, '一共十一例，十个箱子'), ['两天', '七十二小时', '十一个', '三天'], 'what the later text no longer has is listed once each')
  assert.deepEqual(missingQuantities(before, before), [], 'nothing is missing when the texts are the same')
})

test.after(() => {
  hooks.deregister()
})
