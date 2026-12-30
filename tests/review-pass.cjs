// Run with node --test tests/review-pass.cjs (Node 22.15+).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

// The end-of-run review pass. It used to mark a chapter as reviewed even when the review had just found
// problems in it. Runs the real code against a local stub model.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: 'data:text/javascript,export const app={getAppPath:()=>process.cwd()},safeStorage={}', shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

const reply = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}
const chatOk = (content) => ({ choices: [{ message: { content } }] })
const ISSUE = {
  type: 'logic',
  severity: 'high',
  description: '时刻对不上：22:59 到 23:41 是 42 分钟，正文却说九十五分钟',
  evidence: '正好九十五分钟',
  suggestion: '改成四十二分钟'
}
const CLEAN = JSON.stringify({ issues: [], score: 90 })

/** Stub model. Review and fixing both go to the judge model; a fix request asks for the places to change. */
function startStub() {
  const state = { review: 'issues', cleanAfterFix: false, judgeCalls: 0, fixCalls: 0, fixFails: false }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      const system = (body.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n')
      const isFix = /指出.*修改的地方|original.*replacement/.test(system)
      if (body.model === 'stub-judge' && isFix) {
        state.fixCalls++
        if (state.fixFails) return reply(res, 500, { error: { message: 'stub failure' } })
        // A fix is a list of exact replacements. Change the number of boxes in the chapter's first sentence.
        const user = (body.messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n')
        const first = /【正文】\n([\s\S]*?)。/.exec(user)?.[1] + '。' || ''
        return reply(res, 200, chatOk(JSON.stringify({ edits: [{ original: first, replacement: first.replace('一百二十', '一百三十') }] })))
      }
      if (body.model === 'stub-judge') {
        state.judgeCalls++
        // With cleanAfterFix, the review of the fixed text comes back clean.
        if (state.cleanAfterFix && state.fixCalls > 0) return reply(res, 200, chatOk(CLEAN))
        return reply(res, 200, chatOk(state.review === 'issues' ? JSON.stringify({ issues: [ISSUE], score: 60 }) : CLEAN))
      }
      reply(res, 500, { error: { message: 'stub failure' } })
    })
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, state, base: `http://127.0.0.1:${server.address().port}` })))
}

async function setup(t, stub) {
  const db = await load('src/main/db/database.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const R = await load('src/main/db/repo.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-reviewpass-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  saveSettings({
    model: { baseUrl: stub.base, apiKey: 'test-key', models: { default: 'stub', judge: 'stub-judge', writer: 'stub-writer', embedding: '' } },
    writing: { autoReview: true, consistencyCheck: true, autoDeAi: false }
  })
  const book = R.bookRepo.create({ id: 'book', title: '补审测试', workType: 'novel', genre: '都市', synopsis: '', tags: [], targetChapters: 5, wordsPerChapter: 1000, status: 'writing' })
  // A chapter whose sentences all differ, so a fix can quote one sentence and change exactly that one.
  const sentences = Array.from({ length: 30 }, (_, i) => `沈一舟数了数箱子，这是第${i + 1}次清点，一共一百二十箱。`)
  const original = sentences.join('')
  R.chapterRepo.upsert({ bookId: 'book', chapterNo: 1, title: '第一章', outline: '', content: original, status: 'drafted', summary: '第一段摘要' })
  return { db, ...R, book, original }
}

const reviewed = (R, no) => (R.chapterRepo.getByNo('book', no).reviewDoneAt || 0) > 0

/** Run the end-of-run review pass the way the writing flow does. */
async function runPass() {
  const { writingRunner } = await load('src/main/pipeline/runner.ts')
  return writingRunner.retryPendingReviews('book')
}

test('a problem found by the end-of-run review is fixed, and only then is the chapter marked as reviewed', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const R = await setup(t, stub)
  // First review finds the problem; the review of the fixed text is clean.
  stub.state.review = 'issues'
  let fixed = false
  const { writingRunner } = await load('src/main/pipeline/runner.ts')
  writingRunner.on('event', (e) => {
    if (e.type === 'log' && e.message.includes('自动修稿')) fixed = true
  })
  // The stand-in model answers "clean" to a review once the chapter has been fixed, so the second review passes.
  stub.state.cleanAfterFix = true

  await runPass()

  const chapter = R.chapterRepo.getByNo('book', 1)
  assert.ok(fixed, 'the chapter was fixed')
  assert.equal(stub.state.fixCalls, 1, 'the chapter is fixed once')
  assert.notEqual(chapter.content, R.original, 'the chapter holds the fixed text')
  assert.ok(reviewed(R, 1), 'after the fix and a clean second review, the chapter is marked as reviewed')
})

test('a problem that cannot be fixed leaves the chapter marked as needing review', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const R = await setup(t, stub)
  stub.state.review = 'issues'
  stub.state.fixFails = true

  await runPass()

  const chapter = R.chapterRepo.getByNo('book', 1)
  // A failed request is retried a few times, so more than one call is normal; what matters is that
  // the chapter is not rewritten again and again.
  assert.ok(stub.state.fixCalls >= 1, 'a fix was attempted')
  assert.ok(stub.state.fixCalls <= 3, 'the fix is not attempted over and over')
  assert.equal(chapter.content, R.original, 'the original text is kept')
  assert.equal(reviewed(R, 1), false, 'the chapter is NOT marked as reviewed while a problem is still in it')
})

test('a chapter whose review is clean from the start is simply marked as reviewed', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const R = await setup(t, stub)
  stub.state.review = 'clean'

  await runPass()

  assert.ok(reviewed(R, 1))
  assert.equal(stub.state.fixCalls, 0, 'nothing is rewritten when there is nothing to fix')
})

test('the review is given the lines with times and numbers from the earlier chapters', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const R = await setup(t, stub)
  R.chapterRepo.upsert({ bookId: 'book', chapterNo: 2, title: '第二章', outline: '', content: '正文'.repeat(50), status: 'drafted' })
  R.chapterRepo.upsert({
    bookId: 'book',
    chapterNo: 1,
    title: '第一章',
    outline: '',
    content: '她想起那天的雨。\n接缝在下午两点三十二分到四点零七分。\n他没说话。\n工牌上印着117。\n一句没有任何数字的话。',
    status: 'drafted',
    summary: '她做了一次扫描。'
  })
  const { buildChapterContext } = await load('src/main/memory/context.ts')
  const pack = await buildChapterContext({ book: R.book, chapterNo: 2, chapterTitle: '第二章', outline: '', beats: [] })
  const material = pack.factsDigest
  assert.ok(material.includes('两点三十二分'), 'the exact times from the previous chapter are in the review material')
  assert.ok(material.includes('117'), 'numbers from the previous chapter are in the review material')
  assert.ok(!material.includes('一句没有任何数字的话'), 'lines without times or numbers are left out')
})

test('the review instructions ask for times, durations and amounts to be worked out', async () => {
  const P = await load('src/main/llm/prompts.ts')
  const text = P.reviewSystem('novel', 5)
  assert.match(text, /时刻、时长、数量/)
  assert.match(text, /42 分钟/)
})

/**
 * Stub model for the fixing policy.
 * - stuck: one problem of the given severity is reported on every review, whatever is done to the text
 * - progress: two problems until the first fix, only the second until the second fix (which has to be a paragraph
 *   rewrite), and nothing after that
 * - clean: no problem is ever reported
 */
const REWRITTEN = Array.from({ length: 40 }, (_, i) => `沈一舟又数了一遍箱子，这是第${i + 1}遍，一共二百一十箱。`).join('\n\n')
function startPolicyStub(mode, severity = 'low') {
  const state = { exactFixes: 0, paragraphFixes: 0, fullReviews: 0, rechecks: 0, lastRecheck: '', lastFixRequest: '', rewrites: 0, writePrompts: [], condenses: 0, reviewRequests: [] }
  const sse = (res, text) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const piece of text.match(/.{1,20}/gs) || []) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  }
  const first = { type: 'logic', severity: 'high', description: '时刻对不上：22:59 到 23:41 是 42 分钟，正文却说九十五分钟', evidence: '正好九十五分钟', suggestion: '改成四十二分钟' }
  const second = { type: 'logic', severity, description: '称谓前后不一致：前面叫沈老板，后面叫沈师傅，读者会以为是两个人', evidence: '', suggestion: '统一叫沈老板' }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      // Writing the chapter again: a streaming request from the writer model
      if (body.stream) {
        const system = (body.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n')
        const user = (body.messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n')
        // The app asks for a continuation when the text comes out short: answer with nothing
        if (/紧接着往下写/.test(system)) return sse(res, '')
        // Condensing a chapter that came out too long: answer with the shorter text below, which is inside the range
        if (/压缩篇幅/.test(system)) {
          state.condenses++
          return sse(res, REWRITTEN)
        }
        state.rewrites++
        state.writePrompts.push(user)
        return sse(res, REWRITTEN)
      }
      if (body.model === 'stub-planner') {
        // The chapter in this test was never planned; writing it again starts by making an outline for it
        return reply(res, 200, chatOk(JSON.stringify({ chapters: [{ title: '清点', goal: '把箱子数清楚', beats: ['推门', '数箱', '签字'] }] })))
      }
      if (body.model !== 'stub-judge') return reply(res, 500, { error: { message: 'stub failure' } })
      const system = (body.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n')
      const user = (body.messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n')
      // A paragraph rewrite: the chapter is one paragraph, so it is always paragraph 1
      if (/【正文（已按段编号）】/.test(user)) {
        state.paragraphFixes++
        const paragraph = /【第 1 段】([^\n]*)/.exec(user)?.[1] || ''
        return reply(res, 200, chatOk(JSON.stringify({ paragraphs: [{ no: 1, replacement: paragraph.replace(/一百[一二三]十箱/, '一百四十箱') }] })))
      }
      if (/指出.*修改的地方|original.*replacement/.test(system)) {
        state.exactFixes++
        state.lastFixRequest = user
        const sentence = /【正文】\n([\s\S]*?)。/.exec(user)?.[1] + '。' || ''
        return reply(res, 200, chatOk(JSON.stringify({ edits: [{ original: sentence, replacement: sentence.replace('一百二十', '一百三十') }] })))
      }
      // - rewrite: like progress, but the second problem is still there after the second fix, and only disappears
      //   once the chapter has been written again
      // - stuck: one problem of the given severity is reported on every review until the chapter is written again
      // - forever: the problem is reported on every review, even after the chapter has been written again
      let issues
      if (mode === 'clean') issues = []
      else if (mode === 'forever') issues = [second]
      else if (mode === 'stuck') issues = state.rewrites > 0 ? [] : [second]
      else if (state.rewrites > 0) issues = []
      else if (state.exactFixes === 0) issues = [first, second]
      else if (state.paragraphFixes > 0 && mode !== 'rewrite') issues = []
      else issues = [second]
      if (/【待审章节正文】/.test(user)) {
        state.reviewRequests.push(user)
        // A re-check after a fix says so in its request; a full review does not
        if (/修改之后的复核/.test(user)) {
          state.rechecks++
          state.lastRecheck = user
        } else {
          state.fullReviews++
        }
      }
      return reply(res, 200, chatOk(JSON.stringify({ issues, score: issues.length ? 60 : 90 })))
    })
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, state, base: `http://127.0.0.1:${server.address().port}` })))
}

/** The test chapter as separate short paragraphs, the way a real chapter is laid out (the default is one long block) */
function useParagraphs(R) {
  const sentences = Array.from({ length: 30 }, (_, i) => `沈一舟数了数箱子，这是第${i + 1}次清点，一共一百二十箱。`)
  R.chapterRepo.upsert({ bookId: 'book', chapterNo: 1, title: '第一章', outline: '', content: sentences.join('\n\n'), status: 'drafted', summary: '第一段摘要' })
}

/** Writing the chapter again starts by making an outline for it, which needs a planner model the stand-in answers */
async function usePlannerStub(t, stub) {
  const { saveSettings } = await load('src/main/settings.ts')
  saveSettings({
    model: { baseUrl: stub.base, apiKey: 'test-key', models: { default: 'stub', judge: 'stub-judge', writer: 'stub-writer', planner: 'stub-planner', embedding: '' } },
    writing: { autoReview: true, consistencyCheck: true, autoDeAi: false }
  })
}

test('a low-severity problem that survives the fixes is not waved through: the chapter is fixed again and then written again', async (t) => {
  const stub = await startPolicyStub('stuck', 'low')
  t.after(() => new Promise((r) => stub.server.close(r)))
  const R = await setup(t, stub)
  useParagraphs(R)
  await usePlannerStub(t, stub)
  const { writingRunner } = await load('src/main/pipeline/runner.ts')
  const logs = []
  writingRunner.on('event', (e) => {
    if (e.type === 'log') logs.push(e.message)
  })

  await runPass()

  // Fix, re-check, fix again with another method, re-check: the problem is still there
  assert.ok(stub.state.exactFixes >= 2, 'the chapter is fixed a second time')
  assert.equal(stub.state.paragraphFixes, 1, 'the second fix falls back to rewriting the paragraph')
  // A minor problem is still not accepted: the chapter is written again and told to avoid it
  assert.equal(stub.state.rewrites, 1, 'the chapter is written again, once')
  assert.match(stub.state.writePrompts[0], /称谓前后不一致/, 'the new version is told what to avoid')
  assert.ok(reviewed(R, 1), 'the review of the new text was clean, so the chapter counts as reviewed')
  assert.ok(!logs.some((m) => /按小问题处理/.test(m)), 'no problem is waved through as too small')
})

test('a problem that is still there after two fixes and a rewrite keeps the chapter waiting; it is not rewritten twice', async (t) => {
  const stub = await startPolicyStub('forever', 'medium')
  t.after(() => new Promise((r) => stub.server.close(r)))
  const R = await setup(t, stub)
  useParagraphs(R)
  await usePlannerStub(t, stub)
  const { writingRunner } = await load('src/main/pipeline/runner.ts')
  const logs = []
  writingRunner.on('event', (e) => {
    if (e.type === 'log') logs.push(e.message)
  })

  await runPass()

  assert.equal(stub.state.rewrites, 1, 'the chapter is written again only once')
  assert.equal(R.reviewIssueRepo.open('book', 1).length, 1, 'the problem is still open')
  assert.equal(reviewed(R, 1), false, 'the chapter is NOT marked as reviewed')
  assert.ok(logs.some((m) => /修改、重写之后仍然存在/.test(m)), 'the log says that it could not be resolved')
})

test('when the first fix solved part of the problems, the rest get a second fix that changes every place depending on them, then a final review', async (t) => {
  const stub = await startPolicyStub('progress')
  t.after(() => new Promise((r) => stub.server.close(r)))
  const R = await setup(t, stub)
  useParagraphs(R)

  await runPass()

  // (When a replacement cannot be applied the fix model is asked once more, so the second fix may take two requests)
  assert.ok(stub.state.exactFixes >= 2, 'a second fix is attempted, again with exact replacements: they can change places far apart at once')
  // The second fix has to name every place that depends on the problem: a fix that changes one place and misses the others
  // was seen to flip a date back and forth three times
  assert.match(stub.state.lastFixRequest, /先把正文里所有和这个问题有关的句子都找出来/, 'the second fix is told to change every related place')
  // The stand-in model's second replacement changes nothing, so the paragraph rewrite is used as the fallback
  assert.equal(stub.state.paragraphFixes, 1, 'when the replacements change nothing, the paragraph is rewritten instead')
  const chapter = R.chapterRepo.getByNo('book', 1)
  assert.match(chapter.content, /一百四十箱/, 'the chapter holds the text after the second fix')
  assert.ok(reviewed(R, 1), 'the review after the second fix was clean, so the chapter is marked as reviewed')
  // The first review of the catch-up pass reads the whole chapter twice. The reviews after a fix only re-check what
  // was changed, once each: a fresh full reading every time keeps turning up new small things and never ends
  assert.equal(stub.state.fullReviews, 2, 'one full review, made of two readings')
  assert.equal(stub.state.rechecks, 2, 'one re-check after each fix')
  assert.match(stub.state.lastRecheck, /修改之后的复核/, 'the re-check says it is a re-check')
  assert.match(stub.state.lastRecheck, /（第 1 段）/, 'and lists the paragraphs that were changed')
})

test('a chapter whose serious problems survive two automatic fixes is written again, told what to avoid', async (t) => {
  const stub = await startPolicyStub('rewrite', 'medium')
  t.after(() => new Promise((r) => stub.server.close(r)))
  const R = await setup(t, stub)
  useParagraphs(R)
  const { saveSettings } = await load('src/main/settings.ts')
  saveSettings({
    model: { baseUrl: stub.base, apiKey: 'test-key', models: { default: 'stub', judge: 'stub-judge', writer: 'stub-writer', planner: 'stub-planner', embedding: '' } },
    writing: { autoReview: true, consistencyCheck: true, autoDeAi: false }
  })

  const { writingRunner } = await load('src/main/pipeline/runner.ts')
  const logs = []
  writingRunner.on('event', (e) => {
    if (e.type === 'log') logs.push(e.message)
  })

  await runPass()

  // First fix solves the serious problem but not the medium one; the second fix does not solve it either
  assert.ok(stub.state.exactFixes >= 2 && stub.state.paragraphFixes >= 1, 'the chapter was fixed twice before anything else was tried')
  assert.equal(stub.state.rewrites, 1, 'the chapter is written again, once\n' + logs.join('\n'))
  assert.match(stub.state.writePrompts[0], /这一版必须避免/, 'the writer is told that these problems must be avoided')
  assert.match(stub.state.writePrompts[0], /称谓前后不一致/, 'and is given the problem that survived')
  const chapter = R.chapterRepo.getByNo('book', 1)
  assert.match(chapter.content, /二百一十箱/, 'the chapter holds the text written again')
  assert.ok(reviewed(R, 1), 'the review of the new text decides whether the chapter is done')
})

test('a chapter that grew past the length limit while it was being fixed is condensed before it is reviewed again', async (t) => {
  const stub = await startPolicyStub('clean')
  t.after(() => new Promise((r) => stub.server.close(r)))
  const R = await setup(t, stub)
  // While it was being fixed the chapter grew to about 1290 characters. The limit for this book is 1150 (plus 5%)
  const grown = Array.from({ length: 50 }, (_, i) => `沈一舟数了数箱子，这是第${i + 1}次清点，一共一百二十箱。`).join('\n\n')
  R.chapterRepo.upsert({ bookId: 'book', chapterNo: 1, title: '第一章', outline: '', content: grown, status: 'drafted', summary: '第一段摘要' })
  const { writingRunner } = await load('src/main/pipeline/runner.ts')
  const logs = []
  writingRunner.on('event', (e) => {
    if (e.type === 'log') logs.push(e.message)
  })

  await runPass()

  const chars = (s) => s.replace(/\s/g, '').length
  assert.equal(stub.state.condenses, 1, 'the long chapter is condensed once, before its review')
  const chapter = R.chapterRepo.getByNo('book', 1)
  assert.equal(chars(chapter.content), chars(REWRITTEN), 'the condensed text is saved')
  assert.equal(chapter.summary, '第一段摘要', 'the rest of the chapter record is kept')
  assert.match(stub.state.reviewRequests[0], /二百一十箱/, 'the review reads the condensed text')
  assert.ok(logs.some((m) => /自动修改后偏长，已从 \d+ 字压缩到 \d+ 字/.test(m)), 'the log says the chapter was condensed\n' + logs.join('\n'))
  assert.ok(reviewed(R, 1), 'the review of the condensed text decides whether the chapter is done')
})

test('only the paragraphs that differ from the text before the fix are listed for the re-check', async () => {
  const M = await load('src/main/memory/memoryService.ts')
  const before = '第一段原文。\n\n第二段原文。\n\n第三段原文。'
  assert.equal(M.changedParagraphs(before, before), '', 'nothing changed: nothing to re-check')
  assert.equal(M.changedParagraphs(before, '第一段原文。\n\n  第二段原文。  \n\n第三段原文。'), '', 'line breaks and spaces alone are not a change')
  const after = '第一段原文。\n\n第二段改过了，多了一句话。\n\n第三段原文。'
  assert.equal(M.changedParagraphs(before, after), '（第 2 段）第二段改过了，多了一句话。', 'the changed paragraph is listed with its number')
  assert.equal(M.changedParagraphs(before, before + '\n\n补在结尾的新段落。'), '（第 4 段）补在结尾的新段落。', 'an added paragraph counts as changed')
  // More than six tenths changed: the chapter was rewritten, so it is reviewed in full instead
  assert.equal(M.changedParagraphs(before, '第一段全变了。\n\n第二段也全变了。\n\n第三段还是全变了。'), '')
})

test.after(() => {
  hooks.deregister()
})
