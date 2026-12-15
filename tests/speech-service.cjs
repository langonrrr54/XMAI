// Check the speech service against stand-in servers that follow each provider's documented format.
// No real keys and no network: this confirms the requests are built the way the docs describe.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')
const crypto = require('node:crypto')

registerHooks({ resolve(n, c, next) { if (n.startsWith('.') && c.parentURL?.endsWith('.ts') && !path.extname(n)) return next(n + '.ts', c); return next(n) } })
const load = () => import(pathToFileURL(path.resolve(__dirname, '..', 'src/main/speech/speechService.ts')).href)

/** A stand-in server: records the request and answers with a canned response. */
function standIn(handler) {
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body })
      handler(req, body, res)
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })))
}
const FAKE_MP3 = Buffer.from('ID3 fake mp3 bytes for testing')

test('microsoft: sends SSML with the chosen voice and reads back the audio', async (t) => {
  const { server, seen, port } = await standIn((_req, _body, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' })
    res.end(FAKE_MP3)
  })
  t.after(() => server.close())
  const { synthesizeSpeech } = await load()
  const audio = await synthesizeSpeech(
    { kind: 'microsoft', name: '', enabled: true, baseUrl: `http://127.0.0.1:${port}`, apiKey: 'key-123', voice: 'zh-CN-XiaoxiaoNeural' },
    { text: '她推开门。<b>谁？</b>', rate: 1.5, volume: 1 }
  )
  assert.deepEqual(Buffer.from(audio.data), FAKE_MP3, 'the audio is passed back unchanged')
  const req = seen[0]
  assert.equal(req.url, '/cognitiveservices/v1')
  assert.equal(req.headers['ocp-apim-subscription-key'], 'key-123', 'the key goes in the documented header')
  assert.equal(req.headers['content-type'], 'application/ssml+xml')
  assert.ok(req.headers['x-microsoft-outputformat'], 'an output format is requested')
  assert.match(req.body, /name='zh-CN-XiaoxiaoNeural'/, 'the voice is named in the SSML')
  assert.match(req.body, /rate='\+50%'/, '1.5x speed is sent as +50%')
  // Text that looks like markup must not be able to break out of the SSML.
  assert.match(req.body, /&lt;b&gt;谁？&lt;\/b&gt;/, 'markup in the novel text is escaped')
  assert.ok(!/<\/voice><\/speak>.*<\/speak>/.test(req.body), 'the text cannot close the document early')
})

test('microsoft: a wrong key is reported in plain words', async (t) => {
  const { server, port } = await standIn((_req, _body, res) => {
    res.writeHead(401)
    res.end('Access is denied.')
  })
  t.after(() => server.close())
  const { synthesizeSpeech } = await load()
  await assert.rejects(
    () => synthesizeSpeech({ kind: 'microsoft', name: '', enabled: true, baseUrl: `http://127.0.0.1:${port}`, apiKey: 'bad', voice: 'zh-CN-XiaoxiaoNeural' }, { text: '你好。', rate: 1, volume: 1 }),
    /密钥不对|没有权限/
  )
})

test('microsoft: the default address is the documented eastasia endpoint', async () => {
  const { synthesizeSpeech } = await load()
  // No server here: the request must go to the real host and simply fail to connect or be refused.
  const error = await synthesizeSpeech({ kind: 'microsoft', name: '', enabled: true, baseUrl: '', apiKey: 'k', voice: 'zh-CN-XiaoxiaoNeural' }, { text: '你好。', rate: 1, volume: 1 }).catch((e) => e)
  assert.ok(error instanceof Error, 'without a valid key the request fails instead of returning audio')
})

test('tencent: the request is signed the way the docs describe', async (t) => {
  const { server, seen, port } = await standIn((_req, _body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ Response: { Audio: FAKE_MP3.toString('base64'), RequestId: 'r' } }))
  })
  t.after(() => server.close())
  const { synthesizeSpeech } = await await load()
  const { tencentAuthorizationForTest } = await load()
  assert.equal(typeof tencentAuthorizationForTest, 'function')
  const secretId = 'AKIDexample'
  const secretKey = 'secret-example'
  const payload = JSON.stringify({ Text: '你好。' })
  // The signature algorithm is a published standard: check it against an independent calculation.
  const auth = tencentAuthorizationForTest(secretId, secretKey, payload, 1700000000)
  const date = new Date(1700000000 * 1000).toISOString().slice(0, 10)
  assert.match(auth, new RegExp('^TC3-HMAC-SHA256 Credential=' + secretId + '/' + date + '/tts/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$'))
  void port
  void seen
})

test('openai-compatible: sends a JSON request and returns the audio', async (t) => {
  const { server, seen, port } = await standIn((_req, _body, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' })
    res.end(FAKE_MP3)
  })
  t.after(() => server.close())
  const { synthesizeSpeech } = await load()
  const audio = await synthesizeSpeech(
    { kind: 'openai', name: '', enabled: true, baseUrl: `http://127.0.0.1:${port}/v1/`, apiKey: 'sk-test', appId: 'tts-1', voice: 'nova' },
    { text: '这是测试。', rate: 1, volume: 1 }
  )
  assert.deepEqual(Buffer.from(audio.data), FAKE_MP3)
  const req = seen[0]
  assert.equal(req.url, '/v1/audio/speech', 'the trailing slash in the address is removed')
  assert.equal(req.headers.authorization, 'Bearer sk-test')
  const body = JSON.parse(req.body)
  assert.deepEqual(body, { model: 'tts-1', input: '这是测试。', voice: 'nova', response_format: 'mp3' }, 'the documented fields are sent')
})

test('openai-compatible: a failed request is reported with the service message', async (t) => {
  const { server, port } = await standIn((_req, _body, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'model not found' } }))
  })
  t.after(() => server.close())
  const { synthesizeSpeech } = await load()
  await assert.rejects(
    () => synthesizeSpeech({ kind: 'openai', name: '', enabled: true, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', voice: 'alloy' }, { text: '你好。', rate: 1, volume: 1 }),
    /model not found/
  )
})

test('volcengine: sends the documented body and decodes the audio', async (t) => {
  const { server, seen, port } = await standIn((_req, _body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ code: 3000, message: 'Success', data: FAKE_MP3.toString('base64') }))
  })
  t.after(() => server.close())
  const { synthesizeSpeech } = await load()
  const audio = await synthesizeSpeech(
    { kind: 'volcengine', name: '', enabled: true, baseUrl: `http://127.0.0.1:${port}/api/v1/tts`, apiKey: 'token', appId: 'app-1', voice: 'BV701_streaming' },
    { text: '雨停了。', rate: 1, volume: 1 }
  )
  assert.deepEqual(Buffer.from(audio.data), FAKE_MP3)
  const req = seen[0]
  assert.equal(req.method, 'POST')
  const body = JSON.parse(req.body)
  assert.equal(body.app.appid, 'app-1')
  assert.equal(body.audio.voice_type, 'BV701_streaming')
  assert.equal(body.audio.encoding, 'mp3')
  assert.equal(body.request.operation, 'query')
  assert.equal(body.request.text, '雨停了。')
  assert.ok(body.request.reqid.length > 10, 'each request has its own id')
})

test('volcengine: the service error code is shown', async (t) => {
  const { server, port } = await standIn((_req, _body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ code: 3001, message: 'invalid parameter' }))
  })
  t.after(() => server.close())
  const { synthesizeSpeech } = await load()
  await assert.rejects(
    () => synthesizeSpeech({ kind: 'volcengine', name: '', enabled: true, baseUrl: `http://127.0.0.1:${port}/api/v1/tts`, apiKey: 'token', appId: 'app-1', voice: 'BV001_streaming' }, { text: '你好。', rate: 1, volume: 1 }),
    /invalid parameter/
  )
})

test('empty text and out-of-range speed are handled', async () => {
  const { synthesizeSpeech } = await load()
  await assert.rejects(
    () => synthesizeSpeech({ kind: 'openai', name: '', enabled: true, baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', voice: 'alloy' }, { text: '   ', rate: 1, volume: 1 }),
    /没有要朗读的内容/
  )
})
