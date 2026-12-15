/**
 * 记忆去重：重复保存的事实、同一样东西的多个条目、同一个人物的两个称呼，只保留一条。
 *
 * 单独放在一个文件里，因为有两处要用它，而这两处不能互相引用：
 * - 书库升级时：把以前存进去的重复清理掉
 * - 每章写完保存摘要时：新的重复不再存进去
 * 这里只用数据库底层的查询函数，不引用 repo。
 *
 * 所有规则都故意定得很严，原则是"宁可多留，不可错删"：
 * 多留一条重复只占一点地方；把不同的记忆当成重复删掉，是无法挽回的。
 *
 * 每写完一章都会调用一次，所以必须快：设定条目只读一次，配对靠名字索引而不是两两比较。
 */
import { allRaw, runRaw } from '../db/database'

/** 去掉标点和空白后的文字。问号和感叹号保留：它们改变句子的意思（「可以进入」和「可以进入？」不是一回事） */
function plain(text: string): string {
  return text.replace(/[\s，。、；：""''（）《》,.!?;:()]/g, '')
}

/** 一句话里出现的数字（阿拉伯数字和带单位的中文数字），排序后用于比较 */
function numbersIn(text: string): string {
  return (
    text
      .match(/[0-9]+|[一二两三四五六七八九十百千万零]+(?=[年月日号点分秒个只条块元倍章页份人岁])/g)
      ?.sort()
      .join(' ') || ''
  )
}

/** 一条事实比较时要用到的两样东西：去掉标点后的文字、里面的数字。比较成千上万条时先算好，不必每次重算 */
export interface FactKey {
  text: string
  numbers: string
  /** 标点在句子里的位置。位置不同说明断句不同（「不，允许…」和「不允许…」），意思可能相反 */
  marks: string
}

export function factKey(text: string): FactKey {
  const body = plain(text)
  // 句子中间每个标点前面有多少个字，就是标点的位置。句末的标点不算：加不加句号是同一句话
  const inner = String(text).trim().replace(/[，。、；：！？,.!?;:]+$/, '')
  const marks = [...inner.matchAll(/[，。、；：！？,.!?;:]/g)].map((m) => plain(text.slice(0, m.index)).length).join(',')
  // 数字之间的空格有意义（「12 34」和「1234」不是同一个编号）
  const gaps = [...String(text).matchAll(/\d\s+\d/g)].length
  return { text: body, numbers: numbersIn(body), marks: `${marks}|${gaps}` }
}

/**
 * 两句事实是不是"同一句话"（用预先算好的键来比）。
 *
 * 这里定得很严：两句话去掉空格和标点后必须字数相同，并且八成以上的小段能对上，才算重复。
 * 字数不同的一律当作两条不同的事实，因为多出来的那几个字往往正是新信息：
 * 「曹主任的工号是0031」和「曹主任的工号是0031，审计对象也是他」只差半句，但不能丢掉后一句。
 * 否定词（不、没、未、别）的个数不同也算不同：「可以进入」和「不可以进入」意思相反。
 * 宁可多留几条重复，也不丢掉任何一条不同的记忆。
 */
export function sameFactKey(a: FactKey, b: FactKey): boolean {
  if (a.text.length < 6 || b.text.length < 6) return false
  // 字数不同：一句话比另一句多了内容，不算重复
  if (a.text.length !== b.text.length) return false
  // 数字不同（编号、日期、数量不一样）的一定不是同一件事
  if (a.numbers !== b.numbers) return false
  // 否定词的个数不同，意思多半相反
  const negative = (s: string): number => (s.match(/[不没未别莫勿无非]/g) || []).length
  if (negative(a.text) !== negative(b.text)) return false
  // 标点的位置不同，断句就不同，意思可能相反
  if (a.marks !== b.marks) return false
  const [short, long] = a.text.length <= b.text.length ? [a.text, b.text] : [b.text, a.text]
  const STEP = 4
  const total = short.length - STEP + 1
  if (total <= 0) return false
  let hit = 0
  for (let i = 0; i < total; i++) if (long.includes(short.slice(i, i + STEP))) hit++
  return hit / total >= 0.8
}

/** 两句事实是不是"同一句话的另一种写法" */
export function sameFact(a: string, b: string): boolean {
  return sameFactKey(factKey(a), factKey(b))
}

/**
 * 名字去掉空白后的样子。括号里的说明保留：它可能是在区分另一样东西
 * （「J字头档案（东库整批）」是东库的那一批，不是全部）
 */
export function plainName(name: string): string {
  return name.replace(/[\s《》「」]/g, '').trim()
}

/** 长名字以这些词结尾时，它多半是另一样东西（一本功法和它的一页残页），不和短名字合并 */
const SEPARATE_THINGS = /(残页|残卷|残本|副本|抄本|拓本|摹本|仿制品|替身|分身|影子|外门|内门|分舵|分部|支部)$/

/**
 * 两个名字是不是同一样东西的两种叫法。
 * 只比较编号（字母后面跟着的数字，如 J-217），不比较数量：数量只是对同一样东西的描述
 * （「J字头档案」和「J字头档案一百四十份」是同一样东西），编号不同就是两样东西
 * （「J-217」和「J-2170」是两份档案）。
 * 括号里带说明的多半是另一样东西（「J字头档案（东库整批）」），只有明确写"整批"的才算同一个。
 * 人物不在这里判断：人名互相包含的情况很多（「林远」和「林远山」），由调用方排除。
 */
export function isSameName(a: string, b: string): boolean {
  const left = plainName(a)
  const right = plainName(b)
  if (left.length < 3 || right.length < 3) return false
  const codes = (s: string): string => (s.match(/[A-Za-z]+-?[0-9]+/g) || []).sort().join(' ')
  if (codes(left) !== codes(right)) return false
  const [short, long] = left.length <= right.length ? [left, right] : [right, left]
  if (long === short) return true
  // 长名字是"短名字（整批）"：只是多了个整体说明，是同一样东西
  if (long === `${short}（整批）` || long === `${short}(整批)`) return true
  // 长名字带着别的括号说明：可能是在区分另一样东西，不合并
  if (/[（(][^（）()]*[）)]/.test(long)) return false
  // 长名字是在短名字后面加上"残页""副本"之类的词：那是另一样东西
  if (SEPARATE_THINGS.test(long)) return false
  return long.startsWith(short)
}

/** 设定条目（状态已解析成对象） */
export interface TidyEntry {
  id: string
  kind: string
  name: string
  content: string
  state: Record<string, unknown>
  importance: number
  locked: boolean
  lastChapterNo: number
}

function parseState(raw?: string): Record<string, unknown> {
  try {
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

/** 读出一本书的全部设定条目 */
export function loadEntries(bookId: string): TidyEntry[] {
  return allRaw<{ id: string; kind: string; name: string; content: string; state: string; importance: number; locked: number; last_chapter_no: number }>(
    'SELECT id, kind, name, content, state, importance, locked, last_chapter_no FROM bible_entries WHERE book_id=?',
    [bookId]
  ).map((r) => ({
    id: r.id,
    kind: r.kind,
    name: r.name,
    content: r.content || '',
    state: parseState(r.state),
    importance: r.importance || 3,
    locked: !!r.locked,
    lastChapterNo: r.last_chapter_no || 0
  }))
}

/** 这些状态字段写的是"这个人物是谁"：身份、关系、称谓、别名 */
const IDENTITY_KEYS = ['身份', '关系', '称谓', '别名', '又名', '称号', '头衔', '角色', '人物关系']

/**
 * 一个人物条目是不是另一个人物的"另一个称呼"。
 *
 * 摘要模型有时不用档案里的名字，而是照着正文里的叫法新登记一条：档案里是「陈广发」，
 * 它另外登记了一条「陈默大伯」。两条各记各的状态，后面的章节就会看到互相矛盾的两个人。
 * 判断条件（三个都满足才合并）：
 * 1. 这个名字是「某个人物名 + 一两个字称谓」的形状（「陈默大伯」「陈默的师父」），那个人物本身已另有条目；
 * 2. 档案里恰好有另一个人物，它的状态字段"身份/关系/称谓/别名"里写着这个名字；
 * 3. 这样的人物只有一个。
 *
 * people：书里全部人物条目。
 */
export function aliasTargetOf(people: TidyEntry[], alias: TidyEntry): TidyEntry | null {
  if (alias.kind !== 'character') return null
  const name = alias.name.trim()
  const prefix = people.find((p) => {
    const base = p.name.trim()
    return p.id !== alias.id && base.length >= 2 && name.length > base.length && name.length <= base.length + 5 && name.startsWith(base)
  })
  if (!prefix) return null
  const candidates = people.filter(
    (p) =>
      p.id !== alias.id &&
      p.id !== prefix.id &&
      !p.locked &&
      Object.entries(p.state).some(([k, v]) => IDENTITY_KEYS.includes(k) && typeof v === 'string' && v.includes(name))
  )
  return candidates.length === 1 ? candidates[0] : null
}

/**
 * 清理一本书里已经存下的重复。
 * - 事实：同一句话的另一种写法，只保留最早记下的那条（判断很严，见 sameFactKey）
 * - 同名条目：同一个名字被登记成两种类型（建书时「安息殡仪馆」既算势力又算地点），合成一条
 * - 人物称呼：同一个人被登记成两个称呼（「陈广发」和「陈默大伯」），合成一条
 * - 物品、地点：同一样东西的多条合成一条，保留最新的内容，旧条目里新条目没写的状态补进来
 *   （旧条目的状态可能早已过期，所以以新的为准）。用户锁定的条目不动。人物和势力不做名字包含式的合并
 * 返回清理掉的数量。
 */
export function tidyBookMemory(bookId: string): { facts: number; entries: number } {
  let removedFacts = 0
  let removedEntries = 0

  // ---- 事实 ----
  const facts = allRaw<{ id: string; content: string }>("SELECT id, content FROM memories WHERE book_id=? AND kind='fact' ORDER BY created_at ASC", [bookId])
  const goneFacts = new Set<string>()
  const kept: FactKey[] = []
  for (const fact of facts) {
    const key = factKey(fact.content)
    if (kept.some((k) => sameFactKey(k, key))) {
      goneFacts.add(fact.id)
      continue
    }
    kept.push(key)
  }
  for (const id of goneFacts) runRaw('DELETE FROM memories WHERE id=?', [id])
  removedFacts = goneFacts.size

  // 设定条目只读一次
  const entries = loadEntries(bookId)
  const gone = new Set<string>()

  // ---- 同名条目：同一个名字、两种类型 ----
  const byName = new Map<string, TidyEntry>()
  for (const e of entries) {
    const key = e.name.trim()
    const other = byName.get(key)
    if (!other) {
      byName.set(key, e)
      continue
    }
    // 有一条被用户锁定：不动，锁定的内容不能被改，也不能删
    if (other.locked || e.locked || gone.has(other.id) || gone.has(e.id)) continue
    const keep = e.lastChapterNo > other.lastChapterNo ? e : other
    const drop = keep === e ? other : e
    const content = keep.content && drop.content && keep.content !== drop.content ? `${keep.content}\n${drop.content}` : keep.content || drop.content
    const state = { ...drop.state, ...keep.state }
    const importance = Math.max(keep.importance, drop.importance)
    runRaw('UPDATE bible_entries SET content=?, state=?, importance=? WHERE id=?', [content, JSON.stringify(state), importance, keep.id])
    runRaw('DELETE FROM bible_entries WHERE id=?', [drop.id])
    keep.content = content
    keep.state = state
    keep.importance = importance
    gone.add(drop.id)
    byName.set(key, keep)
    removedEntries++
  }

  // ---- 人物的两个称呼 ----
  const people = entries.filter((e) => e.kind === 'character' && !gone.has(e.id))
  for (const alias of people) {
    if (alias.locked || gone.has(alias.id)) continue
    const target = aliasTargetOf(people, alias)
    if (!target || target.locked || gone.has(target.id)) continue
    // 保留档案里原来那个名字和介绍；状态里同名的字段以这条新的为准（它更新）
    const state = { ...target.state, ...alias.state }
    runRaw('UPDATE bible_entries SET state=? WHERE id=?', [JSON.stringify(state), target.id])
    runRaw('DELETE FROM bible_entries WHERE id=?', [alias.id])
    target.state = state
    gone.add(alias.id)
    removedEntries++
  }

  // ---- 物品、地点：名字一个包含另一个 ----
  // 一个名字包含另一个名字时，短的名字一定是长的名字的子串。
  // 所以按"完整的名字"建一张表，再对每个名字枚举它的子串去查表，不必两两比较：
  // 几千个条目时两两比较要几十秒，这样只要几毫秒
  const things = entries.filter((e) => (e.kind === 'item' || e.kind === 'location') && !e.locked && !gone.has(e.id))
  const byPlainName = new Map<string, TidyEntry[]>()
  for (const e of things) {
    const key = plainName(e.name)
    const list = byPlainName.get(key)
    if (list) list.push(e)
    else byPlainName.set(key, [e])
  }
  for (const a of things) {
    if (gone.has(a.id)) continue
    const aName = plainName(a.name)
    if (aName.length < 3) continue
    const seen = new Set<string>()
    let removedSelf = false
    for (let i = 0; i < aName.length && !removedSelf; i++) {
      for (let j = i + 3; j <= aName.length && !removedSelf; j++) {
        const list = byPlainName.get(aName.slice(i, j))
        if (!list) continue
        for (const b of list) {
          if (b.id === a.id || gone.has(b.id) || b.kind !== a.kind || seen.has(b.id)) continue
          seen.add(b.id)
          // 同一章里出现两条、名字不同的，可能是模型有意区分的两个东西，不合并
          if (b.lastChapterNo === a.lastChapterNo) continue
          if (!isSameName(a.name, b.name)) continue
          const [keep, other] = a.lastChapterNo > b.lastChapterNo ? [a, b] : [b, a]
          const state = { ...other.state, ...keep.state }
          const importance = Math.max(keep.importance, other.importance)
          // 两段说明都留下（新的在前），旧条目里独有的细节不丢
          const content = keep.content && other.content && keep.content !== other.content ? `${keep.content}\n${other.content}` : keep.content || other.content
          // 新条目没写的状态项，沿用旧条目的
          runRaw('UPDATE bible_entries SET state=?, importance=?, content=? WHERE id=?', [JSON.stringify(state), importance, content, keep.id])
          runRaw('DELETE FROM bible_entries WHERE id=?', [other.id])
          keep.state = state
          keep.importance = importance
          keep.content = content
          gone.add(other.id)
          removedEntries++
          if (other === a) {
            removedSelf = true
            break
          }
        }
      }
    }
  }
  return { facts: removedFacts, entries: removedEntries }
}
