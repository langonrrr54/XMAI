// Run with node --test tests/progress.cjs (Node 22.15+).
// The progress bar used to show only how many chapters were finished: writing 3 chapters, it sat at 0%
// for the whole twenty-odd minutes of chapter 1 and then jumped to 33%. Now the chapter being written
// counts too, by how far it has got, so the bar keeps moving.
const { test } = require('node:test')
const assert = require('node:assert/strict')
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

test('while the first of three chapters is being written the bar moves with the text instead of sitting at 0%', async () => {
  const { writingPercent } = await load('src/renderer/src/lib/progress.ts')
  const three = (phase, done, current, chars) => writingPercent({ done, total: 3, current, phase }, chars, 2200)
  assert.equal(three('outline', 0, 1, 0), 1, 'just started: a little over zero')
  assert.ok(three('writing', 0, 1, 0) < three('writing', 0, 1, 800), 'the bar moves as the text comes in')
  assert.ok(three('writing', 0, 1, 800) < three('writing', 0, 1, 1600), 'and keeps moving')
  assert.ok(three('writing', 0, 1, 1600) < three('writing', 0, 1, 2300), 'up to the full length')
  assert.ok(three('writing', 0, 1, 2300) > 15, 'with the text written the bar is about a fifth of the way')
  // After the text: de-AI first, then the summary, review and the fix (the order the pipeline runs them)
  assert.ok(three('writing', 0, 1, 2300) < three('deai', 0, 1, 2300), 'the steps after the text each take it further')
  assert.ok(three('deai', 0, 1, 2300) < three('memory', 0, 1, 2300), 'and keep going in the order they run')
  assert.ok(three('memory', 0, 1, 2300) < three('review', 0, 1, 2300), 'up to the review')
  assert.ok(three('review', 0, 1, 2300) < three('fix', 0, 1, 2300), 'and the fix after it')
  // Chapter 1 finished. Its steps are behind, so the next chapter starts from 1 of 3
  assert.equal(three('outline', 1, 2, 0), 34)
  // The text of chapter 2 written out in full: (1 + 0.6) of 3 chapters
  assert.equal(three('writing', 1, 2, 2200), 53)
})

test('the bar never goes backwards or past 100%, and ends at 100% when the last chapter is done', async () => {
  const { writingPercent } = await load('src/renderer/src/lib/progress.ts')
  // A streamed text longer than the target must not push the bar past the step it belongs to
  assert.equal(writingPercent({ done: 0, total: 1, current: 1, phase: 'writing' }, 9000, 2200), 60)
  assert.equal(writingPercent({ done: 1, total: 1, current: 1, phase: 'writing' }, 0, 2200), 100)
  // Writing on a chapter does not lower the bar below what its text already reached
  assert.equal(writingPercent({ done: 0, total: 1, current: 1, phase: 'extend' }, 0, 2200), 60)
  // An unknown step counts as the start of the chapter
  assert.equal(writingPercent({ done: 0, total: 4, current: 1, phase: 'something-new' }, 0, 2200), 0)
  // No chapter number given (a single chapter): the finished chapters are used
  assert.equal(writingPercent({ done: 0, total: 1, current: 0, phase: 'writing' }, 2200, 2200), 60)
})

test('writing ten chapters: the bar shows the chapter in hand', async () => {
  const { writingPercent } = await load('src/renderer/src/lib/progress.ts')
  // Half way through the text of the fifth chapter, with four finished: (4 + 0.325) of 10 chapters
  assert.equal(writingPercent({ done: 4, total: 10, current: 5, phase: 'writing' }, 1100, 2200), 43)
  // All ten finished
  assert.equal(writingPercent({ done: 10, total: 10, current: 10, phase: 'done' }, 0, 2200), 100)
})

test.after(() => {
  hooks.deregister()
})
