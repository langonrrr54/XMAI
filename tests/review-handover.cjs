// Run with node --test tests/review-handover.cjs (Node 22.15+).
// The situation the real trial ran into, rebuilt from the copied library:
// after a fix, two problems are open on file (found in the text before the fix). The next review reports
// one of them in other words and a new, serious one. Both must be on file afterwards.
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
const issue = (description, severity = 'medium') => ({ type: 'logic', severity, description, evidence: '', suggestion: '' })

const BEFORE = '他拿拇指在表蒙上蹭了蹭，蹭了两下。陈默掏出手机翻通讯录，找到葛叔。\n“你知道了？”'
const NOW = '他拿拇指在表蒙上蹭了蹭，蹭了两下，然后掏出排期表。\n陈默朝门房那边提高了嗓门：“你知道了？”\n“八点来钟吧。”'
const OPEN_A = '擦表动作在同一句里重复叙述，「蹭了蹭」与「蹭了两下」意思完全重叠，拖慢全章收束段的节奏。'
const OPEN_B = '葛守义耳背设定与后文表现不一致：正文明确写他耳背、说话跟喊似的，但他背对陈默时，陈默用正常音量问「你知道了？」，他却立刻完整听到并作答。'
// What the next review says: A in other words, and a new serious problem
const NEW_A = '结尾擦表动作的重复叙述仍然存在：「蹭了蹭」与「蹭了两下」意思完全重叠，同一动作在一句话里写了两遍，拖慢全章收束段的节奏。'
const NEW_C = '结尾钩子仍然缺失。本章任务明确要求周婆婆的遗体当晚进馆并以此收束全章，但正文到章末只停在老郑「八点来钟」的口头预告上。'

test('after a fix: a problem reported again in other words and a new serious one are both kept on file', async (t) => {
  const db = await load('src/main/db/database.ts')
  const R = await load('src/main/db/repo.ts')
  const { saveSettings } = await load('src/main/settings.ts')
  const M = await load('src/main/memory/memoryService.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-over-'))
  const prior = process.env.XM_DATA_DIR
  process.env.XM_DATA_DIR = dir
  t.after(() => {
    db.closeDatabase()
    if (prior === undefined) delete process.env.XM_DATA_DIR
    else process.env.XM_DATA_DIR = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await db.initDatabase()
  R.bookRepo.create({ id: 'bk', title: 't', workType: 'novel', genre: 'g', synopsis: '', tags: [], targetChapters: 100, wordsPerChapter: 2000 })
  R.reviewIssueRepo.keep('bk', 1, R.contentSignature(BEFORE), [issue(OPEN_A, 'low'), issue(OPEN_B, 'medium')], [], new Map())

  const state = { reply: { issues: [] }, check: { checks: [] }, asks: [] }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const messages = JSON.parse(raw).messages || []
      const isCheck = messages.some((m) => m.role === 'system' && m.content.includes('哪些意见已经落实'))
      state.asks.push(isCheck ? 'check' : 'review')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(isCheck ? state.check : state.reply) } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  saveSettings({ model: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k', models: { default: 'stub', judge: 'stub', embedding: '' } } })

  for (const [label, check] of [
    ['the check says it is still there', { checks: [{ no: 1, stillThere: true }] }],
    ['the check cannot be understood', { checks: 'not a list' }]
  ]) {
    state.reply = { issues: [issue(NEW_A, 'low'), issue(NEW_C, 'high')] }
    state.check = check
    state.asks = []
    const found = await M.checkConsistency(NOW, '', 'novel', 1, undefined, undefined, 'bk')
    const onFile = R.reviewIssueRepo.open('bk', 1)
    console.log(`[handover] ${label}: reported ${found.map((i) => i.severity).join(',') || '-'} | on file ${onFile.map((r) => r.severity).join(',') || '-'} | asks ${state.asks.join(' ')}`)
    assert.deepEqual(
      found.map((i) => i.severity).sort(),
      ['high', 'low'],
      `${label}: both problems are reported`
    )
    assert.deepEqual(
      onFile.map((r) => r.severity).sort(),
      ['high', 'low'],
      `${label}: both are on file`
    )
  }
})

test.after(() => {
  hooks.deregister()
})
