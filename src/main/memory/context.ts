/**
 * 分层上下文编排器（长篇连贯性的核心）
 *
 * 记忆层级（由贵到贱，预算不足时自下而上裁剪）：
 *   L0 硬设定（locked / rule / power / world）
 *   L1 人物与势力状态卡（含随章更新的 state）
 *   L2 卷纲 + 全书卷级摘要（全书压缩史）
 *   L3 最近章节滚动摘要（细颗粒近况）
 *   L4 长程混合检索结果（久远但相关的情节）
 *   L5 上一章结尾原文（语感与衔接）
 *   L6 未回收伏笔台账 + 本章细纲
 */
import type { BibleEntry, Book, Chapter } from '@shared/types'
import { estimateTokens } from '../llm/client'
import { bibleRepo, chapterRepo, foreshadowRepo, memoryRepo, volumeSummaryRepo } from '../db/repo'
import { loadSettings } from '../settings'
import { ensureIndexFresh, retrieve, type MemoryHit } from './retriever'

export interface ContextBlock {
  label: string
  content: string
  tokens: number
}

export interface ContextPack {
  blocks: ContextBlock[]
  estimatedTokens: number
  hits: MemoryHit[]
  /** 供审校使用的紧凑事实摘要 */
  factsDigest: string
}

function cut(text: string, maxTokens: number): string {
  if (!text) return ''
  const maxChars = Math.floor(maxTokens / 0.75)
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`
}

/**
 * 各层记忆的 token 上限。
 * 书越写越大，需要记住的东西越多。上限如果写死，预算再大也只会用到一小部分，
 * 长篇写到几百章时人物档案和久远情节会被大量截掉。
 * 这里以 32000 预算时的取值为基准，预算更大时按比例放大，更小时仍按比例缩小。
 */
const BASE_USABLE = Math.floor(32000 * 0.85)
function cap(usable: number, baseTokens: number): number {
  return Math.max(Math.floor(baseTokens * (usable / BASE_USABLE)), Math.floor(usable * 0.02))
}

/**
 * 上下文预算。0 或留空表示"自动"，由软件按书的篇幅决定，用户不需要理解这个概念：
 * 书越长，需要记住的东西越多，预算随之加大。用户手动填过数字的，照用户的设置执行。
 */
export function resolveContextBudget(configured: number | undefined, book: Book): number {
  if (configured && configured > 0) return Math.max(6000, configured)
  const target = book.targetChapters || 500
  const words = book.wordsPerChapter || 2000
  // 每章两千字左右为基准；单章更长的书，每层记忆也更长，预算按比例增加
  const perChapter = Math.max(0.5, Math.min(2, words / 2000))
  const byLength = target <= 30 ? 32000 : target <= 300 ? 48000 : target <= 1200 ? 64000 : 96000
  return Math.round((byLength * perChapter) / 1000) * 1000
}

export async function buildChapterContext(input: {
  book: Book
  chapterNo: number
  chapterTitle: string
  outline: string
  beats: string[]
}): Promise<ContextPack> {
  const { book, chapterNo, chapterTitle, outline, beats } = input
  const settings = loadSettings()
  const budget = resolveContextBudget(settings.writing.contextBudget, book)
  const usable = Math.floor(budget * 0.85)

  const bible = bibleRepo.list(book.id)
  const volumes = volumeSummaryRepo.list(book.id)
  const openFs = foreshadowRepo.open(book.id)
  // 预算越大，带上越多的近期章节。基准是 32000 预算时取 12 章
  const recentWindow = Math.max(6, Math.round((12 * usable) / BASE_USABLE))
  const recent = chapterRepo
    .ranges(book.id, Math.max(1, chapterNo - recentWindow), chapterNo - 1)
    .filter((c) => c.summary.trim() || c.content.trim())
  const prev = chapterRepo.getByNo(book.id, chapterNo - 1)

  // 写之前对齐索引：配置变了就自动重建，用户不必记得点按钮。
  // 缺失的条目不在这一步补建（启动时会在后台补齐），否则几千章的书要让用户等十几秒才开始写
  try {
    await ensureIndexFresh(book.id, { fillMissing: false })
  } catch (err) {
    console.warn('[memory] 索引对齐失败，继续用现有索引', err)
  }

  // ---------- 检索查询 ----------
  // 细纲为空时查询只剩「第N章 标题」，检索等于没有锚点。
  // 这时补上最近几章摘要与关键实体名，保证长程检索有实质内容。
  const hasOutline = !!(outline && outline.trim()) || beats.length > 0
  const fallbackQuery = hasOutline
    ? ''
    : [
        ...recent.map((c) => c.summary).slice(-3),
        ...bible
          .filter((b) => b.importance >= 3)
          .slice(0, 12)
          .map((b) => b.name)
      ].join(' ')

  const queryParts = [
    `第${chapterNo}章 ${chapterTitle}`,
    outline,
    beats.join(' '),
    prev?.summary || '',
    openFs.map((f) => f.name).join(' '),
    prev?.keyEvents?.join(' ') || '',
    bible.filter((b) => b.importance >= 4).map((b) => b.name).join(' '),
    prev?.content ? prev.content.slice(-200) : '',
    fallbackQuery
  ].filter(Boolean)
  // 长程检索的条数随预算增加：预算大时多召回一些久远的情节
  const hits = await retrieve(book, queryParts.join('\n'), {
    topK: Math.max(8, Math.round((8 * usable) / BASE_USABLE)),
    currentChapterNo: chapterNo
  })
  // 检索结果里属于"最近章节"的，后面由最近章节脉络覆盖，不重复注入
  const recentIds = new Set(recent.map((c) => c.id))
  // ---------- 组装 ----------
  const blocks: ContextBlock[] = []
  const push = (label: string, content: string, maxTokens: number): void => {
    const trimmed = cut(content.trim(), maxTokens)
    if (!trimmed) return
    blocks.push({ label, content: trimmed, tokens: estimateTokens(trimmed) })
  }

  // L0 硬设定
  const hard = bible.filter((b) => b.locked || b.kind === 'rule' || b.kind === 'power' || b.kind === 'world')
  push(
    '核心设定（不可违背）',
    hard.map((b) => `【${b.kind}｜${b.name}】${b.content}`).join('\n'),
    Math.min(cap(usable, 4500), usable * 0.22)
  )

  // L1 人物/势力/道具状态卡。预算越大，能带上的条目越多
  const entities = bible.filter((b) => !hard.includes(b) && ['character', 'faction', 'item', 'location'].includes(b.kind))
  const mentioned = entities.filter((e) => queryParts.join(' ').includes(e.name))
  const orderedEntities = [...mentioned, ...entities.filter((e) => !mentioned.includes(e) && e.importance >= 4)]
  const entityLimit = Math.max(24, Math.floor((24 * usable) / BASE_USABLE))
  push(
    '人物与势力档案（含最新状态）',
    orderedEntities
      .slice(0, entityLimit)
      .map((e) => {
        const state = Object.keys(e.state || {}).length ? `｜状态：${JSON.stringify(e.state)}` : ''
        // 写给 AI 的是"最近一次出现在第几章"：一条档案可能很久没有变化，但人物一直在出场，
        // 只写"更新于第几章"会让它以为这条信息已经很旧
        const seen = e.lastSeenChapterNo || e.lastChapterNo || 0
        return `【${e.name}｜${e.kind}】${e.content}${state}（最近出现在第${seen}章）`
      })
      .join('\n'),
    Math.min(cap(usable, 3500), usable * 0.22)
  )

  // 已经在上面完整注入过的设定，不再通过长程检索重复注入。
  // 没被上面收录的条目（久未出场、重要度低的配角等）仍然可以靠检索找回。
  const injected = new Set([...hard, ...orderedEntities.slice(0, entityLimit)].map((b) => b.id))
  const longRangeHits = hits.filter((h) => {
    if (h.refType === 'chapter') return !recentIds.has(h.refId)
    if (h.refType === 'bible') return !injected.has(h.refId)
    return true
  })

  // L2 全书卷级摘要
  // 卷很多时（几千章的书有几十卷），如果每卷都放完整摘要，最早的卷会被整卷截掉。
  // 改成两级：每一卷都有一行简短概要，全书脉络始终完整；离得近的卷再附上完整摘要。
  const volumesByRecency = [...volumes].sort((a, b) => b.volumeNo - a.volumeNo)
  const briefPerVolume = Math.max(60, Math.min(120, Math.floor((usable * 0.05) / Math.max(1, volumesByRecency.length))))
  const briefLines = volumesByRecency.map((v) => cut(`第${v.volumeNo}卷：${v.content}`, briefPerVolume))
  const detailFor = Math.min(volumesByRecency.length, Math.max(2, Math.round(volumesByRecency.length * 0.2)))
  const detailLines = volumesByRecency.slice(0, detailFor).map((v) => `第${v.volumeNo}卷：${v.content}`)
  push('全书前情（分卷概要）', briefLines.join('\n'), Math.min(cap(usable, 3000), usable * 0.1))
  if (detailLines.length) {
    push('近期各卷详情', detailLines.join('\n\n'), Math.min(cap(usable, 3000), usable * 0.12))
  }

  // L2.5 既定事实（由各章摘要抽取，不可违背）
  // 去重后按时间取，避免旧的关键事实被新事实挤出上下文
  const facts = memoryRepo.factsRelevant(book.id, queryParts.join(' '), Math.max(40, Math.floor((40 * usable) / BASE_USABLE)))
  push(
    '既定事实',
    facts.map((m) => `- ${m.content}`).join('\n'),
    Math.min(cap(usable, 2200), usable * 0.12)
  )

  // L3 最近章节滚动摘要。离得越近越详细；预算越大，完整保留的章节越多
  const recentOrdered = [...recent].sort((a, b) => b.chapterNo - a.chapterNo)
  const fullRecent = Math.max(3, Math.round((3 * usable) / BASE_USABLE))
  const recentText = recentOrdered
    .map((c, idx) => {
      const detail = idx < fullRecent ? c.summary : cut(c.summary, Math.max(80, 200 - (idx - fullRecent) * 20))
      return `第${c.chapterNo}章 ${c.title}：${detail}`
    })
    .join('\n')
  push('最近章节脉络', recentText, Math.min(cap(usable, 4200), usable * 0.22))

  // L4 长程检索：长篇"记住几百章前的情节"主要靠这一块
  push(
    '相关往事（长程检索）',
    longRangeHits
      .map((h) => (h.refType === 'chapter' ? `第${h.chapterNo}章 ${h.title}：${h.text}` : `【设定】${h.title}：${h.text}`))
      .join('\n'),
    Math.min(cap(usable, 3200), usable * 0.2)
  )

  // L6 伏笔台账：逾期未回收的排前面并显式标注，逼着模型优先收尾
  const overdue = openFs.filter((f) => f.resolveByChapterNo > 0 && chapterNo > f.resolveByChapterNo)
  const normalFs = openFs.filter((f) => !overdue.includes(f))
  const fsLines = [...overdue, ...normalFs].map((f) => {
    const isOverdue = overdue.includes(f)
    const due = f.resolveByChapterNo > 0 ? '计划第' + f.resolveByChapterNo + '章前回收' : '未定回收章'
    const flag = isOverdue ? '【逾期未回收，本章必须处理或明确交代】' : ''
    const kind = f.kind ? f.kind + '伏笔' : '伏笔'
    // 备注如果只是"第N章埋下"，就是重复信息，前面已经写了埋下的章号
    const note = f.note && f.note.trim() && f.note.trim() !== `第${f.plantedChapterNo}章埋下` ? '：' + f.note.trim() : ''
    return flag + kind + '「' + f.name + '」（第' + f.plantedChapterNo + '章埋下，' + due + '）' + note
  })
  push('待回收伏笔', fsLines.join('\n'), Math.min(cap(usable, 1400), usable * 0.06))

  // L5 上一章结尾原文
  if (prev?.content) {
    const tail = prev.content.slice(-900)
    push('上一章结尾（衔接）', `第${prev.chapterNo}章 ${prev.title} 结尾：\n…${tail}`, 1400)
  }

  // 兜底：按预算裁剪。
  // 关键：不能按「从尾部往前」的顺序删——上一章结尾恰好在最后，
  // 那样一超预算就先丢衔接内容，写出来的下一章会接不上前文。
  // 按重要性从低到高依次丢弃，硬设定与伏笔永不丢。
  const DROP_ORDER = [
    '相关往事（长程检索）',
    '既定事实',
    '近期各卷详情',
    '全书前情（分卷概要）',
    '人物与势力档案（含最新状态）',
    '最近章节脉络',
    '上一章结尾（衔接）'
  ]
  let total = blocks.reduce((s, b) => s + b.tokens, 0)
  for (const target of DROP_ORDER) {
    if (total <= usable) break
    const idx = blocks.findIndex((b) => b.label === target)
    if (idx < 0) continue
    total -= blocks[idx].tokens
    blocks.splice(idx, 1)
  }
  // 还超预算（极端情况）：继续从最不重要的往后删，但保留硬设定与伏笔
  while (total > usable && blocks.length > 2) {
    const idx = blocks.findIndex((b) => !b.label.includes('核心设定') && !b.label.includes('伏笔'))
    if (idx < 0) break
    total -= blocks[idx].tokens
    blocks.splice(idx, 1)
  }

  // 审校用的事实清单：给总长上限，避免设定多了之后把上下文撑爆
  const FACTS_DIGEST_MAX = 1800
  // 补审以前的章节时，设定档案里是书"现在"的状态，包含这一章之后才发生的情节。
  // 拿它来对照，审校会用后面的剧情挑前面章节的错（例如说第 2 章"缺少"第 3 章才有的情节）。
  // 所以只带上在这一章之前就已经记下的设定
  const before = orderedEntities.filter((e) => (e.lastChapterNo || 0) <= chapterNo)
  const factsDigest = cut(
    [
      hard.map((b) => `- ${b.name}：${b.content}`).join('\n'),
      before
        .slice(0, 12)
        .map(
          (e) =>
            `- ${e.name}：${e.content}${Object.keys(e.state || {}).length ? `｜状态 ${JSON.stringify(e.state)}` : ''}`
        )
        .join('\n'),
      // 摘要是这一章写完后生成的，所以只取待审章之前的章节
      recentOrdered.filter((c) => c.chapterNo < chapterNo).slice(0, 5).map((c) => `- 第${c.chapterNo}章：${c.summary}`).join('\n'),
      openFs.filter((f) => f.plantedChapterNo < chapterNo).length
        ? `- 待回收伏笔：${openFs.filter((f) => f.plantedChapterNo < chapterNo).map((f) => f.name).join('、')}`
        : ''
    ]
      .filter(Boolean)
      .join('\n'),
    FACTS_DIGEST_MAX
  )

  // 审校还要核对时刻、时长、数量这类要算一算才能发现对不上的细节。
  // 摘要里通常不保留具体数字，所以把前面几章正文里带时间、日期、数字的句子原文交给审校
  const NUMERIC_LINE = /\d|[一二两三四五六七八九十百千]+(年|月|日|号|点|分|秒|分钟|小时|天|岁|个|只|条|块|元|倍)|分钟|小时|秒/
  const numericLines: string[] = []
  for (const c of chapterRepo.ranges(book.id, Math.max(1, chapterNo - 4), chapterNo - 1).reverse()) {
    if (!c.content) continue
    const lines = c.content.split(/\n/).filter((l) => l.trim().length <= 80 && NUMERIC_LINE.test(l))
    if (lines.length) numericLines.push(`第${c.chapterNo}章：${lines.slice(0, 12).join(' ')}`)
  }
  const numbersDigest = cut(numericLines.join('\n'), 1200)
  // 带数字的句子并入事实清单：所有调用审校的地方拿到的都是同一份完整材料
  const factsForReview = numbersDigest ? `${factsDigest}\n【前面章节正文里带时间、日期、数字的句子（请逐一核对本章的数字是否与它们对得上）】\n${numbersDigest}` : factsDigest

  return {
    blocks,
    estimatedTokens: blocks.reduce((s, b) => s + b.tokens, 0),
    hits,
    factsDigest: factsForReview
  }
}

/** 为细纲生成提供的前文脉络（更短、更宏观） */
export function buildOutlineDigest(book: Book, upToChapter: number): string {
  const volumes = volumeSummaryRepo.list(book.id)
  const recent = chapterRepo.ranges(book.id, Math.max(1, upToChapter - 12), upToChapter)
  const parts: string[] = []
  if (volumes.length) {
    parts.push('【分卷摘要】')
    for (const v of volumes.slice(-6)) parts.push(`第${v.volumeNo}卷：${cut(v.content, 500)}`)
  }
  // 主要人物和重要物品现在的情况。规划后面几章时要知道谁已经不在了、东西在谁手上，
  // 否则一个几十章没出场的角色可能被安排重新上场。
  // 人物和势力全部列出（按最近出场排序）；物品和地点只列重要的或最近出场的，避免次要道具占满篇幅
  const entries = bibleRepo.list(book.id)
  const byRecency = (a: BibleEntry, b: BibleEntry): number => (b.lastChapterNo || 0) - (a.lastChapterNo || 0)
  const people = entries.filter((b) => b.kind === 'character' || b.kind === 'faction').sort(byRecency)
  const things = entries
    .filter((b) => (b.kind === 'item' || b.kind === 'location') && (b.importance >= 4 || (b.lastChapterNo || 0) > upToChapter - 30))
    .sort(byRecency)
  const cast = [...people, ...things].slice(0, 60)
  if (cast.length) {
    parts.push('【主要人物与物品的现状】')
    for (const b of cast) {
      const state = Object.keys(b.state || {}).length ? `｜${JSON.stringify(b.state)}` : ''
      parts.push(cut(`【${b.name}】${b.content}${state}`, 160))
    }
  }
  if (recent.length) {
    parts.push('【最近章节】')
    for (const c of recent) parts.push(`第${c.chapterNo}章 ${c.title}：${cut(c.summary, 120)}`)
  }
  const last = chapterRepo.getByNo(book.id, upToChapter)
  if (last?.content) parts.push(`【上一章结尾】…${last.content.slice(-400)}`)
  return parts.join('\n')
}

export function tailOf(chapter: Chapter | null, chars = 600): string {
  if (!chapter?.content) return ''
  return chapter.content.slice(-chars)
}
