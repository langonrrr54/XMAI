/**
 * 书籍铸造：一句话灵感 → 选题方案 → 设定库 → 分卷大纲 → 章节细纲
 */
import type { BibleEntry, Book, ConceptOption, ConceptRequest, Foreshadowing, OutlineNode } from '@shared/types'
import { chat, extractJson } from '../llm/client'
import * as P from '../llm/prompts'
import { linesWithStrayEnglish, placeRewrittenLines, strayEnglishWords } from '../llm/strayEnglish'
import {
  openingCheckSystem,
  openingCheckUserPrompt,
  openingFixSystem,
  openingFixUserPrompt,
  openingProblems,
  openingScore,
  parseOpeningVerdict,
  usableRevisedOutlines
} from '../llm/opening'
import { knownPeople, nameCheckPrompt, planNameUnification, unifyNames } from '../llm/names'
import { loadSettings } from '../settings'
import { bibleRepo, bookRepo, chapterRepo, foreshadowRepo, outlineRepo, countWords } from '../db/repo'
import { buildOutlineDigest } from '../memory/context'

/* ---------------------------- 选题 ---------------------------- */

export async function generateConcepts(req: ConceptRequest): Promise<ConceptOption[]> {
  const settings = loadSettings().model
  const existing = bookRepo.list().map((b) => b.title)
  const count = Math.max(1, Math.min(5, req.count || 3))
  const workType = req.workType || 'novel'
  const auto = req.auto === true || !req.idea?.trim()
  const data = await chatJsonWithRetry<{ options?: ConceptOption[] } | ConceptOption[]>(
    settings,
    [
      { role: 'system', content: P.conceptSystem(existing, workType) },
      {
        role: 'user',
        content: auto
          ? P.conceptAutoPrompt({
              workType,
              count,
              lengthHint: req.lengthHint,
              audience: req.audience,
              styleHint: req.styleHint,
              genre: req.genre
            })
          : P.conceptUserPrompt({ ...req, count })
      }
    ],
    { purpose: 'planner',  temperature: auto ? 1.0 : 0.95 }
  )
  const options = (Array.isArray(data) ? data : data.options || []).filter((o) => o?.title)
  if (!options.length) throw new Error('未解析到有效的选题方案，请重试')
  return options.slice(0, count).map((o) => ({
    title: o.title,
    synopsis: o.synopsis || '',
    tags: Array.isArray(o.tags) ? o.tags : [],
    genre: o.genre || req.genre || '',
    hook: o.hook || '',
    protagonist: o.protagonist || '',
    goldenFinger: o.goldenFinger || '',
    sellingPoints: Array.isArray(o.sellingPoints) ? o.sellingPoints : [],
    openingScene: o.openingScene || '',
    mainline: o.mainline || '',
    structure: o.structure || ''
  }))
}

/* ---------------------------- 设定库 ---------------------------- */

interface RawBible {
  world?: string
  tone?: string
  powerSystem?: { name?: string; levels?: string[]; cost?: string; ceiling?: string }
  characters?: {
    name: string
    role?: string
    profile?: string
    desire?: string
    weakness?: string
    speech?: string
    relations?: string
    values?: string
    goal?: string
    pressure?: string
    tags?: string
    arc?: string
    state?: Record<string, unknown>
  }[]
  storyLines?: { name?: string; lead?: string; goal?: string; conflict?: string; purpose?: string }[]
  factions?: { name: string; profile?: string; motive?: string }[]
  locations?: { name: string; profile?: string }[]
  items?: { name: string; profile?: string }[]
  rules?: string[]
  foreshadowing?: { name: string; note?: string; kind?: string; plantAt?: number; resolveBy?: number }[]
}

/**
 * 把一段文字（大纲、设定）里夹着的英文词换成中文。
 *
 * 实测生成大纲时，模型会在中文里夹一两个英文词（"秦烛摸着 newfound 的开脉契机"），写作模型容易把它原样抄进正文。
 * 做法是只把夹了英文词的那几行交给模型改写，改完后放回原来的位置，其余文字一字不动。
 * 改写的结果条数不对、或者改完还有英文词，就不采用，保留原来的文字。这一步出错也不影响开书
 */
export async function removeStrayEnglish(text: string, settings: ReturnType<typeof loadSettings>['model']): Promise<string> {
  const lines = linesWithStrayEnglish(text)
  if (!lines.length) return text
  try {
    const res = await chat(
      settings,
      [
        { role: 'system', content: P.rewriteStrayEnglishSystem() },
        { role: 'user', content: P.rewriteStrayEnglishUserPrompt(lines) }
      ],
      { purpose: 'planner', temperature: 0.2, json: true }
    )
    const data = extractJson<{ lines?: unknown }>(res.content)
    const fixed = placeRewrittenLines(text, Array.isArray(data?.lines) ? (data.lines as string[]) : [])
    if (fixed === null) {
      console.warn('[forge] 英文词改写结果不能用，保留原文', lines.length)
      return text
    }
    return fixed
  } catch (err) {
    console.warn('[forge] 英文词改写未完成，保留原文', err)
    return text
  }
}

/** 分卷大纲、细纲里写人物名字的字段（卷名、章名一般不带人名，不核对） */
const NAME_FIELDS = ['goal', 'conflict', 'antagonist', 'climax', 'endState', 'payoff', 'cliffhanger', 'expectation', 'storyLines', 'hook', 'foreshadowPlant', 'foreshadowResolve']

/** 去掉内容开头重复的栏目名："读者期待：读者到底…" → "读者到底…" */
function stripLabel(label: string, value: string): string {
  return String(value || '').replace(new RegExp(`^\\s*${label}\\s*[：:]\\s*`), '')
}

/**
 * 把一批大纲条目里的人物叫法和设定库对齐。各条目的文字合成一段，只核对一次，
 * 核对出来的替换再逐条用到各自的字段上
 */
async function unifyVolumeNames(items: Record<string, unknown>[], bible: BibleEntry[], settings: ReturnType<typeof loadSettings>['model']): Promise<void> {
  const text = items.map((item, index) => NAME_FIELDS.map((key) => (typeof item[key] === 'string' && item[key] ? `【${index + 1}·${key}】${item[key]}` : '')).filter(Boolean).join('\n')).join('\n')
  if (!text.trim()) return
  const aligned = await alignOutlineNames(text, bible, settings)
  if (aligned === text) return
  // 核对后的文字和原来的行数、标记一一对应，按标记把文字放回各自的字段
  const after = aligned.split('\n')
  let at = 0
  for (const item of items) {
    for (const key of NAME_FIELDS) {
      if (typeof item[key] !== 'string' || !item[key]) continue
      const line = after[at++]
      const prefix = `【${items.indexOf(item) + 1}·${key}】`
      if (line && line.startsWith(prefix)) item[key] = line.slice(prefix.length)
    }
  }
}

/**
 * 让大纲里的人物叫法和设定库一致（见 names.ts 的说明）。
 * 模型指出"大纲里的哪个叫法其实是设定里的哪个人"之后，软件把大纲里的叫法统一成设定库里的名字。
 * 这一步出错、或者模型没有给出可用的结论时，保留原来的大纲
 */
export async function alignOutlineNames(text: string, bible: BibleEntry[], settings: ReturnType<typeof loadSettings>['model']): Promise<string> {
  if (!text.trim() || !knownPeople(bible).length) return text
  try {
    const res = await chat(
      settings,
      [
        { role: 'system', content: '你是中文小说的责任编辑，负责核对人物名字是否前后一致。只输出 JSON，不要输出其它文字。' },
        { role: 'user', content: nameCheckPrompt(text, bible) }
      ],
      { purpose: 'judge', temperature: 0.1, json: true }
    )
    const plan = planNameUnification(text, extractJson<unknown>(res.content), bible)
    if (!plan.changed) return text
    console.log(`[forge] 大纲里的人物叫法已统一：${plan.renames.map((r) => `${r.name}→${r.as}`).join('、')}`)
    return unifyNames(text, plan)
  } catch (err) {
    console.warn('[forge] 核对大纲里的人名没有完成，保留原来的大纲', err)
    return text
  }
}

/**
 * 检查开头几章的细纲抓不抓人，不抓人就改写（见 opening.ts 的说明）。
 *
 * 流程：检查 → 两条要求都做到了，不改；没做到的，让模型按没做到的要求改写细纲，再检查一遍。最多改写两次。
 * 只采用"比原来做到了更多要求"的版本；改写出来的细纲不能用、或者没有变好，就保留原来的细纲。
 * 这一步出错也不影响开书。
 * 返回要采用的细纲；返回 null 表示保留原来的
 */
export async function ensureStrongOpening<T extends { title?: unknown; goal?: string; beats?: string[]; hook?: string }>(
  book: Book,
  outlines: T[],
  settings: ReturnType<typeof loadSettings>['model']
): Promise<(T & { title: string })[] | null> {
  const check = async (items: { title?: unknown; goal?: string; beats?: string[]; hook?: string }[]): Promise<ReturnType<typeof parseOpeningVerdict>> => {
    const res = await chat(
      settings,
      [
        { role: 'system', content: openingCheckSystem() },
        { role: 'user', content: openingCheckUserPrompt(book, items.map((item) => ({ title: String(item.title || ''), goal: item.goal, beats: item.beats, hook: item.hook }))) }
      ],
      { purpose: 'judge', temperature: 0.1, json: true }
    )
    return parseOpeningVerdict(extractJson<unknown>(res.content))
  }
  try {
    const first = await check(outlines)
    // 没有结论时按"做到了"处理：不因为一次看不懂的回复就去改细纲
    if (!first || openingScore(first) === 2) return null
    console.log(`[forge] 开头几章的安排不够抓人，正在调整：${first.why || openingProblems(first).join('；')}`)
    let best: (T & { title: string })[] | null = null
    let bestScore = openingScore(first)
    let verdict = first
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await chat(
        settings,
        [
          { role: 'system', content: openingFixSystem() },
          { role: 'user', content: openingFixUserPrompt(book, outlines.map((item) => ({ title: String(item.title || ''), goal: item.goal, beats: item.beats, hook: item.hook })), openingProblems(verdict)) }
        ],
        { purpose: 'planner', temperature: 0.6, json: true }
      )
      const revised = usableRevisedOutlines<T>(extractJson<unknown>(res.content), outlines.length)
      if (!revised) break
      const again = await check(revised)
      if (!again) break
      if (openingScore(again) > bestScore) {
        best = revised
        bestScore = openingScore(again)
      }
      if (bestScore === 2) break
      verdict = again
    }
    if (best) console.log(`[forge] 开头几章的细纲已调整：两条开篇要求做到了 ${bestScore} 条`)
    return best
  } catch (err) {
    console.warn('[forge] 开头几章的开篇检查没有完成，保留原来的细纲', err)
    return null
  }
}

/**
 * 结构化调用：模型偶发返回非 JSON（带解释文字、截断、Markdown）时自动重试。
 * 开书链路里每个环节都要 JSON，一次失败就中断会让用户反复重开书。
 */
async function chatJsonWithRetry<T>(
  settings: ReturnType<typeof loadSettings>['model'],
  messages: { role: 'system' | 'user'; content: string }[],
  opts: { purpose: 'planner' | 'writer' | 'summarizer' | 'judge'; temperature?: number },
  attempts = 3
): Promise<T> {
  let lastErr: unknown = null
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await chat(settings, messages, {
        purpose: opts.purpose,
        temperature: opts.temperature ?? 0.8,
        json: true
      })
      return extractJson<T>(res.content)
    } catch (err) {
      lastErr = err
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 800 * (i + 1)))
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

export async function generateBible(bookId: string): Promise<number> {
  const book = bookRepo.get(bookId)
  if (!book) throw new Error('书籍不存在')
  const settings = loadSettings().model
  const concept: ConceptOption = book.concept || {
    title: book.title,
    synopsis: book.synopsis,
    tags: book.tags,
    genre: book.genre,
    hook: '',
    protagonist: '',
    goldenFinger: '',
    sellingPoints: [],
    openingScene: ''
  }
  const b = await chatJsonWithRetry<RawBible>(
    settings,
    [
      { role: 'system', content: P.bibleSystem(book.workType, book.genre) },
      { role: 'user', content: P.conceptToBiblePrompt(concept, book) }
    ],
    { purpose: 'planner'}
  )
  bibleRepo.clear(bookId)

  if (b.world) bibleRepo.upsert({ bookId, kind: 'world', name: '世界观', content: b.world, importance: 5, locked: true })
  if (b.tone) bibleRepo.upsert({ bookId, kind: 'world', name: '叙事基调', content: b.tone, importance: 4 })
  // 主线句是整本书的骨架，锁定后每章都会注入，防止剧情跑偏
  if (concept.mainline?.trim()) {
    bibleRepo.upsert({ bookId, kind: 'rule', name: '主线句', content: concept.mainline.trim(), importance: 5, locked: true })
  }
  // 并行故事线：作为一条设定保存，细纲生成时据此安排切换与交汇
  const storyLines = (b.storyLines || []).filter((l) => l?.name)
  if (storyLines.length) {
    bibleRepo.upsert({
      bookId,
      kind: 'world',
      name: '故事线',
      content: storyLines
        .map((l) => [l.name, l.lead ? `主角：${l.lead}` : '', l.goal ? `目标：${l.goal}` : '', l.conflict ? `冲突：${l.conflict}` : '', l.purpose ? `作用：${l.purpose}` : ''].filter(Boolean).join('｜'))
        .join('\n'),
      importance: 4
    })
  }
  if (b.powerSystem) {
    const ps = b.powerSystem
    const content = [
      `体系：${ps.name || '未命名'}`,
      ps.levels?.length ? `等级阶梯：${ps.levels.join(' → ')}` : '',
      ps.cost ? `晋升代价：${ps.cost}` : '',
      ps.ceiling ? `力量上限：${ps.ceiling}` : ''
    ]
      .filter(Boolean)
      .join('\n')
    bibleRepo.upsert({
      bookId,
      kind: 'power',
      name: ps.name || '力量体系',
      content,
      state: { levels: ps.levels || [] },
      importance: 5,
      locked: true
    })
  }
  // 同一个名字只登记一次：模型有时把同一样东西既列进势力又列进地点（「安息殡仪馆」），
  // 登记成两条后，摘要更新时只会改其中一条，另一条一直停在建书时的样子
  const taken = (name: string): boolean => !!bibleRepo.getByName(bookId, name.trim())
  for (const c of b.characters || []) {
    if (!c?.name || taken(c.name)) continue
    const content = [
      c.role ? `身份：${c.role}` : '',
      c.profile || '',
      c.tags ? `反差标签：${c.tags}` : '',
      c.desire ? `核心欲望：${c.desire}` : '',
      c.values ? `价值态度：${c.values}` : '',
      c.goal ? `理想目标：${c.goal}` : '',
      c.pressure ? `外部压力：${c.pressure}` : '',
      c.weakness ? `致命弱点：${c.weakness}` : '',
      c.speech ? `说话习惯：${c.speech}` : '',
      c.arc ? `人物弧光：${c.arc}` : '',
      c.relations ? `人物关系：${c.relations}` : ''
    ]
      .filter(Boolean)
      .join('\n')
    bibleRepo.upsert({
      bookId,
      kind: 'character',
      name: c.name,
      content,
      state: c.state || {},
      importance: /主角|女主|男主|反派/.test(c.role || '') ? 5 : 3
    })
  }
  for (const f of b.factions || []) {
    if (!f?.name || taken(f.name)) continue
    bibleRepo.upsert({ bookId, kind: 'faction', name: f.name, content: [f.profile || '', f.motive ? `动机：${f.motive}` : ''].filter(Boolean).join('\n'), importance: 3 })
  }
  for (const l of b.locations || []) {
    if (l?.name && !taken(l.name)) bibleRepo.upsert({ bookId, kind: 'location', name: l.name, content: l.profile || '', importance: 2 })
  }
  for (const it of b.items || []) {
    if (it?.name && !taken(it.name)) bibleRepo.upsert({ bookId, kind: 'item', name: it.name, content: it.profile || '', importance: 3 })
  }
  for (const [i, r] of (b.rules || []).entries()) {
    if (r?.trim()) bibleRepo.upsert({ bookId, kind: 'rule', name: `硬设定 ${i + 1}`, content: r, importance: 5, locked: true })
  }
  const FORESHADOWING_KINDS = ['主线', '人物', '道具', '世界观', '误导']
  for (const f of b.foreshadowing || []) {
    if (f?.name) {
      const kind = FORESHADOWING_KINDS.includes(f.kind || '') ? (f.kind as Foreshadowing['kind']) : ''
      foreshadowRepo.upsert({
        bookId,
        name: f.name,
        note: f.note || '',
        plantedChapterNo: f.plantAt ?? 1,
        resolveByChapterNo: f.resolveBy ?? 60,
        kind
      })
    }
  }
  // 设定库里夹了英文词的，换成中文（见 removeStrayEnglish）。实测人物卡里出现过"互为 witness"
  for (const entry of bibleRepo.list(bookId)) {
    if (!strayEnglishWords(entry.content).length && !strayEnglishWords(entry.name).length) continue
    const content = strayEnglishWords(entry.content).length ? await removeStrayEnglish(entry.content, settings) : entry.content
    const name = strayEnglishWords(entry.name).length ? await removeStrayEnglish(entry.name, settings) : entry.name
    if (content === entry.content && name === entry.name) continue
    bibleRepo.upsert({
      id: entry.id,
      bookId,
      kind: entry.kind,
      name,
      content,
      state: entry.state,
      importance: entry.importance,
      locked: entry.locked,
      lastChapterNo: entry.lastChapterNo
    })
  }
  bookRepo.touch(bookId)
  return bibleRepo.list(bookId).length
}

/* ---------------------------- 分卷大纲 ---------------------------- */

interface RawVolumes {
  volumes?: {
    seq?: number
    stage?: string
    title: string
    goal?: string
    conflict?: string
    antagonist?: string
    climax?: string
    endState?: string
    payoff?: string
    cliffhanger?: string
    expectation?: string
    storyLines?: string
    chapterRange?: string
  }[]
}

export function parseChapterRange(range: string | undefined, fallbackStart: number, fallbackCount: number): { start: number; end: number } {
  const m = (range || '').match(/(\d+)\s*[-~—到]\s*(\d+)/)
  if (m) return { start: Number(m[1]), end: Number(m[2]) }
  return { start: fallbackStart, end: fallbackStart + fallbackCount - 1 }
}

export async function generateVolumeOutline(bookId: string): Promise<number> {
  const book = bookRepo.get(bookId)
  if (!book) throw new Error('书籍不存在')
  if (book.workType === 'short') throw new Error('短故事没有分卷大纲，请使用「故事结构」')
  const settings = loadSettings().model
  const bible = bibleRepo.list(bookId)
  // 主线句、故事线和人物优先进入摘要，保证大纲始终围绕主线
  const prioritised = [
    ...bible.filter((b) => b.name === '主线句'),
    ...bible.filter((b) => b.name === '故事线'),
    ...bible.filter((b) => b.kind === 'character'),
    ...bible.filter((b) => b.name !== '主线句' && b.name !== '故事线' && b.kind !== 'character')
  ]
  const digest = prioritised
    .slice(0, 25)
    .map((b) => `【${b.kind}】${b.name}：${b.content.slice(0, 180)}`)
    .join('\n')
  const data = await chatJsonWithRetry<RawVolumes | NonNullable<RawVolumes['volumes']>>(
    settings,
    [
      { role: 'system', content: P.volumeOutlineSystem() },
      { role: 'user', content: P.volumeOutlinePrompt(book, digest) }
    ],
    { purpose: 'planner'}
  )
  const rawVolumes = Array.isArray(data) ? data : data.volumes || []
  const volumes = rawVolumes.filter((v) => v?.title)
  if (!volumes.length) throw new Error('未解析到分卷大纲')

  // 分卷大纲里夹了英文词的，换成中文（见 removeStrayEnglish）。只处理夹了英文词的字段，其余照原样
  for (const item of volumes as Record<string, unknown>[]) {
    for (const key of ['title', 'goal', 'conflict', 'antagonist', 'climax', 'endState', 'payoff', 'cliffhanger', 'expectation', 'storyLines']) {
      const value = item[key]
      if (typeof value === 'string' && strayEnglishWords(value).length) item[key] = await removeStrayEnglish(value, settings)
    }
  }
  // 大纲里的人物叫法和设定库对不上的，统一成设定库里的名字（见 alignOutlineNames）。
  // 整份大纲合成一段核对一次，不要一个字段核对一次
  await unifyVolumeNames(volumes as Record<string, unknown>[], bible, settings)


  const STAGES = ['起', '承', '转', '合']
  const perVolume = Math.max(20, Math.round(book.targetChapters / volumes.length))
  let cursor = 1
  const nodes = volumes.map((v, idx) => {
    const range = parseChapterRange(v.chapterRange, cursor, perVolume)
    cursor = range.end + 1
    const stage = STAGES.includes(v.stage || '') ? v.stage : ''
    return {
      seq: v.seq ?? idx + 1,
      parentSeq: 0,
      title: v.title,
      goal: [
        stage ? `阶段：${stage}` : '',
        // 模型有时把栏目的名字也写进了内容里（"读者期待：读者到底…""读者期待：读者期待：…"），这里去掉重复的栏目名
        v.goal ? `目标：${stripLabel('目标', v.goal)}` : '',
        v.conflict ? `核心矛盾：${stripLabel('核心矛盾', v.conflict)}` : '',
        v.antagonist ? `主要对手：${stripLabel('主要对手', v.antagonist)}` : '',
        v.climax ? `卷末高潮：${stripLabel('卷末高潮', v.climax)}` : '',
        v.endState ? `卷末状态：${stripLabel('卷末状态', v.endState)}` : '',
        v.payoff ? `本卷爽点：${stripLabel('本卷爽点', v.payoff)}` : '',
        v.cliffhanger ? `结尾危机：${stripLabel('结尾危机', v.cliffhanger)}` : '',
        v.expectation ? `读者期待：${stripLabel('读者期待', v.expectation)}` : '',
        v.storyLines ? `故事线安排：${stripLabel('故事线安排', v.storyLines)}` : '',
        `章节区间：${range.start}-${range.end}`
      ]
        .filter(Boolean)
        .join('\n'),
      beats: [String(range.start), String(range.end)],
      status: 'pending' as const
    }
  })
  outlineRepo.replaceLevel(bookId, 'volume', nodes)
  bookRepo.touch(bookId)
  return nodes.length
}

/** 查找某章所属卷号 */
export function volumeOfChapter(bookId: string, chapterNo: number): { volumeNo: number; node: OutlineNode | null } {
  const volumes = outlineRepo.volumes(bookId)
  for (const v of volumes) {
    const start = Number(v.beats[0] || 0)
    const end = Number(v.beats[1] || 0)
    if (chapterNo >= start && chapterNo <= end) return { volumeNo: v.seq, node: v }
  }
  if (volumes.length) {
    const last = volumes[volumes.length - 1]
    return { volumeNo: last.seq, node: last }
  }
  return { volumeNo: 1, node: null }
}

/* ---------------------------- 短故事结构 ---------------------------- */

interface RawShortStructure {
  logline?: string
  theme?: string
  pov?: string
  setting?: string
  twist?: string
  ending?: string
  beats?: { name?: string; summary?: string }[]
}

/**
 * 为短故事生成 7 拍结构，并准备好唯一的「全文」章节记录。
 * 与长篇小说不同：不拆卷、不生成多章细纲。
 */
export async function generateShortStructure(bookId: string): Promise<OutlineNode | null> {
  const book = bookRepo.get(bookId)
  if (!book) throw new Error('书籍不存在')
  if (book.workType !== 'short') throw new Error('该作品不是短故事')

  const settings = loadSettings().model
  const bible = bibleRepo.list(bookId)
  const digest = bible
    .slice(0, 15)
    .map((b) => `【${b.kind}】${b.name}：${b.content.slice(0, 160)}`)
    .join('\n')
  const c = book.concept
  const conceptText = c
    ? [
        c.hook ? `开篇钩子：${c.hook}` : '',
        c.protagonist ? `主角：${c.protagonist}` : '',
        c.sellingPoints?.length ? `看点：${c.sellingPoints.join('；')}` : '',
        c.openingScene ? `开场：${c.openingScene}` : '',
        c.structure ? `方案结构：${c.structure}` : ''
      ]
        .filter(Boolean)
        .join('\n')
    : ''

  const s = await chatJsonWithRetry<RawShortStructure>(
    settings,
    [
      { role: 'system', content: P.shortStructureSystem() },
      { role: 'user', content: P.shortStructurePrompt(book, digest, conceptText) }
    ],
    { purpose: 'planner'}
  )
  const beats = (s.beats || [])
    .filter((b) => b?.summary)
    .map((b) => `${b.name ? `${b.name}：` : ''}${b.summary}`)
  const goal = [
    s.logline ? `故事线：${s.logline}` : '',
    s.theme ? `主题：${s.theme}` : '',
    s.pov ? `视角：${s.pov}` : '',
    s.setting ? `场景：${s.setting}` : '',
    s.twist ? `中点反转：${s.twist}` : '',
    s.ending ? `结局落点：${s.ending}` : ''
  ]
    .filter(Boolean)
    .join('\n')

  outlineRepo.upsertChapter({
    bookId,
    seq: 1,
    parentSeq: 1,
    title: '全文',
    goal,
    beats,
    status: 'pending'
  })

  const existed = chapterRepo.getByNo(bookId, 1)
  chapterRepo.upsert({
    bookId,
    chapterNo: 1,
    volumeNo: 1,
    title: existed?.title || book.title,
    outline: [goal, ...beats.map((b, i) => `${i + 1}. ${b}`)].filter(Boolean).join('\n'),
    status: existed?.content ? existed.status : 'planned'
  })
  bookRepo.touch(bookId)

  return {
    id: '',
    bookId,
    level: 'chapter',
    seq: 1,
    parentSeq: 1,
    title: '全文',
    goal,
    beats,
    status: 'pending'
  }
}

/* ---------------------------- 章节细纲 ---------------------------- */

interface RawChapterOutlines {
  chapters?: { chapterNo?: number; title: string; goal?: string; beats?: string[]; foreshadowPlant?: string; foreshadowResolve?: string; hook?: string }[]
}

/**
 * 兜底细纲：模型没给出合法 JSON、或空白创建的书还没有大纲时使用。
 * 目的是让写作不因为「缺细纲」直接卡死——先能写，细纲后补。
 */
type RawChapterOutlineItem = NonNullable<RawChapterOutlines['chapters']>[number]
function buildFallbackOutline(book: Book, fromChapter: number, count: number): RawChapterOutlineItem[] {
  const concept = book.concept
  const goal = concept?.hook || book.synopsis || `${book.genre || '故事'}的主线推进`
  const beats = [
    `开场：把主角放进一个具体的麻烦里（${goal.slice(0, 40)}）`,
    '升级：麻烦变大，代价变高，主角必须做选择',
    '转折：出现新信息，主角的判断被推翻',
    '收束：主角做出决定，留下一个钩子'
  ]
  const out: RawChapterOutlineItem[] = []
  for (let i = 0; i < count; i++) {
    out.push({
      chapterNo: fromChapter + i,
      title: `第${fromChapter + i}章`,
      goal: `${goal.slice(0, 60)}（第 ${fromChapter + i} 章推进）`,
      beats,
      foreshadowPlant: '',
      foreshadowResolve: '',
      hook: '留下一个未解决的悬念'
    })
  }
  return out
}

export async function generateChapterOutlines(bookId: string, fromChapter: number, count: number): Promise<OutlineNode[]> {
  const book = bookRepo.get(bookId)
  if (!book) throw new Error('书籍不存在')
  if (book.workType === 'short') {
    await generateShortStructure(bookId)
    return []
  }
  const settings = loadSettings().model
  const { volumeNo, node } = volumeOfChapter(bookId, fromChapter)
  const digest = buildOutlineDigest(book, fromChapter - 1)
  const openFs = foreshadowRepo.open(bookId).map((f) => f.name)

  const data = await chatJsonWithRetry<RawChapterOutlines | NonNullable<RawChapterOutlines['chapters']>>(
    settings,
    [
      { role: 'system', content: P.chapterOutlineSystem() },
      {
        role: 'user',
        content: P.chapterOutlinePrompt({
          book,
          volumeTitle: node?.title || `第${volumeNo}卷`,
          volumeGoal: node?.goal || '',
          fromChapter,
          count,
          contextDigest: digest,
          openForeshadowing: openFs
        })
      }
    ],
    { purpose: 'planner'}
  )
  let list: RawChapterOutlineItem[] = (Array.isArray(data) ? data : data.chapters || []).filter((c) => c?.title) as RawChapterOutlineItem[]
  if (!list.length) {
    console.warn('[forge] 使用兜底细纲', book.title, fromChapter)
    list = buildFallbackOutline(book, fromChapter, count)
  }

  // 这次生成的内容包含前三章时，检查开头的安排抓不抓人（见 ensureStrongOpening）：金手指要早登场，主角要早有一次小胜利
  const openingCount = Math.min(list.length, 4 - fromChapter)
  if (openingCount > 0) {
    const revised = await ensureStrongOpening(book, list.slice(0, openingCount), settings)
    if (revised) list = [...revised, ...list.slice(openingCount)] as RawChapterOutlineItem[]
  }


  // 细纲里夹了英文词的，换成中文；人物叫法和设定库对不上的，统一成设定库里的名字。
  // 几章细纲合成一段，各核对一次（见 removeStrayEnglish、unifyVolumeNames）
  for (const c of list) {
    for (const key of ['title', 'goal', 'hook', 'foreshadowPlant', 'foreshadowResolve'] as const) {
      const value = c[key]
      if (typeof value === 'string' && strayEnglishWords(value).length) c[key] = await removeStrayEnglish(value, settings)
    }
    if (Array.isArray(c.beats)) {
      for (let i = 0; i < c.beats.length; i++) {
        if (typeof c.beats[i] === 'string' && strayEnglishWords(c.beats[i]).length) c.beats[i] = await removeStrayEnglish(c.beats[i], settings)
      }
    }
  }
  await unifyVolumeNames(list as unknown as Record<string, unknown>[], bibleRepo.list(bookId), settings)

  const saved: OutlineNode[] = []
  for (const [idx, raw] of list.entries()) {
    // 序号以请求的起始章为准，避免模型自行从 1 编号导致覆盖旧细纲
    const no = fromChapter + idx
    const c = { ...raw, beats: Array.isArray(raw.beats) ? [...raw.beats] : [] }
    const beats = c.beats
    const goal = [
      c.goal ? `本章目标：${c.goal}` : '',
      c.hook ? `结尾钩子：${c.hook}` : '',
      c.foreshadowPlant ? `埋下伏笔：${c.foreshadowPlant}` : '',
      c.foreshadowResolve ? `回收伏笔：${c.foreshadowResolve}` : ''
    ]
      .filter(Boolean)
      .join('\n')
    outlineRepo.upsertChapter({
      bookId,
      seq: no,
      parentSeq: volumeNo,
      title: c.title,
      goal,
      beats,
      status: 'pending'
    })
    saved.push({ id: '', bookId, level: 'chapter', seq: no, parentSeq: volumeNo, title: c.title, goal, beats, status: 'pending' })
  }
  bookRepo.touch(bookId)
  return saved
}

/* ---------------------------- 章节标题 ---------------------------- */

export function fallbackChapterTitle(chapterNo: number): string {
  return `第${chapterNo}章`
}

export function ensureChapterTitle(bookId: string, chapterNo: number): string {
  const outline = outlineRepo.chapters(bookId).find((c) => c.seq === chapterNo)
  if (outline?.title) return outline.title
  const chapter = chapterRepo.getByNo(bookId, chapterNo)
  if (chapter?.title && chapter.title !== `第${chapterNo}章`) return chapter.title
  return fallbackChapterTitle(chapterNo)
}

export function bookWordCount(bookId: string): number {
  return chapterRepo.totalWords(bookId)
}

export { countWords }
