// Run with node --test tests/targeted-fix.cjs (Node 22.15+).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

// Fixing a chapter must change only what the problems are about.
// The model returns "replace this exact text with that", and the app applies each edit on its own.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: 'data:text/javascript,export const app={getAppPath:()=>process.cwd()},safeStorage={}', shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

const TEXT = [
  '他数了数车斗里的档案箱，一共一百二十箱，一箱没少。',
  '“还有二百一十里。”掌柜说。',
  '他算了算箱子总重：一百二十箱，每箱五十斤，一共是五千斤。',
  '他躺在床上，慢慢睡着了。'
].join('\n')

test('only the sentences with the mistakes are replaced; the rest of the chapter is untouched', async () => {
  const { applyEdits } = await load('src/main/memory/memoryService.ts')
  const result = applyEdits(TEXT, [
    { original: '“还有二百一十里。”掌柜说。', replacement: '“还有一百四十里。”掌柜说。' },
    { original: '一共是五千斤。', replacement: '一共是六千斤。' }
  ])
  assert.ok(result, 'the edits were applied')
  assert.equal(result.applied, 2)
  assert.equal(result.text, TEXT.replace('二百一十里', '一百四十里').replace('五千斤', '六千斤'), 'every other character is the same')
})

test('an edit whose original text is not in the chapter, or is ambiguous, is skipped', async () => {
  const { applyEdits } = await load('src/main/memory/memoryService.ts')
  // Not in the text at all.
  assert.equal(applyEdits(TEXT, [{ original: '这句话正文里没有。', replacement: '别的。' }]), null, 'nothing to apply')
  // Appears more than once, so it is not clear which one to change.
  const twice = '他点了点头。\n她没有说话。\n他点了点头。'
  assert.equal(applyEdits(twice, [{ original: '他点了点头。', replacement: '他摇了摇头。' }]), null, 'an ambiguous edit is not applied')
  // The valid edit is still applied when another one is skipped.
  const mixed = applyEdits(TEXT, [
    { original: '这句话正文里没有。', replacement: '别的。' },
    { original: '一共是五千斤。', replacement: '一共是六千斤。' }
  ])
  assert.equal(mixed.applied, 1)
  assert.ok(mixed.text.includes('六千斤'))
})

test('an edit that would grow the text a lot is not applied, so a fix cannot smuggle in new plot', async () => {
  const { applyEdits } = await load('src/main/memory/memoryService.ts')
  const big = applyEdits(TEXT, [
    { original: '一共是五千斤。', replacement: '一共是六千斤。他忽然想起一件事，转身冲下楼，在楼梯口拦住了正要离开的周衡。“你早就知道，”他说。' }
  ])
  assert.equal(big, null, 'an edit that turns a few words into a new scene is refused')
})

test('a fix may add a short reason or rewrite a faulty sentence, which used to be refused', async () => {
  const { applyEdits } = await load('src/main/memory/memoryService.ts')
  // A character suddenly backs out of saying something. The fix adds the reason in the same place.
  const text = '“我瞎说。”葛守义站起来，把碗往他手上一塞，“面给你，我晚上再煮。”\n他转身进了门房。'
  const line = text.split('\n')[0]
  const reason = applyEdits(text, [{ original: line, replacement: line + '他往坡下望了一眼，那辆车还在，才把后半句咽了回去。' }])
  assert.ok(reason, 'an edit that adds a short explanation is applied')
  assert.ok(reason.text.includes('他往坡下望了一眼'))
  // A faulty sentence is rewritten in place
  const faulty = '转账成功的界面停了停，卡里刚存的三千转眼划空。'
  const rewritten = applyEdits(faulty, [{ original: faulty, replacement: '转账成功的页面在屏幕上停了片刻，他盯着看了两眼，卡里刚存的三千转眼划空。' }])
  assert.ok(rewritten, 'a faulty sentence can be rewritten')
  // Adding a whole new scene to one line is still refused
  const scene = applyEdits(text, [{ original: line, replacement: line + '\n\n他忽然想起一件事，转身冲下楼，在楼梯口拦住了正要离开的周衡。“你早就知道，”他说。他握住对方的衣领，半天没有松手。' }])
  assert.equal(scene, null, 'turning a line into a new scene is refused')
})

test('a fix must not turn what a character guesses into a settled fact', async () => {
  const { applyEdits } = await load('src/main/memory/memoryService.ts')
  // From a trial with the real model. The protagonist is working out, from the signature, that the person
  // had practised writing it. That is his guess. The review called the reasoning thin, and the fix made it
  // a statement of fact instead. Nothing in the sentence says "perhaps", so the fix model is asked to mark
  // such a sentence (guess: true) and the app holds the fix to it.
  const text = '他把遗书翻过来看了看，签名之前，那个人练过。门外有人走动。'
  const guess = '签名之前，那个人练过。'
  // The fix states it as fact: refused, the guess stays as the author wrote it
  const refused = applyEdits(text, [{ original: guess, replacement: '这两个字被反复练过。', guess: true }])
  assert.equal(refused, null, 'a guess is not rewritten as a fact')
  // The fix keeps it a guess while adding what he is going on: applied
  const kept = applyEdits(text, [{ original: guess, replacement: '签名之前，那个人大概练过，起笔和收笔都压得很稳。', guess: true }])
  assert.ok(kept, 'a fix that keeps the guess a guess is applied')
  assert.ok(kept.text.includes('大概练过'))
  // A sentence that was a statement of fact to begin with can be edited freely
  const fact = '门外有人走动。'
  const edited = applyEdits(text, [{ original: fact, replacement: '门外传来两声脚步，又停了。' }])
  assert.ok(edited, 'a statement of fact is not protected')
  // The wording of the original already says it is a guess: protected even when the model does not mark it
  const hedged = '他想，葛守义大概是不想说。'
  const hedgedText = hedged + '屋里很静。'
  assert.equal(
    applyEdits(hedgedText, [{ original: hedged, replacement: '葛守义不想说。' }]),
    null,
    '"大概" dropped and nothing put in its place: refused'
  )
  assert.ok(applyEdits(hedgedText, [{ original: hedged, replacement: '他想，葛守义多半是不想说。' }]), '"大概" swapped for "多半": applied')
  // Ordinary talk is not taken for a guess because of a "吗" or a "吧"
  const talk = '“你回去吧。”她说。'
  assert.ok(applyEdits(talk + '他没动。', [{ original: talk, replacement: '“你回去。”她说。' }]), 'a plain line of dialogue is not protected')
  // One of several edits is refused, the others are still applied
  const mixed = applyEdits(text, [
    { original: guess, replacement: '这两个字被反复练过。', guess: true },
    { original: fact, replacement: '门外传来两声脚步，又停了。' }
  ])
  assert.equal(mixed.applied, 1)
  assert.ok(mixed.text.includes(guess), 'the sentence that was a guess is untouched')
})

test('the fix prompt asks the model to keep a guess a guess and to touch only what the problems name', async () => {
  const P = await load('src/main/llm/prompts.ts')
  const system = P.fixPatchSystem()
  assert.match(system, /确定程度/)
  assert.match(system, /不能改成确定的事实/)
  assert.match(system, /只改问题清单点名的地方/)
  assert.match(system, /"guess":false/, 'the model is asked to mark which edits touch a guess')
})

test('many small additions that make the whole chapter grow too much are refused together', async () => {
  const { applyEdits } = await load('src/main/memory/memoryService.ts')
  // A chapter of 20 long-enough lines
  const lines = Array.from({ length: 20 }, (_, i) => `第${i + 1}句，沈一舟把档案箱搬到库房最里面，又回来把门锁好。`)
  const text = lines.join('\n')
  const edits = lines.map((l) => ({ original: l, replacement: l + '这句话是后来补上去的，只是为了把整章撑长一些用的。' }))
  assert.equal(applyEdits(text, edits), null, 'the chapter as a whole must not grow by more than 5%')
})

test('the model is asked for exact replacements, not a rewrite of the whole chapter', async () => {
  const P = await load('src/main/llm/prompts.ts')
  const system = P.fixPatchSystem()
  assert.match(system, /原样抄出一段连续的文字/)
  assert.match(system, /不要新增情节/)
  assert.match(system, /"original"/)
  assert.match(system, /"replacement"/)
  const user = P.fixPatchUserPrompt(TEXT, [{ type: 'logic', severity: 'high', description: '总重算错', evidence: '五千斤', suggestion: '改为六千斤' }])
  assert.ok(user.includes('总重算错') && user.includes(TEXT), 'the model is given the problems and the chapter text')
})

test('the fix routine applies the edits the model returns and reports when nothing can be applied', async (t) => {
  // A stand-in model that answers with an edit list.
  let answer = JSON.stringify({ edits: [{ original: '一共是五千斤。', replacement: '一共是六千斤。' }] })
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: answer } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  const db = await load('src/main/db/database.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-targeted-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  const { saveSettings } = await load('src/main/settings.ts')
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'test-key', models: { default: 'stub', judge: 'stub-judge' } } })

  const { fixChapter } = await load('src/main/memory/memoryService.ts')
  const issue = [{ type: 'logic', severity: 'high', description: '总重算错', evidence: '五千斤', suggestion: '改为六千斤' }]
  const fixed = await fixChapter(TEXT, issue)
  assert.equal(fixed, TEXT.replace('五千斤', '六千斤'))

  // The model returns edits that do not match the text: the chapter is left alone.
  answer = JSON.stringify({ edits: [{ original: '正文里没有的一句话。', replacement: '别的。' }] })
  assert.equal(await fixChapter(TEXT, issue), '', 'nothing is changed and the caller is told so')

  // The model returns something that is not an edit list.
  answer = '抱歉，我不能修改这段文字。'
  await assert.rejects(() => fixChapter(TEXT, issue), /JSON/)
})

test.after(() => {
  hooks.deregister()
})
