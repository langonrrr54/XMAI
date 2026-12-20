// Run with node --test tests/format-check.cjs (Node 22.15+).
// The software checks a chapter itself for the formatting problems the Fanqie writer school article
// "告别文风呆板与错误排版" lists: too many dashes, decorative symbols, English punctuation, spaces
// inside Chinese, overlong paragraphs, paragraphs broken mid-sentence, a chapter cut mid-sentence,
// and the same "不是……而是……" pattern repeated. These are low-severity issues so the automatic fix
// step picks them up; the model review may miss them.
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
let hooks = null
if (!hooks) {
  hooks = registerHooks({
    resolve(name, context, next) {
      if (name === 'electron') return { url: electronStub, shortCircuit: true }
      if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
      return next(name)
    }
  })
}
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

// 一整章长度（超过 800 字）的干净正文：每段一两句、句尾都有标点，只有用它才按"一整章"来查
const filler = Array.from({ length: 36 }, (_, i) => `第${i + 1}日傍晚，陈默在馆里清点完账目，把门锁好才回屋。`).join('\n\n')
const withChapter = (extra) => `${filler}\n\n${extra}`

test('clean prose has no formatting findings', async () => {
  const F = await load('src/main/llm/formatCheck.ts')
  assert.ok(filler.replace(/\s/g, '').length > 800, 'the filler is a full chapter long')
  assert.deepEqual(F.formatIssues(`${filler}\n\n“八点来钟。”老郑说。\n\n他走出门房，雨已经停了。`), [])
  // Numbers with decimal points and ordinary English punctuation around them are fine
  const numbers = '温度到了 36.5 度、体重 52.5 公斤、比例 1:2。\n\n他把 A4 纸放下。'
  assert.deepEqual(F.formatIssues(withChapter(numbers)), [])
  // A short snippet is not treated as a chapter
  assert.deepEqual(F.formatIssues('★短。'), [])
})

test('each formatting rule is found with the official name and a fix hint', async () => {
  const F = await load('src/main/llm/formatCheck.ts')
  const find = (text, name) => F.formatIssues(text).find((i) => name.test(i.description))

  // 8 dashes in a chapter: too many
  const dashText = Array.from({ length: 8 }, (_, i) => `第${i + 1}句话——他停了一下。`).join('')
  const dash = find(withChapter(dashText), /破折号/)
  assert.ok(dash, 'the repeated dashes are found')
  assert.equal(dash.severity, 'low')
  assert.match(dash.suggestion, /逗号|句号/)

  // decorative symbols
  const sym = find(withChapter('★重点★ 他推开门。\n\n△ 院里没人。'), /装饰性符号/)
  assert.ok(sym, 'decorative symbols are found')
  assert.match(sym.description, /3 处/)

  // English half-width punctuation inside Chinese
  const en = find(withChapter('他点点头,说道:好吧,这就去。'), /英文半角标点/)
  assert.ok(en, 'English punctuation is found')

  // spaces between Chinese characters
  const sp = find(withChapter('他 说 要 去 了。'), /空格/)
  assert.ok(sp, 'stray spaces are found')

  // an overlong paragraph
  const lp = find(withChapter('他数了数箱子。'.repeat(45)), /段落太长/)
  assert.ok(lp, 'an overlong paragraph is found')

  // a paragraph ending in a comma (the sentence was broken by a newline)
  const broken = find(withChapter('他推开门，\n\n看见院里站满了人。'), /停在一句话中间/)
  assert.ok(broken, 'a paragraph ending in a comma is found')
  // Speech cut off by the next speaker ends with a comma and a closing quote. Seen in a real chapter:
  // "掌门，律法白纸黑字，" followed by "面壁三月。"玄诚子笑着打断. That is deliberate, not a broken line
  assert.equal(find(withChapter('“掌门，律法白纸黑字，”\n\n“面壁三月。”玄诚子笑着打断。'), /停在一句话中间/), undefined, 'interrupted speech is not reported as a broken line')

  // the chapter stops in the middle of a sentence
  const cut = find(withChapter('他把排期表按在桌上，起身去'), /最后一段停在/)
  assert.ok(cut, 'a chapter ending mid-sentence is found')

  // "不是……而是……" three times
  const rep = find(withChapter('这不是钱的问题，而是脸面。\n\n这不是误会，而是安排。\n\n这不是结束，而是开始。'), /不是……而是……/)
  assert.ok(rep, 'the repeated sentence pattern is found')
})

test('the review adds the software formatting checks and does not repeat what the model already said', async (t) => {
  const { saveSettings } = await load('src/main/settings.ts')
  const M = await load('src/main/memory/memoryService.ts')
  const db = await load('src/main/db/database.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-format-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  let reply = { issues: [], score: 95 }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', judge: 'stub', embedding: '' } } })

  const text = withChapter(Array.from({ length: 8 }, (_, i) => `第${i + 1}句话——他停了一下。`).join(''))
  // The model reports nothing, yet the dash flood is returned as an issue
  const found = await M.checkConsistency(text, '', 'novel', 1)
  assert.equal(found.filter((i) => /破折号/.test(i.description)).length, 1, 'the software finds the dash flood the model missed')

  // The model already reports the dashes in its own words: not listed twice
  reply = { issues: [{ type: 'style', severity: 'low', description: '破折号用得太多，读起来断断续续', evidence: '', suggestion: '' }], score: 70 }
  const found2 = await M.checkConsistency(text, '', 'novel', 2)
  assert.equal(found2.filter((i) => /破折号/.test(i.description)).length, 1, 'a problem the model already reported is not added again')
})

test('the novel writing prompt now carries the official text checklist', async () => {
  const P = await load('src/main/llm/prompts.ts')
  const system = P.writerSystem(null, 2200, false, 5)
  assert.match(system, /文字自查/)
  assert.match(system, /描写用力过猛/)
  assert.match(system, /短对话堆砌/)
  assert.match(system, /破折号/)
  // The de-AI prompt uses the official article's wording too
  const deai = P.deAiSystem('novel')
  assert.match(deai, /文风呆板/)
  assert.match(deai, /排版/)
})
