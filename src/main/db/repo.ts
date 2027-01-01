/**
 * 数据仓库层：所有表的结构化读写集中在此，返回驼峰命名的领域对象。
 */
import type {
  BibleEntry,
  BibleKind,
  Book,
  CapturedRequest,
  Chapter,
  ChapterStatus,
  ConceptOption,
  ConsistencyIssue,
  Foreshadowing,
  ModelSettings,
  OutlineNode,
  ProviderInput,
  ProviderProfile,
  PublishJob,
  StyleProfile,
  VolumeSummary,
  WorkType
} from '@shared/types'
import { decryptSecret, encryptSecret } from '../secrets'
import { allRaw, getRaw, newId, runRaw } from './database'
import { plainIssueDescription } from '../llm/prompts'

/* ----------------------------- 工具 ----------------------------- */

const now = (): number => Date.now()

function j<T>(v: unknown, fallback: T): T {
  if (v == null || v === '') return fallback
  try {
    return JSON.parse(String(v)) as T
  } catch {
    return fallback
  }
}

export function countWords(text: string): number {
  if (!text) return 0
  const stripped = text.replace(/\s+/g, '')
  return stripped.length
}

/* ----------------------------- 书籍 ----------------------------- */

interface BookRow {
  id: string
  title: string
  subtitle: string
  synopsis: string
  tags: string
  genre: string
  cover_path: string
  status: string
  work_type: string
  target_chapters: number
  words_per_chapter: number
  style_profile: string | null
  concept: string | null
  fanqie_tags: string
  created_at: number
  updated_at: number
}

function mapBook(r: BookRow): Book {
  return {
    id: r.id,
    title: r.title,
    subtitle: r.subtitle,
    synopsis: r.synopsis,
    tags: j<string[]>(r.tags, []),
    genre: r.genre,
    coverPath: r.cover_path,
    status: r.status as Book['status'],
    workType: (r.work_type === 'short' ? 'short' : 'novel') as WorkType,
    targetChapters: r.target_chapters,
    wordsPerChapter: r.words_per_chapter,
    styleProfile: j<StyleProfile | null>(r.style_profile, null),
    concept: j<ConceptOption | null>(r.concept, null),
    fanqieTags: r.fanqie_tags ? j<Book['fanqieTags']>(r.fanqie_tags, null) : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at
  }
}

export const bookRepo = {
  list(): Book[] {
    return allRaw<BookRow>('SELECT * FROM books ORDER BY updated_at DESC').map(mapBook)
  },
  get(id: string): Book | null {
    const r = getRaw<BookRow>('SELECT * FROM books WHERE id = ?', [id])
    return r ? mapBook(r) : null
  },
  create(input: Partial<Book> & { title: string }): Book {
    const t = now()
    const book: Book = {
      id: input.id || newId('bk_'),
      title: input.title,
      subtitle: input.subtitle || '',
      synopsis: input.synopsis || '',
      tags: input.tags || [],
      genre: input.genre || '',
      coverPath: input.coverPath || '',
      status: input.status || 'planning',
      workType: input.workType || 'novel',
      targetChapters: input.targetChapters || 500,
      wordsPerChapter: input.wordsPerChapter || 2200,
      styleProfile: input.styleProfile || null,
      concept: input.concept || null,
      fanqieTags: input.fanqieTags || null,
      createdAt: t,
      updatedAt: t
    }
    runRaw(
      `INSERT INTO books(id,title,subtitle,synopsis,tags,genre,cover_path,status,work_type,target_chapters,words_per_chapter,style_profile,concept,fanqie_tags,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        book.id,
        book.title,
        book.subtitle,
        book.synopsis,
        JSON.stringify(book.tags),
        book.genre,
        book.coverPath,
        book.status,
        book.workType,
        book.targetChapters,
        book.wordsPerChapter,
        book.styleProfile ? JSON.stringify(book.styleProfile) : null,
        book.concept ? JSON.stringify(book.concept) : null,
        JSON.stringify(book.fanqieTags || {}),
        t,
        t
      ]
    )
    return book
  },
  update(id: string, patch: Partial<Book>): void {
    const current = bookRepo.get(id)
    if (!current) throw new Error('书籍不存在')
    const next = { ...current, ...patch, id, updatedAt: now() }
    runRaw(
      `UPDATE books SET title=?,subtitle=?,synopsis=?,tags=?,genre=?,cover_path=?,status=?,work_type=?,target_chapters=?,words_per_chapter=?,style_profile=?,concept=?,fanqie_tags=?,updated_at=? WHERE id=?`,
      [
        next.title,
        next.subtitle,
        next.synopsis,
        JSON.stringify(next.tags),
        next.genre,
        next.coverPath,
        next.status,
        next.workType,
        next.targetChapters,
        next.wordsPerChapter,
        next.styleProfile ? JSON.stringify(next.styleProfile) : null,
        next.concept ? JSON.stringify(next.concept) : null,
        JSON.stringify(next.fanqieTags || {}),
        next.updatedAt,
        id
      ]
    )
  },
  touch(id: string): void {
    runRaw('UPDATE books SET updated_at=? WHERE id=?', [now(), id])
  },
  remove(id: string): void {
    // deai_backups 存的是章节原稿，删书时一并清掉，否则已删除的内容会一直留在书库里
    for (const table of [
      'chapters',
      'bible_entries',
      'outline_nodes',
      'foreshadowing',
      'volume_summaries',
      'embeddings',
      'memories',
      'publish_jobs',
      'deai_backups',
      'review_issues'
    ]) {
      runRaw(`DELETE FROM ${table} WHERE book_id = ?`, [id])
    }
    settingsRepo.removeByPrefix(`index_fp:${id}`)
    runRaw('DELETE FROM books WHERE id = ?', [id])
  }
}

/* ----------------------------- 章节 ----------------------------- */

interface ChapterRow {
  id: string
  book_id: string
  volume_no: number
  chapter_no: number
  title: string
  outline: string
  content: string
  status: string
  word_count: number
  summary: string
  key_events: string
  search_terms: string
  deai_done_at: number
  review_done_at?: number
  created_at: number
  updated_at: number
}

function mapChapter(r: ChapterRow): Chapter {
  return {
    id: r.id,
    bookId: r.book_id,
    volumeNo: r.volume_no,
    chapterNo: r.chapter_no,
    title: r.title,
    outline: r.outline,
    content: r.content,
    status: r.status as ChapterStatus,
    wordCount: r.word_count,
    summary: r.summary,
    keyEvents: j<string[]>(r.key_events, []),
    searchTerms: j<string[]>(r.search_terms || '[]', []),
    deaiDoneAt: Number(r.deai_done_at || 0),
    reviewDoneAt: Number(r.review_done_at || 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at
  }
}

/** 每多少章算一卷。几千章的书靠分卷逐段保存剧情摘要，写到哪里都能回看之前的脉络 */
export const CHAPTERS_PER_VOLUME = 100

/** 按章号算出它属于第几卷（第 1~100 章是第 1 卷，第 101~200 章是第 2 卷，依此类推） */
export function volumeNoForChapter(chapterNo: number): number {
  return Math.max(1, Math.ceil(Math.max(1, chapterNo) / CHAPTERS_PER_VOLUME))
}

export const chapterRepo = {
  list(bookId: string, withContent = false): Chapter[] {
    const cols = withContent ? '*' : 'id,book_id,volume_no,chapter_no,title,outline,status,word_count,summary,key_events,search_terms,deai_done_at,review_done_at,created_at,updated_at'
    const rows = allRaw<ChapterRow>(`SELECT ${cols} FROM chapters WHERE book_id=? ORDER BY chapter_no ASC`, [bookId])
    return rows.map((r) => mapChapter({ ...r, content: r.content ?? '' }))
  },
  /** 摘要用：按章号窗口取 */
  ranges(bookId: string, fromNo: number, toNo: number): Chapter[] {
    return allRaw<ChapterRow>(
      'SELECT * FROM chapters WHERE book_id=? AND chapter_no>=? AND chapter_no<=? ORDER BY chapter_no ASC',
      [bookId, fromNo, toNo]
    ).map(mapChapter)
  },
  get(id: string): Chapter | null {
    const r = getRaw<ChapterRow>('SELECT * FROM chapters WHERE id=?', [id])
    return r ? mapChapter(r) : null
  },
  getByNo(bookId: string, chapterNo: number): Chapter | null {
    const r = getRaw<ChapterRow>('SELECT * FROM chapters WHERE book_id=? AND chapter_no=?', [bookId, chapterNo])
    return r ? mapChapter(r) : null
  },
  last(bookId: string): Chapter | null {
    const r = getRaw<ChapterRow>('SELECT * FROM chapters WHERE book_id=? ORDER BY chapter_no DESC LIMIT 1', [bookId])
    return r ? mapChapter(r) : null
  },
  /** 最后一章已完成的正文（跳过流式中断留下的 planned 草稿） */
  lastCompleted(bookId: string): Chapter | null {
    const r = getRaw<ChapterRow>(
      `SELECT * FROM chapters WHERE book_id=? AND status IN ('drafted','reviewed','published') AND content <> '' ORDER BY chapter_no DESC LIMIT 1`,
      [bookId]
    )
    return r ? mapChapter(r) : null
  },
  count(bookId: string): number {
    return Number(getRaw<{ c: number }>('SELECT COUNT(*) AS c FROM chapters WHERE book_id=?', [bookId])?.c || 0)
  },
  upsert(input: {
    id?: string
    bookId: string
    volumeNo?: number
    chapterNo: number
    title?: string
    outline?: string
    content?: string
    status?: ChapterStatus
    summary?: string
    keyEvents?: string[]
    searchTerms?: string[]
  }): Chapter {
    const existed = chapterRepo.getByNo(input.bookId, input.chapterNo)
    const t = now()
    const content = input.content ?? existed?.content ?? ''
    if (existed) {
      // 正文变了就得重新审校：保存 / 重写 / 去AI味都走这里，review_done_at 随之清零
      const contentChanged = content !== existed.content
      runRaw(
        `UPDATE chapters SET volume_no=?, title=?, outline=?, content=?, status=?, word_count=?, summary=?, key_events=?, search_terms=?, review_done_at=?, updated_at=? WHERE id=?`,
        [
          input.volumeNo ?? existed.volumeNo,
          input.title ?? existed.title,
          input.outline ?? existed.outline,
          content,
          input.status ?? existed.status,
          countWords(content),
          input.summary ?? existed.summary,
          JSON.stringify(input.keyEvents ?? existed.keyEvents),
          JSON.stringify(input.searchTerms ?? existed.searchTerms ?? []),
          contentChanged ? 0 : existed.reviewDoneAt || 0,
          t,
          existed.id
        ]
      )
      return chapterRepo.get(existed.id)!
    }
    const id = input.id || newId('ch_')
    runRaw(
      `INSERT INTO chapters(id,book_id,volume_no,chapter_no,title,outline,content,status,word_count,summary,key_events,search_terms,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        input.bookId,
        input.volumeNo ?? volumeNoForChapter(input.chapterNo),
        input.chapterNo,
        input.title || `第${input.chapterNo}章`,
        input.outline || '',
        content,
        input.status || 'planned',
        countWords(content),
        input.summary || '',
        JSON.stringify(input.keyEvents || []),
        JSON.stringify(input.searchTerms || []),
        t,
        t
      ]
    )
    return chapterRepo.get(id)!
  },
  update(id: string, patch: Partial<Chapter>): void {
    const cur = chapterRepo.get(id)
    if (!cur) throw new Error('章节不存在')
    const next = { ...cur, ...patch }
    // 正文变了就得重新审校
    const contentChanged = next.content !== cur.content
    runRaw(
      `UPDATE chapters SET volume_no=?, title=?, outline=?, content=?, status=?, word_count=?, summary=?, key_events=?, search_terms=?, review_done_at=?, updated_at=? WHERE id=?`,
      [
        next.volumeNo,
        next.title,
        next.outline,
        next.content,
        next.status,
        countWords(next.content),
        next.summary,
        JSON.stringify(next.keyEvents),
        JSON.stringify(next.searchTerms || []),
        contentChanged ? 0 : cur.reviewDoneAt || 0,
        now(),
        id
      ]
    )
  },
  /** 审校成功后打标记；正文之后再被修改时自动失效 */
  markReviewed(id: string): void {
    runRaw('UPDATE chapters SET review_done_at=? WHERE id=?', [now(), id])
  },
  /**
   * 审出了问题：撤掉"已审校"的标记，这一章重新算作待审校。
   * 实测：批量收尾时重新审了第 22、23 章并发现了问题，但旧的"已审校"标记还留着，
   * 章节页把它们显示成已审校，"待审校"的数量也因此少数了两章
   */
  unmarkReviewed(id: string): void {
    runRaw('UPDATE chapters SET review_done_at=0 WHERE id=?', [id])
  },
  /**
   * 核对"已审校"的标记：还有没解决问题的章节一律算待审校，撤掉它的标记。
   * 旧版本的软件在重新审出问题后不撤标记，用户的书里有过带着问题却显示"已审校"的章节。
   * 返回撤掉标记的章号
   */
  fixReviewedMarks(bookId: string): number[] {
    const open = new Set(reviewIssueRepo.openOfBook(bookId).map((i) => i.chapterNo))
    if (!open.size) return []
    const wrong = this.list(bookId).filter((c) => open.has(c.chapterNo) && (c.reviewDoneAt || 0) > 0)
    for (const c of wrong) this.unmarkReviewed(c.id)
    return wrong.map((c) => c.chapterNo)
  },
  /** 有正文但还没审成功过的章节（审校失败，或正文改过之后还没重审） */
  pendingReview(bookId: string): Chapter[] {
    return allRaw<ChapterRow>(
      `SELECT * FROM chapters WHERE book_id=? AND status <> 'planned' AND content <> '' AND review_done_at=0 ORDER BY chapter_no ASC`,
      [bookId]
    ).map(mapChapter)
  },
  remove(id: string): void {
    runRaw('DELETE FROM chapters WHERE id=?', [id])
  },
  removeFrom(bookId: string, chapterNo: number): void {
    runRaw('DELETE FROM chapters WHERE book_id=? AND chapter_no>=?', [bookId, chapterNo])
  },
  totalWords(bookId: string): number {
    return Number(getRaw<{ w: number }>('SELECT COALESCE(SUM(word_count),0) AS w FROM chapters WHERE book_id=?', [bookId])?.w || 0)
  }
}

/* ----------------------------- 去AI味记录 ----------------------------- */

export const deaiRepo = {
  /** 标记该章已完成去AI味（批量时据此跳过） */
  mark(bookId: string, chapterId: string): void {
    runRaw('UPDATE chapters SET deai_done_at=? WHERE id=?', [now(), chapterId])
  },

  /** 清掉标记（重写正文后调用，让它重新进入批量范围） */
  unmark(chapterId: string): void {
    runRaw('UPDATE chapters SET deai_done_at=0 WHERE id=?', [chapterId])
  },

  /** 保存去AI味前的原稿，便于回滚 */
  backup(input: { bookId: string; chapterId: string; chapterNo: number; content: string }): void {
    runRaw('DELETE FROM deai_backups WHERE chapter_id=?', [input.chapterId])
    runRaw(
      'INSERT INTO deai_backups(id,book_id,chapter_id,chapter_no,content,created_at) VALUES(?,?,?,?,?,?)',
      [newId('db_'), input.bookId, input.chapterId, input.chapterNo, input.content, now()]
    )
  },

  /** 取最近一次备份（用于回滚） */
  getBackup(chapterId: string): { content: string; createdAt: number } | null {
    const r = getRaw<{ content: string; created_at: number }>(
      'SELECT content, created_at FROM deai_backups WHERE chapter_id=? ORDER BY created_at DESC LIMIT 1',
      [chapterId]
    )
    return r ? { content: r.content, createdAt: r.created_at } : null
  },

  /** 章节被删除时，它的原稿备份也一并删除 */
  removeBackup(chapterId: string): void {
    runRaw('DELETE FROM deai_backups WHERE chapter_id=?', [chapterId])
  },

  /** 该章是否已处理过 */
  isDone(chapterId: string): boolean {
    const r = getRaw<{ d: number }>('SELECT deai_done_at AS d FROM chapters WHERE id=?', [chapterId])
    return Number(r?.d || 0) > 0
  },

  /** 列出本书里还没去AI味、且有正文的章节 */
  pendingChapters(bookId: string): { id: string; chapterNo: number; title: string }[] {
    return allRaw<{ id: string; chapter_no: number; title: string }>(
      "SELECT id, chapter_no, title FROM chapters WHERE book_id=? AND deai_done_at=0 AND content <> '' AND status <> 'planned' ORDER BY chapter_no ASC",
      [bookId]
    ).map((r) => ({ id: r.id, chapterNo: r.chapter_no, title: r.title }))
  }
}

/* ----------------------------- 设定库 ----------------------------- */

interface BibleRow {
  id: string
  book_id: string
  kind: string
  name: string
  content: string
  state: string
  importance: number
  locked: number
  updated_at: number
  last_chapter_no: number
  last_seen_chapter_no?: number
}

function mapBible(r: BibleRow): BibleEntry {
  return {
    id: r.id,
    bookId: r.book_id,
    kind: r.kind as BibleKind,
    name: r.name,
    content: r.content,
    state: j<Record<string, unknown>>(r.state, {}),
    importance: r.importance,
    locked: r.locked === 1,
    updatedAt: r.updated_at,
    lastChapterNo: r.last_chapter_no,
    lastSeenChapterNo: Number(r.last_seen_chapter_no || 0)
  }
}

export const bibleRepo = {
  list(bookId: string): BibleEntry[] {
    return allRaw<BibleRow>(
      'SELECT * FROM bible_entries WHERE book_id=? ORDER BY importance DESC, kind ASC, name ASC',
      [bookId]
    ).map(mapBible)
  },
  byKind(bookId: string, kind: BibleKind): BibleEntry[] {
    return allRaw<BibleRow>('SELECT * FROM bible_entries WHERE book_id=? AND kind=? ORDER BY importance DESC', [
      bookId,
      kind
    ]).map(mapBible)
  },
  getByName(bookId: string, name: string): BibleEntry | null {
    const r = getRaw<BibleRow>('SELECT * FROM bible_entries WHERE book_id=? AND name=? LIMIT 1', [bookId, name])
    return r ? mapBible(r) : null
  },
  upsert(input: {
    id?: string
    bookId: string
    kind: BibleKind
    name: string
    content: string
    state?: Record<string, unknown>
    importance?: number
    locked?: boolean
    lastChapterNo?: number
  }): string {
    const existed = input.id
      ? getRaw<BibleRow>('SELECT * FROM bible_entries WHERE id=?', [input.id])
      : getRaw<BibleRow>('SELECT * FROM bible_entries WHERE book_id=? AND name=? AND kind=? LIMIT 1', [
          input.bookId,
          input.name,
          input.kind
        ])
    const t = now()
    if (existed) {
      const mergedState = { ...j<Record<string, unknown>>(existed.state, {}), ...(input.state || {}) }
      runRaw(
        `UPDATE bible_entries SET kind=?, name=?, content=?, state=?, importance=?, locked=?, updated_at=?, last_chapter_no=? WHERE id=?`,
        [
          input.kind,
          input.name,
          input.content ?? existed.content,
          JSON.stringify(mergedState),
          input.importance ?? existed.importance,
          (input.locked ?? existed.locked === 1) ? 1 : 0,
          t,
          input.lastChapterNo ?? existed.last_chapter_no,
          existed.id
        ]
      )
      return existed.id
    }
    const id = input.id || newId('bb_')
    runRaw(
      `INSERT INTO bible_entries(id,book_id,kind,name,content,state,importance,locked,updated_at,last_chapter_no)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        input.bookId,
        input.kind,
        input.name,
        input.content,
        JSON.stringify(input.state || {}),
        input.importance ?? 3,
        input.locked ? 1 : 0,
        t,
        input.lastChapterNo ?? 0
      ]
    )
    return id
  },
  remove(id: string): void {
    runRaw('DELETE FROM bible_entries WHERE id=?', [id])
  },
  /** 记下一条设定最后一次出场的章号（只会在更大的章号时更新） */
  markSeen(id: string, chapterNo: number): void {
    runRaw('UPDATE bible_entries SET last_seen_chapter_no=? WHERE id=? AND last_seen_chapter_no<?', [chapterNo, id, chapterNo])
  },
  clear(bookId: string): void {
    runRaw('DELETE FROM bible_entries WHERE book_id=?', [bookId])
  }
}

/* ----------------------------- 大纲 ----------------------------- */

interface OutlineRow {
  id: string
  book_id: string
  level: string
  seq: number
  parent_seq: number
  title: string
  goal: string
  beats: string
  status: string
}

function mapOutline(r: OutlineRow): OutlineNode {
  return {
    id: r.id,
    bookId: r.book_id,
    level: r.level as OutlineNode['level'],
    seq: r.seq,
    parentSeq: r.parent_seq,
    title: r.title,
    goal: r.goal,
    beats: j<string[]>(r.beats, []),
    status: r.status as OutlineNode['status']
  }
}

export const outlineRepo = {
  list(bookId: string): OutlineNode[] {
    return allRaw<OutlineRow>('SELECT * FROM outline_nodes WHERE book_id=? ORDER BY level DESC, seq ASC', [
      bookId
    ]).map(mapOutline)
  },
  volumes(bookId: string): OutlineNode[] {
    return allRaw<OutlineRow>("SELECT * FROM outline_nodes WHERE book_id=? AND level='volume' ORDER BY seq ASC", [
      bookId
    ]).map(mapOutline)
  },
  chapters(bookId: string): OutlineNode[] {
    return allRaw<OutlineRow>("SELECT * FROM outline_nodes WHERE book_id=? AND level='chapter' ORDER BY seq ASC", [
      bookId
    ]).map(mapOutline)
  },
  replaceLevel(bookId: string, level: OutlineNode['level'], nodes: Omit<OutlineNode, 'id' | 'bookId' | 'level'>[]): void {
    runRaw('DELETE FROM outline_nodes WHERE book_id=? AND level=?', [bookId, level])
    for (const n of nodes) {
      runRaw(
        'INSERT INTO outline_nodes(id,book_id,level,seq,parent_seq,title,goal,beats,status) VALUES(?,?,?,?,?,?,?,?,?)',
        [newId('ol_'), bookId, level, n.seq, n.parentSeq ?? 0, n.title, n.goal, JSON.stringify(n.beats || []), n.status || 'pending']
      )
    }
  },
  upsertChapter(n: Omit<OutlineNode, 'id' | 'bookId' | 'level'> & { bookId: string }): void {
    const existed = getRaw<OutlineRow>(
      "SELECT * FROM outline_nodes WHERE book_id=? AND level='chapter' AND seq=?",
      [n.bookId, n.seq]
    )
    if (existed) {
      runRaw('UPDATE outline_nodes SET parent_seq=?, title=?, goal=?, beats=?, status=? WHERE id=?', [
        n.parentSeq ?? existed.parent_seq,
        n.title,
        n.goal,
        JSON.stringify(n.beats || []),
        n.status || existed.status,
        existed.id
      ])
    } else {
      runRaw(
        'INSERT INTO outline_nodes(id,book_id,level,seq,parent_seq,title,goal,beats,status) VALUES(?,?,?,?,?,?,?,?,?)',
        [newId('ol_'), n.bookId, 'chapter', n.seq, n.parentSeq ?? 0, n.title, n.goal, JSON.stringify(n.beats || []), n.status || 'pending']
      )
    }
  },
  setStatus(bookId: string, level: OutlineNode['level'], seq: number, status: OutlineNode['status']): void {
    runRaw('UPDATE outline_nodes SET status=? WHERE book_id=? AND level=? AND seq=?', [status, bookId, level, seq])
  }
}

/* ----------------------------- 伏笔台账 ----------------------------- */

interface FsRow {
  id: string
  book_id: string
  name: string
  note: string
  planted_chapter_no: number
  resolve_by_chapter_no: number
  status: string
  kind?: string
  updated_at: number
}

function mapFs(r: FsRow): Foreshadowing {
  return {
    id: r.id,
    bookId: r.book_id,
    name: r.name,
    note: r.note,
    plantedChapterNo: r.planted_chapter_no,
    resolveByChapterNo: r.resolve_by_chapter_no,
    status: r.status as Foreshadowing['status'],
    kind: (r.kind || '') as Foreshadowing['kind'],
    updatedAt: r.updated_at
  }
}

export const foreshadowRepo = {
  list(bookId: string): Foreshadowing[] {
    return allRaw<FsRow>('SELECT * FROM foreshadowing WHERE book_id=? ORDER BY planted_chapter_no ASC', [bookId]).map(mapFs)
  },
  open(bookId: string): Foreshadowing[] {
    return allRaw<FsRow>("SELECT * FROM foreshadowing WHERE book_id=? AND status='open' ORDER BY resolve_by_chapter_no ASC", [
      bookId
    ]).map(mapFs)
  },
  upsert(input: {
    id?: string
    bookId: string
    name: string
    note?: string
    plantedChapterNo?: number
    resolveByChapterNo?: number
    status?: Foreshadowing['status']
    kind?: Foreshadowing['kind'] | ''
  }): string {
    const existed = input.id
      ? getRaw<FsRow>('SELECT * FROM foreshadowing WHERE id=?', [input.id])
      : getRaw<FsRow>('SELECT * FROM foreshadowing WHERE book_id=? AND name=? LIMIT 1', [input.bookId, input.name])
    if (existed) {
      // 同一条伏笔被再次登记时：保留最早的埋设章节和原有说明，不要用后来的章节覆盖；
      // 已经回收或放弃的伏笔，也不因为被再次提到就重新变成"未回收"
      const firstPlanted = Math.min(input.plantedChapterNo ?? existed.planted_chapter_no, existed.planted_chapter_no || Infinity)
      runRaw(
        'UPDATE foreshadowing SET name=?, note=?, planted_chapter_no=?, resolve_by_chapter_no=?, status=?, kind=?, updated_at=? WHERE id=?',
        [
          input.name,
          existed.note || input.note || '',
          firstPlanted,
          input.resolveByChapterNo ?? existed.resolve_by_chapter_no,
          existed.status === 'open' ? input.status || existed.status : existed.status,
          input.kind || existed.kind || '',
          now(),
          existed.id
        ]
      )
      return existed.id
    }
    const id = input.id || newId('fs_')
    runRaw(
      'INSERT INTO foreshadowing(id,book_id,name,note,planted_chapter_no,resolve_by_chapter_no,status,kind,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [
        id,
        input.bookId,
        input.name,
        input.note || '',
        input.plantedChapterNo ?? 0,
        input.resolveByChapterNo ?? 0,
        input.status || 'open',
        input.kind || '',
        now()
      ]
    )
    return id
  },
  resolve(bookId: string, name: string): void {
    runRaw("UPDATE foreshadowing SET status='resolved', updated_at=? WHERE book_id=? AND name=?", [now(), bookId, name])
  },
  remove(id: string): void {
    runRaw('DELETE FROM foreshadowing WHERE id=?', [id])
  }
}

/* ----------------------------- 卷摘要 ----------------------------- */

export const volumeSummaryRepo = {
  list(bookId: string): VolumeSummary[] {
    return allRaw<{ volume_no: number; content: string; updated_at: number }>(
      'SELECT * FROM volume_summaries WHERE book_id=? ORDER BY volume_no ASC',
      [bookId]
    ).map((r) => ({ volumeNo: r.volume_no, content: r.content, updatedAt: r.updated_at }))
  },
  put(bookId: string, volumeNo: number, content: string): void {
    runRaw(
      'INSERT INTO volume_summaries(book_id,volume_no,content,updated_at) VALUES(?,?,?,?) ON CONFLICT(book_id,volume_no) DO UPDATE SET content=excluded.content, updated_at=excluded.updated_at',
      [bookId, volumeNo, content, now()]
    )
  }
}

/* ----------------------------- 向量 ----------------------------- */

export interface EmbeddingRow {
  id: string
  refType: string
  refId: string
  chunkIndex: number
  text: string
  vec: Float32Array
  dim: number
}

export const embeddingRepo = {
  insertMany(
    bookId: string,
    items: { refType: string; refId: string; chunkIndex: number; text: string; vec: Float32Array }[]
  ): void {
    for (const it of items) {
      const buf = Buffer.from(it.vec.buffer, it.vec.byteOffset, it.vec.byteLength)
      runRaw(
        'INSERT INTO embeddings(id,book_id,ref_type,ref_id,chunk_index,text,vec,dim,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
        [newId('em_'), bookId, it.refType, it.refId, it.chunkIndex, it.text, new Uint8Array(buf), it.vec.length, now()]
      )
    }
  },
  list(bookId: string): EmbeddingRow[] {
    return allRaw<{
      id: string
      ref_type: string
      ref_id: string
      chunk_index: number
      text: string
      vec: Uint8Array
      dim: number
    }>('SELECT * FROM embeddings WHERE book_id=?', [bookId]).map((r) => ({
      id: r.id,
      refType: r.ref_type,
      refId: r.ref_id,
      chunkIndex: r.chunk_index,
      text: r.text,
      vec: new Float32Array(r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength)),
      dim: r.dim
    }))
  },
  count(bookId: string): number {
    return Number(getRaw<{ c: number }>('SELECT COUNT(*) AS c FROM embeddings WHERE book_id=?', [bookId])?.c || 0)
  },
  deleteByRef(bookId: string, refType: string, refId: string): void {
    runRaw('DELETE FROM embeddings WHERE book_id=? AND ref_type=? AND ref_id=?', [bookId, refType, refId])
  },
  clear(bookId: string): void {
    runRaw('DELETE FROM embeddings WHERE book_id=?', [bookId])
  }
}

/* ----------------------------- 长期记忆 ----------------------------- */

export const memoryRepo = {
  list(bookId: string): { id: string; kind: string; content: string; importance: number; createdAt: number }[] {
    return allRaw<{ id: string; kind: string; content: string; importance: number; created_at: number }>(
      'SELECT * FROM memories WHERE book_id=? ORDER BY importance DESC, created_at DESC',
      [bookId]
    ).map((r) => ({ id: r.id, kind: r.kind, content: r.content, importance: r.importance, createdAt: r.created_at }))
  },
  /** chapterNo：这条记忆出自哪一章（事实用）。同一章重新写摘要时按它来替换 */
  add(bookId: string, kind: string, content: string, importance = 3, chapterNo = 0): void {
    runRaw('INSERT INTO memories(id,book_id,kind,content,importance,chapter_no,created_at) VALUES(?,?,?,?,?,?,?)', [
      newId('mm_'),
      bookId,
      kind,
      content,
      importance,
      chapterNo,
      now()
    ])
  },
  remove(id: string): void {
    runRaw('DELETE FROM memories WHERE id=?', [id])
  },
  /** 删掉某一章记下的全部事实（这一章重新写摘要之前调用） */
  removeFactsOfChapter(bookId: string, chapterNo: number): void {
    runRaw("DELETE FROM memories WHERE book_id=? AND kind='fact' AND chapter_no=?", [bookId, chapterNo])
  },
  /** 既定事实：最近记下的若干条（新的在前）和总数，界面用 */
  factsPage(bookId: string, limit = 200): { total: number; items: { id: string; content: string; chapterNo: number }[] } {
    const total = Number(getRaw<{ n: number }>("SELECT COUNT(*) AS n FROM memories WHERE book_id=? AND kind='fact'", [bookId])?.n || 0)
    const items = allRaw<{ id: string; content: string; chapter_no: number }>(
      "SELECT id, content, chapter_no FROM memories WHERE book_id=? AND kind='fact' ORDER BY created_at DESC LIMIT ?",
      [bookId, limit]
    ).map((r) => ({ id: r.id, content: r.content, chapterNo: r.chapter_no || 0 }))
    return { total, items }
  },
  /** 删掉一条记错的事实 */
  removeFact(id: string): void {
    runRaw("DELETE FROM memories WHERE id=? AND kind='fact'", [id])
  },
  /** 审校记下的备注（哪一章审出了什么问题），新的在前 */
  reviewNotes(bookId: string): { id: string; content: string; createdAt: number }[] {
    return allRaw<{ id: string; content: string; created_at: number }>(
      "SELECT id, content, created_at FROM memories WHERE book_id=? AND kind='review' ORDER BY created_at DESC",
      [bookId]
    ).map((r) => ({ id: r.id, content: r.content, createdAt: r.created_at }))
  },

  /**
   * 取「既定事实」用于写作上下文。
   * 旧逻辑用 importance DESC 取前 24 条，但事实的 importance 都相同，
   * 等于只拿最新的 24 条 —— 第 50 章埋的关键事实会被第 200 章的新事实挤掉。
   * 这里改成「保留每条事实，但同一条内容不重复」，并按最近出现排序。
   */
  facts(bookId: string, limit = 40): { content: string; createdAt: number }[] {
    const rows = allRaw<{ content: string; created_at: number }>(
      "SELECT content, MAX(created_at) AS created_at FROM memories WHERE book_id=? AND kind='fact' GROUP BY content ORDER BY created_at DESC LIMIT ?",
      [bookId, limit]
    )
    return rows.map((r) => ({ content: r.content, createdAt: r.created_at }))
  },

  /** 这本书的全部"既定事实"，文字原样取出。保存新事实前用它来判断是不是重复 */
  listFacts(bookId: string): string[] {
    return allRaw<{ content: string }>("SELECT content FROM memories WHERE book_id=? AND kind='fact'", [bookId]).map(
      (r) => r.content
    )
  },

  /**
   * 挑「既定事实」进上下文。
   * 长篇写久了会有上千条事实，只取最新会把早期的世界基石挤掉。
   * 策略：一半给「和本章相关」的，一半留给「最早出现」的（早期通常是世界观/身份设定）。
   */
  factsRelevant(bookId: string, query: string, limit = 40): { content: string; createdAt: number }[] {
    const rows = allRaw<{ content: string; created_at: number }>(
      "SELECT content, MIN(created_at) AS created_at FROM memories WHERE book_id=? AND kind='fact' GROUP BY content ORDER BY created_at ASC",
      [bookId]
    ).map((r) => ({ content: r.content, createdAt: r.created_at }))
    if (!rows.length) return []

    const terms = Array.from(new Set((query.match(/[\u4e00-\u9fff]{2,4}/g) || []).filter((w) => w.length >= 2)))
    const half = Math.max(4, Math.floor(limit / 2))

    // 一半：和本章相关的（命中查询关键词多的优先）
    const relevant = terms.length
      ? rows
          .map((r) => {
            let hits = 0
            for (const term of terms) if (r.content.includes(term)) hits++
            return { ...r, hits }
          })
          .filter((r) => r.hits > 0)
          .sort((a, b) => b.hits - a.hits)
          .slice(0, half)
          .map((r) => ({ content: r.content, createdAt: r.createdAt }))
      : []

    // 另一半：最早出现的事实（世界观、主角身份等基石）
    const foundational = rows.slice(0, half)

    const merged: { content: string; createdAt: number }[] = []
    const seen = new Set<string>()
    for (const r of [...foundational, ...relevant]) {
      if (seen.has(r.content)) continue
      seen.add(r.content)
      merged.push(r)
    }
    // 还空着就用最新的补满
    if (merged.length < limit) {
      const latest = [...rows].reverse()
      for (const r of latest) {
        if (merged.length >= limit) break
        if (seen.has(r.content)) continue
        seen.add(r.content)
        merged.push(r)
      }
    }
    return merged.slice(0, limit)
  },

  /** 事实总数（用于容量提示） */
  factCount(bookId: string): number {
    return Number(
      getRaw<{ c: number }>("SELECT COUNT(*) AS c FROM memories WHERE book_id=? AND kind='fact'", [bookId])?.c || 0
    )
  },

  /** 清理重复事实（同一内容只保留一条） */
  dedupeFacts(bookId: string): number {
    const before = memoryRepo.factCount(bookId)
    runRaw(
      "DELETE FROM memories WHERE book_id=? AND kind='fact' AND id NOT IN (SELECT MIN(id) FROM memories WHERE book_id=? AND kind='fact' GROUP BY content)",
      [bookId, bookId]
    )
    return before - memoryRepo.factCount(bookId)
  }
}

/* ----------------------------- 审校问题 ----------------------------- */

/** 一条审校问题在库里的样子 */
export interface ReviewIssueRow {
  id: string
  bookId: string
  chapterNo: number
  type: string
  severity: string
  description: string
  /** open：还没解决；closed：审校复核后关掉的，审校以后又报它会重新打开；resolved：用户手动标为已处理 */
  status: 'open' | 'closed' | 'resolved'
  /** 发现这个问题时正文的指纹 */
  contentSig: string
  /** 最近一次确认它仍然存在时正文的指纹 */
  lastSeenSig: string
  createdAt: number
  updatedAt: number
}

/**
 * 把一句问题描述整理成用来比较的样子：去掉空白和全部标点
 */
export function issueKey(text: string): string {
  return String(text || '').replace(/[\s\p{P}\p{S}]/gu, '')
}

/**
 * 两句问题描述说的是不是同一个问题。
 *
 * 审校会把一章读两遍，同一个问题两遍的描述常常只差一点：一个标点、多一个"了"或少一个"落"
 * （"拖慢了结尾段落"和"拖慢结尾段"）。逐字比较会把它们当成两个问题，同一个问题就被记了两条。
 * 这里按"相同的字占多少"来判断：按顺序能对上的字达到较短一句的八成，就是同一个问题。
 * 六个字以下的短句不按比例判断（碰巧相同的太多）；六到十一个字的短句要求几乎一样（九成），
 * 免得把"结尾变成那张"和"结尾变成那堆纸"这种短而不同的两句并成一条。
 * 开头相同、结尾不同的两句（"结尾变成那张"和"结尾变成那堆纸"）相同比例低，仍然是两个问题
 */
export function sameIssue(a: string, b: string): boolean {
  const x = issueKey(plainIssueDescription(a)), y = issueKey(plainIssueDescription(b))
  if (!x || !y) return false
  if (x === y) return true
  const short = Math.min(x.length, y.length)
  // 太短的句子（6 个字以下）不按比例判断：碰巧相同的太多
  if (short < 6) return false
  // 最长的公共部分（按顺序、可以不连续）
  let prev = new Array(y.length + 1).fill(0)
  for (let i = 1; i <= x.length; i++) {
    const cur = [0]
    for (let j = 1; j <= y.length; j++) {
      cur[j] = x[i - 1] === y[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1])
    }
    prev = cur
  }
  const ratio = prev[y.length] / short
  // 长句（12 字及以上）八成相同就算同一条；短句（6~11 字）字数少，要求九成相同才算
  if (ratio >= (short < 12 ? 0.9 : 0.8)) return true
  // 同一个问题换一种说法再报一遍时，按顺序对得上的字可能不到八成，但"复印件""存折"这些人名、物件名会反复出现。
  // 长句再比一比相邻两字相同的占多少：两句合起来四成以上相同，也算同一条
  return short >= 12 && bigramOverlap(x, y) >= 0.4
}

/**
 * 两句里相邻两个字相同的地方占多少（0~1）：两句完全一样时是 1，一处相同的字都没有时是 0
 */
function bigramOverlap(x: string, y: string): number {
  const counts = new Map<string, number>()
  for (let i = 0; i + 1 < x.length; i++) {
    const pair = x.slice(i, i + 2)
    counts.set(pair, (counts.get(pair) || 0) + 1)
  }
  let same = 0
  let yPairs = 0
  for (let i = 0; i + 1 < y.length; i++) {
    yPairs++
    const pair = y.slice(i, i + 2)
    const left = counts.get(pair) || 0
    if (left > 0) {
      same++
      counts.set(pair, left - 1)
    }
  }
  const xPairs = Math.max(0, x.length - 1)
  return xPairs + yPairs ? (2 * same) / (xPairs + yPairs) : 0
}

/**
 * 正文指纹：对整段正文（去掉空白）算的一个校验值，加上长度。
 * 只用来判断"正文和上次审校时比有没有改过"。改了一个字、一个数字都会不同；
 * 只改空格和换行不算改过。不要求防碰撞，只要正文不同值就不同。
 */
export function contentSignature(content: string): string {
  const body = String(content || '').replace(/\s+/g, '')
  // 两个整数滚动计算，任何一个字不同结果都会不同
  let a = 5381
  let b = 0x1505
  for (let i = 0; i < body.length; i++) {
    const c = body.charCodeAt(i)
    a = ((a * 33) ^ c) >>> 0
    b = ((b * 31) + c) >>> 0
  }
  return `${body.length}:${a.toString(36)}:${b.toString(36)}`
}

export const reviewIssueRepo = {
  /** 某一章还没解决的问题，旧的在前 */
  open(bookId: string, chapterNo: number): ReviewIssueRow[] {
    return allRaw<IssueRow>(
      "SELECT * FROM review_issues WHERE book_id=? AND chapter_no=? AND status='open' ORDER BY created_at ASC",
      [bookId, chapterNo]
    ).map(mapIssue)
  },
  /** 一本书所有还没解决的问题，按章号排 */
  openOfBook(bookId: string): ReviewIssueRow[] {
    return allRaw<IssueRow>("SELECT * FROM review_issues WHERE book_id=? AND status='open' ORDER BY chapter_no ASC, created_at ASC", [
      bookId
    ]).map(mapIssue)
  },
  /**
   * 记下这一章一次审校的结果，返回这一章现在还没解决的问题。
   *
   * sig 是这次审校的正文指纹。previous 是这次审校之前留下的问题；links 说明这次清单里的哪一条
   * 对应之前的哪一条（同一个问题，说法可能不同，由审校模型指认）：
   * - 对上了的：不新增，更新那一条旧问题（描述换成最新的说法）
   * - 没对上的每一条：当作新问题记下
   * - 之前的某一条没有被任何一条对上：正文没改过（指纹和上次一样）就保留，正文没动，问题不可能自己消失；
   *   正文改过就标为已解决
   *
   * 用户手动标为已处理的问题不会因为审校又提了一次就重新打开。
   */
  keep(bookId: string, chapterNo: number, sig: string, found: ConsistencyIssue[], previous: ReviewIssueRow[], links: Map<string, ReviewIssueRow>): ReviewIssueRow[] {
    const t = now()
    const rows = allRaw<IssueRow>('SELECT * FROM review_issues WHERE book_id=? AND chapter_no=?', [bookId, chapterNo]).map(mapIssue)
    const byId = new Map<string, ReviewIssueRow>()
    for (const row of rows) byId.set(row.id, row)
    // 之前的问题按 id 找当前的记录（传进来的是审校开始时读出的快照）
    const openBefore = previous.map((p) => byId.get(p.id)).filter((row): row is ReviewIssueRow => !!row && row.status === 'open')

    // 这次清单里的每一条
    const used = new Set<string>()
    // 这次已经记下的描述：清单里前后两条说的是同一个问题时，不能记成两条
    const filedNow: string[] = []
    for (const issue of found) {
      // 审校模型这次给的原始说法：links 是按它建的（"这条对应上次哪一条"的指认），要先拿它去查
      const raw = String(issue?.description || '').trim()
      // 只记问题本身。审校常在描述里带一句"上次指出的""原样保留"，那是它对照当时的正文说的；
      // 原样存下来、下次又交给它看，会让它顺着这句话把已经改好的地方再报一遍
      const description = plainIssueDescription(raw)
      if (!description) continue
      // 这一条和这次清单里前面已经记下的某一条是同一个问题：不重复记
      if (filedNow.some((d) => sameIssue(d, description))) continue
      filedNow.push(description)
      // 这条问题对应已有的哪一条：先看审校模型的指认（按原始说法查），再看已有的问题里有没有同一个
      const linked = links.get(raw) ?? links.get(description)
      const current = (linked ? byId.get(linked.id) : undefined) ?? rows.find((row) => sameIssue(row.description, description))
      if (current && current.status === 'open') {
        used.add(current.id)
        runRaw('UPDATE review_issues SET type=?, severity=?, description=?, last_seen_sig=?, updated_at=? WHERE id=?', [
          String(issue.type || current.type),
          String(issue.severity || current.severity),
          description,
          sig,
          t,
          current.id
        ])
        current.description = description
        current.lastSeenSig = sig
        current.updatedAt = t
        continue
      }
      // 已有的那一条是审校自己关掉的（不是用户手动标为已处理的）：审校现在又报了它，重新打开
      if (current && current.status === 'closed') {
        used.add(current.id)
        runRaw("UPDATE review_issues SET status='open', type=?, severity=?, description=?, last_seen_sig=?, updated_at=? WHERE id=?", [
          String(issue.type || current.type),
          String(issue.severity || current.severity),
          description,
          sig,
          t,
          current.id
        ])
        continue
      }
      // 已有的那一条是用户手动标为已处理的：不重新打开，也不新增
      if (current && current.status === 'resolved') continue
      const id = newId('ri_')
      runRaw(
        'INSERT INTO review_issues(id,book_id,chapter_no,type,severity,description,status,content_sig,last_seen_sig,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        [id, bookId, chapterNo, String(issue.type || 'logic'), String(issue.severity || 'medium'), description, 'open', sig, sig, t, t]
      )
      used.add(id)
    }

    // 之前的问题，这次没有任何一条对上它
    for (const row of openBefore) {
      if (used.has(row.id)) continue
      if (sig === row.lastSeenSig) {
        runRaw('UPDATE review_issues SET updated_at=? WHERE id=?', [t, row.id])
      } else {
        // 审校自己关掉的记为 closed，和用户手动标为已处理的（resolved）分开：审校以后又报了它，要能重新打开
        runRaw("UPDATE review_issues SET status='closed', updated_at=? WHERE id=?", [t, row.id])
      }
    }
    return this.open(bookId, chapterNo)
  },
  /** 用户手动把一个问题标为已处理 */
  resolve(id: string): void {
    runRaw("UPDATE review_issues SET status='resolved', updated_at=? WHERE id=?", [now(), id])
  },
  /** 用户重新打开一个问题 */
  reopen(id: string): void {
    runRaw("UPDATE review_issues SET status='open', updated_at=? WHERE id=?", [now(), id])
  },
  /** 删掉一本书的全部审校问题（删除书籍时用） */
  clear(bookId: string): void {
    runRaw('DELETE FROM review_issues WHERE book_id=?', [bookId])
  }
}

type IssueRow = Record<string, unknown>

function mapIssue(r: IssueRow): ReviewIssueRow {
  return {
    id: String(r.id),
    bookId: String(r.book_id),
    chapterNo: Number(r.chapter_no || 0),
    type: String(r.type || 'logic'),
    severity: String(r.severity || 'medium'),
    description: String(r.description || ''),
    status: r.status === 'resolved' ? 'resolved' : r.status === 'closed' ? 'closed' : 'open',
    contentSig: String(r.content_sig || ''),
    lastSeenSig: String(r.last_seen_sig || ''),
    createdAt: Number(r.created_at || 0),
    updatedAt: Number(r.updated_at || 0)
  }
}

/* ----------------------------- 发布 ----------------------------- */

export const publishRepo = {
  get(id: string): PublishJob | null {
    const r = getRaw<{
      id: string
      book_id: string
      chapter_id: string
      platform: string
      status: string
      payload: string
      result: string | null
      error: string
      created_at: number
      updated_at: number
    }>('SELECT * FROM publish_jobs WHERE id=?', [id])
    if (!r) return null
    return {
      id: r.id,
      bookId: r.book_id,
      chapterId: r.chapter_id,
      platform: 'fanqie',
      status: r.status as PublishJob['status'],
      payload: j<Record<string, unknown>>(r.payload, {}),
      result: r.result ? j<Record<string, unknown>>(r.result, {}) : null,
      error: r.error,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }
  },
  list(bookId: string): PublishJob[] {
    return allRaw<{
      id: string
      book_id: string
      chapter_id: string
      platform: string
      status: string
      payload: string
      result: string | null
      error: string
      created_at: number
      updated_at: number
    }>('SELECT * FROM publish_jobs WHERE book_id=? ORDER BY created_at DESC', [bookId]).map((r) => ({
      id: r.id,
      bookId: r.book_id,
      chapterId: r.chapter_id,
      platform: 'fanqie',
      status: r.status as PublishJob['status'],
      payload: j<Record<string, unknown>>(r.payload, {}),
      result: r.result ? j<Record<string, unknown>>(r.result, {}) : null,
      error: r.error,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }))
  },
  create(bookId: string, chapterId: string, payload: Record<string, unknown>): string {
    const id = newId('pj_')
    runRaw(
      'INSERT INTO publish_jobs(id,book_id,chapter_id,platform,status,payload,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [id, bookId, chapterId, 'fanqie', 'pending', JSON.stringify(payload), '', now(), now()]
    )
    return id
  },
  update(id: string, status: PublishJob['status'], result: Record<string, unknown> | null, error = ''): void {
    runRaw('UPDATE publish_jobs SET status=?, result=?, error=?, updated_at=? WHERE id=?', [
      status,
      result ? JSON.stringify(result) : null,
      error,
      now(),
      id
    ])
  }
}

/* ----------------------------- 抓包模板 ----------------------------- */

export const captureRepo = {
  list(): CapturedRequest[] {
    return allRaw<{
      id: string
      name: string
      method: string
      url: string
      headers: string
      body: string
      content_type: string
      role: string
      created_at: number
    }>('SELECT * FROM captured_requests ORDER BY created_at DESC').map((r) => ({
      id: r.id,
      name: r.name,
      method: r.method,
      url: r.url,
      headers: j<Record<string, string>>(r.headers, {}),
      body: r.body,
      contentType: r.content_type,
      role: r.role as CapturedRequest['role'],
      createdAt: r.created_at
    }))
  },
  add(input: Omit<CapturedRequest, 'id' | 'createdAt'>): string {
    const id = newId('cr_')
    runRaw(
      'INSERT INTO captured_requests(id,name,method,url,headers,body,content_type,role,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [id, input.name, input.method, input.url, JSON.stringify(input.headers), input.body, input.contentType, input.role, now()]
    )
    return id
  },
  setRole(id: string, role: CapturedRequest['role']): void {
    runRaw('UPDATE captured_requests SET role=? WHERE id=?', [role, id])
  },
  rename(id: string, name: string): void {
    runRaw('UPDATE captured_requests SET name=? WHERE id=?', [name, id])
  },
  updateBody(id: string, body: string): void {
    runRaw('UPDATE captured_requests SET body=? WHERE id=?', [body, id])
  },
  remove(id: string): void {
    runRaw('DELETE FROM captured_requests WHERE id=?', [id])
  },
  clear(): void {
    runRaw('DELETE FROM captured_requests')
  }
}

/* ----------------------------- 供应商配置 ----------------------------- */

const EMPTY_MODELS: ModelSettings['models'] = {
  default: '',
  planner: '',
  writer: '',
  summarizer: '',
  judge: '',
  embedding: '',
  image: ''
}

interface ProviderRow {
  id: string
  name: string
  base_url: string
  api_key: string
  models: string
  temperature: number
  max_tokens: number
  extra_headers: string
  preset: string
  api_format?: string
  fetched_models?: string
  created_at: number
  updated_at: number
}

function mapProvider(r: ProviderRow): ProviderProfile {
  return {
    id: r.id,
    name: r.name,
    baseUrl: r.base_url,
    apiKey: decryptSecret(r.api_key),
    // models 那个 JSON 里除了模型分工，还存着各模型的思考强度和各模型的能力
    models: { ...EMPTY_MODELS, ...j<Partial<ProviderProfile['models']>>(r.models, {}) },
    temperature: r.temperature,
    maxTokens: r.max_tokens,
    extraHeaders: r.extra_headers,
    preset: r.preset,
    apiFormat: r.api_format === 'anthropic' ? 'anthropic' : 'openai',
    fetchedModels: j<string[]>(r.fetched_models || '[]', []),
    active: false,
    createdAt: r.created_at,
    updatedAt: r.updated_at
  }
}

export const providerRepo = {
  list(): ProviderProfile[] {
    return allRaw<ProviderRow>('SELECT * FROM providers ORDER BY updated_at DESC, name ASC').map(mapProvider)
  },
  get(id: string): ProviderProfile | null {
    const r = getRaw<ProviderRow>('SELECT * FROM providers WHERE id=?', [id])
    return r ? mapProvider(r) : null
  },
  count(): number {
    return Number(getRaw<{ c: number }>('SELECT COUNT(*) AS c FROM providers')?.c || 0)
  },
  create(input: ProviderInput): string {
    const id = newId('pr_')
    const t = now()
    runRaw(
      `INSERT INTO providers(id,name,base_url,api_key,models,temperature,max_tokens,extra_headers,preset,api_format,fetched_models,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        input.name,
        input.baseUrl,
        encryptSecret(input.apiKey),
        JSON.stringify({ ...EMPTY_MODELS, ...input.models }),
        input.temperature,
        input.maxTokens,
        input.extraHeaders || '',
        input.preset || 'custom',
        input.apiFormat === 'anthropic' ? 'anthropic' : 'openai',
        JSON.stringify((input.fetchedModels || []).slice(0, 500)),
        t,
        t
      ]
    )
    return id
  },
  update(id: string, patch: Partial<ProviderInput>): void {
    const cur = getRaw<ProviderRow>('SELECT * FROM providers WHERE id=?', [id])
    if (!cur) throw new Error('供应商配置不存在')
    // models 那个 JSON 里除了模型分工，还存着各模型的思考强度（reasoningEfforts）和各模型的能力（modelAbilities）
    const models = patch.models
      ? JSON.stringify({
          ...EMPTY_MODELS,
          ...j<Partial<ProviderProfile['models']>>(cur.models, {}),
          ...patch.models,
          ...((patch.models.reasoningEfforts !== undefined || patch.models.modelAbilities !== undefined) && {
            reasoningEfforts: patch.models.reasoningEfforts ?? j<Partial<ProviderProfile['models']>>(cur.models, {}).reasoningEfforts,
            modelAbilities: patch.models.modelAbilities ?? j<Partial<ProviderProfile['models']>>(cur.models, {}).modelAbilities
          })
        })
      : cur.models
    const fetched = patch.fetchedModels
      ? JSON.stringify(patch.fetchedModels.slice(0, 500))
      : cur.fetched_models ?? '[]'
    runRaw(
      `UPDATE providers SET name=?, base_url=?, api_key=?, models=?, temperature=?, max_tokens=?, extra_headers=?, preset=?, api_format=?, fetched_models=?, updated_at=? WHERE id=?`,
      [
        patch.name ?? cur.name,
        patch.baseUrl ?? cur.base_url,
        patch.apiKey !== undefined ? encryptSecret(patch.apiKey) : cur.api_key,
        models,
        patch.temperature ?? cur.temperature,
        patch.maxTokens ?? cur.max_tokens,
        patch.extraHeaders ?? cur.extra_headers,
        patch.preset ?? cur.preset,
        (patch.apiFormat ?? (cur.api_format || 'openai')) === 'anthropic' ? 'anthropic' : 'openai',
        fetched,
        now(),
        id
      ]
    )
  },
  remove(id: string): void {
    runRaw('DELETE FROM providers WHERE id=?', [id])
  }
}

/* ----------------------------- 设置 ----------------------------- */

export const settingsRepo = {
  get<T>(key: string, fallback: T): T {
    const r = getRaw<{ value: string }>('SELECT value FROM settings WHERE key=?', [key])
    if (!r) return fallback
    return j<T>(r.value, fallback)
  },
  set(key: string, value: unknown): void {
    runRaw('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [
      key,
      JSON.stringify(value)
    ])
  },
  /** 删掉所有以某前缀开头的设置项，例如某本书的索引指纹 */
  removeByPrefix(prefix: string): void {
    runRaw('DELETE FROM settings WHERE key LIKE ? ESCAPE ?', [prefix.replace(/[\\%_]/g, (c) => `\\${c}`) + '%', '\\'])
  }
}
