// Run with node --test tests/review-mark.cjs (Node 22.15+).
// When is a chapter marked as reviewed?
// - a review that reports a problem must not mark it, whether the review runs from the chapter page or runs by itself
// - a fix changes the text; the new text has to pass a new review before the chapter counts as reviewed
// - a review that reports nothing marks it
// This file calls the handlers the window calls. It is its own file because the Electron stand-in
// has to be in place the first time the handlers file is loaded.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

// The stand-in for Electron records the handlers the app registers, so the test can call them like the window does.
// Electron passes a window event as the first argument; the stand-in accepts it and drops it, as the real one does.
const ELECTRON_STUB = [
  'export const app={getAppPath:()=>process.cwd(),getPath:()=>process.cwd(),isReady:()=>true,isPackaged:false,on:()=>{},whenReady:async()=>{},quit:()=>{}};',
  'export const safeStorage={isEncryptionAvailable:()=>false};',
  'export const ipcMain={handle:(channel,fn)=>{globalThis.__xmHandlers.set(channel,fn)}};',
  'export const BrowserWindow=class{static getAllWindows(){return[]}};',
  'export const nativeTheme={themeSource:"system"};',
  'export const session={fromPartition:()=>({on:()=>{},webRequest:{onBeforeSendHeaders:()=>{},onHeadersReceived:()=>{}}})};',
  'export const dialog={};export const clipboard={};export const shell={};export const Menu={buildFromTemplate:()=>({})};',
  'export const net={request:()=>({on:()=>{},end:()=>{}})};'
].join('')
/** The app registers each handler wrapped: the first argument is the window event, the rest are the call's own arguments */
const call = (name, ...args) => globalThis.__xmHandlers.get(name)({}, ...args)
globalThis.__xmHandlers = new Map()

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: 'data:text/javascript,' + encodeURIComponent(ELECTRON_STUB), shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

const ISSUE = { type: 'logic', severity: 'high', description: '时刻对不上：22:59 到 23:41 是 42 分钟，正文却说九十五分钟', evidence: '', suggestion: '' }

test('a chapter is marked as reviewed only when a review finds nothing to fix', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-mark-'))
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    delete process.env.XM_DATA_DIR
    hooks.deregister()
  })

  // A stand-in model: it reports one serious problem, or nothing, depending on `mode`.
  // A fix request gets one exact replacement back.
  const state = { mode: 'issues', fixCalls: 0 }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw)
      const system = (body.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n')
      const user = (body.messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n')
      // Writing the ending on: streamed text
      if (body.stream && system.includes('接着写完')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '他把排期表按在桌上，起身去开门。' } }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      // Is the ending finished? The last steps of the test change this answer.
      if (system.includes('这一章的结尾写完了没有')) {
        return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(state.ending || { finished: true, reason: '' }) } }] }))
      }
      const isFix = /指出.*修改的地方|original.*replacement/.test(system)
      if (isFix) {
        state.fixCalls++
        const first = /【正文】\n([\s\S]*?)。/.exec(user)?.[1] + '。' || ''
        return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ edits: [{ original: first, replacement: first.replace('一百二十', '一百三十') }] }) } }] }))
      }
      if (body.model === 'stub-judge') {
        const reply = state.mode === 'issues' ? { issues: [ISSUE], score: 60 } : { issues: [], score: 95 }
        return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }))
      }
      // Anything that is not a review or a fix is a summary or an outline: give it an empty answer
      // so the steps after a fix finish at once. Failing here would only make the app retry with long waits.
      if (!body.stream) {
        return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: '摘要', keyEvents: [], stateUpdates: [], facts: [], foreshadowPlanted: [], foreshadowResolved: [], nextHook: '', searchTerms: [] }) } }] }))
      }
      res.writeHead(500)
      res.end(JSON.stringify({ error: { message: 'stub failure' } }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))

  const db = await load('src/main/db/database.ts')
  t.after(() => db.closeDatabase())
  await db.initDatabase()
  const { saveSettings } = await load('src/main/settings.ts')
  saveSettings({
    model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'test-key', models: { default: 'stub', judge: 'stub-judge', summarizer: 'stub', writer: 'stub-writer', embedding: '' } },
    writing: { autoReview: true, consistencyCheck: true, autoDeAi: false }
  })

  // Load the handlers the way the app does, then call them the way the window does
  const ipc = await load('src/main/ipc/index.ts')
  ipc.registerIpc()
  const handlers = globalThis.__xmHandlers
  const check = (...a) => call('chapters:check', ...a)
  const reviewFix = (...a) => call('chapters:reviewFix', ...a)
  assert.equal(typeof check, 'function', 'the manual review handler was registered')
  assert.equal(typeof reviewFix, 'function', 'the manual fix handler was registered')

  // Everything below goes through the handlers, so it all works on the same library
  const book = await call('books:createBlank', { title: '审校标记测试', workType: 'novel', genre: '都市' })
  const sentences = Array.from({ length: 30 }, (_, i) => `沈一舟数了数箱子，这是第${i + 1}次清点，一共一百二十箱。`)
  const R = await load('src/main/db/repo.ts')
  const ch = R.chapterRepo.upsert({ bookId: book.id, chapterNo: 1, volumeNo: 1, title: '第一章', outline: '', content: sentences.join(''), status: 'drafted', summary: '摘要' })

  const { taskCenter } = await load('src/main/tasks.ts')
  /** Call a handler and wait until the task it starts has finished */
  const run = async (fn, ...args) => {
    const before = new Set(taskCenter.list().map((x) => x.id))
    await fn(...args)
    let task = null
    for (let i = 0; i < 800 && !task; i++) {
      task = taskCenter.list().find((x) => !before.has(x.id) && x.status !== 'running') || null
      if (!task) await new Promise((r) => setTimeout(r, 25))
    }
    assert.ok(task, 'the task finished')
    // Give the library a moment to write, so the chapter read below is the one the task left behind
    await new Promise((r) => setTimeout(r, 100))
    return task
  }
  const reviewedAt = () => (R.chapterRepo.get(ch.id).reviewDoneAt || 0)
  /** Wait until the function returns the expected value (the library is written a moment after a task ends) */
  const until = async (fn, label) => {
    for (let i = 0; i < 400; i++) {
      if (fn()) return
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.ok(fn(), label)
  }

  // 1. The review reports a serious problem: the chapter is not marked as reviewed
  state.mode = 'issues'
  const first = await run(check, ch.id)
  assert.equal(first.status, 'done', 'the review task finished: ' + (first.error || ''))
  assert.ok((first.result || []).length > 0, 'the review reported the problem')
  await until(() => R.reviewIssueRepo.open(book.id, 1).length > 0, 'the problem was filed')
  assert.equal(reviewedAt(), 0, 'a chapter with a serious problem is not marked as reviewed')

  // 2. The manual fix changes the text. The new text still needs a clean review.
  const before = R.chapterRepo.get(ch.id).content
  const second = await run(reviewFix, ch.id, 'high')
  assert.equal(second.status, 'done', 'the fix task finished: ' + (second.error || ''))
  assert.equal(state.fixCalls, 1, 'the fix was attempted once')
  assert.equal(second.result && second.result.fixed, true, 'the fix was applied: ' + JSON.stringify(second.result && second.result.warning))
  await until(() => R.chapterRepo.get(ch.id).content !== before, 'the fixed text was saved')
  const after = R.chapterRepo.get(ch.id)
  assert.equal(reviewedAt(), 0, 'the fixed text is not marked as reviewed until a new review passes')

  // 3. A review that reports nothing marks the chapter as reviewed
  state.mode = 'clean'
  const third = await run(check, ch.id)
  assert.equal(third.status, 'done', 'the review task finished: ' + (third.error || ''))
  assert.equal((third.result || []).length, 0, 'nothing left to fix')
  await until(() => reviewedAt() > 0, 'a chapter with no problems is marked as reviewed')

  // 4. Editing the text clears the mark again (the app already did this; it is checked here because the list relies on it)
  R.chapterRepo.update(ch.id, { content: after.content + '\n他抬起头。' })
  assert.equal(reviewedAt(), 0, 'editing the text clears the reviewed mark')

  // 5. The chapter stops halfway. "审校并修稿" (review and fix) writes the ending on first.
  // The whole-chapter review reports nothing here, as it did with the real model when it missed this.
  const stopped = '他把车停在坡下，拉开车门，又回过头。'
  R.chapterRepo.update(ch.id, { content: stopped, outline: '本章目标：接下第一单。\n结尾钩子：陈默把排期表按在桌上。' })
  state.ending = { finished: false, reason: '大伯回头后没有下文' }
  const fifth = await run(reviewFix, ch.id, 'high')
  assert.equal(fifth.status, 'done', 'the review-and-fix task finished: ' + (fifth.error || ''))
  await until(() => (R.chapterRepo.get(ch.id).content || '').includes('排期表按在桌上'), 'the ending was written on and saved')
  const writtenOn = R.chapterRepo.get(ch.id)
  assert.ok(writtenOn.content.startsWith(stopped), 'what was written before stays as it was')
  assert.equal(reviewedAt(), 0, 'the written-on text has not passed a review yet, so it is not marked as reviewed')

  // 6. "审校" (review only) does not change the text. It reports that the chapter is not finished,
  // and does not mark the chapter as reviewed.
  R.chapterRepo.update(ch.id, { content: stopped })
  const sixth = await run(check, ch.id)
  assert.equal(sixth.status, 'done', 'the review task finished: ' + (sixth.error || ''))
  const unfinished = (sixth.result || []).find((i) => /没有写完/.test(i.description))
  assert.ok(unfinished, 'the review reports that the chapter is not finished: ' + JSON.stringify(sixth.result))
  assert.equal(unfinished.severity, 'high')
  assert.equal(R.chapterRepo.get(ch.id).content, stopped, 'a review on its own does not write anything')
  assert.equal(reviewedAt(), 0, 'a chapter that is not finished is not marked as reviewed')

  // 7. With the ending finished, the review on its own finds nothing and marks the chapter as reviewed
  state.ending = { finished: true, reason: '' }
  const seventh = await run(check, ch.id)
  assert.equal((seventh.result || []).length, 0, 'nothing to report when the ending is finished')
  await until(() => reviewedAt() > 0, 'the chapter is marked as reviewed')
})
