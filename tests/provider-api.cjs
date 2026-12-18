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
  // Anthropic 要求必须给 max_tokens。模型能力没报过最大输出时给一个大数
  assert.ok(req.body.max_tokens >= 32000, 'Anthropic requests carry a max_tokens the interface requires')

  const list = await C.listModels(settings)
  assert.deepEqual(list.map((m) => m.id), ['claude-x', 'claude-y'])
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
    concurrency: 1,
    extraHeaders: ''
  }
  const res = await C.chat(settings, [{ role: 'user', content: '打个招呼' }])
  assert.equal(res.content, '你好，来自兼容层。')
  assert.equal(stub.seen[0].url, '/v1/chat/completions')
  assert.equal(stub.seen[0].headers.authorization, 'Bearer sk-test')
  // 软件不限制模型输出：请求里不带输出上限
  assert.equal(stub.seen[0].body.max_tokens, undefined)
})

test('no output limit is sent; a model that reports one gets its own limit and effort', async (t) => {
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
  // 软件不限制模型输出：请求里不带输出上限，也没选思考强度时也不带思考档
  await C.chat(base, [{ role: 'user', content: 'hi' }])
  assert.equal(stub.seen[0].body.max_tokens, undefined, 'no output limit is sent')
  assert.equal(stub.seen[0].body.reasoning_effort, undefined, 'no effort is sent when none is chosen')
  // 模型能力报了最大输出、也选了思考档位：请求带这个模型自己的上限和选的档
  // 思考档位是按「用途格子」存的（reasoningEfforts，key 是 default/planner/writer/summarizer/judge），各格互不影响
  const withAbility = {
    ...base,
    modelAbilities: [{ id: 'gpt-a', maxOutputTokens: 64000, efforts: ['low', 'high', 'max'], defaultEffort: 'high' }],
    reasoningEfforts: { default: 'low' }
  }
  await C.chat(withAbility, [{ role: 'user', content: 'hi' }])
  assert.equal(stub.seen[1].body.max_tokens, 64000, "the model's own maximum output is sent")
  assert.equal(stub.seen[1].body.reasoning_effort, 'low', 'the chosen effort is sent')
  // 选的档这个模型不支持：不传，让模型按它自己的默认来
  await C.chat({ ...withAbility, reasoningEfforts: { default: 'extra_high' } }, [{ role: 'user', content: 'hi' }])
  assert.equal(stub.seen[2].body.reasoning_effort, undefined, 'an effort the model does not offer is not sent')
  // 每个格子各设各的：写作格子设的档只影响写作；别的格子（用同一个模型、没单独设）沿用默认那格的档
  const perRole = {
    ...withAbility,
    models: { ...base.models, writer: 'gpt-a', judge: 'gpt-a' },
    reasoningEfforts: { default: 'low', writer: 'high' }
  }
  await C.chat(perRole, [{ role: 'user', content: 'hi' }], { purpose: 'writer' })
  assert.equal(stub.seen[3].body.reasoning_effort, 'high', "the writer slot's own effort is used")
  await C.chat(perRole, [{ role: 'user', content: 'hi' }], { purpose: 'judge' })
  assert.equal(stub.seen[4].body.reasoning_effort, 'low', "a slot without its own effort inherits the default slot's effort when it uses the default model")
  // 在写作格子点过「默认」（存空字符串）：不再沿用默认那格的档，不传
  await C.chat({ ...perRole, reasoningEfforts: { default: 'low', writer: '' } }, [{ role: 'user', content: 'hi' }], { purpose: 'writer' })
  assert.equal(stub.seen[5].body.reasoning_effort, undefined, 'an explicit default in one slot does not inherit')
  // 给别的用途格子设的档，不影响默认这次请求
  await C.chat({ ...withAbility, reasoningEfforts: { writer: 'low' } }, [{ role: 'user', content: 'hi' }])
  assert.equal(stub.seen[6].body.reasoning_effort, undefined, "another slot's effort does not leak into the default request")
})

test('a model whose effort levels are not declared: the chosen common level is sent, and one the model refuses is dropped without failing', async (t) => {
  const { loadSettings } = await setup(t)
  assert.ok(loadSettings)
  // A service that declares no levels for its model, refuses some of them with a 400 that says so,
  // and refuses one particular prompt for a different reason
  const seen = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw)
      const effort = body.reasoning_effort
      const prompt = body.messages?.[0]?.content || ''
      seen.push({ effort, stream: !!body.stream })
      const refused = effort === 'ultra' || effort === 'none'
      if (prompt === 'bad' || refused) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ error: { message: prompt === 'bad' ? '内容不符合规定' : '此模型不支持该思考档位', type: 'invalid_request_error' } }))
      }
      if (!body.stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ choices: [{ message: { content: '好' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好' } }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  const C = await load('src/main/llm/client.ts')
  const settings = {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: 'sk-test',
    models: { default: 'mystery', planner: '', writer: '', summarizer: '', judge: '', embedding: '', image: '' },
    temperature: 0.7,
    concurrency: 1,
    extraHeaders: '',
    // The service says nothing about which levels this model has
    modelAbilities: [{ id: 'mystery', maxOutputTokens: 0, efforts: [], defaultEffort: '' }]
  }
  const ask = [{ role: 'user', content: 'hi' }]

  // A level chosen from the common ones is sent as chosen
  assert.equal((await C.chat({ ...settings, reasoningEfforts: { default: 'low' } }, ask)).content, '好')
  assert.deepEqual(seen, [{ effort: 'low', stream: false }], 'the chosen level is sent even though the service declares none')

  // A level the model refuses: the request is sent again without a level and its reply is used
  seen.length = 0
  assert.equal((await C.chat({ ...settings, reasoningEfforts: { default: 'ultra' } }, ask)).content, '好')
  assert.deepEqual(seen.map((s) => s.effort), ['ultra', undefined], 'the request is repeated without a level instead of failing')

  // "Switch thinking off" is spelled two ways. This service refuses "none" but accepts the other spelling
  seen.length = 0
  assert.equal((await C.chat({ ...settings, reasoningEfforts: { default: 'none' } }, ask)).content, '好')
  assert.deepEqual(seen.map((s) => s.effort), ['none', 'off'], 'the other spelling is tried next, and its reply is used')

  // The same when the text is streamed
  seen.length = 0
  assert.equal((await C.chatStream({ ...settings, reasoningEfforts: { default: 'ultra' } }, ask)).content, '好')
  assert.deepEqual(seen.map((s) => s.effort), ['ultra', undefined])

  // A 400 for another reason is not mistaken for a level problem
  seen.length = 0
  await assert.rejects(C.chat({ ...settings, reasoningEfforts: { default: 'low' } }, [{ role: 'user', content: 'bad' }]), /HTTP 400/)
  assert.deepEqual(seen.map((s) => s.effort), ['low'], 'that request is not repeated')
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

test('providerToModel carries the api format, the per-slot efforts and the model abilities into the runtime settings', async (t) => {
  const { R, saveSettings } = await setup(t)
  // 思考档位按用途格子存在 models 那个 JSON 里，跟模型分工、各模型的能力放在一起
  const abilities = [
    { id: 'claude-x', maxOutputTokens: 128000, efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
    { id: 'claude-y', maxOutputTokens: 64000, efforts: [], defaultEffort: '' }
  ]
  const id = R.providerRepo.create({
    name: '格式供应商',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'k',
    models: { default: 'claude-x', planner: '', writer: 'claude-x', summarizer: '', judge: 'claude-x', embedding: '', image: '', reasoningEfforts: { writer: 'low' }, modelAbilities: abilities },
    temperature: 0.8,
    maxTokens: 0,
    extraHeaders: '',
    preset: 'custom',
    apiFormat: 'anthropic',
    fetchedModels: ['claude-x', 'claude-y']
  })
  const { providerToModel } = await load('src/main/providers.ts')
  const model = providerToModel(R.providerRepo.get(id))
  assert.equal(model.apiFormat, 'anthropic')
  assert.deepEqual(model.reasoningEfforts, { writer: 'low' }, 'the per-slot efforts are carried into the runtime settings')
  assert.deepEqual(model.modelAbilities, abilities, 'the model abilities are carried into the runtime settings')
  saveSettings({ model })
  void id
})
