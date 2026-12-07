// Run with node --test tests/memory-context.cjs (Node 22.15+).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

// Run the real memory pipeline without opening an Electron window and without any model calls.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') {
      return {
        url: 'data:text/javascript,export const app={getAppPath:()=>process.cwd()},safeStorage={}',
        shortCircuit: true
      }
    }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})

const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)
const NL = String.fromCharCode(10)

async function setup(t) {
  const db = await load('src/main/db/database.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const R = await load('src/main/db/repo.ts')
  const M = await load('src/main/memory/memoryService.ts')
  const { buildChapterContext } = await load('src/main/memory/context.ts')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-memory-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  // No embedding model and no API key: the local hash vectors are used and no request is sent.
  saveSettings({ model: { baseUrl: '', apiKey: '', models: { default: 'stub', embedding: '' } }, writing: { contextBudget: 32000 } })
  return { R, M, buildChapterContext, saveSettings }
}

const blockText = (ctx, name) => (ctx.blocks.find((b) => b.label === name) || { content: '' }).content

test('persisting a digest merges state and keeps the existing profile', async (t) => {
  const { R, M } = await setup(t)
  const book = R.bookRepo.create({ id: 'bk', title: '虎符', workType: 'novel', genre: '都市', synopsis: '', tags: [], targetChapters: 20, wordsPerChapter: 1000, status: 'writing' })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'character', name: '林策', content: '身份：主角' + NL + '核心欲望：复仇', importance: 5, state: { 等级: '坛主', 位置: '江城', 持有物: '半块虎符', 关系: '与苏婉结盟' } })
  // Same name as a character but a different kind: must not be turned into a character.
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'item', name: '虎符', content: '信物', importance: 3 })

  const chapter = R.chapterRepo.upsert({ bookId: 'bk', chapterNo: 1, volumeNo: 1, title: '虎符1', outline: '', content: '正文', status: 'drafted', summary: '', keyEvents: [], searchTerms: [] })
  // A lazy model reply: one state field, no profile text.
  await M.persistDigest(book, chapter.id, 1, {
    summary: '林策完成了第一次试探。',
    keyEvents: ['试探'],
    stateUpdates: [{ kind: 'character', name: '林策', content: '', state: { 位置: '苏府' } }],
    facts: ['林策获得了第一条线索'],
    foreshadowPlanted: ['黑衣人的身份'],
    foreshadowResolved: [],
    nextHook: '有人先一步动了手',
    searchTerms: ['林策', '虎符']
  })

  const lin = R.bibleRepo.getByName('bk', '林策')
  assert.equal(lin.state.等级, '坛主', 'fields the update did not mention must survive')
  assert.equal(lin.state.持有物, '半块虎符')
  assert.equal(lin.state.位置, '苏府', 'the updated field is replaced')
  assert.ok(lin.content.includes('核心欲望：复仇'), 'the profile text is kept when the update has none')
  assert.equal(R.bibleRepo.getByName('bk', '虎符').kind, 'item')
  assert.equal(R.foreshadowRepo.open('bk').map((f) => f.name).join(), '黑衣人的身份')
})

test('a foreshadowing registered under a name that already exists is not duplicated', async (t) => {
  const { R, M } = await setup(t)
  const book = R.bookRepo.create({ id: 'bk', title: '万仙冢', workType: 'novel', genre: '玄幻', synopsis: '', tags: [], targetChapters: 300, wordsPerChapter: 2000, status: 'writing' })
  const digest = (planted) => ({ summary: '摘要', keyEvents: [], stateUpdates: [], facts: [], foreshadowPlanted: planted, foreshadowResolved: [], nextHook: '', searchTerms: [] })
  const add = async (no, planted) => {
    const ch = R.chapterRepo.upsert({ bookId: 'bk', chapterNo: no, volumeNo: 1, title: `第${no}章`, outline: '', content: '正文', status: 'drafted', summary: '', keyEvents: [], searchTerms: [] })
    await M.persistDigest(book, ch.id, no, digest(planted))
  }

  await add(1, ['无字碑下埋的是谁', '半块玉牌的另一半'])
  await add(2, ['半块玉牌的另一半', '周老鬼断指'])
  await add(3, ['半块玉牌的另一半'])

  const open = R.foreshadowRepo.open('bk')
  assert.deepEqual(open.map((f) => f.name).sort(), ['周老鬼断指', '半块玉牌的另一半', '无字碑下埋的是谁'].sort(), 'each distinct name is stored exactly once')
  assert.equal(open.find((f) => f.name === '半块玉牌的另一半').plantedChapterNo, 1, 'the first chapter that planted it is kept')
  assert.equal(open.find((f) => f.name === '半块玉牌的另一半').note, '第1章埋下', 'the original note is kept')

  // A resolved foreshadowing that the text mentions again must not flip back to open.
  R.foreshadowRepo.resolve('bk', '周老鬼断指')
  await add(4, ['周老鬼断指'])
  assert.equal(R.foreshadowRepo.list('bk').find((f) => f.name === '周老鬼断指').status, 'resolved', 'a resolved foreshadowing stays resolved')
})

test('the summary prompt shows the existing foreshadowing so the model reuses those names', async (t) => {
  const P = await load('src/main/llm/prompts.ts')
  const withList = P.summaryUserPrompt(4, '第四章', '正文内容', ['半块玉牌的另一半', '周老鬼断指'])
  assert.ok(withList.includes('【本书已有的未回收伏笔】'))
  assert.ok(withList.includes('- 半块玉牌的另一半'))
  assert.ok(withList.includes('- 周老鬼断指'))
  assert.ok(withList.includes('不要用新的名字再登记一次'))
  assert.ok(withList.includes('【第 4 章 第四章】') && withList.includes('正文内容'))
  const withoutList = P.summaryUserPrompt(4, '第四章', '正文内容')
  assert.ok(!withoutList.includes('未回收伏笔'), 'the list section is omitted when there is nothing to list')
})

test('settings that are already injected are not repeated by the long-range search', async (t) => {
  const { R, buildChapterContext } = await setup(t)
  const book = R.bookRepo.create({ id: 'bk', title: '虎符', workType: 'novel', genre: '都市', synopsis: '', tags: [], targetChapters: 20, wordsPerChapter: 1000, status: 'writing' })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'rule', name: '主线句', content: '查清灭门血案', importance: 5, locked: true })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'character', name: '林策', content: '身份：主角', importance: 5, state: { 等级: '坛主' } })
  R.chapterRepo.upsert({ bookId: 'bk', chapterNo: 1, volumeNo: 1, title: '虎符1', outline: '', content: '正文', status: 'drafted', summary: '林策第一次试探。', keyEvents: [], searchTerms: ['林策'] })

  const ctx = await buildChapterContext({ book, chapterNo: 2, chapterTitle: '虎符2', outline: '本章目标：林策继续追查', beats: ['追查'] })
  const longRange = blockText(ctx, '相关往事（长程检索）')
  assert.ok(blockText(ctx, '核心设定（不可违背）').includes('查清灭门血案'))
  assert.ok(blockText(ctx, '人物与势力档案（含最新状态）').includes('林策'))
  assert.ok(!longRange.includes('查清灭门血案'), 'a hard setting must appear once only')
  assert.ok(!longRange.includes('林策'), 'a character card must appear once only')
})

test('the main character, the main line and foreshadowing survive a tight budget', async (t) => {
  const { R, buildChapterContext, saveSettings } = await setup(t)
  const book = R.bookRepo.create({ id: 'bk', title: '压力', workType: 'novel', genre: '玄幻', synopsis: '', tags: [], targetChapters: 1000, wordsPerChapter: 2000, status: 'writing' })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'rule', name: '主线句', content: '少年为了查清父亲失踪的真相，对抗宗门幕后势力。', importance: 5, locked: true })
  for (let i = 1; i <= 30; i++) R.bibleRepo.upsert({ bookId: 'bk', kind: 'rule', name: `硬设定 ${i}`, content: `第${i}条世界规则，内容较长，用来占满预算。`.repeat(6), importance: 5, locked: true })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'character', name: '陆昭', content: '身份：主角', importance: 5, state: { 境界: '金丹初期', 位置: '青云宗' }, lastChapterNo: 300 })
  for (let i = 1; i <= 60; i++) R.bibleRepo.upsert({ bookId: 'bk', kind: 'character', name: `配角${i}号`, content: '身份：配角', importance: i <= 12 ? 4 : 3 })
  for (let no = 1; no <= 300; no++) {
    R.chapterRepo.upsert({ bookId: 'bk', chapterNo: no, volumeNo: Math.ceil(no / 100), title: `第${no}回`, outline: '', content: '正文'.repeat(1000), status: 'drafted', summary: `第${no}章摘要。`.repeat(30), keyEvents: [], searchTerms: ['陆昭'] })
  }
  for (let i = 1; i <= 15; i++) R.foreshadowRepo.upsert({ bookId: 'bk', name: `伏笔${i}`, note: `第${i}条伏笔`, plantedChapterNo: i * 5, resolveByChapterNo: i * 5 + 40, kind: '人物' })

  const input = { book, chapterNo: 301, chapterTitle: '第301回', outline: '本章目标：陆昭继续追查', beats: ['追查'] }
  saveSettings({ writing: { contextBudget: 6000 } })
  const tight = await buildChapterContext(input)
  const text = tight.blocks.map((b) => b.content).join(NL)
  assert.ok(text.includes('陆昭｜character'), 'the main character card is kept')
  assert.ok(text.includes('金丹初期'), 'the main character state is kept')
  assert.ok(text.includes('少年为了查清父亲失踪的真相'), 'the main line is kept')
  assert.ok(tight.blocks.some((b) => b.label === '待回收伏笔'), 'foreshadowing is never dropped')
  assert.ok(tight.blocks.some((b) => b.label === '上一章结尾（衔接）'), 'the previous chapter ending is kept')
  assert.ok(tight.estimatedTokens <= Math.floor(6000 * 0.85), `total ${tight.estimatedTokens} must fit the budget`)
})

test('a larger budget brings in more long-range memories', async (t) => {
  const { R, buildChapterContext, saveSettings } = await setup(t)
  const book = R.bookRepo.create({ id: 'bk', title: '压力', workType: 'novel', genre: '玄幻', synopsis: '', tags: [], targetChapters: 1000, wordsPerChapter: 2000, status: 'writing' })
  for (let no = 1; no <= 300; no++) {
    R.chapterRepo.upsert({ bookId: 'bk', chapterNo: no, volumeNo: Math.ceil(no / 100), title: `第${no}回`, outline: '', content: '正文'.repeat(500), status: 'drafted', summary: `第${no}章：陆昭追查线索${no}，沈青梨出手相助。`, keyEvents: [], searchTerms: ['陆昭', '沈青梨', `线索${no}`] })
  }
  const input = { book, chapterNo: 301, chapterTitle: '第301回', outline: '本章目标：陆昭与沈青梨追查线索', beats: ['追查线索'] }

  saveSettings({ writing: { contextBudget: 32000 } })
  const normal = await buildChapterContext(input)
  saveSettings({ writing: { contextBudget: 64000 } })
  const large = await buildChapterContext(input)

  const count = (ctx) => (blockText(ctx, '相关往事（长程检索）').match(/第\d+章|【设定】/g) || []).length
  const recentSpan = (ctx) => {
    const nos = (blockText(ctx, '最近章节脉络').match(/第(\d+)章/g) || []).map((s) => Number(s.slice(1, -1)))
    return nos.length ? Math.max(...nos) - Math.min(...nos) + 1 : 0
  }
  assert.ok(count(large) > count(normal), `long-range hits should grow (${count(normal)} -> ${count(large)})`)
  assert.ok(recentSpan(large) > recentSpan(normal), `the recent window should grow (${recentSpan(normal)} -> ${recentSpan(large)})`)
  assert.ok(large.estimatedTokens <= Math.floor(64000 * 0.85))
})

test('with the automatic budget a longer book remembers more, without any setting', async (t) => {
  const { R, buildChapterContext, saveSettings } = await setup(t)
  const { resolveContextBudget } = await load('src/main/memory/context.ts')

  // The default is "automatic", and it grows with the planned length of the book.
  assert.equal(resolveContextBudget(0, { targetChapters: 300, wordsPerChapter: 2000 }), 48000)
  assert.equal(resolveContextBudget(undefined, { targetChapters: 3000, wordsPerChapter: 2000 }), 96000)
  assert.ok(resolveContextBudget(0, { targetChapters: 2000, wordsPerChapter: 4000 }) > resolveContextBudget(0, { targetChapters: 2000, wordsPerChapter: 2000 }), 'longer chapters need a larger budget')
  // A number the user chose is honoured as is.
  assert.equal(resolveContextBudget(24000, { targetChapters: 3000, wordsPerChapter: 2000 }), 24000)

  const book = R.bookRepo.create({ id: 'bk', title: '两千章', workType: 'novel', genre: '玄幻', synopsis: '', tags: [], targetChapters: 2000, wordsPerChapter: 2000, status: 'writing' })
  R.volumeSummaryRepo.put('bk', 1, '【卷标01】' + '第1卷摘要：陆昭一路修炼。'.repeat(40))
  R.volumeSummaryRepo.put('bk', 2, '【卷标02】' + '第2卷摘要：陆昭卷入宗门斗争。'.repeat(40))
  saveSettings({ writing: { contextBudget: 0 } })
  const ctx = await buildChapterContext({ book, chapterNo: 3, chapterTitle: '第三章', outline: '本章目标：继续追查', beats: ['追查'] })
  assert.ok(blockText(ctx, '全书前情（分卷摘要）').includes('【卷标01】') && blockText(ctx, '全书前情（分卷摘要）').includes('【卷标02】'), 'with the automatic budget both volume summaries fit in full')
})

test('with many volumes the most recent volume summaries are never the ones cut', async (t) => {
  const { R, buildChapterContext } = await setup(t)
  const book = R.bookRepo.create({ id: 'bk', title: '三十卷', workType: 'novel', genre: '玄幻', synopsis: '', tags: [], targetChapters: 3000, wordsPerChapter: 2000, status: 'writing' })
  // Each volume gets a unique marker so the check does not depend on parsing numbers.
  for (let v = 1; v <= 30; v++) {
    R.volumeSummaryRepo.put('bk', v, `【卷标${String(v).padStart(2, '0')}】` + `第${v}卷摘要：陆昭一路修炼，卷入宗门斗争，逐渐接近父亲失踪的真相。`.repeat(8))
  }

  const ctx = await buildChapterContext({ book, chapterNo: 3001, chapterTitle: '第3001回', outline: '本章目标：继续追查', beats: ['追查'] })
  const volumes = blockText(ctx, '全书前情（分卷摘要）')
  const kept = []
  for (let v = 1; v <= 30; v++) if (volumes.includes(`【卷标${String(v).padStart(2, '0')}】`)) kept.push(v)
  assert.ok(kept.length < 30, 'the default budget should not fit all 30 volumes, otherwise this test proves nothing')
  assert.ok(kept.includes(30), 'the latest volume must be kept')
  assert.ok(kept.includes(29), 'the second latest volume must be kept')
  assert.ok(!kept.includes(1), 'the oldest volume is the one that gets cut')
})

test('preparing a chapter of a very long book stays fast and keeps the essentials', async (t) => {
  const { R, buildChapterContext } = await setup(t)
  const CHAPTERS = 2000
  const book = R.bookRepo.create({ id: 'bk', title: '两千章', workType: 'novel', genre: '玄幻', synopsis: '', tags: [], targetChapters: 3000, wordsPerChapter: 2000, status: 'writing' })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'rule', name: '主线句', content: '少年为了查清父亲失踪的真相，对抗宗门幕后势力。', importance: 5, locked: true })
  R.bibleRepo.upsert({ bookId: 'bk', kind: 'character', name: '陆昭', content: '身份：主角', importance: 5, state: { 境界: '金丹初期' }, lastChapterNo: CHAPTERS })
  for (let no = 1; no <= CHAPTERS; no++) {
    // One distinctive event in chapter 7, to prove an early plot point can still be found.
    const special = no === 7 ? '陆昭在山谷遇到马夫老周，第一次听见军中暗号三长两短。' : ''
    R.chapterRepo.upsert({ bookId: 'bk', chapterNo: no, volumeNo: Math.ceil(no / 100), title: `第${no}回`, outline: '', content: '正文'.repeat(1000), status: 'drafted', summary: `第${no}章：陆昭追查父亲失踪的线索。${special}`, keyEvents: [], searchTerms: ['陆昭', `线索${no}`] })
    R.memoryRepo.add('bk', 'fact', `第${no}章事实：陆昭获得了线索${no}。`, 4)
  }
  for (let v = 1; v <= CHAPTERS / 100; v++) R.volumeSummaryRepo.put('bk', v, `第${v}卷摘要：陆昭一路修炼，逐渐接近真相。`.repeat(8))

  const started = Date.now()
  const ctx = await buildChapterContext({
    book,
    chapterNo: CHAPTERS + 1,
    chapterTitle: '新一章',
    outline: '本章目标：陆昭想起军中暗号三长两短，去找马夫老周',
    beats: ['寻找老周']
  })
  const elapsed = Date.now() - started
  const text = ctx.blocks.map((b) => b.content).join(NL)
  assert.ok(text.includes('金丹初期'), 'the main character state is kept')
  assert.ok(text.includes('少年为了查清父亲失踪的真相'), 'the main line is kept')
  assert.ok(ctx.estimatedTokens <= Math.floor(32000 * 0.85), 'it still fits the default budget')
  // Generous limit: this runs on a dev machine, the point is that it does not grow with the book.
  assert.ok(elapsed < 5000, `preparing the context took ${elapsed}ms`)
})
