import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  Check,
  ClipboardCopy,
  History,
  Loader2,
  RefreshCw,
  Save,
  Send,
  ShieldCheck,
  Sparkles,
  StickyNote,
  Volume2,
  Wand2,
  Square
} from 'lucide-react'
import type { Chapter, ConsistencyIssue, ReviewIssue } from '@shared/types'
import { useApp } from '../store/useApp'
import { Modal, Spinner } from '../components/ui'
import { ACTIVE_SENTENCE_CLASS, ReadAloudPanel, useReadAloud } from '../components/ReadAloud'
import { cnStatus, fmtTime } from '../lib/format'

/** 存下来的审校记录 → 审校结果清单里的一条 */
const ISSUE_TYPES: ConsistencyIssue['type'][] = ['setting', 'timeline', 'character', 'power', 'logic', 'repetition', 'style']
function savedIssue(i: ReviewIssue): ConsistencyIssue {
  const severity = i.severity === 'high' || i.severity === 'low' ? i.severity : 'medium'
  const type = ISSUE_TYPES.includes(i.type as ConsistencyIssue['type']) ? (i.type as ConsistencyIssue['type']) : 'logic'
  return { type, severity, description: i.description, evidence: '', suggestion: '' }
}

export default function ChapterEditor(): React.ReactNode {
  const chapterId = useApp((s) => s.chapterId)
  const bookId = useApp((s) => s.bookId)
  const navigate = useApp((s) => s.navigate)
  const toast = useApp((s) => s.toast)
  const stream = useApp((s) => s.stream)
  const dataVersion = useApp((s) => s.dataVersion)
  const books = useApp((s) => s.books)
  const tasks = useApp((s) => s.tasks)
  // 本章正在跑的任务（主进程状态，切页回来仍可见）
  const chapterTasks = tasks.filter((x) => x.refId === chapterId)
  const runningTask = chapterTasks.find((x) => x.status === 'running')
  const runningKind = runningTask ? runningTask.kind : ''

  const [chapter, setChapter] = useState<Chapter | null>(null)
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [outline, setOutline] = useState('')
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedAt, setSavedAt] = useState(0)
  const [busy, setBusy] = useState<'' | 'rewrite' | 'check' | 'summary' | 'fix' | 'deai'>('')
  const [deAiOpen, setDeAiOpen] = useState(false)
  const [deAiText, setDeAiText] = useState('')
  const [deAiMeta, setDeAiMeta] = useState<{ before: number; after: number; changed: boolean } | null>(null)
  /** 改写稿是基于哪一版正文做的：正文之后又改过，这份改写稿就不能再采纳 */
  const deAiBaseRef = useRef('')
  const [issues, setIssues] = useState<ConsistencyIssue[]>([])
  const [showIssues, setShowIssues] = useState(false)
  /** 审校记下的备注（哪一次审校、发现了什么）。自动审校记下的问题之前在界面上看不到 */
  const [notes, setNotes] = useState<{ id: string; chapterNo: number; content: string; createdAt: number }[]>([])
  /** 这一章还没解决的审校问题。之后的审校会先复核它们，不会因为下一次没再提而消失 */
  const [openIssues, setOpenIssues] = useState<ReviewIssue[]>([])
  const [notesOpen, setNotesOpen] = useState(false)

  const resolveIssue = async (id: string): Promise<void> => {
    const id2 = bookId || chapter?.bookId
    if (!id2) return
    try {
      setOpenIssues((await window.api.memory.resolveIssue(id2, id)).filter((i) => i.chapterNo === chapter?.chapterNo))
    } catch (err) {
      toast('error', `操作失败：${(err as Error).message}`)
    }
  }
  const [publishOpen, setPublishOpen] = useState(false)
  const [sideOpen, setSideOpen] = useState(true)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dirtyRef = useRef(false)
  const isShort = books.find((b) => b.id === (bookId || chapter?.bookId))?.workType === 'short'

  const load = useCallback(async () => {
    if (!chapterId) return
    const c = await window.api.chapters.get(chapterId)
    if (!c) return
    setChapter(c)
    setTitle(c.title)
    setContent(c.content)
    setOutline(c.outline)
    setDirty(false)
    setSavedAt(c.updatedAt)
  }, [chapterId])

  useEffect(() => {
    dirtyRef.current = dirty
  }, [dirty])

  useEffect(() => {
    // 有未保存修改时不因外部事件覆盖编辑器内容
    if (!dirtyRef.current) void load()
  }, [load, dataVersion])

  useEffect(() => {
    const id = bookId || chapter?.bookId
    if (!id || !chapter) return
    let cancelled = false
    void Promise.all([window.api.memory.reviewNotes(id), window.api.memory.openIssues(id)])
      .then(([list, open]) => {
        if (cancelled) return
        setNotes(list.filter((n) => n.chapterNo === chapter.chapterNo))
        const mine = open.filter((i) => i.chapterNo === chapter.chapterNo)
        setOpenIssues(mine)
        // 上次审出、还没有解决的问题也放进审校结果清单。实测：用户点过审校、没有修改就返回，
        // 再进来时清单是空的，只能重新审一遍（一章要几分钟）。清单里还是这一次审校的结果时不覆盖它
        if (!dirtyRef.current && !busy && !runningKind) {
          setIssues((current) => (current.length ? current : mine.map(savedIssue)))
          // 有没解决的问题：这一章就是待审校的，不管标记怎么说
          if (mine.length && (chapter.reviewDoneAt || 0) > 0) setChapter({ ...chapter, reviewDoneAt: 0 })
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [bookId, chapter?.bookId, chapter?.chapterNo, dataVersion])

  const save = useCallback(
    async (silent = false): Promise<boolean> => {
      if (!chapter) return false
      setSaving(true)
      try {
        const updated = await window.api.chapters.save(chapter.id, { title, content, outline })
        const latest = snapshot.current
        if (latest.chapterId !== chapter.id || latest.title !== title || latest.content !== content || latest.outline !== outline) return false
        if (updated) setChapter(updated)
        setDirty(false)
        setSavedAt(Date.now())
        if (!silent) toast('success', '已保存')
        return true
      } catch (err) {
        toast('error', `保存失败：${(err as Error).message}`)
        return false
      } finally {
        setSaving(false)
      }
    },
    [chapter, title, content, outline, toast]
  )

  /** 审校 / 写入记忆 / 发布前先把编辑器里的最新内容落库，避免读到旧正文 */
  const flush = useCallback(async (): Promise<boolean> => {
    if (!dirtyRef.current) return true
    if (timer.current) clearTimeout(timer.current)
    return save(true)
  }, [save])

  useEffect(() => {
    if (!dirty) return
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => void save(true), 1500)
    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [dirty, title, content, outline, save])

  // 切页 / 最小化 / 关闭窗口时，把未保存的改动立即落库（防抖期内返回不再丢字）
  const snapshot = useRef({ chapterId: '', title: '', content: '', outline: '' })
  snapshot.current = { chapterId: chapter?.id || '', title, content, outline }

  useEffect(() => {
    const flushDraft = (): void => {
      if (!dirtyRef.current) return
      const s = snapshot.current
      if (!s.chapterId) return
      void window.api.chapters.save(s.chapterId, {
        title: s.title,
        content: s.content,
        outline: s.outline
      }).catch((err: Error) => toast('error', `草稿保存失败：${err.message}`))
    }
    const onHide = (): void => {
      if (document.visibilityState === 'hidden') flushDraft()
    }
    window.addEventListener('pagehide', flushDraft)
    window.addEventListener('beforeunload', flushDraft)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.removeEventListener('pagehide', flushDraft)
      window.removeEventListener('beforeunload', flushDraft)
      document.removeEventListener('visibilitychange', onHide)
      flushDraft()
    }
  }, [])

  useEffect(() => {
    const h = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        void save()
      }
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [save])

  const words = useMemo(() => content.replace(/\s+/g, '').length, [content])

  /** 朗读模式：正文变成可高亮的视图，上方是朗读控制面板 */
  const [aloudMode, setAloudMode] = useState(false)
  const [aloudCollapsed, setAloudCollapsed] = useState(false)
  const aloudRefs = useRef<Map<number, HTMLSpanElement | null>>(new Map())
  const aloudScrollRef = useRef<HTMLDivElement | null>(null)
  const aloud = useReadAloud({
    text: content,
    chapterKey: chapter?.id || '',
    enabled: aloudMode,
    onError: (message) => toast('error', message),
    // 编辑器里不做跨章连读：每章是独立的编辑页面
    onChapterEnded: () => false
  })
  // 正在读的时候正文被重写、修稿或采纳了去AI味：读的内容已经对不上，停止朗读
  const contentWhileReading = useRef(content)
  useEffect(() => {
    if (contentWhileReading.current === content) return
    contentWhileReading.current = content
    if (aloudMode && (aloud.status === 'playing' || aloud.status === 'paused')) {
      window.speechSynthesis.cancel()
      toast('info', '正文已更新，朗读已停止。可以重新点击「播放」从头朗读')
    }
    // 只在正文变化时检查
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content])
  // 正在读的句子滚动到阅读区中间（只滚动编辑区自己，不动整个页面）
  useEffect(() => {
    if (!aloudMode || aloud.activeStart < 0) return
    const id = window.requestAnimationFrame(() => {
      const el = aloudRefs.current.get(aloud.activeStart)
      const scroller = aloudScrollRef.current
      if (!el || !scroller) return
      const top = el.offsetTop - scroller.clientHeight / 2 + el.clientHeight / 2
      scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
    })
    return () => window.cancelAnimationFrame(id)
  }, [aloudMode, aloud.activeStart])

  /** 把选中的文字和它在整章正文中的起始位置交给朗读控制器 */
  const captureSelection = (): void => {
    const sel = window.getSelection()
    const selected = sel?.toString() || ''
    if (!selected.trim() || !sel || sel.rangeCount === 0 || !aloudScrollRef.current?.contains(sel.anchorNode)) {
      aloud.setSelection('', 0)
      return
    }
    // 选中内容在正文中的位置 = 锚点所在句子的起始位置 + 锚点在这句里的偏移
    const anchorSentence = sel.anchorNode?.parentElement?.closest('[data-sentence-at]')
    const sentenceStart = anchorSentence ? Number(anchorSentence.getAttribute('data-sentence-at')) : 0
    let offsetInSentence = 0
    if (anchorSentence && sel.anchorNode) {
      const range = sel.getRangeAt(0).cloneRange()
      range.selectNodeContents(anchorSentence)
      range.setEnd(sel.anchorNode, sel.anchorOffset)
      offsetInSentence = range.toString().length
    }
    aloud.setSelection(selected, sentenceStart + offsetInSentence)
  }

  /** 鼠标点到的位置对应正文里的哪个字符（用来"从这里朗读"） */
  const sentenceStartFromPoint = (x: number, y: number): number => {
    const el = document.elementFromPoint(x, y)?.closest('[data-sentence-at]') as HTMLElement | null
    if (!el) return 0
    const at = Number(el.getAttribute('data-sentence-at'))
    // 用一个零宽选区量出点中的位置在这句的第几个字
    const range = document.caretRangeFromPoint?.(x, y)
    if (range && el.contains(range.startContainer)) {
      const probe = range.cloneRange()
      probe.selectNodeContents(el)
      probe.setEnd(range.startContainer, range.startOffset)
      return at + probe.toString().length
    }
    return at
  }
  /** 右键菜单：朗读选中 / 从这里朗读 */
  const [aloudMenu, setAloudMenu] = useState<{ x: number; y: number; hasSelection: boolean; from?: number } | null>(null)
  useEffect(() => {
    if (!aloudMenu) return
    const close = (): void => setAloudMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [aloudMenu])

  /**
   * 重写、修稿、去AI味这类操作要等模型跑一会儿。等待期间用户可能继续编辑正文，
   * 完成后如果直接用模型的结果覆盖编辑器，这几分钟的修改就丢了。
   * 这里在开始前记下编辑器当时的版本，完成后版本没变才覆盖。
   */
  const editVersion = useRef(0)
  useEffect(() => {
    editVersion.current++
  }, [title, content, outline])
  /** 返回一个函数：调用时判断用户在等待期间是否编辑过 */
  const guardEdits = (): (() => boolean) => {
    const started = editVersion.current
    return () => editVersion.current === started
  }

  const doRewrite = async (): Promise<void> => {
    if (!chapter) return
    const tip = isShort ? '重写整篇短故事？当前全文会被覆盖。' : `重新生成第 ${chapter.chapterNo} 章？当前正文会被覆盖。`
    if (!window.confirm(tip)) return
    if (!(await flush())) return
    setBusy('rewrite')
    const unchanged = guardEdits()
    try {
      const res = await window.api.chapters.rewrite(chapter.bookId, chapter.chapterNo)
      if (!unchanged()) {
        toast('info', '重写期间你修改了正文，编辑器保留了你的修改。重写结果已保存，可点「阅读」查看')
        return
      }
      setChapter(res.chapter)
      setTitle(res.chapter.title)
      setContent(res.chapter.content)
      setDirty(false)
      toast('success', `重写完成：${res.chapter.wordCount} 字`)
    } catch (err) {
      toast('error', `重写失败：${(err as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  const doCheck = async (): Promise<void> => {
    if (!chapter) return
    if (!(await flush())) return
    setBusy('check')
    try {
      const found = await window.api.chapters.check(chapter.id)
      setIssues(found)
      setShowIssues(true)
      // 审校完成后章节会打上「已审校」标记，重新读取以刷新顶部状态
      const fresh = await window.api.chapters.get(chapter.id)
      if (fresh && !dirtyRef.current) setChapter(fresh)
      if (!found.length) toast('success', '未发现明显冲突，与设定库一致')
    } catch (err) {
      toast('error', `审校失败：${(err as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  /** 审校后一键自动修稿：按级别修改正文并写回编辑器，同时重新固化记忆 */
  const doFix = async (level: 'high' | 'medium'): Promise<void> => {
    if (!chapter) return
    const tip =
      level === 'medium'
        ? '将按审校结果自动修改正文（全部问题，含低等级的小毛病和排版），原文会被替换。继续？'
        : '将只按审校结果修改严重问题，原文会被替换。继续？'
    if (!window.confirm(tip)) return
    if (!(await flush())) return
    setBusy('fix')
    const unchanged = guardEdits()
    try {
      const res = await window.api.chapters.reviewFix(chapter.id, level)
      if (!unchanged()) {
        toast('info', '修稿期间你修改了正文，编辑器保留了你的修改。修稿结果已保存，可点「阅读」查看')
        return
      }
      if (res.chapter) {
        setChapter(res.chapter)
        setTitle(res.chapter.title)
        setContent(res.chapter.content)
        setDirty(false)
        setSavedAt(res.chapter.updatedAt)
      }
      setIssues(res.issues)
      if (res.fixed) {
        toast('success', `已自动修稿：处理 ${res.fixedCount} 个问题，正文已更新`)
        setShowIssues(false)
      } else {
        toast(res.warning ? 'error' : 'info', res.warning || '没有需要修改的问题')
      }
    } catch (err) {
      toast('error', `自动修稿失败：${(err as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  // 已经处理过的任务 id，避免重复弹窗
  const consumedTask = useRef<string>('')

  /** 切页回来后，把主进程里已完成/失败的任务结果接回来 */
  useEffect(() => {
    if (!chapterId) return
    const finished = tasks
      .filter((x) => x.refId === chapterId && x.status !== 'running')
      .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0))
    const latest = finished[0]
    if (!latest || consumedTask.current === latest.id) return

    if (latest.kind === 'deai') {
      const payload = latest.result as
        | { text: string; changed: boolean; beforeLength: number; afterLength: number }
        | undefined
      if (latest.status === 'done' && payload && payload.text) {
        consumedTask.current = latest.id
        setDeAiText(payload.text)
        setDeAiMeta({
          before: payload.beforeLength,
          after: payload.afterLength,
          changed: payload.changed
        })
        // 切页回来时正文可能已被重新加载；用当前编辑器里的正文作为基准
        deAiBaseRef.current = snapshot.current.content
        setDeAiOpen(true)
      }
    }

    if (latest.kind === 'review' || latest.kind === 'reviewFix') {
      const payload = latest.result as { issues?: ConsistencyIssue[] } | undefined
      if (latest.status === 'done' && payload && Array.isArray(payload.issues)) {
        consumedTask.current = latest.id
        setIssues(payload.issues)
        setShowIssues(true)
        // 审校完成后章节会打上「已审校」标记，重新读取以刷新顶部状态
        void window.api.chapters.get(chapterId).then((fresh) => {
          if (fresh && !dirtyRef.current) setChapter(fresh)
        })
      }
    }
  }, [tasks, chapterId])

  /** 去 AI 味：只生成预览，不覆盖正文；用户确认后才采纳 */
  const doDeAi = async (): Promise<void> => {
    if (!chapter) return
    if (!(await flush())) return
    setBusy('deai')
    // 改写稿基于此刻已保存的正文；等待期间如果用户继续编辑，改写稿就不能再采纳
    const baseAtStart = snapshot.current.content
    try {
      const res = await window.api.chapters.deAi(chapter.id)
      if (snapshot.current.content !== baseAtStart) {
        toast('info', '生成改写稿期间你修改了正文，这份改写稿已不适用，请重新点「去AI味」')
        return
      }
      setDeAiText(res.text)
      setDeAiMeta({ before: res.beforeLength, after: res.afterLength, changed: res.changed })
      deAiBaseRef.current = baseAtStart
      setDeAiOpen(true)
      if (!res.changed) toast('info', '模型返回内容异常，已保留原文供你对比')
    } catch (err) {
      toast('error', `去AI味失败：${(err as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  const adoptDeAi = async (): Promise<void> => {
    if (!chapter || !deAiText || !deAiMeta?.changed || busy) return
    // 改写稿是基于点「去AI味」那一刻的正文做的。如果之后正文又改过，采纳会把新的修改盖掉
    if (deAiBaseRef.current !== content) {
      toast('info', '生成改写稿之后正文又有改动，这次改写稿已不适用。请基于最新正文重新点「去AI味」')
      setDeAiOpen(false)
      return
    }
    setBusy('deai')
    try {
      // 走专用接口：备份原稿 + 打「已去AI味」标记 + 重建记忆，一步完成
      const adopted = await window.api.chapters.deAiAdopt(chapter.id, deAiText)
      if (adopted.chapter) {
        setContent(adopted.chapter.content)
        setDeAiOpen(false)
        setChapter(adopted.chapter)
        setSavedAt(adopted.chapter.updatedAt)
        setDirty(false)
        toast('success', '已采纳去AI味版本，原稿已备份，可回滚')
      }
    } catch (err) {
      toast('error', `保存失败：${(err as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  const doSummary = async (): Promise<void> => {
    if (!chapter) return
    if (!(await flush())) return
    setBusy('summary')
    try {
      const updated = await window.api.chapters.summarize(chapter.id)
      if (updated) setChapter(updated)
      toast('success', '摘要与状态更新已写入记忆库')
    } catch (err) {
      toast('error', `摘要失败：${(err as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  const doPublish = async (mode: 'api' | 'dom' | 'manual'): Promise<void> => {
    if (!chapter) return
    if (!(await flush())) return
    setPublishOpen(false)
    try {
      const res = await window.api.publish.publishChapter(chapter.bookId, chapter.id, mode)
      toast(res.job.status === 'success' ? 'success' : 'info', res.message)
      if (res.job.status === 'success') {
        const c = await window.api.chapters.get(chapter.id)
        if (c) setChapter(c)
      }
    } catch (err) {
      toast('error', `发布失败：${(err as Error).message}`)
    }
  }

  if (!chapter) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-mist-400">
        <Spinner /> 正在加载章节…
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <header className="flex shrink-0 items-center gap-3 border-b border-line/6 bg-app/80 px-5 py-3 backdrop-blur">
        <button className="btn-ghost btn-sm" onClick={() => navigate('book', { bookId: bookId || chapter.bookId })}>
          <ArrowLeft size={14} /> 返回
        </button>
        <div className="min-w-0 flex-1">
          <input
            className="w-full max-w-2xl truncate border-0 bg-transparent font-serif-cn text-[17px] font-semibold text-fg outline-none placeholder:text-fg/20"
            value={title}
            onChange={(e) => {
              setTitle(e.target.value)
              setDirty(true)
            }}
          />
          <div className="mt-0.5 flex items-center gap-2.5 text-[10.5px] text-fg/30">
            <span>{isShort ? '短故事 · 全文' : `第 ${chapter.chapterNo} 章`}</span>
            <span>·</span>
            <span>{words} 字</span>
            {/* 审校状态只有一个说法，避免"已定稿 · 待审校"这样互相矛盾的两个标签并排。
                还有没解决的问题时不说"已审校"，否则会和下面的"N 个问题未解决"互相矛盾 */}
            {chapter.status !== 'planned' && chapter.wordCount > 0 && (
              <>
                <span>·</span>
                {(chapter.reviewDoneAt || 0) > 0 && openIssues.length === 0 ? (
                  dirty ? (
                    <span className="text-warn">有修改，保存后需要重新审校</span>
                  ) : (
                    <span className="text-ok">已审校</span>
                  )
                ) : (
                  <span className="text-warn">待审校</span>
                )}
              </>
            )}
            {chapter.status === 'published' && (
              <>
                <span>·</span>
                <span>已发布</span>
              </>
            )}
            <span>·</span>
            <span>{saving ? '保存中…' : dirty ? '有未保存修改' : `已保存 ${fmtTime(savedAt)}`}</span>
            {openIssues.length > 0 ? (
              <>
                <span>·</span>
                <button className="text-warn hover:underline" onClick={() => setNotesOpen(true)}>
                  {openIssues.length} 个问题未解决
                </button>
              </>
            ) : notes.length > 0 ? (
              <>
                <span>·</span>
                <button className="text-fg/50 hover:text-fg" onClick={() => setNotesOpen(true)}>
                  审校记录 {notes.length} 条
                </button>
              </>
            ) : null}
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            className="btn-ghost btn-sm"
            disabled={!!busy || !!runningTask}
            onClick={() => void doDeAi()}
            title={runningKind === 'deai' ? '正在去AI味…' : '改写表达手法，不改情节'}
          >
            {runningKind === 'deai' ? <Loader2 size={13} className="animate-spin" /> : <Wand2 size={13} />}
            {runningKind === 'deai' ? `去AI味 ${runningTask?.progress ?? 0}%` : '去AI味'}
          </button>
          <button className="btn-ghost btn-sm" disabled={!!busy || !!runningTask} onClick={() => void doCheck()}>
            {runningKind === 'review' || runningKind === 'reviewFix' ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <ShieldCheck size={13} />
            )}
            {runningKind === 'review' || runningKind === 'reviewFix' ? '审校中…' : '审校'}
          </button>
          {/* 上次审出、还没有解决的问题。点过审校、没有修改就离开，再进来时不用重新审（一章要几分钟） */}
          {openIssues.length > 0 && (
            <button
              className="btn-ghost btn-sm"
              disabled={!!busy || !!runningTask}
              title="上一次审校发现的、还没有解决的问题"
              onClick={() => {
                setIssues((current) => (current.length ? current : openIssues.map(savedIssue)))
                setShowIssues(true)
              }}
            >
              <History size={13} /> 上次结果 {openIssues.length}
            </button>
          )}
          <button className="btn-ghost btn-sm" disabled={!!busy || !!runningTask} onClick={() => void doSummary()}>
            {runningKind === 'summary' ? <Loader2 size={13} className="animate-spin" /> : <StickyNote size={13} />}
            {runningKind === 'summary' ? '写入中…' : '写入记忆'}
          </button>
          <button className="btn-ghost btn-sm" disabled={!!busy || !!runningTask} onClick={() => void doRewrite()}>
            {runningKind === 'rewrite' ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
            {runningKind === 'rewrite' ? '重写中…' : '重写'}
          </button>
          <button className="btn-ghost btn-sm" onClick={() => void save()}>
            <Save size={13} /> 保存
          </button>
          <button
            className={aloudMode ? 'btn-ghost btn-sm border border-accent/40 text-accent' : 'btn-ghost btn-sm'}
            title={aloudMode ? '退出朗读，回到编辑' : '朗读正文'}
            onClick={() => setAloudMode(!aloudMode)}
          >
            {aloudMode ? <Square size={13} /> : <Volume2 size={13} />} {aloudMode ? '退出朗读' : '朗读'}
          </button>
          <button className="btn-primary btn-sm" onClick={() => setPublishOpen(true)}>
            <Send size={13} /> 发布
          </button>
        </div>
      </header>

      {/* 朗读模式：控制面板 + 可高亮的正文。朗读时不影响正文内容，点「退出朗读」回到编辑 */}
      {aloudMode && chapter && (
        <ReadAloudPanel controller={aloud} collapsed={aloudCollapsed} onToggleCollapsed={() => setAloudCollapsed(!aloudCollapsed)} />
      )}

      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1 overflow-y-auto">
          <div className="glass mx-auto my-6 max-w-[760px] px-8 py-8">
            {aloudMode && chapter ? (
              <div
                ref={aloudScrollRef}
                className="select-text whitespace-pre-wrap font-serif-cn text-[16px] leading-[2.1] text-fg/90"
                onMouseUp={captureSelection}
                onKeyUp={captureSelection}
                onContextMenu={(e) => {
                  // 右键：朗读选中的文字，或者从点到的位置开始朗读
                  e.preventDefault()
                  const sel = window.getSelection()
                  const selected = sel?.toString().trim() || ''
                  if (selected) {
                    captureSelection()
                    setAloudMenu({ x: e.clientX, y: e.clientY, hasSelection: true })
                    return
                  }
                  // 点到了哪一句：用它结束位置作为起点
                  const at = sentenceStartFromPoint(e.clientX, e.clientY)
                  setAloudMenu({ x: e.clientX, y: e.clientY, hasSelection: false, from: at })
                }}
              >
                {aloud.sentences.map((s) => (
                  <span
                    key={s.start}
                    ref={(el) => {
                      aloudRefs.current.set(s.start, el)
                    }}
                    data-sentence-at={s.start}
                    className={`transition-colors duration-150 ${s.start === aloud.activeStart ? ACTIVE_SENTENCE_CLASS : ''}`}
                  >
                    {s.text}
                  </span>
                ))}
                {!aloud.sentences.length && <span className="text-fg/40">正文为空，没有可以朗读的内容。</span>}
              </div>
            ) : (
              <textarea
                className="novel-editor min-h-[70vh] w-full resize-none border-0 bg-transparent text-fg/90 outline-none placeholder:text-fg/15"
                placeholder="正文为空。可以点右上角「重写」让 AI 生成，或直接手写。"
                value={content}
                onChange={(e) => {
                  setContent(e.target.value)
                  setDirty(true)
                }}
                spellCheck={false}
              />
            )}
            {stream && (
              <div className="mt-4 rounded-xl border border-accent/20 bg-accent/[0.04] p-3">
                <div className="mb-1 flex items-center gap-2 text-[11px] text-accent/80">
                  <Sparkles size={12} /> AI 正在输出…
                </div>
                <div className="max-h-40 overflow-hidden font-serif-cn text-[12.5px] leading-relaxed text-fg/45">{stream.slice(-400)}</div>
              </div>
            )}

            {/* 朗读视图的右键菜单 */}
            {aloudMenu && (
              <div
                className="fixed z-[70] min-w-[150px] overflow-hidden rounded-xl border border-line/10 bg-panel py-1 shadow-2xl"
                style={{ left: aloudMenu.x, top: aloudMenu.y }}
                onClick={(e) => e.stopPropagation()}
              >
                {aloudMenu.hasSelection ? (
                  <button
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] text-fg/85 hover:bg-fg/10"
                    onClick={() => {
                      aloud.playSelected()
                      setAloudMenu(null)
                    }}
                  >
                    <Volume2 size={13} /> 朗读选中
                  </button>
                ) : (
                  <button
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] text-fg/85 hover:bg-fg/10"
                    onClick={() => {
                      aloud.playFrom(aloudMenu.from ?? 0)
                      setAloudMenu(null)
                    }}
                  >
                    <Volume2 size={13} /> 从这里朗读
                  </button>
                )}
                {aloud.status !== 'idle' && (
                  <button
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] text-fg/85 hover:bg-fg/10"
                    onClick={() => {
                      aloud.stop()
                      setAloudMenu(null)
                    }}
                  >
                    <Square size={12} /> 停止朗读
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        <aside className={`shrink-0 border-l border-line/6 bg-panel/80 backdrop-blur-lg transition-all ${sideOpen ? 'w-[320px]' : 'w-[46px]'}`}>
          <button
            className="flex w-full items-center justify-center gap-1 border-b border-line/6 py-2.5 text-[11px] text-fg/30 hover:text-fg/70"
            onClick={() => setSideOpen(!sideOpen)}
          >
            {sideOpen ? '收起' : '展开'}
          </button>
          {sideOpen && (
            <div className="scroll-area h-[calc(100%-40px)] space-y-4 p-4">
              <section>
                <div className="section-title mb-2 text-[13px]">{isShort ? '故事结构' : '本章细纲'}</div>
                <textarea
                  className="textarea min-h-[140px] text-[12px] leading-relaxed"
                  value={outline}
                  onChange={(e) => {
                    setOutline(e.target.value)
                    setDirty(true)
                  }}
                  placeholder="细纲为空。重新生成或手动补充。"
                />
              </section>

              <section>
                <div className="section-title mb-2 text-[13px]">记忆摘要</div>
                {chapter.summary ? (
                  <p className="rounded-lg border border-line/6 bg-fg/[0.02] p-2.5 text-[12px] leading-relaxed text-fg/55">
                    {chapter.summary}
                  </p>
                ) : (
                  <p className="text-[11.5px] text-fg/25">尚未生成。点顶部「写入记忆」让 AI 生成摘要、关键事件与状态更新。</p>
                )}
                {chapter.keyEvents.length > 0 && (
                  <ul className="mt-2 space-y-1">
                    {chapter.keyEvents.map((k, i) => (
                      <li key={i} className="flex gap-1.5 text-[11.5px] leading-relaxed text-fg/45">
                        <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-accent/60" />
                        {k}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section>
                <div className="section-title mb-2 text-[13px]">操作</div>
                <div className="space-y-1.5">
                  <button
                    className="btn-ghost btn-sm w-full justify-start"
                    onClick={() =>
                      void navigator.clipboard
                        .writeText(`${isShort ? '' : `第${chapter.chapterNo}章 `}${title}\n\n${content}`)
                        .then(() => toast('success', '已复制到剪贴板'))
                    }
                  >
                    <ClipboardCopy size={13} /> 复制全文
                  </button>
                  <button className="btn-ghost btn-sm w-full justify-start" onClick={() => void doPublish('dom')}>
                    <Sparkles size={13} /> 填入番茄编辑器
                  </button>
                  <button className="btn-ghost btn-sm w-full justify-start" onClick={() => void doPublish('manual')}>
                    <ClipboardCopy size={13} /> 复制并打开后台
                  </button>
                </div>
              </section>

              <section className="text-[10.5px] leading-relaxed text-fg/20">
                创建 {fmtTime(chapter.createdAt)}
                <br />
                更新 {fmtTime(chapter.updatedAt)}
              </section>
            </div>
          )}
        </aside>
      </div>

      <Modal
        open={deAiOpen}
        title="去AI味 · 改写预览"
        subtitle={deAiMeta ? `原文 ${deAiMeta.before} 字 → 改写 ${deAiMeta.after} 字` : ''}
        onClose={() => setDeAiOpen(false)}
        width="max-w-5xl"
        footer={
          <>
            <button className="btn-ghost" onClick={() => setDeAiOpen(false)}>
              取消
            </button>
            <button className="btn-ghost" onClick={() => void navigator.clipboard.writeText(deAiText).then(() => toast('success', '已复制改写稿'))}>
              <ClipboardCopy size={14} /> 复制改写稿
            </button>
            <button className="btn-primary" disabled={!deAiMeta?.changed || !!busy} onClick={() => void adoptDeAi()}>
              <Check size={14} /> 采纳并保存
            </button>
          </>
        }
      >
        <div className="grid gap-3 md:grid-cols-2">
          <div>
            <div className="mb-1.5 text-[12px] text-fg/70">原文</div>
            <div className="select-text max-h-[46vh] overflow-y-auto whitespace-pre-wrap rounded-lg border border-line/8 bg-fg/[0.02] p-4 font-serif-cn text-[15px] leading-[1.9] text-fg/85">
              {content}
            </div>
          </div>
          <div>
            <div className="mb-1.5 text-[12px] text-accent">改写后</div>
            <div className="select-text max-h-[46vh] overflow-y-auto whitespace-pre-wrap rounded-lg border border-accent/25 bg-accent/[0.04] p-4 font-serif-cn text-[15px] leading-[1.9] text-fg/90">
              {deAiText}
            </div>
          </div>
        </div>
        <p className="mt-3 text-[12px] leading-relaxed text-fg/60">
          {deAiMeta?.changed ? '请对照情节、人名和设定。采纳后会备份原稿。' : '改写内容与原文相同，或篇幅变化过大。已保留原文，可取消后重试。'}
        </p>
      </Modal>

      <Modal
        open={notesOpen}
        title="审校发现的问题"
        subtitle={
          openIssues.length > 0
            ? `还有 ${openIssues.length} 个没有解决。改好正文后再审校，确认解决的会自动消失；不需要改的可以手动标为已处理`
            : '之前发现的问题都已处理'
        }
        onClose={() => setNotesOpen(false)}
        width="max-w-2xl"
        footer={
          <button className="btn-ghost" onClick={() => setNotesOpen(false)}>
            关闭
          </button>
        }
      >
        {openIssues.length > 0 && (
          <div className="mb-4 space-y-2.5">
            {openIssues.map((i) => (
              <div key={i.id} className="flex items-start gap-3 rounded-lg border border-warn/25 bg-warn/[0.05] px-3 py-2">
                <div className="min-w-0 flex-1 text-[12.5px] leading-relaxed text-fg/80">
                  <span className="mr-1.5 text-[10.5px] text-warn">{i.severity === 'high' ? '严重' : i.severity === 'low' ? '轻微' : '中等'}</span>
                  {i.description}
                </div>
                <button className="btn-ghost shrink-0 text-[11px]" onClick={() => void resolveIssue(i.id)}>
                  标为已处理
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="space-y-2.5 text-[12.5px] leading-relaxed text-fg/60">
          {notes.length === 0 ? (
            <p className="text-fg/30">还没有审校记录</p>
          ) : (
            notes.map((n) => (
              <div key={n.id} className="rounded-lg border border-line/8 bg-fg/[0.02] px-3 py-2">
                <div className="mb-0.5 text-[10.5px] text-fg/35">{new Date(n.createdAt).toLocaleString('zh-CN', { hour12: false })}</div>
                <div className="whitespace-pre-wrap">{n.content}</div>
              </div>
            ))
          )}
        </div>
      </Modal>

      <Modal
        open={showIssues}
        title="一致性审校结果"
        subtitle={`共 ${issues.length} 条`}
        onClose={() => setShowIssues(false)}
        width="max-w-2xl"
        footer={
          <>
            <button className="btn-ghost" onClick={() => setShowIssues(false)}>
              <Check size={14} /> 知道了
            </button>
            {issues.length > 0 && (
              <>
                <button className="btn-ghost" disabled={!!busy} onClick={() => void doFix('high')}>
                  {busy === 'fix' ? <Loader2 size={14} className="animate-spin" /> : <ShieldCheck size={14} />} 只修严重
                </button>
                <button className="btn-primary" disabled={!!busy} onClick={() => void doFix('medium')}>
                  {busy === 'fix' ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />} 一键自动修稿
                </button>
              </>
            )}
          </>
        }
      >
        {issues.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-ok">未发现设定冲突、时间线错乱或人物崩坏。</p>
        ) : (
          <div className="space-y-2.5">
            {issues.map((i, idx) => (
              <div key={idx} className="rounded-xl border border-line/8 bg-fg/[0.02] p-3">
                <div className="flex items-center gap-2">
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] ${
                      i.severity === 'high' ? 'bg-red-500/15 text-danger' : i.severity === 'medium' ? 'bg-accent/15 text-accent' : 'bg-fg/8 text-fg/50'
                    }`}
                  >
                    {i.severity === 'high' ? '严重' : i.severity === 'medium' ? '中等' : '轻微'}
                  </span>
                  <span className="text-[11px] text-fg/35">{i.type}</span>
                </div>
                <p className="mt-1.5 text-[12.5px] leading-relaxed text-fg/80">{i.description}</p>
                {i.evidence && <p className="mt-1 text-[11.5px] leading-relaxed text-fg/35">证据：{i.evidence}</p>}
                {i.suggestion && <p className="mt-1 text-[11.5px] leading-relaxed text-ok">建议：{i.suggestion}</p>}
              </div>
            ))}
          </div>
        )}
      </Modal>

      <Modal
        open={publishOpen}
        title="发布到番茄小说"
        subtitle="三种模式，任选其一"
        onClose={() => setPublishOpen(false)}
        width="max-w-lg"
        footer={
          <>
            <button className="btn-ghost" onClick={() => setPublishOpen(false)}>
              取消
            </button>
            <button className="btn-primary" disabled={!!busy} onClick={() => void save()}>
              保存后再发布
            </button>
          </>
        }
      >
        <div className="space-y-2.5">
          <button className="w-full rounded-xl border border-line/8 bg-fg/[0.02] p-3.5 text-left hover:border-accent/40" onClick={() => void doPublish('api')}>
            <div className="text-[13px] font-medium text-fg">接口直发（推荐）</div>
            <div className="mt-1 text-[11.5px] leading-relaxed text-fg/40">复用你录制过的发布接口，自动建草稿→存正文→发布，全程无需点页面。</div>
          </button>
          <button className="w-full rounded-xl border border-line/8 bg-fg/[0.02] p-3.5 text-left hover:border-accent/40" onClick={() => void doPublish('dom')}>
            <div className="text-[13px] font-medium text-fg">页面自动化</div>
            <div className="mt-1 text-[11.5px] leading-relaxed text-fg/40">打开内置后台，自动定位标题框与正文编辑器写入内容，可自动点发布。</div>
          </button>
          <button className="w-full rounded-xl border border-line/8 bg-fg/[0.02] p-3.5 text-left hover:border-accent/40" onClick={() => void doPublish('manual')}>
            <div className="text-[13px] font-medium text-fg">复制 + 人工确认</div>
            <div className="mt-1 text-[11.5px] leading-relaxed text-fg/40">复制正文到剪贴板并打开后台，由你粘贴发布，最稳妥。</div>
          </button>
        </div>
      </Modal>
    </div>
  )
}
