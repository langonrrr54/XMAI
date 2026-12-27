// Run with node --test tests/opening.cjs (Node 22.15+).
// Readers decide in the first three chapters whether to follow a book. Two books written with the software both
// brought the golden finger in chapter 2 and gave the hero his first win in chapter 3. The outlines of the opening
// chapters are now checked for two things and rewritten when they fall short:
// 1. the golden finger appears within the first third of chapter 1
// 2. the hero has at least one small win in chapters 1 and 2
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
      'export const app={getAppPath:()=>process.cwd(),getPath:()=>process.env.XM_DATA_DIR,isPackaged:false}',
      'export const safeStorage={isEncryptionAvailable:()=>false,encryptString:(v)=>v,decryptString:(v)=>v}',
      'export default {}'
    ].join(';')
  )
registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: electronStub, shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

const book = {
  id: 'bk', title: '测一测', workType: 'novel', genre: '悬疑', synopsis: '一个能听见遗言的入殓师', tags: [],
  concept: { title: '测一测', synopsis: '一个能听见遗言的入殓师', tags: [], genre: '悬疑', hook: '', protagonist: '', goldenFinger: '触碰眼皮能听见死者的遗言', sellingPoints: [], openingScene: '' }
}
const slow = [
  { title: '债', goal: '签下债务文书', beats: ['去公证处签字', '被大伯数落', '回家'], hook: '来电' },
  { title: '守灵', goal: '第一次听见遗言', beats: ['给逝者净身', '听见声音', '找到钥匙'], hook: '有人要抢' },
  { title: '抽屉', goal: '拿回馆章', beats: ['开抽屉', '揭穿大伯', '得到谢仪'], hook: '字条的日期' }
]
const strong = [
  { title: '债', goal: '签文书时金手指登场', beats: ['去公证处签字', '碰到死者的手，第一次听见遗言', '凭这句话让经理收起合同'], hook: '来电' },
  { title: '守灵', goal: '凭遗言找到钥匙', beats: ['给逝者净身', '听见遗言', '凭遗言找到钥匙，当众揭穿二儿子'], hook: '有人要抢' },
  { title: '抽屉', goal: '拿回馆章', beats: ['开抽屉', '揭穿大伯', '得到谢仪'], hook: '字条的日期' }
]

test('the verdict is read only when both questions are answered, and the missing requirements are named', async () => {
  const O = await load('src/main/llm/opening.ts')
  assert.deepEqual(O.parseOpeningVerdict({ hookEarly: false, earlyWin: false, why: '金手指到第 2 章才出现' }), { hookEarly: false, earlyWin: false, why: '金手指到第 2 章才出现' })
  assert.equal(O.parseOpeningVerdict({ hookEarly: false }), null, 'an answer with one question left out is no answer')
  assert.equal(O.parseOpeningVerdict({ hookEarly: '是', earlyWin: true }), null)
  assert.equal(O.parseOpeningVerdict(null), null)
  assert.equal(O.openingScore({ hookEarly: true, earlyWin: false }), 1)
  assert.equal(O.openingProblems({ hookEarly: false, earlyWin: false }).length, 2, 'both requirements are named when neither is met')
  assert.match(O.openingProblems({ hookEarly: true, earlyWin: false })[0], /第 1~2 章里/, 'only the requirement that is not met is named')
  assert.equal(O.openingProblems({ hookEarly: true, earlyWin: false }).length, 1)
})

test('a rewritten outline is usable only when it has the same number of chapters, each with a title', async () => {
  const O = await load('src/main/llm/opening.ts')
  assert.equal(O.usableRevisedOutlines({ chapters: strong }, 3).length, 3)
  assert.equal(O.usableRevisedOutlines({ chapters: strong.slice(0, 2) }, 3), null, 'too few chapters')
  assert.equal(O.usableRevisedOutlines({ chapters: [strong[0], { goal: '没有标题' }, strong[2]] }, 3), null)
  assert.equal(O.usableRevisedOutlines({}, 3), null)
})

test('the instructions carry the two requirements', async () => {
  const O = await load('src/main/llm/opening.ts')
  const P = await load('src/main/llm/prompts.ts')
  assert.match(O.openingCheckSystem(), /前三分之一/)
  assert.match(O.openingCheckSystem(), /第 1 章到第 2 章里，主角是不是至少有一次实实在在的小胜利/)
  const prompt = O.openingCheckUserPrompt(book, slow)
  assert.match(prompt, /【金手指】触碰眼皮能听见死者的遗言/, 'the book\'s golden finger is named, so the check knows what to look for')
  assert.match(prompt, /【第 2 章 守灵】/, 'the outlines are numbered from 1')
  assert.match(O.openingFixSystem(), /章数必须和原来一样/)
  assert.match(O.openingFixUserPrompt(book, slow, O.openingProblems({ hookEarly: false, earlyWin: true })), /1\. 第 1 章的前三分之一之内，金手指/, 'only the requirement that is not met is asked for')
  // The writer is told the same for chapters 1 and 2
  assert.match(P.writerSystem(null, 2200, false, 1), /必须在本章前三分之一之内登场/)
  assert.match(P.writerSystem(null, 2200, false, 1), /不要让他整章只会忍/)
  assert.match(P.writerSystem(null, 2200, false, 2), /必须已经有过至少一次实实在在的小胜利/)
  assert.ok(!/如果有金手指，这一章让它/.test(P.writerSystem(null, 2200, false, 2)), 'chapter 2 no longer invites the golden finger to appear for the first time')
  assert.match(P.chapterOutlineSystem(), /第 1 章的前三分之一之内/)
  assert.match(P.volumeOutlineSystem(), /第 1 章的前三分之一之内/)
  assert.match(P.reviewSystem('novel', 1), /是否在本章前三分之一之内就登场了/)
  assert.match(P.reviewSystem('novel', 2), /至少一次实实在在的小胜利/)
})

/** A stand-in model: the check answers as told each time; the rewrite answers with the given outlines */
function startStub(checks, rewritten) {
  const state = { checks: 0, fixes: 0 }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw)
      const system = (body.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n')
      let content
      if (/开篇编辑/.test(system)) {
        content = JSON.stringify(checks[Math.min(state.checks, checks.length - 1)])
        state.checks++
      } else if (/把要求做到/.test(system)) {
        state.fixes++
        content = JSON.stringify({ chapters: rewritten })
      } else {
        content = JSON.stringify({ chapters: slow })
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content } }] }))
    })
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, state, base: `http://127.0.0.1:${server.address().port}` })))
}

async function setup(t, stub) {
  const db = await load('src/main/db/database.ts')
  const R = await load('src/main/db/repo.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-opening-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  saveSettings({ model: { baseUrl: stub.base, apiKey: 'k', models: { default: 'stub', planner: 'stub', judge: 'stub', writer: 'stub', summarizer: 'stub', embedding: '' } } })
  R.bookRepo.create(book)
  return R
}

test('when the opening chapters fall short, the outlines are rewritten and the rewritten ones are saved', async (t) => {
  // First check: nothing is met. After the rewrite: both are met
  const stub = await startStub([{ hookEarly: false, earlyWin: false, why: '金手指到第 2 章才出现，主角到第 3 章才赢' }, { hookEarly: true, earlyWin: true, why: '做到了' }], strong)
  t.after(() => new Promise((r) => stub.server.close(r)))
  await setup(t, stub)
  const { generateChapterOutlines } = await load('src/main/pipeline/bookForge.ts')
  const saved = await generateChapterOutlines('bk', 1, 3)
  assert.equal(stub.state.checks, 2, 'checked before and after the rewrite')
  assert.equal(stub.state.fixes, 1, 'rewritten once')
  assert.ok(saved[0].goal.startsWith('本章目标：签文书时金手指登场'), 'the rewritten outline is what gets saved')
  assert.equal(saved.length, 3)
  assert.equal(saved[2].chapterNo ?? saved[2].seq, 3, 'the chapters keep their numbers')
})

test('a rewrite that does not make things better is not used', async (t) => {
  // The check says no both times, so the rewrite is asked for twice and never adopted
  const stub = await startStub([{ hookEarly: false, earlyWin: false, why: '都没做到' }], strong)
  t.after(() => new Promise((r) => stub.server.close(r)))
  await setup(t, stub)
  const { generateChapterOutlines } = await load('src/main/pipeline/bookForge.ts')
  const saved = await generateChapterOutlines('bk', 1, 3)
  assert.equal(stub.state.fixes, 2, 'two attempts are made at the most')
  assert.ok(saved[0].goal.startsWith('本章目标：签下债务文书'), 'the original outline is kept')
})

test('when the opening chapters already meet both requirements nothing is rewritten; chapters after the third are not checked', async (t) => {
  const stub = await startStub([{ hookEarly: true, earlyWin: true, why: '做到了' }], strong)
  t.after(() => new Promise((r) => stub.server.close(r)))
  await setup(t, stub)
  const { generateChapterOutlines } = await load('src/main/pipeline/bookForge.ts')
  await generateChapterOutlines('bk', 1, 3)
  assert.equal(stub.state.checks, 1)
  assert.equal(stub.state.fixes, 0, 'nothing to rewrite')
  await generateChapterOutlines('bk', 4, 3)
  assert.equal(stub.state.checks, 1, 'outlines for chapters after the third are not checked')
})
