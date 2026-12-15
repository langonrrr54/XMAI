// Run with node --test tests/no-output-limit.cjs (Node 22.15+).
// The app does not limit how much a model may output: a request carries no output limit, and the model
// outputs as much as it supports. The app used to pass a small limit for each step (4096 to review a
// chapter, 2000 for a summary). Models that think before they answer spend that limit on their thinking:
// reviewing a whole chapter, one such model thought for over 4000 tokens, the whole limit, and the answer
// came back empty.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: 'data:text/javascript,export const app={getAppPath:()=>process.cwd()},safeStorage={isEncryptionAvailable:()=>false};', shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

/** A stand-in model service that writes down each request's body and answers it */
async function startModel(answer) {
  const seen = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw)
      seen.push(body)
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        for (const piece of String(answer).match(/[\s\S]{1,20}/g) || []) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: answer } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, seen, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise((r) => server.close(r)) }
}

async function openLibrary(t, model) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-nolimit-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  let closeDatabase = () => {}
  t.after(() => {
    closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const db = await load('src/main/db/database.ts')
  closeDatabase = () => db.closeDatabase()
  await db.initDatabase()
  const { saveSettings, setActiveProviderId } = await load('src/main/settings.ts')
  // The library is new here, so no provider is in use: the settings saved below are the ones the app reads
  setActiveProviderId('')
  // The output limit is 0: the app does not limit the output
  saveSettings({ model: { baseUrl: model.url, apiKey: 'k', models: { default: 'stub', writer: 'stub', judge: 'stub', summarizer: 'stub', embedding: '' }, maxTokens: 0 } })
}

test('a plain request carries no output limit', async (t) => {
  const model = await startModel('回答')
  t.after(model.close)
  await openLibrary(t, model)
  const { chat } = await load('src/main/llm/client.ts')
  const settings = await loadSettingsFor()
  const res = await chat(settings, [{ role: 'user', content: '问题' }], { temperature: 0.2, retries: 1 })
  assert.equal(res.content, '回答')
  assert.equal(model.seen.length, 1)
  assert.ok(!('max_tokens' in model.seen[0]) && !('max_completion_tokens' in model.seen[0]), 'no output limit is sent to the model')
  assert.equal(model.seen[0].stream, false)
})

test('a streamed request (how a chapter is written) carries no output limit', async (t) => {
  const model = await startModel('第一章的正文。')
  t.after(model.close)
  await openLibrary(t, model)
  const { chatStream } = await load('src/main/llm/client.ts')
  const settings = await loadSettingsFor()
  const res = await chatStream(settings, [{ role: 'user', content: '写一章' }], { temperature: 0.8, retries: 1 })
  assert.equal(res.content, '第一章的正文。')
  assert.ok(!('max_tokens' in model.seen[0]), 'no output limit is sent to the model')
  assert.equal(model.seen[0].stream, true)
})

test('an output limit the user set in an older version is not used either', async (t) => {
  const model = await startModel('回答')
  t.after(model.close)
  await openLibrary(t, model)
  // A number saved by an older version of the app
  const { saveSettings } = await load('src/main/settings.ts')
  saveSettings({ model: { baseUrl: model.url, apiKey: 'k', models: { default: 'stub', writer: 'stub', judge: 'stub' }, maxTokens: 4096 } })
  const { chat } = await load('src/main/llm/client.ts')
  const settings = await loadSettingsFor()
  await chat(settings, [{ role: 'user', content: '问题' }], { retries: 1 })
  assert.ok(!('max_tokens' in model.seen[0]), 'the old limit is not sent to the model')
})

test('a model that only thinks and does not answer is reported as such', async (t) => {
  // A stand-in that answers with thinking only
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '', reasoning_content: '让我想一想。' } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  await openLibrary(t, { url: `http://127.0.0.1:${server.address().port}/v1` })
  const { chat } = await load('src/main/llm/client.ts')
  const settings = await loadSettingsFor()
  await assert.rejects(chat(settings, [{ role: 'user', content: '问题' }], { retries: 1 }), /只在思考/)
})

/** The settings of a request, read from the app's own settings */
async function loadSettingsFor() {
  const { loadSettings } = await load('src/main/settings.ts')
  return loadSettings().model
}

test.after(() => {
  hooks.deregister()
})
