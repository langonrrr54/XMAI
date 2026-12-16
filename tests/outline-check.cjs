// Run with node --test tests/outline-check.cjs (Node 22.15+).
// Before a chapter is written, its outline is checked against the book's hard rules. A trial with a real model
// showed why: the outline had the hero hear the dead man's words on a loop the very night he took the case,
// while the book's rule says that loop only starts seven days after a missed deadline. Written to the outline,
// the chapter was bound to be flagged, and a fix that only changes a few words of the text cannot undo it.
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

const RULE = '一次只能承接一个执念，期限七天；逾期未完成则能力休眠三十天，且那句遗言昼夜循环，引发幻听与失眠。'
const GOAL = '本章目标：接下纪明成一单，找到第一个疑点。'
const BEATS = [
  '陈默用谢仪还上小贷的零头，又补齐葛守义半年的工资。',
  '陈默验收接运时碰到遗体，听见"我没有自杀"；当晚这句话在脑中循环不休，他睁眼到天亮，第一次尝到反噬的滋味。',
  '整理遗容时陈默发现死者右手中指没有笔茧，遗书却是打印体加一个签名。'
]

/** Stub model that answers every request with the given object */
function startStub(answer) {
  const state = { requests: [] }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      state.requests.push({
        system: (body.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n'),
        user: (body.messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n')
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }))
    })
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, state, base: `http://127.0.0.1:${server.address().port}` })))
}

async function setup(t, stub) {
  const db = await load('src/main/db/database.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const R = await load('src/main/db/repo.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-outline-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  saveSettings({ model: { baseUrl: stub.base, apiKey: 'test-key', models: { default: 'stub', judge: 'stub-judge', embedding: '' } } })
  const book = R.bookRepo.create({ id: 'book', title: '细纲检查', workType: 'novel', genre: '悬疑', synopsis: '', tags: [], targetChapters: 20, wordsPerChapter: 2000, status: 'writing' })
  R.bibleRepo.upsert({ bookId: 'book', kind: 'rule', name: '硬设定 2', content: RULE })
  const M = await load('src/main/memory/memoryService.ts')
  return { ...R, book, M }
}

const conflict = {
  beat: '当晚这句话在脑中循环不休，他睁眼到天亮，第一次尝到反噬的滋味。',
  rule: RULE,
  why: '遗言循环是逾期七天的惩罚，刚接下执念的当晚不该出现',
  replacement: '当晚他翻来覆去到天亮，那句话是他自己心里放不下，不是遗言在循环。'
}

test('an outline step that contradicts a hard rule is rewritten before writing; the other steps stay as they are', async (t) => {
  const stub = await startStub({ conflicts: [conflict] })
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { book, M } = await setup(t, stub)

  const checked = await M.checkOutlineAgainstRules(book, 4, GOAL, BEATS)

  assert.equal(checked.goal, GOAL, 'the chapter goal is not touched')
  assert.equal(checked.beats[0], BEATS[0], 'steps that do not conflict stay word for word')
  assert.equal(checked.beats[2], BEATS[2])
  assert.equal(
    checked.beats[1],
    '陈默验收接运时碰到遗体，听见"我没有自杀"；' + conflict.replacement,
    'only the conflicting part of the step is replaced'
  )
  assert.equal(checked.notes.length, 1, 'the change is reported')
  assert.match(checked.notes[0], /第 2 条节拍/, 'it says which step was changed')
  // The model is given the book's rules and the whole outline, numbered as the writer sees it
  assert.match(stub.state.requests[0].user, new RegExp(RULE.slice(0, 12)), 'the rule is in the request')
  assert.match(stub.state.requests[0].user, /1\. 陈默用谢仪/, 'the outline steps are numbered in the request')
})

test('an outline step quoted with its number is still found; a goal line can be rewritten too', async (t) => {
  const stub = await startStub({
    conflicts: [{ ...conflict, beat: '3. ' + BEATS[2], replacement: '整理遗容时发现疑点。' }, { beat: GOAL, replacement: '本章目标：接下纪明成一单。' }]
  })
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { book, M } = await setup(t, stub)

  const checked = await M.checkOutlineAgainstRules(book, 4, GOAL, [...BEATS])

  assert.equal(checked.beats[2], '整理遗容时发现疑点。', 'the numbered quote is matched to the step without its number')
  assert.equal(checked.beats[1], BEATS[1], 'the other steps are not touched')
  assert.equal(checked.goal, '本章目标：接下纪明成一单。', 'a conflicting goal line is rewritten as well')
  assert.equal(checked.notes.length, 2)
  assert.match(checked.notes[0], /第 3 条节拍/, 'it says which step was changed')
  assert.match(checked.notes[1], /本章目标/, 'and that the goal was changed')
})

test('the outline is left alone when there is no conflict, when the quoted step is not in it, or when the rewrite is too short', async (t) => {
  const clean = await startStub({ conflicts: [] })
  t.after(() => new Promise((r) => clean.server.close(r)))
  const { book, M } = await setup(t, clean)
  assert.deepEqual(await M.checkOutlineAgainstRules(book, 4, GOAL, BEATS), { goal: GOAL, beats: BEATS, notes: [] }, 'no conflict: nothing changes')

  const elsewhere = await startStub({ conflicts: [{ ...conflict, beat: '细纲里根本没有的一句话' }] })
  t.after(() => new Promise((r) => elsewhere.server.close(r)))
  assert.deepEqual(await M.checkOutlineAgainstRules(book, 4, GOAL, BEATS), { goal: GOAL, beats: BEATS, notes: [] }, 'a quoted step that is not in the outline is not applied anywhere')

  const gutted = await startStub({ conflicts: [{ ...conflict, replacement: '他睡着了。' }] })
  t.after(() => new Promise((r) => gutted.server.close(r)))
  assert.deepEqual(await M.checkOutlineAgainstRules(book, 4, GOAL, BEATS), { goal: GOAL, beats: BEATS, notes: [] }, 'a rewrite that would delete the step is refused')
})

test('an unreadable reply leaves the outline as it was, and a book without hard rules is not checked at all', async (t) => {
  const stub = await startStub({ issues: [], score: 90 })
  t.after(() => new Promise((r) => stub.server.close(r)))
  const { book, bookRepo, M } = await setup(t, stub)
  assert.deepEqual(await M.checkOutlineAgainstRules(book, 4, GOAL, BEATS), { goal: GOAL, beats: BEATS, notes: [] }, 'a reply without a conflict list changes nothing')

  const plain = bookRepo.create({ id: 'plain', title: '没有硬设定的书', workType: 'novel', genre: '都市', synopsis: '', tags: [], targetChapters: 5, wordsPerChapter: 2000, status: 'writing' })
  const before = stub.state.requests.length
  assert.deepEqual(await M.checkOutlineAgainstRules(plain, 1, GOAL, BEATS), { goal: GOAL, beats: BEATS, notes: [] })
  assert.equal(stub.state.requests.length, before, 'nothing is asked when the book has no hard rules')
})

test.after(() => {
  hooks.deregister()
})
