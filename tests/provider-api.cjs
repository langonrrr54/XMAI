// Run with node --test tests/provider-api.cjs (Node 22.15+).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

// Run the real LLM client and provider storage against a local stub server, without an Electron window.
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

async function setup(t) {
  const db = await load('src/main/db/database.ts')
  const R = await load('src/main/db/repo.ts')
  const { loadSettings, saveSettings } = await load('src/main/settings.ts')
  const { providerToModel } = await load('src/main/providers.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-prov-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  return { R, loadSettings, saveSettings, providerToModel }
}

/** A stub that speaks both protocols and records what it was asked. */
function startStub() {
  const seen = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      seen.push({ url: req.url, headers: { ...req.headers }, body })
      const reply = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      if (req.url.endsWith('/models')) {
        if (req.url.includes('/v1/models')) return reply(200, { data: [{ id: 'claude-x' }, { id: 'claude-y' }] })
        return reply(200, { data: [{ id: 'gpt-a' }, { id: 'gpt-b' }] })
      }
      if (req.url.endsWith('/messages')) {
        return reply(200, {
          content: [{ type: 'text', text: '你好，来自 Claude。' }],
          model: 'claude-x',
          usage: { input_tokens: 11, output_tokens: 7 }
        })
      }
      if (req.url.endsWith('/chat/completions')) {
        return reply(200, {
          choices: [{ message: { content: '你好，来自兼容层。' } }],
          model: 'gpt-a',
          usage: { prompt_tokens: 9, completion_tokens: 5 }
        })
      }
      reply(404, { error: 'unknown path' })
    })
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, seen, base: `http://127.0.0.1:${server.address().port}` })))
}

test('anthropic format: native endpoint, headers, body and response parsing', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const C = await load('src/main/llm/client.js'.replace('.js', '.ts'))
  const settings = {
    baseUrl: stub.base,
    apiKey: 'sk-test',
    apiFormat: 'anthropic',
    models: { default: 'claude-x', planner: '', writer: '', summarizer: '', judge: '', embedding: '', image: '' },
    temperature: 0.7,
    maxTokens: 0,
    concurrency: 1,
    extraHeaders: ''
  }
  const res = await C.chat(settings, [
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '打个招呼' }
  ])
  assert.equal(res.content, '你好，来自 Claude。')
  assert.equal(res.model, 'claude-x')
  assert.equal(res.promptTokens, 11)
  assert.equal(res.completionTokens, 7)

  const req = stub.seen[0]
  assert.equal(req.url, '/v1/messages', 'must hit the Anthropic native endpoint')
  assert.equal(req.headers['x-api-key'], 'sk-test', 'must use the x-api-key header')
  assert.equal(req.headers['anthropic-version'], '2023-06-01')
  assert.ok(!req.headers.authorization, 'must not send the OpenAI bearer header')
  assert.equal(req.body.system, '你是助手', 'system prompt must be a top-level field')
  assert.equal(req.body.messages.length, 1)
  assert.equal(req.body.messages[0].role, 'user')
  assert.equal(req.body.max_tokens, 4096, 'auto (0) falls back to a sane request default')

  const list = await C.listModels(settings)
  assert.deepEqual(list, ['claude-x', 'claude-y'])
  assert.equal(stub.seen[1].url, '/v1/models')
})

test('openai format keeps working, and the bearer header is used', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const C = await load('src/main/llm/client.ts')
  const settings = {
    baseUrl: `${stub.base}/v1`,
    apiKey: 'sk-test',
    models: { default: 'gpt-a', planner: '', writer: '', summarizer: '', judge: '', embedding: '', image: '' },
    temperature: 0.7,
    maxTokens: 0,
    concurrency: 1,
    extraHeaders: ''
  }
  const res = await C.chat(settings, [{ role: 'user', content: '打个招呼' }])
  assert.equal(res.content, '你好，来自兼容层。')
  assert.equal(stub.seen[0].url, '/v1/chat/completions')
  assert.equal(stub.seen[0].headers.authorization, 'Bearer sk-test')
  assert.equal(stub.seen[0].body.max_tokens, 4096)
})

test('maxTokens: 0 means auto (no cap), a positive value still caps', async (t) => {
  const stub = await startStub()
  t.after(() => new Promise((r) => stub.server.close(r)))
  const C = await load('src/main/llm/client.ts')
  const base = {
    baseUrl: `${stub.base}/v1`,
    apiKey: 'sk-test',
    models: { default: 'gpt-a', planner: '', writer: '', summarizer: '', judge: '', embedding: '', image: '' },
    temperature: 0.7,
    concurrency: 1,
    extraHeaders: ''
  }
  // Auto: the caller asks for a big budget and nothing caps it.
  await C.chat({ ...base, maxTokens: 0 }, [{ role: 'user', content: 'hi' }], { maxTokens: 60000 })
  assert.equal(stub.seen[0].body.max_tokens, 60000, 'auto must not cap the requested budget')
  // Manual: a configured 4096 caps a 60000 request.
  await C.chat({ ...base, maxTokens: 4096 }, [{ role: 'user', content: 'hi' }], { maxTokens: 60000 })
  assert.equal(stub.seen[1].body.max_tokens, 4096, 'a manual value still caps')
})

test('the fetched model list is stored on the provider and comes back on read', async (t) => {
  const { R } = await setup(t)
  const id = R.providerRepo.create({
    name: '测试供应商',
    baseUrl: 'https://host/v1',
    apiKey: 'k',
    models: { default: 'm', planner: '', writer: '', summarizer: '', judge: '', embedding: '', image: '' },
    temperature: 0.8,
    maxTokens: 0,
    extraHeaders: '',
    preset: 'custom',
    apiFormat: 'anthropic',
    fetchedModels: ['a', 'b', 'c']
  })
  const p = R.providerRepo.get(id)
  assert.deepEqual(p.fetchedModels, ['a', 'b', 'c'])
  assert.equal(p.apiFormat, 'anthropic')

  // Updating the list (as the IPC handler does after a fetch) persists it.
  R.providerRepo.update(id, { fetchedModels: ['x', 'y'] })
  assert.deepEqual(R.providerRepo.get(id).fetchedModels, ['x', 'y'])
  // Editing other fields does not lose the stored list.
  R.providerRepo.update(id, { name: '改名' })
  assert.deepEqual(R.providerRepo.get(id).fetchedModels, ['x', 'y'])
  // Old providers without the column default to openai + empty list.
  assert.equal(R.providerRepo.get(id).apiFormat, 'anthropic')
  const legacy = R.providerRepo.create({ name: '旧式', baseUrl: 'https://h/v1', apiKey: 'k', models: { default: 'm', planner: '', writer: '', summarizer: '', judge: '', embedding: '', image: '' }, temperature: 0.8, maxTokens: 8192, extraHeaders: '', preset: 'custom' })
  const lp = R.providerRepo.get(legacy)
  assert.equal(lp.apiFormat, 'openai', 'a provider saved before this change defaults to openai')
  assert.deepEqual(lp.fetchedModels, [])
})

test('providerToModel carries the api format and auto maxTokens into the runtime settings', async (t) => {
  const { R, saveSettings } = await setup(t)
  const id = R.providerRepo.create({
    name: '格式供应商',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'k',
    models: { default: 'claude-x', planner: '', writer: '', summarizer: '', judge: '', embedding: '', image: '' },
    temperature: 0.8,
    maxTokens: 0,
    extraHeaders: '',
    preset: 'custom',
    apiFormat: 'anthropic',
    fetchedModels: []
  })
  const { providerToModel } = await load('src/main/providers.ts')
  const model = providerToModel(R.providerRepo.get(id))
  assert.equal(model.apiFormat, 'anthropic')
  assert.equal(model.maxTokens, 0)
  saveSettings({ model })
  void id
})
