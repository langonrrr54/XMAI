// Run with node --test tests/names.cjs (Node 22.15+).
// Names in an outline must match the names in the settings library. Seen when a book was created with a real
// model: the character card called the work-yard manager "管事赵九", while the outline called him "刘三刀".
// Which words are names is left to the model; the software only applies what the model reports, carefully.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})
const load = (rel) => import(pathToFileURL(path.resolve(__dirname, '..', rel)).href)

const bible = [
  { kind: 'character', name: '秦烛', content: '身份：主角\n青岩宗杂役弟子。' },
  { kind: 'character', name: '拾尸老头（真名：衡九）', content: '身份：配角\n乱葬岗拾尸人。' },
  { kind: 'character', name: '管事赵九', content: '身份：反派\n杂役院管事，当日补剑之人。' },
  { kind: 'rule', name: '硬设定 1', content: '等价原则不可违背。' }
]

test('the people of the book are listed with what they are, and every form of a known name counts as known', async () => {
  const N = await load('src/main/llm/names.ts')
  assert.deepEqual(N.knownPeople(bible), ['秦烛', '拾尸老头（真名：衡九）', '拾尸老头', '衡九', '管事赵九'])
  assert.deepEqual(N.peopleLines(bible), ['- 秦烛：身份：主角', '- 拾尸老头（真名：衡九）：身份：配角', '- 管事赵九：身份：反派'])
})

test('names are unified only where the model says so, only to a name the library has, and only where the outline has that wording', async () => {
  const N = await load('src/main/llm/names.ts')
  const outline = '第1卷：杂役院管事刘三刀补剑弃尸。主要对手：刘三刀、赵横。'
  const answer = {
    same: [
      { name: '刘三刀', as: '管事赵九' },
      { name: '赵横', as: '不存在的名字' },
      { name: '大纲里没有的叫法', as: '秦烛' },
      { name: '刘三刀', as: '秦烛' }
    ]
  }
  const plan = N.planNameUnification(outline, answer, bible)
  assert.deepEqual(plan.renames, [{ name: '刘三刀', as: '管事赵九' }], 'a target the library does not have, a wording the outline does not have, and a second opinion on the same name are all refused')
  assert.equal(N.unifyNames(outline, plan), '第1卷：杂役院管事管事赵九补剑弃尸。主要对手：管事赵九、赵横。')
  // Nothing to unify, or an unreadable answer: the outline comes back unchanged
  const none = N.planNameUnification(outline, { same: [] }, bible)
  assert.equal(none.changed, false)
  assert.equal(N.unifyNames(outline, none), outline)
  assert.equal(N.planNameUnification(outline, {}, bible).renames.length, 0)
  assert.equal(N.planNameUnification(outline, null, bible).renames.length, 0)
  assert.equal(N.planNameUnification(outline, { same: '刘三刀' }, bible).renames.length, 0)
})

// Seen with a real model: it listed "哥哥", "师父", "孤儿", "修复师" and "影子" as other ways of calling a
// character. Replacing those with the name gave "陈野陈野" and ruined the key line "你哥哥的手艺，不如你".
test('titles, roles, codenames of undisclosed identities and names of other characters are never replaced', async () => {
  const N = await load('src/main/llm/names.ts')
  const cards = [
    ...bible,
    { kind: 'character', name: '影子', content: '身份：销毁遗物的幕后之人，身份未明，真实身份是全书最大的悬念。' }
  ]
  const outline = '他哥哥陈野随后失踪。贺九轻声说："你哥哥的手艺，不如你。"影子在暗处动手。管事赵九补剑。刘三刀当众出丑。'
  const answer = {
    same: [
      { name: '哥哥', as: '秦烛' },
      { name: '刘三刀', as: '管事赵九' },
      { name: '影子', as: '秦烛' },
      { name: '管事', as: '管事赵九' },
      { name: '一个很长很长的描述性的叫法', as: '秦烛' },
      { name: '赵九', as: '拾尸老头' },
      { name: '收表人', as: '秦烛' }
    ]
  }
  const plan = N.planNameUnification(outline, answer, cards)
  assert.deepEqual(plan.renames, [{ name: '刘三刀', as: '管事赵九' }], 'only a real name that stands for a known character is renamed')
  const fixed = N.unifyNames(outline, plan)
  assert.match(fixed, /"你哥哥的手艺，不如你。"/, 'the key line is untouched')
  assert.match(fixed, /影子在暗处动手/, 'the codename is kept: who it is has not been revealed yet')
  assert.match(fixed, /管事赵九补剑/, 'an existing name next to its own role word is not doubled')
  assert.match(fixed, /管事赵九当众出丑/, 'the other name is replaced')
})

test('a wording that is already next to the name is not doubled', async () => {
  const N = await load('src/main/llm/names.ts')
  const outline = '失踪多年的哥哥陈野。死者是不是刘三刀？刘三刀刘三刀。'
  const plan = { renames: [{ name: '刘三刀', as: '管事赵九' }], changed: true }
  assert.equal(N.unifyNames(outline, plan), '失踪多年的哥哥陈野。死者是不是管事赵九？管事赵九管事赵九。')
})

test('the check gives the model the people, the outline and what to answer', async () => {
  const N = await load('src/main/llm/names.ts')
  const prompt = N.nameCheckPrompt('管事刘三刀补剑弃尸。', bible)
  assert.match(prompt, /【人物设定】\n- 秦烛：身份：主角\n- 拾尸老头（真名：衡九）：身份：配角\n- 管事赵九：身份：反派/, 'the people are listed with what they are')
  assert.match(prompt, /【大纲】\n管事刘三刀补剑弃尸。/, 'the outline is included')
  assert.match(prompt, /\{"same":\[\{"name":"[^"]+","as":"[^"]+"\}\]\}/)
  assert.match(prompt, /称呼和身份词：哥哥、师父/, 'the model is told that titles and roles are not names')
  assert.match(prompt, /身份还没有揭晓的代号/, 'and that codenames whose identity is not revealed are left alone')
})
