// Run with node --test tests/content-tags.cjs (Node 22.15+).
// The tags the app can pick for a book are Fanqie's "内容标签" (four groups: 情节 / 人设 / 情感 / 世界观).
// The list was taken from the writer backend on 2027-01-01. Tags are the same for every book,
// whatever its audience. The page states the limits: 情节 4, 人设 4, 情感 2, 世界观 1.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: 'data:text/javascript,' + encodeURIComponent('export const app={getAppPath:()=>process.cwd(),getPath:()=>process.cwd()};export const safeStorage={isEncryptionAvailable:()=>false};'), shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)
const all = (vocab) => Object.values(vocab).flat()

test('the vocabulary has the four groups of Fanqie content tags, with no tag written twice', async () => {
  const { NOVEL_TAGS, TAG_LIMITS, TAG_GROUP_LABELS, FANQIE_TAG_SNAPSHOT } = await load('src/main/publish/tags.ts')
  assert.deepEqual(Object.keys(NOVEL_TAGS).sort(), ['character', 'emotion', 'plot', 'world'])
  assert.deepEqual(TAG_LIMITS, { plot: 4, character: 4, emotion: 2, world: 1 }, 'the limits the Fanqie page states')
  assert.deepEqual(TAG_GROUP_LABELS, { plot: '情节', character: '人设', emotion: '情感', world: '世界观' })
  assert.equal(FANQIE_TAG_SNAPSHOT, '2027-01-01')

  const names = all(NOVEL_TAGS)
  assert.equal(names.length, 356, 'every tag from the screenshots is in the list')
  assert.equal(new Set(names).size, names.length, 'a tag never appears twice (not in two groups either)')
  // A few tags from each group, as a check that the groups are not mixed up
  for (const name of ['互撩', '读心', '公路求生']) assert.ok(NOVEL_TAGS.plot.includes(name), `情节 has ${name}`)
  for (const name of ['破镜重圆', '先婚后爱', '无CP', '1v1']) assert.ok(NOVEL_TAGS.emotion.includes(name), `情感 has ${name}`)
  for (const name of ['真假千金', '豪门千金', '马甲', '非人类']) assert.ok(NOVEL_TAGS.character.includes(name), `人设 has ${name}`)
  for (const name of ['都市江湖', '规则怪谈', '末世冰封', '70年代']) assert.ok(NOVEL_TAGS.world.includes(name), `世界观 has ${name}`)
  // The tags the user had already chosen in the screenshot are all in the list
  for (const name of ['读心', '真假千金', '豪门千金']) assert.ok(names.includes(name), `${name} is in the list`)
  for (const name of names) assert.ok(name.length >= 2 && name.length <= 7 && !/\s/.test(name), `tag looks like a tag: ${name}`)
})

test('a pick keeps only tags from the list, at most as many as each group allows', async () => {
  const { normalizeTagPick } = await load('src/main/publish/tags.ts')
  const pick = normalizeTagPick({
    plot: ['读心', '逆袭', '复仇', '分家', '破案', '不再收录的旧标签'],
    character: ['真假千金', '豪门千金', '马甲', '对照组', '团宠'],
    emotion: ['暗恋', '双向暗恋', '破镜重圆'],
    world: ['都市江湖', '规则怪谈']
  })
  assert.deepEqual(pick.plot, ['读心', '逆袭', '复仇', '分家'], '情节 keeps the first four')
  assert.deepEqual(pick.character, ['真假千金', '豪门千金', '马甲', '对照组'], '人设 keeps the first four')
  assert.deepEqual(pick.emotion, ['暗恋', '双向暗恋'], '情感 keeps the first two')
  assert.deepEqual(pick.world, ['都市江湖'], '世界观 keeps the first one')
  assert.ok(!all(pick).includes('不再收录的旧标签'), 'a tag that is not in the list is dropped')
})

test('a tag saved by the old version (阅读标签) does not come back as a content tag', async () => {
  const { normalizeTagPick } = await load('src/main/publish/tags.ts')
  // "都市日常" was a main category of the old 阅读标签; it is not a content tag
  const pick = normalizeTagPick({ main: '都市日常', theme: ['都市'], character: ['单女主'], plot: ['破案'] })
  assert.deepEqual(pick, { plot: ['破案'], emotion: [], character: [], world: [] }, 'only the tags that are also content tags remain')
  assert.deepEqual(normalizeTagPick(null), { plot: [], emotion: [], character: [], world: [] })
})

test('without the model, tags are picked from the words of the title, synopsis and tags', async () => {
  const { guessTagPickLocal } = await load('src/main/publish/tags.ts')
  const pick = guessTagPickLocal({ title: '真千金她只听见恶意', synopsis: '真假千金流落在外，回到家后能听见恶意。读心', genre: '现言', tags: ['豪门千金', '爽文'] })
  assert.deepEqual(pick.character, ['真假千金', '豪门千金'], '人设 from the words that appear')
  assert.deepEqual(pick.plot, ['读心'])
  assert.deepEqual(pick.emotion, [], 'nothing is added to fill the groups')
})

test('the model is asked for content tags and its answer is trimmed to the limits', async (t) => {
  const http = require('node:http')
  const asked = { system: '', count: 0 }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw)
      asked.count++
      asked.system = (body.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n')
      const answer = {
        plot: ['读心', '逆袭', '复仇', '分家', '破案'],
        character: ['真假千金', '豪门千金'],
        emotion: ['暗恋', '双向暗恋', '破镜重圆'],
        world: ['都市江湖']
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  // Settings are kept in the library: open an empty one in a temporary folder (the real library is not touched)
  const os = require('node:os')
  const fs = require('node:fs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-tags-'))
  process.env.XM_DATA_DIR = dir
  const db = await load('src/main/db/database.ts')
  await db.initDatabase()
  t.after(() => {
    db.closeDatabase()
    delete process.env.XM_DATA_DIR
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const { saveSettings } = await load('src/main/settings.ts')
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', planner: 'stub', embedding: '' } } })

  const { suggestFanqieTags } = await load('src/main/publish/tags.ts')
  const pick = await suggestFanqieTags({ id: 'b', title: '书', synopsis: '简介', genre: '现言', tags: [], workType: 'novel', concept: null })

  assert.equal(asked.count, 1)
  assert.match(asked.system, /内容标签/, 'the model is told these are 内容标签')
  assert.match(asked.system, /情节最多 4 个，人设最多 4 个，情感最多 2 个，世界观最多 1 个/, 'and the limits')
  for (const name of ['互撩', '破镜重圆', '真假千金', '末世冰封']) assert.ok(asked.system.includes(name), `the list is given to the model: ${name}`)
  assert.deepEqual(pick, {
    plot: ['读心', '逆袭', '复仇', '分家'],
    character: ['真假千金', '豪门千金'],
    emotion: ['暗恋', '双向暗恋'],
    world: ['都市江湖']
  })
})

test.after(() => {
  hooks.deregister()
})
