// Cover generation is isolated from any real provider. The hidden window that draws the title over the picture
// is stubbed: it keeps the drawing program it was given and hands back a small stand-in image, so the test can
// verify the generated-candidate and adopt flow without opening a window.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
const electronStub =
  'data:text/javascript,' +
  encodeURIComponent([
    'export const app={getAppPath:()=>process.cwd(),getPath:()=>process.env.XM_DATA_DIR,isPackaged:false}',
    'export const safeStorage={isEncryptionAvailable:()=>false,encryptString:(v)=>v,decryptString:(v)=>v}',
    // The stand-in window keeps the program it is asked to run and answers with a fixed picture
    'export class BrowserWindow{constructor(options){this.options=options;this.webContents={executeJavaScript:async(code)=>{globalThis.__lastCoverScript=String(code);return "data:image/jpeg;base64,"+Buffer.from(__JPEG_BYTES__).toString("base64")}}}async loadURL(url){globalThis.__lastCoverUrl=url}destroy(){globalThis.__lastCoverDestroyed=true}}'
      .replace('__JPEG_BYTES__', `[${jpeg.toJSON().data.join(',')}]`),
    'export default {}'
  ].join(';'))

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: electronStub, shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

test('AI cover generation creates a preview candidate and applies it only after confirmation', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-cover-'))
  const priorDir = process.env.XM_DATA_DIR
  const priorFetch = global.fetch
  let db
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db?.closeDatabase()
    if (priorDir === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = priorDir
    global.fetch = priorFetch
    fs.rmSync(dir, { recursive: true, force: true })
    hooks.deregister()
  })

  db = await load('src/main/db/database.ts')
  await db.initDatabase()
  const { bookRepo } = await load('src/main/db/repo.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const { generateAiCover, adoptGeneratedCover } = await load('src/main/cover/coverImage.ts')
  bookRepo.create({ id: 'cover-book', title: '雾城来信', genre: '都市悬疑', synopsis: '一封寄错地址的信改变了她的生活。' })
  saveSettings({
    model: {
      baseUrl: 'https://images.example/v1',
      apiKey: 'test-key',
      apiFormat: 'openai',
      models: { image: 'test-image-model' }
    },
    fanqie: { penName: '熊喵作者' }
  })

  let request
  global.fetch = async (url, init) => {
    request = { url: String(url), init, body: JSON.parse(init.body) }
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }), { status: 200 })
  }

  const candidate = await generateAiCover('cover-book', '蓝紫色雨夜，女主手持旧信')
  assert.equal(request.url, 'https://images.example/v1/images/generations')
  assert.equal(request.body.model, 'test-image-model')
  assert.equal(request.body.size, '1024x1536')
  assert.match(request.body.prompt, /雾城来信/)
  assert.match(request.body.prompt, /蓝紫色雨夜，女主手持旧信/)
  assert.match(request.body.prompt, /不要出现任何文字/)
  // The title and the pen name are laid out by the app itself: the window is given a program that draws the
  // picture returned by the service, then the title lines and the pen name on top
  const script = String(globalThis.__lastCoverScript)
  assert.match(script, /雾城来信/, 'the title is in the drawing program')
  assert.match(script, /熊喵作者/, 'the pen name is in the drawing program')
  assert.match(script, /"mime":"image\/png"/, 'the picture returned by the service is handed over as it is')
  assert.match(script, /strokeText/, 'the title gets an outline so that it stays readable on a bright picture')
  assert.equal(globalThis.__lastCoverDestroyed, true, 'the hidden window is closed afterwards')
  assert.match(candidate.dataUrl, /^data:image\/jpeg;base64,/)
  assert.equal(bookRepo.get('cover-book').coverPath, '', 'generating a preview does not replace the current cover')

  const adopted = adoptGeneratedCover('cover-book', candidate.token)
  assert.equal(path.extname(adopted.path), '.jpg')
  assert.equal(fs.readFileSync(adopted.path).toString('hex'), jpeg.toString('hex'))
  assert.equal(bookRepo.get('cover-book').coverPath, adopted.path)
  assert.throws(() => adoptGeneratedCover('cover-book', candidate.token), /已失效/)
})

