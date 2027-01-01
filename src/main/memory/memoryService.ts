/**
 * 记忆固化服务：章节完成后把正文转化为可长期复用的结构化记忆。
 * 每一步都可独立失败，不阻断主流程（降级为本地规则）。
 */
import type { BibleEntry, Book, Chapter, ConsistencyIssue, ModelSettings, StyleProfile } from '@shared/types'
import { chat, chatStream, extractJson } from '../llm/client'
import { formatIssues } from '../llm/formatCheck'
import * as P from '../llm/prompts'
import { loadSettings } from '../settings'
import {
  bibleRepo,
  bookRepo,
  chapterRepo,
  contentSignature,
  foreshadowRepo,
  memoryRepo,
  reviewIssueRepo,
  sameIssue,
  volumeSummaryRepo,
  CHAPTERS_PER_VOLUME,
  volumeNoForChapter,
  type ReviewIssueRow
} from '../db/repo'
import { indexChapter } from './retriever'
import { buildChapterContext } from './context'
import { aliasTargetOf, isSameName, loadEntries, plainName, sameFact, tidyBookMemory } from './tidy'

export interface ChapterDigest {
  summary: string
  keyEvents: string[]
  stateUpdates: { kind: string; name: string; content: string; state: Record<string, unknown> }[]
  facts: string[]
  foreshadowPlanted: string[]
  foreshadowResolved: string[]
  nextHook: string
  /** 检索关键词：没有 embedding 模型时靠它提升跨章节召回 */
  searchTerms?: string[]
}

const FALLBACK_KINDS: BibleKindKind[] = ['character', 'item', 'faction', 'location']
type BibleKindKind = 'world' | 'power' | 'character' | 'location' | 'item' | 'faction' | 'rule' | 'timeline'

// 判断是否重复的规则放在 tidy.ts 里，和书库升级时的清理共用同一份
export { sameFact } from './tidy'

/**
 * 把一条新事实和已有的事实比较：已经有说同一件事的，就不再保存。
 * chapterNo 记下这条事实出自哪一章，同一章重新写摘要时按它来替换。
 * 返回 true 表示保存了，false 表示重复没有保存。
 */
export function addFactIfNew(bookId: string, content: string, chapterNo = 0): boolean {
  const text = content.trim()
  if (!text) return false
  const existing = memoryRepo.listFacts(bookId)
  if (existing.some((m) => sameFact(m, text))) return false
  memoryRepo.add(bookId, 'fact', text, 4, chapterNo)
  return true
}

/**
 * 审校备注是按"第N章审校：……"这样的文字存的。从里面认出是第几章，认不出返回 0。
 */
export function reviewNoteChapterNo(content: string): number {
  return Number(/^第\s*(\d+)\s*章/.exec(content)?.[1] || 0)
}

/** 摘要失败时的兜底检索词：从正文里抽出现频次最高的 2~4 字片段 */
function fallbackTerms(content: string): string[] {
  const text = content.replace(/\s+/g, '')
  const freq = new Map<string, number>()
  for (let len = 2; len <= 4; len++) {
    for (let i = 0; i + len <= text.length; i++) {
      const w = text.slice(i, i + len)
      if (!/^[\u4e00-\u9fff]+$/.test(w)) continue
      freq.set(w, (freq.get(w) || 0) + 1)
    }
  }
  return Array.from(freq.entries())
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 14)
    .map(([w]) => w)
}

/** 生成章节摘要（失败时退化为截断正文，保证流程可继续）。
 *  传入 openForeshadowing（本书已有的未回收伏笔）时，模型会沿用已有的名字，不会把同一件事再登记一遍。
 *  传入 bookId 时，还会把设定档案里已有的名字告诉模型：同一个人物或物品要沿用已有的名字。 */
export async function summarizeChapter(
  chapterNo: number,
  title: string,
  content: string,
  openForeshadowing: string[] = [],
  bookId?: string
): Promise<ChapterDigest> {
  const settings = loadSettings().model
  // 把设定档案里已有的名字告诉模型：同一个人物或物品要沿用已有的名字，不要另起一个新名字再登记一条
  const knownNames = bookId
    ? bibleRepo
        .list(bookId)
        .map((b) => b.name)
        .slice(0, 400)
    : []
  // 没有另外指定伏笔清单时，自己取本书未回收的伏笔：已有的伏笔不会被当成新的再登记一遍
  const openNames = openForeshadowing.length || !bookId ? openForeshadowing : foreshadowRepo.open(bookId).map((f) => f.name)
  // 本章里出现的条目现在是什么状态：模型据此判断变没变，并且沿用原来的字段名，
  // 否则它会另造一个字段（原来写"位置"，它写"所在地"），档案里就留下两个互相矛盾的值
  const currentStates = bookId
    ? bibleRepo
        .list(bookId)
        .filter((b) => b.name.trim().length >= 2 && content.includes(b.name.trim()))
        .slice(0, 40)
        .map((b) => ({ name: b.name, state: b.state || {} }))
    : []
  // 模型偶尔会把 JSON 写坏（多了没转义的引号、前面带解释带括号……），解析不了时隔一会儿重试一次，
  // 不要一次解析失败就直接降级成截取正文的摘要（那样这一章的状态/事实/伏笔/检索词都会丢）
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await chat(settings, [
        { role: 'system', content: P.summarySystem() },
        { role: 'user', content: P.summaryUserPrompt(chapterNo, title, content, openNames, knownNames, currentStates) }
      ], { purpose: 'summarizer', temperature: attempt === 0 ? 0.2 : 0.1, json: true })
      const data = extractJson<ChapterDigest>(res.content)
      const summary = String(data.summary || '').trim()
      // 模型偶尔会返回一份几乎空的摘要（实测一章 2168 字，摘要只存下一个逗号，关键事件和检索词都是空的）。
      // 这不算成功：照样存下去，这一章在后面的写作里就"没有记忆"。当作失败，重试一次
      if (!usefulSummary(summary, content)) {
        throw new Error(`模型给出的摘要几乎是空的（${summary.length} 个字）`)
      }
      return {
        summary,
        keyEvents: Array.isArray(data.keyEvents) ? data.keyEvents.slice(0, 10) : [],
        stateUpdates: Array.isArray(data.stateUpdates) ? data.stateUpdates : [],
        facts: Array.isArray(data.facts) ? data.facts : [],
        foreshadowPlanted: Array.isArray(data.foreshadowPlanted) ? data.foreshadowPlanted : [],
        foreshadowResolved: Array.isArray(data.foreshadowResolved) ? data.foreshadowResolved : [],
        nextHook: data.nextHook || '',
        searchTerms: Array.isArray(data.searchTerms) ? data.searchTerms.slice(0, 16).map(String) : []
      }
    } catch (err) {
      console.warn(`[memory] 摘要生成失败（第 ${attempt + 1} 次）${attempt === 0 ? '，重试一次' : '，使用降级方案'}`, err)
    }
  }
  // 两次都失败才降级：降级也要留下可检索的东西，截取更长的正文 + 抽高频词做检索词，
  // 否则这一章在长程检索里等于不存在，后续写作会「忘记」它。
  const plain = content.replace(/\s+/g, '')
  const terms = fallbackTerms(content)
  return {
    summary: plain.slice(0, 500),
    keyEvents: [],
    stateUpdates: [],
    facts: [],
    foreshadowPlanted: [],
    foreshadowResolved: [],
    nextHook: '',
    searchTerms: terms
  }
}

/**
 * 给记忆是空的章节补上记忆，返回补好的章号。
 * 实测：批量写作时有一章的摘要只存下一个逗号（模型那一次几乎什么都没答，旧版本照样存了），
 * 这一章在后面的写作里就等于没有记忆。软件启动时在后台补一次
 */
export async function fillMissingSummaries(
  book: Book,
  opts: { signal?: AbortSignal; isWriting?: (chapterNo: number) => boolean } = {}
): Promise<number[]> {
  const done: number[] = []
  const signal = opts.signal
  const missing = chapterRepo
    .list(book.id, true)
    .filter((c) => c.status !== 'planned' && String(c.content || '').trim() && !usefulSummary(c.summary, c.content))
    .sort((a, b) => a.chapterNo - b.chapterNo)
  for (const chapter of missing) {
    if (signal?.aborted) break
    // 写作中途的半截稿子不补：等这一章写完时自己会写入记忆
    if (opts.isWriting?.(chapter.chapterNo)) continue
    try {
      const digest = await summarizeChapter(chapter.chapterNo, chapter.title, chapter.content, [], book.id)
      // 生成的摘要仍然几乎是空的：不动原来存的东西，下次再试
      if (!usefulSummary(digest.summary, chapter.content)) continue
      await persistDigest(book, chapter.id, chapter.chapterNo, digest)
      done.push(chapter.chapterNo)
    } catch (err) {
      if (signal?.aborted) break
      console.warn(`[memory] 第 ${chapter.chapterNo} 章补写记忆没有完成`, err)
    }
  }
  return done
}

/**
 * 摘要像不像一份能用的摘要。正文有几百字时，摘要至少要有二十来个字；再短的要么是模型没答上来，
 * 要么是只回了一个标点。太短的正文（几百字以下）不设门槛
 */
export function usefulSummary(summary: string, content: string): boolean {
  const text = String(summary || '').replace(/[\s，。、；：,.;:!！?？"'“”‘’]/g, '')
  if (!text) return false
  return String(content || '').replace(/\s/g, '').length < 300 || text.length >= 20
}

/**
 * 写完一章后，记下这一章里出场的设定和人物：它们的"最后出场章号"更新为这一章。
 * 判断方法是看这一章的摘要和关键事件里有没有出现这条档案的名字。
 */
function touchBibleAppearances(bookId: string, chapterNo: number, summary: string, keyEvents: string[]): void {
  if (!summary && !keyEvents.length) return
  const text = `${summary}\n${keyEvents.join('\n')}`
  try {
    for (const entry of bibleRepo.list(bookId)) {
      const name = entry.name.trim()
      // 名字太短的（单字）容易误判，不作为出场依据
      if (name.length < 2) continue
      if (text.includes(name)) bibleRepo.markSeen(entry.id, chapterNo)
    }
  } catch (err) {
    // 记录出场不影响写作，失败了也不打断
    console.warn('[memory] 更新出场章号失败', err)
  }
}

/** 新登记的名字是不是已有条目的另一个叫法。
 * 摘要模型常把同一样东西登记成两个名字，例如「J字头档案」和「J字头档案一百四十份」，
 * 或者「J-217档案」和「J-217」，「J字头档案（整批）」和「J字头档案」。
 * 只在物品和地点里找。人物和势力不合并：人名互相包含的情况很多（「林远」和「林远山」），
 * 门派和它的分舵也不是同一个（「青云门」和「青云门外门」），合并会把两个弄成一个。
 */
export function sameEntryAs(bookId: string, name: string, kind: BibleKindKind): BibleEntry | null {
  if (!['item', 'location'].includes(kind)) return null
  if (plainName(name).length < 3) return null
  const candidates = bibleRepo.list(bookId).filter((b) => b.kind === kind && b.name.trim() !== name.trim())
  // 名字越短的越可能是本来那个名字，优先和它合并
  for (const b of [...candidates].sort((x, y) => plainName(x.name).length - plainName(y.name).length)) {
    if (isSameName(b.name, name)) return b
  }
  return null
}

/**
 * 新登记的人物名字，是不是档案里某个人物的另一个称呼（「陈默大伯」之于「陈广发」）。
 * 规则在 tidy.ts 里，和书库升级时的清理是同一份。
 */
export function aliasEntryAs(bookId: string, name: string, kind: BibleKindKind): BibleEntry | null {
  if (kind !== 'character') return null
  const people = loadEntries(bookId).filter((e) => e.kind === 'character')
  const alias = people.find((e) => e.name.trim() === name.trim())
  if (!alias) return null
  const target = aliasTargetOf(people, alias)
  return target ? (bibleRepo.getByName(bookId, target.name) ?? null) : null
}

/**
 * 把同一个东西的多条设定合成一条，保留最新的内容。
 * 规则在 tidy.ts 里，和书库升级时的清理是同一份。返回合并掉的数量。
 */
export function mergeDuplicateEntries(bookId: string): number {
  return tidyBookMemory(bookId).entries
}

/** 把摘要与事实写回记忆库 */
export async function persistDigest(book: Book, chapterId: string, chapterNo: number, digest: ChapterDigest): Promise<void> {
  const chapter = chapterRepo.get(chapterId)
  const keptStatus =
    chapter?.status === 'published' ? 'published' : chapter?.status === 'reviewed' ? 'reviewed' : 'drafted'
  chapterRepo.update(chapterId, {
    summary: digest.summary,
    keyEvents: digest.keyEvents,
    searchTerms: digest.searchTerms || [],
    status: keptStatus
  })

  // 这一章的事实：同一章重新写摘要（修稿后、去 AI 味后）时，是替换这一章原来记下的事实，
  // 而不是换一种说法再存一遍。否则每章的事实会攒出两三条几乎一样的
  if (digest.facts.length) {
    memoryRepo.removeFactsOfChapter(book.id, chapterNo)
    for (const fact of digest.facts) {
      addFactIfNew(book.id, fact, chapterNo)
    }
  }

  for (const upd of digest.stateUpdates) {
    const kind = (FALLBACK_KINDS.includes(upd.kind as BibleKindKind) ? upd.kind : 'character') as BibleKindKind
    // 同一个东西可能被登记成两个名字（「J字头档案」和「J字头档案一百四十份」）。名字包含关系明显的，
    // 并到已有的条目上，不再新建一条。同一个人被换个称呼登记（「陈默大伯」）也一样
    const updName = upd.name.trim()
    const existing = bibleRepo.getByName(book.id, updName) || sameEntryAs(book.id, updName, kind) || aliasEntryAs(book.id, updName, kind)
    // 核心设定不随章节改写。摘要模型有时会把"主线句""世界观"当成可以更新的条目，
    // 写上一句本章的情节，结果每章写作时看到的"不可违背的设定"就变成了最近发生的一件事
    if (existing && (existing.locked || ['world', 'rule', 'power'].includes(existing.kind))) continue
    // 模型有时只更新描述、不带状态。这时要保留原来的状态，不能把它清空
    const hasNewState = !!upd.state && Object.keys(upd.state).length > 0
    bibleRepo.upsert({
      bookId: book.id,
      kind: existing?.kind || kind,
      // 并入已有条目时用已有的名字，否则还是会存出一条新条目
      name: existing?.name || updName,
      // 介绍（身份、性格、欲望、说话习惯这些固定的东西）只在第一次登记时写。
      // 摘要模型每次都会写一句"这个人物在本章做了什么"，用它覆盖原来的介绍，
      // 几章之后人物档案里就只剩最近一场戏，固定设定全丢了
      content: existing?.content || upd.content || '',
      // 新旧状态合并：这次没提到的状态保留原值。
      // 已经失去的东西（交出去的物品、离开的组织）由摘要步骤明确写成"无"或"已失去"，合并时覆盖旧值
      state: hasNewState ? upd.state : undefined,
      importance: existing?.importance ?? 3,
      lastChapterNo: chapterNo
    })
  }

  // 记下每个设定或人物最后一次出场的章号。
  // 写到几千章时，一条设定可能很久没有变化，"更新于第几章"会停在很多章以前；
  // 另外记下"最近一次出现在第几章"，写作时就知道这条信息现在还有效
  touchBibleAppearances(book.id, chapterNo, digest.summary, digest.keyEvents)
  mergeDuplicateEntries(book.id)

  for (const name of digest.foreshadowPlanted) {
    if (name.trim()) {
      // upsert 按名字去重：同名伏笔只保留一条
      foreshadowRepo.upsert({
        bookId: book.id,
        name: name.trim(),
        note: `第${chapterNo}章埋下`,
        plantedChapterNo: chapterNo,
        resolveByChapterNo: chapterNo + 60
      })
    }
  }
  for (const name of digest.foreshadowResolved) {
    if (name.trim()) foreshadowRepo.resolve(book.id, name.trim())
  }

  // 索引文本里带上检索词：没有 embedding 模型时，这是跨章节召回的关键
  const terms = (digest.searchTerms || []).filter((x) => x && x.trim()).slice(0, 16)
  const indexText = digest.summary
    ? [
        `第${chapterNo}章 ${chapter?.title || ''}：${digest.summary}`,
        terms.length ? `检索词：${terms.join(' ')}` : ''
      ]
        .filter(Boolean)
        .join(' ')
    : ''
  await indexChapter(book.id, chapterId, chapterNo, indexText)

  // 每 6 章滚动更新本卷摘要（10 章太稀，中途停更会导致卷摘要长期为空）。
  // 按"这一卷写到第几章"来算，而不是按全书章号：每 100 章换一卷，这样每一卷都会及时有自己的摘要
  const volumeNo = chapter?.volumeNo || volumeNoForChapter(chapterNo)
  const chapterInVolume = chapterNo - (volumeNo - 1) * CHAPTERS_PER_VOLUME
  if (chapterInVolume === 1 || chapterInVolume % 6 === 0) {
    try {
      await refreshVolumeSummary(book.id, volumeNo)
    } catch (err) {
      console.warn('[memory] 卷摘要更新失败，跳过', err)
    }
  }
}

/** 卷级摘要滚动合并 */
export async function refreshVolumeSummary(bookId: string, volumeNo: number): Promise<string> {
  const all = chapterRepo.list(bookId).filter((c) => c.volumeNo === volumeNo && c.summary.trim())
  if (!all.length) return ''
  const settings = loadSettings().model
  // 只喂最近 40 章，并附上已有卷摘要做增量合并：卷写到几百章时不会把上下文撑爆
  const recent = all.slice(-40)
  const previous = volumeSummaryRepo.list(bookId).find((v) => v.volumeNo === volumeNo)?.content || ''
  const materials = [
    previous ? `【已有卷摘要（请在此基础上补充新内容，不要重写）】\n${previous}` : '',
    `【本卷最近 ${recent.length} 章】`,
    recent.map((c) => `第${c.chapterNo}章 ${c.title}：${c.summary}`).join('\n')
  ]
    .filter(Boolean)
    .join('\n\n')
  try {
    const res = await chat(settings, [
      { role: 'system', content: P.volumeSummarySystem() },
      { role: 'user', content: `第${volumeNo}卷章节摘要：\n${materials}` }
    ], { purpose: 'summarizer', temperature: 0.3})
    const summary = res.content.trim()
    volumeSummaryRepo.put(bookId, volumeNo, summary)
    return summary
  } catch (err) {
    console.warn('[memory] 卷摘要生成失败', err)
    return ''
  }
}

/**
 * 审校：返回确定存在的问题。
 * 自动写作流程不应因审校环节失败而丢掉后续章节：onError 记录警告后按"未发现问题"继续；
 * 用户在编辑器手动发起审校时不传 onError，失败会如实抛出。
 *
 * 传入 bookId 时，这一章的审校结果会记进档案（review_issues）：
 * - 上一次留下、还没解决的问题会交给模型再看一遍，仍然存在的要再次列出
 * - 正文没改过的，旧问题一律保留（正文没动，问题不会自己消失）
 * - 返回的问题 = 这次发现的 + 保留下来的旧问题
 */
export async function checkConsistency(
  content: string,
  facts: string,
  workType: Book['workType'],
  chapterNo: number,
  onError?: (message: string) => void,
  signal?: AbortSignal,
  bookId?: string,
  onFiled?: (filed: { unfixable: string[] }) => void,
  /** 修改之后的复核（changedParagraphs 的结果）：只看旧问题改好没有、改过的地方有没有改出新毛病 */
  recheck = ''
): Promise<ConsistencyIssue[]> {
  const settings = loadSettings().model
  const previous = bookId ? reviewIssueRepo.open(bookId, chapterNo) : []
  // 审校时对照这个题材的写法来查。短故事不按题材分
  const genre = bookId && workType !== 'short' ? bookRepo.get(bookId)?.genre || '' : ''
  // 本章的任务和节拍也交给审校：安排的每件事都要在正文里真的发生
  const outline = bookId ? chapterRepo.getByNo(bookId, chapterNo)?.outline || '' : ''
  type Reply = ConsistencyIssue & { sameAs?: number }
  try {
    /** 向模型发一遍审校，把回复整理成合格的条目。个别条目不合格的跳过 */
    const run = async (system: string, user: string): Promise<{ items: Reply[]; failed: boolean }> => {
      try {
        // 不给模型规定输出额度：回复里每条问题都带着描述、依据和建议，问题一多就很长，
        // 会先思考的模型还要先想很久。模型支持输出多少就是多少
        const res = await chat(settings, [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ], { purpose: 'judge', temperature: 0.1, json: true, signal })
        const data = extractJson<{ issues?: unknown }>(res.content)
        if (!Array.isArray(data?.issues)) return { items: [], failed: true }
        const items: Reply[] = []
        let skipped = 0
        for (const entry of data.issues) {
          const it = entry as Reply | null
          if (it && typeof it.description === 'string' && it.description.trim() && ['low', 'medium', 'high'].includes(it.severity)) items.push(it)
          else skipped++
        }
        if (skipped) console.warn(`[review] 第 ${chapterNo} 章审校回复里有 ${skipped} 条格式不合格，已跳过`, JSON.stringify(data.issues).slice(0, 600))
        return { items, failed: data.issues.length > 0 && items.length === 0 }
      } catch (err) {
        if (signal?.aborted) throw err
        return { items: [], failed: true }
      }
    }
    // 连审两遍。模型一遍总会漏掉一两个问题，每次漏的还不一样；第二遍会带着第一遍找到的问题
    // 再看一遍正文，漏掉的这时多半能补上。两遍的结果合并，同一条不会被记两次。
    // 第二遍失败不影响第一遍的结果
    // 旧问题里，正文在它被发现之后改过的：要说它还在，必须引用现在正文里的原句
    const currentSig = contentSignature(content)
    const staleNos = previous.map((row, index) => (row.contentSig !== currentSig ? index + 1 : 0)).filter(Boolean)
    const first = await run(
      P.reviewSystem(workType, chapterNo, genre),
      P.reviewUserPrompt(
        content,
        facts,
        previous.map((row, index) => ({ no: index + 1, description: row.description })),
        outline,
        { changed: staleNos, recheck }
      )
    )
    if (first.failed) throw new Error('模型未返回有效的问题清单')
    let valid = first.items
    // 合并后的每一条问题，对应上一次审校留下的哪一条旧问题（新发现的问题没有对应）
    const rowOf = new Map<string, ReviewIssueRow | undefined>()
    if (bookId) {
      // 第一遍找到的每一条，可能是上一次留下、这次确认还在的旧问题。
      // 第二遍拿到的是第一遍的清单，它给的编号指的是这个清单，所以要记住每一条对应哪条旧问题
      const firstRow: (ReviewIssueRow | undefined)[] = first.items.map((item) => previous[Number(item.sameAs) - 1])
      for (const [index, item] of first.items.entries()) rowOf.set(item.description.trim(), firstRow[index])
      // 修改之后的复核只审一遍：它只确认旧问题和改过的地方，不需要再带着第一遍的结论读第二遍
      const again = recheck ? { items: [] as Reply[], failed: true } : await run(
        P.reviewSystem(workType, chapterNo, genre),
        P.reviewUserPrompt(
          content,
          facts,
          first.items
            .map((item) => item.description.trim())
            .filter(Boolean)
            .map((description, index) => ({ no: index + 1, description })),
          outline,
          { firstPass: true }
        )
      )
      if (!again.failed) {
        // 两遍找到的合在一起，同一个问题只留一条，并留更严重的那一次（严重程度决定要不要自动修）。
        // 第二遍的编号换成对应的上一次清单编号。
        // 同一个问题常常被报几次：两遍各报一次，或者同一遍里就报了两三次，说法略有不同。
        // 判断是不是同一个问题，先看模型的指认（sameAs），再看描述是不是几乎一样
        const rank = { low: 0, medium: 1, high: 2 }
        const kept: Reply[] = []
        const keptRow: (ReviewIssueRow | undefined)[] = []
        /** 在已有的条目里找同一个问题：返回它的位置，没有返回 -1 */
        const sameAt = (item: Reply, fromFirst: boolean): number => {
          // 第二遍的编号指的是第一遍的清单
          if (!fromFirst && item.sameAs) {
            const at = keptRow.indexOf(firstRow[Number(item.sameAs) - 1])
            if (at >= 0 && keptRow[at] !== undefined) return at
          }
          return kept.findIndex((k) => sameIssue(k.description.trim(), item.description.trim()))
        }
        const add = (item: Reply, row: ReviewIssueRow | undefined, fromFirst: boolean) => {
          const text = item.description.trim()
          if (!text) return
          const at = sameAt(item, fromFirst)
          if (at >= 0) {
            const seen = kept[at]
            // 保留带依据的那一条：依据里引用了原文，自动修稿和核实都用得上
            if (rank[item.severity] > rank[seen.severity] || (!seen.evidence && item.evidence)) {
              kept[at] = item
              keptRow[at] = row
            }
            return
          }
          kept.push(item)
          keptRow.push(row)
        }
        for (const [index, item] of first.items.entries()) add(item, firstRow[index], true)
        for (const item of again.items) add(item, firstRow[Number(item.sameAs) - 1], false)
        for (const [index, item] of kept.entries()) rowOf.set(item.description.trim(), keptRow[index])
        valid = kept
      }
    }
    const found = trustedIssues(valid, content)
    // 软件自己再查一遍排版和文风上能确定的问题（番茄官方《告别"文风呆板"和"错误排版"》的自查项）：
    // 模型审校有时会漏掉标点、分段这类小毛病。模型这次的清单里已经报过同类的就不重复列
    for (const fmt of formatIssues(content)) {
      const similar = new RegExp(fmt.match)
      if (found.some((i) => similar.test(`${i.description} ${i.evidence || ''} ${i.suggestion || ''}`))) continue
      found.push({ type: fmt.type, severity: fmt.severity, description: fmt.description, evidence: fmt.evidence, suggestion: fmt.suggestion })
    }
    if (!bookId) return found
    const sig = contentSignature(content)
    // 正文改过的旧问题里，审校这次说还在、却没有引用现在正文原句的，单独再核实一遍
    const changedBefore = found.filter((issue) => {
      const row = rowOf.get(issue.description.trim())
      return !!row && row.contentSig !== sig
    })
    const confirmed = await confirmStale(settings, signal, facts, content, changedBefore)
    // 核实结果是"已经不在了"的，从这次清单里去掉
    for (const issue of confirmed.gone) found.splice(found.indexOf(issue), 1)
    // 这次清单里的每一条，对应上一次审校留下的哪一条旧问题
    const previousOf = new Map<string, ReviewIssueRow>()
    for (const issue of found) {
      const row = rowOf.get(issue.description.trim())
      if (row) previousOf.set(issue.description.trim(), row)
    }
    // 上次的哪些问题被这次的某一条对上了
    const open = reviewIssueRepo.keep(bookId, chapterNo, sig, found, previous, previousOf)
    // 这次确认还在的旧问题里，正文在两次审校之间改过的：说明上次针对它改过稿却没改好，
    // 再自动改一次多半还是改不好，还会把正文越改越乱。把它们的描述告诉调用方，由调用方决定不再自动修
    const matched = new Set(previousOf.values())
    // 上次就挂着的问题里，这次审校仍然列出、而且正文在两次审校之间改过的：说明上次针对它改过稿却没改好，
    // 再自动改一次多半还是改不好，还会把正文越改越乱。把它们的描述告诉调用方，由调用方决定要不要再自动修。
    // 按档案本身来判断，不依赖审校指认"这条对应上次哪一条"：它没有指认或者指认错了，结论也不变
    const previousIds = new Set(previous.map((row) => row.id))
    const unfixable = open.filter((row) => previousIds.has(row.id) && row.contentSig !== sig).map((row) => row.description)
    onFiled?.({ unfixable })
    // 返回给调用方的问题：这次清单里的（新旧都在里面），再加上正文没改过时保留下来的旧问题。
    // "这次报过没有"按同一个问题的比法判断：清单里的说法和存档里的说法常常只差一个标点
    const reportedNow = found.map((i) => i.description.trim())
    const keptOld = open.filter((row) => !matched.has(row) && !reportedNow.some((d) => sameIssue(d, row.description)))
    return [
      ...found,
      ...keptOld.map((row) => ({ type: row.type, severity: row.severity, description: row.description, evidence: '', suggestion: '' }) as ConsistencyIssue)
    ]
  } catch (err) {
    const message = `第 ${chapterNo} 章审校未完成，请在编辑器重试。${(err as Error).message}`
    if (!onError) throw new Error(message)
    onError(message)
    return []
  }
}

/**
 * 核实"正文改过的地方，旧问题是否还在"。
 *
 * 审校看到以前的问题清单时，容易顺着描述里的说法（"原样保留""仍在"）把已经改好的地方再报一遍。
 * 所以对正文改过的旧问题多一道核实：
 * - 审校的依据里引用了现在正文里的原句（一字不差）：问题确实还在，直接采用
 * - 没有引用，或者引的话在正文里找不到：把这些问题单独交给模型，只问"现在还在不在"。
 *   它明确说"已经不在了"，才当作改好；说还在、没有明确结论、或者回复看不懂，都照旧保留
 *   （宁可多留一个疑似的问题给人看，也不能把真问题悄悄关掉）
 * 核实这一步失败（请求出错）时不改变原有判断
 */
export async function confirmStale(
  settings: ModelSettings,
  signal: AbortSignal | undefined,
  facts: string,
  content: string,
  issues: ConsistencyIssue[]
): Promise<{ gone: ConsistencyIssue[] }> {
  const body = content.replace(/\s+/g, '')
  /** 依据里引用的每句话都在现在的正文里 */
  const quotedNow = (issue: ConsistencyIssue): boolean => {
    const flat = (s: string): string => s.replace(/\s+/g, '')
    const quoted = [...String(issue.evidence || '').matchAll(/[“"「『]([^”"」』\n]{2,80})[”"」』]/g)].map((m) => m[1])
    return quoted.length > 0 && quoted.every((q) => body.includes(flat(q)))
  }
  const unsure = issues.filter((issue) => !quotedNow(issue))
  if (!unsure.length) return { gone: [] }
  try {
    const res = await chat(
      settings,
      [
        { role: 'system', content: P.reviewStaleSystem() },
        { role: 'user', content: P.reviewStalePrompt(unsure.map((issue, index) => ({ no: index + 1, description: issue.description, evidence: issue.evidence, suggestion: issue.suggestion })), facts, content) }
      ],
      { purpose: 'judge', temperature: 0.1,  json: true, signal }
    )
    const data = extractJson<{ checks?: unknown }>(res.content)
    if (!Array.isArray(data?.checks)) return { gone: [] }
    const gone: ConsistencyIssue[] = []
    for (const check of data.checks) {
      const it = check as { no?: number; stillThere?: unknown; evidence?: string } | null
      if (!it || typeof it.no !== 'number') continue
      const issue = unsure[it.no - 1]
      // 没有对应的问题，或者模型没给出明确结论
      if (!issue || typeof it.stillThere !== 'boolean') continue
      // 只有明确说"已经不在了"才关掉。说还在的照旧保留，不管它有没有抄出原句
      if (it.stillThere) continue
      gone.push(issue)
    }
    return { gone }
  } catch (err) {
    if (signal?.aborted) throw err
    return { gone: [] }
  }
}

/**
 * 去掉审校"看错了"的结论。
 *
 * 模型有时会说正文写了某句话，其实正文里根本没有（有一次它说"正文称系统提示是四个字"，
 * 而正文写的是"五个字"）。这种结论如果交给自动修稿，会把原本对的地方改错。
 *
 * 做法：把结论和依据里用引号引起来的话当作"模型声称的原文"，逐句在正文里找。
 * 只要有一句在正文里完全找不到，这条结论就是看错了，不采用。
 * 结论里没有引用原文的，软件无法核对，照常保留。
 */
export function trustedIssues(issues: ConsistencyIssue[], content: string): ConsistencyIssue[] {
  const body = content.replace(/\s+/g, '')
  const flat = (s: string): string => s.replace(/\s+/g, '')
  return issues.filter((issue) => {
    // 引号里的话。模型偶尔会漏掉后半边引号，所以也接受单独的前引号开头、到句末为止的写法
    const quoted = [
      ...[...String(issue.evidence || '').matchAll(/[“"「『]([^”"」』\n]{2,80})[”"」』]/g)].map((m) => m[1]),
      ...[...String(issue.description || '').matchAll(/[“"「『]([^”"」』\n]{2,80})[”"」』]/g)].map((m) => m[1])
    ]
    if (!quoted.length) return true
    // 结论里引用的每一句都应该能在正文里找到。有一句完全找不到，说明模型把原文记错了，这条结论不可信
    return quoted.every((q) => {
      if (body.includes(flat(q))) return true
      // 引文可能是模型转述的（多一个字少一个字）。取其中最长的一段连续文字再找一次，仍然找不到才算看错
      const text = flat(q)
      const piece = Math.min(12, Math.max(5, Math.floor(text.length * 0.6)))
      for (let i = 0; i + piece <= text.length; i++) if (body.includes(text.slice(i, i + piece))) return true
      return false
    })
  })
}

/** 按级别筛选需要修稿的问题（默认 medium = 中等及以上；传 low 表示全部问题，包括低等级的小毛病） */
export function issuesToFix(issues: ConsistencyIssue[], level: 'high' | 'medium' | 'low' = 'medium'): ConsistencyIssue[] {
  const rank = { low: 0, medium: 1, high: 2 }
  const min = rank[level]
  return issues.filter((i) => rank[i.severity] >= min)
}

/** 修稿时模型给出的一处修改：把正文中的一段原文换成别的文字 */
interface TextEdit {
  original: string
  replacement: string
  /** 这一处原文是不是人物的推测或还不确定的判断（修稿模型自己标的） */
  guess?: boolean
}

/**
 * 一段话里表示"不确定"的说法有多少处。
 * 比如"也许""大概""像是""只能说""他怀疑""是不是"：有这些词，说明这句是人物的推测，不是确定的事实。
 * 句末的"吗""吧"没有算进去：它们在疑问句和语气词里太常见，容易把普通对话当成推测
 */
export function hedgeCount(text: string): number {
  const words = [
    '也许',
    '或许',
    '大概',
    '可能',
    '说不定',
    '像是',
    '好像',
    '仿佛',
    '似乎',
    '应该是',
    '可能是',
    '恐怕',
    '兴许',
    '没准',
    '不确定',
    '只能说明',
    '只能说',
    '只能算',
    '只能猜',
    '猜测',
    '推测',
    '怀疑',
    '是不是',
    '还是说',
    '难道',
    '应该是',
    '应该',
    '估计',
    '八成',
    '多半'
  ]
  return words.reduce((count, word) => count + text.split(word).length - 1, 0)
}

/**
 * 一处修改有没有把人物的推断改成肯定的结论。
 *
 * 原文里带着"也许""像是""他怀疑"这类说法，说明这是人物在推测；改后的文字里这些说法一个都不剩，
 * 就等于替作者把"他猜的"写成了"就是这样"。这种修改不要。
 * 有些推断从字上看不出来（"签名之前，那个人练过"没有一个"也许"，却是主角的推断），
 * 所以还要看修稿模型自己标的 guess：它说这一处原文是推断，改后的文字也得看得出是推断
 */
export function turnsGuessIntoFact(original: string, replacement: string, guess = false): boolean {
  if (!guess) return hedgeCount(original) > 0 && hedgeCount(replacement) === 0
  return hedgeCount(replacement) === 0
}

/**
 * 把模型给出的修改逐处应用到正文上。
 *
 * 修稿不整章重写：模型重写整章时，常常借机加新情节、删掉不方便改的段落。
 * 这里只接受"原文 -> 改成"的精确替换，每一处都要在正文里原样找到才会被采用，
 * 所以改动范围完全可控，正文其余部分一个字都不会变。
 * 返回修改后的正文和实际采用的修改数；一处都对不上时返回 null。
 */
export function applyEdits(content: string, edits: TextEdit[]): { text: string; applied: number } | null {
  let text = content
  let applied = 0
  // 修改应当只动和问题有关的地方，整章的篇幅不应该有大的变化。
  // 以前限制"每一处最多比原文多十几个字"，结果需要补一句解释、重写一句病句的修改都被挡在门外，
  // 审校查出来的问题改不掉。现在每一处最多可以比原文多 40 个字：
  // 够补一句理由（"他往坡下望了一眼，才开口"）、把一句病句重写通顺；
  // 要写出一场新戏，40 个字是不够的
  const room = (): number => 40
  const flat = (s: string): number => s.replace(/\s/g, '').length
  const before = flat(content)
  for (const edit of edits) {
    const original = String(edit?.original ?? '').trim()
    const replacement = String(edit?.replacement ?? '')
    // 太短的原文容易在正文里重复出现，替换错地方，所以不采用
    if (original.length < 4 || original === replacement) continue
    // 原文必须在正文里恰好出现一次，才能确定改的是哪里
    const first = text.indexOf(original)
    if (first === -1 || text.indexOf(original, first + 1) !== -1) continue
    // 改后的文字比原文长出一大截，多半是借修稿之名加新情节
    if (replacement.length > original.length + room()) continue
    // 把人物的推断改成肯定的结论的修改，不采用（见 turnsGuessIntoFact）
    if (turnsGuessIntoFact(original, replacement, edit.guess === true)) continue
    text = text.slice(0, first) + replacement + text.slice(first + original.length)
    applied++
  }
  if (!applied) return null
  // 整章最多变长 5%（很短的章节按 60 个字算）：单处都合理，加起来却让整章明显变长的，也不要
  const after = flat(text)
  if (before > 0 && after > before + Math.max(60, Math.round(before * 0.05))) return null
  return { text, applied }
}

/** 细纲对照核心设定的结果：改过的细纲（没有冲突时和原来一样），以及每一处改动的说明 */
export interface OutlineCheck {
  goal: string
  beats: string[]
  notes: string[]
}

/**
 * 写之前先对照核心设定检查这一章的细纲。
 *
 * 实测：细纲里安排了和硬设定冲突的情节（设定写明"遗言昼夜循环是逾期七天未完成的惩罚"，
 * 细纲却安排主角刚接下执念，当晚就整夜听见遗言循环）。照细纲写出来的正文一定会被审校指出冲突，
 * 而修稿只能在正文里改几个字，改不动安排在细纲里的情节，这个严重的问题就一直挂着。
 * 所以动笔之前先看细纲：和设定冲突的那一条当场改成不冲突的写法，其余不动。
 * 这一步出错时不影响写作，照原来的细纲写
 */
export async function checkOutlineAgainstRules(
  book: Book,
  chapterNo: number,
  goal: string,
  beats: string[],
  signal?: AbortSignal
): Promise<OutlineCheck> {
  const same = { goal, beats: [...beats], notes: [] as string[] }
  const outline = [goal, ...beats.map((b, i) => `${i + 1}. ${b}`)].filter((s) => s && s.trim()).join('\n')
  if (!outline) return same
  // 和写作、审校看到的是同一批设定：硬设定、能力体系、世界观
  const hard = bibleRepo
    .list(book.id)
    .filter((b) => b.locked || b.kind === 'rule' || b.kind === 'power' || b.kind === 'world')
  if (!hard.length) return same
  const rules = hard.map((b) => `【${b.name}】${b.content}`).join('\n')
  try {
    const res = await chat(
      loadSettings().model,
      [
        { role: 'system', content: P.outlineCheckSystem() },
        { role: 'user', content: P.outlineCheckUserPrompt(rules.length > 6000 ? rules.slice(0, 6000) : rules, chapterNo, outline) }
      ],
      { purpose: 'judge', temperature: 0.1, json: true, signal }
    )
    const data = extractJson<{ conflicts?: unknown }>(res.content)
    if (!Array.isArray(data?.conflicts)) return same
    const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
    // 细纲的每一条前面带着序号，模型照抄时可能带上，也可能不带：比较前先去掉
    const dropNo = (s: string): string => s.replace(/^\d+[.、．]\s*/, '')
    for (const entry of data.conflicts.slice(0, 5)) {
      const c = (entry || {}) as { beat?: unknown; why?: unknown; replacement?: unknown }
      const beat = dropNo(text(c.beat))
      const replacement = dropNo(text(c.replacement))
      // 改写后不能太短（等于把这一步情节删了），也不能太长（借机加戏）
      if (!beat || !replacement || replacement.length < beat.length * 0.3 || replacement.length > beat.length * 3 + 60) continue
      // 换成函数写法：改写后的文字里就算有 $ 这样的字符，也会原样放进去
      const swap = (source: string): string => source.replace(beat, () => replacement)
      // 冲突的那一条可能在"本章目标"里，也可能在某一条节拍里；两处都找不到原文就不改
      if (same.goal.includes(beat)) {
        same.goal = swap(same.goal)
        same.notes.push(`本章目标里有一处和设定冲突（${text(c.why)}），已改写`)
        continue
      }
      const at = same.beats.findIndex((b) => b.includes(beat))
      if (at < 0) continue
      same.beats[at] = swap(same.beats[at])
      same.notes.push(`第 ${at + 1} 条节拍和设定冲突（${text(c.why)}），已改写`)
    }
  } catch (err) {
    if (signal?.aborted) throw err
    console.warn('[outline] 细纲对照设定没有完成，按原来的细纲写', err)
  }
  return same
}

/**
 * 根据问题清单修稿：返回修改后的正文。
 * 模型只给出要改的几处，由软件精确替换；一处都改不了时返回空字符串，表示没有修改。
 */
export async function fixChapter(content: string, issues: ConsistencyIssue[], hint = ''): Promise<string> {
  if (!issues.length) return ''
  const settings = loadSettings().model
  let lastError: unknown = null
  // 最多试两次：模型第一遍可能漏掉某个问题、抄的原文对不上正文、或者 JSON 写坏。
  // 没改出东西就再问一次：第二次告诉它上一次的修改没法用，温度略高一点换一种说法，
  // 像"人物动机没交代"这类问题要求它就在相关句子后面补一句心理活动或理由
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const userPrompt =
        P.fixPatchUserPrompt(content, issues) +
        (hint ? `\n\n${hint}` : '') +
        (attempt === 0
          ? ''
          : '\n\n注意：上一次给出的修改没法采用（原文对不上正文、没有给出修改，或判断成不能小改）。请重新仔细看正文，必须给出「原文→改成」的修改；原文要一字不差地从正文里原样抄出、在正文里只出现一次。如果问题需要补一句人物的心理活动或理由（比如动机没交代），就把它写在相关动作或对白后面的同一段里，一句话即可。')
      const res = await chat(settings, [
        { role: 'system', content: P.fixPatchSystem() },
        { role: 'user', content: userPrompt }
      ], {
        purpose: 'judge',
        temperature: attempt === 0 ? 0.2 : 0.35,
        // 只输出修改清单，篇幅很短
        json: true
      })
      const data = extractJson<{ edits?: TextEdit[] }>(res.content)
      const result = applyEdits(content, Array.isArray(data?.edits) ? data.edits : [])
      if (result && result.text !== content) return result.text
      lastError = null
    } catch (err) {
      lastError = err
      // 请求本身失败时 chat 已经重试过了，没必要在这里再试；只有回复解析不出 JSON 才换一次重来
      const parseError = err instanceof Error && /JSON/.test(err.message)
      if (!parseError) break
    }
  }
  if (lastError) throw lastError
  return ''
}

/**
 * 精确替换改不动时的第二种改法：只重写和问题有关的那几段，其余段落一字不动。
 * 像"人物动机没交代"这类问题，要把一整段重新组织（补一句心理、调一下顺序），只靠"原文→改成"的精确替换常常改不出来。
 * 模型给出"第几段 → 改写后的整段"；每段改写后不少于原长度的一半、不多出 120 字以上，整章篇幅变化不超过 ±10%，否则不采用。
 * 改不了（模型没给出能用的段落、或请求出错）时返回空字符串
 */
export async function fixByParagraphs(content: string, issues: ConsistencyIssue[]): Promise<string> {
  if (!issues.length || !content.trim()) return ''
  const settings = loadSettings().model
  // 段落按空行分开；一段内部的单个换行保留
  const paragraphs = content.split(/\n\s*\n/)
  const numbered = paragraphs.map((p, i) => `【第 ${i + 1} 段】${p}`).join('\n\n')
  try {
    const res = await chat(settings, [
      { role: 'system', content: P.fixParagraphSystem() },
      { role: 'user', content: P.fixParagraphUserPrompt(numbered, issues) }
    ], { purpose: 'judge', temperature: 0.3, json: true })
    const data = extractJson<{ paragraphs?: { no?: number; paragraph?: string; replacement?: string }[] }>(res.content)
    const list = Array.isArray(data?.paragraphs) ? data.paragraphs : []
    const out = [...paragraphs]
    const used = new Set<number>()
    let changed = 0
    for (const item of list) {
      // 一段改写只能是一段：模型在改写里另起段落的话，并成一段，免得段落越改越多
      const replacement = String(item?.replacement ?? '').replace(/\n\s*\n+/g, '\n').trim()
      if (!replacement) continue
      let index = -1
      const no = Number(item?.no)
      if (Number.isInteger(no) && no >= 1 && no <= paragraphs.length) index = no - 1
      else if (item?.paragraph) {
        const key = String(item.paragraph).trim()
        const hits = paragraphs.map((p, i) => (p.trim() === key ? i : -1)).filter((i) => i >= 0)
        if (hits.length === 1) index = hits[0]
      }
      if (index < 0 || used.has(index)) continue
      // 每段改写后：不能缩到原来的一半以下（会把这一段的内容改丢），也不能比原来长出 120 字以上
      // （补一句心理、一句理由够用了；长出一大段多半是借机加戏）。很短的段落要补一句话时常常会超过原长两倍，所以不按倍数算
      const originalLen = paragraphs[index].replace(/\s/g, '').length
      const newLen = replacement.replace(/\s/g, '').length
      if (originalLen > 0 && (newLen < originalLen * 0.5 || newLen > originalLen + 120)) continue
      out[index] = replacement
      used.add(index)
      changed++
    }
    if (!changed) return ''
    const result = out.join('\n\n')
    const before = content.replace(/\s/g, '').length
    const after = result.replace(/\s/g, '').length
    // 整章篇幅变化不超过 10%（另留 60 字的余量，很短的章节补一句话也会超过一成）
    if (before === 0 || after < before * 0.9 || after > before * 1.1 + 60) return ''
    return result
  } catch (err) {
    console.warn('[review] 段落重写修稿未完成', err)
    return ''
  }
}

/** 补写结尾的结果 */
export interface ContinuedEnding {
  /** 接在正文后面的那部分 */
  added: string
  /** 没有补上时说明原因 */
  error?: string
}

/** 检查一章结尾的结果 */
export interface EndingCheck {
  /** 结尾写完了 */
  finished: boolean
  /** 没写完时说明停在哪里、还差什么 */
  reason: string
}

/**
 * 检查一章的结尾写完了没有：把这一章安排好的结尾和正文最后几段交给模型，只问这一件事。
 * 整章审校时这一项常常被漏掉，单独问要可靠得多。
 * 这一步自己出错（请求失败、回复看不懂）时，按"写完了"处理，不影响后面的工序
 */
export async function checkEnding(book: Book, chapter: Chapter, content: string, signal?: AbortSignal): Promise<EndingCheck> {
  const settings = loadSettings().model
  const paragraphs = content.split(/\n\s*\n/).filter((p) => p.trim())
  // 正文最后几段：按段取，不会把一句话从中间截断
  const tail = paragraphs.slice(-6).join('\n\n')
  try {
    const res = await chat(
      settings,
      [
        { role: 'system', content: P.endingCheckSystem() },
        { role: 'user', content: P.endingCheckUserPrompt(P.endingHookOf(chapter.outline), tail) }
      ],
      { purpose: 'judge', temperature: 0.1,  json: true, signal, retries: 2 }
    )
    const data = extractJson<{ finished?: unknown; reason?: unknown }>(res.content)
    if (typeof data?.finished !== 'boolean') return { finished: true, reason: '' }
    return { finished: data.finished, reason: String(data.reason || '') }
  } catch (err) {
    if (signal?.aborted) throw err
    return { finished: true, reason: '' }
  }
}

/**
 * 确认一章的结尾是写完的；没写完就接着写完。
 *
 * 写完一章后调用。分两步：
 * 1. 检查结尾。整章审校时"这一章没有写完"常常被漏掉，所以这里单独问一遍
 * 2. 没写完：从正文现在的末尾接着往下写（见 continueEnding），接上的部分要过 tidyContinuedEnding 的检查，
 *    然后再检查一次。补了一次还是没写完的，不再接着补，留给后面处理
 *
 * 返回补好结尾的正文；不需要补或者没能补时，返回的正文和原来一样
 */
export async function ensureChapterEnding(book: Book, chapter: Chapter, content: string, signal?: AbortSignal): Promise<{ content: string; note: string }> {
  let text = content
  const notes: string[] = []
  const first = await checkEnding(book, chapter, text, signal)
  if (first.finished) return { content: text, note: '' }
  notes.push(`结尾没有写完：${first.reason || '正文停在了半截'}`)
  const kept = await continueEnding(book, chapter, text, signal)
  if (!kept.added) return { content: text, note: [...notes, `补写结尾没有成功：${kept.error || '模型没有写出接着的内容'}`].join('；') }
  const tidy = tidyContinuedEnding(text, kept.added)
  if (tidy.added === null) return { content: text, note: [...notes, `补写结尾没有成功：${tidy.reason}`].join('；') }
  text = `${text.replace(/\s+$/, '')}\n\n${tidy.added}`
  notes.push(`已接着写完结尾（${tidy.added.replace(/\s/g, '').length} 字）`)
  const second = await checkEnding(book, chapter, text, signal)
  if (!second.finished) notes.push(`补写之后再看，结尾还是不完整：${second.reason || ''}`)
  return { content: text, note: notes.join('；') }
}

/**
 * 把没有写完的一章接着写完：从正文现在的末尾往下写，只返回接在后面的那一部分。
 *
 * 自动修改只能改几个词句，补不了一整段结尾。所以"这一章没有写完"单独处理：
 * 让模型看着这一章的大纲和正文现在的末尾，接着往下写。
 * 已经写好的部分一个字都不动，新写的只接在后面。
 */
export async function continueEnding(book: Book, chapter: Chapter, content: string, signal?: AbortSignal): Promise<ContinuedEnding> {
  const settings = loadSettings()
  const body = content.trim()
  if (!body) return { added: '', error: '正文是空的' }
  // 模型没有写出内容（比如把输出额度都用在了思考上）：当作没有补上，把原因告诉调用方。
  // 补写结尾是额外的一步，它没成功不应该中断这一章后面的工序。用户主动停止的除外
  let added: string
  try {
    const res = await chatStream(
      settings.model,
      [
        { role: 'system', content: P.continueChapterSystem(book.styleProfile, book.wordsPerChapter, chapter.chapterNo, book.genre || '') },
        { role: 'user', content: P.continueChapterUserPrompt({ book, chapterNo: chapter.chapterNo, chapterTitle: chapter.title, outline: chapter.outline, content: body, tailLength: 1800 }) }
      ],
      {
        purpose: 'writer',
        temperature: settings.model.temperature,
        // 接着写的部分不长。会先思考的模型会另外多留出思考的额度
        signal,
        timeoutMs: 600000
      }
    )
    added = res.content.replace(/\r\n/g, '\n').trim()
  } catch (err) {
    if (signal?.aborted) throw err
    return { added: '', error: (err as Error).message }
  }
  if (!added) return { added: '', error: '模型没有写出接着的内容' }
  return { added }
}

/**
 * 检查补写的结尾能不能用。它是模型新写的一段，和"改几个字"的修改不一样，要多看几眼：
 * - 不能太长：接在后面的部分不能超过这一章的三分之一，否则不是"补结尾"而是又写了一章
 * - 不能重复：模型有时把正文末尾重抄一遍再往下写，重抄的那部分要去掉
 * - 不能带着解释：比如"（接着上文）""以下是补写的结尾"
 * 返回处理后的结尾；不能用时返回 null 并说明原因
 */
export function tidyContinuedEnding(content: string, added: string): { added: string } | { added: null; reason: string } {
  let text = String(added || '').trim()
  // 去掉模型加的解释和标记
  text = text
    .replace(/^```[a-zA-Z]*\s*/, '')
    .replace(/```\s*$/, '')
    .replace(/^[（(][^）)\n]{1,24}[）)]\s*/, '')
    .replace(/^(好的|以下是|接着|续写)[^\n]{0,24}[:：]\s*/, '')
    .trim()
  if (!text) return { added: null, reason: '补写的内容是空的' }
  const body = content.replace(/\s+/g, '')
  // 去掉开头和正文末尾重复的那部分：模型有时从正文最后一句开始重抄，再往下写。
  // 从一句的中间接着写时，重抄的可能只有四五个字（"又回过头。"），所以重复的部分从四个字起找
  const flat = text.replace(/\s+/g, '')
  for (let len = Math.min(60, flat.length); len >= 4; len--) {
    if (!body.endsWith(flat.slice(0, len))) continue
    // 开头这 len 个字（不算空白）是重抄的，从 text 里去掉
    let kept = 0
    let cut = 0
    for (let i = 0; i < text.length && kept < len; i++) {
      if (!/\s/.test(text[i])) kept++
      cut = i + 1
    }
    text = text.slice(cut)
    break
  }
  text = text.trim()
  // 重抄的部分去掉后，开头可能剩下半句没写完的话或者一个孤立的标点，把它去掉
  text = text.replace(/^[，,。.、；;：:！？…”」』）)]+/, '').trim()
  if (!text) return { added: null, reason: '补写的内容和正文末尾重复' }
  const count = text.replace(/\s/g, '').length
  // 补写只补结尾剩下的几拍，不是续写新剧情：300 字够写完一拍的收束和最后一个画面。
  // 用真实模型试过，放得更宽时模型会借机续写新情节（多出 600 多字、平添两场新戏）
  const limit = 300
  if (count > limit) return { added: null, reason: `补写的结尾太长（${count} 字，超过 300 字），没有采用` }
  if (count < 10) return { added: null, reason: '补写的结尾太短' }
  return { added: text }
}

/**
 * 修改之后，正文里哪些段落和修改前不一样：按"（第 N 段）"标好，用来告诉审校只复核这些地方。
 * 段落按空行分开。新正文里，修改前的正文没有原样出现过的段落，就是改过的段落。
 * 改动太多时（比如整章重写了一遍）返回空字符串：这时等于要重新审全章，不做只看改动处的复核
 */
export function changedParagraphs(before: string, after: string): string {
  const flat = (p: string): string => p.replace(/\s+/g, '')
  const old = new Set(before.split(/\n\s*\n/).map(flat))
  const paragraphs = after.split(/\n\s*\n/)
  const changed = paragraphs.filter((p) => p.trim() && !old.has(flat(p)))
  if (!changed.length || flat(changed.join('')).length > flat(after).length * 0.6) return ''
  return paragraphs
    .map((p, index) => ({ no: index + 1, text: p.trim() }))
    .filter((p) => p.text && !old.has(flat(p.text)))
    .map((p) => `（第 ${p.no} 段）${p.text}`)
    .join('\n\n')
}

/** 审一章的结果 */
export type ChapterReviewResult = 'reviewed' | 'fixed' | 'failed'

/**
 * 审一章：有问题就自动修稿，修完再复审一遍。
 *
 * 写作结束时的补审和章节页的「补审」按钮都用这一段，两边的行为保持一致。
 * 以前的做法是发现问题后只记一条备注就打上"已审校"，结果会出现标着已审校、
 * 审出的问题却还留在正文里的情况。现在：
 * - 没有问题：打上"已审校"标记
 * - 有问题、修好了：保存修好的正文。修过的正文不在这里打标记，由调用方安排复审
 * - 有问题、没修好（修稿失败，或修过之后复审仍有问题）：保持"待审校"，由调用方决定下一步
 *   （写作结束时的补审会再想办法，见 runner 的 retryPendingReviews）
 */
export async function reviewOneChapter(
  book: Book,
  chapter: Chapter,
  onProgress?: (message: string) => void,
  opts: { signal?: AbortSignal; allowFix?: boolean; retryTried?: () => boolean; changedFrom?: string } = {}
): Promise<ChapterReviewResult> {
  const pack = await buildChapterContext({
    book,
    chapterNo: chapter.chapterNo,
    chapterTitle: chapter.title,
    outline: chapter.outline,
    beats: []
  })
  // 先确认这一章的结尾是写完的。整章审校时"没有写完"常常被漏掉，漏掉时这一章会被当成没有问题的章，
  // 所以在审校之前单独检查一遍；没写完就接着写完（改几个字解决不了这种问题）。
  // 已经写好的部分不动，新写的只接在后面
  let text = chapter.content
  try {
    onProgress?.(`${book.workType === 'short' ? '短故事' : `第${chapter.chapterNo}章`}正在确认结尾是否完整…`)
    const ending = await ensureChapterEnding(book, chapter, text, opts.signal)
    if (ending.content !== text) {
      text = ending.content
      onProgress?.(ending.note)
    }
  } catch (err) {
    if (opts.signal?.aborted) throw err
    onProgress?.(`确认结尾未完成：${(err as Error).message}`)
  }
  // 修过一次仍没改好的问题，不再自动修
  const unfixable: string[] = []
  const issues = await checkConsistency(
    text,
    pack.factsDigest,
    book.workType,
    chapter.chapterNo,
    undefined,
    opts.signal,
    book.id,
    (filed) => {
      unfixable.push(...filed.unfixable)
    },
    // 这一章上一次审校之后改过稿：这次只复核旧问题和改过的地方，不再把全章重新挑一遍
    opts.changedFrom ? changedParagraphs(opts.changedFrom, text) : ''
  )
  // 所有等级的问题都算数（包括低等级）：低等级的小毛病自动修掉，章节才不会带着"问题未解决"留着
  const serious = issues
  const label = book.workType === 'short' ? '短故事' : `第${chapter.chapterNo}章`
  if (!serious.length) {
    // 审校没有需要处理的问题。结尾补过的话，先把补好的正文保存下来
    if (text !== chapter.content) {
      chapterRepo.upsert({
        bookId: book.id,
        chapterNo: chapter.chapterNo,
        volumeNo: chapter.volumeNo,
        title: chapter.title,
        content: text,
        status: chapter.status === 'published' ? 'published' : chapter.status
      })
      // 补写的是新内容，还没有经过审校：不打"已审校"的标记，留给下一次审校确认
      return 'fixed'
    }
    chapterRepo.markReviewed(chapter.id)
    return 'reviewed'
  }
  memoryRepo.add(book.id, 'review', `${label}审校：${serious.map((i) => i.description).join('；')}`, 2)
  // 只复审、不修改：审出了问题，这一章仍是"待审校"（撤掉以前可能留下的"已审校"标记）
  if (opts.allowFix === false) {
    chapterRepo.unmarkReviewed(chapter.id)
    return 'failed'
  }
  // 上次改过一次还没改好的问题（unfixable）。实测：剩下的全是这类问题时还反复改，正文会越改越长、
  // 问题越改越多（一次实测改了 36 分钟，从 8 个问题变成 5 个，篇幅超了一半），所以这种情况不再反复改
  // 修过一次仍没改好的问题（unfixable），不再自动修。同一个问题这次的说法可能和上次略有不同，按"是不是同一个问题"来比
  const wasTried = (issue: ConsistencyIssue): boolean => unfixable.some((d) => sameIssue(d, issue.description))
  const triedBefore = serious.filter(wasTried)
  // 调用方认为上一轮修稿确实改好了一部分问题时，会让这里再改一次（换一种改法，见下）
  const again = !!opts.retryTried?.()
  if (serious.every(wasTried) && !again) {
    onProgress?.(`${label}有 ${serious.length} 个问题上次自动修改后仍然存在，不再反复修改`)
    // 问题还在，这一章仍是"待审校"：撤掉以前可能留下的"已审校"标记
    chapterRepo.unmarkReviewed(chapter.id)
    return 'failed'
  }
  onProgress?.(
    triedBefore.length
      ? `${label}审校发现 ${serious.length} 个问题（其中 ${triedBefore.length} 个上次改过还在），正在自动修稿…`
      : `${label}审校发现 ${serious.length} 个问题，正在自动修稿…`
  )
  try {
    // 低等级的问题也一起修：留着它们，章节就一直挂着"问题未解决"，不算写完可直接发布
    const fixable = issues
    // 结尾已经补上时，审校之前报的"这一章没有写完"就不成问题了，不再交给修改。
    // 它的说法每次不同，所以把提到"没有写完"的都去掉
    const remaining = text === chapter.content ? fixable : fixable.filter((i) => !/没有写完|未写完|没写完|停在半截|戛然而止|正文.{0,12}截断/.test(`${i.description} ${i.evidence}`))
    // 上次改过、这次仍被提出的问题，多半是只改了一处，正文里依赖它的说法没有跟着改
    // （实测：火化日期改了排期单上的一句，人物话里的"三天"没改，下一次审校又对不上，来回改了三次）。
    // 所以这次要求先把相关的地方全部找出来，定下一个前后一致的说法，再全部改好
    const fixHint = triedBefore.length
      ? [
          '注意：下面这些问题上一次已经自动改过一次，但复审发现改完之后仍然对不上。',
          '常见的原因是只改了一处，正文里别处还有依赖它的说法（同一个时间、日期、钱数、人名、称呼，同一件东西的来路去向）。',
          '这一次请这样做：先把正文里所有和这个问题有关的句子都找出来，定下一个前后一致的说法，然后把这些地方全部改好，一处不留；不要只改审校引用的那一句。',
          '如果靠改词句解决不了，就换一种改法：把补充写进相邻的叙述或动作里。'
        ].join('')
      : ''
    // 上次改过的问题也先用精确替换：它能同时改正文里相隔很远的几处。
    // "重写一段"的办法一次只能改一段，改不了分散在几处的前后不一致，所以只作退路（见下）
    let fixed = remaining.length ? await fixChapter(text, remaining, fixHint) : ''
    // 精确替换改不动（模型给不出能对上原文的修改）时，退一步换一种改法：只重写和问题有关的那几段，
    // 其余段落一字不动。像"人物动机没交代"这种要把一整段重新组织的问题，精确替换常常改不出来
    if (remaining.length && (!fixed || fixed === text)) {
      const rewritten = await fixByParagraphs(text, remaining)
      if (rewritten) {
        onProgress?.(`${label}精确替换没能改好，改为重写了和问题有关的段落`)
        fixed = rewritten
      }
    }
    // 修稿只改和问题有关的词句，篇幅不应该有明显变化。
    // 明显变短说明改写不完整；明显变长说明模型借修稿之名加了新内容。两种情况都不采用，保留原正文
    // 接着写了结尾的那一部分不算在内：它是特意补上的
    const before = text.replace(/\s/g, '').length
    const after = (fixed || '').replace(/\s/g, '').length
    const sizeOk = before > 0 && after >= before * 0.85 && after <= before * 1.15
    if (text !== chapter.content && (!fixed || fixed === text)) {
      // 结尾补上了，其余的问题没有需要改的（或者没能改）：保存补好结尾的正文
      chapterRepo.upsert({
        bookId: book.id,
        chapterNo: chapter.chapterNo,
        volumeNo: chapter.volumeNo,
        title: chapter.title,
        content: text,
        status: chapter.status === 'published' ? 'published' : chapter.status
      })
      return 'fixed'
    }
    if (fixed && sizeOk) {
      chapterRepo.upsert({
        bookId: book.id,
        chapterNo: chapter.chapterNo,
        volumeNo: chapter.volumeNo,
        title: chapter.title,
        content: fixed,
        status: chapter.status === 'published' ? 'published' : chapter.status
      })
      return 'fixed'
    }
    if (fixed) onProgress?.(`${label}修稿后的篇幅变化太大（${before} 字变为 ${after} 字），没有采用，保留原正文`)
  } catch (err) {
    onProgress?.(`${label}自动修稿未完成：${(err as Error).message}`)
  }
  // 问题没有改掉，这一章仍是"待审校"。以前这里不动标记：这一章以前被标过"已审校"的话，
  // 标记会一直留着。实测第 22、23 章带着没解决的问题显示成已审校，"待审校"的数量也跟着少数
  chapterRepo.unmarkReviewed(chapter.id)
  return 'failed'
}

/**
 * 去 AI 味：只返回改写结果，不写库。
 * 走流式，按已生成字数回报进度，页面切走也能看到真实进展。
 */
export async function deAiRewrite(
  content: string,
  workType: 'novel' | 'short' = 'novel',
  hint?: string,
  onProgress?: (p: { chars: number; expected: number; preview: string }) => void
): Promise<{ text: string; changed: boolean }> {
  if (!content.trim()) throw new Error('正文为空')
  const settings = loadSettings().model
  const expected = Math.max(1, content.length)
  const res = await chatStream(
    settings,
    [
      { role: 'system', content: P.deAiSystem(workType) },
      { role: 'user', content: P.deAiUserPrompt(content, hint) }
    ],
    {
      purpose: 'writer',
      temperature: 0.75,
      timeoutMs: 300000,
      onDelta: (_d, full) => {
        onProgress?.({ chars: full.length, expected, preview: full.slice(-120) })
      }
    }
  )
  const text = res.content
    .replace(/^\s*```[a-zA-Z]*\s*/, '')
    .replace(/```\s*$/, '')
    .replace(/^(好的|当然|没问题)[^\n]{0,40}\n+/, '')
    .replace(/^以下是[^\n]{0,60}[:：]\s*\n+/, '')
    .trim()
  if (!text) throw new Error('模型没有返回内容')
  const ratio = text.length / content.length
  if (ratio < 0.7 || ratio > 1.6) {
    return { text, changed: false }
  }
  return { text, changed: text !== content.trim() }
}

/** 从样章提取文风卡 */
export async function extractStyle(sample: string): Promise<StyleProfile | null> {
  if (!sample.trim()) return null
  const settings = loadSettings().model
  try {
    const res = await chat(settings, [
      { role: 'system', content: P.styleExtractSystem() },
      { role: 'user', content: sample.slice(0, 6000) }
    ], { purpose: 'planner', temperature: 0.3,  json: true })
    const data = extractJson<StyleProfile>(res.content)
    return {
      tone: data.tone || '',
      pov: data.pov || '',
      sentence: data.sentence || '',
      dialogue: data.dialogue || '',
      pacing: data.pacing || '',
      taboos: Array.isArray(data.taboos) ? data.taboos : [],
      sample: data.sample || ''
    }
  } catch {
    return null
  }
}
