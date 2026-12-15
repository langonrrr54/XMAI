// Run with node --test tests/review-trusted.cjs (Node 22.15+).
// The review model sometimes reports a mistake by quoting words that are not in the chapter at all
// (it once said "the text says four characters" when the text says five). Such a finding must be dropped,
// otherwise automatic fixing would change a correct sentence into a wrong one.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'electron') return { url: 'data:text/javascript,export const app={getAppPath:()=>process.cwd()},safeStorage={}', shortCircuit: true }
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

// Part of a real chapter.
const TEXT = [
  '他去电子移交清单里搜J-217。屏幕回他五个字：无匹配记录。',
  '可昨晚他查过，电子台账上J字头整整一百四十份，J-217就在里头。',
  '台账一百四十，纸单子一百三十七，电子移交单一百三十。三个数，谁也对不上谁。',
  '纸单有、电子单没有的，一共七个编号。'
].join('\n')

async function setup(t) {
  const db = await load('src/main/db/database.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-trusted-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  saveSettings({ model: { baseUrl: '', apiKey: '', models: { default: 'stub', embedding: '' } }, writing: { contextBudget: 32000 } })
  return load('src/main/memory/memoryService.ts')
}

const finding = (description, evidence) => ({ type: 'logic', severity: 'high', description, evidence, suggestion: '改正' })

test('a finding that quotes words missing from the chapter is dropped', async (t) => {
  const M = await setup(t)
  const kept = M.trustedIssues(
    [
      // The real false alarm: the chapter says five characters, not four.
      finding('数量对不上：正文称系统提示是“四个字”，但引文“无匹配记录”共五个字', '四个字'),
      // Quotes something the chapter really says.
      finding('三个数互相对不上，主角却只比对了一半：纸面比电子多出“七个编号”', '纸面比电子多出七个编号'),
      // Quotes nothing: nothing to check against.
      finding('主角清点到一半就停下，后面的总数没有依据', '')
    ],
    TEXT
  )
  assert.equal(kept.length, 2)
  assert.ok(!kept.some((i) => i.description.includes('四个字')), 'the false alarm is removed')
  assert.ok(kept.some((i) => i.description.includes('七个编号')), 'a finding that quotes the chapter correctly is kept')
  assert.ok(kept.some((i) => !i.evidence), 'a finding without a quote is kept')
})

test('a quote with a small difference in wording is still accepted', async (t) => {
  const M = await setup(t)
  const kept = M.trustedIssues([finding('数量对不上', '屏幕回他四个字：无匹配记录')], TEXT)
  // The quoted sentence differs from the chapter in one character. It is close enough to be the same place.
  assert.equal(kept.length, 1)
})
