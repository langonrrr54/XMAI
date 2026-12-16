// Run with node --test tests/summary-retry.cjs (Node 22.15+).
// The summary JSON occasionally comes back malformed (stray braces in a preamble, etc).
// extractJson now tries every brace start, and summarizeChapter retries once before falling back
// to the degraded plain-text summary (which would lose state updates, facts, foreshadowing, search terms).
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

test('extractJson finds the real JSON even when a preamble has braces', async () => {
  const C = await load('src/main/llm/client.ts')
  // A stray pair of braces inside the preamble used to make brace matching stop early / never close
  const text = '说明：格式如下（示例 {名字}），正文在后面。\n{"summary":"好","keyEvents":["一"]}'
  assert.deepEqual(C.extractJson(text), { summary: '好', keyEvents: ['一'] })
  // Fenced JSON still works
  assert.deepEqual(C.extractJson('```json\n{"a":1}\n```'), { a: 1 })
  // No JSON at all throws
  assert.throws(() => C.extractJson('这里没有任何 JSON'), /模型未返回合法 JSON/)
})

async function setup(t) {
  const db = await load('src/main/db/database.ts')
  const R = await load('src/main/db/repo.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-summary-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  R.bookRepo.create({ id: 'bk', title: '测试书', workType: 'novel', genre: '都市', synopsis: '', tags: [], targetChapters: 10, wordsPerChapter: 2000 })
  return { R, saveSettings }
}

test('why did the summary fail: malformed first reply is retried, second good reply wins', async (t) => {
  const { saveSettings } = await setup(t)
  const M = await load('src/main/memory/memoryService.ts')
  let calls = 0
  const replies = [
    '好的，下面是摘要：{注意：这里有个括号} {"summary":"坏的', // malformed first reply
    JSON.stringify({ summary: '正确摘要', keyEvents: ['事件一'], stateUpdates: [], facts: ['事实'], foreshadowPlanted: [], foreshadowResolved: [], nextHook: '钩子', searchTerms: ['词'] })
  ]
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const content = replies[Math.min(calls++, replies.length - 1)]
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', summarizer: 'stub', embedding: '' } } })

  const digest = await M.summarizeChapter(1, '第一章', '正文内容。', [], 'bk')
  assert.equal(calls, 2, 'the malformed reply is retried once')
  assert.equal(digest.summary, '正确摘要', 'the second, valid reply is used')
  assert.deepEqual(digest.keyEvents, ['事件一'])
  assert.deepEqual(digest.facts, ['事实'])
})

test('two malformed replies fall back to the degraded plain-text summary', async (t) => {
  const { saveSettings } = await setup(t)
  const M = await load('src/main/memory/memoryService.ts')
  let calls = 0
  const server = http.createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => {
      calls++
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: '这不是 JSON，没有花括号' } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', summarizer: 'stub', embedding: '' } } })

  const body = '这是一段很长的正文，用来检查降级摘要会截取正文前面的字。'
  const digest = await M.summarizeChapter(1, '第一章', body, [], 'bk')
  assert.equal(calls, 2, 'it does not retry forever')
  assert.equal(digest.summary, body.replace(/\s+/g, '').slice(0, 500), 'degraded summary takes the text itself')
  assert.equal(digest.keyEvents.length, 0)
})
