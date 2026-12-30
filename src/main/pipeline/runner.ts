/**
 * 连续写作调度器：批量生成章节、暂停/继续、进度广播、按剧情完结判断收尾。
 * 单本串行执行（保证记忆按章推进），跨本排队。
 */
import { EventEmitter } from 'node:events'
import type { Chapter, ConsistencyIssue, EndingJudgement, PipelineEvent, PipelineStatus } from '@shared/types'
import { cleanNovelText, condenseToRange, countChars, isOverLong, writeChapter, rewriteChapter } from './chapterWriter'
import { chapterRepo, bookRepo, memoryRepo, outlineRepo, reviewIssueRepo, contentSignature } from '../db/repo'
import { buildChapterContext } from '../memory/context'
import { reviewOneChapter } from '../memory/memoryService'
import { persistNow } from '../db/database'
import { ensureChapterTitle, volumeOfChapter } from './bookForge'
import { judgeEnding } from './ending'

/** 一次连续写作时，每隔这么多章把前面没审完的章节补审一次 */
const REVIEW_EVERY = 10

export interface RunOptions {
  autoReview?: boolean
  consistencyCheck?: boolean
  /** 达到目标章数后，按剧情完成度判断是否收尾 */
  untilComplete?: boolean
}

export class WritingRunner extends EventEmitter {
  private ctrl: AbortController | null = null
  private paused = false
  private stopping = false
  private running = false
  private writeOneBookId: string | null = null
  private writeOneRequestedNo?: number
  private writeOneOpts: RunOptions = {}
  private status: PipelineStatus = {
    running: false,
    bookId: null,
    mode: null,
    current: 0,
    done: 0,
    total: 0,
    phase: '',
    message: '',
    error: '',
    startedAt: 0
  }

  getStatus(): PipelineStatus {
    return { ...this.status }
  }

  pause(): void {
    this.paused = true
    this.stopping = false
    this.ctrl?.abort()
    this.status.phase = 'paused'
    this.status.message = '已暂停'
    this.emitEvent('paused', '已暂停')
  }

  resume(): void {
    this.paused = false
  }

  stop(): void {
    this.paused = false
    this.stopping = true
    this.ctrl?.abort()
    this.status.phase = 'idle'
    this.status.message = '正在停止…'
    this.emitEvent('paused', '已停止')
  }

  isRunning(): boolean {
    return this.running
  }

  /** 某一章此刻是否正在由 AI 生成。返回 true 时，手动保存这一章会被 AI 的结果覆盖。 */
  isWritingChapter(bookId: string, chapterNo: number): boolean {
    return this.running && this.status.bookId === bookId && this.status.current === chapterNo
  }

  emitEvent(type: PipelineEvent['type'], message: string, extra: Record<string, unknown> = {}): void {
    const event: PipelineEvent = {
      type,
      bookId: this.status.bookId || undefined,
      chapterNo: this.status.current || undefined,
      phase: this.status.phase,
      message,
      progress: {
        current: this.status.current,
        total: this.status.total,
        done: this.status.done,
        streamedChars: this.status.streamedChars,
        wordsPerChapter: this.status.wordsPerChapter
      },
      at: Date.now(),
      ...extra
    }
    this.emit('event', event)
  }

  /**
   * 把写作过程中已生成的内容存为草稿，防止关闭软件或断网丢失。返回存下的字数（没存时为 0）。
   * 流式过程中每 6 秒调用一次；写作中断（断网、暂停、停止、出错）的那一刻也会调用一次。
   */
  private savePartial(bookId: string, chapterNo: number, full: string): number {
    try {
      const cleaned = cleanNovelText(full, chapterNo)
      // 刚开始写的几个字、或者清理后什么都不剩，不值得单独存一章
      if (cleaned.trim().length < 20) return 0
      const existing = chapterRepo.getByNo(bookId, chapterNo)
      // 这一章已经有完整正文（重写、修改过）：不能用半截草稿覆盖它
      if (existing && existing.content && existing.status !== 'planned') return 0
      // 内容比已存的草稿更长时才更新
      if (existing && existing.status === 'planned' && existing.content.length >= cleaned.length) return 0
      const { volumeNo } = volumeOfChapter(bookId, chapterNo)
      chapterRepo.upsert({
        bookId,
        chapterNo,
        volumeNo,
        title: existing?.title || ensureChapterTitle(bookId, chapterNo),
        content: cleaned,
        status: 'planned'
      })
      return cleaned.length
    } catch (err) {
      console.warn('[runner] 草稿保存失败', err)
      return 0
    }
  }

  /** 这次写作里已经重写过一遍的章节：每一章最多自动重写一次 */
  private rewritten = new Set<string>()

  /**
   * 收尾补审：写作过程中审校失败的章节（请求超时、限流、模型返回异常）在这里再审一遍。
   * 审出需要修的问题时会先自动修稿，修完再复审一遍；复审还有问题的，换一种改法再修一次、再复审一遍（每章最多修两次）。
   * 低等级的小问题同样要改，不放行。
   * 两次修改之后还有问题的（任何等级），把这一章重写一遍再补审一次（见 rewriteStuckChapters）；
   * 重写后仍有问题的保持「待审校」。
   */
  private async retryPendingReviews(bookId: string): Promise<number> {
    const book = bookRepo.get(bookId)
    if (!book) return 0
    let passed = 0
    this.status.phase = 'review'
    const count = chapterRepo.pendingReview(bookId).length
    if (!count) return 0
    this.emitEvent('log', `正在补审 ${count} 个未完成审校的章节…`)
    /** 这一轮里每章已经自动修过几次稿 */
    const fixRounds = new Map<string, number>()
    /** 每一章上一次修稿之前的正文 */
    const textBeforeFix = new Map<string, string>()
    /** 压缩过却没有压下来的正文（按内容记）：不再对同一份正文反复尝试 */
    const condensed = new Map<string, string>()
    // 最多三遍：第一遍审校并修稿；第二遍复审修过的章节，还有问题的再修一次；第三遍只复审，不再修。
    // 三遍之后还有问题的章节，在函数后半段重写一次
    for (let round = 0; round < 3; round++) {
      const pending = chapterRepo.pendingReview(bookId)
      let index = 0
      // 压缩之后 chapter 会换成压好的那一版，所以用 let
      for (let chapter of pending) {
        if (this.paused || this.stopping) break
        // 第二遍起只看修过稿的章节：第一遍没能修好的章节不再重复审
        if (round > 0 && !fixRounds.has(chapter.id)) continue
        index++
        // 补审可能发生在写作中途（每十章一次），要让人看到现在在审第几章、还剩几章，
        // 否则进度条会一直停在"第 N 章完成"，看起来像卡住了
        this.status.message = `补审第 ${chapter.chapterNo} 章（${index}/${pending.length}）`
        this.emitEvent('log', this.status.message)
        const ctrl = new AbortController()
        this.ctrl = ctrl
        const fixedCount = fixRounds.get(chapter.id) || 0
        // 这一章上一次修稿之前的正文：修过之后再复审时，告诉审校只复核改过的地方
        const textBefore = chapter.content
        // 自动修改会让正文变长：修改多半是补一句解释，每改一轮都可能长一点，几轮下来就超出了字数要求
        //（实测一章从 2694 字改到 3059 字）。每次复审之前先看篇幅：超过要求上限的先压回范围，再审压好的正文。
        // 压缩改变了大半正文时，随后的复审会重新读整章
        if (isOverLong(chapter.content, book) && condensed.get(chapter.id) !== contentSignature(chapter.content)) {
          const lenBefore = countChars(chapter.content)
          // 这一章的细纲（要写什么、分几步）也交给压缩模型，和写这一章时看到的一样
          const plan = outlineRepo.chapters(bookId).find((o) => o.seq === chapter.chapterNo)
          const squeezed = await condenseToRange(
            book,
            chapter.chapterNo,
            plan?.goal || '',
            plan?.beats || [],
            chapter.content,
            {
              signal: ctrl.signal,
              reason: `第 ${chapter.chapterNo} 章超过字数上限（${lenBefore} 字）`,
              onPhase: (phase, message) => this.emitEvent('log', message)
            }
          )
          if (squeezed && squeezed !== chapter.content) {
            chapterRepo.upsert({
              bookId,
              chapterNo: chapter.chapterNo,
              volumeNo: chapter.volumeNo,
              title: chapter.title,
              outline: chapter.outline,
              content: squeezed,
              status: chapter.status
            })
            chapter = chapterRepo.getByNo(bookId, chapter.chapterNo) || chapter
            this.emitEvent('log', `第 ${chapter.chapterNo} 章自动修改后偏长，已从 ${lenBefore} 字压缩到 ${countChars(chapter.content)} 字`)
          } else {
            // 这份正文压不下来：不再对同一份正文反复尝试
            condensed.set(chapter.id, contentSignature(chapter.content))
          }
        }
        try {
          const result = await reviewOneChapter(book, chapter, (message) => this.emitEvent('log', message), {
            signal: ctrl.signal,
            changedFrom: textBeforeFix.get(chapter.id),
            // 已经修过两次：这一遍只复审，不再修
            allowFix: fixedCount < 2,
            // 修过一次之后复审还有问题：换一种改法再修一次（用户要求：问题不放行，继续修改到解决为止）。
            // 复审只看上次的问题和改过的段落，所以这里剩下的都是上次没改好的，或者修改带出来的新问题
            retryTried: fixedCount === 1 ? () => true : undefined
          })
          if (result === 'reviewed') {
            passed++
          } else if (result === 'fixed') {
            fixRounds.set(chapter.id, fixedCount + 1)
            textBeforeFix.set(chapter.id, textBefore)
          } else {
            this.emitEvent('log', `第 ${chapter.chapterNo} 章审校发现了问题，这次没能自动修好`)
          }
        } catch (err) {
          if (this.paused || this.stopping) break
          this.emitEvent('log', `第 ${chapter.chapterNo} 章补审仍未完成：${(err as Error).message}`)
        } finally {
          this.ctrl = null
        }
      }
      if (this.paused || this.stopping) break
    }
    if (this.paused || this.stopping) return passed
    // 三遍之后还有问题的章节：重写一遍（见 rewriteStuckChapters），然后从头再走一遍补审。
    // 低等级的小问题也不放过（用户要求：要质量，剩下的问题继续修改到解决为止）
    if (await this.rewriteStuckChapters(bookId, fixRounds)) {
      return passed + (await this.retryPendingReviews(bookId))
    }
    const stillPending = chapterRepo.pendingReview(bookId).length
    if (passed) this.emitEvent('log', `补审完成：${passed} 个章节已审校`)
    if (stillPending) {
      this.emitEvent('log', `还有 ${stillPending} 个章节的问题自动修改、重写之后仍然存在，已保持"待审校"，可以在章节列表里打开修改`)
    }
    return passed
  }

  /**
   * 自动修改过之后仍有问题的章节，重写一遍。重写后这一章的问题如果还在，就不再重写。
   *
   * 修稿只能改词句，改不动情节安排上的毛病（实测：火化日期在正文里有三处说法，改了两次还是对不上）。
   * 重写时把这些问题告诉写作模型，让新一版从一开始就不犯。每一章在一次写作里最多重写一次。
   * 返回有没有重写了章节：有的话调用方要把补审从头再走一遍
   */
  private async rewriteStuckChapters(bookId: string, fixRounds: Map<string, number>): Promise<boolean> {
    let rewritten = 0
    for (const chapter of chapterRepo.pendingReview(bookId)) {
      if (this.paused || this.stopping) break
      const open = reviewIssueRepo.open(bookId, chapter.chapterNo)
      // 只重写确实自动修改过、而且还有问题挂着的章节（任何等级都算）；重写过的不再重写
      if ((fixRounds.get(chapter.id) || 0) < 1 || this.rewritten.has(chapter.id)) continue
      if (!open.length) continue
      this.rewritten.add(chapter.id)
      this.emitEvent(
        'log',
        `第 ${chapter.chapterNo} 章有 ${open.length} 个问题自动修改后仍然存在，正在重写这一章（重写时会避开这些问题）`
      )
      this.status.phase = 'writing'
      this.status.message = `正在重写第 ${chapter.chapterNo} 章`
      try {
        await rewriteChapter(bookId, chapter.chapterNo, {
          avoid: open.map((issue) => issue.description),
          onPhase: (phase, message) => {
            this.status.phase = phase
            this.status.message = message
            this.emitEvent('log', message)
          }
        })
        rewritten++
      } catch (err) {
        // 重写失败时原稿还在（rewriteChapter 会恢复），这一章保持"待审校"
        this.emitEvent('log', `第 ${chapter.chapterNo} 章重写没有完成：${(err as Error).message}`)
      }
    }
    return rewritten > 0
  }

  /**
   * 单章写作（点「写一章 / 写完整篇」）
   * 通过统一调度器执行：与批量写作共用进度条、日志、暂停/停止，切换到其它页面不会中断。
   */
  async writeOne(bookId: string, chapterNo?: number, opts: RunOptions = {}): Promise<{ chapter: Chapter; issues: ConsistencyIssue[] }> {
    this.writeOneBookId = bookId
    this.writeOneRequestedNo = chapterNo
    this.writeOneOpts = opts
    try {
      const book = bookRepo.get(bookId)
      if (!book) throw new Error('书籍不存在')
      const isShort = book.workType === 'short'
      // 续写下一章：末章已完结章号 + 1（括号不能省，否则 + 会先于 || 结合）
      const from = isShort ? 1 : chapterNo || (chapterRepo.lastCompleted(bookId)?.chapterNo || 0) + 1
      const total = isShort ? 1 : 1
      await this.run(bookId, from, total, { ...opts, untilComplete: false })
      const written = chapterRepo.getByNo(bookId, isShort ? 1 : from)
      if (!written) throw new Error('写作完成后未找到章节')
      const issues: ConsistencyIssue[] = []
      return { chapter: written, issues }
    } finally {
      this.writeOneBookId = null
    }
  }

  /**
   * 重写单章 / 重写短故事全文。
   * 走与连续写作同一套锁、进度与事件通道：切到其它页面时进度条与日志仍在，
   * 且重写期间不会被另一个写作任务并发覆盖同一本书。
   */
  async rewrite(bookId: string, chapterNo: number): Promise<Chapter> {
    if (this.running) throw new Error('已有写作任务在运行，请先等待或停止')
    const book = bookRepo.get(bookId)
    if (!book) throw new Error('书籍不存在')
    const isShort = book.workType === 'short'
    const no = isShort ? 1 : Number(chapterNo) || 1

    this.running = true
    this.paused = false
    this.stopping = false
    this.status = {
      running: true,
      bookId,
      mode: 'chapters',
      current: no,
      done: 0,
      total: 1,
      phase: 'starting',
      message: `准备重写第 ${no} 章`,
      error: '',
      startedAt: Date.now()
    }
    this.emitEvent('start', this.status.message)

    const ctrl = new AbortController()
    this.ctrl = ctrl
    let lastFlush = 0
    try {
      const chapter = await rewriteChapter(bookId, no, {
        autoReview: true,
        consistencyCheck: true,
        signal: ctrl.signal,
        onPhase: (phase, message) => {
          this.status.phase = phase
          this.status.message = message
          this.emitEvent('log', message)
        },
        onDelta: (_d, full) => {
          const now = Date.now()
          if (now - lastFlush < 350) return
          lastFlush = now
          this.emit('event', {
            type: 'log',
            bookId,
            chapterNo: no,
            phase: 'streaming',
            message: full.slice(-400),
            progress: { current: no, total: 1 },
            at: Date.now()
          } satisfies PipelineEvent)
        }
      })
      this.status.done = 1
      this.status.phase = 'done'
      this.status.message = `第 ${no} 章已重写（${chapter.wordCount} 字）`
      this.emitEvent('done', this.status.message, { chapterId: chapter.id, wordCount: chapter.wordCount })
      return chapter
    } catch (err) {
      const msg = (err as Error)?.message || ''
      const interrupted = this.stopping || (err as Error).name === 'AbortError' || msg.includes('已取消')
      if (interrupted) {
        this.status.phase = 'idle'
        this.status.message = '已停止重写，原稿保留'
        this.emitEvent('paused', this.status.message)
        throw new Error('已停止重写，原稿保留')
      }
      this.status.phase = 'error'
      this.status.error = msg || '重写失败'
      this.status.message = `重写中断：${this.status.error}`
      this.emitEvent('error', this.status.message, { error: this.status.error })
      throw err
    } finally {
      this.running = false
      this.ctrl = null
      persistNow()
      this.stopping = false
      // 只清除"这一轮"的运行标记：100 毫秒内如果已经开始写下一章，不要动新一轮的状态
      const finishedStatus = this.status
      setTimeout(() => {
        if (this.status === finishedStatus) finishedStatus.running = false
      }, 100)
    }
  }

  /**
   * 连续写作
   * @param startChapter 起始章号，0 表示接着最后一章
   */
  async run(bookId: string, startChapter: number, count: number, opts: RunOptions = {}): Promise<void> {
    if (this.running) throw new Error('已有写作任务在运行，请先等待或停止')
    this.running = true
    this.paused = false
    this.stopping = false
    this.rewritten.clear()

    const book = bookRepo.get(bookId)
    const isShort = book?.workType === 'short'
    const target = isShort ? 1 : book?.targetChapters || 0
    const plannedTotal = isShort ? 1 : Math.max(1, count)
    const lastNo = chapterRepo.lastCompleted(bookId)?.chapterNo || 0
    const from = isShort ? 1 : startChapter > 0 ? startChapter : lastNo + 1
    const untilComplete = !isShort && opts.untilComplete === true
    const hardCap = Math.max(from + plannedTotal - 1, target + Math.max(10, Math.ceil(target * 0.1)))
    const progressTotal = untilComplete ? Math.max(1, target - from + 1) : plannedTotal

    this.status = {
      running: true,
      bookId,
      mode: 'chapters',
      current: from - 1,
      done: 0,
      total: progressTotal,
      phase: 'starting',
      // 进度条按正在写的这一章已写出的字数走，所以记下这本书一章的目标字数
      wordsPerChapter: book?.wordsPerChapter || 2200,
      streamedChars: 0,
      message: isShort
        ? '开始生成短故事全文'
        : untilComplete
          ? `从第 ${from} 章开始，写到剧情完结（目标 ${target} 章）`
          : `从第 ${from} 章开始，共 ${plannedTotal} 章`,
      error: '',
      startedAt: Date.now()
    }
    this.emitEvent('start', this.status.message)

    let done = 0
    let i = 0
    let finaleMode = false
    try {
      while (true) {
        if (this.paused) {
          this.status.phase = 'paused'
          this.emitEvent('paused', `已暂停：完成 ${done} 章`)
          break
        }
        const chapterNo = from + i
        if (!isShort && chapterNo > hardCap) {
          this.status.phase = 'paused'
          this.status.message = `已达安全上限（第 ${hardCap} 章），剧情仍未完全收束`
          this.emitEvent('paused', this.status.message)
          break
        }
        if (!untilComplete && i >= plannedTotal) break

        this.status.current = chapterNo
        this.status.phase = 'writing'
        this.status.message = `第 ${chapterNo} 章`
        this.emitEvent('progress', `开始第 ${chapterNo} 章${finaleMode ? '（结局章）' : ''}`)

        const ctrl = new AbortController()
        this.ctrl = ctrl
        let lastFlush = 0
        let lastPartial = 0
        /** 写作过程中收到的最新内容。中途断开（断网、暂停、停止、出错）时把它立刻存成草稿 */
        let latestText = ''
        try {
          const { chapter, issues } = await writeChapter({
            bookId,
            chapterNo,
            signal: ctrl.signal,
            autoReview: opts.autoReview,
            consistencyCheck: opts.consistencyCheck,
            finale: finaleMode,
            onDelta: (_d, full) => {
              latestText = full
              this.status.streamedChars = full.length
              const now = Date.now()
              if (now - lastFlush > 350) {
                lastFlush = now
                this.emit('event', {
                  type: 'log',
                  bookId,
                  chapterNo,
                  phase: 'streaming',
                  message: full.slice(-400),
                  progress: { current: chapterNo, total: this.status.total },
                  at: Date.now()
                } satisfies PipelineEvent)
              }
              if (now - lastPartial > 6000) {
                lastPartial = now
                this.savePartial(bookId, chapterNo, full)
              }
            },
            onPhase: (phase, message) => {
              this.status.phase = phase
              this.status.message = message
              this.emitEvent('log', message)
            }
          })
          done++
          this.status.done = done
          this.status.message = `第 ${chapterNo} 章完成（${chapter.wordCount} 字）`
          this.emitEvent('chapter_done', this.status.message, {
            chapterId: chapter.id,
            wordCount: chapter.wordCount,
            issues
          })
          persistNow()
          // 一次写很多章时，不等全部写完再补审：每隔几章把前面没审完的章节补上。
          // 否则第 1 章审校失败后，后面几百章都是参照一个"没审过"的章节写下去的。
          // 最后一章之后由收尾的补审处理，这里不做
          const moreToWrite = untilComplete ? chapterNo + 1 <= hardCap : i + 1 < plannedTotal
          if (moreToWrite && done % REVIEW_EVERY === 0 && chapterRepo.pendingReview(bookId).length) {
            await this.retryPendingReviews(bookId)
            // 用户可能在补审途中点了停止或暂停。循环顶部只认"暂停"，"停止"平时靠中断当前章的写作来结束；
            // 这里不拦一下，补审结束后就会接着写下一章
            if (this.stopping || this.paused) {
              if (this.stopping) this.status.phase = 'idle'
              break
            }
            this.status.current = chapterNo
            this.status.phase = 'writing'
            this.status.message = `第 ${chapterNo} 章完成`
          }
        } catch (err) {
          const msg = (err as Error)?.message || ''
          const userInterrupted =
            this.paused || this.stopping || (err as Error).name === 'AbortError' || msg.includes('已取消')
          // 中断的那一刻，把已经写出来的内容保存下来。
          // 只靠每 6 秒一次的保存会漏掉最后一次保存之后的内容，刚开始写的几秒则完全没有保存
          const keptChars = this.savePartial(bookId, chapterNo, latestText)
          if (userInterrupted) {
            this.status.phase = this.stopping ? 'idle' : 'paused'
            this.emitEvent(
              'paused',
              this.stopping
                ? `已停止：完成 ${done} 章${keptChars ? `，第 ${chapterNo} 章已写的 ${keptChars} 字存为草稿` : ''}`
                : `已暂停于第 ${chapterNo} 章${keptChars ? `，已写的 ${keptChars} 字存为草稿，继续时可以接着写` : ''}`
            )
            break
          }
          // 断网、模型出错等：同样先保住已写的内容，再报告原因
          if (keptChars) memoryRepo.add(bookId, 'review', `第 ${chapterNo} 章写作中断，已写的 ${keptChars} 字已存为草稿`, 2)
          throw err
        } finally {
          this.ctrl = null
        }

        if (isShort) {
          // 与 chapterWriter 一致：字数达标才算完成，否则提示残篇
          const words = chapterRepo.getByNo(bookId, 1)?.wordCount || 0
          const targetWords = book?.wordsPerChapter || 0
          const doneEnough = targetWords > 0 ? words >= targetWords * 0.85 : true
          bookRepo.update(bookId, { status: doneEnough ? 'completed' : 'writing' })
          this.status.phase = 'done'
          this.status.message = doneEnough
            ? `短故事已完成（${words} 字）`
            : `短故事字数不足（${words}/${targetWords} 字），已保留为草稿，可重写`
          this.emitEvent(doneEnough ? 'done' : 'paused', this.status.message)
          break
        }

        // 达到目标章数后，按剧情完成度判断是否收尾
        if (untilComplete && chapterNo >= target) {
          const sinceTarget = chapterNo - target
          if (sinceTarget === 0 || sinceTarget % 3 === 0) {
            this.status.phase = 'judging'
            this.emitEvent('log', '正在判断全书是否可以收尾…')
            let judgement: EndingJudgement | null = null
            try {
              judgement = await judgeEnding(bookId)
            } catch (err) {
              this.emitEvent('log', `完结判断失败，继续写作：${(err as Error).message}`)
            }
            if (judgement) {
              if (judgement.complete) {
                bookRepo.update(bookId, { status: 'completed' })
                this.status.phase = 'done'
                this.status.message = `剧情已收束，全书完结（第 ${chapterNo} 章）：${judgement.reason || '主线与伏笔已完成'}`
                this.emitEvent('done', this.status.message, { ending: judgement })
                break
              }
              finaleMode = judgement.suggestChapters > 0 && judgement.suggestChapters <= 2
              this.emitEvent(
                'log',
                `尚未完结：${judgement.reason || '主线尚未收束'}${
                  judgement.missing.length ? `；还缺：${judgement.missing.join('、')}` : ''
                }`
              )
            }
          }
        }

        i++
      }

      if (!['done', 'paused', 'idle'].includes(this.status.phase)) {
        await this.retryPendingReviews(bookId)
        this.status.phase = 'done'
        this.status.message = `本次完成 ${done} 章`
        this.emitEvent('done', this.status.message)
      }
    } catch (err) {
      const e = err as Error & { detail?: string }
      const detail =
        typeof e.detail === 'string' && e.detail.trim()
          ? `：${e.detail.replace(/\s+/g, ' ').slice(0, 400)}`
          : ''
      this.status.phase = 'error'
      this.status.error = `${e.message || '未知错误'}${detail}`
      this.status.message = `写作中断：${this.status.error}`
      this.emitEvent('error', this.status.message, { error: this.status.error })
      throw err
    } finally {
      this.running = false
      this.ctrl = null
      persistNow()
      // 只清除"这一轮"的运行标记：100 毫秒内如果已经开始写下一章，不要动新一轮的状态
      const finishedStatus = this.status
      setTimeout(() => {
        if (this.status === finishedStatus) finishedStatus.running = false
      }, 100)
      this.stopping = false
    }
  }
}

export const writingRunner = new WritingRunner()
