/**
 * 长程记忆检索器
 * 混合策略：BM25（章摘要 + 设定条目） + 向量相似度（摘要） + 新近度加权
 * 目标：在 1000+ 章的规模下，稳定召回"与本章相关的旧情节/人物/设定"。
 */
import type { Book } from '@shared/types'
import { embed } from '../llm/client'
import { loadSettings } from '../settings'
import { bibleRepo, bookRepo, chapterRepo, embeddingRepo, settingsRepo } from '../db/repo'
import { bm25Search, cosine, localEmbed } from './vector'

export interface MemoryHit {
  refType: 'chapter' | 'bible' | 'volume'
  refId: string
  chapterNo: number
  title: string
  text: string
  score: number
  /** 只按关键词算出的相关度（不含"越近越靠前"的加分） */
  keywordScore?: number
  sources: string[]
}

/**
 * 索引指纹：用来判断「当前配置」和「已建好的索引」是否匹配。
 * 换 embedding 模型 / 换维度 / 从远程切到本地，都会导致旧向量失效，
 * 需要自动重建，而不是让用户自己记得点按钮。
 */
export function currentIndexFingerprint(): string {
  const s = loadSettings().model
  const remote = !!(s.models.embedding && s.apiKey)
  if (!remote) return 'local:hash512'
  return `remote:${s.models.embedding}`
}

export function embeddingSignature(): 'remote' | 'local' {
  const s = loadSettings().model
  return s.models.embedding && s.apiKey ? 'remote' : 'local'
}

/**
 * 检查索引是否与当前配置匹配；不匹配就自动重建。
 * 触发场景：换了 embedding 模型、维度变了、从远程切到本地（或反之）。
 *
 * fillMissing：检索条目是 0、但书里已经有带摘要的章节时（旧版本写的、导入的章节，或者中途失败），
 * 是否补建这些条目。启动时的检查传 true，在后台补齐；
 * 写作前传 false，因为几千章的书补建要十几秒，不该让用户点了"写下一章"之后干等。
 * 没有这些条目时检索照样能用（它主要靠章节摘要和关键词）。
 *
 * 返回 { rebuilt, reason }，调用方可据此提示用户。
 */
export async function ensureIndexFresh(
  bookId: string,
  opts: { fillMissing?: boolean } = {}
): Promise<{ rebuilt: boolean; reason: string }> {
  const want = currentIndexFingerprint()
  const saved = settingsRepo.get<string>(`index_fp:${bookId}`, '')
  const count = embeddingRepo.count(bookId)
  if (saved === want && count > 0) return { rebuilt: false, reason: '' }
  if (count === 0) {
    const withSummary = chapterRepo.list(bookId).filter((c) => c.summary.trim()).length
    if (withSummary === 0) {
      settingsRepo.set(`index_fp:${bookId}`, want)
      return { rebuilt: false, reason: '' }
    }
    if (opts.fillMissing === false) return { rebuilt: false, reason: '' }
    await rebuildBookIndex(bookId)
    return { rebuilt: true, reason: '为已有的章节补建可查找的记忆' }
  }

  const reason = `索引配置变了（${saved} → ${want}），正在自动重建`
  await rebuildBookIndex(bookId)
  settingsRepo.set(`index_fp:${bookId}`, want)
  return { rebuilt: true, reason }
}

/**
 * 全库检查：启动时跑一遍，把所有配置不匹配的书自动重建。
 */
export async function ensureAllIndexesFresh(): Promise<{ bookId: string; title: string; reason: string }[]> {
  const results: { bookId: string; title: string; reason: string }[] = []
  for (const book of bookRepo.list()) {
    try {
      const r = await ensureIndexFresh(book.id)
      if (r.rebuilt) results.push({ bookId: book.id, title: book.title, reason: r.reason })
    } catch (err) {
      console.warn('[memory] 索引检查失败', book.title, err)
    }
  }
  return results
}

/** 为单章建立索引（幂等：先删后插）。summary 传完整的"第N章 标题：摘要"文本。 */
export async function indexChapter(bookId: string, chapterId: string, chapterNo: number, summary: string): Promise<void> {
  if (!summary.trim()) return
  embeddingRepo.deleteByRef(bookId, 'summary', chapterId)
  const settings = loadSettings().model
  let vec: Float32Array | null = null
  if (embeddingSignature() === 'remote') {
    const remote = await embed(settings, [summary])
    vec = remote?.[0] || null
  }
  if (!vec) vec = localEmbed(summary)
  embeddingRepo.insertMany(bookId, [
    { refType: 'summary', refId: chapterId, chunkIndex: 0, text: summary, vec }
  ])
}

/** 重建整本书索引 */
export async function rebuildBookIndex(bookId: string): Promise<number> {
  // 重建完成后同步指纹，避免下次误判为不匹配
  const chapters = chapterRepo.list(bookId)
  embeddingRepo.clear(bookId)
  let n = 0
  for (const ch of chapters) {
    if (!ch.summary?.trim()) continue
    await indexChapter(bookId, ch.id, ch.chapterNo, `第${ch.chapterNo}章 ${ch.title}：${ch.summary}`)
    n++
  }
  settingsRepo.set(`index_fp:${bookId}`, currentIndexFingerprint())
  return n
}

function norm(scores: number[]): (v: number) => number {
  const max = Math.max(...scores, 1e-9)
  return (v) => v / max
}

/**
 * 检索与当前写作任务最相关的历史记忆
 * @param query 查询文本（当前章细纲 + 上一章钩子 + 关键人物）
 */
export async function retrieve(
  book: Book,
  query: string,
  opts: { topK?: number; currentChapterNo?: number; excludeRecent?: number } = {}
): Promise<MemoryHit[]> {
  const topK = opts.topK ?? 8
  const current = opts.currentChapterNo ?? book.targetChapters
  const excludeRecent = opts.excludeRecent ?? 3
  const chapters = chapterRepo.list(book.id).filter((c) => c.chapterNo <= current - excludeRecent && c.summary.trim())
  const bible = bibleRepo.list(book.id)

  if (!chapters.length && !bible.length) return []

  // 1) BM25 over chapter summaries + bible
  const docs = [
    ...chapters.map((c) => ({
      id: `chapter:${c.id}`,
      // 把摘要时生成的检索词一起进索引：不同措辞也能命中（如「师父」↔「教剑的人」）
      text: `第${c.chapterNo}章 ${c.title} ${c.summary} ${c.keyEvents.join(' ')} ${(c.searchTerms || []).join(' ')}`
    })),
    ...bible.map((b) => ({ id: `bible:${b.id}`, text: `${b.name} ${b.content} ${JSON.stringify(b.state)}` }))
  ]
  // 关键词搜索多要一些结果：同一个人物、同一件事反复出现时，很多章节的关键词得分完全一样，
  // 只取最前面几条的话，最近的章节会在这一步就被截掉，后面的"越近越靠前"也就无从谈起
  const lexical = bm25Search(docs, query, Math.max(topK * 4, 200))
  const lexicalMax = lexical[0]?.score || 1
  // 2) 向量相似度（仅摘要）
  const semHits = new Map<string, number>()
  const rows = embeddingRepo.list(book.id)
  if (rows.length) {
    const settings = loadSettings().model
    let qvec: Float32Array | null = null
    if (embeddingSignature() === 'remote') {
      const r = await embed(settings, [query])
      qvec = r?.[0] || null
    }
    const useRemote = !!qvec
    if (!qvec) qvec = localEmbed(query)
    for (const row of rows) {
      if (row.refType !== 'summary') continue
      // 查询向量与库内向量维度不一致时跳过，避免无意义比较
      if (row.dim !== qvec.length) continue
      if (useRemote && row.dim !== qvec.length) continue
      const sim = cosine(qvec, row.vec)
      if (sim > 0.05) semHits.set(row.refId, sim)
    }
  }
  const semMax = Math.max(...semHits.values(), 1e-9)

  // 从查询里抽「专有名词」候选：连续 2~4 个汉字且出现次数少，作为实体名补充加分
  const queryTerms = new Set(
    (query.match(/[\u4e00-\u9fff]{2,4}/g) || []).filter((w) => w.length >= 2)
  )

  const byId = new Map<string, MemoryHit>()
  for (const c of chapters) {
    const lex = lexical.find((l) => l.id === `chapter:${c.id}`)
    // 实体名精确命中（例如「机械义肢」），比模糊相似更可信
    const docText = `第${c.chapterNo}章 ${c.title} ${c.summary} ${c.keyEvents.join(' ')} ${(c.searchTerms || []).join(' ')}`
    let entityBoost = 0
    for (const term of queryTerms) {
      if (term.length >= 3 && docText.includes(term)) entityBoost += 0.06
    }
    entityBoost = Math.min(entityBoost, 0.24)
    const sem = semHits.get(c.id) || 0
    if (!lex && sem <= 0.05) continue
    const recency = 1 / (1 + (current - c.chapterNo) / 60)
    // 关键词为主（本地哈希向量对中文召回弱），向量只做补充，新近度小幅加权
    const score = 0.62 * ((lex?.score || 0) / lexicalMax) + 0.23 * (sem / semMax) + 0.15 * recency
    byId.set(`chapter:${c.id}`, {
      refType: 'chapter',
      refId: c.id,
      chapterNo: c.chapterNo,
      title: c.title,
      text: c.summary,
      // 关键词得分单独记下来：后面用来在一组同样相关的章节里挑出"最早发生"的那一章
      score: score + entityBoost,
      keywordScore: (lex?.score || 0) / lexicalMax + entityBoost,
      sources: [lex ? 'keyword' : '', sem ? 'vector' : '', 'recency'].filter(Boolean)
    })
  }
  for (const b of bible) {
    const lex = lexical.find((l) => l.id === `bible:${b.id}`)
    if (!lex) continue
    byId.set(`bible:${b.id}`, {
      refType: 'bible',
      refId: b.id,
      chapterNo: b.lastChapterNo,
      title: `${b.name}`,
      text: `${b.content}${b.state && Object.keys(b.state).length ? `（当前状态：${JSON.stringify(b.state)}）` : ''}`,
      score: 0.6 * (lex.score / lexicalMax),
      sources: ['keyword']
    })
  }

  const ranked = Array.from(byId.values()).sort((a, b) => b.score - a.score)

  // 几千章的书里，同一个人、同一件事会反复出现。只按综合分排序时，越近的章节分越高，
  // 这件事"最早发生"的那一章会被挤到后面，写作时就想不起它的来历。
  // 做法：结果里固定留一个位置给它（关键词同样吻合的章节里最早的那一章），其余位置照常按分数排。
  const keywordMax = Math.max(...ranked.map((h) => h.keywordScore || 0), 1e-9)
  let origin: MemoryHit | undefined
  if (keywordMax > 0) {
    origin = ranked
      .filter((h) => h.refType === 'chapter' && (h.keywordScore || 0) >= keywordMax * 0.92)
      .sort((a, b) => a.chapterNo - b.chapterNo)[0]
  }
  if (!origin) return ranked.slice(0, topK)
  // 来历排在最相关的一章之后：先知道"现在是什么情况"，再知道"它是从哪开始的"
  const rest = ranked.filter((h) => h.refId !== origin.refId)
  const picked = rest.slice(0, 1)
  picked.push(origin)
  picked.push(...rest.slice(1, Math.max(1, topK - 2)))
  return picked.slice(0, topK)
}
