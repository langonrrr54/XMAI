// Run with node --test tests/review-issues.cjs (Node 22.15+).
// The review model does not give the same findings every time it reads a chapter. Problems it found
// are therefore kept in a file, and every later review first goes through the ones still open:
// - the text has not changed: the old problems stay, even if the model does not mention them again
// - the text has changed: a problem is closed only when the model says it is gone
// - a problem the user marked as handled does not come back because the model mentions it again
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

// The stand-in for Electron records the handlers the app registers, so a test can call them the way the window does.
const ELECTRON_STUB = [
  'export const app={getAppPath:()=>process.cwd(),getPath:()=>process.cwd(),isReady:()=>true,isPackaged:false,on:()=>{},whenReady:async()=>{},quit:()=>{}};',
  'export const safeStorage={isEncryptionAvailable:()=>false};',
  'export const ipcMain={handle:(channel,fn)=>{globalThis.__xmHandlers.set(channel,fn)}};',
  'export const BrowserWindow=class{static getAllWindows(){return[]}};',
  'export const session={fromPartition:()=>({on:()=>{},webRequest:{onBeforeSendHeaders:()=>{},onHeadersReceived:()=>{}}})};',
  'export const dialog={};export const clipboard={};export const shell={};export const Menu={buildFromTemplate:()=>({})};',
  'export const net={request:()=>({on:()=>{},end:()=>{}})};'
].join('')
globalThis.__xmHandlers = new Map()

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: 'data:text/javascript,' + encodeURIComponent(ELECTRON_STUB), shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

async function setup(t) {
  const db = await load('src/main/db/database.ts')
  const R = await load('src/main/db/repo.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-issues-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  R.bookRepo.create({ id: 'bk', title: 't', workType: 'novel', genre: 'g', synopsis: '', tags: [], targetChapters: 100, wordsPerChapter: 2000 })
  return R
}

const issue = (description, severity = 'medium') => ({ type: 'logic', severity, description, evidence: '', suggestion: '' })
const OLD = '二儿子在分钱场面中没有交代去向。'
const OTHER = '第2章的另一个问题。'
const none = new Map()

test('the text signature changes when the text changes, and not when only spaces change', async (t) => {
  const R = await setup(t)
  const a = R.contentSignature('他把烟摸出来，没点。\n\n院子里没人接话。')
  assert.equal(R.contentSignature('他把烟摸出来，没点。 院子里没人接话。'), a, 'spaces and line breaks do not count as a change')
  assert.notEqual(R.contentSignature('他把烟摸出来，点着了。\n\n院子里没人接话。'), a)
  // A single character changed in the middle of a long text, with the same length
  const long = Array.from({ length: 30 }, (_, i) => `沈一舟数了数箱子，这是第${i + 1}次清点，一共一百二十箱。`).join('')
  const s = R.contentSignature(long)
  assert.equal(R.contentSignature(long), s, 'the same text gives the same signature')
  assert.notEqual(R.contentSignature(long.replace('一百二十', '一百三十')), s, 'one changed number gives a different signature')
  assert.notEqual(R.contentSignature(long.replace('沈一舟', '沈一州')), s, 'one changed character gives a different signature')
  assert.notEqual(R.contentSignature('短句'), s)
})

test('a problem found by a review is filed with the text it was found in', async (t) => {
  const R = await setup(t)
  const open = R.reviewIssueRepo.keep('bk', 1, R.contentSignature('正文'), [issue(OLD)], [], none)
  assert.equal(open.length, 1)
  assert.equal(open[0].contentSig, R.contentSignature('正文'))
  assert.equal(open[0].status, 'open')
})

test('an old problem stays while the text is unchanged, even when nothing in the next review points to it', async (t) => {
  const R = await setup(t)
  const sig = R.contentSignature('第一版正文')
  R.reviewIssueRepo.keep('bk', 1, sig, [issue(OLD)], [], none)
  const before = R.reviewIssueRepo.open('bk', 1)
  // The next review of the same text finds nothing new
  const open = R.reviewIssueRepo.keep('bk', 1, sig, [], before, none)
  assert.deepEqual(open.map((i) => i.description), [OLD], 'the text did not change, so the problem cannot have disappeared')
})

test('after the text is changed, an old problem closes when nothing in the review points to it', async (t) => {
  const R = await setup(t)
  R.reviewIssueRepo.keep('bk', 1, R.contentSignature('第一版正文'), [issue(OLD), issue(OTHER)], [], none)
  const before = R.reviewIssueRepo.open('bk', 1)
  const changed = R.contentSignature('改过的正文')
  // The review now mentions the second problem in other words and says it is the old second one
  const reworded = '分钱那场戏里，二儿子没交代去向。'
  const links = new Map([[reworded, before.find((r) => r.description === OTHER)]])
  const open = R.reviewIssueRepo.keep('bk', 1, changed, [issue(reworded)], before, links)
  assert.equal(open.length, 1)
  assert.equal(open[0].description, reworded, 'the old problem is kept once, with the newest wording')
  assert.equal(open[0].lastSeenSig, changed)
})

test('the same problem worded differently is not filed twice', async (t) => {
  const R = await setup(t)
  const sig = R.contentSignature('正文')
  R.reviewIssueRepo.keep('bk', 1, sig, [issue(OLD), issue(OTHER)], [], none)
  const before = R.reviewIssueRepo.open('bk', 1)
  // The review describes the first problem in other words and points to the old first one
  const reworded = '核心推理不成立：二儿子在分钱时消失了。'
  const links = new Map([[reworded, before.find((r) => r.description === OLD)]])
  const open = R.reviewIssueRepo.keep('bk', 1, sig, [issue(reworded, 'high')], before, links)
  assert.equal(open.length, 2, 'still two problems, not three')
  assert.deepEqual(open.map((i) => i.description), [reworded, OTHER])
  assert.equal(open[0].severity, 'high', 'the severity follows the newest review')
  // A third review with yet another wording: still two
  const again = '分钱一场，二儿子不知何时走了。'
  const links2 = new Map([[again, open[0]]])
  assert.equal(R.reviewIssueRepo.keep('bk', 1, sig, [issue(again)], open, links2).length, 2)
})

test('a new problem the review does not link to anything is filed as new', async (t) => {
  const R = await setup(t)
  const sig = R.contentSignature('正文')
  R.reviewIssueRepo.keep('bk', 1, sig, [issue(OLD)], [], none)
  const before = R.reviewIssueRepo.open('bk', 1)
  const open = R.reviewIssueRepo.keep('bk', 1, sig, [issue(OLD), issue('一个全新的问题。')], before, new Map([[OLD, before[0]]]))
  assert.deepEqual(open.map((i) => i.description), [OLD, '一个全新的问题。'])
})

test('a problem the user marked as handled stays closed when the review points to it again', async (t) => {
  const R = await setup(t)
  R.reviewIssueRepo.keep('bk', 1, R.contentSignature('正文'), [issue(OLD)], [], none)
  const row = R.reviewIssueRepo.open('bk', 1)[0]
  R.reviewIssueRepo.resolve(row.id)
  assert.equal(R.reviewIssueRepo.open('bk', 1).length, 0)
  // The review mentions it again, both as the same wording and as linked to the old one
  R.reviewIssueRepo.keep('bk', 1, R.contentSignature('正文'), [issue(OLD)], [row], new Map([[OLD, row]]))
  assert.equal(R.reviewIssueRepo.open('bk', 1).length, 0, 'it is neither reopened nor filed as new')
  R.reviewIssueRepo.reopen(row.id)
  assert.equal(R.reviewIssueRepo.open('bk', 1).length, 1, 'the user can open it again')
})

test('problems are listed per chapter and removed with the book', async (t) => {
  const R = await setup(t)
  R.reviewIssueRepo.keep('bk', 2, R.contentSignature('二'), [issue('第二章的问题')], [], none)
  R.reviewIssueRepo.keep('bk', 5, R.contentSignature('五'), [issue('第五章的问题')], [], none)
  assert.deepEqual(R.reviewIssueRepo.openOfBook('bk').map((i) => i.chapterNo), [2, 5])
  R.bookRepo.remove('bk')
  assert.equal(R.reviewIssueRepo.openOfBook('bk').length, 0, 'deleting the book removes its review problems')
})

test('a review keeps the old problems in what it returns and hands them to the model', async (t) => {
  const http = require('node:http')
  const { saveSettings } = await load('src/main/settings.ts')
  const M = await load('src/main/memory/memoryService.ts')
  const P = await load('src/main/llm/prompts.ts')
  const state = { reply: { issues: [], score: 90 }, prompts: [] }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      state.prompts.push((JSON.parse(raw).messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n'))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(state.reply) } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  const R = await setup(t)
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', judge: 'stub', embedding: '' } } })
  const text = '他把烟摸出来，没点。\n\n院子里没人接话。'

  // First review: one problem. A review now reads the chapter twice; the second reading is handed what the
  // first one found. The stand-in answers the same both times, so the problem is reported once.
  state.reply = { issues: [issue(OLD)], score: 70 }
  state.prompts = []
  const first = await M.checkConsistency(text, '', 'novel', 1, undefined, undefined, 'bk')
  assert.equal(first.length, 1)
  assert.equal(R.reviewIssueRepo.open('bk', 1).length, 1)
  assert.equal(state.prompts.length, 2, 'the chapter is read twice')
  assert.ok(!state.prompts[0].includes('已经找到的问题') && !state.prompts[0].includes('发现过的问题'), 'the first reading has no list to go through')
  assert.ok(
    state.prompts[1].includes('第一遍审校已经找到的问题') && state.prompts[1].includes(OLD),
    'the second reading is handed what the first one found'
  )

  // Second review of the same text: the model finds nothing this time.
  // The text has not changed, so the old problem is kept and still reported.
  state.reply = { issues: [], score: 90 }
  state.prompts = []
  const second = await M.checkConsistency(text, '', 'novel', 1, undefined, undefined, 'bk')
  assert.ok(state.prompts[0].includes('以前在这一章发现过的问题'), 'the previous problem is handed to the model')
  assert.ok(state.prompts[0].includes(OLD))
  assert.doesNotMatch(P.reviewSystem('novel', 1), /previousCheck/, 'the model is not asked for a separate answer list')
  assert.equal(second.length, 1, 'the old problem is still reported')
  assert.equal(R.reviewIssueRepo.open('bk', 1).length, 1)

  // Without a book id nothing is filed, and the review behaves as before
  const plain = await M.checkConsistency(text, '', 'novel', 2)
  assert.equal(plain.length, 0)
  assert.equal(R.reviewIssueRepo.openOfBook('bk').length, 1)

  // The text is changed and the model no longer mentions the problem: it is closed
  state.reply = { issues: [], score: 95 }
  const third = await M.checkConsistency(text.replace('没点', '点着了'), '', 'novel', 1, undefined, undefined, 'bk')
  assert.equal(third.length, 0)
  assert.equal(R.reviewIssueRepo.open('bk', 1).length, 0, 'the problem is closed')

  // The model mentions the same problem again in other words and points to the old one by its number.
  // It is filed as the same problem, not as a new one, and it is open again because it was closed by a review,
  // not by the user.
  const reworded = '核心推理不成立：烟没点着却有烟灰。'
  state.reply = { issues: [{ ...issue(reworded, 'high'), sameAs: 1 }], score: 80 }
  const fourth = await M.checkConsistency(text.replace('没点', '点着了'), '', 'novel', 1, undefined, undefined, 'bk')
  assert.equal(fourth.length, 1)
  const filed = R.reviewIssueRepo.open('bk', 1)
  assert.equal(filed.length, 1)
  assert.equal(filed[0].description, reworded, 'the old entry is updated, no second entry is added')
  assert.equal(filed[0].severity, 'high')

  // A new problem the model does not link to anything: filed as new, next to the old one
  state.reply = { issues: [{ ...issue(reworded, 'high'), sameAs: 1 }, issue('一个全新的问题。')], score: 70 }
  const fifth = await M.checkConsistency(text.replace('没点', '点着了'), '', 'novel', 1, undefined, undefined, 'bk')
  assert.equal(fifth.length, 2)
  assert.deepEqual(R.reviewIssueRepo.open('bk', 1).map((i) => i.description), [reworded, '一个全新的问题。'])

  // A problem the user marked as handled is no longer in the list handed to the model, so the model
  // cannot point to it; and if it describes the same thing again as a new finding, it stays closed only
  // when the wording is the one the user handled.
  const handled = R.reviewIssueRepo.open('bk', 1)[1]
  assert.equal(handled.description, '一个全新的问题。')
  R.reviewIssueRepo.resolve(handled.id)
  const before = R.reviewIssueRepo.open('bk', 1).map((i) => i.description)
  assert.deepEqual(before, [reworded], 'the handled problem is no longer open')
  state.reply = { issues: [{ ...issue('一个全新的问题。'), sameAs: 0 }, { ...issue(reworded), sameAs: 1 }], score: 70 }
  await M.checkConsistency(text.replace('没点', '点着了'), '', 'novel', 1, undefined, undefined, 'bk')
  assert.deepEqual(R.reviewIssueRepo.open('bk', 1).map((i) => i.description), [reworded], 'the handled problem is not added again')
})

test('a review reads the chapter twice and adds what only the second reading found', async (t) => {
  const http = require('node:http')
  const { saveSettings } = await load('src/main/settings.ts')
  const M = await load('src/main/memory/memoryService.ts')
  const FIRST = '靠摸复印件分辨不出打印体。'
  const SECOND = '二儿子在分钱场面中没有交代去向。'
  const THIRD = '长明灯前后状态不一致。'
  // The first reading finds two problems; the second reading finds the first two and one more
  const replies = [
    { issues: [issue(FIRST), issue(SECOND)], score: 70 },
    { issues: [issue(FIRST), issue(SECOND, 'high'), issue(THIRD)], score: 70 }
  ]
  let calls = 0
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(replies[Math.min(calls++, replies.length - 1)]) } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  const R = await setup(t)
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', judge: 'stub', embedding: '' } } })

  const found = await M.checkConsistency('正文', '设定', 'novel', 1, undefined, undefined, 'bk')
  assert.equal(calls, 2, 'the chapter was read twice')
  assert.deepEqual(found.map((i) => i.description).sort(), [FIRST, SECOND, THIRD].sort(), 'the problem only the second reading found is added')
  assert.deepEqual(R.reviewIssueRepo.open('bk', 1).map((i) => i.description).sort(), [FIRST, SECOND, THIRD].sort(), 'each is filed once')
  assert.equal(found.filter((i) => i.description === SECOND)[0].severity, 'high', 'the same problem keeps the more severe of the two readings')
})

test('the second reading points to the old problem through the first reading, not through the older list', async (t) => {
  const http = require('node:http')
  const { saveSettings } = await load('src/main/settings.ts')
  const M = await load('src/main/memory/memoryService.ts')
  const R = await setup(t)
  const text = '他把烟摸出来，没点。\n\n院子里没人接话。'
  // An open problem left by an earlier review
  const sig = R.contentSignature(text)
  R.reviewIssueRepo.keep('bk', 1, sig, [issue(OLD)], [], none)
  const oldRow = R.reviewIssueRepo.open('bk', 1)[0]
  // Reading 1: the old problem in other words, plus a new one. sameAs 1 is the old problem.
  // Reading 2: both again, with the numbers now referring to reading 1's list (1 = the old problem).
  const OLD2 = '分钱时二儿子不知何时走了。'
  const NEW = '长明灯前后不一致。'
  const replies = [
    { issues: [{ ...issue(OLD2), sameAs: 1 }, { ...issue(NEW), sameAs: 0 }], score: 70 },
    { issues: [{ ...issue(OLD2, 'high'), sameAs: 1 }, { ...issue(NEW), sameAs: 2 }], score: 70 }
  ]
  let calls = 0
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(replies[Math.min(calls++, 1)]) } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', judge: 'stub', embedding: '' } } })

  const found = await M.checkConsistency(text, '', 'novel', 1, undefined, undefined, 'bk')
  assert.equal(calls, 2)
  assert.deepEqual(found.map((i) => i.description).sort(), [OLD2, NEW].sort())
  const open = R.reviewIssueRepo.open('bk', 1)
  assert.equal(open.length, 2, 'two problems: the old one with its new wording, and the new one')
  assert.equal(open.filter((i) => i.id === oldRow.id).length, 1, 'the old problem is updated in place, not filed again')
  assert.equal(open.find((i) => i.id === oldRow.id).description, OLD2)
  assert.equal(open.find((i) => i.id === oldRow.id).severity, 'high')
})

test('the same problem described twice with a small difference in wording is one problem, not two', async (t) => {
  const http = require('node:http')
  const { saveSettings } = await load('src/main/settings.ts')
  const M = await load('src/main/memory/memoryService.ts')
  const R = await setup(t)
  // From a review with the real model. The chapter is read twice, and the two readings described the same
  // problems in almost the same words: a comma for a full stop, a 了 or a 落 more or less. Word for word they
  // are different, so both were reported and both were filed.
  const pairs = [
    ['陈默明确要求看合同，马骏答复已复印一份，但直到离场只递出催收函，合同复印件始终没有交到陈默手里；主角本章的目标就是摸清债务细节，这条关键诉求被无声跳过，之后也没有任何交代。',
      '陈默明确要求看合同，马骏答复已复印一份，但直到离场只递出催收函，合同复印件始终没有交到陈默手里。主角本章的目标就是摸清债务细节，这条关键诉求被无声跳过，之后也没有任何交代。'],
    ['同一个动作在一句里重复叙述，「蹭了蹭」与「蹭了两下」意思重叠，拖慢了结尾段落的节奏，削弱了按排期表这个收束动作的力度。',
      '同一个动作在一句里重复叙述，「蹭了蹭」与「蹭了两下」意思重叠，拖慢结尾段的节奏，削弱按排期表这个收束动作的力度。']
  ]
  // The text of the chapter holds the lines the second problem quotes
  const text = '他拿拇指在表蒙上蹭了蹭，蹭了两下，然后从兜里掏出那张填了周秀兰的排期表。'
  const replies = [
    { issues: pairs.map(([a]) => issue(a)), score: 70 },
    { issues: pairs.map(([, b]) => issue(b)), score: 70 }
  ]
  let calls = 0
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(replies[Math.min(calls++, 1)]) } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', judge: 'stub', embedding: '' } } })

  const found = await M.checkConsistency(text, '设定', 'novel', 1, undefined, undefined, 'bk')
  assert.equal(found.length, 2, 'two problems, not four')
  assert.equal(R.reviewIssueRepo.open('bk', 1).length, 2, 'and two on file')
  // Problems that differ in meaning are not merged
  const others = [
    ['排期表的形态前后矛盾：先写成本，结尾变成那张。', '排期表的形态前后矛盾：先写成本，结尾变成那张。'],
    ['二儿子在分钱场面中没有交代去向。', '二儿子在分钱场面中没有交代去向。']
  ]
  const second = [
    { issues: others.map(([a]) => issue(a)), score: 70 },
    { issues: others.map(([, b]) => issue(b)), score: 70 }
  ]
  let n = 0
  const server2 = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(second[Math.min(n++, 1)]) } }] }))
    })
  })
  await new Promise((r) => server2.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server2.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server2.address().port}`, apiKey: 'k', models: { default: 'stub', judge: 'stub', embedding: '' } } })
  assert.equal((await M.checkConsistency('另一章正文', '设定', 'novel', 2, undefined, undefined, 'bk')).length, 2, 'problems that differ in meaning stay separate')
})

test('short descriptions of the same problem that differ by a word or two are one problem', async (t) => {
  const R = await setup(t)
  // Review findings on a short problem are often under 12 characters after punctuation is stripped.
  // They used to be left out of the comparison, so two wordings that differed by a few characters were filed twice.
  assert.equal(R.sameIssue('存折流水缺少近三年账目。', '存折流水缺了近三年账目。'), true, 'a short description that differs by one or two characters is the same problem')
  assert.equal(R.sameIssue('存折流水只写两笔，金额对不上。', '存折流水只写两笔金额对不上。'), true, 'punctuation alone does not make a new problem')
  // Short descriptions that say different things stay separate
  assert.equal(R.sameIssue('结尾变成那张', '结尾变成那堆纸'), false, 'short descriptions with different endings are different problems')
  assert.equal(R.sameIssue('人物动机不足', '人物动机不够'), false, 'too short to tell; keep them separate')
  // Both wordings in one review's list: filed once
  R.reviewIssueRepo.keep('bk', 1, R.contentSignature('正文'), [issue('存折流水缺少近三年账目。'), issue('存折流水缺了近三年账目。')], [], none)
  assert.deepEqual(R.reviewIssueRepo.open('bk', 1).map((i) => i.description), ['存折流水缺少近三年账目。'], 'the two short wordings are filed as one problem')
})

test('one problem reported twice in long sentences worded differently is one problem', async (t) => {
  const R = await setup(t)
  // A real pair from a chapter 4 trial: the two readings both noticed that the copy of the will is used before anyone
  // hands it over, but fewer than 80% of the characters line up, so it used to be filed twice
  const a1 = '遗书复印件的来路没有交代。周琴只递过一张纸，陈默还回去后忽然写「收下周琴带来的复印件」，后文又多次使用这张复印件，读者会疑惑复印件到底什么时候到了陈默手里。'
  const a2 = '周琴只从兜里掏出一张纸递给陈默，陈默展开看完后“折好还回去”，紧接着却写“收下周琴带来的复印件”，此前没有交代周琴另给过复印件，读者会疑惑这份复印件从何而来。'
  assert.equal(R.sameIssue(a1, a2), true, 'the same gap in two wordings is one problem')
  // A different problem in the same chapter (same characters, different matter) stays separate
  const b = '陈默去出租屋接运遗体时写“跟车到了地方”，但本章没有交代司机是谁、灵车由谁驾驶，陈默自己不会开车，这个“跟车”细节让读者疑惑殡仪馆目前人手紧张的情况下司机从何而来。'
  assert.equal(R.sameIssue(a2, b), false, 'a different problem stays separate')
  // Short sentences are not compared this way
  assert.equal(R.sameIssue('存折流水缺少近三年账目。', '复印件来路没交代清楚。'), false, 'short sentences stay separate')
  R.reviewIssueRepo.keep('bk', 1, R.contentSignature('正文'), [issue(a1), issue(a2)], [], none)
  assert.equal(R.reviewIssueRepo.open('bk', 1).length, 1, 'filed once')
})

test('one problem reported three times inside the same reading, in three wordings, is one problem', async (t) => {
  const http = require('node:http')
  const { saveSettings } = await load('src/main/settings.ts')
  const M = await load('src/main/memory/memoryService.ts')
  const R = await setup(t)
  // From a review with the real model after an auto-fix: the model described the same problem (葛守义 is
  // hard of hearing, yet he answers a question said at normal volume behind his back) three times in one
  // reply, each time in other words, and all three were reported and filed.
  const three = [
    '葛守义耳背设定与后文表现不符的问题仍在：正文明确写他耳背、说话跟喊似的，但他起身背对陈默走向茶炉后，陈默用正常音量问了一句「你知道了？」，他没回头、人已在门房里，却立刻完整听到并详细作答，听觉表现前后不一。',
    '葛守义耳背设定与后文表现不符：正文明确写他耳背、说话跟喊似的，但他起身往茶炉走、没回头、声音从门房里传出时，陈默用正常音量问「你知道了？」，他立刻完整听到并详细作答，前后不一。',
    '葛守义耳背设定与后文表现不符：前文明确写他耳背、说话跟喊似的，随后他背对陈默走向茶炉时，陈默用正常音量问「你知道了？」，他没回头却立刻完整听到并详细作答。'
  ]
  const other = '结尾「那辆车果然还停着」没有先行词：全章从未交代陈广发是开车来的。'
  // Both readings answer the same: the other problem and the one described three times
  const reply = { issues: [issue(other), ...three.map((d) => issue(d))], score: 70 }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', judge: 'stub', embedding: '' } } })
  // The chapter holds the lines the descriptions quote
  const text = '就是耳背，说话跟喊似的。\n陈默问他：「你知道了？」\n葛守义没回头，声音从门房里传出来。\n坡下路口，那辆车果然还停着。'
  const found = await M.checkConsistency(text, '设定', 'novel', 1, undefined, undefined, 'bk')
  assert.equal(found.length, 2, 'two problems: the other one, and the one that was described three times')
  assert.equal(R.reviewIssueRepo.open('bk', 1).length, 2, 'and two on file')
})

test('the review prompt numbers the previous problems and asks the model to point to them', async () => {
  const P = await load('src/main/llm/prompts.ts')
  const material = P.reviewUserPrompt('正文', '设定', [{ no: 1, description: '第一个旧问题' }, { no: 2, description: '第二个旧问题' }])
  assert.match(material, /第1条：第一个旧问题/)
  assert.match(material, /第2条：第二个旧问题/)
  assert.match(material, /sameAs/)
  assert.match(P.reviewSystem('novel', 1), /sameAs/)
  assert.ok(!P.reviewUserPrompt('正文', '设定', []).includes('发现过的问题'), 'nothing about previous problems when there are none')
})

test('a review reply with some malformed entries keeps the good ones', async (t) => {
  const http = require('node:http')
  const { saveSettings } = await load('src/main/settings.ts')
  const M = await load('src/main/memory/memoryService.ts')
  // The review runs several passes at once, so the stand-in answers every request of one review
  // with the same reply. The reply is captured at the moment the review starts.
  let reply = { issues: [], score: 90 }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  await setup(t)
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', judge: 'stub', embedding: '' } } })
  const text = '他把烟摸出来，没点。\n\n院子里没人接话。'

  // One good entry, one without a description, one with a severity outside the allowed values, one that is not an object.
  // Every pass reports the same good entry; it is kept once.
  reply = { issues: [issue(OLD), { type: 'logic', severity: 'high' }, { type: 'logic', severity: 'critical', description: '严重程度不合规' }, '不是对象'], score: 70 }
  const found = await M.checkConsistency(text, '', 'novel', 1)
  assert.deepEqual(found.map((i) => i.description), [OLD], 'only the well-formed entry is kept, once')

  // All entries malformed in every pass: the review counts as failed
  reply = { issues: [{ type: 'logic', severity: 'high' }, '不是对象'], score: 70 }
  await assert.rejects(M.checkConsistency(text, '', 'novel', 1), /未返回有效的问题清单/)

  // An empty list is a valid answer: no problems
  reply = { issues: [], score: 95 }
  assert.equal((await M.checkConsistency(text, '', 'novel', 1)).length, 0)

  // Not a list at all, in every pass: failed
  reply = { score: 95 }
  await assert.rejects(M.checkConsistency(text, '', 'novel', 1), /未返回有效的问题清单/)
})

test('a problem is stored as the problem itself, without the wording of the review that reported it', async (t) => {
  const R = await setup(t)
  // The review model writes its findings against the text it has in front of it, and often starts with
  // "as pointed out last time" or ends with "still there". Stored like that, the next review reads
  // "still there" and repeats the problem without looking at what the text says now.
  const cases = [
    ['上次指出的三处病句原样保留：转账成功的界面停了停，主语错位。', '三处病句：转账成功的界面停了停，主语错位。'],
    ['葛守义欲言又止仍缺动机，问题原样保留。他刚收下补发的工资。', '葛守义欲言又止缺动机。他刚收下补发的工资。'],
    ['能力越级的问题仍在。按设定，一阶只能听到半句话。', '能力越级的问题。按设定，一阶只能听到半句话。'],
    ['这个问题依然存在：早晨去派出所，走回来天就黑了。', '早晨去派出所，走回来天就黑了。'],
    ['上一稿遗留的时间线问题原样保留：早晨进派出所，走回安息馆天就黑了。', '时间线问题：早晨进派出所，走回安息馆天就黑了。'],
    ['时间线问题依然存在。早晨去派出所，走回来天就黑了。', '时间线问题。早晨去派出所，走回来天就黑了。'],
    ['上次指出的能力越级问题仍未修复。', '能力越级问题。'],
    // Wordings the real model used after an auto-fix: what it said last time is put in the middle of the sentence
    ['擦表动作在同一句里重复叙述，前几轮已指出但正文未改：先写「蹭了蹭」，紧接又写「蹭了两下」，两个短语意思完全重叠。', '擦表动作在同一句里重复叙述：先写「蹭了蹭」，紧接又写「蹭了两下」，两个短语意思完全重叠。'],
    ['排期表这个道具的形态前后矛盾，前两轮审校指出的第3条问题仍未修改：先写成装订成「一本」的表册。', '排期表这个道具的形态前后矛盾：先写成装订成「一本」的表册。'],
    ['开场香烟的来历指向不明（对应清单第1、9条，未改）。按硬设定九，父母十年前已经去世。', '开场香烟的来历指向不明。按硬设定九，父母十年前已经去世。'],
    ['结尾钩子缺失的问题仍在：本章任务明确要求结尾钩子包含遗体当晚进馆。', '结尾钩子缺失的问题：本章任务明确要求结尾钩子包含遗体当晚进馆。'],
    ['结尾钩子缺失的问题仍未解决。本章任务要求周婆婆的遗体当晚进馆。', '结尾钩子缺失的问题。本章任务要求周婆婆的遗体当晚进馆。'],
    ['结尾擦表动作重复叙述的问题仍在。同一句话里把同一个动作写了两遍。', '结尾擦表动作重复叙述的问题。同一句话里把同一个动作写了两遍。'],
    // Quoted lines from the chapter are left as they are: "还在" or "仍" inside the quote is part of the text
    ['时间线仍矛盾：台词「我还在门口」与前文对不上。', '时间线矛盾：台词「我还在门口」与前文对不上。'],
    ['问题仍在：正文写「他仍在原地」。', '正文写「他仍在原地」。'],
    // A description that was fine to begin with is not touched
    ['遗书签名的位置前后矛盾。先写签名"落在纸背"。', '遗书签名的位置前后矛盾。先写签名"落在纸背"。'],
    ['二儿子在分钱场面中没有交代去向。', '二儿子在分钱场面中没有交代去向。']
  ]
  // Each wording is filed in a chapter of its own, so that this checks only how the wording is cleaned
  cases.forEach(([wording], n) => R.reviewIssueRepo.keep('bk', n + 1, R.contentSignature('正文'), [issue(wording)], [], none))
  assert.deepEqual(
    cases.map((_, n) => R.reviewIssueRepo.open('bk', n + 1).map((i) => i.description)),
    cases.map((c) => [c[1]])
  )
  // The same problem said in three ways (with and without a label, a word more or less) is filed once
  R.reviewIssueRepo.keep('bk', 50, R.contentSignature('正文'), [issue('早晨去派出所，走回来天就黑了。'), issue('时间线问题：早晨进派出所，走回安息馆天就黑了。'), issue('时间线问题。早晨去派出所，走回来天就黑了。')], [], none)
  assert.equal(R.reviewIssueRepo.open('bk', 50).length, 1)
  // A description that says nothing but "still there" is not a problem
  R.reviewIssueRepo.keep('bk', 60, R.contentSignature('正文'), [issue('这个问题依然存在。')], [], none)
  assert.equal(R.reviewIssueRepo.open('bk', 60).length, 0)
})

test('when the text was changed, an old problem the review repeats without quoting the text now is checked on its own', async (t) => {
  const http = require('node:http')
  const { saveSettings } = await load('src/main/settings.ts')
  const M = await load('src/main/memory/memoryService.ts')
  const R = await setup(t)
  const openCount = () => R.reviewIssueRepo.open('bk', 1).length
  // What the stand-in model was asked: null for a reading of the chapter, the question for a check of an old problem
  const state = { reply: null, stale: null, asks: [] }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const messages = JSON.parse(raw).messages || []
      const user = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n')
      const isStale = messages.some((m) => m.role === 'system' && m.content.includes('哪些意见已经落实'))
      let answer
      if (isStale) {
        state.asks.push(user)
        answer = state.stale
      } else {
        state.asks.push(null)
        answer = state.reply
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', judge: 'stub', embedding: '' } } })
  const text = '他把烟摸出来，没点。\n\n院子里没人接话。'
  const CHANGED = text.replace('没点', '点着了')
  const readings = () => state.asks.filter((a) => a === null).length
  const checks = () => state.asks.filter(Boolean)

  // First review of the chapter: one problem
  state.reply = { issues: [issue(OLD)], score: 70 }
  await M.checkConsistency(text, '', 'novel', 1, undefined, undefined, 'bk')
  assert.equal(openCount(), 1)

  // The text has changed. The review repeats the old problem without quoting a line of the text as it is now.
  // The check says it is gone.
  state.reply = { issues: [{ ...issue(OLD), sameAs: 1 }], score: 70 }
  state.stale = { checks: [{ no: 1, stillThere: false, reason: '烟已经点着了', evidence: '' }] }
  state.asks = []
  const second = await M.checkConsistency(CHANGED, '', 'novel', 1, undefined, undefined, 'bk')
  assert.equal(readings(), 2, 'the chapter is still read twice')
  assert.equal(checks().length, 1, 'the old problem is checked once, on its own')
  assert.ok(checks()[0].includes('需要逐条复核的旧问题') && checks()[0].includes(OLD), 'the check asks whether the old problem is still there')
  assert.ok(checks()[0].includes('点着了'), 'the check is given the text as it is now')
  assert.equal(second.length, 0, 'the problem is no longer reported')
  assert.equal(openCount(), 0, 'and it is closed')

  // The review quotes a line of the text as it is now: the problem counts as still there, nothing is checked
  state.reply = { issues: [{ ...issue(OLD), evidence: '正文写"院子里没人接话"', sameAs: 1 }], score: 70 }
  state.stale = { checks: [] }
  state.asks = []
  const third = await M.checkConsistency(CHANGED, '', 'novel', 1, undefined, undefined, 'bk')
  assert.equal(checks().length, 0, 'a quote from the text now is enough')
  assert.equal(third.length, 1, 'the problem is reported')
  // The check had closed it before. The review reports it again, so it is open again (not hidden as
  // a problem that was already handled: only the user can mark a problem as handled)
  assert.equal(openCount(), 1, 'and it is open again')

  // The check cannot be understood: the problem stays as the review reported it
  state.reply = { issues: [{ ...issue(OLD), sameAs: 1 }], score: 70 }
  state.stale = { checks: 'not a list' }
  state.asks = []
  const fourth = await M.checkConsistency(CHANGED, '', 'novel', 1, undefined, undefined, 'bk')
  assert.equal(checks().length, 1)
  assert.equal(fourth.length, 1, 'a failed check changes nothing')
  assert.equal(openCount(), 1)

  // The check says it is still there: the problem stays, even without a line quoted from the text
  state.stale = { checks: [{ no: 1, stillThere: true, reason: '', evidence: '正文写"他把烟点了" 然后走了' }] }
  state.asks = []
  const fifth = await M.checkConsistency(CHANGED, '', 'novel', 1, undefined, undefined, 'bk')
  assert.equal(checks().length, 1)
  assert.equal(fifth.length, 1, 'a real problem is never closed on a guess')
  assert.equal(openCount(), 1)

  // The check gives no clear answer: the problem stays
  state.stale = { checks: [{ no: 1, reason: '说不准' }] }
  state.asks = []
  assert.equal((await M.checkConsistency(CHANGED, '', 'novel', 1, undefined, undefined, 'bk')).length, 1)
  assert.equal(openCount(), 1)

  // The check now says it is gone. But the text has not changed since the problem was last confirmed
  // as still there, and a problem cannot disappear from text that did not change: it stays
  state.stale = { checks: [{ no: 1, stillThere: false, reason: '', evidence: '' }] }
  state.asks = []
  assert.equal((await M.checkConsistency(CHANGED, '', 'novel', 1, undefined, undefined, 'bk')).length, 1, 'a problem confirmed in this very text is kept')
  assert.equal(openCount(), 1)
})

