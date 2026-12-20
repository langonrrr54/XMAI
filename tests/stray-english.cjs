// Run with node --test tests/stray-english.cjs (Node 22.15+).
// Seen when a book was created with a real model: the outline had "秦烛摸着 newfound 的开脉契机" and
// "叶临渊 privately 收到一封密信"; a character card had "互为 witness". English words in Chinese outline text
// get copied into the chapter text, so the lines that contain one are rewritten in Chinese.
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
      'export const app={getAppPath:()=>process.cwd(),getPath:()=>process.env.XM_DATA_DIR,isPackaged:false}',
      'export const safeStorage={isEncryptionAvailable:()=>false,encryptString:(v)=>v,decryptString:(v)=>v}',
      'export default {}'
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

test('English words inside Chinese text are found; abbreviations, codes and single letters are not', async () => {
  const S = await load('src/main/llm/strayEnglish.ts')
  assert.deepEqual(S.strayEnglishWords('秦烛摸着 newfound 的开脉契机'), ['newfound'])
  assert.deepEqual(S.strayEnglishWords('叶临渊 privately 收到一封天衡阁密信'), ['privately'])
  assert.deepEqual(S.strayEnglishWords('互为 witness，一方执灯'), ['witness'])
  assert.deepEqual(S.strayEnglishWords('三十年倒计时的死亡压力 vs 证据链不足'), ['vs'], '"vs" is to be written in Chinese')
  assert.deepEqual(S.strayEnglishWords('档案编号 J-217，J 字头，DNA 比对，GPS 定位，X 光'), [], 'codes, single letters and common abbreviations are left alone')
  assert.deepEqual(S.strayEnglishWords('第 3 章的 22:59 到 23:41'), [])
})

test('only the lines with an English word are handed over, and the rewritten lines go back where they were', async () => {
  const S = await load('src/main/llm/strayEnglish.ts')
  const outline = ['本章目标：摸清天平的规则', '秦烛摸着 newfound 的开脉契机', '', '  叶临渊 privately 收到一封密信  '].join('\n')
  assert.deepEqual(S.linesWithStrayEnglish(outline), ['秦烛摸着 newfound 的开脉契机', '叶临渊 privately 收到一封密信'])
  const fixed = S.placeRewrittenLines(outline, ['秦烛摸着新得的开脉契机', '叶临渊私下收到一封密信'])
  // The line keeps its indentation; trailing spaces are not kept
  assert.deepEqual(fixed.split('\n'), ['本章目标：摸清天平的规则', '秦烛摸着新得的开脉契机', '', '  叶临渊私下收到一封密信'], 'the other lines, the empty line and the indentation stay as they were')
  // The answer is refused when it has the wrong number of lines, or when a line still has English in it
  assert.equal(S.placeRewrittenLines(outline, ['只有一句']), null)
  assert.equal(S.placeRewrittenLines(outline, ['秦烛摸着新得的开脉契机', '叶临渊 secretly 收到一封密信']), null)
  assert.equal(S.placeRewrittenLines('全中文', ['x']), null, 'nothing to replace')
})

test('the rewrite asks the model only for the lines with English words and keeps the rest of the text', async (t) => {
  const db = await load('src/main/db/database.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-stray-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  const requests = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw)
      requests.push((body.messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n'))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lines: ['秦烛摸着新得的开脉契机', '叶临渊私下收到一封密信'] }) } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', planner: 'stub', embedding: '' } } })
  const { removeStrayEnglish } = await load('src/main/pipeline/bookForge.ts')
  const outline = '本章目标：摸清天平的规则\n秦烛摸着 newfound 的开脉契机\n叶临渊 privately 收到一封密信'
  const fixed = await removeStrayEnglish(outline, (await load('src/main/settings.ts')).loadSettings().model)
  assert.equal(fixed, '本章目标：摸清天平的规则\n秦烛摸着新得的开脉契机\n叶临渊私下收到一封密信')
  assert.equal(requests.length, 1, 'one request for all the lines')
  assert.match(requests[0], /1\. 秦烛摸着 newfound 的开脉契机\n2\. 叶临渊 privately 收到一封密信/)
  assert.ok(!requests[0].includes('摸清天平的规则'), 'the line without English is not sent')
  // Text without English words is returned as it is, without asking the model
  assert.equal(await removeStrayEnglish('全中文的大纲', (await load('src/main/settings.ts')).loadSettings().model), '全中文的大纲')
  assert.equal(requests.length, 1)
})
