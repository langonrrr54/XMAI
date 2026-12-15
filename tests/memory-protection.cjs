// Run with node --test tests/memory-protection.cjs (Node 22.15+).
// What a chapter summary is allowed to change in the memory:
// - core settings (locked, world, rule, power) are never rewritten
// - the fixed profile of a character or thing is kept; only the state changes
// - a person registered under a second form of address is merged into the existing entry
// - facts of a chapter are replaced when its summary is written again, not stacked
const { test } = require('node:test')
const assert = require('node:assert/strict')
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

async function setup(t) {
  const db = await load('src/main/db/database.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const R = await load('src/main/db/repo.ts')
  const M = await load('src/main/memory/memoryService.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-protect-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  saveSettings({ model: { baseUrl: '', apiKey: '', models: { default: 'stub', embedding: '' } }, writing: { contextBudget: 32000 } })
  const book = R.bookRepo.create({ id: 'bk', title: 't', workType: 'novel', genre: 'g', synopsis: '', tags: [], targetChapters: 600, wordsPerChapter: 2000 })
  const chapter = R.chapterRepo.upsert({ bookId: 'bk', chapterNo: 1, volumeNo: 1, title: 'c1', outline: '', content: '正文', status: 'drafted' })
  const digest = (over) => ({ summary: 's', keyEvents: [], stateUpdates: [], facts: [], foreshadowPlanted: [], foreshadowResolved: [], nextHook: '', ...over })
  return { db, R, M, book, chapter, digest }
}

test('a core setting is not rewritten by a chapter summary', async (t) => {
  const { R, M, book, chapter, digest } = await setup(t)
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'rule', name: '主线句', content: '原主线句：主角为了查清真相守住殡仪馆。', importance: 5, locked: true })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'world', name: '世界观', content: '现代架空都市。', importance: 5, locked: true })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'rule', name: '硬设定 1', content: '听执只触发一次。', importance: 5, locked: true })

  await M.persistDigest(book, chapter.id, 1, digest({
    stateUpdates: [
      { kind: 'rule', name: '主线句', content: '陈默接过六千元谢仪的瞬间，耳边那句话彻底退去。', state: { 状态: '已消散' } },
      { kind: 'world', name: '世界观', content: '本章发生了一件大事。', state: {} },
      { kind: 'rule', name: '硬设定 1', content: '听执可以反复触发。', state: {} }
    ]
  }))

  assert.equal(R.bibleRepo.getByName('bk', '主线句').content, '原主线句：主角为了查清真相守住殡仪馆。')
  assert.deepEqual(R.bibleRepo.getByName('bk', '主线句').state, {})
  assert.equal(R.bibleRepo.getByName('bk', '世界观').content, '现代架空都市。')
  assert.equal(R.bibleRepo.getByName('bk', '硬设定 1').content, '听执只触发一次。')
})

test('the fixed profile of a character is kept; only the state changes', async (t) => {
  const { R, M, book, chapter, digest } = await setup(t)
  R.bibleRepo.upsert({
    bookId: 'bk',
    kind: 'character',
    name: '陈默',
    content: '身份：主角\n核心欲望：查清父母车祸的真相\n说话习惯：话少，问一句答一句',
    state: { 位置: '殡仪馆' },
    importance: 5
  })
  await M.persistDigest(book, chapter.id, 1, digest({
    stateUpdates: [{ kind: 'character', name: '陈默', content: '陈默在本章找到了馆章和存折。', state: { 位置: '周秀兰老屋' } }]
  }))
  const entry = R.bibleRepo.getByName('bk', '陈默')
  assert.equal(entry.content, '身份：主角\n核心欲望：查清父母车祸的真相\n说话习惯：话少，问一句答一句', 'the profile is not replaced by what the character did in this chapter')
  assert.equal(entry.state['位置'], '周秀兰老屋', 'the state is updated')
})

test('a person registered under a second form of address is merged into the existing entry', async (t) => {
  const { R, M, book, chapter, digest } = await setup(t)
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'character', name: '陈默', content: '主角', importance: 5 })
  R.bibleRepo.upsert({
    bookId: 'bk',
    kind: 'character',
    name: '陈广发',
    content: '陈默的大伯，代管殡仪馆十年。',
    state: { 身份: '陈默大伯，抵押合同代理人', 关系: '陈默大伯、十年馆务代管人', 位置: '已离开殡仪馆' },
    importance: 3
  })
  await M.persistDigest(book, chapter.id, 1, digest({
    stateUpdates: [{ kind: 'character', name: '陈默大伯', content: '其汽车深夜停在坡下路口，引擎未熄。', state: { 位置: '坡下路口车内' } }]
  }))
  const names = R.bibleRepo.list('bk').map((b) => b.name)
  assert.deepEqual(names.sort(), ['陈广发', '陈默'].sort(), 'no second entry is created for the uncle')
  const uncle = R.bibleRepo.getByName('bk', '陈广发')
  assert.equal(uncle.content, '陈默的大伯，代管殡仪馆十年。')
  assert.equal(uncle.state['位置'], '坡下路口车内', 'the newer state wins')
  assert.equal(uncle.state['身份'], '陈默大伯，抵押合同代理人', 'the state that was not mentioned is kept')
})

test('two people whose names contain each other are not merged', async (t) => {
  const { R, M, book, chapter, digest } = await setup(t)
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'character', name: '林远', content: '主角', state: { 身份: '林远山之子' } })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'character', name: '林远山', content: '主角的父亲', state: {} })
  await M.persistDigest(book, chapter.id, 1, digest({
    stateUpdates: [{ kind: 'character', name: '林远', content: '林远在本章做了什么', state: { 位置: '城里' } }]
  }))
  assert.deepEqual(R.bibleRepo.list('bk').map((b) => b.name).sort(), ['林远', '林远山'].sort())
})

test('facts of a chapter are replaced when its summary is written again', async (t) => {
  const { R, M, book, chapter, digest } = await setup(t)
  const first = ['陈默在公证处签字，继承了殡仪馆和债务。', '周秀兰享年八十九岁。']
  const second = ['陈默在公证处签字，馆产和一百零三万债务一并由他继承。', '周秀兰享年八十九岁。']
  await M.persistDigest(book, chapter.id, 1, digest({ facts: first }))
  assert.equal(R.memoryRepo.listFacts('bk').length, 2)
  // The same chapter is summarised again after a fix or after removing the AI flavour
  await M.persistDigest(book, chapter.id, 1, digest({ facts: second }))
  const facts = R.memoryRepo.listFacts('bk')
  assert.equal(facts.length, 2, 'the chapter has two facts, not four')
  assert.ok(facts.includes(second[0]), 'the newer wording is kept')
  assert.ok(!facts.includes(first[0]), 'the older wording is gone')
})

test('a summary that came back empty does not remove what the chapter had already recorded', async (t) => {
  const { R, M, book, chapter, digest } = await setup(t)
  await M.persistDigest(book, chapter.id, 1, digest({ facts: ['周秀兰享年八十九岁。'] }))
  await M.persistDigest(book, chapter.id, 1, digest({ facts: [] }))
  assert.deepEqual(R.memoryRepo.listFacts('bk'), ['周秀兰享年八十九岁。'])
})

test('an entry registered twice under one name, once as a faction and once as a place, becomes one', async (t) => {
  const { R, M } = await setup(t)
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'location', name: '安息殡仪馆', content: '城郊坡地上的两层旧馆。', importance: 2, lastChapterNo: 0 })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'faction', name: '安息殡仪馆', content: '产权过户至陈默名下，面临查封拍卖。', state: { 产权人: '陈默' }, importance: 3, lastChapterNo: 1 })
  assert.equal(M.mergeDuplicateEntries('bk'), 1)
  const list = R.bibleRepo.list('bk')
  assert.equal(list.length, 1)
  assert.equal(list[0].kind, 'faction', 'the kind of the more recently updated entry is kept')
  assert.ok(list[0].content.includes('城郊坡地上的两层旧馆。') && list[0].content.includes('产权过户至陈默名下'), 'both descriptions are kept')
  assert.equal(list[0].state['产权人'], '陈默')
})

test('upgrading a library restores the main line that an older version let a summary rewrite', async (t) => {
  const { db, R } = await setup(t)
  const mainline = '殡仪馆继承人陈默为了查明十年前车祸的真相并守住父亲留下的殡仪馆，必须借助听执能力对抗黑恶集团。'
  db.runRaw('UPDATE books SET concept=? WHERE id=?', [JSON.stringify({ mainline }), 'bk'])
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'rule', name: '主线句', content: '陈默接过六千元谢仪的瞬间，耳边那句话彻底退去。', state: { 状态: '已消散' }, importance: 5, locked: true })
  db.runRaw("UPDATE meta SET value='12' WHERE key='schema_version'")
  db.migrate()
  const entry = R.bibleRepo.getByName('bk', '主线句')
  assert.equal(entry.content, mainline)
  assert.deepEqual(entry.state, {})
  // The library now records which chapter each fact came from
  const cols = db.allRaw('PRAGMA table_info(memories)').map((c) => c.name)
  assert.ok(cols.includes('chapter_no'))
})

test('a wrong fact can be listed and deleted, and a review note cannot be deleted as a fact', async (t) => {
  const { R } = await setup(t)
  R.memoryRepo.add('bk', 'fact', '近十年馆务由陈广元代管', 4, 1)
  R.memoryRepo.add('bk', 'fact', '周秀兰享年八十九岁。', 4, 2)
  R.memoryRepo.add('bk', 'review', '第1章审校：发现一个问题', 2)
  const page = R.memoryRepo.factsPage('bk')
  assert.equal(page.total, 2, 'the list shows the facts only')
  const wrong = page.items.find((f) => f.content.includes('陈广元'))
  assert.equal(wrong.chapterNo, 1, 'the chapter a fact came from is shown')
  R.memoryRepo.removeFact(wrong.id)
  const after = R.memoryRepo.factsPage('bk')
  assert.equal(after.total, 1)
  assert.equal(after.items[0].content, '周秀兰享年八十九岁。')
  // The review note has its own kind; removing "a fact" must not touch it
  const note = R.memoryRepo.list('bk').find((m) => m.kind === 'review')
  R.memoryRepo.removeFact(note.id)
  assert.ok(R.memoryRepo.list('bk').some((m) => m.kind === 'review'), 'the review note is still there')
})

test('review notes are listed newest first, and the chapter number is read from the text', async (t) => {
  const { R, M } = await setup(t)
  R.memoryRepo.add('bk', 'fact', '一条事实', 4, 1)
  R.memoryRepo.add('bk', 'review', '第3章审校：签名处写"三个字"，但主角姓名只有两个字。', 2)
  R.memoryRepo.add('bk', 'review', '第 12 章审校未完成，请在编辑器重试。', 2)
  R.memoryRepo.add('bk', 'review', '短故事审校：情节有缺口。', 2)
  const notes = R.memoryRepo.reviewNotes('bk')
  assert.equal(notes.length, 3, 'facts are not listed as review notes')
  assert.ok(notes[0].createdAt >= notes[1].createdAt && notes[1].createdAt >= notes[2].createdAt, 'newest first')
  assert.equal(M.reviewNoteChapterNo('第3章审校：签名处写"三个字"'), 3)
  assert.equal(M.reviewNoteChapterNo('第 12 章审校未完成'), 12)
  assert.equal(M.reviewNoteChapterNo('短故事审校：情节有缺口。'), 0)
  assert.equal(M.reviewNoteChapterNo(''), 0)
})

test('closing the app after a change leaves a backup that can be opened again', async (t) => {
  const { db, R } = await setup(t)
  const dir = process.env.XM_DATA_DIR
  db.runRaw("INSERT INTO memories(id,book_id,kind,content,importance,chapter_no,created_at) VALUES('m1','bk','fact','一条事实',4,1,0)")
  db.closeDatabase()
  const backups = fs.readdirSync(path.join(dir, 'backups')).filter((n) => /^xiongmao-.*\.db$/.test(n))
  assert.equal(backups.length, 1, 'one backup was left when the app closed after a change')
  await db.initDatabase()
  assert.equal(R.memoryRepo.listFacts('bk').length, 1, 'the library still opens with the change in it')
})
