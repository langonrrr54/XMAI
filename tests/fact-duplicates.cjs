// Run with node --test tests/fact-duplicates.cjs (Node 22.15+).
// Only formatting variants are duplicates. A new clause or qualifier can carry a separate fact.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

// Run the real memory code without opening an Electron window and without any model calls.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') {
      return {
        url: 'data:text/javascript,export const app={getAppPath:()=>process.cwd()},safeStorage={}',
        shortCircuit: true
      }
    }
    // persistDigest may refresh a volume summary even when the test only sets facts.
    if (name === '../llm/client') {
      return {
        url: 'data:text/javascript,export const chat=async()=>({content:""}),chatStream=chat,extractJson=JSON.parse,embed=async()=>null,estimateTokens=()=>0',
        shortCircuit: true
      }
    }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})

const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-facts-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  let db
  t.after(() => {
    db?.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  db = await load('src/main/db/database.ts')
  assert.equal(db.getDataDir(), dir)
  const { saveSettings } = await load('src/main/settings.ts')
  const R = await load('src/main/db/repo.ts')
  const M = await load('src/main/memory/memoryService.ts')
  const tidy = await load('src/main/memory/tidy.ts')
  await db.initDatabase()
  saveSettings({ model: { baseUrl: '', apiKey: '', models: { default: 'stub', embedding: '' } }, writing: { contextBudget: 32000 } })
  return { R, M, db, tidy }
}

// These real sentences share a subject, but one also describes the electronic list.
const RESTATEMENTS = [
  '电子台账上J字头为一百四十份，纸质清单为一百三十七份，相差三份，老蒋称以纸质清单为准',
  '电子台账J字头共一百四十份，纸质移交清单一百三十七行，电子移交清单一百三十行，三者互不一致'
]
const OTHER = [
  '曹主任的工号是0031',
  '移交车原定于次日早上八点半到达',
  '三年前十一月九日下午三点四十七分，沈一舟借阅J-217，归还日期空白'
]

test('a repeated fact is skipped, but the audit recipient is new information', async (t) => {
  const { R, M } = await setup(t)
  R.bookRepo.create({ id: 'bk', title: 't', workType: 'novel', genre: 'g', synopsis: '', tags: [], targetChapters: 9, wordsPerChapter: 100 })
  const extended = OTHER[0] + '，档案系统审计自动上报对象即他'
  assert.equal(M.addFactIfNew('bk', OTHER[0], 1), true)
  assert.equal(M.addFactIfNew('bk', OTHER[0], 2), false)
  assert.equal(M.addFactIfNew('bk', ` ${OTHER[0]}。 `, 2), false)
  assert.equal(M.addFactIfNew('bk', extended, 2), true)
  assert.equal(M.sameFact(extended, OTHER[0]), false)
  assert.deepEqual(R.memoryRepo.listFacts('bk').sort(), [OTHER[0], extended].sort())
})

test('word order, negation, punctuation and numeric boundaries survive both fact comparisons', async (t) => {
  const { M, tidy } = await setup(t)
  const statement = '曹主任已经确认原定于次日早上八点半到达的移交车可以进入档案馆'
  for (const [a, b] of [
    [statement, statement.replace('可以', '不可以')],
    [statement, statement.replace('已经', '尚未')],
    [statement, statement + '，但不得进入库房'],
    [statement, statement + '？'],
    ['不，允许陈默进入库房', '不允许陈默进入库房'],
    ['陈默先到库房，沈一舟再到库房', '沈一舟先到库房，陈默再到库房'],
    ['曹主任的押金为1.5元', '曹主任的押金为15元'],
    ['登记编号为12 34', '登记编号为1234'],
    ['移交时间为12:30', '移交时间为1230']
  ]) {
    assert.equal(M.sameFact(a, b), false, b)
    assert.equal(tidy.sameFactKey(tidy.factKey(b), tidy.factKey(a)), false, b)
  }
  // The same sentence twice is a duplicate, and so is the same sentence with a full stop added
  assert.equal(M.sameFact('移交车原定于次日早上八点半到达', '移交车原定于次日早上八点半到达'), true)
  assert.equal(M.sameFact('移交车原定于次日早上八点半到达', '移交车原定于次日早上八点半到达。'), true)
  // Very short sentences never take part in the comparison: too short to tell apart reliably
  assert.equal(M.sameFact('门已关', '门已关'), false)
  assert.equal(M.sameFact('', '  '), false)
})

test('a restatement in other words is kept, because it cannot be told apart safely from a different fact', async (t) => {
  const { M } = await setup(t)
  // Checked against a real book: facts about different things overlap in wording just as much as these two do.
  // Removing one of them would risk losing a real memory, so both are kept.
  assert.equal(M.sameFact(RESTATEMENTS[0], RESTATEMENTS[1]), false)
})

test('facts with different numbers are kept even when their wording is alike', async (t) => {
  const { M } = await setup(t)
  assert.equal(M.sameFact('沈一舟的工号是0117', '曹主任的工号是0031'), false)
  assert.equal(M.sameFact('移交车原定于次日早上八点半到达', '移交车原定于次日早上九点到达'), false)
})

test('facts about different things are all kept', async (t) => {
  const { R, M } = await setup(t)
  R.bookRepo.create({ id: 'bk', title: 't', workType: 'novel', genre: 'g', synopsis: '', tags: [], targetChapters: 9, wordsPerChapter: 100 })
  for (const f of OTHER) assert.equal(M.addFactIfNew('bk', f), true, f)
  assert.equal(R.memoryRepo.listFacts('bk').length, OTHER.length)
})

test('a digest does not add a fact that the book already has word for word', async (t) => {
  const { R, M } = await setup(t)
  const book = R.bookRepo.create({ id: 'bk', title: 't', workType: 'novel', genre: 'g', synopsis: '', tags: [], targetChapters: 9, wordsPerChapter: 100 })
  const chapter = R.chapterRepo.upsert({ bookId: 'bk', chapterNo: 1, volumeNo: 1, title: 'c1', outline: '', content: 'body', status: 'drafted' })
  await M.persistDigest(book, chapter.id, 1, { summary: 's', keyEvents: [], stateUpdates: [], facts: [...OTHER], foreshadowPlanted: [], foreshadowResolved: [], nextHook: '' })
  await M.persistDigest(book, chapter.id, 2, { summary: 's2', keyEvents: [], stateUpdates: [], facts: [OTHER[0], '一本新书才有的新事实，前面从没出现过'], foreshadowPlanted: [], foreshadowResolved: [], nextHook: '' })
  const facts = R.memoryRepo.listFacts('bk')
  assert.equal(facts.length, OTHER.length + 1, 'the fact the book already has is not added again; the new one is')
  assert.ok(facts.includes('一本新书才有的新事实，前面从没出现过'))
})

test('an item registered under a second name is merged into the existing entry', async (t) => {
  const { R, M } = await setup(t)
  const book = R.bookRepo.create({ id: 'bk', title: 't', workType: 'novel', genre: 'g', synopsis: '', tags: [], targetChapters: 9, wordsPerChapter: 100 })
  const chapter = R.chapterRepo.upsert({ bookId: 'bk', chapterNo: 1, volumeNo: 1, title: 'c1', outline: '', content: 'body', status: 'drafted' })
  const digest = (n, updates) => ({ summary: 's', keyEvents: [], stateUpdates: updates, facts: [], foreshadowPlanted: [], foreshadowResolved: [], nextHook: '' })
  await M.persistDigest(book, chapter.id, 1, digest(1, [
    { kind: 'item', name: 'J字头档案', content: '原定随车移交的一批档案', state: { 随车移交: '已取消' } },
    { kind: 'item', name: 'J-217', content: '一份三年前的委托档案', state: { 位置: '库房' } },
    { kind: 'item', name: '移交确认单', content: '一直没人签字', state: { 签署状态: '未签署' } },
    { kind: 'character', name: '林远', content: '主角', state: {} },
    { kind: 'character', name: '林远山', content: '主角的父亲', state: {} }
  ]))
  await M.persistDigest(book, chapter.id, 2, digest(2, [
    // The model used a longer name for things the book already has
    { kind: 'item', name: 'J字头档案一百四十份', content: '装满三箱，已封存', state: { 位置: '铁柜' } },
    // Only the explicit whole-batch marker is redundant, not arbitrary bracketed notes.
    { kind: 'item', name: 'J字头档案（整批）', content: '原定随车移交', state: { 随车移交: '已取消' } },
    { kind: 'item', name: 'J字头档案（东库整批）', content: '仅东库', state: { 位置: '东库' } },
    { kind: 'item', name: 'J-217档案', content: '锁在铁柜里', state: { 位置: '铁柜' } },
    { kind: 'item', name: 'J字头移交确认单', content: '仍然没人签字', state: {} },
    // Characters whose names contain each other are two people and must stay separate
    { kind: 'character', name: '林远', content: '主角', state: { 位置: '库房' } }
  ]))
  const names = R.bibleRepo.list('bk').map((b) => b.name)
  // The prefixed form could be a different batch's confirmation sheet.
  assert.deepEqual(names.sort(), ['J-217', 'J字头档案', 'J字头档案（东库整批）', '移交确认单', 'J字头移交确认单', '林远', '林远山'].sort())
  const merged = R.bibleRepo.getByName('bk', 'J字头档案')
  assert.equal(merged.state['位置'], '铁柜', 'the new state is written onto the existing entry')
  assert.equal(merged.state['随车移交'], '已取消', 'the state that was not mentioned is kept')
})

test('entries that were already stored twice for one thing are merged, keeping the newest state', async (t) => {
  const { R, M } = await setup(t)
  R.bookRepo.create({ id: 'bk', title: 't', workType: 'novel', genre: 'g', synopsis: '', tags: [], targetChapters: 9, wordsPerChapter: 100 })
  // What an older version of the app left behind: the same file under two names, the older one out of date
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'item', name: 'J-217档案', content: '附页被裁走', state: { 位置: '沈一舟手中', 附页: '已失去' }, lastChapterNo: 1 })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'item', name: 'J-217', content: '锁在铁柜里', state: { 位置: '铁柜' }, lastChapterNo: 2 })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'character', name: '林远', content: '主角', state: {}, lastChapterNo: 1 })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'character', name: '林远山', content: '主角的父亲', state: {}, lastChapterNo: 2 })
  const locked = R.bibleRepo.upsert({ bookId: 'bk', kind: 'item', name: 'J字头档案（整批）', content: '用户锁定的一条', state: {}, locked: true, lastChapterNo: 1 })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'item', name: 'J字头档案', content: '锁在铁柜', state: {}, lastChapterNo: 2 })
  assert.equal(M.mergeDuplicateEntries('bk'), 1)
  const names = R.bibleRepo.list('bk').map((b) => b.name).sort()
  assert.deepEqual(names, ['J-217', 'J字头档案', 'J字头档案（整批）', '林远', '林远山'].sort())
  const kept = R.bibleRepo.getByName('bk', 'J-217')
  assert.equal(kept.state['位置'], '铁柜', 'the newest state wins')
  assert.equal(kept.state['附页'], '已失去', 'a state item the newer entry did not mention is carried over')
  assert.equal(kept.content, '锁在铁柜里\n附页被裁走', 'keep the latest description first without discarding earlier details')
  assert.equal(M.mergeDuplicateEntries('bk'), 0, 'a second pass makes no further changes')
  assert.equal(R.bibleRepo.getByName('bk', 'J字头档案（整批）').id, locked, 'an entry the user locked is left alone')
})

test('upgrading a library removes the duplicates an older version stored', async (t) => {
  const { R } = await setup(t)
  const db = await load('src/main/db/database.ts')
  R.bookRepo.create({ id: 'bk', title: 't', workType: 'novel', genre: 'g', synopsis: '', tags: [], targetChapters: 9, wordsPerChapter: 100 })
  // What the summary step of an older version left behind: one fact saved twice, and the same file under two names.
  for (const text of [OTHER[0], OTHER[0], ...OTHER.slice(1)]) R.memoryRepo.add('bk', 'fact', text, 4)
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'item', name: 'J-217档案', content: '附页被裁走', state: { 位置: '沈一舟手中', 附页: '已失去' }, lastChapterNo: 1 })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'item', name: 'J-217', content: '锁在铁柜里', state: { 位置: '铁柜' }, lastChapterNo: 2 })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'character', name: '沈一舟', content: '主角', state: {}, lastChapterNo: 1 })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'character', name: '沈一舟的师父', content: '另一个人', state: {}, lastChapterNo: 2 })

  // Pretend the library was last saved by version 11, then run the upgrade.
  db.runRaw("UPDATE meta SET value='11' WHERE key='schema_version'")
  db.migrate()

  assert.equal(R.memoryRepo.listFacts('bk').length, OTHER.length, 'the fact stored twice is kept once')
  const names = R.bibleRepo.list('bk').map((b) => b.name).sort()
  assert.deepEqual(names, ['J-217', '沈一舟', '沈一舟的师父'].sort(), 'the file is kept once, with its newest name; people are never merged')
  assert.equal(R.bibleRepo.getByName('bk', 'J-217').state['位置'], '铁柜', 'the newest state wins')
  assert.equal(R.bibleRepo.getByName('bk', 'J-217').state['附页'], '已失去', 'a state item only the older entry had is carried over')
  // Running the upgrade again changes nothing
  db.migrate()
  assert.equal(R.bibleRepo.list('bk').length, 3)
})

test('things whose names only look alike are kept apart when a digest is saved', async (t) => {
  const { R, M } = await setup(t)
  const book = R.bookRepo.create({ id: 'bk', title: 't', workType: 'novel', genre: 'g', synopsis: '', tags: [], targetChapters: 9, wordsPerChapter: 100 })
  const chapter = R.chapterRepo.upsert({ bookId: 'bk', chapterNo: 1, volumeNo: 1, title: 'c1', outline: '', content: 'body', status: 'drafted' })
  const digest = (updates) => ({ summary: 's', keyEvents: [], stateUpdates: updates, facts: [], foreshadowPlanted: [], foreshadowResolved: [], nextHook: '' })
  await M.persistDigest(book, chapter.id, 1, digest([
    { kind: 'item', name: 'J-217', content: '第一份档案', state: { 位置: '铁柜' } },
    { kind: 'item', name: '长生诀', content: '一本功法', state: { 持有者: '主角' } },
    { kind: 'faction', name: '青云门', content: '一个门派', state: { 状态: '鼎盛' } }
  ]))
  // The model later uses names that contain the earlier ones, but they are different things
  await M.persistDigest(book, chapter.id, 2, digest([
    { kind: 'item', name: 'J-2170', content: '另一份档案', state: { 位置: '库房' } },
    { kind: 'item', name: '长生诀残页', content: '从功法上撕下来的一页', state: { 持有者: '反派' } },
    { kind: 'faction', name: '青云门外门', content: '门派下面的外门', state: { 状态: '开放' } }
  ]))
  const names = R.bibleRepo.list('bk').map((b) => b.name).sort()
  assert.deepEqual(names, ['J-217', 'J-2170', '长生诀', '长生诀残页', '青云门', '青云门外门'].sort())
  assert.equal(R.bibleRepo.getByName('bk', '长生诀').state['持有者'], '主角', 'the manual keeps its own state')
  assert.equal(R.bibleRepo.getByName('bk', '长生诀残页').state['持有者'], '反派', 'the page keeps its own state')
})
