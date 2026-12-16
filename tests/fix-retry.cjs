// Run with node --test tests/fix-retry.cjs (Node 22.15+).
// When the fix model replies but its edits cannot be applied (wrong original, no edit for the issue),
// fixChapter asks once more with a pointed reminder before giving up. A request error is not retried here
// (chat already retries network failures).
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
registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: electronStub, shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

test('fixChapter asks once more when the first reply yields no usable edit', async (t) => {
  const db = await load('src/main/db/database.ts')
  const M = await load('src/main/memory/memoryService.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-fixretry-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  const content = '陈默把排期表翻到周秀兰那行下面，写了一行：纪明成。\n\n“接了。”'
  const calls = []
  const replies = [
    JSON.stringify({ edits: [{ original: '正文里根本没有这一句', replacement: '随便改改', guess: false }] }),
    JSON.stringify({ edits: [{ original: '“接了。”', replacement: '三千块外债压得他喘不过气。他摸了摸那张纸：“接了。”', guess: false }] })
  ]
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      calls.push(raw)
      const c = replies[Math.min(calls.length - 1, replies.length - 1)]
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: c } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', judge: 'stub', embedding: '' } } })

  const issue = { type: 'character', severity: 'medium', description: '陈默接案的动机缺乏交代', evidence: '', suggestion: '补一句他的理由' }
  const fixed = await M.fixChapter(content, [issue])
  assert.equal(calls.length, 2, 'the model was asked a second time')
  assert.match(calls[1], /上一次给出的修改没法采用/, 'the second request explains why it is asked again')
  assert.match(fixed, /三千块外债压得他喘不过气/, 'the second reply was applied')
})

test('fixByParagraphs rewrites only the named paragraph and keeps the rest', async (t) => {
  const db = await load('src/main/db/database.ts')
  const M = await load('src/main/memory/memoryService.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-fixpara-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  const content = '第一段，陈默数钱。\n\n第二段，周琴说了来意。\n\n第三段，陈默写下一行字，说接了。\n\n第四段，晚上遗体到馆。'
  const reply = JSON.stringify({ paragraphs: [{ no: 3, replacement: '第三段改写：三千块外债压得他喘不过气，他想借这一单让白事街的人认下安息馆。陈默写下一行字，说接了。' }] })
  const server = http.createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', judge: 'stub', embedding: '' } } })

  const fixed = await M.fixByParagraphs(content, [{ type: 'character', severity: 'medium', description: '接案动机没交代', evidence: '', suggestion: '' }])
  const paragraphs = fixed.split(/\n\s*\n/)
  assert.equal(paragraphs.length, 4, 'still four paragraphs')
  assert.equal(paragraphs[0], '第一段，陈默数钱。', 'untouched paragraphs stay exactly as they were')
  assert.equal(paragraphs[3], '第四段，晚上遗体到馆。')
  assert.match(paragraphs[2], /借这一单让白事街的人认下安息馆/, 'the named paragraph is rewritten')
})

test('fixByParagraphs refuses a rewrite that would blow a paragraph up, and ignores unknown paragraphs', async (t) => {
  const db = await load('src/main/db/database.ts')
  const M = await load('src/main/memory/memoryService.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-fixpara2-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  const short = '他把档案箱搬到库房最里面。'
  const content = Array.from({ length: 6 }, () => short).join('\n\n')
  let reply = JSON.stringify({ paragraphs: [{ no: 1, replacement: '改写后的段落。'.repeat(60) }] })
  const server = http.createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', judge: 'stub', embedding: '' } } })
  const issue = [{ type: 'character', severity: 'medium', description: '问题', evidence: '', suggestion: '' }]
  // One short paragraph rewritten to hundreds of characters: far beyond "original + 120", refused
  assert.equal(await M.fixByParagraphs(content, issue), '', 'a paragraph rewritten far beyond its original length is refused')
  // A paragraph number that does not exist is ignored, so nothing changes
  reply = JSON.stringify({ paragraphs: [{ no: 99, replacement: '不存在的那一段的改写。' }] })
  assert.equal(await M.fixByParagraphs(content, issue), '', 'an unknown paragraph is ignored')
})
